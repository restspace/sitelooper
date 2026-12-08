/**
 * The five-line scaffold over the flow module's `flow` fixture, run the way a
 * user runs it: `playwright test` over the two files, with NO input set.
 *
 * A one-step flow on the ticket fixture (test/fixture/tickets-server.mjs)
 * with one run var, `name`, typed as the ticket's title. Compiled in both
 * styles; for each:
 *  - with NAME unset the run still passes, on a fresh alphanumeric value
 *    (freshVar), and the app holds a ticket of that name;
 *  - with NAME set it is used as given; set to only whitespace, the run fails
 *    validation naming NAME, before the browser goes anywhere;
 *  - the recorded viewport beats the project config's, a `test.use` in the
 *    spec beats both, and (runtime) the drift attachment is on the report.
 * A spec scaffolded by 0.8 runs over the same runtime module.
 *
 * Runtime runs both as the split set compile writes and as a 0.8 single file.
 *
 * Browser-gated: BP_BROWSER_TESTS=1 npx vitest run test/spec-fixture.browser.test.ts --pool=forks --poolOptions.forks.maxForks=1
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { emitFlowFile, emitSpecFile } from '../src/spec/emit.js';
import { emitReadableFlowFile } from '../src/spec/emit-readable.js';
import { resolvePlaywrightTest } from '../src/spec/check.js';
import { writeFlowSet } from '../src/spec/flow-set.js';
import { liftFlowFile } from '../src/spec/lift.js';
import { reloadStaged, stageRepair } from '../src/spec/repair.js';
import type { SpecFlow } from '../src/spec/ir.js';
import { scaffold08 } from './fixture/scaffold-08.js';

const enabled = process.env.BP_BROWSER_TESTS === '1';
const d = enabled ? describe : describe.skip;

d('the flow fixture under plain Playwright', () => {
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

  // Asked from a child process: this one's event loop is blocked while Playwright runs.
  const ask = (pathname: string, method = 'GET'): string =>
    spawnSync(process.execPath, ['-e', `fetch(${JSON.stringify(origin + pathname)}, { method: ${JSON.stringify(method)} }).then((r) => r.text()).then((t) => process.stdout.write(t))`], { encoding: 'utf8' }).stdout;
  const tickets = (): string[] => JSON.parse(ask('/state')).tickets;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.resolve('test/.spec-fixture-'));
    ask('/reset', 'POST');
  });
  afterEach(() => {
    expect(path.dirname(dir)).toBe(path.resolve('test'));
    expect(path.basename(dir)).toMatch(/^\.spec-fixture-/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const flow = (): SpecFlow => ({
    version: 1, name: 'tickets', origin, startUrl: `${origin}/`, vars: ['name'],
    browser: { viewport: { width: 1111, height: 777 } },
    steps: [{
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
    }],
  });

  /** `runtime` is the split layout compile writes (flow + data + shared runtime); `runtime-single` the 0.8 one-file layout. */
  const write = (style: 'runtime' | 'runtime-single' | 'readable', spec: string = emitSpecFile(flow())) => {
    const flowFile = path.join(dir, 'tickets.flow.ts');
    if (style === 'runtime') {
      writeFlowSet(flowFile, emitFlowFile(flow(), { tier: 'plain' }).files);
      expect(fs.existsSync(path.join(dir, 'tickets.flow.data.ts'))).toBe(true);
      expect(fs.readFileSync(flowFile, 'utf8')).toContain('export { flowTest as test, expect };');
    } else {
      const source = style === 'runtime-single' ? emitFlowFile(flow(), { tier: 'plain' }).source : emitReadableFlowFile(flow(), { compilerVersion: 'test', bundleRelPath: null }).source;
      fs.writeFileSync(flowFile, source);
    }
    fs.writeFileSync(path.join(dir, 'tickets.spec.ts'), spec);
  };

  /** `playwright test` in the directory, with a config of the project's own (a viewport the recording overrides). */
  const playwright = (env: Record<string, string | undefined>) => {
    fs.writeFileSync(path.join(dir, 'playwright.config.mjs'), `export default ${JSON.stringify({ testDir: '.', retries: 0, workers: 1, use: { headless: true, viewport: { width: 640, height: 480 } } })};\n`);
    const report = path.join(dir, 'report.json');
    const childEnv: NodeJS.ProcessEnv = { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: report };
    for (const k of ['NAME', 'SITELOOPER_TARGET_URL']) delete childEnv[k];
    for (const [k, v] of Object.entries(env)) if (v !== undefined) childEnv[k] = v;
    const cli = resolvePlaywrightTest(dir)!.cli!;
    const run = spawnSync(process.execPath, [cli, 'test', '--config', path.join(dir, 'playwright.config.mjs'), '--reporter=json'], { cwd: dir, env: childEnv, encoding: 'utf8', timeout: 240_000 });
    const json = fs.existsSync(report) ? fs.readFileSync(report, 'utf8') : '';
    return { status: run.status, output: `${run.stdout}${run.stderr}`, json };
  };

  /** The scaffold plus what this test checks: the viewport the page got. */
  const withViewportCheck = (width: number, height: number, use = '') =>
    emitSpecFile(flow())
      .replace("import { test, expect } from './tickets.flow';", `import { test, expect } from './tickets.flow';\n${use}`)
      .replace('async ({ flow })', 'async ({ flow, page })')
      .replace('  // Your assertions.', `  expect(page.viewportSize()).toEqual({ width: ${width}, height: ${height} });\n  void outputs;\n  // Your assertions.`);

  for (const style of ['runtime', 'runtime-single', 'readable'] as const) {
    it(`${style}: the scaffold passes with no input set, on a fresh alphanumeric value, in the recorded viewport`, () => {
      write(style, withViewportCheck(1111, 777));
      const r = playwright({});
      expect(r.output).not.toContain('missing required flow input');
      expect(r.status, r.output).toBe(0);
      const made = tickets();
      expect(made).toHaveLength(1);
      expect(made[0]).toMatch(/^ci[a-z0-9]{10,}$/);
      if (style !== 'readable') expect(r.json).toContain('"name": "sitelooper-drift"');
    }, 300_000);

    it(`${style}: an input set in the environment is used; one of only whitespace fails validation`, () => {
      write(style);
      const given = playwright({ NAME: 'T-given' });
      expect(given.status, given.output).toBe(0);
      expect(tickets()).toEqual(['T-given']);
      const blank = playwright({ NAME: '   ' });
      expect(blank.status).not.toBe(0);
      expect(blank.output + blank.json).toContain('missing required flow input: NAME');
      expect(tickets()).toEqual(['T-given']);
    }, 300_000);
  }

  // 'repaired': the runtime set re-emitted from a repair candidate (lift, stageRepair, reloadStaged), as `sitelooper repair` stages it
  for (const style of ['runtime', 'readable', 'repaired'] as const) {
    it(`${style}: with declared outputs, flow.run() returns them by name, the rest under observed, credentials scrubbed`, () => {
      const read = (label: string, selector: string) => ({ tool: 'read', args: { what: 'text', target: selector }, label, locators: { target: [{ kind: 'css', selector }] } });
      const spec = flow();
      spec.steps[0].outputs = ['heading', 'title', 'api_key'];
      spec.steps[0].declaredOutputs = ['heading'];
      spec.steps[0].segments[0].steps.push(read('heading', 'h1') as never, read('title', 'li a') as never, read('api_key', 'h1') as never);
      const flowFile = path.join(dir, 'tickets.flow.ts');
      if (style === 'runtime') writeFlowSet(flowFile, emitFlowFile(spec, { tier: 'plain' }).files);
      else if (style === 'repaired') {
        const lifted = liftFlowFile(emitFlowFile(spec, { tier: 'plain' }).source).spec;
        const candidate = reloadStaged(stageRepair(lifted, path.join(dir, 'repair'))).spec;
        writeFlowSet(flowFile, emitFlowFile(candidate, { tier: 'plain' }).files);
      }
      else fs.writeFileSync(flowFile, emitReadableFlowFile(spec, { compilerVersion: 'test', bundleRelPath: null }).source);
      fs.writeFileSync(path.join(dir, 'tickets.spec.ts'), emitSpecFile(spec).replace('  // Your assertions.', [
        "  expect(outputs.heading).toBe('Tickets');",
        "  expect(outputs.observed['01-create.title']).toBe('T-out');",
        "  expect(Object.keys(outputs.observed).some((k) => k.endsWith('api_key'))).toBe(false);",
        ...(style !== 'readable' ? ['  expect(Array.isArray(flow.drift) && Array.isArray(flow.warnings) && Array.isArray(flow.echoed)).toBe(true);'] : []),
        '  // Your assertions.',
      ].join('\n')));
      const r = playwright({ NAME: 'T-out' });
      expect(r.status, r.output).toBe(0);
      expect(tickets()).toEqual(['T-out']);
    }, 300_000);
  }

  it('a test.use in the spec overrides the recorded viewport', () => {
    write('runtime', withViewportCheck(900, 650, 'test.use({ viewport: { width: 900, height: 650 } });'));
    const r = playwright({});
    expect(r.status, r.output).toBe(0);
    expect(tickets()).toHaveLength(1);
  }, 300_000);

  it('a spec scaffolded by 0.8 still runs over the new runtime module', () => {
    write('runtime', scaffold08('tickets', "{ name: process.env['NAME'] ?? '' }"));
    const r = playwright({ NAME: 'T-08' });
    expect(r.status, r.output).toBe(0);
    expect(tickets()).toEqual(['T-08']);
  }, 300_000);
});
