/**
 * Sessions, record/save and launch-only flags (notes/dx-contract.md items 1b + 2):
 * the pure parts in-process, the command wiring through the built CLI
 * (bin/sitelooper.js, `npm run build` first) without starting a browser.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { saveFlow, type Flow } from '../src/skills/flow.js';
import { SkillStore, type Skill } from '../src/skills/store.js';
import { loadFlowBundle } from '../src/spec/bundle.js';
import {
  clearCurrentSession,
  currentSessionFile,
  dropStaleCurrentSession,
  readCurrentSession,
  resolveSession,
  sessionNote,
  writeCurrentSession,
} from '../src/cli/session.js';
import { UsageError, exportSavedFlow, flowLookup, parseRecordArgs, parseSaveArgs, stageRunBundle } from '../src/cli/record.js';
import { launchFlagWarnings } from '../src/cli/launch-flags.js';
import type { PingInfo } from '../src/shared/protocol.js';

const saved = { home: process.env.SITELOOPER_HOME, session: process.env.SITELOOPER_SESSION, skills: process.env.SITELOOPER_SKILLS_DIR, flows: process.env.SITELOOPER_FLOWS_DIR };
let dir: string;
let home: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-cli-session-'));
  home = path.join(dir, 'home');
  process.env.SITELOOPER_HOME = home;
  delete process.env.SITELOOPER_SESSION;
  process.env.SITELOOPER_SKILLS_DIR = path.join(dir, 'skills');
  process.env.SITELOOPER_FLOWS_DIR = path.join(dir, 'flows');
});
afterEach(() => {
  for (const [key, env] of [['home', 'SITELOOPER_HOME'], ['session', 'SITELOOPER_SESSION'], ['skills', 'SITELOOPER_SKILLS_DIR'], ['flows', 'SITELOOPER_FLOWS_DIR']] as const) {
    if (saved[key] === undefined) delete process.env[env];
    else process.env[env] = saved[key];
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function projectDir(config: object = {}): string {
  const root = path.join(dir, 'project');
  fs.mkdirSync(path.join(root, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sitelooper.config.json'), JSON.stringify(config));
  return root;
}

function userFlow(name: string): string {
  const store = new SkillStore();
  const skill: Skill = {
    id: `s_${name}`, origin: 'http://app.test', template: `open ${name}`, params: {},
    preconditions: { urlPattern: 'http://app.test/' },
    steps: [{ tool: 'goto', args: { url: `http://app.test/${name}` }, locators: {} }],
    stats: { uses: 1, successes: 1, partial: 0, created: '2026-12-01T00:00:00.000Z', failedAtStep: {}, fallthroughs: 0 },
    status: 'validated',
    provenance: { session: 'author', instruction: `open ${name}`, created: '2026-12-01T00:00:00.000Z' },
  };
  store.put(skill, { overwrite: true });
  const flow: Flow = {
    name, origin: skill.origin, startUrl: `${skill.origin}/`, vars: [],
    steps: [{ id: '01-open', instruction: `open ${name}`, skill: skill.id, outputs: [], recorded: {} }],
    provenance: { session: 'author', created: '2026-12-01T00:00:00.000Z' },
  };
  return saveFlow(flow);
}

describe('current session', () => {
  it('lives in the project .sitelooper dir inside a project, else in the sitelooper home', () => {
    const root = projectDir();
    expect(currentSessionFile(path.join(root, 'nested'))).toBe(path.join(root, '.sitelooper', 'current-session'));
    expect(currentSessionFile(dir)).toBe(path.join(home, 'current-session'));
  });

  it('resolves --session > SITELOOPER_SESSION > current session > default', () => {
    expect(resolveSession({ cwd: dir })).toMatchObject({ name: 'default', source: 'default' });
    writeCurrentSession({ session: 'rec', flow: 'ticket' }, dir);
    expect(resolveSession({ cwd: dir })).toMatchObject({ name: 'rec', source: 'current', current: { session: 'rec', flow: 'ticket' } });
    expect(resolveSession({ cwd: dir, env: 'envy' })).toMatchObject({ name: 'envy', source: 'env' });
    expect(resolveSession({ cwd: dir, env: 'envy', flag: 'flagged' })).toMatchObject({ name: 'flagged', source: 'flag' });
    expect(() => resolveSession({ cwd: dir, flag: 'bad name' })).toThrow(/invalid session name/);
  });

  it('prints the session note only when the current session was used implicitly', () => {
    writeCurrentSession({ session: 'rec' }, dir);
    expect(sessionNote(resolveSession({ cwd: dir }))).toBe('session: rec');
    expect(sessionNote(resolveSession({ cwd: dir, flag: 'rec' }))).toBeNull();
    expect(sessionNote(resolveSession({ cwd: dir, env: 'rec' }))).toBeNull();
  });

  it('ignores an unreadable or invalid file', () => {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(currentSessionFile(dir), 'not json');
    expect(readCurrentSession(dir)).toBeNull();
    fs.writeFileSync(currentSessionFile(dir), JSON.stringify({ session: '../escape' }));
    expect(readCurrentSession(dir)).toBeNull();
    expect(resolveSession({ cwd: dir }).source).toBe('default');
  });

  it('drops a stale current session (its daemon is gone) and falls back to default', async () => {
    writeCurrentSession({ session: 'gone', flow: 'ticket' }, dir);
    const stale = await dropStaleCurrentSession(resolveSession({ cwd: dir }), { cwd: dir, running: async () => false });
    expect(stale).toMatchObject({ name: 'default', source: 'default' });
    expect(fs.existsSync(currentSessionFile(dir))).toBe(false);

    writeCurrentSession({ session: 'alive' }, dir);
    const live = await dropStaleCurrentSession(resolveSession({ cwd: dir }), { cwd: dir, running: async () => true });
    expect(live).toMatchObject({ name: 'alive', source: 'current' });
    expect(fs.existsSync(currentSessionFile(dir))).toBe(true);
  });

  it('clears only the session it names when asked to', () => {
    writeCurrentSession({ session: 'rec' }, dir);
    expect(clearCurrentSession({ onlyIf: 'other', cwd: dir })).toBe(false);
    expect(readCurrentSession(dir)?.session).toBe('rec');
    expect(clearCurrentSession({ onlyIf: 'rec', cwd: dir })).toBe(true);
    expect(readCurrentSession(dir)).toBeNull();
  });
});

describe('record and save arguments', () => {
  it('record takes a name and a url; the session defaults to the name', () => {
    expect(parseRecordArgs(['ticket', 'http://localhost:3000'], new Map())).toEqual({ flow: 'ticket', url: 'http://localhost:3000', session: 'ticket' });
    expect(parseRecordArgs(['ticket', 'http://localhost:3000'], new Map([['session', 'rec1']]))).toMatchObject({ session: 'rec1' });
  });

  it('record refuses missing, extra and non-url arguments, and a name that cannot be a session without --session', () => {
    expect(() => parseRecordArgs(['ticket'], new Map())).toThrow(UsageError);
    expect(() => parseRecordArgs(['ticket', 'http://x', 'more'], new Map())).toThrow(/extra argument/);
    expect(() => parseRecordArgs(['ticket', 'localhost:3000'], new Map())).toThrow(/not a url/);
    expect(() => parseRecordArgs(['my.flow', 'http://x'], new Map())).toThrow(/--session <name>/);
    expect(parseRecordArgs(['my.flow', 'http://x'], new Map([['session', 'ok']]))).toMatchObject({ flow: 'my.flow', session: 'ok' });
  });

  it('save defaults to the name record remembered for that session', () => {
    const current = { session: 'rec', flow: 'ticket' };
    expect(parseSaveArgs([], 'rec', current)).toBe('ticket');
    expect(parseSaveArgs(['other'], 'rec', current)).toBe('other');
    expect(() => parseSaveArgs([], 'default', current)).toThrow(/needs a flow name/);
    expect(() => parseSaveArgs([], 'rec', null)).toThrow(UsageError);
    expect(() => parseSaveArgs(['a', 'b'], 'rec', current)).toThrow(/at most one/);
  });
});

describe('stop --save-flow exports the bundle inside a project', () => {
  it('writes <bundleDir>/<name>.json in a project, honouring a configured bundleDir', () => {
    const flowPath = userFlow('ticket');
    const root = projectDir({ bundleDir: 'e2e/bundles' });
    const result = exportSavedFlow({ name: 'ticket', flowPath, cwd: path.join(root, 'nested') });
    expect(result).toEqual({ file: path.join(root, 'e2e', 'bundles', 'ticket.json'), missingSkills: [] });
    const bundle = loadFlowBundle(result!.file);
    expect(bundle.flow.name).toBe('ticket');
    expect(bundle.skills.map((s) => s.id)).toEqual(['s_ticket']);
  });

  it('defaults to .sitelooper/flows', () => {
    const flowPath = userFlow('ticket');
    const root = projectDir();
    expect(exportSavedFlow({ name: 'ticket', flowPath, cwd: root })?.file).toBe(path.join(root, '.sitelooper', 'flows', 'ticket.json'));
  });

  it('does nothing outside a project, or with --no-export', () => {
    const flowPath = userFlow('ticket');
    expect(exportSavedFlow({ name: 'ticket', flowPath, cwd: dir })).toBeNull();
    const root = projectDir();
    expect(exportSavedFlow({ name: 'ticket', flowPath, cwd: root, noExport: true })).toBeNull();
    expect(fs.existsSync(path.join(root, '.sitelooper', 'flows'))).toBe(false);
  });
});

describe('run stages a bundle-found flow in a scratch store', () => {
  it('stages the bundle-dir bundle, and leaves a user-store flow to the daemon', () => {
    const flowPath = userFlow('ticket');
    const root = projectDir();
    exportSavedFlow({ name: 'ticket', flowPath, cwd: root });
    const lookup = flowLookup({ bundleDir: path.join(root, '.sitelooper', 'flows'), snapshotFile: path.join(root, '.sitelooper', 'procedures.json') });
    expect(lookup.snapshotFile).toBeUndefined();
    const staged = stageRunBundle('ticket', lookup)!;
    try {
      expect(staged.bundleFile).toBe(path.join(root, '.sitelooper', 'flows', 'ticket.json'));
      expect(new SkillStore(staged.skillsDir).get('s_ticket')).not.toBeNull();
      expect(JSON.parse(fs.readFileSync(staged.flowFile, 'utf8')).name).toBe('ticket');
      expect(staged.skillsDir).not.toBe(process.env.SITELOOPER_SKILLS_DIR);
    } finally {
      fs.rmSync(staged.workspace, { recursive: true, force: true });
    }
    expect(stageRunBundle('ticket', { bundleDir: path.join(dir, 'none') })).toBeNull();
  });
});

describe('launch-only flags on a running session', () => {
  const ping = (launch?: PingInfo['launch'], learning = true): PingInfo => ({ pid: 1, session: 'rec', learning, skillsDir: '/s', ...(launch ? { launch } : {}) });
  const flags = (...names: string[]) => new Map<string, string | boolean>(names.map((n) => [n, true]));
  const desktop = { viewport: { width: 1280, height: 900 } };
  const phone = { viewport: { width: 390, height: 844 }, device: 'iPhone 13' };

  it('warns once per flag that cannot apply, naming the flag, the session and how to apply it', () => {
    const lines = launchFlagWarnings({ flags: flags('headed', 'record', 'script'), session: 'rec', ping: ping({ headed: false, record: false, script: false }) });
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^session "rec" is already running headless; --headed applies only when a session starts: stop it first \(sitelooper stop --session rec\)/);
    expect(lines[1]).toContain('--record');
    expect(lines[2]).toContain('--script');
    for (const l of lines) expect(l).toMatch(/^[\x20-\x7e]+$/);
  });

  it('says nothing when the running session already has what the flag asks for', () => {
    expect(launchFlagWarnings({ flags: flags('headed', 'record', 'script', 'learn'), session: 'rec', ping: ping({ headed: true, record: true, script: true }) })).toEqual([]);
    expect(launchFlagWarnings({ flags: flags(), session: 'rec', ping: ping({ headed: false, record: false, script: false }) })).toEqual([]);
  });

  it('warns about --viewport/--device only when the running browser differs', () => {
    const vp = new Map<string, string | boolean>([['viewport', '390x844'], ['device', 'iPhone 13']]);
    expect(launchFlagWarnings({ flags: vp, session: 'rec', ping: ping(), wanted: phone, running: desktop })).toEqual([
      'session "rec" is already running at 1280x900; --viewport/--device applies only when a session starts: stop it first (sitelooper stop --session rec) and re-run to use 390x844 (iPhone 13)',
    ]);
    expect(launchFlagWarnings({ flags: vp, session: 'rec', ping: ping(), wanted: phone, running: phone })).toEqual([]);
    expect(launchFlagWarnings({ flags: vp, session: 'rec', ping: ping(), wanted: phone, running: null })).toEqual([]);
  });

  it('warns for --learn only when the daemon cannot say it is learning (a session without a store is refused before this)', () => {
    expect(launchFlagWarnings({ flags: flags('learn'), session: 'rec', ping: { pid: 1, session: 'rec' } })).toHaveLength(1);
    expect(launchFlagWarnings({ flags: flags('learn'), session: 'rec', ping: ping(undefined, true) })).toEqual([]);
  });

  it('an older daemon that does not report its launch options gets the warning for each flag', () => {
    expect(launchFlagWarnings({ flags: flags('headed'), session: 'rec', ping: ping() })[0]).toContain('(launch options unknown)');
  });
});

describe('CLI wiring (built CLI, no browser)', () => {
  const cli = path.resolve('bin/sitelooper.js');
  const run = (args: string[], cwd = dir, env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', env: { ...process.env, SITELOOPER_HOME: home, ...env }, timeout: 30_000 });

  it('usage errors exit 5 with an invalid-usage JSON error', () => {
    const save = run(['save', '--json']);
    expect(save.status, save.stderr).toBe(5);
    expect(JSON.parse(save.stdout)).toMatchObject({ error: { code: 'invalid-usage' }, outcome: 'invalid' });
    expect(run(['record', 'ticket']).status).toBe(5);
    expect(run(['record', 'ticket', 'not-a-url']).status).toBe(5);
    expect(run(['stop', '--no-export']).status).toBe(5);
    expect(run(['peek', '--session', 'bad name']).status).toBe(5);
  });

  it('stop of a stale current session names it on stderr, reports it not running and clears the file', () => {
    const root = projectDir();
    const file = writeCurrentSession({ session: 'sl-test-gone', flow: 'ticket' }, root);
    const res = run(['stop'], root);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).toContain('session: sl-test-gone');
    expect(res.stdout).toContain('not running: sl-test-gone');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('save of a current session that is not running fails (exit 1) and clears the file', () => {
    const file = writeCurrentSession({ session: 'sl-test-gone2', flow: 'ticket' }, dir);
    const res = run(['save', '--json']);
    expect(res.status, res.stderr).toBe(1);
    expect(res.stderr).toContain('session: sl-test-gone2');
    expect(JSON.parse(res.stdout)).toMatchObject({ outcome: 'failed', sessions: [{ session: 'sl-test-gone2', status: 'not-running' }] });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('SITELOOPER_SESSION beats the current session and prints no note', () => {
    writeCurrentSession({ session: 'sl-test-cur' }, dir);
    const res = run(['stop'], dir, { SITELOOPER_SESSION: 'sl-test-env' });
    expect(res.stdout).toContain('not running: sl-test-env');
    expect(res.stderr).not.toContain('session:');
    expect(readCurrentSession(dir)?.session).toBe('sl-test-cur');
  });
});
