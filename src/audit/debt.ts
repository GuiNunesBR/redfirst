import { existsSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, type Config } from '../config.js';
import { analyze } from '../core/analyze.js';
import type { Framework } from '../core/types.js';
import { globToRegExp, isTestFile } from '../gate/gate.js';
import { dirSource, gitRefSource, gitRoot, worktreeSource, type FileSource } from '../gate/sources.js';
import { DEFAULT_DIRS, findDisables, lintText, resolveFiles } from '../lint/engine.js';
import { ISSUE_REF } from '../lint/rules/tl004-unexplained-skip.js';
import { UsageError } from '../run.js';
import type { ReportFormat } from './audit.js';

export type DebtKind = 'skip' | 'fixme' | 'fail' | 'disable' | 'warning';
export const DEBT_KINDS: readonly DebtKind[] = ['skip', 'fixme', 'fail', 'disable', 'warning'];

export interface DebtItem {
  kind: DebtKind;
  file: string;
  line: number;
  rule?: string;
  test?: string;
  detail: string;
  hasIssueLink?: boolean;
}

export type DebtCounts = Record<DebtKind, number> & { total: number };

export interface DebtSnapshot {
  files: number;
  counts: DebtCounts;
  items: DebtItem[];
}

export interface DebtDelta {
  baseLabel: string;
  headLabel: string;
  base: DebtCounts;
  head: DebtCounts;
  delta: DebtCounts;
  added: DebtItem[];
  resolved: DebtItem[];
}

export interface DebtReport {
  snapshot: DebtSnapshot;
  diff?: DebtDelta;
}

export interface DebtOptions {
  config?: Config;
  framework?: Framework;
}

export interface DebtRequest {
  paths?: string[];
  base?: string;
  head?: string;
  baseDir?: string;
  headDir?: string;
  configFile?: string;
  framework?: Framework;
}

const OTHER_DISABLES: { label: string; re: RegExp }[] = [
  { label: 'eslint-disable', re: /\beslint-disable(?:-next-line|-line)?\b[^\r\n]*/ },
  { label: '@ts-ignore', re: /@ts-ignore\b[^\r\n]*/ },
  { label: '@ts-expect-error', re: /@ts-expect-error\b[^\r\n]*/ },
  { label: '@ts-nocheck', re: /@ts-nocheck\b[^\r\n]*/ },
];

function commentOn(lines: string[], line: number): string {
  const text = lines[line - 1] ?? '';
  const at = text.search(/\/\/|\/\*/);
  return at >= 0 ? text.slice(at) : '';
}

function hasIssue(lines: string[], line: number, reason: string | null): boolean {
  return [reason ?? '', commentOn(lines, line), commentOn(lines, line - 1)].some((t) => ISSUE_REF.test(t));
}

function emptyCounts(): DebtCounts {
  return { skip: 0, fixme: 0, fail: 0, disable: 0, warning: 0, total: 0 };
}

function countItems(items: DebtItem[]): DebtCounts {
  const counts = emptyCounts();
  for (const item of items) {
    counts[item.kind]++;
    counts.total++;
  }
  return counts;
}

function sortDebt(items: DebtItem[]): DebtItem[] {
  return items.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.kind.localeCompare(b.kind) || a.detail.localeCompare(b.detail),
  );
}

