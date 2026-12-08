# verify dx-api — 4bd073d8

**Overall: FAIL.** Three tests in `test/assert-e2e.browser.test.ts` fail. They fail the same way on the full browser run and on the single-file re-run, so they are not a flake. The corpus has no compiled → refused change.

## Commit

`4bd073d8 Tests: pins follow origin-relative runtime urls; allowlist dx-a2 syntax classes` (branch `feat/dx-api`)

All the DX-pass checks passed: `src/spec/flow-set.ts`, `src/cli/help.ts`, `src/spec/fixture.ts`, `src/shared/declared-outputs.ts`, `src/cli/session.ts`, `src/cli/init.ts` and `src/spec/emit-origin.ts` exist, and `src/mcp/tools.ts` contains `finish_recording`.

## Environment

- Cloud box with 4 vCPU and 15 GiB RAM. `npm ci`, `npm run build` and `npx playwright install --with-deps chromium` all exited 0.
- @playwright/test and playwright-core are 1.61.1. Both want chromium revision **1228**, which is Chrome for Testing 149.0.7827.55.
- The box shipped chromium-1243 under `/opt/pw-browsers` (`PLAYWRIGHT_BROWSERS_PATH`). It also has a system `google-chrome`, which is Chrome for Testing 158.0.8127.88. The install added `/opt/pw-browsers/chromium-1228` and `chromium_headless_shell-1228`. `chromium.executablePath()` resolves to `/opt/pw-browsers/chromium-1228/chrome-linux64/chrome`.
- The daemon tries the `chrome` channel first, which would launch the system Chrome 158. So every run set `SITELOOPER_EXECUTABLE=/opt/pw-browsers/chromium-1228/chrome-linux64/chrome`.
- **The tests ran on chromium revision 1228 (149.0.7827.55).**

## c. Parity (run first, on the fresh box)

`BP_PARITY_TESTS=1 timeout 2700 npx vitest run test/execution-parity.test.ts --pool=forks --poolOptions.forks.maxForks=1`

Exit code 0, wall time 1728 s (about 28.8 min).

```
 Test Files  1 passed (1)
      Tests  214 passed (214)
```

## a. Suite

`npx vitest run --pool=forks --poolOptions.forks.maxForks=4`

Exit code 0, wall time 90 s.

```
 Test Files  244 passed | 40 skipped (284)
      Tests  3919 passed | 517 skipped (4436)
```

## b. Browser

`BP_BROWSER_TESTS=1 npx vitest run --pool=forks --poolOptions.forks.maxForks=2`

Exit code 1, wall time 913 s.

```
 Test Files  1 failed | 281 passed | 2 skipped (284)
      Tests  3 failed | 4218 passed | 215 skipped (4436)
```

Re-run of the failing file alone (`test/assert-e2e.browser.test.ts`, maxForks=1): exit code 1, 127 s.

```
 Test Files  1 failed (1)
      Tests  3 failed | 7 passed (10)
```

### Named files

| file | result |
| --- | --- |
| test/spec-fixture.browser.test.ts | ✓ 10 tests |
| test/flow-split.browser.test.ts | ✓ 2 tests |
| test/origin-rebase.browser.test.ts | ✓ 1 test |
| test/record-save.browser.test.ts | ✓ 1 test |
| test/assert-e2e.browser.test.ts | **✗ 3 of 10 failed (full run); ✗ 3 of 10 failed (single-file re-run)** |
| test/fault-readiness.browser.test.ts | ✓ 2 tests |
| test/fixup-e2e.browser.test.ts | ✓ 6 tests |
| test/execution-browser.test.ts | ✓ 25 tests |
| test/cli-acceptance.test.ts | ✓ 11 tests |
| test/declared-outputs.test.ts | ✓ 29 tests |
| test/flow-lookup.test.ts | ✓ 8 tests |
| test/cli-session.test.ts | ✓ 22 tests |
| test/repair-propose-cli.test.ts | ✓ 5 tests |
| test/mcp-server.test.ts | ✓ 48 tests |
| test/flow-split.test.ts | ✓ 22 tests |
| test/shape-gate.test.ts | ✓ 26 tests |
| test/rebuild.test.ts | ✓ 9 tests |

### Failures (identical on both runs)

