Run a LIVE end-to-end smoke test of the new 0.9.0 command surface on branch `feat/dx-api`, against the in-repo repair-desk app on this box, then publish a short report. Do NOT change any source or test file, and do NOT push to main or to feat/dx-api (publish only the results branch). This is a small test: two recorded instructions and one assert, a few cents of model spend.

1. Code and setup:
   git fetch origin && git checkout -B feat/dx-api origin/feat/dx-api
   (The box's local clone can be an unrelated old history; never pull --ff-only onto it, and never push main.) Record `git log --oneline -1`; `test -f src/cli/session.ts && test -f src/spec/fixture.ts && test -f src/shared/declared-outputs.ts` must succeed, else STOP and report.
   Setup ALREADY RAN before this session (the environment's setup script ran bench/cloud-setup.sh and logged to /tmp/setup.log). Do NOT run bench/cloud-setup.sh yourself. Check `tail -5 /tmp/setup.log` ends with `EXIT 0`; if not, paste `tail -40 /tmp/setup.log` verbatim and STOP. The setup built the default branch: run `npm ci && npm run build` now so dist/ is feat/dx-api.
   Confirm the app answers: `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4180/` prints 200 (or a redirect code).
   Environment: do NOT edit ~/.bashrc or any shell startup file. Put these exports in /tmp/smoke-env.sh and source it at the start of every command that needs them:
     export SITELOOPER_PROVIDER=openrouter
     export SITELOOPER_MODEL=deepseek/deepseek-v4.1-flash
     export SITELOOPER_FALLBACK_MODEL=openai/gpt-6-luna
     export SITELOOPER_EXTRA_BODY='{"provider":{"only":["DeepSeek"]}}'
     export SITELOOPER_HOME=/tmp/sl-home
     export TEST_USER=bench@example.com
     export APP_PASSWORD="$(node -e "import('$PWD/bench/app-defaults.mjs').then(m=>process.stdout.write(m.APP_DEFAULTS.repairdesk.APP_PASSWORD))")"
     alias sl="node $PWD/bin/sitelooper.js"   # or define a function sl() { node <repo>/bin/sitelooper.js "$@"; }
   (OPENROUTER_API_KEY is already in the environment. NEVER print either secret, write it to a report, or put it on a command line other than through these exports.)
   Start every long command with run_in_background: true and wait for its completion notification. Do NOT use the Monitor tool, do not chain `sleep`, and do not end your turn while a command runs, not even to wait for a notification.

2. A fresh project, outside the repo:
   mkdir -p /tmp/proj && cd /tmp/proj && npm init -y >/dev/null
   npm i -D @playwright/test@"$(node -p "require('<repo>/node_modules/@playwright/test/package.json').version")" typescript
   Write /tmp/proj/playwright.config.ts with `testDir: './tests'`, `use: { baseURL: 'http://127.0.0.1:4180' }`, one chromium project, `retries: 0`.
   S1. `sl init` -- paste its output. Expected: it detects playwright.config.ts and the baseURL. Then set isolation by editing sitelooper.config.json with node: `"isolation": { "reset": "node <repo>/bench/reset-app.mjs --target repairdesk" }` (keep the rest). Paste the final file.
   S2. `sl init` again -- expected exit 5 ("already exists"). Record the exit code.

3. Record with the new verbs (reset the app first: `node <repo>/bench/reset-app.mjs --target repairdesk`):
   S3. sl record ticket http://127.0.0.1:4180/
   S4. sl var runid=smk1          (no --session: it must use the current session; stderr shows "session: ticket")
   S5. sl do 'Sign in with email {{env:TEST_USER}} and password {{env:APP_PASSWORD}} and verify the tickets list is visible' --json
   S6. sl do "Create a ticket titled 'smk1 Smoke Ticket'; verify it appears in the ticket list and report its reference" --output ticket_ref --json
       Expected: the report details contain the key ticket_ref.
   S7. sl assert "the ticket list shows 'smk1 Smoke Ticket'" --json
   S8. sl save --json     Expected: the flow saved and the bundle written to /tmp/proj/.sitelooper/flows/ticket.json.
   For each of S3-S8 record the exit code, the report status and summary (from --json), and any stderr line starting with "session:" or "warning". Use single quotes around instructions that hold {{env:...}} markers.
   If S5 or S6 fails, retry it ONCE in the same session with the same text; if it still fails, report and skip to step 6.

4. Build and run:
   S9.  sl build ticket --var runid=smoke-{n} --json 2>&1 | tee /tmp/proj/build.log   (convergence and readiness use the isolation reset)
        Record the exit code, readiness outcome, and the files it wrote. `ls -la tests/sitelooper tests/sitelooper/_sitelooper` and `wc -l` of every .ts file there. Paste tests/sitelooper/ticket.spec.ts verbatim.
   S10. Reset the app, then with RUNID unset: `env -u RUNID -u SITELOOPER_PROVIDER -u SITELOOPER_MODEL -u SITELOOPER_FALLBACK_MODEL -u SITELOOPER_EXTRA_BODY -u SITELOOPER_HOME -u OPENROUTER_API_KEY npx playwright test` (TEST_USER and APP_PASSWORD stay set: the {{env:}} markers need them) -- expected pass. Then once with TEST_USER and APP_PASSWORD also unset -- expected a fast failure naming both. Record both result lines.
   S11. Typed outputs: append to the test body in tests/sitelooper/ticket.spec.ts the line `expect(outputs.ticket_ref).toBeTruthy();` (keep everything else), then `npx tsc --noEmit --strict --module esnext --moduleResolution bundler --target es2022 --skipLibCheck tests/sitelooper/ticket.spec.ts` -- expected no errors. Reset and `npx playwright test` again -- expected pass. Negative check: write a scratch file tests/typecheck-neg.ts containing `import type { Outputs } from './sitelooper/ticket.flow'; const o = {} as Outputs; o.not_declared;` and confirm the same tsc command on it reports an error for not_declared; delete the scratch file afterwards.
   S12. Another origin: reset, then `SITELOOPER_TARGET_URL=http://localhost:4180/ npx playwright test` (localhost is a different origin from 127.0.0.1) -- expected pass.
   S13. sl verify tests/sitelooper/ticket.flow.ts --var runid=ver-{n} --json -- record exit code and readiness outcome.
   S14. sl repair tests/sitelooper/ticket.flow.ts --var runid=rep-{n} --json (the spec now carries the S11 `expect(outputs.ticket_ref)` line) -- expected: exit 0, either with nothing to repair or with a proposal at tests/sitelooper/ticket.repair.json whose candidate spec check PASSED (locator promotions from a clean run are fine). Record which, and list what repair left in tests/sitelooper/ (a proposal and its staged candidate are expected; a `.sitelooper-check-*` workspace is not). If a proposal was written, run `sl repair apply tests/sitelooper/ticket.repair.json`, reset, and `npx playwright test` -- expected pass. Then `sl repair tests/sitelooper/ticket.flow.ts --dry-run` -- expected exit 5.
   S15. Readable style: sl compile ticket --style readable --out tests/readable --json, reset, then `npx playwright test tests/readable` -- record the result.

5. Names and help (no model): record exit codes and the first 3 lines of output (the FULL output for `sl procedures list`) for `sl --help`, `sl help build`, `sl procedures list`, `sl skills list`, `sl bogus` (expected 5), `sl doctor`.

6. Write bench/verify-reports/smoke-dx-api.md with: the commit, every S-step's command (as written above, no secret values), exit code, and the key output, an overall PASS/FAIL (PASS only if S1, S3-S10, S12, S13, S15 succeed, S2 exits 5, S11's positive check passes and its negative check errors, and S14 exits 0 for the repair and 5 for --dry-run), and notes on anything surprising. Do not paste environment variable values or the contents of any file under /tmp/sl-home.
7. Publish on a new branch, never main, and do this BEFORE anything else after writing the report:
   cd <repo> && git checkout -b results/smoke-dx-api-2 && git add bench/verify-reports/smoke-dx-api.md && git commit -m "smoke dx-api 2" && git push -u origin results/smoke-dx-api-2
   If the push is denied, report that and stop; do not retry.
8. Your final message: the overall PASS/FAIL and the report's contents.
RULES: do not try to fix anything in the code. A failing step is a result; report it with its output.