/** Collects skips, fixmes, test.fail, disable directives and lint warnings across `files` in `source`. */
export function collectDebt(source: FileSource, files: string[], options: DebtOptions = {}): DebtSnapshot {
  const items: DebtItem[] = [];
  let scanned = 0;

  for (const file of files) {
    const text = source.read(file);
    if (text === undefined) continue;
    scanned++;
    const lines = text.split(/\r?\n/);
    const analysis = analyze(file, text, options.framework ?? options.config?.framework);

    for (const block of analysis.blocks) {
      if (block.skip) {
        items.push({
          kind: 'skip',
          file,
          line: block.line,
          test: block.fullTitle,
          detail: `${block.kind}.skip "${block.title}"`,
          hasIssueLink: hasIssue(lines, block.line, null),
        });
      }
      if (block.fixme) {
        items.push({
          kind: 'fixme',
          file,
          line: block.line,
          test: block.fullTitle,
          detail: `${block.kind}.fixme "${block.title}"`,
          hasIssueLink: hasIssue(lines, block.line, null),
        });
      }
      if (block.fail) {
        items.push({
          kind: 'fail',
          file,
          line: block.line,
          test: block.fullTitle,
          detail: `test.fail "${block.title}"`,
          hasIssueLink: hasIssue(lines, block.line, null),
        });
      }
    }

    for (const skip of analysis.inlineSkips) {
      const callee = skip.call.expression.getText(analysis.sf);
      const kind: DebtKind = callee.endsWith('.fixme') ? 'fixme' : 'skip';
      items.push({
        kind,
        file,
        line: skip.line,
        detail: skip.reason ? `${callee}("${skip.reason}")` : `${callee}()`,
        hasIssueLink: hasIssue(lines, skip.line, skip.reason),
      });
    }

    for (const d of findDisables(file, text).valid) {
      items.push({
        kind: 'disable',
        file,
        line: d.line,
        rule: d.rules.join(','),
        detail: `redfirst-disable-next-line ${d.rules.join(', ')} -- ${d.reason}`,
      });
    }

    lines.forEach((lineText, idx) => {
      for (const { label, re } of OTHER_DISABLES) {
        const match = re.exec(lineText);
        if (match) {
          items.push({
            kind: 'disable',
            file,
            line: idx + 1,
            rule: label,
            detail: match[0].trim(),
          });
        }
      }
    });

    for (const f of lintText(file, text, options)) {
      if (f.severity !== 'warn') continue;
      items.push({
        kind: 'warning',
        file,
        line: f.line,
        rule: f.rule,
        test: f.test,
        detail: f.message,
      });
    }
  }

  const sorted = sortDebt(items);
  return { files: scanned, counts: countItems(sorted), items: sorted };
}

const debtKey = (i: DebtItem) => `${i.kind}|${i.file}|${i.rule ?? ''}|${i.test ?? ''}|${i.detail}`;

/** Compares debt between two snapshots, ignoring pure line-number shifts. */
export function diffDebt(base: DebtSnapshot, head: DebtSnapshot, baseLabel = 'base', headLabel = 'head'): DebtDelta {
  const baseBag = new Map<string, DebtItem[]>();
  for (const item of base.items) {
    const k = debtKey(item);
    const list = baseBag.get(k) ?? [];
    list.push(item);
    baseBag.set(k, list);
  }

  const added: DebtItem[] = [];
  for (const item of head.items) {
    const k = debtKey(item);
    const list = baseBag.get(k);
    if (list && list.length > 0) list.shift();
    else added.push(item);
  }
  const resolved = sortDebt([...baseBag.values()].flat());

  const delta = emptyCounts();
  for (const kind of DEBT_KINDS) delta[kind] = head.counts[kind] - base.counts[kind];
  delta.total = head.counts.total - base.counts.total;

  return { baseLabel, headLabel, base: base.counts, head: head.counts, delta, added: sortDebt(added), resolved };
}

const SOURCE_FILE = /\.[cm]?[jt]sx?$/;

