# verify dx-api (run 3)

**Overall: PASS**

- Commit: `0161104c verify prompt: run 3 on the final head` (0161104c1f65ee14486c9e6e1eb1a2a1483e7194). The DX-pass file and grep checks all passed.
- Box: cloud, 4 vCPU, 15 GiB RAM, Node v22.23.5.
- Chromium: @playwright/test 1.61.1 expects chromium revision **1228**. `npx playwright install --with-deps chromium` installed Chrome for Testing 149.0.7827.55 (v1228) and headless shell v1228 under PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers. The tests ran against revision 1228. SITELOOPER_EXECUTABLE was not set, so the browser was not overridden.
- Setup: `npm ci && npm run build && npx playwright install --with-deps chromium` exited 0.

## c. Parity (run first, on the fresh box)

`BP_PARITY_TESTS=1 timeout 2700 npx vitest run test/execution-parity.test.ts --pool=forks --poolOptions.forks.maxForks=1`

- Exit code 0, wall time 1688 s (about 28 min).
- ` Test Files  1 passed (1)`
- `      Tests  214 passed (214)`
- Failing tests: none.

## a. Full suite

`npx vitest run --pool=forks --poolOptions.forks.maxForks=4`: exit code 0

- ` Test Files  245 passed | 42 skipped (287)`
- `      Tests  3929 passed | 521 skipped (4450)`
- Failing tests: none.

## b. Browser suite

`BP_BROWSER_TESTS=1 npx vitest run --pool=forks --poolOptions.forks.maxForks=2`: exit code 0, 956 s

- ` Test Files  285 passed | 2 skipped (287)`
- `      Tests  4235 passed | 215 skipped (4450)`
- Failing tests: none, so no single-file re-runs were needed.

| file | result |
| --- | --- |
| test/spec-fixture.browser.test.ts | ✓ 11 tests |
| test/flow-split.browser.test.ts | ✓ 2 tests |
| test/origin-rebase.browser.test.ts | ✓ 1 test |
| test/record-save.browser.test.ts | ✓ 1 test |
| test/assert-e2e.browser.test.ts | ✓ 10 tests |
| test/fault-readiness.browser.test.ts (present) | ✓ 2 tests |
| test/fixup-e2e.browser.test.ts (present) | ✓ 6 tests |
| test/execution-browser.test.ts | ✓ 25 tests |
| test/cli-acceptance.test.ts | ✓ 11 tests |
| test/declared-outputs.test.ts | ✓ 33 tests |
| test/flow-lookup.test.ts | ✓ 8 tests |
| test/cli-session.test.ts | ✓ 22 tests |
| test/repair-propose-cli.test.ts | ✓ 5 tests |
| test/rerecord-declared.browser.test.ts | ✓ 2 tests |
| test/save-procedures.browser.test.ts | ✓ 1 test |
| test/mcp-server.test.ts | ✓ 48 tests |
| test/flow-split.test.ts | ✓ 24 tests |
| test/shape-gate.test.ts | ✓ 26 tests |
| test/rebuild.test.ts | ✓ 9 tests |
| test/runtime-hygiene.test.ts | ✓ 1 test |

## d. Corpus (same box, same fetch)

| | branch 0161104c | main 6e8b60df |
| --- | --- | --- |
| exit code | 0 | 0 |
| rows | 411 | 411 |
| compiled | 311 | 311 |
| refused | 82 | 82 |
| incomplete | 18 | 18 |
| crashed | 0 | 0 |
| compile rate (scorable) | 79.3% (311/392) | 79.3% (311/392) |

Lint totals (total hits, summed over rows):

| lint | branch | main |
| --- | ---: | ---: |
| gate-before-goto | 6 | 6 |
| frozen-literal | 377 | 377 |
| own-output-slot | 68 | 68 |
| demoted-pin | 15 | 15 |
| dead-read | 114 | 114 |
| frozen-locator-id | 1651 | 1651 |

The gate's own "movement" section compares each branch with its own compile log (including 5 "newly-refusing"). Both sides show the same section, and it is informational only.

## e. Branch vs main, keyed by runid

- Rows compared: 411 (both sides have the same set of runids).
- Status changes (main -> branch): **0**.
- Per-row lint-total differences: **0**.
- compiled -> refused: none.

## Verdict

PASS: a, b and c had 0 failures, and no runid went from compiled to refused.

Snapshot: bench/corpus-snapshots/dx-0161104c.json
