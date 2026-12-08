# Integrating generated tests into a Playwright project

Use the same config and fixtures for generated and handwritten tests. For example:

```ts
// playwright.config.ts
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  use: { baseURL: 'http://localhost:3000', trace: 'retain-on-failure' },
  webServer: { command: 'npm run dev', url: 'http://localhost:3000' },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
```

For authenticated tests, use your existing authentication setup project or a fixture that loads
`storageState`. Record login in the test only when login is the behavior being tested. Keep saved
authentication state out of version control.

## The generated files and your spec

`sitelooper build ticket` writes, into `outputDir` (default `tests/sitelooper`):

- `ticket.spec.ts`: yours, written once and never rewritten. It is five lines:

  ```ts
  import { test, expect } from './ticket.flow';

  test('ticket', async ({ flow }) => {
    const outputs = await flow.run();
    // Your assertions.
  });
  ```

- `ticket.flow.ts`: generated step code and the exports. It also exports `test`, a Playwright
  `test` extended with the `flow` fixture, and re-exports `expect`.
- `ticket.flow.data.ts`: generated recording data (`FLOW`), plain TypeScript so it imports in
  CommonJS and ESM projects alike.
- `_sitelooper/runtime-<hash>.ts`: the shared replay engine, named by the hash of its text. Every
  flow compiled with the same engine shares one file, and compile removes engine files no flow
  imports any more. Readable-style flows have no data or engine file.

None of them match `*.spec.ts`, so Playwright does not run them as tests. Commit all of them. Do
not edit the generated ones; re-record or repair instead.

The `flow` fixture sets the test timeout, applies the recorded browser (viewport and device) as
fixture defaults that a `test.use` in your spec overrides, and attaches the drift report after
the test. `flow.run(vars?, options?)` runs the flow and returns its outputs. A flow input such
as `runid` takes the `RUNID` environment variable when it is set and a fresh value when it is
not, so `npx playwright test` needs no run id; it still needs the variables the flow's
`{{env:NAME}}` markers name. Pass `flow.run({ runid })` to choose one.
`flow.drift`, `flow.warnings`, `flow.echoed` and `flow.steps` expose the run.

When the flow declares outputs (`do --output ticket_id`), `outputs` holds only those keys, typed.
Anything else the agent reported is in `outputs.observed`, untyped. Credential-like values are
never in either.

A runtime-style flow does not pin the recorded origin. Its URLs resolve against
`SITELOOPER_TARGET_URL`, else Playwright's `baseURL`, else the recorded origin, so the same file
runs against CI, staging or a local server. Pages on other origins that the flow visited stay
absolute.

## Fresh data and cleanup

Prefer a unique account or namespace per test and cleanup in fixture teardown. The following
example assumes your test app exposes fixture endpoints; adapt them to the app rather than adding
app-specific setup logic to Sitelooper.

```ts
// tests/fixtures.ts
import { test as base, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';

export const test = base.extend<{ runid: string }>({
  runid: async ({ request }, use) => {
    const runid = process.env.RUNID || randomUUID();
    const seeded = await request.post('/test-fixtures', { data: { namespace: runid } });
    expect(seeded.ok()).toBe(true);
    try {
      await use(runid);
    } finally {
      const deleted = await request.delete(`/test-fixtures/${encodeURIComponent(runid)}`);
      expect(deleted.ok()).toBe(true);
    }
  },
});
export { expect };
```

Build your spec on the flow's `test` so you keep the `flow` fixture and add your own:

```ts
// tests/sitelooper/ticket.spec.ts
import { test as flowTest, expect } from './ticket.flow';
import { randomUUID } from 'node:crypto';

const test = flowTest.extend<{ runid: string }>({
  runid: async ({ request }, use) => {
    const runid = process.env.RUNID || randomUUID().slice(0, 8);
    await request.post('/test-fixtures', { data: { namespace: runid } });
    await use(runid);
    await request.delete(`/test-fixtures/${encodeURIComponent(runid)}`);
  },
});

test('ticket', async ({ flow, runid }) => {
  const outputs = await flow.run({ runid });
  expect(outputs.ticket_id).toBeTruthy();
});
```

