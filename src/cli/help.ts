import { EXIT_CODES_FRAGMENT } from './fragments.generated.js';

/**
 * CLI help. Every string here is plain ASCII: the help is printed to consoles
 * (Windows code pages, CI logs) that turn anything else into `?`.
 *
 * `sitelooper --help` / `help`        -> overview, one line per command
 * `sitelooper <cmd> --help` / `help <cmd>` -> that command's full help
 */

interface CommandHelp {
  /** Overview group; hidden commands (aliases) have none. */
  group?: 'Authoring' | 'Build and verify' | 'Repair' | 'Inspect' | 'Setup' | 'Advanced';
  /** Overview line: `usage` then `summary`. */
  usage: string;
  summary: string;
  /** Full help body (after the usage line). */
  body: string;
}

const VERIFICATION_OPTIONS = `Verification options:
  --var k=v                       repeatable; {n} supplies fresh per-run values
  --reset-cmd "<command>"         prepare fresh state before each execution
  --fixture-isolation             declare that project fixtures prepare fresh data
  --config <playwright.config.ts> --project <name>
  --target-url <url>              override the recorded entry URL
  --negative-spec <file.spec.ts>  explicit test asserting failure detection
  --faults [step|all]             with verify/--ready or build: after the clean runs, run the spec
      again with one state-changing action withheld per run, and require each run to FAIL. A run
      that still passes names an action whose effect nothing checks. "step" (the default) withholds
      one action per flow step, the last that changed the app; "all" withholds each in turn.
      Runtime-style files only; needs no model.
  --isolated                      compiler smoke test; cannot establish readiness
  --report <file.json>            write the result document to a path you chose, creating its
      directory; the same bytes --json prints. For verify and build this is the readiness evidence
      file, moved rather than copied. Independent of --json.
  Readiness requires distinct inputs for parameterized flows, all required steps executed, no
  skipped tests, no already-satisfied shortcuts and no blocking locator drift: a fallback on an
  action, or on a read a later step or assertion uses, blocks; one on a read that only feeds the
  final report is listed as a warning. build's convergence applies the same rule. Retries are
  disabled. Missing setup or dependencies means unavailable, never a successful check.`;

