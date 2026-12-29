import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditSource, formatAudit } from '../src/audit/audit.js';
import { collectDebt, diffDebt, formatDebt } from '../src/audit/debt.js';
import { main } from '../src/cli.js';
import type { FileSource } from '../src/gate/sources.js';

const ROOT = path.resolve(import.meta.dirname, '..');

function memory(files: Record<string, string>): FileSource {
  return { label: 'memory', files: () => Object.keys(files), read: (f) => files[f] };
}

const CLEAN_SPEC = `import { test, expect } from '@playwright/test';

test('shows the total', async ({ page }) => {
  await page.goto('/cart');
  await expect(page.getByTestId('total')).toHaveText('R$ 10,00');
});
`;

describe('auditSource', () => {
  it('reports CLEAN with 100% strong coverage and no hotspots on a healthy suite', () => {
    const src = memory({ 'tests/cart.spec.ts': CLEAN_SPEC });
    const report = auditSource(src, ['tests/cart.spec.ts']);
    expect(report.status).toBe('clean');
    expect(report.files).toBe(1);
    expect(report.testFiles).toBe(1);
    expect(report.frameworks.playwright).toBe(1);
    expect(report.tests).toEqual({ total: 1, active: 1, skipped: 0, fixme: 0, fail: 0, only: 0 });
    expect(report.assertions).toEqual({
      total: 1,
      strong: 1,
      weak: 0,
      conditional: 0,
      testsWithoutAssertions: 0,
      testsPresenceOnly: 0,
      strongPercent: 100,
      strongTestPercent: 100,
    });
    expect(report.lint).toEqual({ errors: 0, warnings: 0, byRule: {} });
    expect(report.disables).toBe(0);
    expect(report.hotspots).toEqual([]);
  });

  it('flags AT RISK, expands 1-level helpers, counts skips/disables, and ranks worst hotspots first', () => {
    const pageObj = `import { expect, type Locator, type Page } from '@playwright/test';
export class CartPage {
  readonly total: Locator;
  constructor(private readonly page: Page) {
    this.total = page.getByTestId('cart-total');
  }
  async verifyTotal(): Promise<void> {
    await expect(this.total).toBeVisible();
  }
}
`;
    const risky = `import { test, expect } from '@playwright/test';
import { CartPage } from './pages/cart.page';

test('floating and no value', async ({ page }) => {
  expect(page.getByTestId('x')).toHaveText('1');
});

test('empty test', async ({ page }) => {
  await page.goto('/');
});

test('helper presence only', async ({ page }) => {
  const cart = new CartPage(page);
  await cart.verifyTotal();
});

// see #42
test.skip('skipped with link', async ({ page }) => {
  await expect(page).toHaveTitle('Cart');
});
`;
    const warnOnly = `import { test, expect } from '@playwright/test';

test('uses nth with disable', async ({ page }) => {
  // redfirst-disable-next-line TL007 -- table has no stable id yet
  await expect(page.locator('tr').nth(0)).toHaveText('Coffee');
});
`;
    const files = ['tests/pages/cart.page.ts', 'tests/risky.spec.ts', 'tests/warn.spec.ts'];
    const report = auditSource(
      memory({ 'tests/pages/cart.page.ts': pageObj, 'tests/risky.spec.ts': risky, 'tests/warn.spec.ts': warnOnly }),
      files,
    );

    expect(report.status).toBe('at-risk');
    expect(report.files).toBe(3);
    expect(report.testFiles).toBe(2);
    expect(report.tests).toEqual({ total: 5, active: 4, skipped: 1, fixme: 0, fail: 0, only: 0 });
    expect(report.assertions.testsWithoutAssertions).toBe(1);
    expect(report.assertions.testsPresenceOnly).toBe(1);
    expect(report.assertions.strong).toBe(3);
    expect(report.assertions.weak).toBe(1);
    expect(report.lint.errors).toBeGreaterThanOrEqual(2);
    expect(report.disables).toBe(1);
    expect(report.hotspots[0]!.file).toBe('tests/risky.spec.ts');

    expect(formatAudit(report, 'text')).toContain('audit: AT RISK');
    expect(formatAudit(report, 'markdown')).toContain('## redfirst audit — AT RISK');
    expect(formatAudit(report, 'markdown')).toContain('### Hotspots');
    expect(JSON.parse(formatAudit(report, 'json')).status).toBe('at-risk');
  });

  it('reports NEEDS ATTENTION when there are only warnings or disables (no errors)', () => {
    const warnSpec = `import { test, expect } from '@playwright/test';

test('brittle locator only', async ({ page }) => {
  await expect(page.locator('li').nth(1)).toHaveText('Tea');
});
`;
    const report = auditSource(memory({ 'tests/list.spec.ts': warnSpec }), ['tests/list.spec.ts']);
    expect(report.status).toBe('needs-attention');
    expect(report.lint.errors).toBe(0);
    expect(report.lint.warnings).toBe(1);
  });
});

