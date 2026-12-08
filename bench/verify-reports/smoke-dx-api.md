# Smoke test: 0.9.0 command surface (feat/dx-api), run 2

- Date: 2026-12-08
- Commit: `cb6e4885 verify prompt: re-run on the fixed branch, new results branch`
- Required files present: src/cli/session.ts, src/spec/fixture.ts, src/shared/declared-outputs.ts: yes
- Setup log: `tail -5 /tmp/setup.log` ends with `EXIT 0` (it also shows a harmless "failed to connect to the docker API" line just before)
- `npm ci && npm run build`: exit 0 (the package.json version still says `sitelooper@0.8.1`)
- App: `curl http://127.0.0.1:4180/` returned 200
- Models: openrouter, deepseek/deepseek-v4.1-flash (provider pinned to DeepSeek), fallback openai/gpt-6-luna

## Overall: **FAIL**

S15 failed (readable style). Every other gated step passed: S1, S3–S14, and S2 exited 5.

## Steps

| Step | Command | Exit | Result |
|---|---|---|---|
| S1 | `sl init` | 0 | PASS. Detected `playwright.config.ts` and `targetUrl: http://127.0.0.1:4180 (from baseURL)` |
| S2 | `sl init` (again) | **5** | PASS. "…sitelooper.config.json already exists; edit it, or run `sitelooper init --force` to overwrite it" |
| S3 | `sl record ticket http://127.0.0.1:4180/` | 0 | PASS. `recording "ticket" in session ticket: Repair Desk - http://127.0.0.1:4180/#/login` |
| S4 | `sl var runid=smk1` | 0 | PASS. stderr `session: ticket`; `vars: runid=smk1` |
| S5 | `sl do 'Sign in with email {{env:TEST_USER}} and password {{env:APP_PASSWORD}} and verify the tickets list is visible' --json` | 0 | PASS. status `success`; stderr `session: ticket`; 5 turns, 16.6 s |
| S6 | `sl do "Create a ticket titled 'smk1 Smoke Ticket'; verify it appears in the ticket list and report its reference" --output ticket_ref --json` | 0 | PASS. status `success`; `ticket_ref: "RD-1015"` in the report's evidence values; stderr `session: ticket` |
| S7 | `sl assert "the ticket list shows 'smk1 Smoke Ticket'" --json` | 0 | PASS. status `success`; stderr `session: ticket` |
| S8 | `sl save --json` | 0 | PASS. outcome `success`, stage `recorded`; bundle written to `/tmp/proj/.sitelooper/flows/ticket.json` (3 steps, vars `[runid]`) |
| S9 | `sl build ticket --var runid=smoke-{n} --json` | 0 | PASS. converge `converged — round 1: the compiled spec passed`; readiness `verified` (3/3 runs, 3 distinct datasets); outcome `verified`, stage `spec-verified` |
| S10a | `env -u RUNID -u SITELOOPER_* -u OPENROUTER_API_KEY npx playwright test` | 0 | PASS. `1 passed (10.2s)` |
| S10b | same, with TEST_USER and APP_PASSWORD also unset | 1 | PASS (expected failure). `1 failed`, after 95 ms: `Error: missing required flow inputs: APP_PASSWORD, TEST_USER` |
| S11 tsc | `npx tsc --noEmit --strict … tests/sitelooper/ticket.spec.ts` | 0 | PASS. No errors |
| S11 run | reset, then `npx playwright test` | 0 | PASS. `1 passed (10.3s)` |
| S11 neg | the same tsc command on `tests/typecheck-neg.ts` | 1 | PASS (expected error). `error TS2339: Property 'not_declared' does not exist on type 'Outputs'.` Scratch file deleted afterwards |
| S12 | `SITELOOPER_TARGET_URL=http://localhost:4180/ npx playwright test` | 0 | PASS. `1 passed (10.0s)` |
| S13 | `sl verify tests/sitelooper/ticket.flow.ts --var runid=ver-{n} --json` | 0 | PASS. readiness `verified` (3/3), outcome `verified` |
| S14 | `sl repair tests/sitelooper/ticket.flow.ts --var runid=rep-{n} --json` | 0 | PASS. outcome `proposed`: wrote `tests/sitelooper/ticket.repair.json` and candidate `ticket.proposal-7025256f.flow.ts`, and the candidate's spec check PASSED. Runs were 3/3 success with 0 drift. Changes were 2 locator promotions in 01-signin; 02-create and 03-assert had no change |
| S14 apply | `sl repair apply tests/sitelooper/ticket.repair.json` | 0 | `applied /tmp/proj/tests/sitelooper/ticket.flow.ts; no browser executions`. After reset, `npx playwright test` gave `1 passed (10.9s)` |
| S14 dry | `sl repair tests/sitelooper/ticket.flow.ts --dry-run` | **5** | PASS. "repair --dry-run was removed: repair now always writes a checked proposal…" |
| S15 compile | `sl compile ticket --style readable --out tests/readable --json` | **2** | **FAIL**. outcome `blocked`, `compilable: false`. Blocker: "reads ticket_row_text through a recorded frame or scope, which the readable style cannot extract — use the runtime style for this flow, or re-record 02-create as a plain text read." |
| S15 run | reset, then `npx playwright test tests/readable` | 1 | **FAIL**. `1 failed`: at 02-create, `TimeoutError: locator.fill: Timeout 15000ms exceeded … waiting for getByRole('textbox', { name: 'Title *', exact: true })` (readable/ticket.flow.ts:145) |

