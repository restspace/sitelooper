import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const cli = path.resolve('bin/sitelooper.js');
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-names-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function run(args: string[], env: Record<string, string> = {}) {
  const e: NodeJS.ProcessEnv = { ...process.env, SITELOOPER_HOME: path.join(dir, 'home'), ...env };
  delete e.SITELOOPER_SKILLS_DIR;
  delete e.SITELOOPER_PROCEDURES_DIR;
  Object.assign(e, env);
  return spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8', env: e, timeout: 30_000 });
}

describe('CLI names and exit code 5', () => {
  it('procedures and the hidden skills alias read the SITELOOPER_PROCEDURES_DIR store', () => {
    const store = path.join(dir, 'store');
    fs.mkdirSync(store);
    for (const name of ['procedures', 'skills']) {
      const res = run([name, 'list'], { SITELOOPER_PROCEDURES_DIR: store });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain(`store: ${store}`);
    }
  });

  it('prints procedure, not skill, in user-facing procedures output', () => {
    const res = run(['procedures', 'rm', 's_nope']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('no procedure s_nope');
    const usage = run(['procedures', 'show']);
    expect(usage.status).toBe(5);
    expect(usage.stderr).toContain('usage: procedures show <id>');
  });

  it('usage errors exit 5 with the invalid-usage JSON code; setup problems stay 2', () => {
    const res = run(['bogus', '--json']);
    expect(res.status).toBe(5);
    expect(JSON.parse(res.stdout)).toMatchObject({ outcome: 'invalid', error: { code: 'invalid-usage' } });
    expect(run(['do', '--nope']).status).toBe(5);
    expect(run(['debug', 'nothing']).status).toBe(5);
    expect(run(['verify']).status).toBe(5);
    expect(run(['check', path.join(dir, 'absent.flow.ts')]).status).toBe(5);
  }, 60_000); // spawns the CLI several times: slow under a loaded machine

  it('help <command>, <command> --help and an unknown topic', () => {
    const a = run(['help', 'verify']);
    const b = run(['verify', '--help']);
    expect(a.status).toBe(0);
    expect(a.stdout).toBe(b.stdout);
    expect(a.stdout).toContain('usage: sitelooper verify');
    expect(run(['help', 'nonesuch']).status).toBe(5);
    expect(run(['--help']).status).toBe(0);
  });
});