const COMMANDS: Record<string, CommandHelp> = {
  record: {
    group: 'Authoring',
    usage: 'record <name> <url> [--session S]',
    summary: 'start a learning session for flow <name> at <url>; later commands use it',
    body: `Starts session S (default: <name>) with learning on, opens <url>, makes S the current
session and remembers <name> for \`save\`. Later session commands (do, assert, peek, var, ...)
use the current session without --session.`,
  },
  open: {
    group: 'Authoring',
    usage: 'open <url>',
    summary: 'deterministic navigation, no model',
    body: 'Navigates the session browser to <url> without a model.',
  },
  do: {
    group: 'Authoring',
    usage: 'do "<instruction>"',
    summary: 'one logical, verifiable outcome, worked by the agent',
    body: `Options:
  --instruction-file <file> | --stdin   multiline input without shell quoting
  --output <key>                        declare a stable output name (repeatable; or --output a,b);
      the agent reports that value under exactly that key, is asked once if the report leaves it
      out, and the do fails (status failure, naming the key) when it is still missing. Keys match
      [a-z][a-z0-9_]*, must not name a credential (password, token, secret, ...), and are unique
      within a session; anything else exits 5. The compiled spec's Outputs type carries the
      declared keys unprefixed and every other value under \`observed\`.
  --max-turns N  --timeout S  --turn-timeout S  --json  --progress  --verbose
  --provider <name> --model <id> --fallback-model <id> --no-escalate

Write one outcome and its verification per instruction. Credentials: use {{env:NAME}} in
instructions ({{totp:NAME}} for a one-time code from a TOTP seed); set NAME before starting the
session. Pass the marker exactly, in SINGLE quotes (do 'sign in with {{env:APP_PASSWORD}}'), never
$NAME: a shell expands $NAME inside double quotes and the secret itself is recorded. A "$0" arrives
as the shell's name ("total /bin/sh.00"), so an argument or --stdin text that holds one is refused
(--allow-shell-path overrides).`,
  },
  assert: {
    group: 'Authoring',
    usage: 'assert "<condition>"',
    summary: 'check a condition now; never acts',
    body: `Exit 0 held, 1 not held, 2 unavailable. In a --learn session a passing assert becomes a flow
step that fails the run when it does not hold (no model, no recovery). State the expected text in
the sentence itself.
Takes --timeout, --max-turns, --json, --instruction-file/--stdin and the provider/model options.`,
  },
  var: {
    group: 'Authoring',
    usage: 'var <name>=<value>',
    summary: 'declare a value that changes between runs (becomes a {{name}} slot)',
    body: 'Every later occurrence of the value in an instruction becomes a {{name}} slot in the recorded flow.',
  },
  brief: {
    group: 'Authoring',
    usage: 'brief <file.md> [--append]',
    summary: 'load optional app conventions into the session',
    body: 'Loads a briefing file as context for the session. --append adds to an existing briefing.',
  },
  note: {
    group: 'Authoring',
    usage: 'note "<text>"',
    summary: 'add session context the agent should know',
    body: 'Adds a note to the session context.',
  },
  reset: {
    usage: 'reset',
    summary: 'clear the conversation',
    body: 'Clears the session conversation; the browser, briefing and notes are kept.',
  },
  peek: {
    group: 'Inspect',
    usage: 'peek [--selector <css>] [--interactive]',
    summary: 'show the current page snapshot',
    body: 'Prints the page title, URL and an accessibility snapshot. No model.',
  },
  screenshot: {
    group: 'Inspect',
    usage: 'screenshot [path] [--full-page]',
    summary: 'save a screenshot',
    body: 'Saves a screenshot of the session browser and prints its path.',
  },
  save: {
    group: 'Authoring',
    usage: 'save [<name>]',
    summary: 'stop the current session and save its flow',
    body: `Same as \`stop --save-flow <name>\` for the current session; <name> defaults to the name given
to \`record\`. Inside a project it also exports the bundle to <bundleDir>/<name>.json. Clears the
current session.`,
  },
  stop: {
    group: 'Authoring',
    usage: 'stop [--all] [--save-flow <name>] [--no-export]',
    summary: 'stop a session; optionally save its flow',
    body: `Stops the session and prints video paths if it was recorded.
  --all               stop every session, including the default one
  --save-flow <name>  save the learned flow; inside a project (sitelooper.config.json) it also exports
                      the bundle to <bundleDir>/<name>.json
  --no-export         with --save-flow: skip the bundle export`,
  },
  session: {
    group: 'Inspect',
    usage: 'session list',
    summary: 'list running sessions',
    body: `Lists sessions. Session resolution for every session command: --session, then the
SITELOOPER_SESSION environment variable, then the current session set by \`record\`, then "default".`,
  },
  compile: {
    group: 'Build and verify',
    usage: 'compile <flow-or-bundle> [--out <dir>] [--style readable|runtime]',
    summary: 'emit a Playwright spec from a flow (no daemon, no model)',
    body: `Options:
  --out <dir>          output directory (default: the project outputDir)
  --allow-demoted      compile steps pinned to a demoted procedure anyway
  --overwrite-spec     replace your existing .spec.ts
  --style readable|runtime
      readable writes plain Playwright code (no run-time locator fallback); runtime, the default,
      writes the self-healing file. A recompile keeps an existing file's style unless --style says
      otherwise; the project config's "style" applies to new files.
  --standalone         with --style readable: hand the file over; no regenerate header, no link to
      the recording, and sitelooper never overwrites it again. For specs contributed to other projects.
compile, build, rerecord and repair also take a readable <name>.flow.ts, which leads back to its bundle.
--force is rejected: use --allow-demoted or --overwrite-spec separately.`,
  },
  build: {
    group: 'Build and verify',
    usage: 'build <flow-or-bundle> [--var k=v] [--converge [N] | --no-converge]',
    summary: 'compile, then prove the spec with three clean runs',
    body: `Options:
  --out <dir>  --style readable|runtime  --rerecord-runs n
  --converge [N] | --no-converge
      With a reset command (--reset-cmd or the project config) build converges first by default: it
      runs the compiled spec once and re-records the step a refusal, failure or blocking fallback
      names, up to 2 rounds (--converge N sets the count; the model works those steps only). Without
      a reset command it prints one line saying convergence was skipped. --no-converge: compile and
      readiness only. With no model API key it compiles and checks once, and stops "unavailable" if
      a re-record is needed.

${VERIFICATION_OPTIONS}`,
  },
  verify: {
    group: 'Build and verify',
    usage: 'verify <name.flow.ts> [--runs N] [--var k=v]',
    summary: 'readiness gate for an existing spec (same as check --ready)',
    body: `Runs the readiness gate on an existing compiled artifact: clean, retry-free runs with every
step executed. Takes every option of check. Exit 0 ready, 4 failed, 2 unavailable.

${VERIFICATION_OPTIONS}`,
  },
  check: {
    group: 'Build and verify',
    usage: 'check <name.flow.ts> [--var k=v] [--reset-cmd "<cmd>"]',
    summary: 'one plain Playwright execution of a compiled spec',
    body: `One plain Playwright execution. \`check <file> --ready [--runs N]\` is the readiness gate
(same as \`verify\`).

${VERIFICATION_OPTIONS}`,
  },
  flow: {
    group: 'Inspect',
    usage: 'flow list | show <name> | export <flow> --out <bundle.json>',
    summary: 'list, show and export recorded flows',
    body: `  flow list                                 recorded flows
  flow show <name>                          one flow's steps
  flow export <flow> --out <bundle.json>    portable flow plus its pinned procedures`,
  },
  repair: {
    group: 'Repair',
    usage: 'repair <flow.ts> [--propose <file>] | repair apply <file>',
    summary: 'propose a checked repair for a drifted spec, then apply it',
    body: `  repair <name.flow.ts> [--propose <proposal.json>] [--converge N] [verification options]
  repair apply <proposal.json>     apply the exact checked candidate; no browser run

repair always proposes: it writes the proposal to <name>.repair.json beside the flow file (or to
--propose <file>) and prints the command to review and apply it. It performs 1 triage run, N
convergence runs (default 1), then checks the staged candidate under plain Playwright. Nothing
else is written until \`repair apply\`. An applied or stale proposal at the default path is
replaced; an unapplied one is refused. Repair never rewrites your .spec.ts.
On a readable spec it re-records the step it fails at, recompiles readable and checks it again
(--converge N rounds, default 1; needs a model key), then puts the file and its bundle back and
proposes both; \`repair apply\` writes them together. If the spec already passes, nothing is
proposed (exit 0). A readable file compiled from the user store (no bundle) cannot be proposed.
--out, --dry-run and --no-check-spec were removed (exit 5); use --propose and \`repair apply\`.

${VERIFICATION_OPTIONS}`,
  },
  rerecord: {
    group: 'Repair',
    usage: 'rerecord <flow> <step-id> [--instruction "<text>"] [--runs N]',
    summary: 'unpin one step and record it again',
    body: `  rerecord <flow> <step-id> [--instruction "<text>" | --instruction-file <file> | --stdin]
           [--runs N] [--var k=v] [--reset-cmd "<command>"] [--style readable|runtime]

A readable <name>.flow.ts re-records its bundle, then is recompiled readable in place; a bundle or
flow given with --style is also compiled (into --out or the project outputDir).`,
  },
  procedures: {
    group: 'Inspect',
    usage: 'procedures list|show|rm|clear',
    summary: 'inspect the learned procedure store',
    body: `  procedures list [--origin <origin>]
  procedures show <id>
  procedures rm <id>
  procedures clear --origin <origin> | --all

The store is ~/.sitelooper/skills, or $SITELOOPER_PROCEDURES_DIR when set.
\`skills\` is accepted as an alias of \`procedures\`. For drift repair see \`debug repair-procedures\`.`,
  },
  init: {
    group: 'Setup',
    usage: 'init [--force]',
    summary: 'create sitelooper.config.json for this project',
    body: `Writes sitelooper.config.json in the current directory. It looks for a Playwright config
(and its baseURL, used as targetUrl) and a reset or seed npm script (written as isolation.reset),
prints what it found and what is still to fill in. With an existing config it refuses (exit 5);
--force overwrites it. Set isolation (a reset command, or "fixtures") before build.`,
  },
  doctor: {
    group: 'Setup',
    usage: 'doctor',
    summary: 'inspect browser, Node and provider setup',
    body: 'Shows the browser, Node, provider and models in use, and why the provider was chosen.',
  },
  config: {
    group: 'Setup',
    usage: 'config [set <key> <value>]',
    summary: 'show or set provider/model defaults',
    body: `  config                       print the session's effective config
  config set <provider|model|fallbackModel|baseUrl|apiKey|jev|jevApiKey|jevModel|vision|visionAuto> <value>

Applies to the next instruction; running daemons re-read the file per call.
Provider presets: openrouter (default with OPENROUTER_API_KEY), zhipu, novita, openai, anthropic;
pick one with SITELOOPER_PROVIDER. doctor says which is in use and why.
Vision (off by default): SITELOOPER_VISION=on (or config set vision on) shows the model its
screenshots, only if its model takes images; SITELOOPER_VISION_AUTO=on also attaches one after each
state-changing action.`,
  },
  mcp: {
    group: 'Setup',
    usage: 'mcp',
    summary: 'MCP server over stdio (Claude Code, Cursor, VS Code, Claude Desktop)',
    body: 'Runs the MCP server on stdio. See docs/mcp.md for the tools.',
  },
  run: {
    group: 'Advanced',
    usage: 'run <flow> [--var k=v]',
    summary: 'adaptive replay of a recorded flow with agent recovery',
    body: `Replays the flow; recovers a step with the agent only if it broke. Launches in the browser the
flow was recorded in unless --viewport/--device say otherwise. --record writes a video.
  --max-turns N  --timeout S  --no-escalate  --recovery-model <id>`,
  },
  debug: {
    group: 'Advanced',
    usage: 'debug script|repair-procedures',
    summary: 'exploratory raw action export; procedure drift repair',
    body: `  debug script [out.spec.ts] [--title T] [--clear]
      exploratory raw action export of a recording session; use build for tests
  debug repair-procedures --drift <file.json> [--dry-run] [--model M]
      repair learned procedures from run drift tickets

\`script\` and \`skills repair\` are accepted as aliases.`,
  },
  help: {
    usage: 'help [<command>]',
    summary: 'this help',
    body: 'Prints the overview, or the full help of one command.',
  },
  version: {
    usage: 'version',
    summary: 'print the installed version',
    body: 'Same as --version.',
  },
};

