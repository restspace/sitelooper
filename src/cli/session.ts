/**
 * Which session a command talks to, and the "current session" `record` sets.
 *
 * Resolution, for every session command: `--session` > `SITELOOPER_SESSION` >
 * the current session > `default`. The current session lives at
 * `<project root>/.sitelooper/current-session` inside a project (a
 * sitelooper.config.json found from the cwd), else at
 * `<sitelooper home>/current-session`. `record` writes it (with the flow name it
 * will be saved under); `save` and `stop` of that session clear it. A file
 * naming a session that no longer runs is ignored and removed by any command
 * that would start a session (staleCurrentSession).
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { findProjectConfig } from '../project.js';
import { DEFAULT_SESSION, rootDir, socketPath, validateSessionName } from '../shared/paths.js';

export interface CurrentSession {
  session: string;
  /** The flow name `record` was given: `save` with no name saves under it. */
  flow?: string;
  startedAt?: string;
}

export type SessionSource = 'flag' | 'env' | 'current' | 'default';

export interface ResolvedSession {
  name: string;
  source: SessionSource;
  /** The current-session record when it was read (whatever the source). */
  current: CurrentSession | null;
}

/** Where the current-session file is for a command run in `cwd`. */
export function currentSessionFile(cwd: string = process.cwd()): string {
  const config = findProjectConfig(cwd);
  return config ? path.join(path.dirname(config), '.sitelooper', 'current-session') : path.join(rootDir(), 'current-session');
}

/** The current session, or null when there is none or the file is unreadable. */
export function readCurrentSession(cwd?: string): CurrentSession | null {
  let raw: string;
  try {
    raw = fs.readFileSync(currentSessionFile(cwd), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<CurrentSession>;
    if (typeof parsed.session !== 'string') return null;
    validateSessionName(parsed.session);
    return {
      session: parsed.session,
      ...(typeof parsed.flow === 'string' && parsed.flow ? { flow: parsed.flow } : {}),
      ...(typeof parsed.startedAt === 'string' ? { startedAt: parsed.startedAt } : {}),
    };
  } catch {
    return null;
  }
}

export function writeCurrentSession(current: CurrentSession, cwd?: string): string {
  const file = currentSessionFile(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ startedAt: new Date().toISOString(), ...current }, null, 2) + '\n');
  return file;
}

/** Remove the current-session file; with `onlyIf`, only when it names that session. */
export function clearCurrentSession(o: { onlyIf?: string; cwd?: string } = {}): boolean {
  const file = currentSessionFile(o.cwd);
  if (!fs.existsSync(file)) return false;
  if (o.onlyIf !== undefined) {
    const current = readCurrentSession(o.cwd);
    if (current && current.session !== o.onlyIf) return false;
  }
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** --session > SITELOOPER_SESSION > current session > default. Throws on an invalid name. */
export function resolveSession(o: { flag?: string | boolean; env?: string; cwd?: string } = {}): ResolvedSession {
  const current = readCurrentSession(o.cwd);
  if (o.flag !== undefined && o.flag !== true) return { name: validateSessionName(String(o.flag)), source: 'flag', current };
  const env = o.env ?? process.env.SITELOOPER_SESSION;
  if (env && env.trim()) return { name: validateSessionName(env.trim()), source: 'env', current };
  if (current) return { name: current.session, source: 'current', current };
  return { name: DEFAULT_SESSION, source: 'default', current };
}

/** Whether a daemon answers on the session's socket (a connect, no request). */
export function sessionRunning(session: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const conn = net.connect(socketPath(session));
    const done = (alive: boolean) => {
      clearTimeout(timer);
      conn.destroy();
      resolve(alive);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    conn.once('connect', () => done(true));
    conn.once('error', () => done(false));
  });
}

/**
 * For a command that would start a session: when the session was resolved from
 * a current-session file whose session no longer runs, remove the file and
 * resolve again without it (env, then default). Otherwise unchanged.
 */
export async function dropStaleCurrentSession(
  resolved: ResolvedSession,
  o: { cwd?: string; running?: (session: string) => Promise<boolean> } = {},
): Promise<ResolvedSession> {
  if (resolved.source !== 'current') return resolved;
  if (await (o.running ?? sessionRunning)(resolved.name)) return resolved;
  clearCurrentSession({ onlyIf: resolved.name, cwd: o.cwd });
  return { name: DEFAULT_SESSION, source: 'default', current: null };
}

/**
 * The stderr line for a session used implicitly (from the current-session
 * file), printed once per command. stderr only: it never enters the --json
 * document on stdout.
 */
export function sessionNote(resolved: ResolvedSession): string | null {
  return resolved.source === 'current' ? `session: ${resolved.name}` : null;
}
