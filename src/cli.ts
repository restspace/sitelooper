import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { clip } from './shared/text.js';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AnthropicProvider, OpenAICompatProvider, globalConfigPath, resolveProviderConfig, writeGlobalConfig, type Provider } from './agent/llm.js';
import type { Report } from './agent/report.js';
import { encodeFrame, LineDecoder, storeMismatch, type FlowRunResult, type Frame, type PingInfo, type Request, type ResultFrame } from './shared/protocol.js';
import { aliasLegacyEnv, sessionNames, sessionsDir, socketPath, validateSessionName } from './shared/paths.js';
import { candidateExpr } from './daemon/recorder.js';
import { fillParams } from './skills/compile.js';
import { SkillStore, originOf, skillsDir, successRate, type Skill } from './skills/store.js';
import { factStoreFor } from './skills/facts-url.js';
import { listFlows, loadFlow, loadFlowFile, saveFlow, type Flow } from './skills/flow.js';
import { drainDrift, llmProposer, triage, type DrainSummary, type DriftTicket } from './skills/repair.js';
import { cascadeProposer } from './skills/repair-jev.js';
import { buildSystemOne, resolveSystemOneConfig } from './agent/system-one.js';
import { compileFlow, existingStyle, isSpecStyle, type SpecStyle } from './spec/index.js';
import { compilerProvenance } from './spec/bundle.js';
import { converge, decideBuildConvergence, omittedToRecover, roundLine } from './spec/converge.js';
import { foldTicketEvidence, mintVars, notConverged, reorderByEvidence } from './spec/repair.js';
import { emitFlowFile } from './spec/emit.js';
import { carryFactSnapshot, carryFingerprints, carryRecipeSnapshot, flowToSpec, type SpecFlow } from './spec/ir.js';
import { summarise } from './execution/facts.js';
import { ComponentStore } from './skills/components.js';
import { LiftError, liftFlowFile } from './spec/lift.js';
import { diffSpecChanges, foldPatchedVariants, reloadStaged, rerecordDiagnostics, stageRepair } from './spec/repair.js';
import { diagnosticLine, formatDiagnostic, type Diagnostic } from './spec/diagnostics.js';
import { runSpecCheck, type SpecCheckResult } from './spec/check.js';
import { runReadinessCheck } from './spec/readiness.js';
import { applyProposal, clearStaleProposal, defaultProposalFile, saveProposal, sourceHash, stageProposal, type RepairProposal } from './spec/proposal.js';
import { loadProjectConfig, ProjectConfigError } from './project.js';
import { InitExistsError, initReport, runInit } from './cli/init.js';
import { exportFlowBundle, readableTarget } from './spec/index.js';
import { resolveRerecordInput, stageRerecordInput, persistRerecordInput, recompileAfterRerecord } from './spec/rerecord-input.js';
import { isReadableFlowFile } from './spec/lift.js';
import { readFlowSource } from './spec/flow-set.js';
import { holdFiles, readableStoreRefusal, repairFlagRefusal } from './spec/repair.js';
import {
  backupFlowFile,
  formatRerecordDiagnostic,
  RerecordError,
  rerecordVerdict,
  insertOmittedStep,
  dropRecoveredOmission,
  recordedFromRuns,
  rethreadUrlRefs,
  chainToRetire,
  stepLine,
  stepNote,
  stepOf,
  unpinStep,
  type RerecordRun,
} from './spec/rerecord.js';
import os from 'node:os';
import { shellExpansionRefusal } from './shared/shell-expansion.js';
import { parseDeclaredOutputs } from './shared/declared-outputs.js';
import { clearCurrentSession, dropStaleCurrentSession, resolveSession, sessionNote, writeCurrentSession } from './cli/session.js';
import { UsageError, exportSavedFlow, flowLookup, parseRecordArgs, parseSaveArgs, stageRunBundle } from './cli/record.js';
import { launchFlagWarnings, noteLaunchWarnings, withLaunchWarnings } from './cli/launch-flags.js';


/** A mistake in the command line itself: exit 5 (invalid usage). */

interface ParsedArgs {
  command: string;
  positional: string[];
  flags: Map<string, string | boolean>;
}

function parseArgv(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  const valueFlags = new Set([
    'session',
    'max-turns',
    'timeout',
    'turn-timeout',
    'provider',
    'model',
    'fallback-model',
    'viewport',
    'device',
    'base-url',
    'selector',
    'title',
    'origin',
    'save-flow',
    'recovery-model',
    'drift',
    'var',
    'out',
    'converge',
    'reset-cmd',
    'rerecord-runs',
    'instruction',
    'runs',
    'config',
    'project',
    'target-url',
    'negative-spec',
    'faults',
    'instruction-file',
    'propose',
    'report',
    'style',
    'output',
  ]);
  /**
   * Every flag that takes no value. Unknown options are rejected rather than
   * assumed boolean: an unrecognised `--url http://…` used to set a phantom
   * boolean and drop the URL into the positionals, where `do` appended it to
   * the instruction. The run still worked, so nothing looked wrong — but the
   * compiled skill's template carried the URL and a slot for it, and no later
   * instruction could bind that template. A typo silently changing what the
   * agent was asked to do is not a defensible default for a tool whose
   * results are meant to be reproducible.
   */
  const booleanFlags = new Set([
    'all',
    'allow-shell-path',
    'append',
    'clear',
    'dry-run',
    'force',
    'allow-demoted',
    'overwrite-spec',
    'ready',
    'isolated',
    'fixture-isolation',
    'stdin',
    'no-check-spec',
    'no-converge',
    'full-page',
    'headed',
    'help',
    'interactive',
    'check-spec',
    'json',
    'learn',
    'no-escalate',
    'no-export',
    'progress',
    'record',
    'script',
    'standalone',
    'verbose',
    'version',
  ]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const name = arg.slice(2);
      if (name === 'converge' && !/^\d/.test(argv[i + 1] ?? '')) {
        // `build --converge` may stand bare (3 rounds); it must not swallow the next flag.
        flags.set(name, '');
      } else if (name === 'faults' && !/^(step|all)$/.test(argv[i + 1] ?? '')) {
        // `--faults` may stand bare (one action per flow step); it must not swallow a flow name or the next flag.
        flags.set(name, 'step');
      } else if (valueFlags.has(name)) {
        flags.set(name, argv[++i] ?? '');
      } else if (booleanFlags.has(name)) {
        flags.set(name, true);
      } else {
        const known = [...valueFlags, ...booleanFlags].sort();
        throw new UsageError(`unknown option "--${name}". Known options: ${known.map((f) => `--${f}`).join(' ')}`);
      }
    } else {
      positional.push(arg);
    }
  }
  const command = positional.shift() ?? '';
  return { command, positional, flags };
}

// --- daemon connection ---