/** Hidden alias -> the entry it shares. Not listed in the overview. */
const ALIASES: Record<string, string> = {
  skills: 'procedures',
  script: 'debug',
};

const GROUPS = ['Authoring', 'Build and verify', 'Repair', 'Inspect', 'Setup', 'Advanced'] as const;

const GLOBAL_OPTIONS = `Global options:
  --session <name> --json --progress --verbose --headed --record --learn
  --provider <name> --model <id> --fallback-model <id> --no-escalate
  --max-turns N --timeout S --turn-timeout S
  --viewport WxH --device "<Playwright device, e.g. iPhone 13>"
      the browser a session starts in; a saved flow stores it, and run/compiled specs use it
  --json emits versioned results for authoring, compilation, checking and repair.
  Project defaults: sitelooper.config.json (nearest ancestor); CLI flags override them.`;

/** The exit-code fragment (docs/fragments/exit-codes.md) as help lines. */
function exitCodeLines(): string[] {
  const text = EXIT_CODES_FRAGMENT.replace(/^Exit codes:\s*/, '').replace(/`/g, '').replace(/\.$/, '');
  return text.split('; ').map((part) => `  ${part.replace(/^(\d)\s+/, '$1  ')}`);
}

function pad(s: string, n: number): string {
  return s.length >= n ? `${s} ` : s + ' '.repeat(n - s.length);
}

export function overviewText(): string {
  const lines = ['sitelooper - author browser tests with an agent; run compiled tests with Playwright', ''];
  lines.push('Workflow:  record <name> <url> -> do "<outcome>" ... -> save -> build <name> -> verify <name.flow.ts>', '');
  for (const group of GROUPS) {
    lines.push(`${group}:`);
    for (const entry of Object.values(COMMANDS).filter((c) => c.group === group)) {
      lines.push(`  ${pad(entry.usage.split(' ').slice(0, 1).join(' '), 12)}${entry.summary}`);
    }
  }
  lines.push('', 'sitelooper <command> --help (or help <command>) prints that command in full.', '', GLOBAL_OPTIONS, '', 'Exit codes:', ...exitCodeLines());
  return lines.join('\n');
}

export function commandHelpText(name: string): string | null {
  const entry = COMMANDS[ALIASES[name] ?? name];
  if (!entry) return null;
  return `usage: sitelooper ${entry.usage}\n\n${entry.body}\n\n${GLOBAL_OPTIONS}\n\nExit codes:\n${exitCodeLines().join('\n')}`;
}

/** The text for `--help` / `help [topic]`; null when the topic is not a command. */
export function helpText(topic?: string): string | null {
  return topic ? commandHelpText(topic) : overviewText();
}

/** Every command name that has a help entry (aliases included). */
export function helpCommands(): string[] {
  return [...Object.keys(COMMANDS), ...Object.keys(ALIASES)];
}
