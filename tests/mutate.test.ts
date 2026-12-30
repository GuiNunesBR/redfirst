import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { applyResponseMutation, matchesMutant, type Mutant } from '../src/mutate/apply.js';
import { observedFromCalls, planMutants } from '../src/mutate/plan.js';
import { discoverMutantsFromReport, formatMutation, runMutation, withRetriesDisabled } from '../src/mutate/run.js';
import { writeRun } from './support/trace.js';

describe('applyResponseMutation and matchesMutant', () => {
  it('swaps HTTP status and reports changed=false when already equal', () => {
    const m: Mutant = { id: 'm01', operator: 'status-swap', method: 'POST', endpoint: '/orders', status: 200, description: 'swap' };
    expect(applyResponseMutation(m, 201, { id: 1 })).toEqual({ status: 200, body: { id: 1 }, changed: true });
    expect(applyResponseMutation(m, 200, { id: 1 }).changed).toBe(false);
  });

  it('removes top-level and wildcard array fields without mutating the original object', () => {
    const original = { total: 2, produtos: [{ nome: 'Cafe', preco: 10 }, { nome: 'Cha', preco: 8 }] };
    const removeNested: Mutant = { id: 'm02', operator: 'remove-field', method: 'GET', endpoint: '/produtos', field: 'produtos.[].preco', description: 'rm' };
    const out = applyResponseMutation(removeNested, 200, original);
    expect(out.changed).toBe(true);
    expect(out.body).toEqual({ total: 2, produtos: [{ nome: 'Cafe' }, { nome: 'Cha' }] });
    expect(original.produtos[0]!.preco).toBe(10);

    const missing: Mutant = { ...removeNested, field: 'produtos.[].nope' };
    expect(applyResponseMutation(missing, 200, original).changed).toBe(false);
  });

  it('mutates string, number (including 0), and boolean values', () => {
    const body = { name: 'Ana', count: 0, active: true };
    const s = applyResponseMutation({ id: 'm1', operator: 'mutate-value', method: 'GET', endpoint: '/u', field: 'name', description: '' }, 200, body);
    const n = applyResponseMutation({ id: 'm2', operator: 'mutate-value', method: 'GET', endpoint: '/u', field: 'count', description: '' }, 200, body);
    const b = applyResponseMutation({ id: 'm3', operator: 'mutate-value', method: 'GET', endpoint: '/u', field: 'active', description: '' }, 200, body);
    expect((s.body as typeof body).name).toBe('Ana_mutated');
    expect((n.body as typeof body).count).toBe(1);
    expect((b.body as typeof body).active).toBe(false);
  });

  it('empties non-empty arrays (root and nested) and skips already empty arrays', () => {
    const mRoot: Mutant = { id: 'm1', operator: 'empty-list', method: 'GET', endpoint: '/items', field: '$', description: '' };
    expect(applyResponseMutation(mRoot, 200, [1, 2])).toEqual({ status: 200, body: [], changed: true });
    expect(applyResponseMutation(mRoot, 200, []).changed).toBe(false);

    const mField: Mutant = { id: 'm2', operator: 'empty-list', method: 'GET', endpoint: '/items', field: 'produtos', description: '' };
    expect(applyResponseMutation(mField, 200, { produtos: [{ id: 1 }] })).toEqual({ status: 200, body: { produtos: [] }, changed: true });
  });

  it('matches normalized endpoints with dynamic IDs and query parameters', () => {
    const m: Mutant = { id: 'm1', operator: 'status-swap', method: 'GET', endpoint: '/usuarios/:id?ativo=', status: 500, description: '' };
    expect(matchesMutant(m, 'get', 'https://api.example.com/usuarios/12345?ativo=true')).toBe(true);
    expect(matchesMutant(m, 'POST', 'https://api.example.com/usuarios/12345?ativo=true')).toBe(false);
    expect(matchesMutant(m, 'GET', 'https://api.example.com/produtos/12345')).toBe(false);
  });
});

