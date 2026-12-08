---
name: write-browser-test
description: Write an end-to-end browser test of a web app from a plain-English description of the user journey, and deliver it as a standalone Playwright spec that runs in CI with no model or API key. Use when the user asks for an e2e, browser, UI or Playwright test of a flow (sign in, create, edit, check a list) in an app they can run or reach. Uses the sitelooper CLI, which records each step with a small model in a real browser, compiles the recording and proves the spec with three clean runs.
---

# Write a browser test with sitelooper

sitelooper turns plain-English steps into a committed `@playwright/test` spec. A small model
works each step once in a real browser while sitelooper records durable locators, where each value
came from and what each step changed. `build` compiles that recording and runs the spec three times
against fresh state. The spec it leaves needs only Playwright: no sitelooper, no key, no model.

## 0. Check the setup first

Run these before anything else, and stop to tell the user what is missing:

1. `sitelooper --version`. If the command is not found or prints a version below 0.8.1, ask the
   user before installing: `npm install -g sitelooper@0.8.1` (Node 20 or later).
2. `sitelooper doctor`. It prints the provider, models and browser it will use and why. If it says
   no API key is set, ask the user to set one in their own shell (for example
   `export OPENROUTER_API_KEY=...`) and restart the session. **Never ask the user to paste a key
   into the conversation, and never write a key into a file, a command line or a config.**
3. In the project that will run the tests: `@playwright/test` installed, and a browser
   (`npx playwright install chromium`) unless Chrome or Edge is present.
4. The app must be running and reachable from this machine. Ask for its URL and a test account.
   This works only where you can run shell commands on the user's computer; in a chat without a
   shell, explain the steps instead of running them.

## 1. Plan the flow with the user

Split the journey into **one logical, verifiable outcome per step**, each ending in a check:

- "Sign in as {{env:TEST_USER}} using {{env:TEST_PASSWORD}} and verify the dashboard opens"
- "Create a ticket titled 'demo Bench'; verify it appears in the list and report its id"
- "Open ticket 'demo Bench', set its priority to High and verify the badge shows High"

Rules that decide whether the recording compiles well:

- <!-- fragment:credentials -->**Credentials as markers, in single quotes.** Write `{{env:NAME}}` (or `{{totp:NAME}}` for a one-time code) exactly, inside SINGLE quotes in the shell, and export the values before the session starts. Never `$NAME`: the shell would expand it inside double quotes and the secret itself would be recorded.<!-- /fragment:credentials -->
- **Values in the instruction text.** A name, amount or date written in the instruction becomes a
  parameter. Declare the value that must differ between runs with `var runid=demo`; every `demo` in
  later instructions becomes a `{{runid}}` slot, so each test run creates fresh records. 
  <!-- fragment:runid -->Write the run id as its own word or segment (`Speaker r1`, `test.r1@example.com`, `test-speaker-r1`), never glued inside a word (`testspeakerr1`): inside a word it is not recognised and stays the first run's value.<!-- /fragment:runid --> Never leave fields for the agent to fill with test data it
  makes up: a value the instruction did not state is recorded as a fixed literal.
- **One outcome per `do`.** <!-- fragment:one-outcome -->Record one logical, verifiable outcome per `do`; do not pack unrelated checks into one instruction. Put deterministic sub-actions (navigation, screenshots, spot-checks) on `open`, `peek` and `screenshot`, which need no model.<!-- /fragment:one-outcome -->
- **Assertions you want enforced** go in `assert` with the expected value written in the sentence:
  `assert "the ticket list shows 'demo Bench' with status Open"`. A recorded assert can't be skipped
  and has no recovery: it fails the test when it does not hold.

## 2. Record

```sh
sitelooper init        # once per project: writes sitelooper.config.json
sitelooper record ticket http://localhost:3000
sitelooper var runid=demo
sitelooper do 'Sign in as {{env:TEST_USER}} using {{env:TEST_PASSWORD}} and verify the dashboard opens'
sitelooper do "Create a ticket titled 'demo Bench'; verify it appears in the list and report its id" --output ticket_id
sitelooper assert "the ticket list shows 'demo Bench' with status Open"
sitelooper save
```

`record` starts a learning session named after the flow and makes it current, so later commands need
no `--session`. Use `--output <key>` on the `do` that reports a value the test or a later step needs:
the agent must report it under exactly that key, the step fails if it does not, and the compiled
test gets it as a typed output (`outputs.ticket_id`). `save` stops the session and saves the flow;
in a project it also writes the bundle to `.sitelooper/flows/ticket.json`, so there is no separate
export step. (`flow export ticket --out <file>` writes a bundle to a path you choose.)