Set `isolation: "fixtures"` in `sitelooper.config.json` (or pass `--fixture-isolation`) only once
the fixtures prepare fresh state for every verification run. Use `isolation: { "reset":
"<command>" }` (or `--reset-cmd`) when a command resets the app instead. The older
`fixtureIsolation` and `resetCommand` keys still work. Output values are optional because an
observation may not be available; assert the values your test depends on explicitly. A spec
scaffolded by 0.8 (it calls `createFlowRun` and `runFlow` itself) keeps working; the compiled
module still exports `Vars`, `OutputKey`, `Outputs`, `createFlowRun`, `steps` and `runFlow`.

The generated files need `@playwright/test` and nothing else: the execution rules they share with
the daemon are embedded in the engine file as typed source. That source is embedded at compile
time, so a generated file does not pick up later fixes until it is recompiled with
`sitelooper compile` (which leaves your `.spec.ts` alone unless you pass `--overwrite-spec`). See
[shared-execution.md](shared-execution.md) for what is shared, what remains specific to each
runner, and which recorded capabilities a standalone file cannot carry.

Sitelooper's verification command disables retries and runs one worker, while retaining your
project config, setup dependencies, imports and fixture lifecycle. Normal CI remains under your
own Playwright settings:

```sh
npx playwright test
```

## Failure detection

Repeated green runs do not prove that assertions detect a regression. There are two ways to check
that they do: fault runs sitelooper generates, and a negative spec you write.

### Generated fault runs

`--faults` (on `build`, and on `verify`, also spelled `check --ready`) adds a pass after the clean runs. The compiled
spec is run again with one action withheld per run, and each of those runs must fail:

```sh
sitelooper verify tests/sitelooper/ticket.flow.ts --reset-cmd "npm run reset:e2e" \
  --var runid=verify-{n} --faults
```

```
failure detection: failed
  fault 02-create s_4c1e9a/7 (click): detected at the action itself
  fault 03-archive s_b20f11/2 (click): undetected
```

- **What is withheld.** A gesture: a click, a key press, a pick from a select or a checkbox. The
  action is resolved as usual and then not dispatched. Everything after it still runs, including
  the step's own effect checks, as it would for an app that ignored the gesture. Typing is never
  withheld, because the flow restores a field that lost its value before it submits.
- **Which actions.** By default one per flow step: the last gesture after which the recording saw
  the run's own values, a new record or an alert appear, or a record go. If the step recorded none
  of those it is the last gesture that changed the page at all, and failing that the step's last
  gesture. `--faults all` withholds every gesture in turn, one run each.
- **What each run can show.**
  - `detected`: the spec failed. The report says where: at the action itself (its own effect
    check), later in the same step, or in a later step.
  - `undetected`: the spec passed although the action never happened. Nothing in it checks what
    that action does. Readiness fails and names the action.
  - `not-reached`: the spec passed without arriving at the action (conditional UI). A warning.
  - `inconclusive`: the run failed before the action was reached. Readiness stops as unavailable.
- **The result.** `failureDetection` is `verified` when at least one fault was detected and none
  was undetected or inconclusive. Each run is listed under `faults` in the evidence file and in
  `--json`.

An undetected fault is fixed by giving the spec something to check: record
`sitelooper assert "<what the action should have changed>"` after the step, or add an `expect` to
your `.spec.ts`, then run it again. A step whose action changes nothing a page can show (a
background job, an email) stays undetected until you check it some other way, such as through
the app's API in your own spec.

Fault runs need no model. Each one starts from fresh state like any other readiness run, and
`{n}` goes on counting past the clean runs. They work on the runtime style only: a readable file
has no guard to withhold an action with. Setting `SITELOOPER_FAULT` to one of the file's
`faultSites` (without its tool name) does the same thing by hand for a single run.

A fault run cannot show that a step acted on the wrong record: it withholds an action, it does
not redirect one.

### A negative spec

An optional negative spec
should inject one explicit fault and assert a specific business-outcome assertion fails. For example,
for a flow that reads back `save.ticket_status`:

```ts
// tests/ticket-fault.spec.ts — adapt route and output key to your actual app/flow
import { test, expect } from './sitelooper/ticket.flow';

test('rejecting save is detected', async ({ page, flow }) => {
  await page.route('**/api/tickets', route => route.fulfill({ status: 503, body: 'test fault' }));
  // Bound the check and require the actual intended failure, not any thrown error.
  await expect(async () => {
    const outputs = await flow.run({ runid: 'verify-fault' });
    expect(outputs['save.ticket_status'], 'ticket save outcome').toBe('Saved');
  }).rejects.toThrow('ticket save outcome');
});
```