```
 FAIL  test/assert-e2e.browser.test.ts > sitelooper assert, end to end > compiles to an artifact whose assert steps pass on the good page and throw the assertion failure on the others
Error: Cannot find module './assert-e2e.flow.data' imported from '/home/user/sitelooper/test/.assert-e2e-1QxMYT/assert-e2e.flow.mjs'
 ❯ test/.assert-e2e-1QxMYT/assert-e2e.flow.mjs:6:1

Caused by: Error: Failed to load url ./assert-e2e.flow.data (resolved id: ./assert-e2e.flow.data) in /home/user/sitelooper/test/.assert-e2e-1QxMYT/assert-e2e.flow.mjs. Does the file exist?
 ❯ loadAndTransform node_modules/vite/dist/node/chunks/config.js:22739:33
```

```
 FAIL  test/assert-e2e.browser.test.ts > sitelooper assert, end to end > threads an expected value an earlier step reported: the replay checks this run's value, not the recording's
Error: Cannot find module './assert-e2e-ref.flow.data' imported from '/home/user/sitelooper/test/.assert-e2e-1QxMYT/assert-e2e-ref.flow.mjs'
 ❯ test/.assert-e2e-1QxMYT/assert-e2e-ref.flow.mjs:6:1

Caused by: Error: Failed to load url ./assert-e2e-ref.flow.data (resolved id: ./assert-e2e-ref.flow.data) in /home/user/sitelooper/test/.assert-e2e-1QxMYT/assert-e2e-ref.flow.mjs. Does the file exist?
 ❯ loadAndTransform node_modules/vite/dist/node/chunks/config.js:22739:33
```

```
 FAIL  test/assert-e2e.browser.test.ts > sitelooper assert, end to end > a session of nothing but assertions exports and replays: one sentence issued twice is two steps on one procedure
Error: Cannot find module './assert-e2e-only.flow.data' imported from '/home/user/sitelooper/test/.assert-e2e-1QxMYT/assert-e2e-only.flow.mjs'
 ❯ test/.assert-e2e-1QxMYT/assert-e2e-only.flow.mjs:6:1

Caused by: Error: Failed to load url ./assert-e2e-only.flow.data (resolved id: ./assert-e2e-only.flow.data) in /home/user/sitelooper/test/.assert-e2e-1QxMYT/assert-e2e-only.flow.mjs. Does the file exist?
 ❯ loadAndTransform node_modules/vite/dist/node/chunks/config.js:22739:33
```

Likely cause (from reading the code; nothing was changed): the test's `artifactOf()` helper, `test/assert-e2e.browser.test.ts:161-173`, transpiles only `compiled.flowFile`. It writes that one file as `<flow>.flow.mjs` into a temp dir. This branch splits each runtime flow into `<flow>.flow.ts`, `<flow>.flow.data.ts` and `_sitelooper/runtime-<hash8>.ts`, so the main module's `import './<flow>.flow.data'` has nothing to resolve. The fix belongs in the test helper or the emitter, not in the box. The failure is deterministic.

## d/e. Corpus (branch vs main 6e8b60df, same box, same fetch)

- `node bench/corpus-check.mjs --out /tmp/v/corpus.json --quiet` exited 0.
- `node bench/corpus-check.mjs --no-fetch --at 6e8b60df --out /tmp/v/corpus-main.json --quiet` exited 0.

| | branch 4bd073d8 | main 6e8b60df |
| --- | --- | --- |
| rows | 411 | 411 |
| compiled | 311 | 311 |
| refused | 82 | 82 |
| incomplete | 18 | 18 |
| compile rate | 79.3% (311/392 scorable) | 79.3% (311/392 scorable) |

- Status changes (main → branch), keyed by `runid`: **0**. No compiled → refused change.
- Per-row lint totals that differ: **0**.

| lint | branch | main |
| --- | ---: | ---: |
| gate-before-goto | 6 | 6 |
| frozen-literal | 377 | 377 |
| own-output-slot | 68 | 68 |
| demoted-pin | 15 | 15 |
| dead-read | 114 | 114 |
| frozen-locator-id | 1651 | 1651 |

The gate's own "newly-refusing (5)" table appears identically at both commits: fwrd50, fwod52, fwgr47, fwkb8, fwkb15. It compares against each results branch's original compile log, so it is informational and not a branch regression.

Snapshot: `bench/corpus-snapshots/dx-4bd073d8.json`.

## Verdict

**FAIL.** Parity (c) and the suite (a) are clean, and the corpus (d/e) is unchanged with no compiled → refused change. In the browser run (b), 3 tests in `test/assert-e2e.browser.test.ts` fail on both runs with a missing split `.flow.data` module.
