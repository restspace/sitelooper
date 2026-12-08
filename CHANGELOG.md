# Changelog

## Unreleased

## 0.9.0 (2026-12-08)

### Upgrading from 0.8
- New specs are scaffolded as five lines using the `flow` fixture. Specs scaffolded by 0.8 keep
  compiling and passing.
- A runtime-style flow now compiles to three files: `<name>.flow.ts`, `<name>.flow.data.ts` and
  `_sitelooper/runtime-<hash>.ts`. Commit all three, and recompile to get the layout. A 0.8
  single-file `.flow.ts` still lifts, checks and repairs.
- A declared var whose environment variable is unset now gets a fresh value. The `{{env:}}`
  variables are still required.
- `repair` always writes a proposal, `<name>.repair.json`, and `repair apply` applies it. `--out`,
  `--dry-run` and `--no-check-spec` are removed and exit 5.
- New exit code 5 means invalid usage. Several errors that exited 2 now exit 5. Exit 2 now means
  only "unavailable".
- `compile` and `build` exit 1, not 2, when they refuse a recording or a step is not compilable.
  Scripts that read exit 2 as "refused" should check for 1.
- A bare generic key (`SITELOOPER_API_KEY` or config `apiKey`) now selects `openrouter`. Set
  `SITELOOPER_PROVIDER=zhipu` for the old behaviour.
- `skills` is now `procedures` (alias kept). `check --ready` is also `verify`. `script` and
  `skills repair` moved under `debug` (aliases kept).
- Each flow has one bundle, `.sitelooper/flows/<name>.json` (config `bundleDir`). Inside a project,
  `save` and `stop --save-flow` export there. The legacy `snapshotFile` is still read.
- Config `isolation` and object-valued `vars` are the new forms. The legacy keys still work.
- Runtime specs no longer pin the recorded origin.
- MCP: `build_start` and `save_flow` are deprecated for `build` and `finish_recording`. `check` and
  `run` are jobs now.

### Recording and sessions
- New `sitelooper record <name> <url> [--session S]` starts a learning session (default: `<name>`),
  opens the url and makes it the current session. New `sitelooper save [<name>]` stops the current
  session saving its flow (default: the name given to `record`) and clears the current session.
- Session resolution for every session command: `--session`, then `SITELOOPER_SESSION`, then the
  current session (`<project>/.sitelooper/current-session`, else `~/.sitelooper/current-session`),
  then `default`. An implicit current session prints `session: <name>` on stderr. A current session
  whose daemon has gone is dropped by commands that would start a session.
- Launch-only flags (`--record`, `--headed`, `--learn`, `--viewport`, `--device`, `--script`) given to
  a session that is already running print one warning each on stderr, naming the flag and the session
  and saying to stop it first, and are listed under `warnings` in `--json`. The daemon's ping now
  reports how it was launched.
- `stop --save-flow <name>` inside a project also exports `<bundleDir>/<name>.json` and prints its
  path (`bundle` in `--json`); `--no-export` skips it. Outside a project nothing changes.
- `sitelooper do --output <key>` (repeatable, or `--output a,b`) declares stable output names. The
  agent is told to report exactly those keys, a report that leaves one out is asked once and then
  fails the `do` (status `failure`, naming the key), and the flow step records `declaredOutputs`.
  The post-session relabel pass never renames a declared key. Keys must match `^[a-z][a-z0-9_]*$`,
  must not name a credential, and must be unique within a session: anything else exits 5, checked
  before a daemon starts.
- The recording agent can declare a fix-up: a repair to something an earlier step left wrong, such
  as deleting a duplicate row. It calls `fixup` with a reason and a check that is true because of
  the problem, then makes the repair. The check is recorded only if it holds at that moment, and
  the fix-up is complete at the first step after which it no longer holds. On replay and in the
  compiled spec the check is evaluated first: when it holds the repair runs, and when it does not
  the repair's steps are skipped and the run says so. Before, such a repair was replayed
  unconditionally and could delete real data on a run where the mistake had not happened.
  A fix-up the recording never completed is compiled as ordinary steps.

### Compiled specs
- New `.spec.ts` scaffold, both styles and `--standalone`: five lines,
  `import { test, expect } from './<name>.flow'` and `test('<name>', async ({ flow }) => { const outputs = await flow.run(); })`.
  Existing `.spec.ts` files are not rewritten.
- The flow module ends with a Playwright `test` extended with a `flow` fixture, and re-exports
  `expect`. The fixture sets the test timeout to `BUDGET_MS`, applies the recorded browser as
  fixture defaults (a `test.use` in the spec still overrides them; the project config's `use` does
  not), attaches `sitelooper-drift` after the test, and exposes `flow.run(vars?, options?)`,
  `flow.drift`, `flow.warnings`, `flow.echoed` and `flow.steps`. A `--standalone` file's fixture
  keeps no run record and attaches nothing. Every earlier export (`createFlowRun`, `runFlow`,
  `steps`, `BUDGET_MS`, `RECORDED_USE`, `Vars`, `Outputs`, ...) stays.
