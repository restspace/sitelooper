# Smoke: 0.9.0 command surface on feat/dx-api (live, repair-desk)

- Commit: `4bd073d8 Tests: pins follow origin-relative runtime urls; allowlist dx-a2 syntax classes`
- Date: 2026-12-08. Model `deepseek/deepseek-v4.1-flash` via openrouter (provider pinned to DeepSeek), fallback `openai/gpt-6-luna`.
- Setup: `/tmp/setup.log` ended `EXIT 0`. `npm ci && npm run build` on feat/dx-api: exit 0. Required files (session.ts, fixture.ts, declared-outputs.ts) all present. App at http://127.0.0.1:4180/ returned 200.
- Project: /tmp/proj, @playwright/test pinned to the repo's version, plus typescript, `testDir: './tests'`, baseURL 127.0.0.1:4180, chromium, retries 0.

## Overall: **FAIL**

The only failure is S14: `sl repair` exited **4** (outcome `not-verified`), not 0. Every other step matched expectations, but S10 needed the flow's credential env vars set (see the S10 row and the notes).

## Steps

| Step | Command | Exit | Key output |
|---|---|---|---|
| S1 | `sl init` | 0 | Created sitelooper.config.json. Detected `playwright.config.ts` and `targetUrl: http://127.0.0.1:4180 (from baseURL)`. Isolation reset added afterwards with node (file below). |
| S2 | `sl init` (again) | **5** | `sitelooper.config.json already exists; edit it, or run sitelooper init --force to overwrite it` |
| S3 | `sl record ticket http://127.0.0.1:4180/` | 0 | `recording "ticket" in session ticket: Repair Desk - http://127.0.0.1:4180/#/login` |
| S4 | `sl var runid=smk1` | 0 | stderr `session: ticket`. Output `vars: runid=smk1` |
| S5 | `sl do 'Sign in with email {{env:TEST_USER}} and password {{env:APP_PASSWORD}} and verify the tickets list is visible' --json` | 0 | stderr `session: ticket`. status **success**: "Signed in ... landed on /#/tickets. The tickets list is visible: heading "Repair tickets" ... "Showing 1–10 of 13" ..." (5 turns, about 16 s) |
| S6 | `sl do "Create a ticket titled 'smk1 Smoke Ticket'; verify it appears in the ticket list and report its reference" --output ticket_ref --json` | 0 | stderr `session: ticket`. status **success**. `report.evidence.values.ticket_ref = "RD-1015"` (key present, as expected). Summary: "Created the ticket via the New ticket dialog ... reference RD-1015, status Draft ... count rose from 13 to 14." |
| S7 | `sl assert "the ticket list shows 'smk1 Smoke Ticket'" --json` | 0 | stderr `session: ticket`. status **success**: "first row's Title cell reads exactly "smk1 Smoke Ticket" (wait_for text_equals held)". |
| S8 | `sl save --json` | 0 | stderr `session: ticket`. outcome success. Flow has 3 steps, vars [runid]. Bundle written to `/tmp/proj/.sitelooper/flows/ticket.json` (64.9 KB). One non-fatal flow warning: "26 other value(s) the run saw survived unslotted, judged by shape only" (e.g. RD-1015, Not recorded, 2026-12-08 in the create step's requireText/reportTemplate). |
| S9 | `sl build ticket --var runid=smoke-{n} --json 2>&1 \| tee /tmp/proj/build.log` | 0 | `converge: converged — round 1: the compiled spec passed` (0 model turns). Readiness ran 3/3 executions. Outcome **verified** (stage spec-verified), 0 blockers, 0 warnings. Spec check: "passed in 13 s, 0 drift". Wrote ticket.flow.ts, ticket.flow.data.ts, ticket.spec.ts, ticket.readiness.json, _sitelooper/runtime-2d197b9c.ts |
| S10 | reset, then `npx playwright test` with RUNID unset | 0 (see note) | `1 passed (12.5s)`. This needs TEST_USER and APP_PASSWORD. With no environment at all it fails up front with `missing required flow inputs: APP_PASSWORD, TEST_USER` (exit 1). With only those two set (RUNID, all SITELOOPER_* vars and OPENROUTER_API_KEY unset) it passes. |
| S11 | add `expect(outputs.ticket_ref).toBeTruthy();`, then `npx tsc --noEmit --strict --module esnext --moduleResolution bundler --target es2022 --skipLibCheck tests/sitelooper/ticket.spec.ts` | 0 | No tsc errors. Reset + `npx playwright test`: `1 passed (11.9s)`. Negative check (tests/typecheck-neg.ts): exit 1, `error TS2339: Property 'not_declared' does not exist on type 'Outputs'.` Scratch file deleted. |
| S12 | reset, `SITELOOPER_TARGET_URL=http://localhost:4180/ npx playwright test` | 0 | `1 passed (11.7s)` |
| S13 | `sl verify tests/sitelooper/ticket.flow.ts --var runid=ver-{n} --json` | 0 | Readiness 3/3. Outcome **verified**, 0 blockers, 0 warnings. |
| S14 | `sl repair tests/sitelooper/ticket.flow.ts --var runid=rep-{n} --json` | **4** | Live run 3/3 steps success, 0 drift ("converge 1/1: ... clean"). It still wrote a proposal at `tests/sitelooper/ticket.repair.json` (candidate promotions on 01-signin, see notes). The proposal's spec check **failed**: `ticket.proposal-c53f678b.spec.ts:6 — expect(received).toBeTruthy() Received: undefined`. Verdict text: "this is an emitter defect, not drift: the live replay passed this step". Outcome `not-verified`. |
| S14b | `sl repair tests/sitelooper/ticket.flow.ts --dry-run` | **5** | `repair --dry-run was removed: repair now always writes a checked proposal ...` |
| S15 | `sl compile ticket --style readable --out tests/readable --json`, reset, `npx playwright test tests/readable` | 0 / 0 | Compiled (148-line ticket.flow.ts + spec). Warning: "readable style: each action uses one recorded locator and has no run-time fallback". Playwright: `1 passed (1.7s)`. |

### Final sitelooper.config.json (after S1 edit)
```json
{
  "targetUrl": "http://127.0.0.1:4180",
  "playwright": { "config": "playwright.config.ts" },
  "vars": {},
  "bundleDir": ".sitelooper/flows",
  "outputDir": "tests/sitelooper",
  "verificationRuns": 3,
  "isolation": { "reset": "node /home/user/sitelooper/bench/reset-app.mjs --target repairdesk" }
}
```

### S9 files (`wc -l`)
```
tests/sitelooper/ticket.flow.data.ts          2044   (63 KB)
tests/sitelooper/ticket.flow.ts               1612   (123 KB)
tests/sitelooper/ticket.spec.ts                  6
tests/sitelooper/_sitelooper/runtime-2d197b9c.ts 13281 (650 KB)
tests/sitelooper/ticket.readiness.json        (4.7 KB)
```

### tests/sitelooper/ticket.spec.ts (verbatim, as built)
```ts
import { test, expect } from './ticket.flow';

test('ticket', async ({ flow }) => {
  const outputs = await flow.run();
  // Your assertions. This file is yours: sitelooper never rewrites it.
});
```

## Step 5: names and help (no model)

| Command | Exit | First lines |
|---|---|---|
| `sl --help` | 0 | `sitelooper - author browser tests with an agent; run compiled tests with Playwright` / (blank) / `Workflow:  record <name> <url> -> do "<outcome>" ... -> save -> build <name> -> verify <name.flow.ts>` |
| `sl help build` | 0 | `usage: sitelooper build <flow-or-bundle> [--var k=v] [--converge [N] \| --no-converge]` / (blank) / `Options:` |
| `sl procedures list` | 0 | `http://127.0.0.1:4180` / `s_07395a  provisional  1 steps  1/1 (100%)` / `the ticket list shows '{{v1}}'` |
| `sl skills list` | 0 | same output as `procedures list` (alias works) |
| `sl bogus` | **5** | `sitelooper: unknown command "bogus"; run sitelooper --help for the commands` |
| `sl doctor` | 0 | `OK node v22.23.5` / `OK home /tmp/sl-home` / `OK browser launches headless via channel chrome` |

## Notes / surprises

1. **S14 repair fails its own proposal check on a healthy flow.** The live replay was clean, but repair still promoted candidates on 01-signin (`[data-testid="ticket-row-t12"] a` etc.). These are rows the sign-in step only *observed*. The candidate spec then lost `outputs.ticket_ref` (undefined), so the user's S11 assertion failed and repair exited 4. The tool calls this an emitter defect. The same assertion passes against the built flow (S11, S12), so the regression is in the repair candidate's output plumbing, or in how the proposal spec gets its outputs. Expected: exit 0 with nothing to repair.
2. **Repair leaves files in the output dir:** `ticket.proposal-c53f678b.flow.ts`, `ticket.proposal-c53f678b.flow.data.ts`, `ticket.repair.json` and the check workspace `.sitelooper-check-ZvWBhH/` (trace.zip, pw-report.json) all stay in tests/sitelooper/. `npx playwright test --list` still shows only the 2 intended specs.
3. **S10 "no environment":** the compiled spec rightly requires the `{{env:...}}` credentials (TEST_USER, APP_PASSWORD) and fails fast with a clear message when they are missing. RUNID is not needed (the runid var has a default). This counts as a pass on the intended reading: no sitelooper/RUNID env, credentials supplied.
4. The reported version is **0.8.1** (`sitelooper --version`, compiler.version), even though the branch is described as the 0.9.0 surface. The version bump is probably still pending.
5. The recorded literal `smk1` was turned into the `{{runid}}` slot. Repair's replay created "rep-0 Smoke Ticket", so `--var runid=...-{n}` works.
6. 01-signin's declared outputs include incidental row refs (`second_ticket_ref`, `fourth_ticket_ref`, ...) that came from the model's evidence. This is harmless but noisy, and it feeds the repair promotions in note 1.
7. `procedures list` shows only the assert procedure (s_07395a) for this origin, not the sign-in and create procedures. That may be by design (provisional only?), but it is worth checking.
8. The S5 batch had one failed `click` step (4.1 s), which the agent recovered on the next turn.
