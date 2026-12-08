---
name: sitelooper
description: Drive a local browser with whole natural-language steps through the sitelooper CLI. Each `sitelooper do "<instruction>"` is worked by sitelooper's own small model against a persistent Playwright browser and returns one verified result, instead of you clicking, filling and asserting element by element. Use for executing a manual test plan or multi-step check against a web app on this machine, exploring an app with sessions, peek and screenshot, recording a session once and replaying it (`record`, `save`, then `run <flow>`, optionally with a video) when asked to run, repeat, replay or rerun it, and as the reference for sitelooper's sessions, learning mode, briefs and flags. To produce a committed Playwright test use write-browser-test; to repair one use fix-browser-test.
---

# sitelooper: agent-in-the-loop browser automation

## Setup check

Before the first command: `sitelooper --version` must print 0.8.1 or later. If it is missing or
older, ask the user before running `npm install -g sitelooper@0.8.1` (Node 20 or later). Then run
`sitelooper doctor`. If it reports no API key, ask the user to set one in their own shell and
restart; never ask for a key in the conversation or write one into a file or command line.
sitelooper runs a browser on the machine where the commands run, so it needs a shell on the user's
computer and an app reachable from it.

`sitelooper` takes one natural-language instruction and returns one concise
structured result — `{status, summary, details?, evidence?}` — instead of you
issuing several selector-aware, wait-aware calls per logical step. A configured
LLM provider translates the instruction into Playwright tool calls against a
persistent browser, verifies the result, and reports back. Use `sitelooper
doctor` to check the local browser and provider setup, and supply provider
credentials through environment variables or `sitelooper config`. Setting only
`OPENROUTER_API_KEY` selects the benchmarked pairing (deepseek-v4.1-flash,
escalating to glm-5.3); choose another provider with `SITELOOPER_PROVIDER`.

## Core loop

```sh
# deterministic verbs — no agent tokens spent
sitelooper open http://localhost:5173
sitelooper brief docs/AUTOMATION_GUIDE.md   # load app-specific conventions/selectors into the session
sitelooper note "runid is k7x2"             # record run state the agent must know
sitelooper peek [--selector css] [--interactive]
sitelooper screenshot [path]

# the core verb — anything requiring judgment or multi-part assertions
sitelooper do 'log in as {{env:TEST_USER}} using {{env:TEST_PASSWORD}}'   # single quotes: see Credentials
sitelooper do "create a supplier organisation named 'k7x2 MTP Supplies Ltd' and confirm it appears in the Organisations list with the count incremented" --json

# housekeeping — answered immediately, even while a `do` is running
sitelooper session list                    # `sessions` in MCP
sitelooper stop [--all]                     # prints video paths if the session was recorded
sitelooper config
```

- <!-- fragment:exit-codes -->Exit codes: `0` success; `1` agent or recording failure (an instruction failed or was blocked); `2` unavailable (missing browser, model key, Playwright, network or setup); `3` replay did not converge; `4` compiled spec or readiness failed; `5` invalid usage (unknown or missing argument or flag, bad value, invalid config).<!-- /fragment:exit-codes -->
- `--json` gives `{schemaVersion, stage, outcome, nextActions, report, turns, usage, model}`; on any bail-out it also carries `actions` (the
  ordered tool calls that ran — check before blindly repeating a mutation), `transcriptTail`, and
  `finalState` (where the browser was left).
- `--verbose` / `--progress` stream the internal agent's turn-by-turn activity to stderr.

| Flag | Default | |
|---|---|---|
| `--max-turns` | 30 | agent turn cap per instruction |
| `--timeout` | 300 | wall-clock seconds for the whole instruction |
| `--turn-timeout` | 90 | wall-clock seconds for one LLM call — see below |

## Tests: authoring and repair

To turn steps into a committed Playwright test (`record`, `do`, `save`, `build`, then `verify`),
follow the `write-browser-test` skill. To repair a compiled spec after a red run (`repair`, which
always proposes, then `repair apply`, and `rerecord`), follow the `fix-browser-test` skill.

## Record once, replay it

When the user asks to run a session again, repeat it, replay it, rerun what was learned, or record a
video of a repeat run, save the session as a **flow** and replay the flow with `run`. Do not re-issue
the same `do`s: that is the learning-mode path below, which is matched one instruction at a time and
still uses the model until each procedure has two clean successes.

```sh
sitelooper record contact https://app.example.com      # learning session "contact", now the current session
sitelooper var runid=r1                                # every later "r1" becomes a {{runid}} slot
sitelooper do "create a contact: First name 'Test', Last name 'Speaker r1', Email 'test.r1@example.com', Phone '+1 555 010 0101'; confirm 'Test Speaker r1' is listed" --output contact_name
sitelooper save                                        # saves the recorded steps as flow "contact"

sitelooper --session rep --record run contact --var runid=r2   # replays with no model; recovers a step only if it broke
sitelooper --session rep stop                                  # prints the video path
```

`do --output <key>` (repeatable) declares a value the step must report under exactly that key;
the step fails if it is missing. Declared keys become the typed outputs of a compiled test.

- Replay in a **fresh** session, so a login is replayed rather than reused from the browser profile.
- `run --json` reports each step's `tier`: `A` replayed with no model, otherwise the model recovered it.
- Each run should create its own records: pass a new `--var runid=` every time.
- Check what the replay **created** on the page or in the app, not only its exit code; report a
  read-back that names a different record than the one this run created.

### Values decide what replays

- **Write every value into the instruction.** A field the agent fills with test data it made up is
  stored as a fixed literal, so every replay types the first run's value. "Plausible test values for
  the other fields" is the wrong instruction for anything you will replay.
