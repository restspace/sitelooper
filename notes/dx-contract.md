# DX/API pass: contract (feat/dx-api, 2026-12-08)

Source: the API review of 2026-12-08 (items 1-8). This file fixes the user-facing surface and who
owns what, so seven agents can work in parallel on separate branches. Target release: **0.9.0**.
Breaking changes are allowed (0.x minor), but every removed or renamed surface keeps a working
alias or a refusal that names its replacement, unless stated otherwise here.

## Ground rules for every agent

- Work ONLY in your own worktree and branch (`C:\dev\sitelooper-dx-<id>`, branch `feat/dx-<id>`,
  cut from `feat/dx-api`). Commit there. Never push. Never `git stash` (stash is shared across
  worktrees: use a WIP commit). Never touch another worktree or `C:\dev\sitelooper`.
- Never create junctions/symlinks to another checkout's node_modules. Run `npm ci` in your own
  worktree if node_modules is missing.
- This machine is memory-tight and six other agents run alongside you. Test with targeted files:
  `npx vitest run test/<file>.test.ts --pool=forks --poolOptions.forks.maxForks=1`. Never run the
  whole suite. Browser-backed tests (`BP_BROWSER_TESTS=1`) only for a single file you changed the
  behaviour of, maxForks=1. Never start Docker or app containers. Never kill browser processes by name.
  `test/rebuild.test.ts` and other tests run the built engine: `npm run build` first.
- Sibling agents are changing other files at the same time. Keep edits in shared files
  (`src/cli.ts`, `src/spec/emit.ts`, `src/project.ts`) local to the region you own; put new logic
  in new modules where you can. Don't reformat or reorder code you don't own.
- Every behaviour change ships with tests. Update pinned expectations (e.g. rebuild/emit
  snapshots) deliberately and say which ones changed and why in your final report.
- Add a line per change to `CHANGELOG.md` under `## Unreleased` in a subsection named after your
  agent id (`### dx-a1` …); the lead merges them. Do not edit README/skills/docs prose beyond what
  your item needs to stay true: a docs agent rewrites them after the merge.
- All new CLI output text is ASCII (no em dashes, arrows, bullets, curly quotes).
- Final report: what you changed (files), tests added/updated, anything you could not do and why,
  and any decision you made that the contract left open.

## Exit codes (all agents use these)

| code | meaning |
|---|---|
| 0 | success |
| 1 | agent / recording failure (instruction failed or blocked) |
| 2 | unavailable: missing browser, model key, reset command, Playwright, network, setup |
| 3 | replay did not converge |
| 4 | compiled spec or readiness failed |
| **5 (new)** | invalid usage: unknown/missing argument or flag, bad flag value, invalid config file, refused option combination |

`fail(message, code)` in `src/cli.ts` gains code 5 (JSON error code `invalid-usage`, outcome
`invalid`). Agent dx-c audits every existing `fail(..., 2)` and reclassifies usage errors to 5.
Other agents: use 5 for usage errors in the code you write.

## Item 1a + 5a: spec scaffold and fixture (agent dx-a1, opus)

- Declared vars no longer fail when the env var is unset. The generated code reads
  `process.env.RUNID || freshVar('runid')`, where `freshVar` returns
  `'ci' + Date.now().toString(36)` plus a short random suffix (alphanumeric only, so it is safe in
  emails, slugs and names). An env var set to whitespace still fails validation as now.
  `build`/readiness keep passing explicit values, so readiness's distinct-inputs rule is unchanged.
