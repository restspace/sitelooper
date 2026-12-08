/**
 * `record` -> implicit-session commands -> `save`, through the built CLI and a
 * real spawned daemon and browser, with no model: `record` starts the session
 * named after the flow (learning on), opens the page and makes it current;
 * `peek` and `open` with no --session reach it and say so on stderr; a
 * launch-only flag given to it warns (stderr and --json `warnings`); `save`
 * stops it and clears the current session. A session that ran no instruction
 * has nothing to export, so `save` reports the flow not saved (exit 1) and no
 * bundle is written: the export path itself is covered in cli-session.test.ts.
 *
 *   npm run build && BP_BROWSER_TESTS=1 npx vitest run test/record-save.browser.test.ts
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const enabled = process.env.BP_BROWSER_TESTS === '1';
const d = enabled ? describe : describe.skip;

d('record and save, end to end', () => {
  const cli = path.resolve('bin/sitelooper.js');
  const session = `rs${process.pid}`;
  let dir: string;
  let root: string;
  let server: http.Server;
  let url: string;
  // Asynchronous: the page server lives in this process, so a synchronous
  // spawn would block it from answering the daemon's browser.
  const run = (args: string[]) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [cli, ...args], {
        cwd: root,
        env: { ...process.env, SITELOOPER_HOME: path.join(dir, 'home'), SITELOOPER_SESSION: '' },
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => (stdout += c));
      child.stderr.on('data', (c) => (stderr += c));
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-record-save-'));
    root = path.join(dir, 'project');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'sitelooper.config.json'), JSON.stringify({ fixtureIsolation: true }));
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>Tickets</title><h1>Tickets</h1><button>New ticket</button>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  afterAll(async () => {
    await run(['stop', '--session', session]);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  });

  it('records into its own current session, reaches it implicitly, warns on a launch-only flag, and save clears it', { timeout: 180_000 }, async () => {
    const current = path.join(root, '.sitelooper', 'current-session');

    const rec = await run(['record', 'ticket', url, '--session', session, '--json']);
    expect(rec.status, rec.stderr).toBe(0);
    expect(JSON.parse(rec.stdout)).toMatchObject({ session, flow: 'ticket', title: 'Tickets', stage: 'recording', outcome: 'started' });
    expect(JSON.parse(fs.readFileSync(current, 'utf8'))).toMatchObject({ session, flow: 'ticket' });

    const peek = await run(['peek']);
    expect(peek.status, peek.stderr).toBe(0);
    expect(peek.stderr).toContain(`session: ${session}`);
    expect(peek.stdout).toContain('New ticket');

    const open = await run(['open', url, '--headed', '--json']);
    expect(open.status, open.stderr).toBe(0);
    expect(open.stderr).toMatch(new RegExp(`warning: session "${session}" is already running headless; --headed applies only when a session starts`));
    const opened = JSON.parse(open.stdout);
    expect(opened.warnings).toHaveLength(1);
    expect(opened.warnings[0]).toContain('--headed');

    const save = await run(['save', '--json']);
    expect(save.stderr).toContain(`session: ${session}`);
    const saved = JSON.parse(save.stdout);
    expect(saved.sessions[0]).toMatchObject({ session, status: 'failed' });
    expect(saved.sessions[0].flow.error).toMatch(/nothing to export/);
    expect(save.status).toBe(1);
    expect(fs.existsSync(current)).toBe(false);
    expect(fs.existsSync(path.join(root, '.sitelooper', 'flows', 'ticket.json'))).toBe(false);
  });
});