function connect(sock: string, timeoutMs = 1000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const conn = net.connect(sock);
    const timer = setTimeout(() => {
      conn.destroy();
      reject(new Error('connect timeout'));
    }, timeoutMs);
    conn.once('connect', () => {
      clearTimeout(timer);
      resolve(conn);
    });
    conn.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** Connect and prove the daemon is alive with a ping round-trip (a pipe can
 * still accept connections while its daemon is shutting down). */
async function connectValidated(sock: string): Promise<net.Socket> {
  return (await connectPinged(sock)).conn;
}

/** connectValidated, keeping what the ping answered (the daemon's store, for storeMismatch). */
async function connectPinged(sock: string): Promise<{ conn: net.Socket; ping: PingInfo }> {
  const conn = await connect(sock);
  try {
    const res = await request(conn, 'ping', {}, undefined, 5_000);
    return { conn, ping: res.data as PingInfo };
  } catch (err) {
    conn.destroy();
    throw err;
  }
}

/**
 * The browser a session is launched in, handed to the daemon through its
 * environment (SITELOOPER_VIEWPORT / SITELOOPER_DEVICE, read by
 * daemon/browser.ts profileFromEnv), so a spawned daemon records and replays
 * in it and a flow it saves stores it.
 *
 * `--viewport WxH` / `--device NAME` choose it explicitly and replace whatever
 * the environment said. Without them, `run <flow>` launches in the browser the
 * flow was recorded in (Flow.browser): a mobile recording replays at mobile
 * size, not at the desktop default. Returns the explicitly requested profile,
 * validated, or null when nothing was requested.
 */
async function applyBrowserFlags(
  flags: Map<string, string | boolean>,
  flowName?: string,
): Promise<import('./execution/browser.js').BrowserProfile | null> {
  const { profileEnv, resolveBrowserProfile } = await import('./daemon/browser.js');
  const viewport = flags.get('viewport');
  const device = flags.get('device');
  if (viewport !== undefined || device !== undefined) {
    const profile = resolveBrowserProfile({ viewport: viewport ? String(viewport) : undefined, device: device ? String(device) : undefined });
    delete process.env.SITELOOPER_VIEWPORT;
    delete process.env.SITELOOPER_DEVICE;
    Object.assign(process.env, profileEnv(profile));
    return profile;
  }
  const recorded = flowName ? loadFlowFile(flowName)?.flow.browser : undefined;
  if (recorded) {
    delete process.env.SITELOOPER_DEVICE;
    Object.assign(process.env, profileEnv(recorded));
  }
  return null;
}

/** The browser a running session launched with (null when it does not say): a session keeps it. */
async function runningBrowser(conn: net.Socket): Promise<import('./execution/browser.js').BrowserProfile | null> {
  const res = await request(conn, 'config', {}).catch(() => null);
  return (res?.data as { browser?: import('./execution/browser.js').BrowserProfile } | undefined)?.browser ?? null;
}

async function connectOrSpawn(
  session: string,
  opts: { headed: boolean; record: boolean; script: boolean; learn: boolean },
  /** Called with the ping of a daemon that was already running (not one this call spawned). */
  onRunning?: (ping: PingInfo) => void,
): Promise<net.Socket> {
  const sock = socketPath(session);
  let running: { conn: net.Socket; ping: PingInfo } | null = null;
  try {
    running = await connectPinged(sock);
  } catch {
    // not running — spawn the daemon detached and wait for the pipe
  }
  if (running) {
    // A running daemon keeps the store it was started with; one that cannot
    // serve this command is refused, never silently reused.
    const learn = opts.learn || process.env.SITELOOPER_SKILLS === '1';
    const mismatch = storeMismatch({ learn, skillsDir: skillsDir() }, running.ping);
    if (mismatch) {
      running.conn.destroy();
      throw new Error(mismatch);
    }
    onRunning?.(running.ping);
    return running.conn;
  }
  const serverPath = fileURLToPath(new URL('./daemon/server.js', import.meta.url));
  const args = [serverPath, '--session', session];
  if (opts.headed) args.push('--headed');
  if (opts.record) args.push('--record');
  if (opts.script) args.push('--script');
  if (opts.learn) args.push('--learn');
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  child.unref();

  const deadline = Date.now() + 15_000;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      return await connectValidated(sock);
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error(`daemon did not come up for session "${session}": ${(lastErr as Error)?.message}`);
}

/**
 * `timeoutMs` guards the control commands (ping/stop): a daemon that is wedged
 * — rather than merely busy — must not hang the CLI indefinitely. `do` passes
 * no timeout; the daemon enforces its own instruction deadline.
 */
function request(
  conn: net.Socket,
  command: Request['command'],
  args: Record<string, unknown>,
  onProgress?: (m: string) => void,
  timeoutMs?: number,
): Promise<ResultFrame> {
  return new Promise((resolve, reject) => {
    const req: Request = { id: Date.now() % 1_000_000, command, args };
    const decoder = new LineDecoder<Frame>();
    const timer = timeoutMs
      ? setTimeout(() => {
          cleanup();
          reject(new Error(`${command} timed out after ${timeoutMs}ms — daemon not responding`));
        }, timeoutMs)
      : undefined;
    const cleanup = () => {
      clearTimeout(timer);
      conn.removeListener('data', onData);
      conn.removeListener('error', onError);
      conn.removeListener('close', onClose);
    };
    const onData = (chunk: Buffer) => {
      let frames: Frame[];
      try {
        frames = decoder.push(chunk);
      } catch (err) {
        cleanup();
        return reject(err);
      }
      for (const frame of frames) {
        if (frame.type === 'progress') onProgress?.(frame.message);
        else {
          cleanup();
          resolve(frame);
        }
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('connection closed before result'));
    };
    conn.on('data', onData);
    conn.on('error', onError);
    conn.on('close', onClose);
    conn.write(encodeFrame(req));
  });
}

// --- output helpers ---

let jsonWritten = false;
let activeCommand = 'command';

/** The versioned result document: what `--json` prints and what `--report` writes. */
function envelope(data: object, stage: string, outcome: string, nextActions: Array<{ command: string; args: string[]; step?: string }> = []): object {
  return { ...withLaunchWarnings(data), schemaVersion: 1, stage, outcome, nextActions };
}

function emitJson(data: object, stage: string, outcome: string, nextActions: Array<{ command: string; args: string[]; step?: string }> = []): void {
  jsonWritten = true;
  writeStdoutSync(JSON.stringify(envelope(data, stage, outcome, nextActions), null, 2) + '\n');
}

/**
 * Write to stdout synchronously, whatever stdout is. `console.log` to a PIPE
 * is asynchronous on POSIX, and every refusal path exits (`fail` →
 * `process.exit`) straight after emitting: a `compile --json` result is
 * ~400 KB (the spec rides in it), so on Linux the tail was dropped, the JSON
 * did not parse, and round 48's cloud corpus labelled 15 of 17 refusals a
 * generic `refused` instead of their diagnostic code — while the same run on
 * Windows, where pipe writes are synchronous, parsed every one. A full pipe
 * answers EAGAIN; wait a moment and write the rest.
 */
function writeStdoutSync(text: string): void {
  const buf = Buffer.from(text, 'utf8');
  let off = 0;
  while (off < buf.length) {
    try {
      off += fs.writeSync(1, buf, off, buf.length - off);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EAGAIN') throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

/**
 * `--report <path>` — the result document at a path the caller chose.
 *
 * WHY THIS EXISTS. A CI job needs the machine-readable verdict at a path it
 * wrote into the workflow file BEFORE the run, so an upload step can name it
 * unconditionally. `--json` puts it on stdout, which a job then has to tee and
 * separate from progress; readiness' own `.readiness.json` lands next to the
 * flow file and was silently skipped when its directory did not exist. This
 * writes the same bytes `--json` prints, to a path that is known in advance,
 * and creates the directory rather than skipping the write.
 *
 * Independent of `--json`: a job can keep human output on stdout and still get
 * the file. Never fails the command — a report that cannot be written is a
 * warning on stderr, not a second failure mode stacked on the real verdict.
 */
function reportPath(flags: Map<string, string | boolean>): string | undefined {
  return flags.get('report') ? path.resolve(String(flags.get('report'))) : undefined;
}

function writeReport(file: string | undefined, data: object, stage: string, outcome: string): void {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(envelope(data, stage, outcome), null, 2) + '\n');
  } catch (err) {
    console.error(`sitelooper: could not write report to ${file}: ${(err as Error).message}`);
  }
}

function emitCommandJson(data: object): void {
  const value = data as Record<string, any>;
  const outcome = value.refused ? 'blocked' : value.converged === false ? 'not-converged' : value.dryRun ? 'previewed'
    : value.specCheck && !value.specCheck.ran ? 'unavailable' : value.specCheck && !value.specCheck.passed ? 'failed'
    : value.report?.status ?? value.status ?? (value.ok === false ? 'failed' : value.wrote ? 'written' : 'success');
  emitJson(data, activeCommand, outcome);
}

function fail(message: string, code: 1 | 2 | 5 = 2): never {
  if (process.argv.includes('--json') && !jsonWritten) {
    const kind = code === 5 ? 'invalid' : code === 2 ? 'unavailable' : 'failed';
    emitJson({ error: { code: code === 5 ? 'invalid-usage' : kind, message } }, 'command', kind);
  }
  console.error(`sitelooper: ${message}`);
  process.exit(code);
}

function printResult(res: ResultFrame, json: boolean): unknown {
  if (!res.ok) fail(res.error ?? 'unknown error', res.errorKind === 'infra' ? 2 : 1);
  if (json) console.log(JSON.stringify(withLaunchWarnings(res.data), null, 2));
  return res.data;
}

// --- main ---

async function main(): Promise<void> {
  aliasLegacyEnv(); // honor legacy BROWSER_PILOT_* env vars — see paths.ts
  const parsed = parseArgv(process.argv.slice(2));
  let { command, positional } = parsed;
  const { flags } = parsed;
  // Hidden aliases and new homes: `debug script` is `script`; `session stop` is `stop`.
  if (command === 'debug' && positional[0] === 'script') {
    command = 'script';
    positional = positional.slice(1);
  } else if (command === 'session' && positional[0] === 'stop') {
    command = 'stop';
    positional = positional.slice(1);
  }
  if (command === 'debug' && positional[0] !== 'repair-procedures' && !flags.has('help')) {
    fail(`unknown subcommand "debug ${positional[0] ?? ''}" (try: debug script, debug repair-procedures)`, 5);
  }
  activeCommand = command;
  if (flags.has('version') || command === 'version') {
    console.log(compilerProvenance().version);
    return;
  }
  if (command === 'mcp') {
    const { runMcpServer } = await import('./mcp/server.js');
    await runMcpServer();
    return;
  }
  if (!command || flags.has('help') || command === 'help') {
    const { helpText } = await import('./cli/help.js');
    const topic = command === 'help' ? positional[0] : command && command !== 'help' ? command : undefined;
    const text = helpText(topic);
    if (text === null) fail(`no help for "${topic}"; run sitelooper --help for the list of commands`, 5);
    console.log(text);
    process.exit(command || flags.has('help') ? 0 : 5);
  }

  // --session > SITELOOPER_SESSION > the current session (record) > default; see cli/session.ts.
  let resolvedSession = (() => {
    try {
      return resolveSession({ flag: flags.get('session') });
    } catch (err) {
      return fail((err as Error).message, 5);
    }
  })();
  let session = resolvedSession.name;
  const json = flags.has('json');
  const verbose = flags.has('verbose');
  // --progress streams the agent's actions to stderr without the full --verbose
  // token accounting, so it composes with --json (JSON stays clean on stdout).
  const onProgress = verbose || flags.has('progress') ? (m: string) => console.error(`  · ${m}`) : undefined;

  if (flags.has('force') && command !== 'init') fail('--force was split: use --allow-demoted to permit a demoted pin, or --overwrite-spec to replace your spec', 5);
  let instructionText: string | undefined;
  if (flags.has('instruction-file') || flags.has('stdin')) {
    if (!['do', 'assert', 'rerecord'].includes(command)) fail('--instruction-file and --stdin are supported by do, assert and rerecord', 5);
    if (flags.has('instruction-file') && flags.has('stdin')) fail('choose --instruction-file or --stdin', 5);
    if (((command === 'do' || command === 'assert') && positional.length) || flags.has('instruction')) fail('supply the instruction only once', 5);
    const instruction = fs.readFileSync(flags.has('stdin') ? 0 : String(flags.get('instruction-file')), 'utf8').trim();
    if (!instruction) fail('instruction input is empty', 5);
    instructionText = instruction;
    if (command === 'do' || command === 'assert') positional.push(instruction);
    else flags.set('instruction', instruction);
  }
  // A shell's `$0` in any argument or in the instruction text: fwrd85's
  // "total $0.00" in double quotes was recorded as "total /bin/sh.00". Every
  // command, before anything runs or is recorded; see shared/shell-expansion.ts.
  const shellRefusal = flags.has('allow-shell-path') ? null : shellExpansionRefusal(process.argv.slice(2), instructionText);
  if (shellRefusal) fail(shellRefusal, 5);
  // `do --output <key>`: declared output keys (shared/declared-outputs.ts),
  // repeatable or a comma list. Checked before any daemon is started.
  let declaredOutputs: string[] = [];
  if (flags.has('output')) {
    if (command !== 'do') fail(command === 'assert' ? '--output is for do: an assertion publishes no values' : '--output is supported by do only', 5);
    const declared = parseDeclaredOutputs(process.argv.slice(2));
    if ('error' in declared) fail(declared.error, 5);
    declaredOutputs = declared.keys;
  }

  // Commands that don't need (or must not start) a daemon:
  if (command === 'init') {
    let result;
    try {
      result = runInit(process.cwd(), { force: flags.has('force') });
    } catch (err) {
      if (err instanceof InitExistsError) fail(err.message, 5);
      throw err;
    }
    if (json) emitJson({ file: result.file, config: result.config, detected: result.detected, remaining: result.remaining }, 'project', 'created');
    else for (const line of initReport(result)) console.log(line);
    return;
  }
  if (command === 'flow' && positional[0] === 'export') {
    if (!positional[1] || !flags.get('out')) fail('usage: flow export <flow> --out <bundle.json>', 5);
    const outFile = path.resolve(String(flags.get('out')));
    const result = exportFlowBundle(positional[1], { outFile });
    if (json) emitJson(result, 'recorded', result.missingSkills.length ? 'blocked' : 'exported');
    else console.log(`exported ${outFile}`);
    if (result.missingSkills.length) fail(`bundle is incomplete; missing procedures: ${result.missingSkills.join(', ')}`, 2);
    return;
  }
  if (command === 'build') {
    await buildCommand(positional, flags, json, onProgress);
    return;
  }
  if (command === 'repair' && positional[0] === 'apply') {
    if (!positional[1]) fail('usage: repair apply <proposal.json>', 5);
    const result = applyProposal(positional[1]);
    if (json) emitJson(result, 'repair', 'applied');
    else console.log(`applied ${result.target}; no browser executions`);
    return;
  }
  if (command === 'config' && positional[0] === 'set') {
    const [, key, value] = positional;
    if (!key || value === undefined) fail('usage: config set <provider|model|fallbackModel|baseUrl|apiKey|jev|jevApiKey|jevModel|vision|visionAuto> <value>', 5);
    const merged = writeGlobalConfig({ [key]: value });
    const shown = { ...merged, ...(merged.apiKey ? { apiKey: '***' } : {}), ...(merged.jevApiKey ? { jevApiKey: '***' } : {}) };
    console.log(`${globalConfigPath()}: ${JSON.stringify(shown)}`);
    console.log('applies to the next instruction — running daemons re-read this file per call');
    return;
  }
  if (command === 'doctor') {
    const { runDoctor } = await import('./doctor.js');
    process.exit(await runDoctor(json));
  }
  // `procedures` is the user-facing name of `skills` (kept as a hidden alias);
  // `debug repair-procedures` is the new home of `skills repair`.
  if (command === 'debug' && positional[0] === 'repair-procedures') {
    await repairCommand(positional, flags, json);
    return;
  }
  if ((command === 'skills' || command === 'procedures') && positional[0] === 'repair') {
    await repairCommand(positional, flags, json);
    return;
  }
  if (command === 'skills' || command === 'procedures') {
    skillsCommand(positional, flags, json);
    return;
  }
  if (command === 'flow' && positional[0] !== undefined && positional[0] !== 'run') {
    flowCommand(positional, json);
    return;
  }
  if (command === 'compile') {
    await compileCommand(positional, flags, json);
    return;
  }
  if (command === 'repair') {
    await repairFlowCommand(positional, flags, json, onProgress);
    return;
  }
  if (command === 'verify') {
    flags.set('ready', true);
    checkSpecCommand(positional, flags, json, onProgress);
    return;
  }
  if (command === 'check') {
    checkSpecCommand(positional, flags, json, onProgress);
    return;
  }
  if (command === 'rerecord') {
    await rerecordFlowCommand(positional, flags, json, onProgress);
    return;
  }
  if (command === 'session') {
    if (positional[0] !== 'list') fail(`unknown subcommand "session ${positional[0] ?? ''}" (try: session list)`, 5);
    await listSessions(json);
    return;
  }
  if (command === 'save') {
    // `save [<name>]` is `stop --save-flow <name>` for the resolved session (cli/record.ts).
    if (flags.has('all')) fail('save stops one session; to stop them all use stop --all', 5);
    try {
      flags.set('save-flow', parseSaveArgs(positional, session, resolvedSession.current));
    } catch (err) {
      if (err instanceof UsageError) fail(err.message, 5);
      throw err;
    }
  }
  if (command === 'stop' && flags.has('no-export') && !flags.get('save-flow')) fail('--no-export goes with --save-flow <name>', 5);
  if (command === 'stop' || command === 'save') {
    const note = flags.has('all') ? null : sessionNote(resolvedSession);
    if (note) console.error(note);
    // --all includes the default session outright: a daemon that never wrote a
    // file has no session directory to be found by (sessionNames).
    const names = flags.has('all') ? sessionNames({ includeDefault: true }) : [session];
    const results: Array<{ session: string; status: string; error?: string; flow?: { path?: string }; [key: string]: unknown }> = [];
    for (const name of names) {
      let conn: net.Socket;
      try {
        conn = await connect(socketPath(name));
      } catch {
        results.push({ session: name, status: 'not-running' });
        if (!json && !flags.has('all')) console.log(`not running: ${name}`);
        clearCurrentSession({ onlyIf: name });
        continue;
      }
      try {
        // Generous: the daemon aborts any in-flight instruction and lets it
        // unwind before closing the browser. Reachable-but-unresponsive is a
        // real failure worth reporting, not a silent "not running".
        //
        // A --save-flow stop is doing real work, not just unwinding: flow
        // export includes the post-session relabel (an LLM call, time-boxed
        // daemon-side), read-back pinning and the flow lint. fwod26 hit the
        // old shared 20s budget mid-export — the client gave up, the sweep
        // read "flow was never saved" and SKIPPED both replays, while the
        // detached daemon finished writing a perfectly good flow seconds
        // later. Reachable-and-working must be allowed to finish.
        // 150s: the relabel pass inside stop may ride out a full OpenRouter
        // rate-limit wait (its own 100s timebox) and the export still needs room.
        const stopTimeout = flags.get('save-flow') ? 150_000 : 20_000;
        const res = await request(conn, 'stop', { saveFlow: flags.get('save-flow') || undefined }, undefined, stopTimeout);
        if (!res.ok) throw new Error(res.error ?? 'stop failed');
        const data = res.data as { preempted?: boolean; videos?: string[]; flow?: { path?: string; name?: string; steps?: number; vars?: string[]; warnings?: string[]; error?: string } } | undefined;
        clearCurrentSession({ onlyIf: name });
        // Inside a project the saved flow is also exported to <bundleDir>/<name>.json (--no-export skips it).
        let bundle: { file: string; missingSkills: string[] } | null = null;
        let bundleError: string | undefined;
        if (data?.flow?.path && !data.flow.error && flags.get('save-flow')) {
          try {
            bundle = exportSavedFlow({ name: String(flags.get('save-flow')), flowPath: data.flow.path, noExport: flags.has('no-export') });
          } catch (err) {
            bundleError = (err as Error).message;
          }
        }
        results.push({ ...data, session: name, status: data?.flow?.error ? 'failed' : 'stopped', ...(bundle ? { bundle } : {}), ...(bundleError ? { bundleError } : {}) });
        if (!json) {
          console.log(`stopped: ${name}${data?.preempted ? ' (interrupted a running instruction)' : ''}`);
          for (const video of data?.videos ?? []) console.log(`  video: ${video}`);
          if (data?.flow?.error) console.error(`  flow not saved: ${data.flow.error}`);
          else if (data?.flow?.path) {
            console.log(`  flow "${data.flow.name}" saved: ${data.flow.steps} step(s)${data.flow.vars?.length ? `, vars ${data.flow.vars.join(', ')}` : ''} → ${data.flow.path}`);
            for (const w of data.flow.warnings ?? []) console.error(`  warning: ${w}`);
          }
          if (bundle) console.log(`  bundle: ${bundle.file}`);
        }
        if (bundle?.missingSkills.length) console.error(`  warning: the bundle is incomplete; missing procedures: ${bundle.missingSkills.join(', ')}`);
        if (bundleError) console.error(`  warning: the flow was saved but its bundle was not exported: ${bundleError}`);
      } catch (err) {
        results.push({ session: name, status: 'failed', error: (err as Error).message });
        console.error(`sitelooper: could not stop ${name}: ${(err as Error).message}`);
      } finally {
        conn.destroy();
      }
    }
    const failed = results.some((result) => result.status === 'failed');
    // `save` saved nothing when its session was not running: a failure, not a quiet success.
    const unsaved = command === 'save' && results.every((r) => r.status === 'not-running');
    const artifacts = results.flatMap((r) => [...(r.flow?.path ? [r.flow.path] : []), ...(r.bundle ? [(r.bundle as { file: string }).file] : [])]);
    if (unsaved && !json) console.error(`sitelooper: session "${session}" is not running; nothing was saved`);
    if (json) emitJson({ sessions: results, artifacts }, 'recorded', failed || unsaved ? 'failed' : 'success');
    if (failed || unsaved) process.exit(1);
    return;
  }

  if (command === 'record') {
    // `record <name> <url>`: its own session (default <name>), learning on; see cli/record.ts.
    try {
      const args = parseRecordArgs(positional, flags);
      session = args.session;
      resolvedSession = { name: session, source: 'flag', current: resolvedSession.current };
    } catch (err) {
      if (err instanceof UsageError) fail(err.message, 5);
      throw err;
    }
  } else if (resolvedSession.source === 'current') {
    // A current-session file whose session has gone is dropped, not revived.
    resolvedSession = await dropStaleCurrentSession(resolvedSession);
    session = resolvedSession.name;
  }
  const implicit = sessionNote(resolvedSession);
  if (implicit) console.error(implicit);
  if (command === 'run' && positional[0]) {
    // A flow found in a bundle (a path, <bundleDir>/<name>.json, or the legacy
    // snapshot holding it) replays with that bundle's procedures, staged in a
    // scratch store; a flow in the user store replays as before.
    const staged = (() => {
      try {
        return stageRunBundle(positional[0], flowLookup(loadProjectConfig()));
      } catch (err) {
        return fail((err as Error).message, 5);
      }
    })();
    if (staged) {
      process.env.SITELOOPER_SKILLS = '1';
      process.env.SITELOOPER_SKILLS_DIR = staged.skillsDir;
      positional[0] = staged.flowFile;
      console.error(`run: using the bundle ${staged.bundleFile}`);
    }
  }
  const requestedBrowser = await applyBrowserFlags(flags, command === 'run' ? positional[0] : undefined).catch((err) => fail((err as Error).message, 5));
  let runningPing: PingInfo | null = null;
  const conn = await connectOrSpawn(
    session,
    {
      headed: flags.has('headed'),
      record: flags.has('record'),
      script: flags.has('script'),
      // `run <flow>` replays from the skill store and has nothing to replay
      // without one (runFlow's "no skill store" on every step), so it asks for one.
      learn: flags.has('learn') || command === 'run' || command === 'record',
    },
    (ping) => (runningPing = ping),
  ).catch((err) => fail(err.message));
  // Launch-only flags given to a session that was already running: one warning each (cli/launch-flags.ts).
  if (runningPing) {
    const running = requestedBrowser ? await runningBrowser(conn) : undefined;
    noteLaunchWarnings(launchFlagWarnings({ flags, session, ping: runningPing, wanted: requestedBrowser, running }));
  }

  try {
    switch (command) {
      // `assert` is `do` with a condition for an instruction: the same request
      // and result, a verdict line that says ASSERT-FAILED, and the checks
      // (wait_for calls) the verdict rests on. Exit 0 held, 1 not held.
      case 'do':
      case 'assert': {
        const asserting = command === 'assert';
        const instruction = positional.join(' ').trim();
        if (!instruction) fail(asserting ? 'assert requires a condition sentence' : 'do requires an instruction', 5);
        const res = await request(
          conn,
          asserting ? 'assert' : 'do',
          {
            instruction,
            maxTurns: flags.has('max-turns') ? Number(flags.get('max-turns')) : undefined,
            timeoutS: flags.has('timeout') ? Number(flags.get('timeout')) : undefined,
            turnTimeoutS: flags.has('turn-timeout') ? Number(flags.get('turn-timeout')) : undefined,
            provider: flags.get('provider') || undefined,
            model: flags.get('model') || undefined,
            baseUrl: flags.get('base-url') || undefined,
            fallbackModel: flags.get('fallback-model') || undefined,
            escalate: flags.has('no-escalate') ? false : undefined,
            ...(declaredOutputs.length ? { outputs: declaredOutputs } : {}),
          },
          onProgress,
        );
        if (!res.ok) fail(res.error ?? 'unknown error', res.errorKind === 'usage' ? 5 : res.errorKind === 'infra' ? 2 : 1);
        const data = res.data as {
          report: Report;
          turns: number;
          usage: { promptTokens: number; completionTokens: number; cachedTokens: number };
          transcriptTail?: string[];
          actions?: { tool: string; args: string; ok: boolean }[];
          finalState?: { url: string; title?: string };
          screenshots: string[];
          model: string;
          fallbackModel?: string;
          escalation?: {
            from: string;
            to: string;
            reason: string;
            firstAttempt: {
              status: string;
              turns: number;
              usage: { promptTokens: number; completionTokens: number; cachedTokens: number };
            };
            rescued: boolean;
          };
          skill?: {
            listed: string[];
            invoked?: string;
            stepsReplayed: number;
            stepsTotal: number;
            repaired: boolean;
            refused: boolean;
            tier?: string;
            deterministicActions: number;
            totalActions: number;
          };
          learned?: { compiled?: string; merged?: string; variantOf?: string; superseded?: string; outcome?: { skill: string; status: string; ok: boolean } };
          /** `assert` only: the checks made, in order (agent/loop.ts AssertionCheck). */
          assertions?: { state: string; target?: string; text?: string; count?: number; held: boolean }[];
        };
        if (json) {
          emitCommandJson(data);
        } else {
          // An assertion that does not hold is not an agent that failed: named
          // for what it is. `blocked` (timed out, stopped) stays BLOCKED — the
          // condition was never answered.
          const mark = data.report.status === 'success' ? 'OK' : asserting && data.report.status === 'failure' ? 'ASSERT-FAILED' : data.report.status.toUpperCase();
          console.log(`[${mark}] ${data.report.summary}`);
          for (const c of data.assertions ?? []) {
            const what = c.text !== undefined ? ` ${JSON.stringify(c.text)}` : c.count !== undefined ? ` ${c.count}` : '';
            console.log(`  ${c.held ? 'held' : 'NOT held'}: ${c.state}${what}${c.target ? ` on ${c.target}` : ''}`);
          }
          if (data.escalation) {
            const e = data.escalation;
            console.log(
              `  escalated: ${e.from} blocked after ${e.firstAttempt.turns} turns → retried on ${e.to} (${e.rescued ? 'rescued' : 'still not resolved'})`,
            );
            console.log(`    blocked because: ${e.reason}`);
          }
          if (data.skill?.invoked) {
            const k = data.skill;
            console.log(
              `  procedure: ${k.tier === 'A' ? 'replayed without the model' : 'replayed'} ${k.invoked} ${k.stepsReplayed}/${k.stepsTotal} steps${k.repaired ? ' — agent repaired the rest' : ''}${k.refused ? ' (refused)' : ''}`,
            );
          }
          if (data.learned) {
            const l = data.learned;
            const bits = [
              l.compiled ? `stored ${l.compiled}${l.variantOf ? ` (variant of ${l.variantOf})` : ''}` : '',
              l.merged ? `merged into ${l.merged}` : '',
              l.outcome ? `${l.outcome.skill} → ${l.outcome.status}` : '',
              l.superseded ? `${l.superseded} superseded` : '',
            ].filter(Boolean);
            if (bits.length) console.log(`  learned: ${bits.join('; ')}`);
          }
          if (data.report.details) console.log(data.report.details);
          if (data.report.evidence?.values) {
            for (const [k, v] of Object.entries(data.report.evidence.values)) console.log(`  ${k}: ${v}`);
          }
          if (data.report.evidence?.capturedDialogs?.length) {
            console.log(`  dialogs: ${data.report.evidence.capturedDialogs.join(' | ')}`);
          }
          if (data.screenshots.length) {
            console.log(`  screenshots: ${data.screenshots.length}`);
            for (const s of data.screenshots) console.log(`    ${s}`);
          }
          if (data.actions?.length) {
            // On bail-out: the state-changing actions that ran, so you can verify
            // before resuming rather than blindly repeating them.
            console.log('--- actions taken (verify before resuming) ---');
            for (const a of data.actions) console.log(`  ${a.ok ? '✓' : '✗'} ${a.tool} ${a.args}`);
          }
          if (data.transcriptTail?.length && !data.actions?.length) {
            // Nothing ran — the agent's own reasoning is the only evidence there is.
            console.log('--- transcript tail (no tool calls ran) ---');
            for (const line of data.transcriptTail) console.log(`  ${line}`);
          }
          if (data.finalState) {
            console.log(`--- browser left at: ${data.finalState.url}${data.finalState.title ? ` — "${data.finalState.title}"` : ''}`);
          }
        }
        if (verbose) {
          const u = data.usage;
          const fresh = u.promptTokens - u.cachedTokens;
          const hit = u.promptTokens ? Math.round((u.cachedTokens / u.promptTokens) * 100) : 0;
          const models = data.escalation ? `${data.escalation.from} → ${data.escalation.to}` : data.model;
          console.error(
            `  · ${data.turns} turns, ${u.promptTokens} prompt (${u.cachedTokens} cached / ${fresh} fresh, ${hit}% hit) + ${u.completionTokens} completion tokens (${models})`,
          );
        }
        process.exit(data.report.status === 'success' ? 0 : 1);
        break;
      }

      case 'var': {
        const spec = positional.join(' ');
        const eq = spec.indexOf('=');
        if (eq < 1) fail('usage: var <name>=<value>', 5);
        const data = printResult(await request(conn, 'var', { name: spec.slice(0, eq).trim(), value: spec.slice(eq + 1) }), json) as { vars: Record<string, string> };
        if (!json) console.log(`vars: ${Object.entries(data.vars).map(([k, v]) => `${k}=${v}`).join(', ')}`);
        break;
      }

      case 'run': {
        const flowName = positional[0];
        if (!flowName) fail('run requires a flow name (see: flow list)', 5);
        const vars: Record<string, string> = {};
        // --var k=v may repeat; parseArgv keeps only the last, so re-scan argv.
        for (let i = 0; i < process.argv.length - 1; i++) {
          if (process.argv[i] === '--var') {
            const kv = process.argv[i + 1];
            const eq = kv.indexOf('=');
            if (eq > 0) vars[kv.slice(0, eq)] = kv.slice(eq + 1);
          }
        }
        const res = await request(
          conn,
          'run',
          {
            name: flowName,
            vars,
            maxTurns: flags.has('max-turns') ? Number(flags.get('max-turns')) : undefined,
            timeoutS: flags.has('timeout') ? Number(flags.get('timeout')) : undefined,
            escalate: flags.has('no-escalate') ? false : undefined,
            recoveryModel: flags.get('recovery-model') || undefined,
          },
          onProgress,
        );
        if (!res.ok) fail(res.error ?? 'unknown error', res.errorKind === 'infra' ? 2 : 1);
        const data = res.data as {
          flow: string; status: string; passed: number; total: number; repinned: number; wallMs: number;
          steps: { id: string; status: string; summary?: string; tier?: string | null; replayed?: string | null; repaired?: boolean; turns?: number; repinned?: string; satisfied?: boolean; assert?: { kind: string; message: string } }[];
        };
        if (json) emitCommandJson(data);
        else {
          for (const st of data.steps) {
            const mark = st.status === 'success' ? 'OK' : st.status.toUpperCase();
            // `satisfied` is not a cheaper replay, it is no replay at all: the
            // page already showed this step's goal for this record.
            // An assertion that missed ran no agent, whatever tier the step carries:
            // it was checked, or (unlocatable) its target could not be found to check.
            const missed = st.status === 'assert-failed' || st.assert ? (st.assert?.kind === 'unlocatable' ? 'assert, target not found' : 'assert') : null;
            const how = missed ?? (st.satisfied ? 'satisfied' : st.tier === 'A' ? 'replay' : st.replayed ? (st.repaired ? `replay+repair ${st.replayed}` : `replay ${st.replayed}`) : 'agent');
            console.log(`[${mark}] ${st.id}  (${how}${st.turns ? `, ${st.turns} turns` : ''})${st.repinned ? ` re-pinned ${st.repinned}` : ''}`);
            if (st.status !== 'success' && (st.summary || st.assert?.message)) console.log(`       ${st.summary || st.assert?.message}`);
          }
          console.log(`${data.flow}: ${data.passed}/${data.total} steps, ${(data.wallMs / 1000).toFixed(1)}s${data.repinned ? `, ${data.repinned} step(s) re-pinned` : ''} — ${data.status}`);
        }
        process.exit(data.status === 'success' ? 0 : 1);
        break;
      }

      case 'record': {
        const [flowName, url] = positional;
        const data = printResult(await request(conn, 'open', { url }, onProgress), false) as { url: string; title: string };
        const file = writeCurrentSession({ session, flow: flowName });
        if (json) emitJson({ session, flow: flowName, url: data.url, title: data.title, currentSessionFile: file }, 'recording', 'started');
        else {
          console.log(`recording "${flowName}" in session ${session}: ${data.title} - ${data.url}`);
          console.log(`next: sitelooper do "<one outcome and its check>" ... then sitelooper save`);
        }
        break;
      }

      case 'open': {
        if (!positional[0]) fail('open requires a URL', 5);
        const data = printResult(await request(conn, 'open', { url: positional[0] }, onProgress), json) as {
          url: string;
          title: string;
        };
        if (!json) console.log(`${data.title} — ${data.url}`);
        break;
      }

      case 'brief': {
        const file = positional[0];
        if (!file || !fs.existsSync(file)) fail(`brief requires an existing file (got: ${file ?? 'nothing'})`, 5);
        const text = fs.readFileSync(path.resolve(file), 'utf8');
        const data = printResult(await request(conn, 'brief', { text, append: flags.has('append') }), json) as {
          briefingChars: number;
        };
        if (!json) console.log(`briefing loaded (${data.briefingChars} chars)`);
        break;
      }

      case 'note': {
        const text = positional.join(' ').trim();
        if (!text) fail('note requires text', 5);
        const data = printResult(await request(conn, 'note', { text }), json) as { notes: number };
        if (!json) console.log(`noted (${data.notes} notes in session)`);
        break;
      }

      case 'reset': {
        const data = printResult(await request(conn, 'reset', {}), json) as { clearedMessages: number };
        if (!json) console.log(`conversation reset (${data.clearedMessages} message(s) cleared; browser, briefing, and notes kept)`);
        break;
      }

      case 'peek': {
        const data = printResult(
          await request(conn, 'peek', {
            selector: flags.get('selector') || undefined,
            interactiveOnly: flags.has('interactive'),
          }),
          json,
        ) as { url: string; title: string; snapshot: string };
        if (!json) {
          console.log(`${data.title} — ${data.url}`);
          console.log(data.snapshot);
        }
        break;
      }

      case 'script': {
        const data = printResult(
          await request(conn, 'script', {
            path: positional[0],
            title: flags.get('title') || undefined,
            clear: flags.has('clear'),
          }),
          json,
        ) as { path?: string; steps: number; instructions?: number; recording?: boolean; cleared?: boolean };
        if (!json) {
          if (data.path) {
            console.log(`${data.path} (${data.steps} action(s), ${data.instructions ?? 0} instruction(s))`);
            if (data.cleared) console.log('recording cleared');
            if (!data.recording) {
              console.log('note: this session is not recording — generated from previously recorded actions');
            }
          } else {
            console.log(`recording cleared (${data.steps} action(s) discarded)`);
          }
        }
        break;
      }

      case 'screenshot': {
        const data = printResult(
          await request(conn, 'screenshot', { path: positional[0], fullPage: flags.has('full-page') }),
          json,
        ) as { path: string };
        if (!json) console.log(data.path);
        break;
      }

      case 'config': {
        const data = printResult(await request(conn, 'config', {}), true);
        void data;
        break;
      }

      default:
        fail(`unknown command "${command}"; run sitelooper --help for the commands`, 5);
    }
  } finally {
    conn.destroy();
  }
  process.exit(0);
}

// --- skills (reads the store directly; no daemon involved) ---

/**
 * The files in the store that were not read, and why.
 *
 * Both lists existed long before anything printed them: `corrupt` was
 * write-only for its whole life, so a store with an unparsable procedure in
 * it looked exactly like a store without one. A refusal nobody is told about
 * is not a refusal, it is a disappearance.
 */
function reportUnusable(store: SkillStore): void {
  for (const u of store.unreadable) console.log(`refused: ${u.id} ${u.why} (${u.file})`);
  for (const f of store.corrupt) console.log(`corrupt: ${f} — left untouched; it will not be read or overwritten`);
}

function skillsCommand(positional: string[], flags: Map<string, string | boolean>, json: boolean): void {
  const store = new SkillStore();
  const sub = positional[0] ?? 'list';
  const origin = flags.get('origin') ? String(flags.get('origin')) : undefined;
  switch (sub) {
    case 'list': {
      const skills = (origin ? store.list(origin) : store.all()).sort((a, b) => a.origin.localeCompare(b.origin) || b.stats.uses - a.stats.uses);
      if (json) {
        console.log(JSON.stringify(skills.map(skillSummary), null, 2));
        // stdout stays the bare array it has always been — scripts parse it.
        // The refusals go to stderr rather than nowhere: a run that silently
        // omitted half the store is the thing being fixed here.
        for (const u of store.unreadable) console.error(`refused: ${u.id} ${u.why} (${u.file})`);
        for (const f of store.corrupt) console.error(`corrupt: ${f}`);
        return;
      }
      if (!skills.length) {
        // Say which of the two this is. A store whose every procedure was
        // refused is not an empty store, and "no stored procedures" would
        // read as "you never recorded anything" when the truth is "this
        // build will not run what you recorded".
        console.log(
          store.unreadable.length
            ? `no procedures this build can run${origin ? ` for ${origin}` : ''} (store: ${store.dir})`
            : `no stored procedures${origin ? ` for ${origin}` : ''} (store: ${store.dir})`,
        );
        reportUnusable(store);
        return;
      }
      let last = '';
      for (const s of skills) {
        if (s.origin !== last) {
          console.log(`${s.origin}`);
          last = s.origin;
        }
        const pct = Math.round(successRate(s) * 100);
        console.log(
          `  ${s.id}  ${s.status.padEnd(11)} ${String(s.steps.length).padStart(2)} steps  ${s.stats.successes}/${s.stats.uses} (${pct}%)${s.variantOf ? `  variant of ${s.variantOf}` : ''}`,
        );
        console.log(`           ${clipText(s.template, 110)}`);
      }
      console.log(`store: ${store.dir}`);
      reportUnusable(store);
      return;
    }
    case 'show': {
      const id = positional[1];
      if (!id) fail('usage: procedures show <id>', 5);
      const s = store.get(id);
      if (!s) {
        // `get` excludes a procedure this build refuses, so "no skill" would
        // send someone looking for a file that is sitting right there.
        const refused = store.unreadable.find((u) => u.id === id);
        if (refused) fail(`${id} ${refused.why} (${refused.file})`, 1);
        fail(`no procedure ${id}`, 1);
      }
      if (json) {
        console.log(JSON.stringify(s, null, 2));
        return;
      }
      console.log(`${s.id}  ${s.status}  ${s.origin}`);
      console.log(`template: ${s.template}`);
      console.log(`starts on: ${s.preconditions.urlPattern}`);
      const params = Object.entries(s.params);
      console.log(params.length ? `params: ${params.map(([k, p]) => `${k} = e.g. ${JSON.stringify(p.example)} (steps ${p.usedIn.join(',')})`).join('; ')}` : 'params: none');
      console.log(
        `stats: ${s.stats.successes}/${s.stats.uses} ok, ${s.stats.partial} partial, ${s.stats.fallthroughs} locator fallthrough(s)${
          Object.keys(s.stats.failedAtStep).length ? `, failed at step ${Object.entries(s.stats.failedAtStep).map(([k, v]) => `${k}×${v}`).join(', ')}` : ''
        }; created ${s.provenance.created} in session ${s.provenance.session}${s.provenance.model ? ` by ${s.provenance.model}` : ''}`,
      );
      if (s.variantOf) console.log(`variant of: ${s.variantOf}`);
      // What the compiler did to the recording, and why. Each of these
      // deleted or rewrote steps that actually happened, on evidence that is
      // never conclusive — so the reason is the reviewable part.
      for (const t of s.provenance.transforms ?? []) console.log(`compiled: ${t.name} at step ${t.at} — ${t.reason}`);
      for (const c of s.provenance.contractChanges ?? []) {
        console.log(`weakened by ${c.by} at ${c.at}: ${c.gave.join('; ')}`);
      }
      console.log('steps:');
      s.steps.forEach((st, i) => {
        const target = st.locators.target?.[0] ? candidateExpr(st.locators.target[0]) : st.args.target ? String(st.args.target) : '';
        const fallbacks = (st.locators.target?.length ?? 0) > 1 ? ` (+${st.locators.target!.length - 1} fallback)` : '';
        const args = Object.entries(st.args)
          .filter(([k]) => k !== 'target' && k !== 'source')
          .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
          .join(' ');
        const literal = Object.entries(st.args)
          .filter(([k, v]) => ['value', 'text', 'option'].includes(k) && typeof v === 'string' && !/\{\{v\d+\}\}/.test(v))
          .map(([, v]) => JSON.stringify(v));
        console.log(
          `  ${String(i + 1).padStart(2)}. ${st.tool.padEnd(14)} ${target}${fallbacks}${args ? '  ' + args : ''}${st.label ? `  → ${st.label}` : ''}${
            literal.length ? `  [literal value ${literal.join(', ')} — not a parameter]` : ''
          }${st.via ? `  (via ${st.via.skill} #${st.via.step})` : ''}`,
        );
        if (st.expect?.urlPattern) console.log(`      expect url ${st.expect.urlPattern}`);
      });
      if (s.reportTemplate?.summary) console.log(`report: ${clipText(fillParams(s.reportTemplate.summary, {}), 200)}`);
      return;
    }
    case 'rm': {
      const id = positional[1];
      if (!id) fail('usage: procedures rm <id>', 5);
      if (!store.remove(id)) fail(`no procedure ${id}`, 1);
      console.log(`removed ${id}`);
      return;
    }
    case 'clear': {
      if (flags.has('all')) {
        let n = 0;
        for (const o of store.origins()) n += store.clear(o);
        console.log(`cleared ${n} procedure(s) across all origins`);
        return;
      }
      if (!origin) fail('usage: procedures clear --origin <origin> | --all', 5);
      console.log(`cleared ${store.clear(origin)} procedure(s) for ${origin}`);
      return;
    }
    default:
      fail(`unknown subcommand "procedures ${sub}" (try: list, show <id>, rm <id>, clear)`, 5);
  }
}

function skillSummary(s: Skill) {
  return {
    id: s.id,
    origin: s.origin,
    status: s.status,
    template: s.template,
    steps: s.steps.length,
    params: Object.fromEntries(Object.entries(s.params).map(([k, p]) => [k, p.example])),
    uses: s.stats.uses,
    successes: s.stats.successes,
    partial: s.stats.partial,
    urlPattern: s.preconditions.urlPattern,
    ...(s.variantOf ? { variantOf: s.variantOf } : {}),
    created: s.provenance.created,
  };
}

function clipText(text: string, max: number): string {
  return clip(text.replace(/\s+/g, ' '), max);
}

function flowCommand(positional: string[], json: boolean): void {
  const op = positional[0] ?? 'list';
  if (op === 'list') {
    const flows = listFlows();
    if (json) console.log(JSON.stringify(flows.map((f) => ({ name: f.name, steps: f.steps.length, vars: f.vars, origin: f.origin })), null, 2));
    else if (!flows.length) console.log('no saved flows');
    else for (const f of flows) console.log(`${f.name}  ${f.steps.length} step(s)  ${f.vars.length ? `vars ${f.vars.join(', ')}` : 'no vars'}  ${f.origin}`);
    return;
  }
  if (op === 'show') {
    const flow = loadFlow(positional[1] ?? '');
    if (!flow) fail(`no flow "${positional[1] ?? ''}"`, 1);
    if (json) {
      console.log(JSON.stringify(flow, null, 2));
      return;
    }
    console.log(`${flow.name}  ${flow.origin}  (recorded ${flow.provenance.created} in session ${flow.provenance.session})`);
    console.log(`starts at: ${flow.startUrl}`);
    console.log(flow.vars.length ? `vars: ${flow.vars.join(', ')}` : 'vars: none');
    for (const st of flow.steps) {
      console.log(`  ${st.id}${st.skill ? ` [${st.skill}]` : ' [no procedure]'}${st.outputs.length ? ` → ${st.outputs.join(', ')}` : ''}`);
      console.log(`     ${st.instruction.length > 120 ? st.instruction.slice(0, 120) + '…' : st.instruction}`);
    }
    return;
  }
  fail(`unknown "flow ${op}" (try: list, show <name>)`, 5);
}

// --- compile (reads the flow + skill store directly; no daemon involved) ---

/** `--style readable|runtime`, validated; undefined when absent. */
function styleFlag(flags: Map<string, string | boolean>): SpecStyle | undefined {
  if (!flags.has('style')) return undefined;
  const value = String(flags.get('style') ?? '');
  if (!isSpecStyle(value)) fail(`--style takes readable or runtime (got ${JSON.stringify(value)})`, 5);
  return value;
}

/** True when `target` is a readable `.flow.ts` on disk. */
function isReadableTarget(target: string): boolean {
  return /\.ts$/.test(target) && existingStyle(target) === 'readable';
}

/**
 * Where a compile writes: `--out`, else next to a readable flow file named as
 * the target (it is regenerated in place), else the project outputDir.
 */
function compileOutDir(target: string, flags: Map<string, string | boolean>, outputDir: string): string | undefined {
  if (flags.get('out')) return String(flags.get('out'));
  return isReadableTarget(target) ? undefined : outputDir;
}

/** The compile options every compiling command shares: style, outDir, snapshot, the two waivers. */
function compileOptions(target: string, flags: Map<string, string | boolean>, project: ReturnType<typeof loadProjectConfig>) {
  return {
    outDir: compileOutDir(target, flags, project.outputDir),
    ...flowLookup(project),
    allowDemoted: flags.has('allow-demoted'),
    overwriteSpec: flags.has('overwrite-spec'),
    style: styleFlag(flags),
    defaultStyle: project.style,
  };
}

/** The style of a flow file on disk, for result documents; runtime when it cannot be told. */
function fileStyle(file: string): SpecStyle {
  return existingStyle(file) ?? 'runtime';
}

async function compileCommand(positional: string[], flags: Map<string, string | boolean>, json: boolean): Promise<void> {
  const flowNameOrPath = positional[0];
  if (!flowNameOrPath) fail('usage: compile <flow-or-bundle> [--out <dir>] [--allow-demoted] [--overwrite-spec] [--style readable|runtime] [--standalone] [--json]', 5);
  const project = loadProjectConfig();
  const options = { ...compileOptions(flowNameOrPath, flags, project), standalone: flags.has('standalone') };
  if (options.standalone && options.style !== 'readable') fail('--standalone hands over a readable file: pass --style readable with it', 5);
  let result: ReturnType<typeof compileFlow>;
  try {
    result = compileFlow(flowNameOrPath, options);
  } catch (err) {
    fail(`compile failed: ${(err as Error).message}`, 2);
  }
  // What the artifact knows about each origin it runs on (SpecFlow.facts).
  const facts = (result.spec.facts ?? []).map(summarise);
  if (json) {
    emitJson({ ...result, facts }, 'compiled', result.refused || !result.compilable ? 'blocked' : 'compiled', result.diagnostics.flatMap((d) => d.action ? [d.action] : []));
  } else {
    // Diagnostics FIRST — what is wrong, the evidence, and the command that
    // fixes it — ahead of the file list, which is not what a caller needs when
    // the answer is "re-record 08-open".
    for (const d of result.diagnostics) console.error(formatDiagnostic(d));
    if (result.diagnostics.length) console.error('');
    if (result.refused) {
      console.error('nothing written: the error(s) above are about the RECORDING, not the app — a compiled spec would fail at a locator and read as drift.');
      const onlyDemoted = result.diagnostics.every((d) => d.severity !== 'error' || d.code === 'demoted-pin' || d.code === 'unproven-pin');
      console.error(`re-record the step(s) with the fix command above${onlyDemoted ? ', or pass --allow-demoted to compile the demoted or unproven pin anyway' : ''}.`);
    } else {
      console.log(`flow: ${result.flowFile}${result.style === 'readable' ? ' (readable style)' : ''}`);
      if (result.dataFile) console.log(`data: ${result.dataFile}\nruntime: ${result.runtimeFile}`);
      for (const removed of result.removedRuntimes ?? []) console.log(`removed: ${removed} (no flow uses it)`);
      console.log(result.specFile ? `spec: ${result.specFile}` : 'spec: unchanged (already exists — pass --overwrite-spec to overwrite)');
    }
    // Anything the emitter said that no diagnostic above already carries.
    const reported = new Set(result.diagnostics.map(diagnosticLine));
    for (const w of result.warnings) if (!reported.has(w)) console.error(`  warning: ${w}`);
    for (const f of facts) console.log(`facts ${f.origin}: ${f.relied} relied (${f.hard} hard), ${f.advisory} advisory`);
  }
  if (result.refused) {
    const codes = [...new Set(result.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code))];
    fail(
      codes.every((c) => c === 'demoted-pin' || c === 'unproven-pin')
        ? `refused: a step is pinned to a ${codes.includes('unproven-pin') ? (codes.includes('demoted-pin') ? 'demoted or unproven' : 'unproven') : 'demoted'} procedure — see the diagnostics above (--allow-demoted compiles it anyway)`
        : `refused: ${codes.join(', ')} — see the diagnostics above`,
      1,
    );
  }
  if (!result.compilable) {
    fail(`not compilable: ${result.compileBlockers.join('; ')}`, 1);
  }
}

/**
 * `sitelooper check <name.flow.ts>` — run the emitted spec once, as a user would.
 *
 * The standalone half of `repair --check-spec`, and the same code underneath.
 * It exists on its own because the question ("does the compiled spec actually
 * pass under plain Playwright?") is worth asking about a file nobody is
 * repairing: after a `compile`, after a hand edit to the `.spec.ts`, or in CI
 * next to the sitelooper-free artifacts it is supposed to have produced.
 *
 * No daemon and no model are involved: this spawns `npx playwright test` over
 * a copy of the two files with a config of its own, and reports the report.
 */
function checkSpecCommand(
  positional: string[],
  flags: Map<string, string | boolean>,
  json: boolean,
  onProgress?: (m: string) => void,
): void {
  const file = positional[0];
  if (!file) fail('usage: check <name.flow.ts> [--var k=v ...] [--reset-cmd "<cmd>"] [--json]', 5);
  if (!fs.existsSync(file)) fail(`could not read ${file}`, 5);
  if (flags.has('ready')) {
    readinessCommand(file, flags, json, onProgress);
    return;
  }
  const result = runSpecCheck({
    flowFile: file,
    ...checkOptions(flags),
    liveReplayPassed: false,
    onProgress: onProgress ?? ((m) => console.error(m)),
  });
  const outcome = !result.ran ? 'unavailable' : result.passed ? 'passed' : 'failed';
  writeReport(reportPath(flags), { file, style: fileStyle(file), specCheck: result }, 'spec-check', outcome);
  if (json) emitJson({ file, style: fileStyle(file), specCheck: result }, 'spec-check', outcome);
  else {
    console.log(result.verdict);
    for (const d of result.drift) console.log(`  ${d}`);
    if (result.workspace) console.log(`  workspace: ${result.workspace}`);
    for (const t of result.traces ?? []) console.log(`  trace: ${t}`);
  }
  if (!result.ran) process.exit(2);
  if (result.ran && !result.passed) process.exit(4);
}

function checkOptions(flags: Map<string, string | boolean>) {
  const config = loadProjectConfig();
  return {
    vars: { ...config.vars, ...varFlags() },
    resetCmd: flags.get('reset-cmd') ? String(flags.get('reset-cmd')) : config.resetCommand,
    configFile: flags.get('config') ? path.resolve(String(flags.get('config'))) : config.playwright.config,
    project: flags.get('project') ? String(flags.get('project')) : config.playwright.project,
    isolated: flags.has('isolated'),
    cwd: config.root,
    env: { ...(flags.get('target-url') || config.targetUrl ? { SITELOOPER_TARGET_URL: String(flags.get('target-url') || config.targetUrl) } : {}) },
  };
}

function readinessCommand(file: string, flags: Map<string, string | boolean>, json: boolean, onProgress?: (m: string) => void, compilation?: ReturnType<typeof compileFlow>, extra: object = {}): void {
  const config = loadProjectConfig();
  // Readiness already has a canonical result document — the evidence file,
  // itself versioned with schemaVersion/stage/outcome — so `--report` moves
  // that one file rather than writing a second copy beside it. The report
  // records where it went in its own `evidenceFile` field.
  const evidenceFile = reportPath(flags);
  if (evidenceFile) fs.mkdirSync(path.dirname(evidenceFile), { recursive: true });
  const result = runReadinessCheck({
    flowFile: file,
    ...checkOptions(flags),
    ...(evidenceFile ? { evidenceFile } : {}),
    runs: flags.has('runs') ? Number(flags.get('runs')) : config.verificationRuns,
    fixtureIsolation: flags.has('fixture-isolation') || config.fixtureIsolation,
    requiredInputs: config.requiredVars,
    negativeSpec: flags.get('negative-spec') ? path.resolve(String(flags.get('negative-spec'))) : config.negativeSpec,
    ...(flags.has('faults') ? { faults: flags.get('faults') === 'all' ? ('all' as const) : ('step' as const) } : {}),
    ...flowLookup(config),
    onProgress: onProgress ?? ((m: string) => console.error(m)),
  });
  if (json) emitJson({ style: compilation?.style ?? fileStyle(file), ...extra, ...(compilation ? { compilation } : {}), readiness: result }, result.state, result.outcome);
  else {
    console.log(`readiness: ${result.outcome} (${result.runs.length} execution(s))`);
    console.log(`execution: ${result.executionVerified ? 'verified' : 'not verified'}`);
    for (const blocker of result.blockers) console.error(`  ${blocker}`);
    for (const warning of result.warnings) console.log(`  warning: ${warning}`);
    console.log(`failure detection: ${result.failureDetection}`);
    for (const f of result.faults ?? []) {
      const where = f.outcome !== 'detected' ? '' : f.detectedAt === 'action' ? ' at the action itself' : f.detectedAt === 'step' ? ` later in the same step${f.anchor ? ` (${f.anchor})` : ''}` : ` in a later step${f.anchor ? ` (${f.anchor})` : ''}`;
      console.log(`  fault ${f.site} (${f.tool}): ${f.outcome}${where}`);
    }
    if (fs.existsSync(result.evidenceFile)) console.log(`evidence: ${result.evidenceFile}`);
  }
  if (result.outcome !== 'verified') process.exit(result.outcome === 'unavailable' || result.outcome === 'blocked' ? 2 : 4);
}

async function buildCommand(positional: string[], flags: Map<string, string | boolean>, json: boolean, onProgress?: (m: string) => void): Promise<void> {
  if (!positional[0]) fail('usage: build <flow-or-bundle> [--var k=v] [--reset-cmd <cmd> | --fixture-isolation] [--converge [N] | --no-converge] [--rerecord-runs n] [--json]', 5);
  const config = loadProjectConfig();
  if (flags.has('converge') && flags.has('no-converge')) fail('--converge and --no-converge contradict each other', 5);
  if (flags.has('converge')) {
    const raw = String(flags.get('converge') ?? '');
    if (raw !== '' && (!Number.isInteger(Number(raw)) || Number(raw) < 1)) fail('--converge takes a positive round count (default 3)', 5);
  }
  let hasModelKey = false;
  try { hasModelKey = Boolean(resolveProviderConfig({ provider: flags.get('provider') ? String(flags.get('provider')) : undefined, model: flags.get('model') ? String(flags.get('model')) : undefined }).apiKey); } catch { /* unknown provider: no usable model */ }
  const decision = decideBuildConvergence({
    noConverge: flags.has('no-converge'),
    convergeFlag: flags.has('converge') ? String(flags.get('converge') ?? '') : undefined,
    resetCmd: flags.get('reset-cmd') ? String(flags.get('reset-cmd')) : config.resetCommand,
    hasModelKey,
  });
  if (decision.mode === 'converge') return convergeBuild(positional, flags, json, onProgress, decision.maxRounds, decision.modelAvailable);
  if (decision.skipped && !json) console.log(decision.skipped);
  const extra = decision.skipped ? { convergence: { skipped: true, why: decision.skipped } } : {};
  const result = compileFlow(positional[0], compileOptions(positional[0], flags, config));
  if (result.refused || !result.compilable || !result.flowFile) {
    if (json) emitJson({ style: result.style, compilation: result }, 'compiled', 'blocked', result.diagnostics.flatMap((d) => d.action ? [d.action] : []));
    else {
      for (const d of result.diagnostics) console.error(formatDiagnostic(d));
      for (const blocker of result.compileBlockers) console.error(`  ${blocker}`);
    }
    process.exit(1);
  }
  // Work the recording did that the flow left out, which converge would redo
  // (spec/converge.ts): without convergence the spec cannot be called ready,
  // because it passes without that work (kimai hbkm3's order number).
  const lost = omittedToRecover(result.diagnostics);
  if (lost) {
    const why = `the recording's instruction "${lost.instruction.slice(0, 90)}${lost.instruction.length > 90 ? '…' : ''}" changed the app and is not in the flow, so a passing spec would not prove the task was done; run build with convergence (a reset command and a model key) to redo it as step ${lost.step}`;
    if (json) emitJson({ style: result.style, ...extra, compilation: result, omitted: lost }, 'compiled', 'blocked', result.diagnostics.flatMap((d) => d.action ? [d.action] : []));
    else {
      for (const d of result.diagnostics.filter((x) => x.code === 'omitted-work')) console.error(formatDiagnostic(d));
      console.error(`not ready: ${why}`);
    }
    process.exit(1);
  }
  if (!json) console.log(`compiled ${result.flowFile}; verifying emitted Playwright code`);
  readinessCommand(result.flowFile, flags, json, onProgress, result, extra);
}

/**
 * `build --converge [N]`: compile, run the spec once, and re-record the step a
 * refusal or a failure names, up to N rounds (spec/converge.ts owns the loop;
 * this wires its seams). The model is used by the re-records only. A passing
 * spec then gets the same readiness verification `build` gives.
 */
async function convergeBuild(positional: string[], flags: Map<string, string | boolean>, json: boolean, onProgress: ((m: string) => void) | undefined, maxRounds: number, modelAvailable: boolean): Promise<void> {
  const { result, last } = await convergeLoop(positional, flags, json, onProgress, maxRounds, modelAvailable);
  const summary = { style: last?.style ?? styleFlag(flags) ?? 'runtime', converge: result };
  if (result.status === 'converged' && last) {
    if (!json) {
      for (const r of result.rounds) console.log(roundLine(r));
      console.log(`converged: compiled ${result.flowFile}; verifying emitted Playwright code`);
    }
    return readinessCommand(result.flowFile as string, flags, json, onProgress, last, summary);
  }
  if (json) emitJson(summary, 'converge', result.status === 'unavailable' ? 'unavailable' : 'not-converged');
  else {
    for (const r of result.rounds) console.log(roundLine(r));
    console.log(`not converged (${result.status}): ${result.why}`);
  }
  process.exit(result.status === 'unavailable' || result.status === 'stuck' ? 2 : 4);
}

/**
 * The converge loop's real seams (spec/converge.ts): compile in the style the
 * flags, the file on disk or the project config say (compileFlow resolves it,
 * so a readable file is re-recorded and recompiled readable), check, re-record.
 * `build --converge` and `repair` on a readable spec both run it.
 */
async function convergeLoop(positional: string[], flags: Map<string, string | boolean>, json: boolean, onProgress: ((m: string) => void) | undefined, maxRounds: number, modelAvailable: boolean): Promise<{ result: Awaited<ReturnType<typeof converge>>; last: ReturnType<typeof compileFlow> | null }> {
  const config = loadProjectConfig();
  const rerecordRuns = flags.has('rerecord-runs') ? Number(flags.get('rerecord-runs')) : 2;
  if (!Number.isInteger(rerecordRuns) || rerecordRuns < 1) fail('--rerecord-runs takes a positive integer', 5);
  const resetCmd = flags.get('reset-cmd') ? String(flags.get('reset-cmd')) : config.resetCommand;
  const say = (m: string) => console.error(m);
  const lookup = flowLookup(config);
  // Resolved once, before the first compile writes anything: a readable file
  // named as the target stays the target (and its directory the output) every round.
  const options = compileOptions(positional[0], flags, config);
  let last: ReturnType<typeof compileFlow> | null = null;
  const result = await converge({
    compile: () => {
      // --allow-demoted is honoured only when given: a demoted pin is a recording to fix, not to ship.
      last = compileFlow(positional[0], options);
      return last;
    },
    // The reset runs in `reset`, once per check, so the runner does not reset again.
    check: (flowFile) => runSpecCheck({ flowFile, ...checkOptions(flags), resetCmd: undefined, liveReplayPassed: false, onProgress: onProgress ?? say }),
    reset: resetCmd ? () => runResetCmd(resetCmd, 'converge check', say) : undefined,
    rerecord: async (step, o) => {
      const sub = new Map(flags);
      sub.delete('converge');
      sub.set('runs', String(o.runs));
      if (o.outputs.length) {
        // The step's own instruction, plus the values a later step uses: a re-record that never reads them cannot publish them (fwod88-cv2).
        const base = resolveRerecordInput(positional[0], lookup).flow.steps.find((st) => st.id === step)?.instruction ?? '';
        sub.set('instruction', `${base}\n\nA later step of this flow uses these values, so before you report, read each one from the page with \`read\` (label=<name>) and report it under exactly this name: ${o.outputs.join(', ')}.`);
      }
      const { ok, payload } = await rerecordFlow([positional[0], step], sub, json, onProgress, false);
      return {
        ok,
        pinned: payload.pinned ?? null,
        runs: payload.runs ?? [],
        diagnostics: (payload.diagnostics ?? []).map((d: Diagnostic) => `${d.code}: ${d.what}`.slice(0, 300)),
      };
    },
    recover: async (lost) => {
      const sub = new Map(flags);
      sub.delete('converge');
      sub.set('runs', String(lost.runs));
      const { ok, payload } = await rerecordFlow([positional[0], lost.step], sub, json, onProgress, false, { after: lost.after, instruction: lost.instruction });
      return {
        ok,
        pinned: payload.pinned ?? null,
        runs: payload.runs ?? [],
        diagnostics: (payload.diagnostics ?? []).map((d: Diagnostic) => `${d.code}: ${d.what}`.slice(0, 300)),
      };
    },
    say,
  }, { maxRounds, rerecordRuns, modelAvailable });
  return { result, last };
}

async function listSessions(json: boolean): Promise<void> {
  const names = sessionNames();
  const rows: { session: string; running: boolean; pid?: number }[] = [];
  for (const name of names) {
    try {
      const conn = await connect(socketPath(name), 500);
      const res = await request(conn, 'ping', {}, undefined, 5_000);
      conn.destroy();
      const data = res.data as { pid: number };
      rows.push({ session: name, running: true, pid: data.pid });
    } catch {
      rows.push({ session: name, running: false });
    }
  }
  if (json) console.log(JSON.stringify(rows, null, 2));
  else if (!rows.length) console.log('no sessions');
  else for (const r of rows) console.log(`${r.session}  ${r.running ? `running (pid ${r.pid})` : 'stopped'}`);
}

main().catch((err) => fail(err?.message ?? String(err), err instanceof UsageError || err instanceof ProjectConfigError ? 5 : 2));

// --- post-session repair (SLOW MODE) ---

/**
 * Drain one run's drift tickets, after the timed run is over:
 *  - localized drift that already self-healed (a fallback resolved) → promote
 *    that fallback to primary in the stored skill. Cheap, deterministic.
 *  - localized drift with a dead chain → ask the repair model to re-derive
 *    the moved control's locator on the live page, verify it resolves, and
 *    store the patched chain as a provisional VARIANT that must earn adoption
 *    through the normal lifecycle.
 *  - low similarity → broad redesign: flag for a fresh record run, never
 *    patch selectors.
 */
async function repairCommand(positional: string[], flags: Map<string, string | boolean>, json: boolean): Promise<void> {
  const file = String(flags.get('drift') ?? positional[1] ?? '');
  if (!file) fail('usage: debug repair-procedures --drift <run-drift.json> [--dry-run] [--model M]', 5);
  let tickets: DriftTicket[];
  try {
    tickets = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return fail(`could not read drift tickets from ${file}: ${(err as Error).message}`, 1);
  }
  const dryRun = flags.has('dry-run');
  const store = new SkillStore();
  // The COLD path: a browser of its own, signed into nothing. Kept for the
  // standalone case (a drift sidecar from a CI run, days later, with no
  // session to attach to) — `sitelooper repair <flow.ts>` drains the same
  // tickets inside the run's own session, on a page that is still signed in,
  // and should be preferred whenever the flow file is at hand.
  const wantsPage = !dryRun && triage(tickets).some((a) => a.kind === 'patch-segment');
  const model = flags.get('model') ? String(flags.get('model')) : undefined;
  let browser: import('./daemon/browser.js').BrowserSession | null = null;
  let summary: DrainSummary;
  try {
    let propose;
    let openPage;
    if (wantsPage) {
      const config = resolveProviderConfig({ model });
      const resolved = model ?? (config.fallbackModel && config.fallbackModel !== 'none' ? config.fallbackModel : config.model);
      // extraBody is main-model calibration (a routing pin); another model takes fallbackExtraBody.
      const tuned = { ...config, model: resolved, ...(resolved !== config.model ? { extraBody: config.fallbackExtraBody } : {}) };
      const provider: Provider = config.provider === 'anthropic' ? new AnthropicProvider(tuned) : new OpenAICompatProvider(tuned);
      propose = cascadeProposer(buildSystemOne(resolveSystemOneConfig()), llmProposer(provider));
      const { BrowserSession } = await import('./daemon/browser.js');
      browser = new BrowserSession({ session: 'repair', persist: false });
      openPage = async (url: string) => {
        const page = await browser!.getPage();
        await page.goto(url, { waitUntil: 'load', timeout: 30_000 }).catch(() => {});
        return page;
      };
    }
    summary = await drainDrift(store, tickets, { dryRun, model, propose, openPage });
  } finally {
    await browser?.close();
  }

  if (json) {
    console.log(JSON.stringify({ tickets: tickets.length, ...summary }, null, 2));
    return;
  }
  console.log(`${tickets.length} drift ticket(s) → ${summary.promoted.length} fallback(s) promoted, ${summary.patched.length} segment(s) patched, ${summary.reRecord.length} flagged for re-record, ${summary.skipped.length} skipped`);
  for (const p of summary.promoted) console.log(`  promoted   ${p.skill} step ${p.step}: ${p.to}${p.dryRun ? ' (dry run)' : ''}`);
  for (const p of summary.patched) console.log(`  patched    ${p.skill} step ${p.step} → variant ${p.variant} (${p.locator})`);
  for (const p of summary.reRecord) console.log(`  re-record  ${p.skill} (${p.flow}/${p.step}): ${p.why}`);
  for (const p of summary.skipped) console.log(`  skipped    ${p.skill}${p.step ? ` step ${p.step}` : ''}: ${p.why}`);
}


// --- repair on a compiled spec (notes/PLAN-self-updating-spec.md, phase 4) ---

/**
 * `--var k=v` may repeat, and `parseArgv` keeps only the last one, so the
 * repeats are re-scanned out of argv. Same rule `run` uses; shared so a flow
 * replayed by `repair` binds exactly what `run` would.
 */
function varFlags(): Record<string, string> {
  const vars: Record<string, string> = {};
  for (let i = 0; i < process.argv.length - 1; i++) {
    if (process.argv[i] === '--var') {
      const kv = process.argv[i + 1];
      const eq = kv.indexOf('=');
      if (eq > 0) vars[kv.slice(0, eq)] = kv.slice(eq + 1);
    }
  }
  return vars;
}


/** Best-effort shutdown of a throwaway repair session (its browser is the only thing holding that profile open). */
async function stopSessionQuietly(name: string): Promise<void> {
  try {
    const conn = await connect(socketPath(name));
    try {
      await request(conn, 'stop', {}, undefined, 30_000);
    } finally {
      conn.destroy();
    }
  } catch {
    /* already gone */
  }
}

/**
 * Replay a staged flow through the daemon exactly as `sitelooper run` does —
 * same spawn, same `run` command, same recovery ladder — with the skill store
 * pointed at the staged temp dir so the run's re-pins, learned variants and
 * candidate evidence land there and nowhere near `~/.sitelooper`.
 *
 * A FRESH session per run, deliberately: the flow's first step signs in, and a
 * session still signed in from the previous run would send that step to model
 * recovery and make the convergence gate measure the wrong thing. The session
 * is stopped on the way out so a converge loop does not leave one browser per
 * iteration running.
 */
async function runStagedFlow(
  staged: { flowFile: string; skillsDir: string },
  vars: Record<string, string>,
  session: string,
  opts: {
    headed: boolean;
    onProgress?: (m: string) => void;
    /**
     * Drain the run's drift tickets on the SAME connection, before the session
     * stops. That is the point of doing it here rather than back in the CLI:
     * the daemon still holds a signed-in page at the url each miss happened
     * on, which is what patch-segment needs and what a cold browser of our own
     * could never have — it lands on the login screen for every authenticated
     * url, and cannot reach a page whose url carries an id this run minted.
     */
    drain?: { dryRun: boolean; model?: string };
  },
): Promise<{ run: FlowRunResult; drained?: DrainSummary }> {
  const prev = { skills: process.env.SITELOOPER_SKILLS, dir: process.env.SITELOOPER_SKILLS_DIR };
  process.env.SITELOOPER_SKILLS = '1';
  process.env.SITELOOPER_SKILLS_DIR = staged.skillsDir;
  const prevBrowser = { viewport: process.env.SITELOOPER_VIEWPORT, device: process.env.SITELOOPER_DEVICE };
  try {
    // Converge and re-record in the browser the flow was recorded in.
    await applyBrowserFlags(new Map(), staged.flowFile);
    const conn = await connectOrSpawn(session, { headed: opts.headed, record: false, script: false, learn: true });
    try {
      const res = await request(conn, 'run', { name: staged.flowFile, vars }, opts.onProgress);
      if (!res.ok) fail(res.error ?? 'the flow run failed', res.errorKind === 'infra' ? 2 : 1);
      const run = res.data as FlowRunResult;
      if (!opts.drain) return { run };
      const patched = await request(
        conn,
        'patch',
        { tickets: run.driftTickets ?? [], dryRun: opts.drain.dryRun, model: opts.drain.model },
        opts.onProgress,
      );
      if (!patched.ok) fail(patched.error ?? 'the drift drain failed', patched.errorKind === 'infra' ? 2 : 1);
      return { run, drained: patched.data as DrainSummary };
    } finally {
      conn.destroy();
    }
  } finally {
    if (prev.skills === undefined) delete process.env.SITELOOPER_SKILLS;
    else process.env.SITELOOPER_SKILLS = prev.skills;
    if (prev.dir === undefined) delete process.env.SITELOOPER_SKILLS_DIR;
    else process.env.SITELOOPER_SKILLS_DIR = prev.dir;
    if (prevBrowser.viewport === undefined) delete process.env.SITELOOPER_VIEWPORT;
    else process.env.SITELOOPER_VIEWPORT = prevBrowser.viewport;
    if (prevBrowser.device === undefined) delete process.env.SITELOOPER_DEVICE;
    else process.env.SITELOOPER_DEVICE = prevBrowser.device;
    await stopSessionQuietly(session);
    // A repair run's session is scratch: its browser profile exists for one
    // replay and a converge loop would otherwise leave one directory per
    // iteration behind. Best effort — a profile Chrome has not finished
    // releasing is left for the OS to clean up rather than failing the run.
    try {
      fs.rmSync(path.join(sessionsDir(), session), { recursive: true, force: true });
    } catch {
      /* still held open — harmless */
    }
  }
}

/**
 * Put the app back where every run of a converge loop expects to find it.
 *
 * `{n}`-minted vars solve half of the accumulation problem (each run works its
 * own records); they do not solve the other half, which is everything the
 * PREVIOUS run left behind — rows in a list a locator counts, a seeded fixture
 * a create step consumes, a queue that grows. A record-creating flow replayed
 * three times is three different apps unless something resets it, and the gate
 * would then be measuring the app's history rather than the spec's stability.
 *
 * Deliberately a shell command rather than anything sitelooper knows how to
 * do: the reset is the application's business (a fixture endpoint, a `docker
 * compose down -v`, a seed script), and the only thing this tool has an
 * opinion about is that a reset which FAILED must stop the run — a converge
 * pass over an un-reset app reports a verdict about nothing.
 */
function runResetCmd(cmd: string | undefined, label: string, say: (m: string) => void): void {
  if (!cmd) return;
  say(`  reset (${label}): ${cmd}`);
  const res = spawnSync(cmd, { shell: true, stdio: 'pipe', encoding: 'utf8' });
  if (res.error) fail(`--reset-cmd could not run: ${res.error.message}`, 2);
  if (res.status !== 0) {
    if (res.stderr?.trim()) console.error(res.stderr.trim());
    fail(`--reset-cmd exited ${res.status ?? 'by signal'} before ${label}; refusing to run against an app that was not reset`, 2);
  }
}

/**
 * `sitelooper repair <name.flow.ts>` — the self-updating half of the compiled
 * runner (notes/PLAN-self-updating-spec.md, "The loop").
 *
 * Lift the owned file back to its IR, stage it into a THROWAWAY store and flow
 * file, replay it against the live app through the daemon (whose recovery
 * ladder is the agent adapting the flow — that is the point), drain the run's
 * drift tickets onto the staged store, re-derive the IR from what the run and
 * the drain left there, and print the difference as English a reviewer can
 * read. Only then, and only if the convergence gate passes, is the `.flow.ts`
 * re-emitted. The `.spec.ts` is never touched: it is the user's file.
 */
async function repairFlowCommand(
  positional: string[],
  flags: Map<string, string | boolean>,
  json: boolean,
  onProgress?: (m: string) => void,
): Promise<void> {
  const file = positional[0];
  if (!file) fail('usage: repair <name.flow.ts> [--propose <proposal.json>] [--var k=v ...] [--converge <n>] [--reset-cmd "<cmd>"] [--model M] [--json]', 5);
  const removed = repairFlagRefusal({ out: flags.has('out'), dryRun: flags.has('dry-run'), noCheckSpec: flags.has('no-check-spec') });
  if (removed) fail(removed, 5);
  let source: string;
  try {
    // A split runtime flow is read with its data file (flow-set.ts).
    source = readFlowSource(file);
  } catch (err) {
    return fail(`could not read ${file}: ${(err as Error).message}`, 5);
  }
  // Repair always proposes (spec/proposal.ts): to --propose, else <name>.repair.json beside the file.
  const proposalFile = repairProposalFile(file, flags);
  if (isReadableFlowFile(source)) return repairReadableCommand(file, source, proposalFile, flags, json, onProgress);
  let before: SpecFlow;
  try {
    before = liftFlowFile(source).spec;
  } catch (err) {
    if (err instanceof LiftError) {
      return fail(`this file was edited by hand or is not a sitelooper flow file; refusing to repair — ${err.message}`, 5);
    }
    throw err;
  }

  const vars = { ...loadProjectConfig().vars, ...varFlags() };
  const missingVars = before.vars.filter((v) => !(v in vars));
  if (missingVars.length) fail(`flow "${before.name}" needs --var for: ${missingVars.join(', ')}`, 5);
  const converge = flags.has('converge') ? Number(flags.get('converge')) : 1;
  if (!Number.isInteger(converge) || converge < 0) fail('--converge takes a non-negative integer', 5);
  const resetCmd = flags.get('reset-cmd') ? String(flags.get('reset-cmd')) : loadProjectConfig().resetCommand;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitelooper-repair-'));
  const staged = stageRepair(before, dir);
  const stamp = Date.now().toString(36);
  // Progress is never silent, only redirected: under --json stdout has to stay
  // parseable, so every line goes to stderr instead of being dropped. sp4od's
  // repair.log had nothing but the final ticket lines because these were
  // discarded, and the per-step tier/status of each run is exactly what a
  // reader of that log needs.
  const say = (m: string) => {
    if (json) console.error(m);
    else console.log(m);
  };
  say(`repairing ${file} (${before.steps.length} step(s)) in ${dir}`);

  // Every run this repair made, in order, with the per-step verdict that
  // decides the convergence gate. The prose version goes to stderr under
  // --json (see `say`); this is the same thing structured, so a reader does
  // not have to parse the log to learn which step needed the model and why.
  type RunReport = {
    label: string;
    passed: number;
    total: number;
    status: string;
    tickets: number;
    steps: Array<{
      id: string;
      status: string;
      tier: string | null;
      summary?: string;
      recovered: boolean;
      fellBack?: string;
      replayed?: string | null;
      repinned?: string;
    }>;
  };
  const runs: RunReport[] = [];
  const noteRun = (label: string, r: FlowRunResult, ticketCount: number): void => {
    runs.push({
      label,
      passed: r.passed,
      total: r.total,
      status: r.status,
      tickets: ticketCount,
      steps: r.steps.map((st) => ({
        id: st.id,
        status: st.status,
        tier: st.tier ?? null,
        ...(st.summary ? { summary: st.summary } : {}),
        recovered: Boolean(st.recovered),
        ...(st.fellBack ? { fellBack: st.fellBack } : {}),
        // WHICH procedure actually ran, not only how well it went. sp8od read
        // 9/9 tier A on a step whose pinned skill never ran at all, and the
        // run report had no field that could have said so.
        ...(st.replayed ? { replayed: st.replayed } : {}),
        ...(st.repinned ? { repinned: st.repinned } : {}),
      })),
    });
  };

  // Steps whose RECORDING is the problem — a demoted pin, or a pin the engine
  // silently replaced with another skill — by step id. Derived after run 1 and
  // after every converge run, because the pin can move under us and because
  // the evidence sentence names every run. See spec/repair.ts
  // `rerecordDiagnostics` for the rules and for the sp8od case that forced
  // them. Each one is printed FIRST, once, and refuses the write.
  const flagged = new Map<string, Diagnostic>();
  const refreshFlags = (): void => {
    let staleFlow: Flow;
    try {
      staleFlow = JSON.parse(fs.readFileSync(staged.flowFile, 'utf8')) as Flow;
    } catch {
      return;
    }
    const fresh = rerecordDiagnostics({
      // The .flow.ts the reviewer owns, not the staged JSON the run used: the
      // fix command has to name a file that will still be there tomorrow.
      flowFile: file,
      steps: staleFlow.steps,
      runs,
      store: new SkillStore(staged.skillsDir),
    });
    for (const [id, d] of fresh) {
      const seen = flagged.get(id);
      flagged.set(id, d);
      // Once per step, however many runs re-observe it — but the LATEST
      // evidence wins, so the sentence names every run that has happened.
      if (!seen) say(formatDiagnostic(d));
    }
  };

  // Every line the evidence codemod produced, across run 1 and every converge
  // run. Kept beside the IR diff rather than inside it because a retirement is
  // an observation ABOUT a chain, not a shape change the diff can see: a
  // candidate that dropped to the back of a chain reads, in the emitted file,
  // as a reordering with no reason attached.
  const evidenceLines: string[] = [];
  // What changed in the recipe snapshot the file carries, and what the
  // component store holds that it cannot express — filled in once the
  // convergence runs are done (carryRecipeSnapshot).
  const recipeLines: string[] = [];
  const recipeDiagnostics: Diagnostic[] = [];
  // One retirement, one line, however many runs re-observe it.
  const retirementsReported = new Set<string>();
  runResetCmd(resetCmd, 'run 1', say);

  const { run, drained } = await runStagedFlow(staged, mintVars(vars, 0), `repair-${stamp}-0`, {
    headed: flags.has('headed'),
    onProgress,
    // The drain runs even under --dry-run, but as TRIAGE only: the summary is
    // what a dry run is FOR, and it cannot be described without classifying
    // the tickets. --dry-run governs the irreversible things — reordering a
    // stored chain, storing a variant, writing the user's `.flow.ts`.
    drain: { dryRun: false, model: flags.get('model') ? String(flags.get('model')) : undefined },
  });
  const tickets = run.driftTickets ?? [];
  const summary: DrainSummary = drained ?? { promoted: [], patched: [], reRecord: [], skipped: [] };
  noteRun('run 1', run, tickets.length);
  say(`run 1: ${run.passed}/${run.total} step(s) ${run.status}, ${tickets.length} drift ticket(s)`);
  for (const st of run.steps) {
    say(`  [${st.status === 'success' ? 'OK' : st.status.toUpperCase()}] ${st.id} (tier ${st.tier ?? 'none'})${st.fellBack ? ` — fell back: ${st.fellBack}` : ''}${st.status === 'success' ? '' : ` — ${st.summary ?? ''}`}`);
  }

  // A patch the daemon verified on the live page is a proposal about THIS
  // spec, not a candidate for some future store's lifecycle: fold it into the
  // chain before anything reads the IR back, or the variant compiles as an
  // extra segment beside the drifted one it was meant to replace. The
  // convergence gate below is what it has to earn its place against.
  const folded = foldPatchedVariants(staged.store, summary.patched);
  for (const line of folded) say(`  folded           ${line}`);

  // The cheap, no-model half of "what the agent is allowed to change": bank
  // the misses this run's tickets prove for the chains replay banks nothing
  // about (a dead chain, or one a structural path won), then reorder every
  // chain by that evidence. Run 1 files the first miss; the converge runs
  // below file the second, which is what `retired` needs.
  foldTicketEvidence(staged.store, tickets);
  evidenceLines.push(...reorderByEvidence(staged.store, retirementsReported));
  for (const line of evidenceLines) say(`  evidence         ${line}`);

  // Diagnostics before counts, before the change list, before anything: a
  // step the engine covered with someone else's skill makes every number
  // below it mean something different.
  refreshFlags();

  let diff = diffSpecChanges(before, reloadStaged(staged).spec);
  const printChanges = (heading: string, d: typeof diff) => {
    if (json) return;
    console.log(heading);
    for (const line of d.lines) console.log(`  ${line}`);
    for (const line of evidenceLines) console.log(`  ${line}`);
  };
  if (!json) {
    console.log(
      `${tickets.length} drift ticket(s) → ${summary.promoted.length} promoted, ${summary.patched.length} patched, ${summary.reRecord.length} need re-record, ${summary.skipped.length} skipped`,
    );
    for (const p of summary.patched) console.log(`  patched          ${p.skill} step ${p.step} → variant ${p.variant} (${p.locator}) on ${p.url}`);
    for (const p of summary.reRecord) console.log(`  needs re-record  ${p.skill} (${p.flow}/${p.step}): ${p.why}`);
    for (const p of summary.skipped) {
      // A no-proposal is only meaningful next to what the model was looking
      // at: 6 interactive rows means it was shown the login page, 40 means the
      // page really had nothing that fits.
      const seen = p.snapshotRows === undefined ? '' : ` [saw ${p.snapshotRows} interactive row(s), ${p.snapshotBytes} bytes, on ${p.url}; model replied ${JSON.stringify(p.modelReply)}]`;
      console.log(`  skipped          ${p.skill}${p.step ? ` step ${p.step}` : ''}: ${p.why}${seen}`);
    }
  }
  printChanges('--- changes ---', diff);

  // Filled in only by --check-spec, after the owned file is written: it is a
  // verdict about the EMITTED spec, which does not exist until then.
  let specCheck: SpecCheckResult | null = null;
  const report = () => ({
    schemaVersion: 1,
    stage: 'repair',
    liveExecutions: runs.length + (specCheck?.ran ? 1 : 0),
    file,
    flow: before.name,
    workspace: dir,
    run: { status: run.status, passed: run.passed, total: run.total, drift: tickets.length },
    // Every run, not just run 1: the gate is a verdict about the LAST run, and
    // "which step needed the model, on which pass, and why" is unanswerable
    // from a single aggregate.
    runs,
    // Every problem this repair found, in the shape every surface reports one
    // (spec/diagnostics.ts) — present in EVERY JSON shape the command prints,
    // refusal, gate failure, dry run and success alike.
    diagnostics: [...flagged.values(), ...recipeDiagnostics],
    // The tickets themselves, not just how many: "15 drift ticket(s)" cannot be
    // acted on, and the one question a stuck converge loop asks is WHICH
    // locator keeps missing and what won instead.
    tickets,
    ...summary,
    changes: [...diff.lines, ...evidenceLines, ...recipeLines],
    evidence: evidenceLines,
    droppedExpectations: diff.droppedExpectations,
    weakenedByVariant: diff.weakenedByVariant,
    specCheck,
  });

  // Never weaken an expectation: an assertion that no longer holds is a test
  // failure for a human, not drift (notes/PLAN-self-updating-spec.md). The one
  // reported-not-refused case is a repair VARIANT — see SpecDiff for why that
  // is not a loophole.
  const gateExpectations = () => {
    for (const w of diff.weakenedByVariant) console.error(`  review: ${w}`);
    if (!diff.droppedExpectations.length) return;
    if (json) emitCommandJson({ ...report(), wrote: null, refused: 'expectation dropped' });
    for (const d of diff.droppedExpectations) console.error(`  expectation dropped: ${d}`);
    fail('refusing to write: the repair would drop an expectation — that is a test failure for a human, not drift', 1);
  };
  gateExpectations();

  /**
   * Refuse the write when a step's RECORDING is the problem.
   *
   * The step is not converged however clean its tier looked — sp8od went 9/9
   * tier A three times on a step whose demoted pin never ran once. No locator
   * edit reaches this, so there is nothing to write: the file stays as it was,
   * the exit code is the existing "needs re-record" 1, and what the reviewer
   * gets is the diagnostic block plus the command that fixes it.
   */
  const gateRerecord = (): void => {
    if (!flagged.size) return;
    const ds = [...flagged.values()];
    if (json) {
      emitCommandJson({ ...report(), wrote: null, converged: false, refused: 'needs re-record', notConverged: [...flagged.keys()] });
    } else {
      // Printed once more here, next to the refusal, because the block above
      // scrolled past several runs ago — and it is the whole reason for it.
      for (const d of ds) console.error(formatDiagnostic(d));
      printChanges('--- changes (not written) ---', diff);
      console.error(
        `refusing to propose a repair of ${file}: ${ds.map((d) => d.step).join(', ')} need re-recording, not repair — the run only passed because another procedure covered the step`,
      );
    }
    process.exit(1);
  };

  let changed = [...diff.lines.filter((l) => !l.endsWith(': no change')), ...evidenceLines];
  if (!changed.length && summary.reRecord.length) {
    if (json) emitCommandJson({ ...report(), wrote: null, refused: 'needs re-record' });
    else console.log('nothing could be repaired without re-recording — re-record the segment(s) listed above and compile again');
    process.exit(1);
  }

  for (let i = 1; i <= converge; i++) {
    runResetCmd(resetCmd, `converge ${i}/${converge}`, say);
    const { run: check } = await runStagedFlow(staged, mintVars(vars, i), `repair-${stamp}-${i}`, { headed: flags.has('headed'), onProgress });
    const checkTickets = check.driftTickets ?? [];
    // Fold and reorder BEFORE gating, not after: this run's misses are part of
    // the evidence this run is judged on. A candidate whose second miss lands
    // here is retired here, and the ticket that reported it is then exactly
    // what the codemod just recorded — a fact about the spec, not drift.
    foldTicketEvidence(staged.store, checkTickets);
    const moved = reorderByEvidence(staged.store, retirementsReported);
    evidenceLines.push(...moved);
    for (const line of moved) say(`  evidence         ${line}`);
    noteRun(`converge ${i}/${converge}`, check, checkTickets.length);
    for (const st of check.steps) {
      say(`  [${st.status === 'success' ? 'OK' : st.status.toUpperCase()}] ${st.id} (tier ${st.tier ?? 'none'})${st.fellBack ? ` — fell back: ${st.fellBack}` : ''}${st.status === 'success' ? '' : ` — ${st.summary ?? ''}`}`);
    }
    refreshFlags();
    const bad = notConverged(check, staged.store, flagged);
    // A flagged step is not converged, but it is not a CONVERGENCE failure
    // either: no further run can clear it and no locator edit can repair it,
    // so it exits through gateRerecord (1) below rather than the gate's own
    // exit 3 — with every converge run's evidence in the sentence, which is
    // why the loop is allowed to finish.
    const others = bad.filter((line) => ![...flagged.keys()].some((id) => line.startsWith(`${id} (`)));
    say(`converge ${i}/${converge}: ${check.passed}/${check.total} step(s) ${check.status}, ${checkTickets.length} drift ticket(s)${bad.length ? '' : ' — clean'}`);
    if (others.length) {
      if (json) emitCommandJson({ ...report(), wrote: null, converged: false, notConverged: bad, convergeTickets: checkTickets });
      // The tickets, not just the step ids: a gate failure is only actionable
      // if it names the locator that missed and what resolved instead.
      for (const t of checkTickets) {
        console.error(`  ticket: ${t.step} ${t.skill}${t.atStep ? `/${t.atStep}` : ''} ${t.key ?? ''}: ${t.missedLocator ?? t.reason ?? t.fellBack ?? 'recovered'}${t.fallbackUsed ? ` → used ${t.fallbackUsed}` : ' → nothing resolved'}`);
      }
      console.error(`not converged: ${bad.join(', ')}`);
      process.exit(3);
    }
  }

  // A convergence run is not only a check: a patch-segment variant is stored
  // PROVISIONAL and becomes the step's pin only when a run adopts it, so the
  // IR can legitimately move again between the drain and here. Re-diff rather
  // than emit a summary that predates the adoption.
  const finalSpec = reloadStaged(staged).spec;
  // The recipe snapshot is state the staged store never held. The runs above
  // went through the daemon, whose recipes are this machine's component store
  // as it stands NOW, so "converged" is evidence for that snapshot and the
  // written file carries it: adopted, with a change line per recipe that
  // moved, when it differs from the one the file was compiled with.
  const carried = carryRecipeSnapshot(before.recipes, finalSpec, new ComponentStore());
  recipeLines.push(...carried.changes);
  recipeDiagnostics.push(...carried.diagnostics);
  // Likewise each segment's page fingerprint: the staged store was lowered
  // from the file, so its skills hold the file's vectors; carried unless the
  // skill a run used recorded a different one (carryFingerprints).
  const fingerprints = carryFingerprints(before, finalSpec);
  recipeLines.push(...fingerprints.changes);
  recipeDiagnostics.push(...fingerprints.diagnostics);
  // The site facts are refreshed from the live store every time: the runs
  // above observed into it, and the artifact reads what it holds now.
  const factsCarried = carryFactSnapshot(before.facts, finalSpec);
  if (factsCarried.changed) recipeLines.push(`facts: ${factsCarried.changed} origin snapshot(s) refreshed from the site-facts store`);
  const finalDiff = diffSpecChanges(before, finalSpec);
  if (finalDiff.lines.join('\n') !== diff.lines.join('\n')) {
    diff = finalDiff;
    changed = [...diff.lines.filter((l) => !l.endsWith(': no change')), ...evidenceLines];
    printChanges('--- changes (after the convergence run(s) adopted what the repair proposed) ---', diff);
    gateExpectations();
  }
  if (recipeLines.length) {
    changed = [...changed, ...recipeLines];
    say('--- recipe snapshot and fingerprint changes ---');
    for (const line of recipeLines) say(`  ${line}`);
  }
  for (const d of recipeDiagnostics) console.error(`  warning: ${d.line}`);

  // The last word before the proposal: a proposal that says "0 change(s)"
  // about a flow with a demoted pin is the same silence sp8od shipped.
  gateRerecord();

  // Re-emit from the repaired IR — the owned file is generated in full, every
  // time, so a promoted candidate shows up in the diff as a reordered chain in
  // both the FLOW constant and the generated step body.
  const emitted = emitFlowFile(finalSpec, { tier: 'plain' });
  for (const w of emitted.warnings) if (!json && !recipeDiagnostics.some((d) => d.line === w)) console.error(`  warning: ${w}`);
  // Nothing is written to the flow file: the candidate is staged beside it and
  // run the way a user runs it, under plain Playwright. That check closes the
  // emitter blind spot (everything above ran the IR through the DAEMON, so a
  // chain that lowers fine for replay and transpiles to a call that never
  // resolves passes every gate), and a proposal without a clean one cannot be
  // applied. It is one more real run, so it gets its own {n} slot and reset.
  const candidate = stageProposal(file, emitted.files);
  try {
    specCheck = runSpecCheck({
      ...checkOptions(flags), flowFile: candidate.flowFile,
      vars: mintVars(vars, converge + 1), resetCmd, liveReplayPassed: true,
      // A failure at a step whose recording is the problem is NOT an emitter
      // defect, whatever the live replay reported (sp8od's --check-spec said
      // exactly that, and was wrong). Unreachable while gateRerecord refuses,
      // and passed anyway so the claim can never be made by accident.
      flagged,
      onProgress: say,
    });
  } finally {
    // Candidate scaffolds must not accidentally join the user's normal test suite.
    fs.unlinkSync(candidate.specFile);
  }
  if (sourceHash(fs.readFileSync(candidate.originalSpec, 'utf8')) !== candidate.originalSpecHash) {
    fail('the user spec changed during proposal verification; create a new proposal', 2);
  }
  const proposal = saveProposal(proposalFile, {
    target: path.resolve(file), originalHash: sourceHash(source), source: candidate.source, ...(candidate.files ? { files: candidate.files } : {}),
    specFile: candidate.originalSpec, candidateFile: candidate.flowFile, candidateSpec: candidate.specFile,
    changes: changed, liveExecutions: runs.length + (specCheck.ran ? 1 : 0), verification: specCheck,
  });
  reportProposal(proposalFile, proposal, specCheck, json, say, { ...report(), candidate: candidate.flowFile, wrote: null, converged: true });
}

/** `repair`'s proposal path: --propose, else `<name>.repair.json` beside the file (an applied or stale one there is replaced). */
function repairProposalFile(file: string, flags: Map<string, string | boolean>): string {
  const given = flags.get('propose');
  if (given === true || given === '') fail('--propose takes a file: repair <name.flow.ts> --propose <proposal.json>', 5);
  if (given) {
    const named = path.resolve(String(given));
    if (fs.existsSync(named)) fail(`proposal already exists: ${named}`, 5);
    return named;
  }
  const fallback = defaultProposalFile(file);
  if (clearStaleProposal(fallback) === 'pending') {
    fail(`an unapplied proposal for ${file} is waiting at ${fallback}: apply it (sitelooper repair apply ${fallback}), delete it, or pass --propose <other file>`, 2);
  }
  return fallback;
}

/** Both styles say a proposal the same way, and exit 4 (2 when the check could not run) unless it can be applied. */
function reportProposal(proposalFile: string, proposal: RepairProposal, check: SpecCheckResult, json: boolean, say: (m: string) => void, payload: Record<string, unknown>): void {
  const clean = check.ran && check.passed && !check.driftCount && !check.satisfied?.length;
  const shown = /\s/.test(proposalFile) ? JSON.stringify(proposalFile) : proposalFile;
  if (json) emitJson({ ...payload, proposal: proposalFile }, 'repair', clean ? 'proposed' : 'not-verified', clean ? [{ command: 'repair', args: ['apply', proposalFile] }] : []);
  else {
    say(`proposal: ${proposalFile} (${proposal.changes.length} change(s), ${proposal.liveExecutions} live execution(s); nothing else was written)`);
    say(check.verdict);
    say(clean ? `review it, then run: sitelooper repair apply ${shown}` : 'proposal saved for inspection; apply requires a clean compiled-spec check');
    if (check.workspace) say(`  workspace: ${check.workspace}`);
    for (const t of check.traces ?? []) say(`  trace: ${t}`);
  }
  if (!clean) process.exit(check.ran ? 4 : 2);
}

/**
 * `repair <name.flow.ts>` on a READABLE spec. The readable file has no
 * run-time fallback and no FLOW constant to adapt locators in, so repair is
 * the converge loop over its recording: run the spec once (the triage run),
 * re-record the step it fails at through the ordinary rerecord path, recompile
 * readable, check again. --converge N is the round count (default 1).
 *
 * Like the runtime path it only proposes. The loop rewrites the bundle and
 * the flow file in place, so both are held (spec/repair.ts holdFiles) and put
 * back when it ends, the candidate flow file is staged beside the original and
 * checked under plain Playwright, and the proposal carries the candidate
 * bundle as its `recording`: `repair apply` writes the two together.
 */
async function repairReadableCommand(file: string, source: string, proposalFile: string, flags: Map<string, string | boolean>, json: boolean, onProgress?: (m: string) => void): Promise<void> {
  const rounds = flags.has('converge') ? Number(flags.get('converge')) : 1;
  if (!Number.isInteger(rounds) || rounds < 1) fail('--converge takes a positive round count on a readable spec', 5);
  const config = loadProjectConfig();
  let bundleFile: string | null;
  let flowName: string;
  try {
    ({ bundleFile, flow: flowName } = readableTarget(file, { snapshotFile: fs.existsSync(config.snapshotFile) ? config.snapshotFile : undefined }));
  } catch (err) {
    return fail((err as Error).message, 2);
  }
  if (!bundleFile) fail(readableStoreRefusal(file, flowName), 2);
  const bundle = bundleFile as string;
  let hasModelKey = false;
  try { hasModelKey = Boolean(resolveProviderConfig({ provider: flags.get('provider') ? String(flags.get('provider')) : undefined, model: flags.get('model') ? String(flags.get('model')) : undefined }).apiKey); } catch { /* unknown provider: no usable model */ }
  const sub = new Map(flags);
  // The repair's own --converge is the round count, read above; the target keeps its style unless --style says otherwise.
  sub.delete('converge');
  sub.delete('propose');
  const say = (m: string) => (json ? console.error(m) : console.log(m));
  say(`repairing ${file} (readable style): triage run, then re-record the failing step and recompile, as a proposal`);
  const originalBundle = fs.readFileSync(bundle, 'utf8');
  const held = holdFiles([file, bundle]);
  let looped: Awaited<ReturnType<typeof convergeLoop>>;
  let after: Map<string, string | null>;
  try {
    looped = await convergeLoop([file], sub, json, onProgress, rounds, hasModelKey);
  } finally {
    after = held.release();
  }
  const { result, last } = looped;
  const style = last?.style ?? 'readable';
  const candidateSource = after.get(path.resolve(file)) ?? null;
  const candidateBundle = after.get(path.resolve(bundle)) ?? null;
  for (const r of result.rounds) say(roundLine(r));
  const base = { schemaVersion: 1, stage: 'repair', file, style, converge: result, wrote: null };
  if (result.status !== 'converged') {
    if (json) emitJson(base, 'repair', result.status === 'unavailable' ? 'unavailable' : 'not-converged');
    else console.log(`not repaired (${result.status}): ${result.why}; ${file} and its bundle are unchanged`);
    process.exit(result.status === 'unavailable' || result.status === 'stuck' ? 2 : 4);
  }
  if (candidateSource === null || candidateBundle === null) fail(`the repair removed ${candidateSource === null ? file : bundle}; nothing proposed`, 1);
  if (candidateSource === source && candidateBundle === originalBundle) {
    if (json) emitJson(base, 'repair', 'unchanged');
    else console.log(`${file} passes as it is: nothing to propose`);
    return;
  }
  const candidate = stageProposal(file, candidateSource as string);
  let check: SpecCheckResult;
  try {
    check = runSpecCheck({ ...checkOptions(flags), flowFile: candidate.flowFile, liveReplayPassed: false, onProgress: say });
  } finally {
    // Candidate scaffolds must not accidentally join the user's normal test suite.
    fs.unlinkSync(candidate.specFile);
  }
  if (sourceHash(fs.readFileSync(candidate.originalSpec, 'utf8')) !== candidate.originalSpecHash) {
    fail('the user spec changed during proposal verification; create a new proposal', 2);
  }
  const live = result.rounds.reduce((n, r) => n + (r.check?.ran ? 1 : 0) + (r.rerecord?.runs ?? 0), 0);
  const proposal = saveProposal(proposalFile, {
    target: path.resolve(file), originalHash: sourceHash(source), source: candidateSource as string,
    specFile: candidate.originalSpec, candidateFile: candidate.flowFile, candidateSpec: candidate.specFile,
    changes: result.rounds.map((r) => roundLine(r)), liveExecutions: live + (check.ran ? 1 : 0), verification: check,
    recording: { file: path.resolve(bundle), originalHash: sourceHash(originalBundle), source: candidateBundle as string },
  });
  reportProposal(proposalFile, proposal, check, json, say, { ...base, candidate: candidate.flowFile, bundle: path.resolve(bundle), specCheck: check });
}

// --- rerecord one step of a saved flow (the recording is wrong, not the app) ---

/**
 * `sitelooper rerecord <flow> <step>` — the fix half of the diagnostics.
 *
 * `compile` and `repair` can both now SAY that a step's recording is the
 * problem (a demoted pin, or a step that only passes because the engine
 * replays a different skill than the one it is pinned to). Neither could do
 * anything about it: repair adapts locators, and no amount of locator
 * adaptation fixes a procedure whose first action was recorded against a state
 * the flow no longer reaches. The only repair for a wrong recording is another
 * recording — this command takes one, for one step, without re-recording the
 * whole session by hand.
 *
 * It owns no cleverness of its own: it unpins the step (spec/rerecord.ts
 * `unpinStep`), replays the flow the ordinary way in learning mode, and lets
 * the store's re-pin rule decide. The verdict is the bar a compiled spec has
 * to clear — the last run replays the step at tier A, with the pin the
 * re-recording made.
 */
async function rerecordFlowCommand(
  positional: string[],
  flags: Map<string, string | boolean>,
  json: boolean,
  onProgress?: (m: string) => void,
): Promise<void> {
  const { ok } = await rerecordFlow(positional, flags, json, onProgress, true);
  process.exit(ok ? 0 : 1);
}

/**
 * One re-record, callable: the command above prints the verdict and exits on
 * it; `build --converge` (spec/converge.ts) passes `report: false`, keeps the
 * progress lines on stderr and reads the payload itself.
 */
async function rerecordFlow(
  positional: string[],
  flags: Map<string, string | boolean>,
  json: boolean,
  onProgress: ((m: string) => void) | undefined,
  report: boolean,
  /** `build` converge only: the omitted instruction this step redoes, inserted when the flow has no such step yet. */
  recover?: { after: string | null; instruction: string },
): Promise<{ ok: boolean; payload: Record<string, any> }> {
  const usage =
    'usage: rerecord <flow-name-or-path> <step-id> [--instruction "<text>"] [--var k=v ...] [--runs n] [--reset-cmd "<cmd>"] [--json]';
  const [nameOrPath, stepId] = positional;
  if (!nameOrPath || !stepId) fail(usage, 5);

  const projectConfig = loadProjectConfig();
  const input = resolveRerecordInput(nameOrPath, flowLookup(projectConfig));
  const { file } = input;
  let flow = input.flow;
  try {
    if (recover) flow = insertOmittedStep(flow, stepId, recover.after, recover.instruction, flow.omitted?.find((w) => w.step === stepId)?.declaredOutputs);
  } catch (err) {
    if (err instanceof RerecordError) return fail(err.message, 5);
    throw err;
  }

  const runsWanted = flags.has('runs') ? Number(flags.get('runs')) : 2;
  if (!Number.isInteger(runsWanted) || runsWanted < 1) fail('--runs takes a positive integer', 5);
  const instruction = flags.get('instruction') ? String(flags.get('instruction')) : undefined;
  const resetCmd = flags.get('reset-cmd') ? String(flags.get('reset-cmd')) : loadProjectConfig().resetCommand;

  // Everything that can refuse, refuses BEFORE a browser starts: an unknown
  // step id or a missing --var costs a daemon spawn and a sign-in otherwise,
  // and this command's runs are real runs against the app.
  const previous = flow.steps.find((s) => s.id === stepId);
  let patched: Flow;
  try {
    patched = unpinStep(flow, stepId, instruction);
  } catch (err) {
    if (err instanceof RerecordError) return fail(err.message, 5);
    throw err;
  }
  const vars = { ...loadProjectConfig().vars, ...varFlags() };
  const missingVars = flow.vars.filter((v) => !(v in vars));
  if (missingVars.length) fail(`flow "${flow.name}" needs --var for: ${missingVars.join(', ')}`, 5);

  const say = (m: string) => {
    if (json) console.error(m);
    else console.log(m);
  };

  const stamp = Date.now().toString(36);
  let backup: string;
  try {
    backup = backupFlowFile(file, stamp);
  } catch (err) {
    if (err instanceof RerecordError) return fail(err.message, 2);
    throw err;
  }
  const stagedInput = stageRerecordInput(input, patched);
  say(`re-recording ${flow.name} step ${stepId} (${runsWanted} run(s))`);
  say(`  unpinned ${previous?.skill ?? '(no procedure)'}${instruction ? ', with a new instruction' : ''}; old recording kept at ${backup}`);
  // The procedure being replaced is retired for the duration: unpinned but
  // still a candidate, the old chain replays clean (it did the work; it just
  // never read the value a later step needs) and the re-pin rule hands it
  // straight back (fwod88-cv2, four times). Demoted, it is skipped by
  // selectCandidates; restored to its old status if the re-record fails, so a
  // failed attempt leaves the store as it was.
  const retired = chainToRetire(stagedInput.store.all(), previous?.skill);
  const retiredStatus = new Map<string, Skill['status']>();
  for (const id of retired) {
    const sk = stagedInput.store.get(id);
    if (!sk || sk.status === 'demoted') continue;
    retiredStatus.set(id, sk.status);
    stagedInput.store.update(id, (cur) => ({ ...cur, status: 'demoted' }));
  }
  if (retiredStatus.size) say(`  retired ${[...retiredStatus.keys()].join(', ')} (the procedure being replaced cannot be re-pinned; restored if this re-record fails)`);

  const runs: RerecordRun[] = [];
  for (let i = 0; i < runsWanted; i++) {
    const label = `run ${i + 1}`;
    runResetCmd(resetCmd, label, say);
    // The same path `sitelooper run` takes — daemon, recovery ladder, learning
    // mode — pointed at the REAL skill store, because the whole point is that
    // the procedure this records survives into it.
    // Whatever the daemon says about THIS step (a re-pin refusal above all)
    // is printed whether or not --progress is on, and kept for the verdict.
    const notes: string[] = [];
    const { run } = await runStagedFlow(stagedInput, mintVars(vars, i), `rerecord-${stamp}-${i}`, {
      headed: flags.has('headed'),
      onProgress: (m) => {
        const note = stepNote(m, stepId);
        if (note) {
          notes.push(note);
          say(`  ${label}: ${stepId}  ${note}`);
        }
        onProgress?.(m);
      },
    });
    const entry: RerecordRun = { label, step: stepOf(run.steps, stepId), ...(notes.length ? { notes } : {}) };
    runs.push(entry);
    say(stepLine(stepId, entry));
    say(`  ${run.flow}: ${run.passed}/${run.total} step(s) ${run.status}`);
  }

  const verdict = rerecordVerdict({ file, stepId, runs });
  if (!verdict.ok) for (const [id, status] of retiredStatus) stagedInput.store.update(id, (cur) => ({ ...cur, status }));
  // The daemon writes re-pins back into the flow file it was given, so the
  // authoritative answer to "what is this step pinned to now" is on disk.
  const loadedAfter = loadFlowFile(stagedInput.flowFile);
  const after = loadedAfter?.flow.steps.find((s) => s.id === stepId);
  const pinned = after?.skill ?? verdict.pinned;
  const skill = pinned ? stagedInput.store.get(pinned) : null;
  // The step's own recorded values. unpinStep empties `recorded`, and only
  // export ever fills it — so after a re-record, compile rules keyed on the
  // recorded value (a url part a later step references: fwgr74-cv re-recorded
  // 01-open four times and refused unsourced-ref four times) had nothing to
  // read. The values the re-recording run reported are the step's record now.
  if (verdict.ok && loadedAfter && after) {
    const recorded = recordedFromRuns(runs);
    if (recorded) {
      after.recorded = recorded;
      say(`  ${stepId}: recorded ${Object.keys(recorded).length} value(s) from the re-recording run`);
    }
    // …and reference them where a replay re-observes them (rethreadUrlRefs):
    // a value that is a part of the step's end url is a url part to every
    // later step, not a report key. The end url is the one the flow recorded
    // before the re-record (the run result carries none).
    // The origin's site facts (stage 1): a reliable identity position decides which part a value threads to.
    const endUrl = typeof previous?.recorded?.url === 'string' ? previous.recorded.url : undefined;
    const endOrigin = endUrl ? originOf(endUrl) : null;
    const rethreaded = rethreadUrlRefs(loadedAfter.flow, stepId, endUrl, endOrigin ? factStoreFor(stagedInput.store.dir).snapshot(endOrigin) : undefined);
    for (const line of rethreaded.rewired) say(`  ${stepId}: ${line} (a url part both runners publish)`);
    // The omitted work this step redoes is in the flow now (build converge).
    const kept = dropRecoveredOmission(rethreaded.flow, stepId);
    if (kept !== rethreaded.flow) say(`  ${stepId}: carries the work the recording had left out of the flow`);
    if (recorded || rethreaded.rewired.length || kept !== rethreaded.flow) saveFlow(kept, stagedInput.flowFile);
  }
  const persisted = persistRerecordInput(input, stagedInput, verdict.ok);
  // The recipe snapshot the rewritten file now carries, where it moved.
  for (const line of persisted.recipeChanges ?? []) say(`  ${line}`);
  for (const d of persisted.diagnostics ?? []) console.error(`  warning: ${d.line}`);
  // A readable target (or --style) is recompiled from the recording it now
  // has. Not under build's converge loop (report: false), which compiles
  // after every re-record itself.
  let recompiled: ReturnType<typeof compileFlow> | null = null;
  if (verdict.ok && report) {
    try {
      recompiled = recompileAfterRerecord(input, {
        style: styleFlag(flags),
        outDir: compileOutDir(nameOrPath, flags, projectConfig.outputDir),
        ...flowLookup(projectConfig),
      });
    } catch (err) {
      console.error(`  warning: the re-record succeeded but recompiling failed: ${(err as Error).message}`);
    }
    if (input.kind === 'compiled' && styleFlag(flags)) console.error(`  warning: --style is not applied to a runtime .flow.ts named directly (it carries its own recording and was rewritten as runtime); compile its bundle with --style ${styleFlag(flags)}`);
    if (recompiled?.flowFile) say(`  recompiled ${recompiled.flowFile} (${recompiled.style} style)`);
    else if (recompiled) say(`  recompile refused: ${[...recompiled.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code), ...recompiled.compileBlockers].join('; ')}`);
  }
  const payload = {
    flow: flow.name,
    file,
    style: recompiled?.style ?? (input.readable ? 'readable' : input.kind === 'compiled' ? 'runtime' : null),
    ...(recompiled ? { recompiled: { flowFile: recompiled.flowFile, style: recompiled.style, refused: recompiled.refused, compilable: recompiled.compilable } } : {}),
    step: stepId,
    backup,
    workspace: stagedInput.workspace,
    wrote: input.kind === 'flow' || persisted.wrote,
    ok: verdict.ok,
    pinned: pinned ?? null,
    skill: skill ? { id: skill.id, status: skill.status, steps: skill.steps.length } : null,
    runs: runs.map((r) => ({
      label: r.label,
      status: r.step?.status ?? 'not-reached',
      tier: r.step?.tier ?? null,
      replayed: r.step?.replayed ?? null,
      repinned: r.step?.repinned ?? null,
      turns: r.step?.turns ?? null,
    })),
    diagnostics: verdict.ok ? [...(persisted.diagnostics ?? [])] : [verdict.diagnostic],
    ...(persisted.recipeChanges?.length ? { recipeChanges: persisted.recipeChanges } : {}),
  };

  // Diagnostics first, before the counts and the file paths.
  if (!verdict.ok) say(formatRerecordDiagnostic(verdict.diagnostic));
  if (report && json) emitCommandJson(payload);
  else if (verdict.ok) {
    say(`${stepId}: pinned ${pinned}${skill ? ` (${skill.status}, ${skill.steps.length} action(s))` : ''}`);
    say(`${file} updated — the previous recording is at ${backup}`);
  } else {
    say(input.kind !== 'flow' && !persisted.wrote ? `${file} was preserved; inspect the attempted recording in ${stagedInput.workspace}` : `${file} holds the attempted recording; the previous version is at ${backup}`);
  }
  return { ok: verdict.ok, payload };
}
