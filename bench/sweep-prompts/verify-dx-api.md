Verify the code on branch `feat/dx-api` in the cloud (the dev box is short of memory), then publish a short report. Do NOT change any source or test file, and do NOT push to main or to feat/dx-api (publish only the results branch).

1. Check out the branch and build it:
   git fetch origin && git checkout -B feat/dx-api origin/feat/dx-api
   (The box's local clone can be an unrelated old history; never pull --ff-only onto it, and never push main.) Record `git log --oneline -1`. It must contain the DX pass (`test -f src/spec/flow-set.ts && test -f src/cli/help.ts && test -f src/spec/fixture.ts && test -f src/shared/declared-outputs.ts && test -f src/cli/session.ts && test -f src/cli/init.ts && test -f src/spec/emit-origin.ts && grep -q 'finish_recording' src/mcp/tools.ts`), else STOP and report. Then:
   npm ci && npm run build && npx playwright install --with-deps chromium
   Start every long command with the Bash tool's run_in_background: true and wait for its completion notification. Do NOT use the Monitor tool, and do not chain `sleep`. Do not end your turn while a command runs, not even to wait for a notification.
BROWSER (mandatory): this repo's @playwright/test wants a specific Chromium revision. The box may ship an
older one under /opt/pw-browsers. Run `npx playwright install --with-deps chromium` and confirm the
revision it installed is the one the tests use (`ls ~/.cache/ms-playwright` or PLAYWRIGHT_BROWSERS_PATH).
If the tests cannot find it, point SITELOOPER_EXECUTABLE at that chrome binary, never at an older one.
Record the Chromium revision the tests actually ran in the report.

2. Run each check with its output tee'd to /tmp/v/<name>.log (mkdir -p /tmp/v first):
   c. FIRST, on the fresh box, before a and b: BP_PARITY_TESTS=1 timeout 2700 npx vitest run test/execution-parity.test.ts --pool=forks --poolOptions.forks.maxForks=1 2>&1 | tee /tmp/v/parity.log
      (It takes about 34 minutes; a run killed before 45 minutes is not a hang. Record the exit code and wall time.)
   a. npx vitest run --pool=forks --poolOptions.forks.maxForks=4 2>&1 | tee /tmp/v/suite.log
   b. BP_BROWSER_TESTS=1 npx vitest run --pool=forks --poolOptions.forks.maxForks=2 2>&1 | tee /tmp/v/browser.log
      Report these by name and result: test/spec-fixture.browser.test.ts, test/flow-split.browser.test.ts, test/origin-rebase.browser.test.ts, test/record-save.browser.test.ts, test/assert-e2e.browser.test.ts, test/fault-readiness.browser.test.ts (if present), test/fixup-e2e.browser.test.ts (if present), test/execution-browser.test.ts, test/cli-acceptance.test.ts, test/declared-outputs.test.ts, test/flow-lookup.test.ts, test/cli-session.test.ts, test/repair-propose-cli.test.ts, test/rerecord-declared.browser.test.ts, test/save-procedures.browser.test.ts, test/mcp-server.test.ts, test/flow-split.test.ts, test/shape-gate.test.ts, test/rebuild.test.ts, test/runtime-hygiene.test.ts.
      If a test fails in b, re-run that file alone once with maxForks=1 and report both results (this box can be load-sensitive).
   d. Corpus at this branch and at main 6e8b60df, same box, same fetch:
      PWD="$(pwd)" APP_PASSWORD=bench-admin-pass node bench/corpus-check.mjs --out /tmp/v/corpus.json --quiet 2>&1 | tee /tmp/v/corpus.log
      PWD="$(pwd)" APP_PASSWORD=bench-admin-pass node bench/corpus-check.mjs --no-fetch --at 6e8b60df --out /tmp/v/corpus-main.json --quiet 2>&1 | tee /tmp/v/corpus-main.log
      (No app, no model. This branch splits each runtime flow file into flow, data and shared runtime files, adds declared outputs and credential filtering, and rewrites same-origin URLs to a run-time origin. Compile success per store must not change. The gate's comparison with bench/corpus-baseline.json may be stale, so its lint-total "FAIL" is informational only.)
   e. Compare /tmp/v/corpus.json with /tmp/v/corpus-main.json keyed by `runid`, field `status`, and the per-row lint totals. List every runid whose status changed (main -> branch) and any lint total that differs. A compiled -> refused change fails; a refused -> compiled change is listed and allowed.
3. Write bench/verify-reports/dx-api.md containing:
   - the commit;
   - for a-c: the "Test Files" and "Tests" summary lines, plus the name and the first 30 lines of the error for every failing test;
   - for d/e: the row count, the number changed, each change, and the lint totals on both sides;
   - an overall PASS or FAIL (PASS only if a-c have 0 failures (a failure that passes on its single-file re-run counts as a flake, listed but not failing) and no runid in e went from compiled to refused).
   Copy /tmp/v/corpus.json to bench/corpus-snapshots/dx-<short sha>.json.
4. Publish on a new branch, never main:
   git checkout -b results/verify-dx-api-3 && git add bench/verify-reports bench/corpus-snapshots && git commit -m "verify dx-api 3" && git push -u origin results/verify-dx-api-3
5. Your final message: the overall PASS/FAIL and the report's contents.
RULES: if a check fails, report it; do not retry more than once, and do not try to fix anything.
