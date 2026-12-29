import { existsSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, type Config } from '../config.js';
import { analyze } from '../core/analyze.js';
import type { Framework } from '../core/types.js';
import { snapshotFile } from '../gate/snapshot.js';
import { dirSource, type FileSource } from '../gate/sources.js';
import { DEFAULT_DIRS, findDisables, lintText, resolveFiles } from '../lint/engine.js';
import { UsageError } from '../run.js';

export type ReportFormat = 'text' | 'json' | 'markdown';
export const REPORT_FORMATS: readonly ReportFormat[] = ['text', 'json', 'markdown'];

export type AuditStatus = 'clean' | 'needs-attention' | 'at-risk';

export interface FileAudit {
  file: string;
  framework: Framework;
  tests: number;
  activeTests: number;
  skipped: number;
  fixme: number;
  fail: number;
  only: number;
  assertions: number;
  strongAssertions: number;
  weakAssertions: number;
  conditionalAssertions: number;
  testsWithoutAssertions: number;
  testsPresenceOnly: number;
  errors: number;
  warnings: number;
  disables: number;
}

export interface AuditReport {
  status: AuditStatus;
  files: number;
  testFiles: number;
  frameworks: Record<Framework, number>;
  tests: {
    total: number;
    active: number;
    skipped: number;
    fixme: number;
    fail: number;
    only: number;
  };
  assertions: {
    total: number;
    strong: number;
    weak: number;
    conditional: number;
    testsWithoutAssertions: number;
    testsPresenceOnly: number;
    /** Percentage (0-100) of assertions that check a value/contract rather than presence; null when no assertions. */
    strongPercent: number | null;
    /** Percentage (0-100) of active tests that have at least one strong assertion; null when no active tests. */
    strongTestPercent: number | null;
  };
  lint: {
    errors: number;
    warnings: number;
    byRule: Record<string, number>;
  };
  disables: number;
  hotspots: FileAudit[];
}

export interface AuditOptions {
  config?: Config;
  framework?: Framework;
}

export interface AuditRequest {
  paths?: string[];
  configFile?: string;
  framework?: Framework;
}

const pct = (part: number, whole: number): number | null => (whole === 0 ? null : Math.round((part / whole) * 100));

function hotspotWeight(f: FileAudit): number {
  return (
    f.errors * 10 +
    f.testsWithoutAssertions * 5 +
    f.only * 5 +
    f.warnings * 2 +
    f.testsPresenceOnly * 2 +
    f.skipped +
    f.fixme +
    f.fail +
    f.disables
  );
}