- A flow input whose environment variable is unset or empty no longer fails the run: the fixture
  uses `process.env.RUNID || freshVar('runid')`, where `freshVar` returns `ci`, the time in base 36
  and a random suffix (letters and digits only). An input set to only whitespace still fails with
  "missing required flow input". The new exports are `freshVar`, `varsFromEnv` and `FlowFixture`.
  `build`, `check` and readiness pass explicit values as before.
- A runtime-style compile writes three files instead of one ~16k-line `.flow.ts`:
  `<name>.flow.ts` (the step code and exports), `<name>.flow.data.ts` (`export const FLOW`), and
  `_sitelooper/runtime-<hash8>.ts` in the output directory (the execution engine, named by the
  hash of its text and shared by every flow compiled with the same engine). Compile writes the
  runtime file when it is absent and removes runtime files that no `.flow.ts` in the directory
  imports any more. The set still needs only `@playwright/test`, type-checks without
  `@types/node`, and runs in CommonJS and ESM (`"type": "module"`) Playwright projects.
- Lift, `check`, `check --ready` (evidence now hashes every file of the set), `repair` and its
  proposals (staged and applied as a set; `repair apply` refuses when any file changed),
  `rerecord` and `--faults` read the set. Recompiling, repairing or re-recording a 0.8 single-file
  `.flow.ts` writes the new layout. The `.spec.ts` is never touched. Compile refuses to overwrite a
  `.flow.data.ts` or runtime file it did not write, and a readable recompile over a runtime set
  removes the set's data file.
- When a flow declares outputs, the typed `Outputs` / `OutputKey` hold only the declared keys,
  unprefixed, and every other value goes to `observed` (`Record<string, string | undefined>`, keyed
  `<stepId>.<output>`). Steps pass the step-keyed map as `StepOutputs`; `publicOutputs(run)` builds
  the public object. Both styles. A flow with no declarations keeps today's typing. The fixture's
  `run()` returns the public `Outputs` (declared keys plus `observed`).
- `credentialFree`, `need`, `shownOr` and `needShown` take the outputs map
  (`Record<string, string | undefined>`), so flows with and without declared outputs share one
  `_sitelooper/runtime-<hash8>.ts`.
- Export never prunes a declared output, even one no replay can publish.
- Credentials never become outputs, observed values or `SITELOOPER_SPEC_OUTPUTS` entries: keys
  matching `pass(word)?|secret|token|otp|totp|api[_-]?key|credential` and values equal to a
  credential marker or a credential variable are dropped at compile time, and the generated file
  removes them at run time (`credentialFree`, values equal to the resolved environment inputs).
- Runtime-style specs stop pinning the recorded origin: recorded URLs on the recording's origin
  (gotos, URL checks, preconditions, `stayOnOrigin`, probes, url-valued params) are read against
  `RUN_ORIGIN`, set from the URL the run starts on (`SITELOOPER_TARGET_URL`, else Playwright
  `baseURL`, else `RECORDED_ORIGIN`). URLs on other origins stay absolute; the FLOW data is unchanged.
  `RUN_ORIGIN` stays in each flow file; the shared runtime holds nothing per-flow.

### Repair
- `repair <name.flow.ts>` always proposes: it stages the candidate beside the file, checks it under
  plain Playwright and writes `<name>.repair.json` beside the flow file (`--propose <file>` picks
  the path), then prints `review it, then run: sitelooper repair apply <file>`. The flow file is
  never written by `repair` itself. An applied or stale proposal at the default path is replaced;
  an unapplied one is refused (exit 2).
- `repair --out`, `--dry-run` and `--no-check-spec` are removed: refused with exit 5 and a message
  naming `repair --propose` and `repair apply`. `repair` with no file and `repair apply` with no
  proposal are exit 5 too.
- `repair` on a readable flow file proposes as well: the converge loop runs as before, then the flow
  file and its bundle are put back, the candidate is staged and checked, and the proposal carries
  the candidate bundle (`recording`). `repair apply` checks that neither file changed and writes the
  bundle, then the flow file. A readable file compiled from the user store (no bundle) is refused
  with the commands that export one.
- A spec check (`check --spec`, `--ready`, every `repair` proposal) no longer leaves a
  `.sitelooper-check-*` directory in the test directory. Its report, log, traces and generated config
  live in `sitelooper-check-*` in the system temp dir; a pass removes it, a failure keeps it and
  prints `workspace:` and each kept `trace:` path (result fields `workspace` and `traces`). An
  isolated check's copies still sit beside the flow file while it runs and are always removed.
- `repair apply` removes the staged candidate pair (`<name>.proposal-<id>.flow.ts` and its
  `.flow.data.ts`) once the target holds it; the next repair clears the applied proposal file.
- `repair` and `rerecord` keep declared outputs: lowering a compiled flow for replay (specToFlow)
  dropped `declaredOutputs`, so a repair candidate typed and returned its outputs the undeclared way
  and a spec reading `outputs.<key>` failed its check.
