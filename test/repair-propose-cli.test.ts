/**
 * `repair` always proposes (0.9): the removed options are refused as invalid
 * usage (exit 5, JSON error code invalid-usage), and an unapplied proposal at
 * the default path is never overwritten. Runs the BUILT CLI (`npm run build`
 * first), no browser: every case here stops before a session starts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultProposalFile, sourceHash } from '../src/spec/proposal.js';

const cli = path.resolve('dist/cli.js');
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitelooper-repair-cli-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const run = (...args: string[]) => {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

describe.skipIf(!fs.existsSync(cli))('repair: always a proposal', () => {
  it.each([['--dry-run'], ['--out', 'other.flow.ts'], ['--no-check-spec']])('refuses %s with exit 5, naming --propose and repair apply', (...flag) => {
    fs.writeFileSync(path.join(dir, 't.flow.ts'), '// not a flow\n');
    const r = run('repair', 't.flow.ts', ...flag, '--json');
    expect(r.status).toBe(5);
    const doc = JSON.parse(r.stdout);
    expect(doc.outcome).toBe('invalid');
    expect(doc.error.code).toBe('invalid-usage');
    expect(doc.error.message).toContain(`repair ${flag[0]} was removed`);
    expect(doc.error.message).toContain('sitelooper repair apply <proposal.json>');
    expect(r.stderr).toMatch(/^[\x20-\x7e\r\n]*$/);
  }, 60_000);

  it('never overwrites an unapplied proposal at the default path', () => {
    const target = path.join(dir, 't.flow.ts');
    fs.writeFileSync(target, '// not a flow\n');
    const pending = defaultProposalFile(target);
    const body = JSON.stringify({ schemaVersion: 1, kind: 'sitelooper-repair', target, originalHash: sourceHash('// not a flow\n') });
    fs.writeFileSync(pending, body);
    const r = run('repair', 't.flow.ts');
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`an unapplied proposal for t.flow.ts is waiting at ${pending}`);
    expect(fs.readFileSync(pending, 'utf8')).toBe(body);
  }, 60_000);

  it('refuses a missing file name and a --propose without a file as invalid usage', () => {
    expect(run('repair').status).toBe(5);
    fs.writeFileSync(path.join(dir, 't.flow.ts'), '// not a flow\n');
    expect(run('repair', 't.flow.ts', '--propose').status).toBe(5);
  }, 60_000);
});
