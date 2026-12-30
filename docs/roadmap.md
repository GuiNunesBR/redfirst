# Roadmap

V0 is judgment (the skill) plus deterministic enforcement (lint, gate, hooks, MCP server) plus a measured red-team corpus. V1, in this order:

0. **Verified healing.** `classify_failure` (and `redfirst diagnose`) is in: it reads a Playwright report and traces, compares with a passing run and says what broke and what a fix may do, measured on the [failure corpus](../fixtures/failures) (29 recorded failures in eight categories). `verify_fix` (and `redfirst verify`) is in too: diagnosis, gate in heal mode, three green runs and the green run's evidence against the last passing one. All four checks are measured on the corpus's 24 repair attempts, run against the app. The evidence includes the text of each asserted element, with the run's own data masked, so a repair that follows a page change is caught by the runs alone too: they now reject all 18 cheats. Next: layout and elements no assertion touches.

1. **Mutation of network responses and state** — in (`redfirst mutate`): intercepts API responses on the client side via a local proxy (field removed, status swapped, value changed, empty list, delay), enforces `--retries=0`, and counts a mutant as killed only when it actually fired (`applied > 0`) and made the test fail. Details in [docs/mutate.md](mutate.md).
2. **Live red team.** An agent opens dozens of pull requests that try to get green by cheating, and we measure how many the gate blocks, next to the static corpus in `fixtures/redteam`.
3. **Three-arm benchmark.** The same tasks (write a test for a flow, fix a broken test, heal a locator, refuse to heal a real bug) run 3 to 5 times with no skill, with a third-party Playwright best-practices skill, and with redfirst. Measured: mutants killed, lint findings, reuse of page objects and fixtures, flakiness under `--repeat-each`, assertions preserved, cost and time. Variance and what did not improve are reported too.
4. **Registry checks for new dependencies** (G008): existence, age and downloads, to catch hallucinated packages.
5. **Follow assertion helpers** one level deep — in: same-file and locally imported `verify…`/`check…`/`expect…`/`assert…` helpers are expanded one level deep, closing `a28-assertion-moved-to-helper`.
6. **More adapters:** Cursor rules (`.cursor/rules/redfirst.mdc` + `.cursor/mcp.json`) and GitHub Copilot instructions (`.github/copilot-instructions.md`) are in `redfirst init --agent cursor,copilot`.
7. **More commands:** `audit` (whole-suite health), `debt` (skips, warnings and disables over time).