- A re-recorded step keeps its declared outputs without `--output`: `rerecord`, build's convergence
  re-records and omitted-work recovery, and both repair loops unpin the step with its
  `declaredOutputs`, and the daemon's recovery of a step that declares outputs is held to them like
  `do --output` (told the keys, asked once, the step fails without them).

### Projects and config
- Config `bundleDir` (default `.sitelooper/flows`): one bundle per flow at `<bundleDir>/<name>.json`.
- One flow lookup order for compile, build, rerecord, run, readiness and readable source lines: an
  existing path, then `<bundleDir>/<name>.json`, then the legacy `snapshotFile` only when it holds that
  flow, then the user store. The procedures always come from where the flow was found.
- Fixed: building flow B while `.sitelooper/procedures.json` held flow A used A's bundle as the
  procedure store and lost every procedure of B (`missing-skill`).
- `run <flow>` replays a flow found in a bundle with that bundle's procedures, staged in a scratch
  store; a flow found in the user store replays as before.
- Config `isolation`: `"fixtures"` or `{ "reset": "<command>" }`; `resetCommand` / `fixtureIsolation`
  still work, and giving conflicting forms is an invalid-config error (exit 5).
- Config `vars` values may be `{ "value"?, "required"? }`; `required` merges into `requiredVars`.
- `init` detects the Playwright config, its `baseURL` and a reset/seed npm script, writes
  `isolation`, `bundleDir` and `vars`, and prints what it found and what is left. An existing config
  is exit 5; `--force` overwrites. `--json` lists `detected`.

### CLI
- New exit code `5`: invalid usage (unknown or missing argument or flag, bad flag value, invalid
  config file, refused option combination, unknown command, bad `record`/`save` arguments,
  `--no-export` without `--save-flow`, an invalid session name). `--json` reports
  `error.code: "invalid-usage"` and `outcome: "invalid"`. These cases used to exit `2`, which now
  means only unavailable (missing browser, model key, reset command, Playwright, network or setup).
- `sitelooper --help` is a grouped one-line-per-command overview; `sitelooper <command> --help` and
  `sitelooper help <command>` print that command in full. Help is ASCII only (it printed `?` on
  Windows consoles).
- `procedures` is the name for `skills` (still accepted, hidden); `SITELOOPER_PROCEDURES_DIR` is the
  same store as `SITELOOPER_SKILLS_DIR`. Messages say "procedure" and "bundle".
- `verify <name.flow.ts>` is `check --ready`. `debug script` and `debug repair-procedures` are the new
  homes of `script` and `skills repair`; `session stop` is a hidden alias of `stop`.
- Shared doc text (exit codes, credential markers, run id as its own word, one outcome per step)
  lives in `docs/fragments/`; `node scripts/sync-docs.mjs` (`--check` in CI) copies it into the
  README, docs and plugin skills and writes the exit codes help prints.

### Providers
- A bare generic key (`SITELOOPER_API_KEY` or config `apiKey`) with no provider named now selects
  `openrouter` instead of `zhipu`; set `SITELOOPER_PROVIDER=zhipu` to keep the old behaviour.
  `doctor` says so.

### MCP
- New tools `record`, `brief` (file or text), `note`, `compile` (with `style`), `run`, `verify`;
  `do` takes `outputs` (repeated `--output`). `build`, `verify`, `check` (both modes), `run`,
  `repair_propose` and `rerecord` are all jobs.
- `finish_recording` replaces `save_flow` and `build` replaces `build_start`; the old names stay as
  deprecated aliases. Without `bundle`, `finish_recording` leaves the export to the CLI (`bundleDir`);
  `keep_session: true` is refused until the CLI can save without stopping.
- CLI exit code 5 is reported as `isError` with "invalid usage".

### Failure detection
- `build --faults` and `check --ready --faults [step|all]` add fault runs to readiness: after the
  clean runs, the compiled spec is run again with one gesture withheld per run, and each of those
  runs must fail. A run that still passes is reported as `undetected`, names the action, and fails
  readiness with `failureDetection: failed`. The evidence file and `--json` list every run under
  `faults`. No model is used.
- Runtime-style flow files carry a guard on every click, key press and pick, an exported
  `faultSites` list, and read `SITELOOPER_FAULT`. Files compiled by an earlier version have none
  and must be recompiled before `--faults` will run. Readable files are not supported.

### Replay and compiled specs
- A read of a record card inside a list-item column is anchored on the card, not on the column.
  Where a board renders each column as a list item and each record as a plain repeated element
  (an `article` card), the recorder took the column as the record row, so a read of the new card
  found the column by this run's value and then took the card by position. A replay with a new
  run id read whichever card held that position, and reported another record's name. The record
  is now the nearest repeated container inside the list item that shows the run's value, also when
  the column is too long to be a row itself. A list row whose repeated cells or tag chips do not
  show it, and every table, keep the row.