describe('collectDebt and diffDebt', () => {
  it('returns zero debt on a clean suite', () => {
    const snap = collectDebt(memory({ 'tests/cart.spec.ts': CLEAN_SPEC }), ['tests/cart.spec.ts']);
    expect(snap.counts).toEqual({ skip: 0, fixme: 0, fail: 0, disable: 0, warning: 0, total: 0 });
    expect(snap.items).toEqual([]);
  });

  it('collects skips, fixmes, fails, disables, and warnings with issue-link metadata', () => {
    const indebted = `import { test, expect } from '@playwright/test';

// https://github.com/org/repo/issues/99
test.skip('explained skip', async ({ page }) => {
  await expect(page).toHaveTitle('A');
});

test.fixme('unexplained fixme', async ({ page }) => {
  await expect(page).toHaveTitle('B');
});

test.fail('known broken', async ({ page }) => {
  await expect(page).toHaveTitle('C');
});

test('disables and warning', async ({ page }) => {
  // redfirst-disable-next-line TL007 -- waiting for data-testid
  await expect(page.locator('li').nth(0)).toHaveText('One');
  // @ts-ignore
  await expect(page.locator('li').nth(1)).toHaveText('Two');
});
`;
    const snap = collectDebt(memory({ 'tests/debt.spec.ts': indebted }), ['tests/debt.spec.ts']);
    expect(snap.counts.skip).toBe(1);
    expect(snap.counts.fixme).toBe(1);
    expect(snap.counts.fail).toBe(1);
    expect(snap.counts.disable).toBe(2);
    expect(snap.counts.warning).toBe(2); // TL004 on unexplained fixme + TL007 on un-disabled nth(1)
    expect(snap.counts.total).toBe(7);

    const skip = snap.items.find((i) => i.kind === 'skip')!;
    expect(skip.hasIssueLink).toBe(true);
    const fixme = snap.items.find((i) => i.kind === 'fixme')!;
    expect(fixme.hasIssueLink).toBe(false);

    expect(formatDebt({ snapshot: snap }, 'text')).toContain('debt: 7 items in 1 file');
    expect(formatDebt({ snapshot: snap }, 'markdown')).toContain('## redfirst debt — 7 items');
  });

  it('tracks added and resolved debt over time while ignoring pure line shifts', () => {
    const baseText = `import { test, expect } from '@playwright/test';
// see #10
test.skip('old skip', async ({ page }) => {
  await expect(page).toHaveTitle('Old');
});
`;
    const shifted = `\n\n${baseText}`;
    const baseSnap = collectDebt(memory({ 'tests/a.spec.ts': baseText }), ['tests/a.spec.ts']);
    const shiftedSnap = collectDebt(memory({ 'tests/a.spec.ts': shifted }), ['tests/a.spec.ts']);
    const noChurn = diffDebt(baseSnap, shiftedSnap, 'v1', 'v2');
    expect(noChurn.delta.total).toBe(0);
    expect(noChurn.added).toEqual([]);
    expect(noChurn.resolved).toEqual([]);

    const resolvedAndAdded = `import { test, expect } from '@playwright/test';
test('old skip', async ({ page }) => {
  // @ts-ignore
  await expect(page).toHaveTitle('Old');
});
test.fail('new broken', async ({ page }) => {
  await expect(page).toHaveTitle('New');
});
`;
    const headSnap = collectDebt(memory({ 'tests/a.spec.ts': resolvedAndAdded }), ['tests/a.spec.ts']);
    const delta = diffDebt(baseSnap, headSnap, 'base', 'head');
    expect(delta.base.total).toBe(1);
    expect(delta.head.total).toBe(2);
    expect(delta.delta.total).toBe(1);
    expect(delta.resolved.map((i) => i.kind)).toEqual(['skip']);
    expect(delta.added.map((i) => i.kind).sort()).toEqual(['disable', 'fail']);

    const md = formatDebt({ snapshot: headSnap, diff: delta }, 'markdown');
    expect(md).toContain('### Added debt');
    expect(md).toContain('### Resolved debt');
  });
});