describe('planMutants and trace discovery', () => {
  it('plans all five operators deterministically and ignores mocked or failed calls', () => {
    const observed = observedFromCalls([
      { from: 'page', method: 'GET', endpoint: '/produtos', status: 200, response: { quantidade: 'number', produtos: { array: 2, of: { preco: 'number' } } } },
      { from: 'page', method: 'GET', endpoint: '/produtos', status: 200, response: { quantidade: 'number', produtos: { array: 2, of: { preco: 'number' } } } },
      { from: 'page', method: 'POST', endpoint: '/mocked', status: 200, answeredBy: 'test' },
      { from: 'page', method: 'GET', endpoint: '/down', status: 'no response' },
    ]);
    const mutants = planMutants(observed, { delayMs: 2500 });
    const ops = new Set(mutants.map((m) => m.operator));
    expect(ops).toEqual(new Set(['status-swap', 'remove-field', 'mutate-value', 'empty-list', 'delay']));
    expect(mutants.every((m) => m.endpoint === '/produtos')).toBe(true);
    expect(mutants.find((m) => m.operator === 'delay')!.delayMs).toBe(2500);
    expect(planMutants(observed, { limit: 2 }).length).toBe(2);
  });

  it('discovers per-test mutants from a passing Playwright JSON report with traces', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'redfirst-mutate-trace-'));
    try {
      const reportFile = writeRun(path.join(dir, 'passing'), '/users');
      const mutants = discoverMutantsFromReport(reportFile, { operators: ['status-swap', 'empty-list', 'remove-field'] });
      expect(mutants.some((m) => m.operator === 'status-swap' && m.endpoint === '/users' && m.status === 500)).toBe(true);
      expect(mutants.some((m) => m.operator === 'empty-list' && m.field === 'users')).toBe(true);
      expect(mutants.some((m) => m.operator === 'remove-field' && m.field === 'users.[].name')).toBe(true);
      expect(mutants[0]!.test?.file).toBe('users.spec.ts');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('disables retries on playwright test commands without duplicating an explicit flag', () => {
    expect(withRetriesDisabled('npx playwright test tests/cart.spec.ts')).toBe('npx playwright test tests/cart.spec.ts --retries=0');
    expect(withRetriesDisabled('npx playwright test --retries=0')).toBe('npx playwright test --retries=0');
    expect(withRetriesDisabled('node run-tests.mjs')).toBe('node run-tests.mjs');
  });
});