- Repeated record containers are recognised by tag and first class. The full class string made
  the record just created look unique wherever the app marks it (`pl-card just-added` among
  `pl-card` cards), so exactly that record was read by position.
- A read anchored on a run id shorter than three characters is now checked against this run's
  record. Such a read got no record check, because a two-character value is too easy to find by
  accident. When the read's own anchor carries the run id inside longer text (`Speaker {{runid}}`),
  both runners now require the read to show that text filled with this run's value, and skip it
  otherwise.
- A read found only by position (a css path, an index or a screen point, with no role, label, text
  or record anchor) whose recorded value shows a value the run typed is now checked against this
  run's record too. Before, such a read published whatever sat at that position, and could report
  the previous run's record as this run's. Now it publishes only when it shows this run's value
  (with the word next to it when the value is shorter than three characters, as in
  `Speaker {{runid}}`). Otherwise it is skipped, or, where the procedure set that value itself,
  the step is recovered. Bare numbers are left alone, because a typed cost "100" inside a price
  "$100.00" is a coincidence, not a record.

- A click whose target is gone is reached through its recorded url only when the recording shows
  it as navigation and nothing else: it moved to another url, and it did not create or remove a
  record, raise an alert, or open or close a page. Before, any click with a recorded url qualified,
  so a renamed Delete button could be replaced by the page's own link to the list and the step
  reported as run with the record still there. When another route is used, the page it reaches
  must show the recorded lines that carry the run's own values, or the step stops. The same rule
  applies in the daemon and in compiled runtime-style files, which now emit the fallback only for
  such clicks. Whether a click moved is judged by the url matcher, not by comparing text, and a
  click that follows a fill, type, select, check or upload on its page is a submit, never a
  navigation.
- A recorded page change is matched as a whole line, not as text found anywhere in one. A line
  recorded with no value is no longer shown by the same control with more state: an unchecked
  `- checkbox "Notify"` by `- checkbox "Notify" [checked]`, an enabled button by a disabled one, an
  empty field by a filled one. A recorded value is no longer shown by a longer one that continues
  the same word or number (`125` by `12500`); a value that goes on past a boundary (`125.00`)
  still matches. Steps that passed only on such a match now stop.

- A wait for something to appear is given its own timeout to find its target. Before, every
  target had 3 seconds to resolve whatever the step asked for, so `wait_for text=Saved` with a
  15-second timeout stopped while the page still said "Saving...". The wait that follows gets
  what is left of the timeout, so the step takes no longer than it asked for.
- A compiled spec's persistence probe no longer fails on something a later step of the same run
  did on purpose. A probed line that a later step removes or rewrites is retired, and the run log
  says which step retired it; a line nothing later touched is still required after reload.
- Two repeated clicks on the same element are no longer folded into a loop because the element
  moved on the page. A Save clicked once to dismiss a dialog and once more to save was replayed as
  one click, and the edit was never saved.
- A read is no longer withheld from the report because the flow earlier clicked a link with the
  same name. A click that changed the route selected nothing.
- An instruction issued directly is answered by the most specific stored procedure that matches it.
  A template ending in a slot also matches any longer sentence that starts the same way, and the
  first match in store order was taken, so "the owner is admin, the list has 1 item" could be
  answered by the procedure stored for "the owner is admin", with the rest of the sentence as its
  value. Which one ran varied from run to run. Ties go to the better record, then the older
  procedure. A flow step's candidates follow the same rule: a procedure that reads the step's
  instruction only by taking part of the sentence as a value is tried after the others, whatever
  its record.
- A fill or type step no longer requires page changes that a page reload caused. When the
  recording's own log shows a new document loading while the value was being entered, compile
  keeps only a line showing the typed value and drops the rest. Before, a sign-in form that
  reloaded during the recording stored "the username box is empty" as the password step's effect,
  and every replay whose reload came a moment later stopped there.
- A compiled spec's read that is skipped no longer erases a value an earlier read of the same
  label published. Replay already kept it. A flow step recorded in two parts that both read a
  reference stopped a later step with "this run never published it" when the second read had no
  locator left.
- A persistence probe is not taken when the step goes on to another page after its save, or ends
  on a url that lacks a query key the saved page had (another view of the same record). The run
  log says so. Before, the probe reloaded the other view and failed a run whose data was right.
- Compile drops a click that the recording shows was forced onto an element covering its target
  and changed nothing. Such clicks were kept, and on a replay with no cover in the way they acted
  on the page underneath.
- A control's name matches with or without a trailing keyboard-shortcut hint, so a button an app
  renames from "Publish" to "Publish ⌘ ⇧ P" while hovered is still found. A hint needs a modifier:
  "Save" and "Save As" stay different names. A hover that reached its element no longer fails
  when the element's name changes under it.
- When the recording shows the app saving by itself after a value was entered (a write request no
  gesture caused) and the next action left the page, both runners wait that long before leaving.
  Before, a replay could leave before an autosave timer fired: every step passed and the value was
  never stored. Saves answered more than 10 seconds after the step are not waited for.