If your generated flow itself asserts the save outcome, match that assertion's specific error
instead. A locator timeout or unrelated fixture error must not satisfy the negative check.
Run this explicitly authored test with:

```sh
sitelooper verify tests/sitelooper/ticket.flow.ts --fixture-isolation \
  --var runid=verify-{n} --negative-spec tests/ticket-fault.spec.ts
```

The negative spec must pass and contain no skipped tests. Readiness reports failure detection
separately as `verified`, `not-configured`, or `failed`.

## Recorded assertions and hand-written ones

There are two places to put a business check. `sitelooper assert "<sentence>"` records it into
the flow while you author. An `expect` in your `.spec.ts` is written by hand, after `flow.run`.

Record an assert when the condition is something a page can show and a sentence can state:
visible, hidden, text equals or contains, a count, a field's value, or the url. It then runs at
its place in the flow, in the daemon and in the compiled spec, and it stops the run at that step
with `assertion failed: <sentence> — <detail>`. It is never recovered, retried by a model or
skipped as already satisfied. Its expected value must be written in the sentence (a literal, a
declared var or a value an earlier step reported), so you cannot record "equals whatever the page
shows".

Write an `expect` in the spec when the check needs code: arithmetic or comparison on outputs, a
call to the app's API or database, a condition on several outputs at once, or a check that runs
after `flow.run` returns. The spec is yours and is never regenerated. Recorded asserts and
hand-written ones can sit side by side; use asserts for what belongs inside the flow, between its
steps, and `expect` for what needs the whole result.

A failed assert is reported separately from a drifted locator. When the page was read and the
condition is false, the message starts `assertion failed:`. When no recorded locator found the
element, it starts `assertion could not be checked:`. Both are test failures. The second may be
drift in the locator and not a fault in the app, so look at the drift report before you suspect
the app.

### Readiness and failure detection

The readiness evidence reports `assertions: { steps, checks }`: how many steps of the compiled
flow are assertions, and how many individual checks they hold between them. It is evidence only.
No readiness outcome depends on it, and a flow with none still verifies. It tells a reviewer
whether three green runs checked conditions you stated, or only that the procedure ran.

An assert also helps the negative check above. A fault you inject can be caught by a recorded
assert as well as by your own `expect`. Match the assert's specific message in
`.rejects.toThrow(...)`, since a locator timeout or an unrelated error must not satisfy the check.
`failureDetection` is still `verified`, `not-configured` or `failed` as before, and having asserts
does not make it `verified`: only a passing negative spec does.

## Reviewing repair proposals

`sitelooper repair <name.flow.ts>` always writes a proposal, `<name>.repair.json` beside the flow
file (or the path in `--propose`), for runtime and readable files alike. It includes the original
source hash, candidate source and hash, user spec hash, changes, compiled-spec result, and number
of live executions. The proposal covers every file of the set (`.flow.ts`, `.flow.data.ts`, the
engine file), and `repair apply` refuses if any of them changed since. Its candidate files remain
beside the spec so imports resolve normally. Inspect the diff with your editor or
`git diff --no-index`, then run `sitelooper repair apply <proposal>`. Apply does not start a
browser. The temporary candidate scaffold is removed after verification so it cannot join the regular test
suite. The candidate flow and proposal remain available for review.

For required CI readiness, check the process exit code and `readiness.outcome === 'verified'`.
Archive the `.readiness.json` evidence with the exact generated flow and user spec it hashes.
Use `--report <file.json>` to write that evidence to a path the workflow already names, so the
upload step does not have to locate it after the fact:

```sh
sitelooper verify tests/sitelooper/ticket.flow.ts --fixture-isolation \
  --var runid=verify-{n} --report ci-artifacts/ticket.readiness.json
```

The file is written for every outcome, including a failure, and its directory is created. Note the
exit-code split when gating on it: `2` means the check could not run (missing browser, missing
reset command, blocked readiness) and `4` means it ran and failed. Treating any nonzero exit as a
test failure will report broken infrastructure as a product regression.

Readiness evidence is a record of those executions, not an attestation of every dependency in the
project; reverify after changing fixtures, app versions or test configuration.