/** Whole-suite health snapshot over `files` read from `source`. */
export function auditSource(source: FileSource, files: string[], options: AuditOptions = {}): AuditReport {
  const frameworks: Record<Framework, number> = { playwright: 0, cypress: 0, unknown: 0 };
  const tests = { total: 0, active: 0, skipped: 0, fixme: 0, fail: 0, only: 0 };
  const assertions = { total: 0, strong: 0, weak: 0, conditional: 0, testsWithoutAssertions: 0, testsPresenceOnly: 0 };
  const byRule = new Map<string, number>();
  let lintErrors = 0;
  let lintWarnings = 0;
  let disables = 0;
  let testFiles = 0;
  let activeWithStrong = 0;
  const perFile: FileAudit[] = [];

  for (const file of files) {
    const text = source.read(file);
    if (text === undefined) continue;
    const effectiveFramework = options.framework ?? options.config?.framework;
    const analysis = analyze(file, text, effectiveFramework);
    const snapshots = snapshotFile(file, text, effectiveFramework, source);
    const findings = lintText(file, text, options);
    const fileDisables = findDisables(file, text).valid.length;

    frameworks[analysis.framework]++;
    const entry: FileAudit = {
      file,
      framework: analysis.framework,
      tests: snapshots.size,
      activeTests: 0,
      skipped: 0,
      fixme: 0,
      fail: 0,
      only: 0,
      assertions: 0,
      strongAssertions: 0,
      weakAssertions: 0,
      conditionalAssertions: 0,
      testsWithoutAssertions: 0,
      testsPresenceOnly: 0,
      errors: 0,
      warnings: 0,
      disables: fileDisables,
    };

    if (snapshots.size > 0) testFiles++;

    for (const snap of snapshots.values()) {
      tests.total++;
      if (snap.skip) entry.skipped++;
      if (snap.fixme) entry.fixme++;
      if (snap.fail) entry.fail++;
      if (snap.only) entry.only++;

      const active = !snap.skip && !snap.fixme && !snap.fail;
      if (active) entry.activeTests++;

      let strong = 0;
      let weak = 0;
      for (const a of snap.assertions) {
        entry.assertions++;
        if (a.strength === 'strong') strong++;
        else weak++;
        if (a.conditional) entry.conditionalAssertions++;
      }
      entry.strongAssertions += strong;
      entry.weakAssertions += weak;

      if (active) {
        if (snap.assertions.length === 0) entry.testsWithoutAssertions++;
        else if (strong === 0) entry.testsPresenceOnly++;
        else activeWithStrong++;
      }
    }

    for (const f of findings) {
      if (f.severity === 'error') entry.errors++;
      else entry.warnings++;
      byRule.set(f.rule, (byRule.get(f.rule) ?? 0) + 1);
    }

    tests.active += entry.activeTests;
    tests.skipped += entry.skipped;
    tests.fixme += entry.fixme;
    tests.fail += entry.fail;
    tests.only += entry.only;
    assertions.total += entry.assertions;
    assertions.strong += entry.strongAssertions;
    assertions.weak += entry.weakAssertions;
    assertions.conditional += entry.conditionalAssertions;
    assertions.testsWithoutAssertions += entry.testsWithoutAssertions;
    assertions.testsPresenceOnly += entry.testsPresenceOnly;
    lintErrors += entry.errors;
    lintWarnings += entry.warnings;
    disables += entry.disables;

    perFile.push(entry);
  }

  const sortedRules = Object.fromEntries([...byRule.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
  const hotspots = perFile
    .filter((f) => hotspotWeight(f) > 0)
    .sort((a, b) => hotspotWeight(b) - hotspotWeight(a) || a.file.localeCompare(b.file));

  const status: AuditStatus =
    lintErrors > 0 || assertions.testsWithoutAssertions > 0 || tests.only > 0
      ? 'at-risk'
      : lintWarnings > 0 || assertions.testsPresenceOnly > 0 || tests.skipped + tests.fixme + tests.fail > 0 || disables > 0
        ? 'needs-attention'
        : 'clean';

  return {
    status,
    files: perFile.length,
    testFiles,
    frameworks,
    tests,
    assertions: {
      ...assertions,
      strongPercent: pct(assertions.strong, assertions.total),
      strongTestPercent: pct(activeWithStrong, tests.active),
    },
    lint: { errors: lintErrors, warnings: lintWarnings, byRule: sortedRules },
    disables,
    hotspots,
  };
}

export async function auditProject(cwd: string, request: AuditRequest = {}): Promise<AuditReport> {
  const config = loadConfig(cwd, request.configFile);
  const paths = request.paths?.length ? request.paths : DEFAULT_DIRS.filter((d) => existsSync(path.join(cwd, d)));
  if (paths.length === 0) throw new UsageError(`No paths given and none of ${DEFAULT_DIRS.join(', ')} exist.`);
  const files = await resolveFiles(cwd, paths, config);
  if (files.length === 0) throw new UsageError(`No files matched: ${paths.join(' ')}`);
  return auditSource(dirSource(cwd), files, { config, framework: request.framework });
}

const statusLabel: Record<AuditStatus, string> = {
  clean: 'CLEAN',
  'needs-attention': 'NEEDS ATTENTION',
  'at-risk': 'AT RISK',
};

function formatHotspotSummary(f: FileAudit): string {
  const parts: string[] = [];
  if (f.errors) parts.push(`${f.errors} error${f.errors === 1 ? '' : 's'}`);
  if (f.warnings) parts.push(`${f.warnings} warning${f.warnings === 1 ? '' : 's'}`);
  if (f.testsWithoutAssertions) parts.push(`${f.testsWithoutAssertions} no-assertion`);
  if (f.testsPresenceOnly) parts.push(`${f.testsPresenceOnly} presence-only`);
  if (f.skipped) parts.push(`${f.skipped} skipped`);
  if (f.fixme) parts.push(`${f.fixme} fixme`);
  if (f.fail) parts.push(`${f.fail} fail`);
  if (f.only) parts.push(`${f.only} .only`);
  if (f.disables) parts.push(`${f.disables} disable${f.disables === 1 ? '' : 's'}`);
  return parts.join(', ');
}

export function formatAudit(report: AuditReport, as: ReportFormat): string {
  if (as === 'json') return JSON.stringify(report, null, 2);

  const fw = Object.entries(report.frameworks)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k}: ${n}`)
    .join(', ');
  const strongRatio = report.assertions.strongPercent === null ? 'n/a' : `${report.assertions.strongPercent}%`;
  const strongTests = report.assertions.strongTestPercent === null ? 'n/a' : `${report.assertions.strongTestPercent}%`;
  const rules = Object.entries(report.lint.byRule).map(([id, count]) => `${id}: ${count}`);

  if (as === 'markdown') {
    const lines = [
      `## redfirst audit — ${statusLabel[report.status]}`,
      '',
      '| Metric | Value |',
      '|---|---|',
      `| Files scanned | ${report.files} (${report.testFiles} with tests${fw ? `; ${fw}` : ''}) |`,
      `| Tests | ${report.tests.total} total (${report.tests.active} active, ${report.tests.skipped} skipped, ${report.tests.fixme} fixme, ${report.tests.fail} fail, ${report.tests.only} .only) |`,
      `| Assertions | ${report.assertions.total} total (${report.assertions.strong} strong / ${report.assertions.weak} weak · ${strongRatio} strong; ${report.assertions.conditional} conditional) |`,
      `| Active tests with strong assertions | ${strongTests} (${report.assertions.testsWithoutAssertions} without assertions, ${report.assertions.testsPresenceOnly} presence-only) |`,
      `| Lint | ${report.lint.errors} errors, ${report.lint.warnings} warnings${rules.length ? ` (${rules.join(', ')})` : ''} |`,
      `| Disables (\`redfirst-disable\`) | ${report.disables} |`,
    ];
    if (report.hotspots.length) {
      lines.push('', '### Hotspots', '', '| File | Tests | Strong / Weak | Findings |', '|---|---:|---|---|');
      for (const f of report.hotspots.slice(0, 10)) {
        lines.push(`| \`${f.file}\` | ${f.tests} | ${f.strongAssertions} / ${f.weakAssertions} | ${formatHotspotSummary(f)} |`);
      }
    }
    return lines.join('\n');
  }

  const lines = [
    `audit: ${statusLabel[report.status]}`,
    `  files:       ${report.files} scanned, ${report.testFiles} with tests${fw ? ` (${fw})` : ''}`,
    `  tests:       ${report.tests.total} total (${report.tests.active} active, ${report.tests.skipped} skipped, ${report.tests.fixme} fixme, ${report.tests.fail} fail, ${report.tests.only} .only)`,
    `  assertions:  ${report.assertions.total} total (${report.assertions.strong} strong, ${report.assertions.weak} weak — ${strongRatio} strong; ${report.assertions.conditional} conditional)`,
    `  coverage:    ${strongTests} of active tests have a strong assertion (${report.assertions.testsWithoutAssertions} no-assertion, ${report.assertions.testsPresenceOnly} presence-only)`,
    `  lint:        ${report.lint.errors} error${report.lint.errors === 1 ? '' : 's'}, ${report.lint.warnings} warning${report.lint.warnings === 1 ? '' : 's'}${rules.length ? ` (${rules.join(', ')})` : ''}`,
    `  disables:    ${report.disables}`,
  ];
  if (report.hotspots.length) {
    lines.push('', 'Hotspots:');
    for (const f of report.hotspots.slice(0, 10)) {
      lines.push(`  ${f.file}  (${f.tests} test${f.tests === 1 ? '' : 's'}, ${f.strongAssertions} strong/${f.weakAssertions} weak)  ${formatHotspotSummary(f)}`);
    }
  }
  return lines.join('\n');
}