- The flow module exports a Playwright `test` extended with a `flow` fixture, and re-exports
  `expect`. `flow.run(vars?, options?)` returns the outputs. The fixture creates the FlowRun,
  sets the test timeout to `BUDGET_MS`, applies the recorded browser (viewport/device options as
  fixture defaults a user's `test.use` can still override), and attaches `sitelooper-drift` after
  the test. `flow.run` also exposes the run (`flow.drift`, `flow.warnings`, `flow.echoed`) and
  `flow.steps`.
- New scaffold (`emitSpecFile`), runtime and readable styles both:
  ```ts
  import { test, expect } from './ticket.flow';

  test('ticket', async ({ flow }) => {
    const outputs = await flow.run();
    // Your assertions. This file is yours: sitelooper never rewrites it.
  });
  ```
- Existing exports (`createFlowRun`, `runFlow`, `steps`, `BUDGET_MS`, `RECORDED_USE`, `Vars`,
  `Outputs`, ...) stay, so specs scaffolded by 0.8 keep compiling and passing.
- `--standalone` readable files: the fixture is allowed (it is plain Playwright); no run record.

## Item 5b: smaller runtime flow file (agent dx-a1b, opus)

A runtime `<name>.flow.ts` is today ~16k lines: ~5k of `FLOW` data and ~11k of embedded engine.
Split the output into:
- `<name>.flow.ts`: the generated step code and the exports. Reviewable.
- `<name>.flow.data.ts`: `export const FLOW = {...}` (TS, not JSON, so it imports in CJS and ESM
  Playwright projects with no `resolveJsonModule` or import attributes).
- `<outputDir>/_sitelooper/runtime-<hash8>.ts`: the embedded engine, content-hashed, shared by
  every flow compiled with the same engine. Compile writes it if absent and removes runtime files
  no `.flow.ts` in that directory imports any more.
- The trio still needs only `@playwright/test`. None of the files match `*.spec.ts`.
- Everything that reads or writes a flow file must handle the set: lift (reads FLOW), readiness
  and check (hash every file of the set in evidence), repair/proposal (stage and apply the set;
  `apply` refuses if any of them changed), rerecord recompile, fault sites, `@sitelooper-flow`
  markers, stale-file detection, `existingStyle`. A 0.8 single-file runtime `.flow.ts` must still
  lift, check, repair and recompile (recompile writes the new split layout).
- Readable style is unchanged by this item.

## Item 3c + 6b: repair always proposes, readable files too (agent dx-a1, opus, with 1a/5a)

- `repair <name.flow.ts>` with no `--propose` writes the proposal to `<name>.repair.json` beside
  the flow file and prints `review it, then run: sitelooper repair apply <file>`. `--propose <file>`
  picks the path.
- `--out`, `--dry-run` and `--no-check-spec` are removed: refuse with exit 5 and a message naming
  `repair --propose` / `repair apply`.
- `repair <readable.flow.ts> [--propose f]` now stages and checks a candidate and writes a proposal
  like the runtime path; `repair apply` applies it.

## Item 5c + 6a: declared outputs, no credential outputs, relative URLs (agent dx-a2, opus)

- `do --output <key>` (repeatable; also `--output a,b`) declares a stable output name. The daemon
  tells the agent to report that value under exactly that detail key, the flow step records
  `declaredOutputs: string[]`, and a missing declared key in the report makes the `do` fail with
  status `failure` naming the key. Keys must match `^[a-z][a-z0-9_]*$` and be unique within a
  session (refuse with exit 5 otherwise).
- Compile: when the flow declares any outputs, the typed `Outputs` / `OutputKey` contain only the
  declared keys, unprefixed; every other reported value goes to `observed: Record<string, string |
  undefined>` (untyped). A flow with no declarations keeps today's typing (back-compat).
- Credential-like values never become outputs or observed values: keys matching
  `/pass(word)?|secret|token|otp|totp|api[_-]?key|credential/i`, and any value equal to the
  resolved value of an `{{env:}}`/`{{totp:}}` marker used in the flow. Applies to both styles and
  to `SITELOOPER_SPEC_OUTPUTS`.
- Runtime-style specs stop pinning the recorded origin: every recorded URL (gotos, URL checks,
  url preconditions) is stored relative to the recorded origin and resolved at run time against
  the origin of the actual start URL (`SITELOOPER_TARGET_URL`, else Playwright `baseURL`, else the
  recorded origin). Cross-origin URLs recorded in the flow (an IdP, a different host) stay absolute.
- MCP `do` gains `outputs?: string[]` (dx-f wires it; dx-a2 owns the CLI flag).

## Items 1b + 2: per-flow bundles, saving into the project, record/save, sessions (agent dx-b, opus)

- Config `bundleDir` (default `.sitelooper/flows`). One bundle per flow at `<bundleDir>/<name>.json`.
- Flow lookup for every command that takes `<flow-or-bundle>` (compile, build, rerecord, run,
  repair's bundle lookup, readable source resolution): an existing path, then
  `<bundleDir>/<name>.json`, then the legacy `snapshotFile` (config key or the old default
  `.sitelooper/procedures.json`) if it exists AND its flow name matches, then the user store.
  The procedure store used is always the one the flow came from: never a bundle holding another
  flow (this fixes the mixed-store bug at `src/spec/index.ts:227`).
- `stop --save-flow <name>` inside a project (a `sitelooper.config.json` found from cwd) also
  exports the bundle to `<bundleDir>/<name>.json` and prints its path. `--no-export` skips that.
  Outside a project it behaves as today. `flow export` stays for explicit paths.
- `sitelooper record <name> <url> [--session S]`: starts session S (default: `<name>`) with learning
  on, opens the url, and makes S the current session, remembering `<name>`.
- `sitelooper save [<name>]`: the current session's `stop --save-flow`, defaulting to the
  remembered name; clears the current session.
- Session resolution for every session command: `--session` > `SITELOOPER_SESSION` env > the
  current session (set by `record`, stored at `<project root>/.sitelooper/current-session` in a
  project, else `~/.sitelooper/current-session`) > `default`. When the current session is used
  implicitly, print `session: <name>` to stderr once per command (not with --json on stdout).
  A current-session file naming a session that no longer runs is ignored and removed by commands
  that would start a session.
- Launch-only flags (`--record`, `--headed`, `--learn`, `--viewport`, `--device`, `--script`)
  passed to a session that is already running print one warning line to stderr naming the flag and
  the session and how to apply it (stop first), and appear in `--json` under `warnings`. Exit code
  unchanged. (`--viewport/--device` already warn: make all six consistent.)
- MCP `save_flow`'s bundle path default moves to `<bundleDir>/<name>.json` (dx-f wires it).

## Items 3 (names, verbs) + 4 (help, ASCII, fragments) (agent dx-c, sonnet)

- `procedures` is the user-facing name: `sitelooper procedures list|show|rm|clear|repair` = the
  old `skills` subcommands. `skills` keeps working as a hidden alias (not in help).
  `SITELOOPER_PROCEDURES_DIR` aliases `SITELOOPER_SKILLS_DIR`. User-facing strings say
  "procedure" and "bundle" (never "skill" or "procedure snapshot"). Do not rename internal
  identifiers, files on disk or `~/.sitelooper/skills`.
- `sitelooper verify <name.flow.ts>` = `check --ready` (all its options). `check --ready` stays
  as an alias.
- `sitelooper debug script ...` and `sitelooper debug repair-procedures ...` are the new homes of
  `script` and `skills repair`; the old forms remain hidden aliases.
- `session stop` stays a hidden alias of `stop`; help shows `stop` only.
- Exit code 5 (above): audit and reclassify. Update the MCP exit-code text only if dx-f hasn't
  (coordinate by leaving `src/mcp/` to dx-f; dx-f adds 5).
- Help: `sitelooper --help` / `help` prints one line per command, grouped (Authoring, Build and
  verify, Repair, Inspect, Setup, Advanced), plus global options and exit codes, under ~60 lines.
  `sitelooper <command> --help` and `sitelooper help <command>` print that command's full help
  (move today's prose there). Every command, including the new `record`, `save`, `verify`,
  `procedures`, `debug` (and their options added by other agents: `do --output`, `stop --no-export`),
  has a help entry. Put the help text in a new module `src/cli/help.ts`.
- All help text is ASCII; a test asserts it.
- Doc fragments: `docs/fragments/<name>.md` for text repeated across docs (exit codes, credential
  markers and quoting, run id as its own word, one outcome per step). `scripts/sync-docs.mjs`
  replaces `<!-- fragment:<name> -->` ... `<!-- /fragment:<name> -->` regions in README.md,
  docs/*.md and plugin/skills/*/SKILL.md, and writes `src/cli/fragments.generated.ts` for the ones
  help uses (exit codes). `--check` exits 1 when anything is out of sync; a vitest test runs it.
  Create the fragments and the script and put the markers in place; the docs agent fills the prose.

## Item 8 + 3d: config, init, provider default (agent dx-e, sonnet)

- Config `isolation`: `"fixtures"` or `{ "reset": "<command>" }`. Legacy `resetCommand` and
  `fixtureIsolation` keep working; giving both forms with different meanings is an error (exit 5).
  `ResolvedProjectConfig` keeps `resetCommand` / `fixtureIsolation` as derived fields so callers
  don't change.
- Config `vars` values may be a string or `{ "value"?: string, "required"?: boolean }`;
  `requiredVars` still accepted and merged. Resolved shape unchanged (`vars`, `requiredVars`).
- `init`: detect `playwright.config.{ts,mts,js,mjs,cjs}` → `playwright.config`, its `baseURL`
  (simple string literal match) → `targetUrl`, a `package.json` script named like a reset/seed
  script (`reset:e2e`, `e2e:reset`, `db:reset`, `reset`, `seed`, `test:reset`, `db:seed`) →
  `isolation.reset: "npm run <script>"`. Write the new shape (`isolation`, `vars` objects,
  `bundleDir`). Print what was detected and what is still to fill in. An existing config: message
  and exit 5; `--force` overwrites. `--json` result lists `detected`.
- Provider: with no provider named, a bare generic key (`SITELOOPER_API_KEY` or config `apiKey`)
  now selects `openrouter`, not `zhipu`. A Z.ai key (`GLM_API_KEY`/`ZHIPU_API_KEY`) still selects
  zhipu. `doctor` explains the choice, and when only a generic key is set it says how to choose
  zhipu (`SITELOOPER_PROVIDER=zhipu`). Update the provider tests.
- `bundleDir` in `project.ts` is added by dx-b; dx-e restructures `isolation`/`vars` parsing. Keep
  your edits to your fields.

## Item 7: MCP (agent dx-f, sonnet)

Code against the CLI surface above (it is being built in parallel; mock the CLI in tests as the
existing MCP tests do).
- Every tool that can take more than a few seconds runs as a job and returns `{ job_id }`:
  `build`, `verify`, `check`, `run`, `repair_propose`, `rerecord`. `job_status` unchanged.
  `do`/`assert` stay foreground (progress notifications).
- Renames, with the old names kept as deprecated aliases (description starts "Deprecated: use X"):
  `build_start` → `build`; `save_flow` → `finish_recording` (input `keep_session?: boolean`; when
  true it saves and exports without stopping, if the CLI supports it; else document that it stops).
  `check` with `ready` → also reachable as `verify`.
- New tools: `record` (`name`, `url`, `session?`, `headed?`) → `record`; `brief` (`file` or
  `text`, `append?`); `note` (`text`); `compile` (`flow`, `style?`); `run` (`flow`, `vars?`) as a
  job; `do` gains `outputs?: string[]` → `--output`.
- `finish_recording`'s bundle default: omit `--out` and let the CLI export into `bundleDir`.
- Exit code 5 → `isError: true`, text "invalid usage".
- Update `docs/mcp.md`'s tool table only (prose is the docs agent's).

## Ownership map

| agent | owns |
|---|---|
| dx-a1 | `emitSpecFile` and the fixture exports in `src/spec/emit.ts`, scaffold in `emit-readable.ts`, `src/spec/repair.ts`/`proposal.ts` readable-propose and always-propose, the `repair` command in `cli.ts` |
| dx-a1b | flow-file splitting: the FLOW/engine emission in `emit.ts`, `runtime-source.ts`, `lift.ts`, `readiness.ts`/`check.ts` hashing, multi-file handling in `proposal.ts`/`rerecord-input.ts` |
| dx-a2 | outputs and URLs: `src/agent/report.ts`/`prompt.ts` (declared keys), daemon step recording, `ir.ts` outputs, output typing in `emit.ts`/`emit-readable.ts`, URL emission, `do --output` in `cli.ts` |
| dx-b | `src/spec/bundle.ts`, `recordedSpec`/`readableTarget` in `src/spec/index.ts`, `bundleDir` in `project.ts`, `shared/paths.ts`, session resolution, `stop`/`record`/`save` in `cli.ts`, launch-flag warnings |
| dx-c | `src/cli/help.ts` (new), USAGE removal, command aliases/dispatch for procedures/verify/debug, `fail()` and the code-5 audit, `docs/fragments/`, `scripts/sync-docs.mjs` |
| dx-e | `isolation`/`vars` in `project.ts`, `init` in `cli.ts`, provider default in `src/agent/llm.ts`, `doctor` text |
| dx-f | `src/mcp/*`, `test/mcp*`, the tool table in `docs/mcp.md` |

Expected overlaps the lead will merge: dx-a1 and dx-a1b in `emit.ts` and `proposal.ts`; dx-a2 and
dx-a1 in `emit.ts`; dx-b, dx-c and dx-e in `cli.ts`/`project.ts`. Keep hunks small.
