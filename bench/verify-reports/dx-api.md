# verify dx-api (run 2)

- Commit: `cb6e4885 verify prompt: re-run on the fixed branch, new results branch` (branch `feat/dx-api`, DX-pass file check OK)
- Box: cloud, 4 vCPU, 15 GB RAM
- Chromium: @playwright/test 1.61.1 → playwright chromium **v1228** (Chrome for Testing 149.0.7827.55), installed by `npx playwright install --with-deps chromium` into `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers`; tests resolved `/opt/pw-browsers/chromium-1228/chrome-linux64/chrome`. SITELOOPER_EXECUTABLE not set (not needed).

## Overall: **FAIL**

`test/assert-e2e.browser.test.ts` fails 3 tests in the browser run (b), and fails the same 3 on the single-file re-run, so it's not a flake. Corpus (d/e) is unchanged.

## c. Parity (`BP_PARITY_TESTS=1`, maxForks=1): PASS
```
 Test Files  1 passed (1)
      Tests  214 passed (214)
```
Exit code 0, wall time 1790 s (~30 min).

## a. Full suite (maxForks=4): PASS
```
 Test Files  244 passed | 42 skipped (286)
      Tests  3928 passed | 521 skipped (4449)
```

## b. Browser suite (`BP_BROWSER_TESTS=1`, maxForks=2): FAIL
```
 Test Files  1 failed | 283 passed | 2 skipped (286)
      Tests  3 failed | 4231 passed | 215 skipped (4449)
```
Single-file re-run of test/assert-e2e.browser.test.ts (maxForks=1): **FAIL**, same 3 tests
```
 Test Files  1 failed (1)
      Tests  3 failed | 7 passed (10)
```

Named files:

| file | result |
| --- | --- |
| test/spec-fixture.browser.test.ts | pass (11) |
| test/flow-split.browser.test.ts | pass (2) |
| test/origin-rebase.browser.test.ts | pass (1) |
| test/record-save.browser.test.ts | pass (1) |
| test/assert-e2e.browser.test.ts | **FAIL (3 of 10), re-run FAIL (3 of 10)** |
| test/fault-readiness.browser.test.ts | pass (2) |
| test/fixup-e2e.browser.test.ts | pass (6) |
| test/execution-browser.test.ts | pass (25) |
| test/cli-acceptance.test.ts | pass (11) |
| test/declared-outputs.test.ts | pass (33) |
| test/flow-lookup.test.ts | pass (8) |
| test/cli-session.test.ts | pass (22) |
| test/repair-propose-cli.test.ts | pass (5) |
| test/rerecord-declared.browser.test.ts | pass (2) |
| test/save-procedures.browser.test.ts | pass (1) |
| test/mcp-server.test.ts | pass (48) |
| test/flow-split.test.ts | pass (24) |
| test/shape-gate.test.ts | pass (26) |
| test/rebuild.test.ts | pass (9) |

### Failures (complete error output, all under 30 lines)

All three have the same cause: the emitted flow `.mjs` imports its split-out `./<name>.flow.data` module, and that file doesn't exist next to it in the test's temp directory. The flow/data split looks incomplete on the assert path, either in what gets written or in the import specifier (the extension may be missing).

1. `sitelooper assert, end to end > compiles to an artifact whose assert steps pass on the good page and throw the assertion failure on the others`
```
Error: Cannot find module './assert-e2e.flow.data' imported from '/home/user/sitelooper/test/.assert-e2e-eFDLGi/assert-e2e.flow.mjs'
 ❯ test/.assert-e2e-eFDLGi/assert-e2e.flow.mjs:6:1

Caused by: Error: Failed to load url ./assert-e2e.flow.data (resolved id: ./assert-e2e.flow.data) in /home/user/sitelooper/test/.assert-e2e-eFDLGi/assert-e2e.flow.mjs. Does the file exist?
 ❯ loadAndTransform node_modules/vite/dist/node/chunks/config.js:22739:33
```
2. `sitelooper assert, end to end > threads an expected value an earlier step reported: the replay checks this run's value, not the recording's`
```
Error: Cannot find module './assert-e2e-ref.flow.data' imported from '/home/user/sitelooper/test/.assert-e2e-eFDLGi/assert-e2e-ref.flow.mjs'
 ❯ test/.assert-e2e-eFDLGi/assert-e2e-ref.flow.mjs:6:1

Caused by: Error: Failed to load url ./assert-e2e-ref.flow.data (resolved id: ./assert-e2e-ref.flow.data) in /home/user/sitelooper/test/.assert-e2e-eFDLGi/assert-e2e-ref.flow.mjs. Does the file exist?
 ❯ loadAndTransform node_modules/vite/dist/node/chunks/config.js:22739:33
```
3. `sitelooper assert, end to end > a session of nothing but assertions exports and replays: one sentence issued twice is two steps on one procedure`
```
Error: Cannot find module './assert-e2e-only.flow.data' imported from '/home/user/sitelooper/test/.assert-e2e-eFDLGi/assert-e2e-only.flow.mjs'
 ❯ test/.assert-e2e-eFDLGi/assert-e2e-only.flow.mjs:6:1

Caused by: Error: Failed to load url ./assert-e2e-only.flow.data (resolved id: ./assert-e2e-only.flow.data) in /home/user/sitelooper/test/.assert-e2e-eFDLGi/assert-e2e-only.flow.mjs. Does the file exist?
 ❯ loadAndTransform node_modules/vite/dist/node/chunks/config.js:22739:33
```
(The re-run printed the same errors, with temp dir `.assert-e2e-ieQ0gd`.)

## d/e. Corpus: branch cb6e4885 vs main 6e8b60df (same box, same fetch): PASS

- Rows: 411 on both sides
- Status counts are the same on both sides: compiled 311, refused 82, incomplete 18
- Runids whose status or any per-row lint total changed: **0**
- compiled → refused: none

Lint totals:

| lint | main 6e8b60df | branch cb6e4885 |
| --- | --- | --- |
| gate-before-goto | 6 | 6 |
| frozen-literal | 377 | 377 |
| own-output-slot | 68 | 68 |
| demoted-pin | 15 | 15 |
| dead-read | 114 | 114 |
| frozen-locator-id | 1651 | 1651 |

Snapshot: `bench/corpus-snapshots/dx-cb6e4885.json`
