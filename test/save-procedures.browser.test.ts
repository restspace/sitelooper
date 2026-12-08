/**
 * The coordinator's live smoke, model-free: a learn session signs in, creates a
 * ticket (`do --output ticket_ref`), asserts the list, and `stop --save-flow`.
 * Every procedure the flow pins must be in the user store afterwards (what
 * `procedures list` shows), not only in the exported bundle.
 *
 *   BP_BROWSER_TESTS=1 npx vitest run test/save-procedures.browser.test.ts
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatMessage, Completion, Provider, ToolDef } from '../src/agent/llm.js';
import type { Flow } from '../src/skills/flow.js';

const enabled = process.env.BP_BROWSER_TESTS === '1';
const d = enabled ? describe : describe.skip;

type Call = { name: string; args: Record<string, unknown> };
function scripted() {
  const queue: Call[][] = [];
  let calls = 0;
  const provider: Provider = {
    model: 'stub',
    async complete(_m: ChatMessage[], _t: ToolDef[]): Promise<Completion> {
      calls++;
      const turn = queue.shift();
      if (!turn) throw new Error('the scripted model was called with nothing scripted; last: ' + JSON.stringify(_m.slice(-2)).slice(0, 1500));
      const tc = turn.map((c, j) => ({ id: `c${calls}-${j}`, name: c.name, args: c.args, rawArgs: JSON.stringify(c.args) }));
      return {
        text: null,
        toolCalls: tc,
        assistantMessage: { role: 'assistant', content: null, tool_calls: tc.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.rawArgs } })) },
        usage: { promptTokens: 10, completionTokens: 1, cachedTokens: 0 },
        served: null,
      };
    },
  };
  return { provider, script: (...turns: Call[][]) => void queue.push(...turns) };
}

const LOGIN = `<!doctype html><title>Sign in</title><h1>Sign in</h1>
<form method="get" action="/tickets"><input id="user" name="user" aria-label="Username"><input id="pass" type="password" aria-label="Password"><button id="signin">Sign in</button></form>`;
const TICKETS = `<!doctype html><title>Tickets</title><h1>Tickets</h1>
<form id="new"><input id="subject" aria-label="Subject"><button id="create">Create ticket</button></form>
<p>Last ticket: <output id="ref" aria-label="Ticket reference"></output></p><ul id="list" aria-label="Tickets"></ul>
<script>let n = 100; document.getElementById('new').addEventListener('submit', (e) => { e.preventDefault();
const li = document.createElement('li'); li.className = 'ticket'; const ref = 'T-' + (++n);
li.textContent = ref + ' ' + document.getElementById('subject').value; document.getElementById('list').appendChild(li);
document.getElementById('ref').textContent = ref; document.getElementById('subject').value = ''; });</script>`;

d('save keeps every pinned procedure in the user store', () => {
  let home: string;
  let server: http.Server;
  let origin: string;
  const previous: Record<string, string | undefined> = {};
  let daemon: any;

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-save-procs-'));
    for (const k of ['SITELOOPER_HOME', 'SITELOOPER_SKILLS_DIR', 'SITELOOPER_FLOWS_DIR', 'SITELOOPER_COMPONENTS_FILE', 'APP_PASSWORD']) previous[k] = process.env[k];
    process.env.SITELOOPER_HOME = home;
    process.env.SITELOOPER_SKILLS_DIR = path.join(home, 'skills');
    process.env.SITELOOPER_FLOWS_DIR = path.join(home, 'flows');
    process.env.SITELOOPER_COMPONENTS_FILE = path.join(home, 'components.json');
    process.env.APP_PASSWORD = 'pw-secret-1';
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(req.url?.startsWith('/tickets') ? TICKETS : LOGIN);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    await daemon?.execute({ id: 999, command: 'stop', args: {} }, () => {}).catch(() => {});
    await new Promise((resolve) => server?.close(resolve));
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }, 60_000);

  it('sign in, create with a declared output, assert, save: all three procedures are listed', { timeout: 180_000 }, async () => {
    const { Daemon } = await import('../src/daemon/server.js');
    const { SkillStore } = await import('../src/skills/store.js');
    daemon = new Daemon({ session: 'save-procs', learn: true }) as any;
    const model = scripted();
    daemon.provider = () => model.provider;
    daemon.fallbackProvider = () => null;
    daemon.recoveryProvider = () => model.provider;
    daemon.systemOne = () => null;
    let id = 0;
    const progress: string[] = [];
    const send = (command: string, args: Record<string, unknown> = {}): Promise<any> => daemon.execute({ id: ++id, command, args }, (m: string) => progress.push(m));

    await send('var', { name: 'runid', value: 'k7' });
    await send('open', { url: `${origin}/login` });
    model.script(
      [{ name: 'fill', args: { target: '#user', value: 'admin' } }],
      [{ name: 'fill', args: { target: '#pass', value: '{{env:APP_PASSWORD}}' } }],
      [{ name: 'click', args: { target: '#signin' } }],
      [{ name: 'report', args: { status: 'success', summary: 'Signed in; the ticket list shows.' } }],
    );
    const signin = await send('do', { instruction: "sign in as 'admin' with password {{env:APP_PASSWORD}}", escalate: false });
    expect(signin.report.status, JSON.stringify(signin.report)).toBe('success');

    model.script(
      [{ name: 'fill', args: { target: '#subject', value: 'k7 printer jam' } }],
      [{ name: 'click', args: { target: '#create' } }],
      [{ name: 'read', args: { target: '#ref', label: 'ticket_ref' } }],
      [{ name: 'report', args: { status: 'success', summary: 'Created the ticket.', evidence: { values: { ticket_ref: 'T-101' } } } }],
    );
    const create = await send('do', { instruction: "create a ticket with subject 'k7 printer jam'", outputs: ['ticket_ref'], escalate: false });
    expect(create.report.status, JSON.stringify(create.report)).toBe('success');

    model.script(
      [{ name: 'wait_for', args: { target: '#list li', state: 'text_equals', text: 'T-101 k7 printer jam' } }],
      [{ name: 'report', args: { status: 'success', summary: 'The list shows it.' } }],
    );
    const shown = await send('assert', { instruction: "the ticket list shows 'T-101 k7 printer jam'", escalate: false });
    expect(shown.report.status).toBe('success');

    const learnedDuring = new SkillStore().all().map((s) => s.id).sort();
    const stopped = await send('stop', { saveFlow: 'ticket' });
    daemon = null;
    expect(stopped.flow.error).toBeUndefined();
    const flow = JSON.parse(fs.readFileSync(stopped.flow.path, 'utf8')) as Flow;
    const pinned = flow.steps.map((s) => s.skill).filter(Boolean) as string[];
    const after = new SkillStore().all();
    expect(pinned).toHaveLength(3);
    expect(learnedDuring).toEqual([...pinned].sort());
    for (const p of pinned) expect(after.map((s) => s.id)).toContain(p);

    // The CLI half of `save` inside a project: the bundle carries the same three,
    // the user store keeps them, and a compile from the bundle finds them all.
    const { exportSavedFlow } = await import('../src/cli/record.js');
    const { recordedSpec } = await import('../src/spec/index.js');
    const root = path.join(home, 'project');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'sitelooper.config.json'), '{}');
    const exported = exportSavedFlow({ name: 'ticket', flowPath: stopped.flow.path, cwd: root })!;
    expect(exported.missingSkills).toEqual([]);
    const bundled = JSON.parse(fs.readFileSync(exported.file, 'utf8')) as { skills: { id: string }[] };
    expect(bundled.skills.map((s) => s.id).sort()).toEqual([...pinned].sort());
    expect(new SkillStore().all().map((s) => s.id).sort()).toEqual([...pinned].sort());
    const built = recordedSpec('ticket', { bundleDir: path.join(root, '.sitelooper', 'flows') });
    expect(built.bundleFile).toBe(exported.file);
    expect(built.diagnostics.filter((x) => x.code === 'missing-skill')).toEqual([]);
  });
});