describe('end-to-end client-side mutation proxy and runner', () => {
  let upstream: http.Server;
  let upstreamUrl: string;
  let upstreamHits = 0;

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      upstreamHits += 1;
      if (req.url?.startsWith('/produtos')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ quantidade: 1, produtos: [{ nome: 'Cafe', preco: 50 }] }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  it('kills every mutant on a strong test and leaves the upstream untouched', async () => {
    upstreamHits = 0;
    const report = await runMutation({
      upstream: upstreamUrl,
      delayMs: 400,
      operators: ['status-swap', 'empty-list', 'remove-field', 'mutate-value', 'delay'],
      async execute({ proxyUrl }) {
        const started = Date.now();
        try {
          const res = await fetch(`${proxyUrl}/produtos`, { signal: AbortSignal.timeout(250) });
          const json = (await res.json()) as { quantidade?: number; produtos?: { nome?: string; preco?: number }[] };
          const passed =
            res.status === 200 &&
            json.quantidade === 1 &&
            Array.isArray(json.produtos) &&
            json.produtos.length === 1 &&
            json.produtos[0]?.nome === 'Cafe' &&
            json.produtos[0]?.preco === 50;
          return { passed, durationMs: Date.now() - started };
        } catch {
          return { passed: false, durationMs: Date.now() - started };
        }
      },
    });

    expect(report.summary.baselinePassed).toBe(true);
    expect(report.summary.evaluated).toBeGreaterThanOrEqual(5);
    expect(report.summary.survived).toBe(0);
    expect(report.summary.killed).toBe(report.summary.evaluated);
    expect(report.summary.scorePercent).toBe(100);
    expect(report.summary.passed).toBe(true);
    expect(upstreamHits).toBeGreaterThan(1);

    // Upstream itself still returns the exact original response (shared backend untouched).
    const direct = await (await fetch(`${upstreamUrl}/produtos`)).json();
    expect(direct).toEqual({ quantidade: 1, produtos: [{ nome: 'Cafe', preco: 50 }] });
  });

  it('flags survived mutants on a weak presence-only test', async () => {
    const report = await runMutation({
      upstream: upstreamUrl,
      operators: ['status-swap', 'empty-list', 'remove-field', 'mutate-value'],
      async execute({ proxyUrl }) {
        const started = Date.now();
        const res = await fetch(`${proxyUrl}/produtos`);
        const body = await res.json();
        // Weak test: only checks that some JSON object came back.
        return { passed: typeof body === 'object' && body !== null, durationMs: Date.now() - started };
      },
    });

    expect(report.summary.baselinePassed).toBe(true);
    expect(report.summary.killed).toBe(0);
    expect(report.summary.survived).toBeGreaterThanOrEqual(4);
    expect(report.summary.scorePercent).toBe(0);
    expect(report.summary.passed).toBe(false);
    expect(formatMutation(report, 'text')).toContain('SURVIVED');
    expect(formatMutation(report, 'markdown')).toContain('### Survived mutants');
  });

  it('never counts an unhit mutant as killed even if the test fails', async () => {
    const unhitMutant: Mutant = {
      id: 'm01',
      operator: 'status-swap',
      method: 'DELETE',
      endpoint: '/never-called',
      status: 500,
      description: 'Swap status of DELETE /never-called',
    };
    const report = await runMutation({
      upstream: upstreamUrl,
      mutants: [unhitMutant],
      async execute({ mutant, proxyUrl }) {
        await fetch(`${proxyUrl}/produtos`);
        // Baseline passes, mutant run fails for an unrelated reason without ever hitting /never-called.
        return { passed: mutant === null, durationMs: 5 };
      },
    });

    expect(report.summary.killed).toBe(0);
    expect(report.summary.notHit).toBe(1);
    expect(report.summary.evaluated).toBe(0);
    expect(report.results[0]!.status).toBe('not-hit');
    expect(report.results[0]!.failedWithoutHit).toBe(true);
    expect(formatMutation(report, 'text')).toContain('not counted as killed');
  });

  it('stops immediately when the baseline fails', async () => {
    const report = await runMutation({
      upstream: upstreamUrl,
      async execute() {
        return { passed: false, durationMs: 2 };
      },
    });
    expect(report.summary.baselinePassed).toBe(false);
    expect(report.summary.passed).toBe(false);
    expect(report.results).toEqual([]);
    expect(formatMutation(report, 'text')).toContain('baseline run failed');
  });

  describe('CLI redfirst mutate', () => {
    let out: string[];
    let err: string[];

    beforeEach(() => {
      out = [];
      err = [];
      vi.spyOn(console, 'log').mockImplementation((...args) => void out.push(args.join(' ')));
      vi.spyOn(console, 'error').mockImplementation((...args) => void err.push(args.join(' ')));
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('runs end-to-end via CLI with --upstream and exits 0 on strong script, 1 on weak script, 2 on bad args', async () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'redfirst-mutate-cli-'));
      try {
        const strongScript = path.join(dir, 'strong.mjs');
        writeFileSync(
          strongScript,
          `const r = await fetch(process.env.API_URL + '/produtos');
const j = await r.json();
if (r.status !== 200 || j.quantidade !== 1 || !Array.isArray(j.produtos) || j.produtos.length !== 1 || j.produtos[0].preco !== 50 || j.produtos[0].nome !== 'Cafe') process.exit(1);
`,
        );
        const weakScript = path.join(dir, 'weak.mjs');
        writeFileSync(weakScript, `await fetch(process.env.API_URL + '/produtos');\n`);

        expect(
          await main(
            ['mutate', '--upstream', upstreamUrl, '--proxy-env', 'API_URL', '--operators', 'status-swap,empty-list', '--command', `node "${strongScript}"`],
            dir,
          ),
        ).toBe(0);
        expect(out.join('\n')).toContain('mutate: PASS — score 100%');

        out = [];
        expect(
          await main(
            ['mutate', '--upstream', upstreamUrl, '--proxy-env', 'API_URL', '--operators', 'status-swap,empty-list', '--command', `node "${weakScript}"`, '--format', 'json'],
            dir,
          ),
        ).toBe(1);
        expect(JSON.parse(out.join('\n')).summary.survived).toBe(2);

        const traceReport = writeRun(path.join(dir, 'passing'), '/users');
        out = [];
        expect(await main(['mutate', '--report', traceReport, '--dry-run', '--format', 'markdown'], dir)).toBe(0);
        expect(out.join('\n')).toContain('## redfirst mutate — dry run');

        expect(await main(['mutate', '--operators', 'nope', '--command', 'echo ok'], dir)).toBe(2);
        expect(await main(['mutate', '--min-score', '120', '--command', 'echo ok'], dir)).toBe(2);
        expect(await main(['mutate', '--format', 'xml', '--command', 'echo ok'], dir)).toBe(2);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);
  });
});
