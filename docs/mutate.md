# Network & state response mutation (`redfirst mutate`)

Static analysis catches bad patterns in test code; **response mutation proves that your tests actually fail when the app breaks.**

`redfirst mutate` sits a local HTTP proxy on the client side in front of your API (`--upstream`), runs your suite once as a baseline (with retries off), and then re-runs it one mutant at a time — changing only the response coming back to the client. Shared environments are never modified.

```bash
npx redfirst mutate \
  --upstream https://api.staging.example.com \
  --proxy-env API_URL \
  --command "npx playwright test tests/orders.spec.ts"
```

Preview planned mutants from an existing passing Playwright report (with traces) without running tests:

```bash
npx redfirst mutate --report green.json --dry-run
```

## Mutation operators

| Operator | What it mutates | Weakness it exposes |
|---|---|---|
| `status-swap` | Swaps HTTP status (`201 → 200`, `2xx → 500`, `4xx/5xx → 200`) | Tests that ignore status codes or only check `ok()` |
| `remove-field` | Deletes a JSON response field (top-level or array items via `[]`) | Tests that never verify contract fields |
| `mutate-value` | Alters a string, number (`0 → 1`, `n → n + 1`) or boolean leaf value | Presence-only assertions that never check rendered/returned values |
| `empty-list` | Replaces a non-empty response array with `[]` | List/search tests that pass even when no items come back |
| `delay` | Delays a `2xx` response by `--delay <ms>` (default `5000` ms) | Tests whose timeouts were silently inflated |

## Honest kill accounting

- **Retries off:** Playwright test commands automatically get `--retries=0` when no `--retries` flag is set.
- **Baseline required:** if the baseline run fails, mutation stops immediately (`baselinePassed: false`).
- **Hit verification:** a mutant counts as **`killed`** *only* when the proxy actually modified a response (`applied > 0`) **and** the test failed. If a test fails without hitting the mutant (`applied === 0`), it is reported as **`not-hit`** (`failedWithoutHit: true`), never as a fake kill.
- **Score:** `killed / (killed + survived)`. Unhit mutants are reported separately so they never inflate or deflate the score.

## CLI options

- `--command "<cmd>"`: command that executes the tests.
- `--upstream <url>`: upstream API URL to intercept locally via `127.0.0.1:<ephemeral>`.
- `--proxy-env <VAR>`: environment variable receiving the local proxy URL (default `REDFIRST_PROXY_URL`).
- `--report <passing.json>`: passing Playwright JSON report with traces to plan per-test mutants from (optional when `--upstream` is used, since the baseline run records API calls automatically).
- `--plan <mutants.json>`: custom JSON array of mutants.
- `--operators <list>`: subset of `status-swap,remove-field,mutate-value,empty-list,delay`.
- `--delay <ms>`: latency for `delay` mutants (default `5000`).
- `--limit <n>`: cap total mutants executed.
- `--min-score <0-100>`: minimum mutation score required for exit code `0` (default requires `0` survived mutants).
- `--dry-run`: print planned mutants without running them.
- `--format text|json|markdown`: output format.