To see the saved flow replay before compiling it, run it in a fresh session with a new run id:
`sitelooper --session t2 run ticket --var runid=demo2` (add `--record` for a video, written on
`stop`).

Check each `do` before the next: exit `0` succeeded, `1` failed or blocked, `2` setup error. Add
`--json` to get the report, and read its `summary`. If a step failed, don't move on. Read the report,
fix the instruction (usually by splitting it or naming the control), and run it again in the same
session. A step that changed the app but did not succeed is redone by `build`, but the flow is
cleaner if you get it right now.

## 3. Build and prove the spec

`build` needs fresh state before each run. Ask the user which applies:

- A command that resets the app's data: `isolation: { "reset": "npm run reset:e2e" }` in
  `sitelooper.config.json` (`init` fills it in when the project has a reset or seed script), or
  `--reset-cmd "npm run reset:e2e"`. With it, `build` also converges: it re-records any step the compiler
  refuses or the spec fails on (up to 2 rounds; this calls the model for those steps only).
- Playwright fixtures that already create fresh data: `isolation: "fixtures"` in the config, or
  `--fixture-isolation`.

```sh
sitelooper build ticket --var runid=test-{n}
npx playwright test
```

`npx playwright test` needs no run id: an input such as `runid` takes `RUNID` when set and a
fresh value when not. The variables the `{{env:...}}` markers name must still be set. `{n}` becomes the run number, so the three readiness runs use distinct values. Readiness means
three clean, retry-free runs with every step executed, no skip and no locator fallback deciding
what a run acts on. Evidence goes to `<name>.readiness.json`. To re-run the gate later on an
existing spec: `sitelooper verify tests/sitelooper/ticket.flow.ts --var runid=test-{n}`.

- <!-- fragment:exit-codes -->Exit codes: `0` success; `1` agent or recording failure (an instruction failed or was blocked); `2` unavailable (missing browser, model key, Playwright, network or setup); `3` replay did not converge; `4` compiled spec or readiness failed; `5` invalid usage (unknown or missing argument or flag, bad value, invalid config).<!-- /fragment:exit-codes -->
- A refusal prints a diagnostic with a code (for example `needs-rerecord`, `demoted-pin`,
  `omitted-work`, `cut-procedure`) and the exact command that fixes it. Run that command; don't
  hand-edit the generated `.flow.ts`.
- If there is no reset command and no fixtures, say plainly that readiness cannot be verified, and
  run `sitelooper compile ticket` for an unverified spec only if the user wants one.

If the test will be contributed to another project or reviewed by people, add `--style readable`
to `build` (or `"style": "readable"` in `sitelooper.config.json`). The `.flow.ts` is then plain
Playwright code a reviewer can read, with one locator per action and no run-time fallback, so an
app change fails the test at the step that broke. The default (`runtime`) file heals small locator
changes but is large and not meant to be read. A recompile keeps the file's style.

## 4. Hand over

Tell the user what was produced and what to commit:

- `tests/sitelooper/ticket.spec.ts`: theirs. It starts as five lines
  (`import { test, expect } from './ticket.flow'`, then `test('ticket', async ({ flow }) => { const
  outputs = await flow.run(); })`). Add business assertions on `outputs` and fixtures here;
  recompiling never overwrites it.
- `tests/sitelooper/ticket.flow.ts`: generated steps. sitelooper refreshes it on every compile. A
  readable one is still generated: change it by re-recording, not by editing it.
- `tests/sitelooper/ticket.flow.data.ts` and `tests/sitelooper/_sitelooper/runtime-<hash>.ts`:
  generated recording data and the shared replay engine. Commit them; do not edit them.
- `.sitelooper/flows/ticket.json` and `sitelooper.config.json`: needed to recompile on another
  machine.
- In CI the spec runs under plain `npx playwright test`. The environment needs the variables the
  `{{env:...}}` markers name (the spec checks them), not an LLM key.

Report honestly: which steps were recorded, whether readiness passed, and any warning `build`
printed. A spec that compiled but was not verified is not a ready test.

When a compiled spec later fails in CI, use the `fix-browser-test` skill. For the rest of the CLI
(sessions, `peek`, `screenshot`, briefs, recording video), see the `sitelooper` skill.
