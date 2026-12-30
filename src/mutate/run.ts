import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { evidence, runsOf } from '../diagnose/run.js';
import { UsageError } from '../run.js';
import { ALL_OPERATORS, type Mutant, type MutationOperator } from './apply.js';
import { observedFromCalls, planMutants, type PlanOptions } from './plan.js';
import { startMutationProxy, type MutationProxy } from './proxy.js';

export type MutateFormat = 'text' | 'json' | 'markdown';
export const MUTATE_FORMATS: readonly MutateFormat[] = ['text', 'json', 'markdown'];

export type MutantStatus = 'killed' | 'survived' | 'not-hit';

export interface MutantResult {
  mutant: Mutant;
  status: MutantStatus;
  hits: number;
  applied: number;
  durationMs: number;
  /** True when the test failed even though the mutant never actually fired (`applied === 0`). */
  failedWithoutHit?: boolean;
}

export interface MutateSummary {
  baselinePassed: boolean;
  baselineDurationMs: number;
  total: number;
  evaluated: number;
  killed: number;
  survived: number;
  notHit: number;
  /** Percentage (0-100) of evaluated (`killed + survived`) mutants killed by the suite; null when none evaluated. */
  scorePercent: number | null;
  passed: boolean;
}

export interface MutateReport {
  summary: MutateSummary;
  results: MutantResult[];
  /** Populated in `--dry-run` mode so callers can inspect the planned mutants without running them. */
  planned?: Mutant[];
}

export interface ExecuteContext {
  mutant: Mutant | null;
  proxyUrl?: string;
  env: Record<string, string | undefined>;
}

export interface ExecuteResult {
  passed: boolean;
  durationMs: number;
  /** Optional override when tests use client-side `page.route` without the built-in HTTP proxy. */
  hits?: number;
  applied?: number;
}

export interface MutateOptions extends PlanOptions {
  cwd?: string;
  /** Passing Playwright JSON report with traces to discover per-test mutants from. */
  report?: string;
  /** Pre-generated JSON file containing a `Mutant[]` array. */
  planFile?: string;
  /** Explicit mutants (programmatic use). */
  mutants?: Mutant[];
  /** Upstream API base URL to proxy on the client side (shared backend is never modified). */
  upstream?: string;
  /** Environment variable injected with the local proxy URL (default `REDFIRST_PROXY_URL`). */
  proxyEnv?: string;
  /** Shell command to execute the test suite (Playwright commands automatically get `--retries=0`). */
  command?: string;
  /** Programmatic executor (alternative to `command`). */
  execute?: (ctx: ExecuteContext) => Promise<ExecuteResult>;
  /** Minimum mutation score (0-100) required for exit 0; default requires 0 survived mutants. */
  minScore?: number;
  /** Plan mutants and print them without executing mutant runs. */
  dryRun?: boolean;
}

/** Ensures Playwright test commands run with retries disabled so flaky retries never hide a killed mutant. */
export function withRetriesDisabled(command: string): string {
  if (/\bplaywright\s+test\b/.test(command) && !/--retries(?:=|\s)/.test(command)) {
    return `${command} --retries=0`;
  }
  return command;
}

/** Extracts observed passing calls from a Playwright JSON report with traces and plans mutants. */
export function discoverMutantsFromReport(reportFile: string, options: PlanOptions = {}): Mutant[] {
  const passed = runsOf(reportFile).filter((r) => r.result.status === 'passed');
  const observed = passed.flatMap((run) => {
    const ev = evidence(run);
    if (!ev) return [];
    return observedFromCalls(ev.calls, {
      file: run.spec.file,
      line: run.spec.line,
      title: run.spec.title,
      project: run.project,
    });
  });
  return planMutants(observed, options);
}

function runShellCommand(command: string, cwd: string, env: Record<string, string | undefined>): Promise<ExecuteResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, env, shell: true, stdio: 'pipe' });
    child.on('close', (code) => resolve({ passed: code === 0, durationMs: Date.now() - started }));
    child.on('error', () => resolve({ passed: false, durationMs: Date.now() - started }));
  });
}

function loadPlanFile(cwd: string, planFile: string): Mutant[] {
  const full = path.resolve(cwd, planFile);
  if (!existsSync(full)) throw new UsageError(`Plan file not found: ${planFile}`);
  const parsed = JSON.parse(readFileSync(full, 'utf8')) as unknown;
  if (!Array.isArray(parsed)) throw new UsageError(`Plan file ${planFile} must contain a JSON array of mutants.`);
  return parsed as Mutant[];
}