- <!-- fragment:runid -->Write the run id as its own word or segment (`Speaker r1`, `test.r1@example.com`, `test-speaker-r1`), never glued inside a word (`testspeakerr1`): inside a word it is not recognised and stays the first run's value.<!-- /fragment:runid -->

## Learning mode — repeated work gets cheaper

Start a test-authoring session with `--learn`. Every `do` that succeeds is compiled
into a stored, parameterised procedure; on later `do`s that start on the same page the internal agent
is offered those procedures, replays one deterministically, and only reasons about steps that no longer
work. A run that took 14 internal turns the first time typically takes 2–3 the next, with the same
report shape and every value still read back from the live page.

This makes ad-hoc `do`s cheaper over time. It is not how to repeat a whole session (see above):
a procedure replays with no model only after two clean successes, until then the model chooses
whether to use it, and a procedure that spans several pages is offered only from its first one.

```sh
sitelooper record demo http://localhost:5173
sitelooper do 'sign in as {{env:TEST_USER}} using {{env:TEST_PASSWORD}} and create a project named "k7 Demo"'
sitelooper procedures list                # what has been learned for each site
sitelooper procedures show <id>           # the steps, their fallbacks, what is a parameter
```

Two habits make it work well: keep the *values* in the instruction text (a name, a cost, a url) — that
is how they become parameters rather than hard-coded literals — and keep instruction boundaries stable
across runs (one `do` = one whole outcome, as above), so the procedure learned last time matches the
outcome asked for this time. The store lives per site under `~/.sitelooper/skills/`; `procedures rm`
removes anything you do not want replayed.

## When a `do` misbehaves

Control commands do **not** queue behind the running instruction, so you can always look and
intervene:

```sh
sitelooper session list             # is the daemon alive? answers in ms, mid-instruction
sitelooper screenshot               # what is the browser actually looking at right now
sitelooper stop --session <name>    # aborts the in-flight instruction, then exits
```

`stop` preempts rather than waits. The `do` you interrupted returns a `blocked` report with its
actions log — it does not hang, so a stuck run is always recoverable. If a control command *does*
hang, the daemon is genuinely wedged (kill the pid from `session list`); that is a bug worth
reporting, not the normal busy state.

A model that reasons without ever issuing a tool call is caught by a per-turn watchdog: the turn is
aborted at `--turn-timeout`, retried once with a nudge, and after three such turns the instruction
ends as `blocked` with the reasoning in `transcriptTail`. So a stall costs seconds, not the full
`--timeout`. If you see that report, the instruction was almost certainly too broad — split it.

## Writing good instructions

<!-- fragment:one-outcome -->Record one logical, verifiable outcome per `do`; do not pack unrelated checks into one instruction. Put deterministic sub-actions (navigation, screenshots, spot-checks) on `open`, `peek` and `screenshot`, which need no model.<!-- /fragment:one-outcome --> Many independent assertions in one instruction burn the turn budget and make the agent stall on planning.
Instructions asking for two unrelated artifacts at once ("report the console output *and* the
innerHTML of #root") are the classic failure case: ask for one, then the other.

**Server response vs live DOM.** Every observation tool the agent has shows the live,
post-JavaScript DOM. It also has `fetch_source`, which returns the raw HTTP response body with no
JS executed, and it is instructed to call that before claiming anything about server-rendered
output — so an SSR bug (element absent from the source) is distinguished from a hydration bug
(present in the source, missing live). Reports name their source: "the live DOM contains…" vs "the
server response contains…". If a distinction matters to you, ask for it explicitly, and treat any
unattributed claim in a summary as an inference rather than an observation.

## Sessions

`--session <name>` owns a detached daemon with a persistent Chrome profile under
`~/.sitelooper/sessions/<name>/` — logins and conversation history survive daemon restarts. `brief`
and `note` content survives history trimming. `stop` kills the daemon; the profile stays.

A command picks its session from `--session`, then `SITELOOPER_SESSION`, then the current session
(set by `record`, cleared by `save`), then `default`. When it uses the current session implicitly it
prints `session: <name>` on stderr. In a script or another agent, pass `--session` or set
`SITELOOPER_SESSION` so commands do not depend on what was recorded last. Launch-only flags
(`--record`, `--headed`, `--learn`, `--viewport`, `--device`, `--script`) given to a session that is
already running only print a warning; stop it first to apply them.

`sitelooper debug script` exports a session's raw actions as an exploratory Playwright script. Do
not use it for tests; `build` is for that.

## Recording a session

`--record` on the first call of a session (the one that launches the browser) records the whole
session to webm, one file per tab, under `~/.sitelooper/sessions/<name>/video/`:

```sh
sitelooper open http://localhost:5173 --session run1 --record
sitelooper do "..." --session run1
sitelooper stop --session run1              # prints:  video: .../video/page@<hash>.webm
```

Playwright only writes the video out when the browser context closes, so: it cannot be started or
stopped mid-session, nothing is readable until `stop`, and killing the daemon any other way loses
the recording entirely. `sitelooper config` reports `recording` so you can check which mode a
running session is actually in — passing `--record` to an already-running session does nothing.

Use it when you need to show a human what happened, or to debug a flow that fails intermittently.
For a single moment, `screenshot` is cheaper and readable immediately.

## Design boundary — this tool is app-agnostic

`sitelooper` itself has no knowledge of any specific app under test. All app-specific knowledge
(selectors, class names, gestures, URLs, workflow assumptions) belongs in the `brief` you load or
the instruction text you write — never assume the tool "knows" an app's UI. See the project README
(https://github.com/restspace/sitelooper#readme) for the full design rationale and the complete tool/provider
reference if you need more than this skill covers.