## 0.8.1 — 2026-11-05

### Readable specs
- `compile --standalone` leaves out what only sitelooper reads: `@step` markers and segment
  headers, the `[sitelooper step]` log lines, the `flowStepIds`/`requiredInputNames`/`assertStepIds`
  exports, the run record (`createFlowRun`, `FlowRun`), and reads no later step uses. Step titles
  and comments name env values as `$NAME` and show the run's own input values, not `{{…}}` markers.
  The `.spec.ts` written beside it is a plain test with no run record. An existing `.spec.ts` that
  uses `createFlowRun` stops the compile unless `--overwrite-spec` is given.
- A select2 dropdown opened by its place on the page (`.select2-container` nth N) is opened by its
  field instead, `select[name="…"] + .select2-container`, when the option's click shows which
  field it set.
- A text check on a role locator found by that same exact name is written as a visibility check,
  and the same check twice in a row is written once.
- `pick()` carries the typed-search branch only when a dropdown in the file types a search.

## 0.8.0 — 2026-10-28

### Readable specs
- `--style readable` on `compile`, `build`, `rerecord` and `repair` writes the `.flow.ts` as plain
  Playwright code: one function per step, one locator per action, relative URLs, waits only where
  the recording shows them. It has no run-time locator fallback and no drift lines, on purpose.
  `--style runtime` (the default) is the existing self-healing file.
- `"style"` in `sitelooper.config.json` sets the style of new files. A recompile keeps the style an
  existing file has unless `--style` is given; build's convergence recompiles in that style too.
- The recording stays in the bundle. A readable file names it on a `// @sitelooper-source` line
  (with a hash of the spec it was generated from), and `compile`, `build`, `rerecord`, `repair`,
  `check` and readiness all find it from there, then from the project snapshot, then the user
  store. A file whose bundle changed since it was compiled is reported as stale.
- `rerecord <name.flow.ts> <step>` on a readable file re-records into its bundle and recompiles
  the file. `repair` on a readable file runs the spec, re-records the step it fails at and
  recompiles; `--propose`, `--dry-run` and `--out` are refused for readable files in this release.
- The readable file exports the same names as the runtime one, so an existing `.spec.ts` keeps
  working when a project switches style. `--json` result documents include `style`.
- `compile --style readable --standalone` hands the file over as your own code: no regenerate
  header, marker or `@sitelooper-source` line, and nothing in it depends on sitelooper. A later
  compile refuses to overwrite a `.flow.ts` it did not generate.
- A dropdown's opener and option become one retrying `pick()`, and actions time out after 15 s, so a
  slow option list is retried and a stuck action fails fast instead of hanging.

### Replay and compile fixes
- An "already satisfied" skip needs goal text naming a value of this run.
- Warn-only checks under trial flag a step whose success rests on state the run did not produce,
  or a published value that doesn't match its recorded template.
- A confirm that removed a record waits for it to go before the next step reads.
- The recorder keeps a row anchor whose text is the typed value it reads.
- A run id glued into a line of page text fills its slot, and a clean replay of a re-gated chain
  takes the pin.
- Compile drops gestures that a page load threw away.
- Named picks and recorded roles also find an option by its whole text.

### Plugin
- The plugin is 0.8.0: its skills suggest `--style readable` for tests that will be contributed or
  reviewed, and cover repairing a readable file.

## 0.7.0 — 2026-10-22

### MCP server
- `sitelooper mcp` runs a stdio MCP server, so Claude Code, Cursor, VS Code, Claude Desktop and
  Windsurf can record, assert, build, check, repair and re-record through tools instead of shell
  commands. It is a thin wrapper that runs the CLI with `--json`; sessions are shared with the terminal.
- 17 tools: `open`, `do`, `assert`, `set_var`, `peek`, `screenshot`, `save_flow`, `list_flows`,
  `build_start`, `check`, `repair_propose`, `repair_apply`, `rerecord`, `job_status`, `sessions`,
  `stop`, `doctor`. Long operations return a `job_id` that `job_status` polls.
- `do` and `assert` send MCP progress notifications while they run.
- The server never takes an API key as an argument and does not accept a reset command from tool
  arguments unless `SITELOOPER_MCP_ALLOW_RESET_CMD=1` is set.
- `server.json` and `mcpName` for the official MCP registry (`io.github.restspace/sitelooper`).
- See [docs/mcp.md](docs/mcp.md).

## 0.6.0 — 2026-10-22

### Assertions
- `sitelooper assert "<condition>"` checks a sentence against the page and never acts. Exit `0`
  held, `1` did not hold, `2` could not check. In a `--learn` session a passing assert becomes a
  strict flow step (visible, hidden, text equals or contains, count, field value, url contains)
  that replays and compiles with no model, no recovery and no skip. The expected value must be
  written in the sentence, as a literal, a declared var or an earlier step's output.

### Build and convergence
- `build` converges by default when a reset command is available: it runs the compiled spec once
  and re-records the step that a refusal, a failure or a blocking locator fallback names (2 rounds;
  `--converge N`, `--no-converge`). Readiness and convergence apply the same rule for what counts
  as clean.
