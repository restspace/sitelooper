/**
 * The generated flow module's Playwright face, shared by both styles
 * (runtime emit.ts, readable emit-readable.ts and its --standalone form).
 *
 * A flow module exports, at its end, a Playwright `test` extended with a
 * `flow` fixture and re-exports `expect`, so the user's spec is five lines:
 *
 *   import { test, expect } from './ticket.flow';
 *   test('ticket', async ({ flow }) => {
 *     const outputs = await flow.run();
 *   });
 *
 * The fixture does what the 0.8 scaffold spelled out: the test budget
 * (BUDGET_MS), the recorded browser (RECORDED_USE, as fixture defaults a
 * `test.use` in the spec still overrides), the run record and the
 * `sitelooper-drift` attachment after the test. Inputs come from the
 * environment, and one that is unset gets a fresh value (freshVar), so a
 * fresh scaffold runs under `npx playwright test` with nothing set. The
 * block is self-contained and sits after everything else in the module,
 * so the module's other exports (runFlow, createFlowRun, steps, ...) are
 * unchanged and a spec scaffolded by 0.8 keeps working.
 *
 * Pure: the same input gives byte-identical source.
 */

/** A single-quoted JS string literal. */
function quote(text: string): string {
  return `'${String(text).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r/g, '\\r').replace(/\n/g, '\\n')}'`;
}

const IDENT = /^[A-Za-z_$][\w$]*$/;
/** An object key: bare when it can be. */
const key = (name: string) => (IDENT.test(name) ? name : quote(name));
/** `obj.name`, or `obj['9-name']`. */
const member = (obj: string, name: string) => (IDENT.test(name) ? `${obj}.${name}` : `${obj}[${quote(name)}]`);

/** The env var a run var is read from (check.ts envName: readiness and check set it). */
export function fixtureEnvName(name: string): string {
  return name.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
}

export interface FixtureEmitOptions {
  /** The flow's run vars, in order. */
  vars: readonly string[];
  /** RECORDED_USE's keys: each becomes a fixture default a spec's `test.use` overrides. */
  useKeys: readonly string[];
  /**
   * The module keeps a run record (createFlowRun, FlowRun with drift/warnings/echoed):
   * every generated file. A `--standalone` readable file has none, so its fixture
   * exposes no drift and attaches nothing.
   */
  runRecord: boolean;
}

/**
 * The block appended to a flow module. Needs, from the module above it:
 * `test` and `expect` imported from @playwright/test, `Vars`, `Outputs`,
 * `RunOptions`, `runFlow`, `steps`, `BUDGET_MS`, `RECORDED_USE`, the
 * `process` declaration, and with a run record `createFlowRun`.
 */
export function flowFixtureLines(o: FixtureEmitOptions): string[] {
  const fields = o.vars.map((v) => `${key(v)}: ${member('process.env', fixtureEnvName(v))} || freshVar(${quote(v)})`);
  return [
    "/** A fresh value for an input whose env var is unset: 'ci', the time and a random suffix, letters and digits only. */",
    'export function freshVar(_name: string): string {',
    "  return 'ci' + Date.now().toString(36) + Math.floor(Math.random() * 36 ** 4).toString(36).padStart(4, '0');",
    '}',
    '',
    `/** The flow's inputs from the environment${o.vars.length ? ` (${o.vars.map((v) => `${fixtureEnvName(v)} for ${v}`).join(', ')})` : ''}: unset or empty gets freshVar; whitespace still fails. */`,
    'export function varsFromEnv(): Vars {',
    `  return { ${fields.join(', ')} }${fields.length ? '' : ' as Vars'};`,
    '}',
    '',
    "/** What a test gets as `flow` from this file's `test`. */",
    'export interface FlowFixture {',
    `  /** Runs every step on the test's page and returns what they published. Inputs default to varsFromEnv()${o.runRecord ? ', the start url to SITELOOPER_TARGET_URL' : ''}. */`,
    "  run(vars?: Partial<Vars>, options?: Omit<RunOptions, 'run'>): Promise<Outputs>;",
    ...(o.runRecord
      ? [
          "  /** The latest run's drift lines (attached to the test as sitelooper-drift), its warnings, and the outputs that only echo what it typed. */",
          '  readonly drift: string[];',
          '  readonly warnings: string[];',
          '  readonly echoed: string[];',
        ]
      : []),
    '  readonly steps: typeof steps;',
    '}',
    '',
    '/** `test` with a `flow` fixture: the recorded browser as defaults a `test.use` overrides, and BUDGET_MS as the timeout. */',
    'const flowTest = test.extend<{ flow: FlowFixture }>({',
    ...o.useKeys.map((k) => `  ${key(k)}: ${member('RECORDED_USE', k)},`),
    '  flow: async ({ page }, use, testInfo) => {',
    '    testInfo.setTimeout(BUDGET_MS);',
    ...(o.runRecord
      ? [
          '    const run = createFlowRun();',
          '    await use({',
          '      run: (vars = {}, options = {}) =>',
          '        runFlow(page, { ...varsFromEnv(), ...vars } as Vars, { startUrl: process.env.SITELOOPER_TARGET_URL, ...options, run }),',
          '      get drift() { return run.drift; },',
          '      get warnings() { return run.warnings; },',
          '      get echoed() { return run.echoed; },',
          '      steps,',
          '    });',
          "    await testInfo.attach('sitelooper-drift', { body: run.drift.join('\\n'), contentType: 'text/plain' });",
        ]
      : [
          '    await use({ run: (vars = {}, options = {}) => runFlow(page, { ...varsFromEnv(), ...vars } as Vars, options), steps });',
        ]),
    '  },',
    '});',
    'export { flowTest as test, expect };',
  ];
}

/**
 * The user's half (`<name>.spec.ts`), both styles: written once and never
 * rewritten, so it is deliberately thin. Everything the tool regenerates
 * lives in the flow module it imports.
 */
export function flowSpecScaffold(testName: string, flowModule: string): string {
  return [
    `import { test, expect } from ${quote(`./${flowModule}`)};`,
    '',
    `test(${quote(testName)}, async ({ flow }) => {`,
    '  const outputs = await flow.run();',
    '  // Your assertions. This file is yours: sitelooper never rewrites it.',
    '});',
    '',
  ].join('\n');
}