function filesInSource(source: FileSource, paths: string[] | undefined, config: Config): string[] {
  const exclude = (config.exclude ?? []).map(globToRegExp);
  const filters = paths?.length
    ? paths.map((p) => {
        const normalized = p.replace(/\\/g, '/').replace(/\/$/, '');
        return globToRegExp(/\.[cm]?[jt]sx?$/.test(normalized) || /[*{]/.test(normalized) ? normalized : `${normalized}/**`);
      })
    : undefined;

  return source
    .files()
    .filter((f) => {
      if (!SOURCE_FILE.test(f)) return false;
      if (exclude.some((re) => re.test(f))) return false;
      return filters ? filters.some((re) => re.test(f)) : isTestFile(f);
    })
    .sort();
}

export async function debtProject(cwd: string, request: DebtRequest = {}): Promise<DebtReport> {
  const config = loadConfig(cwd, request.configFile);
  const opts: DebtOptions = { config, framework: request.framework };

  if (request.base || request.baseDir || request.headDir) {
    let base: FileSource;
    let head: FileSource;
    if (request.baseDir || request.headDir) {
      if (!request.baseDir || !request.headDir) throw new UsageError('--base-dir and --head-dir go together.');
      base = dirSource(path.resolve(cwd, request.baseDir));
      head = dirSource(path.resolve(cwd, request.headDir));
    } else {
      const root = gitRoot(cwd);
      base = gitRefSource(root, request.base!);
      head = request.head ? gitRefSource(root, request.head) : worktreeSource(root);
    }
    const baseSnap = collectDebt(base, filesInSource(base, request.paths, config), opts);
    const headSnap = collectDebt(head, filesInSource(head, request.paths, config), opts);
    return { snapshot: headSnap, diff: diffDebt(baseSnap, headSnap, base.label, head.label) };
  }

  const paths = request.paths?.length ? request.paths : DEFAULT_DIRS.filter((d) => existsSync(path.join(cwd, d)));
  if (paths.length === 0) throw new UsageError(`No paths given and none of ${DEFAULT_DIRS.join(', ')} exist.`);
  const files = await resolveFiles(cwd, paths, config);
  if (files.length === 0) throw new UsageError(`No files matched: ${paths.join(' ')}`);
  return { snapshot: collectDebt(dirSource(cwd), files, opts) };
}

const signed = (n: number) => (n > 0 ? `+${n}` : String(n));

function formatItem(item: DebtItem, prefix = '  '): string {
  const rule = item.rule ? ` [${item.rule}]` : '';
  const noLink = item.hasIssueLink === false ? ' (no issue link)' : '';
  const test = item.test && item.kind === 'warning' ? ` [${item.test}]` : '';
  return `${prefix}${item.file}:${item.line}  ${item.kind.padEnd(7)}${rule}  ${item.detail}${test}${noLink}`;
}

export function formatDebt(report: DebtReport, as: ReportFormat): string {
  if (as === 'json') return JSON.stringify(report, null, 2);

  const { snapshot, diff } = report;
  const { counts } = snapshot;

  if (as === 'markdown') {
    const lines = [`## redfirst debt — ${counts.total} item${counts.total === 1 ? '' : 's'} in ${snapshot.files} file${snapshot.files === 1 ? '' : 's'}`, ''];
    if (diff) {
      lines.push(`Comparing \`${diff.baseLabel}\` → \`${diff.headLabel}\`: **${signed(diff.delta.total)}**`, '');
      lines.push('| Category | Base | Head | Delta |', '|---|---:|---:|---:|');
      for (const k of DEBT_KINDS) lines.push(`| ${k} | ${diff.base[k]} | ${diff.head[k]} | ${signed(diff.delta[k])} |`);
      lines.push(`| **total** | **${diff.base.total}** | **${diff.head.total}** | **${signed(diff.delta.total)}** |`);
      if (diff.added.length) {
        lines.push('', '### Added debt', '');
        for (const item of diff.added) lines.push(`- \`${item.file}:${item.line}\` **${item.kind}**${item.rule ? ` (\`${item.rule}\`)` : ''}: ${item.detail}`);
      }
      if (diff.resolved.length) {
        lines.push('', '### Resolved debt', '');
        for (const item of diff.resolved) lines.push(`- \`${item.file}:${item.line}\` **${item.kind}**${item.rule ? ` (\`${item.rule}\`)` : ''}: ${item.detail}`);
      }
      return lines.join('\n');
    }

    lines.push('| Category | Count |', '|---|---:|');
    for (const k of DEBT_KINDS) lines.push(`| ${k} | ${counts[k]} |`);
    lines.push(`| **total** | **${counts.total}** |`);
    if (snapshot.items.length) {
      lines.push('', '### Items', '');
      for (const item of snapshot.items) lines.push(`- \`${item.file}:${item.line}\` **${item.kind}**${item.rule ? ` (\`${item.rule}\`)` : ''}: ${item.detail}${item.hasIssueLink === false ? ' *(no issue link)*' : ''}`);
    }
    return lines.join('\n');
  }

  const lines: string[] = [];
  if (diff) {
    lines.push(`debt: ${diff.base.total} -> ${diff.head.total} (${signed(diff.delta.total)}) comparing ${diff.baseLabel}..${diff.headLabel}`);
    for (const k of DEBT_KINDS) {
      if (diff.base[k] || diff.head[k]) lines.push(`  ${k.padEnd(8)} ${diff.base[k]} -> ${diff.head[k]} (${signed(diff.delta[k])})`);
    }
    if (diff.added.length) {
      lines.push('', 'Added:');
      for (const item of diff.added) lines.push(formatItem(item, '  + '));
    }
    if (diff.resolved.length) {
      lines.push('', 'Resolved:');
      for (const item of diff.resolved) lines.push(formatItem(item, '  - '));
    }
    return lines.join('\n');
  }

  lines.push(
    `debt: ${counts.total} item${counts.total === 1 ? '' : 's'} in ${snapshot.files} file${snapshot.files === 1 ? '' : 's'} ` +
      `(skip: ${counts.skip}, fixme: ${counts.fixme}, fail: ${counts.fail}, disable: ${counts.disable}, warning: ${counts.warning})`,
  );
  if (snapshot.items.length) {
    lines.push('');
    for (const item of snapshot.items) lines.push(formatItem(item));
  }
  return lines.join('\n');
}