export function parseOperators(raw: string | undefined): MutationOperator[] | undefined {
  if (!raw) return undefined;
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const op of list) {
    if (!(ALL_OPERATORS as readonly string[]).includes(op)) {
      throw new UsageError(`--operators takes ${ALL_OPERATORS.join(', ')}; got ${op}`);
    }
  }
  return list as MutationOperator[];
}

/**
 * Runs network response mutation testing:
 * 1. Verifies the baseline passes with retries disabled (and records API calls if proxying).
 * 2. Plans mutants from `--report`, `--plan`, explicit `mutants`, or recorded baseline calls.
 * 3. Runs each mutant one by one and counts a mutant as `killed` ONLY when it actually fired and made the test fail.
 */
export async function runMutation(options: MutateOptions): Promise<MutateReport> {
  const cwd = options.cwd ?? process.cwd();
  const planOpts: PlanOptions = {
    operators: options.operators,
    maxFieldsPerEndpoint: options.maxFieldsPerEndpoint,
    limit: options.limit,
    delayMs: options.delayMs,
  };

  let mutants: Mutant[] | undefined = options.mutants
    ? [...options.mutants]
    : options.planFile
      ? loadPlanFile(cwd, options.planFile)
      : options.report
        ? discoverMutantsFromReport(path.resolve(cwd, options.report), planOpts)
        : undefined;

  if (options.dryRun && mutants) {
    return {
      summary: {
        baselinePassed: true,
        baselineDurationMs: 0,
        total: mutants.length,
        evaluated: 0,
        killed: 0,
        survived: 0,
        notHit: 0,
        scorePercent: null,
        passed: true,
      },
      results: [],
      planned: mutants,
    };
  }

  if (!options.execute && !options.command) {
    throw new UsageError('mutate needs --command "<test command>" (or --report with --dry-run to preview mutants).');
  }

  const command = options.command ? withRetriesDisabled(options.command) : undefined;
  const proxyEnv = options.proxyEnv ?? 'REDFIRST_PROXY_URL';
  const proxy: MutationProxy | undefined = options.upstream ? await startMutationProxy(options.upstream) : undefined;

  const exec = (mutant: Mutant | null): Promise<ExecuteResult> => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      ...(proxy ? { [proxyEnv]: proxy.url, REDFIRST_PROXY_URL: proxy.url } : {}),
      ...(mutant ? { REDFIRST_MUTANT: JSON.stringify(mutant) } : { REDFIRST_MUTANT: undefined }),
    };
    if (options.execute) return options.execute({ mutant, proxyUrl: proxy?.url, env });
    return runShellCommand(command!, cwd, env);
  };

  try {
    // 1. Baseline run (no mutant armed, retries off).
    proxy?.setMutant(null);
    const baseline = await exec(null);
    if (!baseline.passed) {
      return {
        summary: {
          baselinePassed: false,
          baselineDurationMs: baseline.durationMs,
          total: mutants?.length ?? 0,
          evaluated: 0,
          killed: 0,
          survived: 0,
          notHit: 0,
          scorePercent: null,
          passed: false,
        },
        results: [],
      };
    }

    // 2. Discover mutants from proxy baseline calls if not supplied via --report / --plan.
    if (!mutants) {
      if (!proxy) {
        throw new UsageError('mutate needs --report <passing.json>, --plan <file.json>, or --upstream <url> to discover mutants.');
      }
      mutants = planMutants(proxy.observed(), planOpts);
    }

    if (options.dryRun) {
      return {
        summary: {
          baselinePassed: true,
          baselineDurationMs: baseline.durationMs,
          total: mutants.length,
          evaluated: 0,
          killed: 0,
          survived: 0,
          notHit: 0,
          scorePercent: null,
          passed: true,
        },
        results: [],
        planned: mutants,
      };
    }

    // 3. Execute one mutant at a time.
    const results: MutantResult[] = [];
    for (const mutant of mutants) {
      proxy?.setMutant(mutant);
      const outcome = await exec(mutant);
      const stats = proxy ? proxy.stats() : { hits: outcome.hits ?? 1, applied: outcome.applied ?? 1 };

      let status: MutantStatus;
      let failedWithoutHit: boolean | undefined;
      if (stats.applied === 0) {
        status = 'not-hit';
        if (!outcome.passed) failedWithoutHit = true;
      } else if (!outcome.passed) {
        status = 'killed';
      } else {
        status = 'survived';
      }

      results.push({
        mutant,
        status,
        hits: stats.hits,
        applied: stats.applied,
        durationMs: outcome.durationMs,
        ...(failedWithoutHit ? { failedWithoutHit } : {}),
      });
    }

    const killed = results.filter((r) => r.status === 'killed').length;
    const survived = results.filter((r) => r.status === 'survived').length;
    const notHit = results.filter((r) => r.status === 'not-hit').length;
    const evaluated = killed + survived;
    const scorePercent = evaluated === 0 ? null : Math.round((killed / evaluated) * 100);
    const passed = options.minScore !== undefined ? (scorePercent ?? 100) >= options.minScore : survived === 0;

    return {
      summary: {
        baselinePassed: true,
        baselineDurationMs: baseline.durationMs,
        total: results.length,
        evaluated,
        killed,
        survived,
        notHit,
        scorePercent,
        passed,
      },
      results,
    };
  } finally {
    await proxy?.close();
  }
}

