/**
 * Launch-only flags: options a session daemon reads once, when it starts.
 *
 * `--headed`, `--record`, `--script` and `--learn` are daemon arguments
 * (connectOrSpawn passes them to `daemon/server.js`, which fixes the browser's
 * headless mode, video recording, script recorder and procedure store at
 * construction); `--viewport` / `--device` reach the daemon through its
 * environment (SITELOOPER_VIEWPORT / SITELOOPER_DEVICE) at spawn. Given to a
 * session that is already running they change nothing, so each one that would
 * have made a difference gets one warning line naming the flag, the session and
 * how to apply it. The command still runs and its exit code is unchanged.
 *
 * `--learn` is refused rather than warned about when the running session has no
 * procedure store (protocol.ts storeMismatch: a command that needs the store
 * cannot run without it), so its warning here fires only for a daemon too old to
 * say whether it is learning.
 */
import type { BrowserProfile } from '../execution/browser.js';
import type { PingInfo } from '../shared/protocol.js';

export const LAUNCH_ONLY_FLAGS = ['record', 'headed', 'learn', 'viewport', 'device', 'script'] as const;

const sizeOf = (p: BrowserProfile): string => `${p.viewport.width}x${p.viewport.height}${p.device ? ` (${p.device})` : ''}`;

/**
 * One line per launch-only flag that cannot apply to the running session.
 * `flags` are the parsed command-line flags; `ping` is what the running daemon
 * answered; `wanted` / `running` are the requested and running browser
 * profiles when --viewport/--device was given (`running` undefined: unknown).
 */
export function launchFlagWarnings(o: {
  flags: Map<string, string | boolean>;
  session: string;
  ping: PingInfo;
  wanted?: BrowserProfile | null;
  running?: BrowserProfile | null;
}): string[] {
  const { flags, session, ping } = o;
  const stop = `stop it first (sitelooper stop --session ${session}) and re-run`;
  const out: string[] = [];
  const line = (flag: string, state: string, what = 'to use it') =>
    out.push(`session "${session}" is already running ${state}; ${flag} applies only when a session starts: ${stop} ${what}`);
  const launch = ping.launch;
  if (flags.has('headed') && launch?.headed !== true) line('--headed', launch ? 'headless' : '(launch options unknown)');
  if (flags.has('record') && launch?.record !== true) line('--record', launch ? 'without video recording' : '(launch options unknown)');
  if (flags.has('script') && launch?.script !== true) line('--script', launch ? 'without a script recorder' : '(launch options unknown)');
  if (flags.has('learn') && ping.learning !== true) line('--learn', ping.learning === false ? 'without a procedure store' : '(launch options unknown)');
  const named = ['viewport', 'device'].filter((f) => flags.has(f)).map((f) => `--${f}`).join('/');
  if (named && o.wanted && o.running && sizeOf(o.running) !== sizeOf(o.wanted)) {
    line(named, `at ${sizeOf(o.running)}`, `to use ${sizeOf(o.wanted)}`);
  }
  return out;
}

/** The warnings of this command, for `--json` (`warnings`). */
const collected: string[] = [];

/** Print each warning once to stderr and keep it for the JSON result. */
export function noteLaunchWarnings(lines: string[]): void {
  for (const l of lines) {
    if (collected.includes(l)) continue;
    collected.push(l);
    console.error(`sitelooper: warning: ${l}`);
  }
}

export function launchWarnings(): string[] {
  return [...collected];
}

/** `data` with this command's launch warnings appended to its own `warnings`, if any. */
export function withLaunchWarnings<T>(data: T): T {
  if (!collected.length || !data || typeof data !== 'object' || Array.isArray(data)) return data;
  const own = (data as { warnings?: unknown }).warnings;
  return { ...data, warnings: [...(Array.isArray(own) ? own : []), ...collected] };
}