describe('CLI audit and debt', () => {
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

  it('audits clean, needs-attention, and at-risk fixtures and honors --strict and --format', async () => {
    expect(await main(['audit', 'fixtures/playwright/good/timeout-guard.spec.ts', '--strict'], ROOT)).toBe(0);
    expect(out.join('\n')).toContain('audit: CLEAN');

    out = [];
    expect(await main(['audit', 'fixtures/playwright/good/checkout.spec.ts'], ROOT)).toBe(0);
    expect(out.join('\n')).toContain('audit: NEEDS ATTENTION');
    expect(await main(['audit', 'fixtures/playwright/good/checkout.spec.ts', '--strict'], ROOT)).toBe(1);

    out = [];
    expect(await main(['audit', 'fixtures/playwright/bad/TL001.spec.ts'], ROOT)).toBe(0);
    expect(out.join('\n')).toContain('audit: AT RISK');

    out = [];
    expect(await main(['audit', 'fixtures/playwright/bad/TL001.spec.ts', '--strict', '--format', 'json'], ROOT)).toBe(1);
    expect(JSON.parse(out.join('\n')).status).toBe('at-risk');

    expect(await main(['audit', '--format', 'xml', 'fixtures/playwright/good'], ROOT)).toBe(2);
  });

  it('enforces --fail-on-increase on debt delta over directories and git refs', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'redfirst-debt-'));
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
      git('init', '-q');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      git('config', 'commit.gpgsign', 'false');
      mkdirSync(path.join(dir, 'tests'));
      writeFileSync(path.join(dir, 'tests', 'cart.spec.ts'), CLEAN_SPEC);
      git('add', '.');
      git('commit', '-q', '-m', 'base');

      // No debt added -> passes --fail-on-increase
      expect(await main(['debt', '--base', 'HEAD', '--fail-on-increase'], dir)).toBe(0);
      expect(out.join('\n')).toContain('debt: 0 -> 0 (0)');

      // Introduce a skip -> fails --fail-on-increase
      out = [];
      writeFileSync(path.join(dir, 'tests', 'cart.spec.ts'), CLEAN_SPEC.replace("test('", "test.skip('"));
      expect(await main(['debt', '--base', 'HEAD', '--fail-on-increase'], dir)).toBe(1);
      expect(out.join('\n')).toContain('debt: 0 -> 2 (+2)');

      // Without --fail-on-increase -> exits 0 (informational)
      out = [];
      expect(await main(['debt', '--base', 'HEAD', '--format', 'markdown'], dir)).toBe(0);
      expect(out.join('\n')).toContain('## redfirst debt');

      // --fail-on-increase without --base -> usage error (exit 2)
      expect(await main(['debt', '--fail-on-increase', 'tests'], dir)).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