export function formatMutation(report: MutateReport, as: MutateFormat): string {
  if (as === 'json') return JSON.stringify(report, null, 2);

  const { summary, results, planned } = report;

  if (planned) {
    if (as === 'markdown') {
      const lines = [`## redfirst mutate — dry run (${planned.length} mutant${planned.length === 1 ? '' : 's'} planned)`, ''];
      if (planned.length) {
        lines.push('| ID | Operator | Endpoint | Mutation |', '|---|---|---|---|');
        for (const m of planned) lines.push(`| \`${m.id}\` | \`${m.operator}\` | \`${m.method} ${m.endpoint}\` | ${m.description} |`);
      }
      return lines.join('\n');
    }
    const lines = [`mutate (dry-run): ${planned.length} mutant${planned.length === 1 ? '' : 's'} planned`];
    for (const m of planned) lines.push(`  ${m.id}  ${m.operator.padEnd(12)}  ${m.description}`);
    return lines.join('\n');
  }

  if (!summary.baselinePassed) {
    const msg = 'mutate: FAIL (baseline run failed with retries off; fix the suite before running mutation testing)';
    return as === 'markdown' ? `## redfirst mutate — FAIL\n\nBaseline run failed with retries off (${summary.baselineDurationMs}ms). Fix failing tests before mutating responses.` : msg;
  }

  const score = summary.scorePercent === null ? 'n/a' : `${summary.scorePercent}%`;
  const verdict = summary.passed ? 'PASS' : 'FAIL';

  if (as === 'markdown') {
    const lines = [
      `## redfirst mutate — ${verdict} (${score})`,
      '',
      `| Metric | Value |`,
      `|---|---|`,
      `| Mutation score | **${score}** (${summary.killed} / ${summary.evaluated} evaluated killed) |`,
      `| Killed | ${summary.killed} |`,
      `| Survived | ${summary.survived} |`,
      `| Not hit | ${summary.notHit} |`,
    ];
    const survived = results.filter((r) => r.status === 'survived');
    if (survived.length) {
      lines.push('', '### Survived mutants (tests stayed green despite broken response)', '', '| ID | Operator | Endpoint | Mutation |', '|---|---|---|---|');
      for (const r of survived) lines.push(`| \`${r.mutant.id}\` | \`${r.mutant.operator}\` | \`${r.mutant.method} ${r.mutant.endpoint}\` | ${r.mutant.description} |`);
    }
    return lines.join('\n');
  }

  const lines = [
    `mutate: ${verdict} — score ${score} (${summary.killed} killed, ${summary.survived} survived, ${summary.notHit} not-hit of ${summary.total} total)`,
  ];
  const ordered = [
    ...results.filter((r) => r.status === 'survived'),
    ...results.filter((r) => r.status === 'not-hit'),
    ...results.filter((r) => r.status === 'killed'),
  ];
  if (ordered.length) lines.push('');
  for (const r of ordered) {
    const tag = r.status === 'survived' ? 'SURVIVED' : r.status === 'killed' ? 'killed  ' : 'not-hit ';
    const extra = r.failedWithoutHit ? ' (test failed without hitting mutant — not counted as killed)' : '';
    lines.push(`  ${tag}  ${r.mutant.id}  [${r.mutant.operator}]  ${r.mutant.description}  (${r.durationMs}ms)${extra}`);
  }
  return lines.join('\n');
}