- Work the recording did that the flow left out (an instruction that changed the app but did not
  report success) is put back as its own step (`04b-…`) and re-recorded by convergence. Without
  convergence `build` stops before readiness and names the missing instruction.
- Replays learn from recoveries, with calibration across runs, and a run that passes without
  doing the work it recorded is refused rather than reported green.

### Compile
- A procedure cut short before state-changing work is refused (`cut-procedure`) instead of
  compiling to a spec that passes without that work.
- Gate refusals of a reached segment count against its pin, and a `goto` never carries the
  recording's own record id unless the run showed or addressed it.
- An ambiguous synthesized text locator no longer goes first in a chain, and evidence from a miss
  that a structural candidate covered is banked so the candidate order can settle.
- Slot substitution never rewrites a locator candidate's structure (`undefined.nth(0)`), and an
  unknown candidate kind names nothing.
- An id's number is the run's slot, an address the run showed, or nothing; url positions the app
  minted are variables, including positions a click opened.
- Escaped run values in goto urls, recorded goto landings, redirect detours, %-valued list filters,
  marker-anchored row edits and chain-aware graduation (ERPNext sweeps).

### Replays
- A gesture the recording saw the page move after is held that long, a rendered-only walk goes past
  the element cap, and an sr-only status region is not an alert.

### Claude Code plugin
- The repository is a Claude Code plugin marketplace: `/plugin marketplace add restspace/sitelooper`,
  then `/plugin install sitelooper@sitelooper`. The plugin (in `plugin/`) has three skills:
  `write-browser-test`, `fix-browser-test` and `sitelooper`. The single skill that was in `skills/`
  is now `plugin/skills/sitelooper`, and the npm package ships all three.
- `sitelooper --version` prints the installed version.

### Compile (EspoCRM)
- A read's kind (`what`) and attribute, a wait's state, a click's modifiers and a dialog's answer
  are never slotted, even when a value the run reported spells the same word. EspoCRM fwec17
  reported a field value "text", and compile turned every later read's `what: "text"` into
  `{{v4}}` and refused the spec; a replay would have read whatever the next run's field held.
  Skills stored with such a slot are repaired when loaded.
