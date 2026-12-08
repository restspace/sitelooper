/**
 * DX item 5b under real Playwright: a runtime flow written as its set
 * (`tickets.flow.ts`, `tickets.flow.data.ts`, `_sitelooper/runtime-<hash8>.ts`)
 * runs from the generated `tickets.spec.ts` in an ESM project
 * (`"type": "module"`) and in a CommonJS one, and in an isolated check, which
 * copies the set into its own workspace.
 *
 * Browser-gated (each check is a Playwright run):
 *   BP_BROWSER_TESTS=1 npx vitest run test/flow-split.browser.test.ts --pool=forks --poolOptions.forks.maxForks=1
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { emitFlowFile, emitSpecFile } from '../src/spec/emit.js';
import { writeFlowSet } from '../src/spec/flow-set.js';
import { runSpecCheck } from '../src/spec/check.js';
import type { SpecFlow, SpecStep } from '../src/spec/ir.js';

const enabled = process.env.BP_BROWSER_TESTS === '1';
const d = enabled ? describe : describe.skip;

d('a split runtime flow under plain Playwright', () => {
  let app: ChildProcess;
  let origin = '';
  let dir = '';

  beforeAll(async () => {
    app = spawn(process.execPath, [path.resolve('test/fixture/tickets-server.mjs')], { stdio: ['ignore', 'pipe', 'inherit'] });
    const port = await new Promise<number>((resolve, reject) => {
      app.stdout!.on('data', (chunk) => {
        const m = /listening (\d+)/.exec(String(chunk));
        if (m) resolve(Number(m[1]));
      });
      app.once('exit', (code) => reject(new Error(`ticket fixture exited ${code}`)));
    });
    origin = `http://127.0.0.1:${port}`;
  }, 30_000);
  afterAll(() => {
    app?.kill();
  });

  // Asked from a child process: this one's event loop is blocked while a check runs.
  const ask = (pathname: string, method = 'GET'): string =>
    spawnSync(process.execPath, ['-e', `fetch(${JSON.stringify(origin + pathname)}, { method: ${JSON.stringify(method)} }).then((r) => r.text()).then((t) => process.stdout.write(t))`], { encoding: 'utf8' }).stdout;
  const tickets = (): string[] => JSON.parse(ask('/state')).tickets;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.resolve('test/.flow-split-browser-'));
    ask('/reset', 'POST');
  });
  afterEach(() => {
    expect(path.dirname(dir)).toBe(path.resolve('test'));
    expect(path.basename(dir)).toMatch(/^\.flow-split-browser-/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const create = (): SpecStep => ({
    id: '01-create', instruction: 'create a ticket', params: { v1: '{{name}}' }, outputs: [],
    segments: [{
      id: 's_aaaaaa', template: 'create a ticket titled {{v1}}',
      params: { v1: { example: 'Widget A', usedIn: [1], known: true } },
      preconditions: { urlPattern: `${origin}/` },
      steps: [
        { tool: 'fill', args: { target: '@e1', value: '{{v1}}' }, locators: { target: [{ kind: 'role', role: 'textbox', name: 'Title' }] } },
        { tool: 'click', args: { target: '@e2' }, locators: { target: [{ kind: 'role', role: 'button', name: 'Save' }] }, expect: { addedContains: ['- link "{{v1}}"'] } },
      ],
    }],
  });

  /** The set and its scaffold in `<dir>/<project>`, whose package.json makes it ESM or CommonJS. */
  const project = (name: string, type: 'module' | 'commonjs'): string => {
    const root = path.join(dir, name);
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: `split-${name}`, private: true, type }));
    const flow: SpecFlow = { version: 1, name: 'tickets', origin, startUrl: `${origin}/`, vars: ['name'], steps: [create()] };
    const written = writeFlowSet(path.join(root, 'tickets.flow.ts'), emitFlowFile(flow, { tier: 'plain' }).files);
    fs.writeFileSync(path.join(root, 'tickets.spec.ts'), emitSpecFile(flow));
    expect(fs.existsSync(written.dataFile) && fs.existsSync(written.runtimeFile)).toBe(true);
    return written.flowFile;
  };

  it('runs in an ESM project, in place and isolated', () => {
    const flowFile = project('esm', 'module');
    const inPlace = runSpecCheck({ flowFile, vars: { name: 'E-1' } });
    expect(inPlace.error).toBeNull();
    expect(inPlace.passed).toBe(true);
    const isolated = runSpecCheck({ flowFile, vars: { name: 'E-2' }, isolated: true });
    expect(isolated.passed).toBe(true);
    expect(tickets()).toEqual(['E-1', 'E-2']);
  }, 300_000);

  it('runs in a CommonJS project', () => {
    const flowFile = project('cjs', 'commonjs');
    const result = runSpecCheck({ flowFile, vars: { name: 'C-1' } });
    expect(result.error).toBeNull();
    expect(result.passed).toBe(true);
    expect(tickets()).toEqual(['C-1']);
  }, 300_000);
});
