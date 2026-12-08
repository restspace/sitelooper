/**
 * A re-record replays the flow with the step unpinned (cli.ts rerecordFlow:
 * unpinStep, stageRerecordInput, daemon `run`). A step recorded with
 * `do --output` keeps its declared keys through that, and the daemon's
 * recovery of it is held to them like `do --output`: told the keys, asked once,
 * and the step fails rather than drop one.
 *
 *   BP_BROWSER_TESTS=1 npx vitest run test/rerecord-declared.browser.test.ts
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatMessage, Completion, Provider, ToolDef } from '../src/agent/llm.js';
import type { Flow } from '../src/skills/flow.js';
import { unpinStep } from '../src/spec/rerecord.js';

const enabled = process.env.BP_BROWSER_TESTS === '1';
const d = enabled ? describe : describe.skip;

type Call = { name: string; args: Record<string, unknown> };
function scripted() {
  const queue: Call[][] = [];
  const seen: string[] = [];
  let calls = 0;
  const provider: Provider = {
    model: 'stub',
    async complete(m: ChatMessage[], _t: ToolDef[]): Promise<Completion> {
      calls++;
      seen.push(JSON.stringify(m));
      const turn = queue.shift();
      if (!turn) throw new Error('the scripted model was called with nothing scripted');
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
  return { provider, seen, script: (...turns: Call[][]) => void queue.push(...turns) };
}

const TICKETS = `<!doctype html><title>Tickets</title><h1>Tickets</h1>
<form id="new"><input id="subject" aria-label="Subject"><button id="create">Create ticket</button></form>
<p>Last ticket: <output id="ref" aria-label="Ticket reference"></output></p>
<script>let n = 100; document.getElementById('new').addEventListener('submit', (e) => { e.preventDefault();
document.getElementById('ref').textContent = 'T-' + (++n); document.getElementById('subject').value = ''; });</script>`;

d('re-recording a step recorded with do --output', () => {
  let home: string;
  let server: http.Server;
  let origin: string;
  const previous: Record<string, string | undefined> = {};
  let daemon: any;
  const model = scripted();

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-rerecord-declared-'));
    for (const k of ['SITELOOPER_HOME', 'SITELOOPER_SKILLS_DIR', 'SITELOOPER_FLOWS_DIR', 'SITELOOPER_COMPONENTS_FILE']) previous[k] = process.env[k];
    process.env.SITELOOPER_HOME = home;
    process.env.SITELOOPER_SKILLS_DIR = path.join(home, 'skills');
    process.env.SITELOOPER_FLOWS_DIR = path.join(home, 'flows');
    process.env.SITELOOPER_COMPONENTS_FILE = path.join(home, 'components.json');
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(TICKETS);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { Daemon } = await import('../src/daemon/server.js');
    daemon = new Daemon({ session: 'rerecord-declared', learn: true }) as any;
    daemon.provider = () => model.provider;
    daemon.fallbackProvider = () => null;
    daemon.recoveryProvider = () => model.provider;
    daemon.systemOne = () => null;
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

  /** The flow file a re-record of 01-create runs: the step unpinned, its declared key kept. */
  const stagedFlow = (name: string): string => {
    const recorded: Flow = {
      name, origin, startUrl: `${origin}/`, vars: [],
      provenance: { session: 's', created: '2026-12-08T00:00:00Z' },
      steps: [{ id: '01-create', instruction: "create a ticket with subject 'printer jam' and report its reference", skill: 's_gone00', outputs: ['ticket_ref'], declaredOutputs: ['ticket_ref'], recorded: { ticket_ref: 'T-101' } }],
    };
    const file = path.join(home, `${name}.json`);
    fs.writeFileSync(file, JSON.stringify(unpinStep(recorded, '01-create'), null, 2));
    return file;
  };
  let id = 0;
  const run = (file: string): Promise<any> => daemon.execute({ id: ++id, command: 'run', args: { name: file, escalate: false } }, () => {});
  const create: Call[][] = [
    [{ name: 'fill', args: { target: '#subject', value: 'printer jam' } }],
    [{ name: 'click', args: { target: '#create' } }],
  ];

  it('the recovery is told the declared key and fails the step when the report still leaves it out', { timeout: 180_000 }, async () => {
    const file = stagedFlow('declared-missing');
    const before = model.seen.length;
    model.script(
      ...create,
      [{ name: 'report', args: { status: 'success', summary: 'Created the ticket.', evidence: { values: { reference: 'T-101' } } } }],
      [{ name: 'report', args: { status: 'success', summary: 'Created the ticket.', evidence: { values: { reference: 'T-101' } } } }],
    );
    const res = await run(file);
    const step = res.steps.find((s: any) => s.id === '01-create');
    expect(step.status, JSON.stringify(step)).not.toBe('success');
    expect(step.summary).toContain('declared output ticket_ref was not reported');
    expect(model.seen.slice(before).some((m) => m.includes('[outputs] Report these values in evidence.values under exactly these keys: ticket_ref'))).toBe(true);
    // the step keeps its declaration on disk for the next attempt
    expect((JSON.parse(fs.readFileSync(file, 'utf8')) as Flow).steps[0].declaredOutputs).toEqual(['ticket_ref']);
  });

  it('a recovery that reports the declared key passes and publishes it under that name', { timeout: 180_000 }, async () => {
    const file = stagedFlow('declared-given');
    model.script(
      ...create,
      [{ name: 'read', args: { target: '#ref', label: 'ticket_ref' } }],
      [{ name: 'report', args: { status: 'success', summary: 'Created the ticket.', evidence: { values: { ticket_ref: 'T-102' } } } }],
    );
    const res = await run(file);
    const step = res.steps.find((s: any) => s.id === '01-create');
    expect(step.status, JSON.stringify(step)).toBe('success');
    expect(step.values.ticket_ref).toBe('T-102');
    expect((JSON.parse(fs.readFileSync(file, 'utf8')) as Flow).steps[0].declaredOutputs).toEqual(['ticket_ref']);
  });
});