- A submit the recording had to retry compiles to the attempt that took. When a Save was
  refused in the browser (no request sent, the url held), the same values were entered again and
  a later Save's request succeeded carrying them, the refused attempts and the superseded
  refills are dropped (EspoCRM fwec18: four refused Saves; on replay the first Save took at once
  and the step stopped on the record's page). Decided from the recorder's network journal only;
  a recording without one compiles as before.

## 0.5.0 — 2026-09-30

### Site facts
- sitelooper now keeps a per-origin store of what it has observed about each site, beside the
  skill store: which URL positions are record ids, how the app formats dates, money and counts,
  which values are minted by the app, and which names were on the page before any run changed
  anything. Replays, recovery and `compile` consult these facts instead of guessing from a value's
  shape. For example, a record number the app prints is referenced, not frozen, and a seeded
  name is never mistaken for a run value. Seed names and credentials are stored only as hashes.
- `compile` carries a snapshot of the facts it relied on into the flow, and prints one line per
  origin (`facts <origin>: N relied (M hard), K advisory`). `--json` output includes them.

### Replays
- A key press, a select2-style highlight committed by click and a keyboard pick all replay as a
  pick of the option's name, not its position.
- A slow submit that Playwright logged as done before its timeout is not treated as a failed
  click.
- The check before a key press leaves focus where the recording left it.
- A popup's opener is skipped only when the popup and every other effect of the click already
  show.
- A pick this run already applied is not un-ticked; a disclosure pair is one toggle; a click the
  app ignored once is pressed again.
- Every wait the shared execution code makes is bounded.
- A `page.evaluate` that sends a request or patches `fetch` is refused as a recorded mutation,
  since no replay would reproduce it.

### Reports and values
- A value is reported only where this run's page showed it, and a value the run typed is
  reported only where it was committed. A value no line of the page showed is the model's
  conclusion, not a published read.
- Labelled composites are carved into the element texts they are made of; counts of nothing
  read as `0`; a verdict with commentary stays a verdict.
- An id the app minted is referenced at any URL position, including one-digit ids and ids
  printed in a control's name.

### Compile
- A value the procedure read and then typed is bound from that read in the compiled script.
- A choice made by an attempt that failed but stuck is carried into the instruction that
  relied on it.
- `compile` never wildcards inside a `{{…}}` marker, nor on a punctuation-only published value.

### Recording
- A journal of network, page and navigation events is kept while recording (off with
  `SITELOOPER_JOURNAL=0`). With `SITELOOPER_JOURNAL_FEEDBACK=on` its facts are told to the
  recording model (default off).
- Vision (default off): `SITELOOPER_VISION=on` or `config set vision on` shows the recording
  model its screenshots when the model accepts images; `SITELOOPER_VISION_AUTO=on` attaches one
  after each state-changing action.
- Sourcing hold (default off): with `SITELOOPER_SOURCING_HOLD=on` a report value with no
  observed source is held back and asked for again, rather than published.
- `rerecord` keeps the re-recorded step's reported values and retires the chain it replaces.

### CLI
- An argument or `--stdin` text holding `$0` as expanded by a shell (`/bin/sh`) is refused,
  since the shell has already substituted it; `--allow-shell-path` overrides.

### Verification
- The September 2026 matrix, ten apps on cloud boxes against reset instances, scored by each
  app's own database or API: every sitelooper run verified every objective (30 of 30), every
  replay ran with zero model turns, and nine of ten compiled specs pass. EspoCRM's refused
  (a compile bug, fixed in 0.5.1). Detail in `bench/RESULTS.md` and `bench/MATRIX-2026-09.md`.


## 0.4.1 — 2026-09-23

### Credentials
- A credential typed in the clear is no longer stored. When the value of a credential-named
  environment variable (`APP_PASSWORD`, `GH_TOKEN`, `DB_PWD`, `OPENAI_API_KEY`, …) appears in
  an instruction or a typed value, it is rewritten to its `{{env:NAME}}` marker before any
  model, recording or skill store sees it. A value that is also held by a non-credential
  variable (a password that is also the login) is rewritten only where it goes into a
  password field.
- `compile` repairs a flow recorded with 0.4.0 that still carries a credential: the compiled
  script reads `process.env['NAME']` instead, and a warning names the variable, never the value.
- The shell's `PWD`, and any variable that points to a secret rather than holding one
  (`PASSWORD_STORE_DIR`, `SSH_KEY_FILE`), is never treated as a credential; nor is a value that
  is an existing path on this machine.

### Replays that report success only when the work was done
- A step whose job is to set a value now checks that the value shows after its save. Before, a
  save that changed nothing could still replay as a model-free success when the step's own
  read-backs had wildcarded the value its check should confirm.
- A record number the app shows as page text after a save (a ticket number, an order
  reference) is recognised as created by the recording and is referenced, never frozen: later
  steps and reports use the number the current run created, not the recording's.
- A fill is dropped as superseded only when a later fill targets the same field by its primary
  locator. Two fields of one dialog sharing a generic fallback locator are no longer merged.
- An alert's expectation is no longer emptied by a read of its own first line.

### CLI
- `compile --json` writes its whole output before exiting (it was truncated on Linux pipes).

### Package
- The package homepage is https://rapiderit.com/tech/sitelooper/.

### Verification
- Benchmark rounds 47–52. The last engine change (round 51) is cloud-verified: 2209 unit
  tests, 2388 with the browser suites and 123 execution-parity tests passing, and no
  published run's compile status changed. Live sweeps: RepairDesk (fwrd86) and Odoo (fwod80)
  green on every arm: every run verified, every replay step model-free, and the compiled
  Playwright script passing, with no password in any published artefact.
- Known and not yet fixed: some report values are filled from the recording's text rather
  than read from the page on every replay (a created date among them), so they are right
  only while the app's state matches the recording's.

## 0.4.0 — 2026-09-22

### Since 0.3.0: benchmark rounds 33–46
- Five new third-party benchmark targets: OpenProject (from round 33), and Gitea, Vikunja,
  EspoCRM, Snipe-IT and Ghost (from round 36). Every target has reached green
  (`bench/SWEEPS.md`: every run verified, every replay step model-free, the compiled
  Playwright script passing); the confirmation rounds that followed were 5/10 and 6/10
  green, the misses being new recording routes, whose gaps are fixed below.
- Robustness fixes, each found by a sweep and fixed at its cause rather than per app:
  - A tab a click opens is credited to that click, even when it arrives late or has no opener.
  - Form fields a page reload empties are filled again before the submit, and a submit the
    reload swallowed is retried once.
  - A masked or formatted input that drops its value when it loses focus is typed key by key.
  - A recording that hits its turn cap and reports failure escalates to the fallback model.
  - Render-counter element ids (`#ember123`) are not trusted as stable locators.
  - A one-digit record id is referenced by where it came from, not matched by its value.
  - Relative times ("1 minute ago") are treated as volatile text.
  - A hide-then-show pair on one control compiles to a single toggle, skipped when the
    content is already showing.
  - Superseded attempts are dropped: a value set again after a reload, a click that did
    nothing before the one that worked, a link click abandoned for a goto.
  - A list read whose elements are each a reported value is split into one read per element.
  - A read-back found inside a longer text publishes only the value, not the whole text.
  - A page opened by a script is not credited as a popup; report keys that are page text
    become positional values; a stored `[role=x]` scope resolves as it did live; an
    image-only link reads as its accessible name; a nameless control gets a candidate from
    its own stable attributes.

### Credentials and CLI
- `{{env:NAME}}` sign-in steps now replay without the model: markers resolve at dispatch in
  the daemon, replay and the compiled script (which reads `process.env` at run time), and a
  missing variable is refused by name.
- New `{{totp:NAME}}` marker: `NAME` holds a base32 TOTP seed (or an `otpauth://` URI) and the
  current RFC 6238 code is typed at dispatch, in every runner; codes are never stored and
  are scrubbed from results.
- `sitelooper stop --all` also stops the default session; a running daemon whose skill store
  differs from the one requested is refused rather than silently reused.

- Cloud-verified at 2623dbf (round 46, the last engine change before this release): 2156 unit
  tests, 2332 with the browser suites, and 121 execution-parity tests passing; the corpus
  check changed status for no published run.

### Default provider
- Setting only `OPENROUTER_API_KEY` selects the benchmarked pairing:
  `deepseek/deepseek-v4.1-flash` pinned to OpenRouter's DeepSeek backend, escalating to
  `z-ai/glm-5.3`. A Z.ai key, or a generic key with no provider named, still selects
  `zhipu` as before; `SITELOOPER_PROVIDER` picks any other provider. `sitelooper doctor`
  reports which provider and models it will use, and why.

### Renamed to sitelooper
- The project, package, CLI and skill are now `sitelooper` (previously
  `sleep-walker`, which this package supersedes on npm).
- Env vars are `SITELOOPER_*`; state lives under `~/.sitelooper/`.
- Only the `sitelooper` command is installed; the old command names were
  removed. The legacy `SLEEP_WALKER_*` and `BROWSER_PILOT_*` env prefixes are
  still honoured (most recent wins), and an existing `~/.sleep-walker` or
  `~/.browser-pilot` home keeps being used until a `~/.sitelooper` exists.
- The package homepage is the GitHub repository.
- The bench arm id is now `sitelooper`; the verifiers still read results
  published under the old `sleep-walker` arm id, and published run artefacts
  keep the names they were recorded under.

## 0.2.0 — 2026-08-26 (beta)

The first beta cut. Everything below is measured, not claimed: the v0.2
addendum in `bench/MATRIX-v0.1.md` verifies 27/27 objectives across three
real apps (repairdesk, Odoo 17, Grafana 11) at $0.05–$0.50 per run, on the
same cloud environment as the v0.1 baseline.

### Replay v2 — evidence-based page/record re-resolution
- Structural URL matching: pattern markers (`:id`, `:var`, `{{…}}`) are the
  only wildcards; shape heuristics no longer decide matches.
- Soft matching (mechanism 2): a same-shape URL with 1–2 disagreeing literal
  segments proceeds optimistically and, once the run advances past it, that
  segment is generalised to `:var` in the stored skill — volatility proven,
  not guessed. Soft precondition matches are additionally gated by the
  segment's structural fingerprint (≥0.8 cosine), so a different page
  template still refuses.
- Provenance (mechanism 1): values a run mints (a created record's id, a
  generated uid) become `{{dN}}` derived params, re-bound from the live
  replay's own URL and threaded through segment chains; flows expose
  `{{step.url.<part>}}` outputs the same way.
- Navigation by recorded destination: when a navigation click's target is
  gone (session-local UI like a recents list), replay first clicks another
  visible link matching the recorded destination, then — only for a fully
  concrete URL — navigates directly. Both logged as fallthroughs.

### Component recipes
- A third, origin-INDEPENDENT learning tier for hard widgets: seeded,
  self-verifying procedures for monaco, CodeMirror 6, ProseMirror,
  contenteditable, and ARIA comboboxes, applied transparently under
  fill/type/select with fallback to the naive primitive. Recipes follow the
  skills lifecycle (provisional → validated on verified use, cross-origin
  success weighted double; demoted on repeat failure) and new variants are
  learned from successful recoveries. The mandatory verification read is
  the honesty rule made structural: a recipe that cannot re-observe its own
  effect did not succeed.

### Secrets
- `{{env:NAME}}` markers resolve only at the tool layer: the model, the
  transcript, recordings, skills, and flows carry the marker; the browser
  alone receives the value. Page echoes are scrubbed back to the marker.
  An unset variable is a hard error, never a literal keystroke.

### Install & operations
- `sleep-walker doctor`: one-command install diagnosis (node, home,
  launchable browser with the exact fix on failure, provider/key) — no
  daemon, no API key needed.
- CI: unit suite on Linux/Windows/macOS, the browser-gated suite on
  Playwright's chromium (the bare-box fallback path), and a cold-install
  job on all three OSes (pack → global install → doctor → keyless session).
- MIT license.

### Status labels
- Supported surface: `do`, learning/skills, briefings, secrets.
- Experimental: flows (`var` / `flow` / `run` / `stop --save-flow`) —
  functional end-to-end on real apps, still converging on replay cost.

## 0.1.0

Initial internal version: agent-in-the-loop `do` instruction loop, session
daemon with persistent profiles, recording to Playwright scripts, learning
mode (skills with locator chains, parameterisation, lifecycle), flows,
four-arm benchmark harness.