### Files written by S9

```
tests/sitelooper/
  _sitelooper/runtime-2d197b9c.ts   13281 lines (650 KB)
  ticket.flow.ts                     1419 lines
  ticket.flow.data.ts                1830 lines
  ticket.spec.ts                        6 lines
  ticket.readiness.json
```

`tests/sitelooper/ticket.spec.ts` as generated, before S11:

```ts
import { test, expect } from './ticket.flow';

test('ticket', async ({ flow }) => {
  const outputs = await flow.run();
  // Your assertions. This file is yours: sitelooper never rewrites it.
});
```

### Final config (S1)

```json
{
  "targetUrl": "http://127.0.0.1:4180",
  "playwright": { "config": "playwright.config.ts" },
  "vars": {},
  "bundleDir": ".sitelooper/flows",
  "outputDir": "tests/sitelooper",
  "verificationRuns": 3,
  "isolation": { "reset": "node <repo>/bench/reset-app.mjs --target repairdesk" }
}
```

### What repair left in tests/sitelooper/

- After `sl repair`: `ticket.repair.json`, `ticket.proposal-7025256f.flow.ts`, `ticket.proposal-7025256f.flow.data.ts`, plus the existing files. There was no `.sitelooper-check-*` directory.
- After `repair apply`: the proposal-candidate files were removed. `ticket.repair.json` stays.

## Step 5: names and help (no model)

| Command | Exit | First lines |
|---|---|---|
| `sl --help` | 0 | `sitelooper - author browser tests with an agent; run compiled tests with Playwright` / blank / `Workflow:  record <name> <url> -> do "<outcome>" ... -> save -> build <name> -> verify <name.flow.ts>` |
| `sl help build` | 0 | `usage: sitelooper build <flow-or-bundle> [--var k=v] [--converge [N] \| --no-converge]` / blank / `Options:` |
| `sl skills list` | 0 | `http://127.0.0.1:4180` / `s_0117cc  provisional  6 steps  1/1 (100%)` / `Create a ticket titled '{{v2}}'; …` |
| `sl bogus` | 5 | `sitelooper: unknown command "bogus"; run sitelooper --help for the commands` |
| `sl doctor` | 0 | `OK node v22.23.5` / `OK home /tmp/sl-home` / `OK browser launches headless via channel chrome` |

Full output of `sl procedures list` (exit 0):

```
http://127.0.0.1:4180
  s_0117cc  provisional  6 steps  1/1 (100%)
           Create a ticket titled '{{v2}}'; verify it appears in the ticket list and report its reference
  s_43cd6b  provisional  3 steps  1/1 (100%)
           Sign in with email {{v1}} and password {{v2}} and verify the tickets list is visible
  s_95a7bc  provisional  2 steps  1/1 (100%)
           the ticket list shows '{{v2}}'
  s_bdfde4  provisional  5 steps  1/1 (100%)
           Sign in with email {{v1}} and password {{v2}} and verify the tickets list is visible
store: /tmp/sl-home/skills
```

## Notes and surprises

1. **S15, the readable style, is the only failure.** The compile refused (exit 2, `blocked`) because 02-create reads `ticket_row_text` through a frame or scope. It **still wrote** `tests/readable/ticket.flow.ts` and `ticket.spec.ts`, with a `// TODO` line where that read should be. Running them then failed before the TODO was reached: the readable `fill` on `getByRole('textbox', { name: 'Title *', exact: true })` timed out. The runtime style passes the same step through its fallback locators. Two things to look at:
   - A blocked compile leaves files behind that look runnable.
   - The single recorded locator for the "Title *" field does not match the live page.
2. **S6 `--output ticket_ref`.** The report has no `details` field. `ticket_ref` appears under `report.evidence` (values), which I took as meeting the expectation.
3. **S8 save warnings.** 22 values "survived unslotted, judged by shape only". Among them are the minted reference `RD-1015`, found in `s_0117cc.goal.requireText[0]` and in `reportTemplate.values.ticket_ref`. These did not break build, verify or repair: later runs minted RD-1026 and RD-1027 and still passed.
4. **S14 promotions are tied to the seed data.** Repair promoted `[data-testid="ticket-row-t14"] a` and `[data-testid="ticket-row-t10"] a` to primary locators in 01-signin. They are stable only while the seed data is reset. Also, the procedure in the replayed sign-in was `s_bdfde4` (5 steps), while the recording used `s_43cd6b` (3 steps). Both now appear in `sl procedures list`, and all procedures still show `provisional 1/1` after several passing replays.
5. **Repair workspace left in /tmp.** A `/tmp/sitelooper-repair-51TCum` workspace remained after repair. It is outside the project, so it does not break the S14 criterion.
6. **Secret hygiene.** The generated `tests/sitelooper/_sitelooper/runtime-*.ts` contains the bench app's seed password as a literal inside a doc comment (from `fwrd78`/`fwrd79`/`fwrd83` notes). The same literal is already committed in `src/shared/secrets.ts`, `src/spec/diagnostics.ts` and `src/execution/report.ts`, so the run did not leak it: it comes from the copied runtime source. Still, every user's generated runtime ships that string, and it is worth removing from the source comments. The flow and data files carry only `{{env:…}}` markers.
7. `{n}` in `--var runid=…-{n}` expanded per run, as intended: rep-0 and rep-1.
