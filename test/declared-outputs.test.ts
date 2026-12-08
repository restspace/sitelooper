/**
 * Item 5c + 6a: declared outputs (`sitelooper do --output <key>`), credential
 * values that never become outputs, and runtime-style specs that resolve
 * recorded urls against the origin the run is on.
 *
 *   npx vitest run test/declared-outputs.test.ts --pool=forks --poolOptions.forks.maxForks=1
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChatMessage, Completion, Provider, ToolDef } from '../src/agent/llm.js';
import { runInstruction } from '../src/agent/loop.js';
import type { BrowserSession } from '../src/daemon/browser.js';
import type { RecordedEntry } from '../src/daemon/recorder.js';
import { SessionState } from '../src/daemon/state.js';
import { SessionDeclarations, declaredKeyProblem, isUsageError, missingDeclared, parseDeclaredOutputs } from '../src/shared/declared-outputs.js';
import { buildFlow, omittedWork, pruneUnsourcedOutputs, type Flow } from '../src/skills/flow.js';
import { withoutDeclaredRenames, type RelabelPlan } from '../src/skills/relabel.js';
import { SkillStore, type Skill, type SkillStep } from '../src/skills/store.js';
import { rebaseRecordedOrigin, relativeToOrigin } from '../src/spec/emit-origin.js';
import { emitFlowFile } from '../src/spec/emit.js';
import { RUNTIME_DIR } from '../src/spec/emit-split.js';
import { readFlowSource, writeFlowSet } from '../src/spec/flow-set.js';
import { liftFlowFile } from '../src/spec/lift.js';
import { reloadStaged, stageRepair } from '../src/spec/repair.js';
import { resolveRerecordInput, stageRerecordInput } from '../src/spec/rerecord-input.js';
import { insertOmittedStep, unpinStep } from '../src/spec/rerecord.js';
import { execFile } from 'node:child_process';
import { emitReadableFlowFile } from '../src/spec/emit-readable.js';
import { flowToSpec, type SpecFlow, type SpecStep } from '../src/spec/ir.js';
import { declaredOutputsOf, isCredentialOutput } from '../src/spec/outputs.js';

let tmpHome: string;
beforeAll(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-declared-'));
  process.env.SITELOOPER_HOME = tmpHome;
});
afterAll(() => {
  delete process.env.SITELOOPER_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('do --output: flag validation', () => {
  it('reads repeats and comma lists, in order', () => {
    expect(parseDeclaredOutputs(['do', 'x', '--output', 'ticket_ref', '--output', 'total,price_2'])).toEqual({ keys: ['ticket_ref', 'total', 'price_2'] });
    expect(parseDeclaredOutputs(['do', 'x'])).toEqual({ keys: [] });
  });

  it('refuses a malformed key, a repeat, a credential name and a missing value', () => {
    for (const bad of ['Ticket', '1ref', 'ticket-ref', 'ticket ref', '']) {
      expect(parseDeclaredOutputs(['--output', bad])).toMatchObject({ error: expect.stringContaining('is not a valid key') });
    }
    expect(parseDeclaredOutputs(['--output', 'a', '--output', 'b,a'])).toEqual({ error: '--output a is declared twice' });
    expect(parseDeclaredOutputs(['--output', 'admin_password'])).toMatchObject({ error: expect.stringContaining('names a credential') });
    expect(parseDeclaredOutputs(['--output'])).toMatchObject({ error: expect.stringContaining('needs a key') });
    expect(parseDeclaredOutputs(['--output', '--json'])).toMatchObject({ error: expect.stringContaining('needs a key') });
    expect(declaredKeyProblem('ticket_ref')).toBeNull();
  });

  it('counts a key reported empty as missing', () => {
    expect(missingDeclared(['a', 'b', 'c'], { a: 'x', b: '  ', d: 'y' })).toEqual(['b', 'c']);
    expect(missingDeclared(['a'], undefined)).toEqual(['a']);
  });
});

// --- the agent loop: report key enforcement -------------------------------------------------------

function scriptedProvider(script: Array<{ toolCalls: Completion['toolCalls'] }>, seen: ChatMessage[][] = []): Provider {
  let i = 0;
  return {
    model: 'stub',
    async complete(messages: ChatMessage[], _tools: ToolDef[]): Promise<Completion> {
      seen.push(structuredClone(messages));
      const toolCalls = script[Math.min(i++, script.length - 1)].toolCalls;
      return {
        text: null,
        toolCalls,
        assistantMessage: { role: 'assistant', content: null, tool_calls: toolCalls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.rawArgs } })) },
        usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0 },
        served: null,
      };
    },
  };
}
const report = (args: Record<string, unknown>, id = 'c1') => ({ id, name: 'report', args, rawArgs: JSON.stringify(args) });
const loopOpts = { maxTurns: 5, timeoutMs: 30_000, screenshotDir: os.tmpdir() };

/** A browser with a recorder, capturing what the instruction group is opened and closed with. */
function recordingBrowser() {
  const begun: Array<Record<string, unknown>> = [];
  const ended: Array<{ status: string; values: Record<string, string> }> = [];
  const browser = {
    dialogs: { drain: () => [] },
    script: {
      beginInstruction: (_text: string, ctx: Record<string, unknown>) => begun.push(ctx),
      endInstruction: (r: { status: string; values: Record<string, string> }) => ended.push(r),
      readsThisInstruction: () => [],
      readResultsThisInstruction: () => new Set<string>(),
    },
  } as unknown as BrowserSession;
  return { browser, begun, ended };
}

describe('do --output: the report must carry each declared key', () => {
  it('tells the model the keys, records them on the instruction, and accepts a report that carries them', async () => {
    const seen: ChatMessage[][] = [];
    const { browser, begun, ended } = recordingBrowser();
    const provider = scriptedProvider([{ toolCalls: [report({ status: 'success', summary: 'created', evidence: { values: { ticket_ref: 'RD-1', other: 'x' } } })] }], seen);
    const result = await runInstruction(provider, browser, new SessionState('t-decl-ok'), 'create a ticket', { ...loopOpts, declaredOutputs: ['ticket_ref'] });
    expect(result.report.status).toBe('success');
    expect(String(seen[0].find((m) => m.role === 'user')?.content)).toContain('[outputs] Report these values in evidence.values under exactly these keys: ticket_ref.');
    expect(begun[0].declaredOutputs).toEqual(['ticket_ref']);
    expect(ended[0]).toMatchObject({ status: 'success', values: { ticket_ref: 'RD-1' } });
  });

  it('holds a success that leaves a declared key out once, and accepts the retry that names it (keeping the rest)', async () => {
    const { browser, ended } = recordingBrowser();
    const seen: ChatMessage[][] = [];
    const provider = scriptedProvider(
      [
        { toolCalls: [report({ status: 'success', summary: 'created', evidence: { values: { ref: 'RD-1', title: 'T' } } })] },
        { toolCalls: [report({ status: 'success', summary: 'created', evidence: { values: { ticket_ref: 'RD-1' } } }, 'c2')] },
      ],
      seen,
    );
    const result = await runInstruction(provider, browser, new SessionState('t-decl-hold'), 'create a ticket', { ...loopOpts, declaredOutputs: ['ticket_ref'] });
    expect(result.report.status).toBe('success');
    expect(result.turns).toBe(2);
    expect(JSON.stringify(seen[1])).toContain('report held: the caller declared the output key ticket_ref');
    // The held report's values are kept (mergeReportValues: one name per value, the retry's winning).
    expect(ended[0].values).toEqual({ ticket_ref: 'RD-1', title: 'T' });
  });

  it('fails the instruction, naming the key, when the retry still leaves it out', async () => {
    const { browser, ended } = recordingBrowser();
    const provider = scriptedProvider([{ toolCalls: [report({ status: 'success', summary: 'created', evidence: { values: { ref: 'RD-1' } } })] }]);
    const result = await runInstruction(provider, browser, new SessionState('t-decl-fail'), 'create a ticket', { ...loopOpts, declaredOutputs: ['ticket_ref', 'ref'] });
    expect(result.report.status).toBe('failure');
    expect(result.report.summary).toMatch(/^declared output ticket_ref was not reported/);
    expect(ended[0].status).toBe('failure');
  });

  it('asks nothing of an instruction with no declarations', async () => {
    const seen: ChatMessage[][] = [];
    const { browser, begun } = recordingBrowser();
    const provider = scriptedProvider([{ toolCalls: [report({ status: 'success', summary: 'ok', evidence: { values: { ref: 'x' } } })] }], seen);
    const result = await runInstruction(provider, browser, new SessionState('t-decl-none'), 'open it', loopOpts);
    expect(result.report.status).toBe('success');
    expect(JSON.stringify(seen[0])).not.toContain('[outputs]');
    expect(begun[0].declaredOutputs).toBeUndefined();
  });
});

// --- recording: the flow step and the relabel pass ---------------------------------------------

const ORIGIN = 'http://127.0.0.1:4180';

describe('do --output: recorded on the flow step, never relabelled', () => {
  const entries = (): RecordedEntry[] => [
    { k: 'instruction', text: 'Create a ticket and report its reference.', url: `${ORIGIN}/`, declaredOutputs: ['ticket_ref'] },
    { k: 'report', status: 'success', summary: 'created RD-1015', values: { ticket_ref: 'RD-1015', h1: 'Ticket RD-1015' } },
    { k: 'instruction', text: 'Open ticket RD-1015.', url: `${ORIGIN}/#/tickets` },
    { k: 'report', status: 'success', summary: 'opened', values: { status: 'Open' } },
  ];

  it('stores declaredOutputs on the step that declared them, and on no other', () => {
    const flow = buildFlow(entries(), { name: 'f', origin: ORIGIN, startUrl: `${ORIGIN}/`, vars: {}, session: 's' })!;
    expect(flow.steps[0].declaredOutputs).toEqual(['ticket_ref']);
    expect(flow.steps[0].outputs).toEqual(['ticket_ref', 'h1']);
    expect(flow.steps[1].declaredOutputs).toBeUndefined();
    expect(flow.steps[1].instruction).toContain('{{01-');
  });

  it('export-time pruning never drops a declared output, even one no replay publishes', () => {
    const flow: Flow = {
      name: 'f',
      origin: ORIGIN,
      startUrl: `${ORIGIN}/`,
      vars: [],
      provenance: { session: 's', created: '2026-12-08T00:00:00Z' },
      steps: [
        { id: '01-create', instruction: 'create a ticket', skill: 's_create', outputs: ['ticket_ref', 'total'], declaredOutputs: ['ticket_ref'], recorded: { ticket_ref: 'RD-1', total: '125.00' } },
      ],
    };
    // the pinned procedure publishes neither value
    const { flow: pruned, dropped } = pruneUnsourcedOutputs(flow, () => []);
    expect(pruned.steps[0].outputs).toEqual(['ticket_ref']);
    expect(dropped).toEqual([{ stepId: '01-create', outputs: ['total'] }]);
  });

  it('drops a rename of a declared key, or onto one, and keeps the rest', () => {
    const plan: RelabelPlan = new Map([
      [1, { ticket_ref: 'reference', h1: 'ticket_ref_heading' }],
      [2, { status: 'ticket_status' }],
    ]);
    const { plan: kept, dropped } = withoutDeclaredRenames(plan, entries());
    expect(kept.get(1)).toEqual({ h1: 'ticket_ref_heading' });
    expect(kept.get(2)).toEqual({ status: 'ticket_status' });
    expect(dropped).toEqual(['i1.ticket_ref -> reference: declared output']);
    const onto = withoutDeclaredRenames(new Map([[1, { h1: 'ticket_ref' }]]), entries());
    expect(onto.plan.size).toBe(0);
  });
});

// --- compile: typing, credentials -------------------------------------------------------------

const readStep = (label: string, selector: string): SkillStep => ({ tool: 'read', args: { what: 'text', target: selector }, label, locators: { target: [{ kind: 'css', selector }] } }) as SkillStep;

function specWith(over: Partial<SpecStep>[] = [{}], flowOver: Partial<SpecFlow> = {}): SpecFlow {
  return {
    version: 1,
    name: 'tickets',
    origin: ORIGIN,
    startUrl: `${ORIGIN}/#/tickets`,
    vars: [],
    steps: over.map((o, i) => ({
      id: `0${i + 1}-create`,
      instruction: 'create a ticket',
      params: {},
      outputs: ['ticket_ref', 'title'],
      segments: [
        {
          id: `s_t${i + 1}`,
          template: 'create a ticket',
          params: {},
          preconditions: { urlPattern: `${ORIGIN}/#/tickets` },
          steps: [
            { tool: 'goto', args: { url: `${ORIGIN}/#/tickets/new` }, locators: {} } as SkillStep,
            readStep('ticket_ref', '#ref'),
            readStep('title', '#title'),
          ],
        },
      ],
      ...o,
    })),
    ...flowOver,
  };
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.resolve('test/.declared-outputs-'));
});
afterEach(() => {
  expect(path.dirname(dir)).toBe(path.resolve('test'));
  expect(path.basename(dir)).toMatch(/^\.declared-outputs-/);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Type-check a flow file and a consumer against it; returns the diagnostics. */
function typecheck(flowSource: string, consumer: string): string[] {
  const flow = path.join(dir, 'tickets.flow.ts');
  const user = path.join(dir, 'consumer.ts');
  fs.writeFileSync(flow, flowSource);
  fs.writeFileSync(user, consumer);
  const program = ts.createProgram([flow, user], {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, noEmit: true, skipLibCheck: true,
  });
  return ts.getPreEmitDiagnostics(program).map((d) => `${d.file ? path.basename(d.file.fileName) : ''}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
}

describe('compile: declared outputs type only the declared keys', () => {
  it('without declarations keeps the step-prefixed typing', () => {
    const { source } = emitFlowFile(specWith(), { tier: 'plain' });
    expect(source).toContain("export type OutputKey = '01-create.ticket_ref' | '01-create.title';");
    expect(source).toContain('export type Outputs = Partial<Record<OutputKey, string>>;');
    expect(source).not.toContain('StepOutputs');
    expect(source).not.toContain('observed: Record');
  });

  it('with declarations: Outputs carries the declared keys unprefixed and the rest under observed', () => {
    const spec = specWith([{ declaredOutputs: ['ticket_ref'] }]);
    const { source } = emitFlowFile(spec, { tier: 'plain' });
    expect(source).toContain("export type StepOutputKey = '01-create.ticket_ref' | '01-create.title';");
    expect(source).toContain("export type OutputKey = 'ticket_ref';");
    expect(source).toContain('export type Outputs = { ticket_ref?: string; observed: Record<string, string | undefined> };');
    expect(source).toContain("export const DECLARED_OUTPUTS = { ticket_ref: '01-create.ticket_ref' } as const;");
    expect(source).toContain('    return publicOutputs(run);');
    expect(source).toContain("async '01-create'(page: Page, p: Record<string, string>, outputs: StepOutputs, run: FlowRun = createFlowRun()): Promise<void> {");
    const errors = typecheck(
      source,
      `import { createFlowRun, publicOutputs, type Outputs } from './tickets.flow';
const run = createFlowRun();
run.outputs['01-create.ticket_ref'] = 'RD-1';
run.outputs['01-create.title'] = 'T';
const outputs: Outputs = publicOutputs(run);
const ref: string | undefined = outputs.ticket_ref;
const title: string | undefined = outputs.observed['01-create.title'];
// @ts-expect-error an undeclared value is not a typed output
void outputs.title;
// @ts-expect-error the step-prefixed name is not the public one
void outputs['01-create.ticket_ref'];
void ref; void title;
`,
    );
    expect(errors).toEqual([]);
  }, 60_000);

  it('publicOutputs maps the declared key from its step and leaves borrowed references out of observed', () => {
    const { source } = emitFlowFile(specWith([{ declaredOutputs: ['ticket_ref'] }]), { tier: 'plain' });
    const fn = /export function publicOutputs[\s\S]*?\n\}\n/.exec(source)![0];
    const js = ts.transpileModule(`const DECLARED_OUTPUTS = { ticket_ref: '01-create.ticket_ref' };\n${fn}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText.replace('export ', '');
    const publicOutputs = new Function(`${js}\nreturn publicOutputs;`)() as (run: unknown) => unknown;
    expect(publicOutputs({ outputs: { '01-create.ticket_ref': 'RD-1', '01-create.title': 'T', '01-create.url.p1': '15' }, referenceOnly: ['01-create.url.p1'] })).toEqual({
      ticket_ref: 'RD-1',
      observed: { '01-create.title': 'T' },
    });
  });

  it('the readable style types the declared keys the same way', () => {
    const spec = specWith([{ declaredOutputs: ['ticket_ref'] }]);
    const { source } = emitReadableFlowFile(spec, { compilerVersion: 'test', bundleRelPath: null });
    expect(source).toContain('export type StepOutputs = Record<string, string>;');
    expect(source).toContain('export type Outputs = { ticket_ref?: string; observed: Record<string, string | undefined> };');
    expect(source).toContain('const declared = { ticket_ref: \'01-create.ticket_ref\' };');
    expect(
      typecheck(source, "import { runFlow, type Outputs } from './tickets.flow';\nconst f: (o: Outputs) => string | undefined = (o) => o.ticket_ref ?? o.observed['01-create.title'];\nvoid runFlow; void f;\n"),
    ).toEqual([]);
    const plain = emitReadableFlowFile(specWith(), { compilerVersion: 'test', bundleRelPath: null }).source;
    expect(plain).toContain('export type Outputs = Record<string, string>;');
    expect(plain).not.toContain('observed');
  }, 60_000);

  it('declaredOutputsOf takes the first declaration of a key and skips credential names', () => {
    const spec = specWith([{ declaredOutputs: ['ticket_ref', 'api_key'] }, { declaredOutputs: ['ticket_ref', 'total'] }]);
    expect(declaredOutputsOf(spec)).toEqual([
      { key: 'ticket_ref', step: '01-create' },
      { key: 'total', step: '02-create' },
    ]);
  });
});

describe('compile: a credential never becomes an output', () => {
  const saved = process.env.BP_DECL_PASSWORD;
  beforeAll(() => {
    process.env.BP_DECL_PASSWORD = 'hunter2-secret';
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.BP_DECL_PASSWORD;
    else process.env.BP_DECL_PASSWORD = saved;
  });

  it('by key, and by value (a marker or a credential variable value)', () => {
    expect(isCredentialOutput('password')).toBe(true);
    expect(isCredentialOutput('01-signin.api_key')).toBe(true);
    expect(isCredentialOutput('session_token')).toBe(true);
    expect(isCredentialOutput('01-sign-in-with-password.user')).toBe(false);
    expect(isCredentialOutput('shown', '{{env:APP_PASSWORD}}')).toBe(true);
    expect(isCredentialOutput('code', '{{totp:APP_TOTP}}')).toBe(true);
    expect(isCredentialOutput('shown', 'hunter2-secret')).toBe(true);
    expect(isCredentialOutput('shown', 'Ticket RD-1')).toBe(false);
  });

  it('flowToSpec drops credential outputs from the step and its declarations', () => {
    const flow: Flow = {
      name: 'creds',
      origin: ORIGIN,
      startUrl: `${ORIGIN}/`,
      vars: [],
      provenance: { session: 's', created: '2026-12-08T00:00:00Z' },
      steps: [
        {
          id: '01-signin',
          instruction: "sign in with password '{{env:BP_DECL_PASSWORD}}'",
          outputs: ['password', 'user', 'echo', 'greeting'],
          declaredOutputs: ['user'],
          recorded: { password: 'x', user: 'ada', echo: 'hunter2-secret', greeting: 'Hello ada' },
        },
      ],
    };
    const { spec } = flowToSpec(flow, new SkillStore(path.join(dir, 'skills')));
    expect(spec.steps[0].outputs).toEqual(['user', 'greeting']);
    expect(spec.steps[0].declaredOutputs).toEqual(['user']);
  });

  it('the runtime file types no credential key and scrubs credentials before it publishes (SITELOOPER_SPEC_OUTPUTS too)', () => {
    const spec = specWith([{ outputs: ['ticket_ref', 'password'] }]);
    spec.steps[0].segments[0].steps.push(readStep('password', '#pw'));
    spec.steps[0].segments[0].steps.unshift({ tool: 'fill', args: { target: '#pw', value: '{{env:BP_DECL_PASSWORD}}' }, locators: { target: [{ kind: 'css', selector: '#pw' }] } } as SkillStep);
    const { source } = emitFlowFile(spec, { tier: 'plain' });
    // not a typed output (the step still publishes it internally; credentialFree removes it)
    expect(/export type OutputKey = .*;/.exec(source)![0]).toBe("export type OutputKey = '01-create.ticket_ref' | '01-create.title';");
    expect(source).toContain('function credentialFree(outputs: Record<string, string | undefined>, secrets: readonly (string | undefined)[]): void {');
    // after every step, before the finally publishes
    const scrub = source.indexOf('    credentialFree(run.outputs, [...requiredEnvNames.map((name) => process.env[name])]);');
    expect(scrub).toBeGreaterThan(-1);
    expect(scrub).toBeLessThan(source.indexOf('    await publishOutputs(run);'));
    // ...before the return value is built (it is evaluated before `finally` runs), and again in `finally`
    expect(scrub).toBeLessThan(source.indexOf('    return outputs;'));
    expect(source.indexOf('    credentialFree(run.outputs, [', scrub + 1)).toBeGreaterThan(source.indexOf('  } finally {', scrub));

    // ...and what it does: by key, and by value
    const fn = /const CREDENTIAL_OUTPUT_KEY = [\s\S]*?\nfunction credentialFree[\s\S]*?\n\}\n/.exec(source)![0];
    const js = ts.transpileModule(fn, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const credentialFree = new Function(`${js}\nreturn credentialFree;`)() as (outputs: Record<string, string>, secrets: (string | undefined)[]) => void;
    const run = { outputs: { '01-create.ticket_ref': 'RD-1', '01-create.password': 'x', '01-create.echo': 'hunter2-secret', '01-sign-in-with-password.user': 'ada' } };
    credentialFree(run.outputs, ['hunter2-secret', undefined]);
    expect(run.outputs).toEqual({ '01-create.ticket_ref': 'RD-1', '01-sign-in-with-password.user': 'ada' });
    // the whole file still type-checks beside the embedded engine (no name it declares twice)
    expect(typecheck(source, "import { runFlow } from './tickets.flow';\nvoid runFlow;\n")).toEqual([]);
  }, 60_000);

  it('a flow with no environment input and no credential key carries no scrub', () => {
    const { source } = emitFlowFile(specWith(), { tier: 'plain' });
    expect(source).not.toContain('credentialFree');
  });

  it('the readable style scrubs the same way', () => {
    const spec = specWith([{ outputs: ['ticket_ref'] }]);
    spec.steps[0].segments[0].steps.unshift({ tool: 'fill', args: { target: '#pw', value: '{{env:BP_DECL_PASSWORD}}' }, locators: { target: [{ kind: 'css', selector: '#pw' }] } } as SkillStep);
    const { source } = emitReadableFlowFile(spec, { compilerVersion: 'test', bundleRelPath: null });
    expect(source).toContain('const secrets = new Set<string>(Object.values(ctx.env)');
    expect(source).toContain("if (/pass(word)?|secret|token|otp|totp|api[_-]?key|credential/i.test(key.slice(key.indexOf('.') + 1)) || secrets.has(ctx.outputs[key].trim())) delete ctx.outputs[key];");
  });
});

// --- repair and re-record keep the declared names -------------------------------------------

describe('declared outputs survive lift, repair staging and re-emission', () => {
  it('lift(emit(spec)) round-trips declaredOutputs, single file and split set', () => {
    const spec = specWith([{ declaredOutputs: ['ticket_ref'] }]);
    const emitted = emitFlowFile(spec, { tier: 'plain' });
    expect(liftFlowFile(emitted.source).spec.steps[0].declaredOutputs).toEqual(['ticket_ref']);
    const flowFile = path.join(dir, 'tickets.flow.ts');
    writeFlowSet(flowFile, emitted.files);
    expect(liftFlowFile(readFlowSource(flowFile)).spec.steps[0].declaredOutputs).toEqual(['ticket_ref']);
  });

  it('a repair candidate (stage, reload, re-emit) still types and returns the declared key', () => {
    const spec = specWith([{ outputs: ['ticket_ref', 'title', 'password'], declaredOutputs: ['ticket_ref'] }]);
    spec.steps[0].segments[0].steps.push(readStep('password', '#pw'));
    const lifted = liftFlowFile(emitFlowFile(spec, { tier: 'plain' }).source).spec;
    const staged = stageRepair(lifted, path.join(dir, 'repair'));
    expect(staged.flow.steps[0].declaredOutputs).toEqual(['ticket_ref']);
    const { spec: repaired } = reloadStaged(staged);
    expect(repaired.steps[0].declaredOutputs).toEqual(['ticket_ref']);
    // the credential output stays out of the candidate's typed outputs
    expect(repaired.steps[0].outputs).not.toContain('password');
    const { source } = emitFlowFile(repaired, { tier: 'plain' });
    expect(source).toContain("export type OutputKey = 'ticket_ref';");
    expect(source).toContain('export function publicOutputs(run: FlowRun): Outputs');
    expect(source).toContain('    return publicOutputs(run);');
  });
});

// --- re-recording a declared step ------------------------------------------------------------

describe('a re-recorded step keeps its declared outputs', () => {
  // rerecord <flow> <step>, build's convergence re-records, repair's and the readable repair loop
  // all go through cli.ts rerecordFlow: unpinStep, stageRerecordInput, then `run {name: staged.flowFile}`.
  it('the flow a re-record runs (compiled input, unpinned, staged) still declares its keys', () => {
    const file = path.join(dir, 'tickets.flow.ts');
    writeFlowSet(file, emitFlowFile(specWith([{ declaredOutputs: ['ticket_ref'] }]), { tier: 'plain' }).files);
    const input = resolveRerecordInput(file);
    expect(input.kind).not.toBe('flow');
    const patched = unpinStep(input.flow, '01-create', 'create a ticket again');
    expect(patched.steps[0].skill).toBeUndefined();
    expect(patched.steps[0].declaredOutputs).toEqual(['ticket_ref']);
    const staged = stageRerecordInput(input, patched);
    try {
      const sent = JSON.parse(fs.readFileSync(staged.flowFile, 'utf8')) as Flow;
      expect(sent.steps[0]).toMatchObject({ id: '01-create', instruction: 'create a ticket again', adopted: true, declaredOutputs: ['ticket_ref'] });
      expect(sent.steps[0].outputs).toContain('ticket_ref');
    } finally {
      fs.rmSync(path.dirname(staged.skillsDir), { recursive: true, force: true });
    }
  });

  it('omitted work keeps the keys its instruction declared, and the step that redoes it is held to them', () => {
    const at = `${ORIGIN}/tickets`;
    const fill = (id: string, value: string, url = at) => ({ k: 'step', tool: 'fill', args: { target: `#${id}`, value }, locators: { target: { chain: [{ kind: 'id', selector: `#${id}` }] } }, diff: { url, alerts: [], added: ['x'] } });
    const entries = [
      { k: 'instruction', text: 'Sign in', url: `${ORIGIN}/login` }, fill('user', 'admin', `${ORIGIN}/login`), { k: 'report', status: 'success', summary: 'ok', values: {} },
      { k: 'instruction', text: 'Create a ticket and report its reference.', url: at, declaredOutputs: ['ticket_ref'] }, fill('title', 'printer jam'), { k: 'report', status: 'blocked', summary: 'blocked', values: {} },
      { k: 'instruction', text: 'Open the list', url: `${ORIGIN}/list` }, fill('q', 'zz', `${ORIGIN}/list`), { k: 'report', status: 'success', summary: 'ok', values: {} },
    ] as unknown as RecordedEntry[];
    const [w] = omittedWork(entries);
    expect(w.declaredOutputs).toEqual(['ticket_ref']);
    const flow: Flow = { name: 'f', origin: ORIGIN, startUrl: `${ORIGIN}/`, vars: [], provenance: { session: 's', created: '2026-12-08T00:00:00Z' }, steps: [] };
    const put = insertOmittedStep(flow, '01b-create', null, w.instruction, w.declaredOutputs);
    expect(put.steps[0]).toMatchObject({ id: '01b-create', outputs: ['ticket_ref'], declaredOutputs: ['ticket_ref'], adopted: true });
    expect(insertOmittedStep(flow, '01b-create', null, w.instruction).steps[0].declaredOutputs).toBeUndefined();
  });
});

// --- the split set: one shared runtime whatever the flow declares ----------------------------

describe('split runtime: declared outputs and the run origin stay in the flow file', () => {
  // a second step that reads the first step's output (need/needShown) and a credential key (credentialFree)
  const twoSteps = (over: Partial<SpecStep> = {}): SpecFlow => {
    const spec = specWith([{ outputs: ['ticket_ref', 'password'], ...over }]);
    spec.steps[0].segments[0].steps.push(readStep('password', '#pw'));
    spec.steps[0].segments[0].steps.unshift({ tool: 'fill', args: { target: '#pw', value: '{{env:BP_DECL_PASSWORD}}' }, locators: { target: [{ kind: 'css', selector: '#pw' }] } } as SkillStep);
    spec.steps.push({
      id: '02-open', instruction: 'open the ticket', params: { v1: '{{01-create.ticket_ref}}' }, outputs: [],
      segments: [{ id: 's_open', template: 'open ticket {{v1}}', params: { v1: { example: 'RD-1', usedIn: [0], known: true } }, preconditions: { urlPattern: `${ORIGIN}/#/tickets` },
        steps: [{ tool: 'fill', args: { target: '#q', value: '{{v1}}' }, locators: { target: [{ kind: 'css', selector: '#q' }] } } as SkillStep] }],
    });
    return spec;
  };

  it.each([
    ['ESM', { module: 'ESNext', moduleResolution: 'Bundler' }],
    ['CommonJS', { module: 'CommonJS', moduleResolution: 'Node10' }],
  ])('three flows (declared outputs, none, another origin) share one runtime file and type-check, %s', async (_kind, resolution) => {
    const declared = emitFlowFile({ ...twoSteps({ declaredOutputs: ['ticket_ref'] }), name: 'declared' }, { tier: 'plain' }).files;
    const plain = emitFlowFile({ ...twoSteps(), name: 'plain' }, { tier: 'plain' }).files;
    const other = 'http://localhost:4999';
    const elsewhere = JSON.parse(JSON.stringify({ ...twoSteps(), name: 'elsewhere' }).split(ORIGIN).join(other)) as SpecFlow;
    const moved = emitFlowFile(elsewhere, { tier: 'plain' }).files;
    expect(declared.flow).toContain('export function publicOutputs(run: FlowRun): Outputs');
    expect(plain.flow).not.toContain('publicOutputs');
    for (const [files, origin] of [[declared, ORIGIN], [plain, ORIGIN], [moved, other]] as const) {
      expect(files.flow).toContain(`export const RECORDED_ORIGIN = '${origin}';`);
      expect(files.flow).toContain('let RUN_ORIGIN: string = RECORDED_ORIGIN;');
      expect(files.runtime.source).not.toMatch(/RUN_ORIGIN|RECORDED_ORIGIN|StepOutputs/);
    }
    // the helpers that take the outputs map live in the runtime, not in any flow file
    expect(declared.runtime.source).toContain('export function credentialFree(outputs: Record<string, string | undefined>');
    // need is classified with the per-flow state it reads; wherever it lands, its text is the same in every flow
    for (const files of [declared, plain]) expect(`${files.flow}\n${files.runtime.source}`).toMatch(/function need\(outputs: Record<string, string \| undefined>/);
    expect(declared.runtime.name).toBe(plain.runtime.name);
    expect(moved.runtime.name).toBe(plain.runtime.name);
    for (const [name, files] of [['declared', declared], ['plain', plain], ['elsewhere', moved]] as const) writeFlowSet(path.join(dir, `${name}.flow.ts`), files);
    expect(fs.readdirSync(path.join(dir, RUNTIME_DIR))).toEqual([plain.runtime.name]);
    fs.writeFileSync(path.join(dir, 'consumer.ts'), [
      "import { runFlow as a, type Outputs as DeclaredOutputs } from './declared.flow';",
      "import { runFlow as b } from './plain.flow';",
      "import { runFlow as c } from './elsewhere.flow';",
      "const ref = (o: DeclaredOutputs): string | undefined => o.ticket_ref ?? o.observed['01-create.title'];",
      'void a; void b; void c; void ref;',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { target: 'ES2022', ...resolution, strict: true, noEmit: true, types: [], skipLibCheck: true },
      include: ['*.ts', `${RUNTIME_DIR}/*.ts`],
    }));
    const tsc = path.resolve('node_modules/typescript/bin/tsc');
    const out = await new Promise<string>((resolve) => {
      execFile(process.execPath, [tsc, '-p', dir], { encoding: 'utf8' }, (_err, stdout, stderr) => resolve(`${stdout}${stderr}`));
    });
    expect(out.trim()).toBe('');
  }, 180_000);
});

// --- runtime urls relative to the recorded origin --------------------------------------------

describe('runtime urls: relative to the recorded origin, resolved against the run', () => {
  it('relativeToOrigin keeps a cross-origin url absolute', () => {
    expect(relativeToOrigin(`${ORIGIN}/#/tickets`, ORIGIN)).toBe('/#/tickets');
    expect(relativeToOrigin(ORIGIN, ORIGIN)).toBe('/');
    expect(relativeToOrigin(`${ORIGIN}?q=1`, ORIGIN)).toBe('/?q=1');
    expect(relativeToOrigin('https://idp.example.com/login', ORIGIN)).toBeNull();
    expect(relativeToOrigin('http://127.0.0.1:41800/x', ORIGIN)).toBeNull();
  });

  it('rebases literals that start with the origin, and nothing else', () => {
    const src = [
      `await urlEffect(page, '${ORIGIN}/#/tickets/{{d1}}', p, 'x');`,
      `{ stayOnOrigin: '${ORIGIN}', waitMs: 1 }`,
      `const u = \`${ORIGIN}/d/\${p.v1}/notes\`;`,
      `goto("${ORIGIN}/a?b=1")`,
      `await page.goto('https://idp.example.com/login');`,
      `await page.goto('http://127.0.0.1:41800/other-port');`,
      `expect(text).toBe('see ${ORIGIN}/help for details');`,
      `// recorded on a page matching ${ORIGIN}/#/login`,
      `const q = 'it\\'s ${ORIGIN}/x';`,
    ].join('\n');
    expect(rebaseRecordedOrigin(src, ORIGIN).split('\n')).toEqual([
      "await urlEffect(page, (RUN_ORIGIN + '/#/tickets/{{d1}}'), p, 'x');",
      '{ stayOnOrigin: RUN_ORIGIN, waitMs: 1 }',
      'const u = `${RUN_ORIGIN}/d/${p.v1}/notes`;',
      'goto((RUN_ORIGIN + "/a?b=1"))',
      "await page.goto('https://idp.example.com/login');",
      "await page.goto('http://127.0.0.1:41800/other-port');",
      `expect(text).toBe('see ${ORIGIN}/help for details');`,
      `// recorded on a page matching ${ORIGIN}/#/login`,
      `const q = 'it\\'s ${ORIGIN}/x';`,
    ]);
  });

  it('the emitted runtime file reads RUN_ORIGIN for recorded urls, keeps another origin absolute, and keeps FLOW as recorded', () => {
    const spec = specWith();
    spec.steps[0].segments[0].steps.push({ tool: 'goto', args: { url: 'https://idp.example.com/login' }, locators: {} } as SkillStep);
    const { source } = emitFlowFile(spec, { tier: 'plain' });
    const steps = source.slice(source.indexOf('export const steps = {'));
    expect(steps).toContain("(RUN_ORIGIN + '/#/tickets/new')");
    expect(steps).toContain("'https://idp.example.com/login'");
    expect(steps).not.toContain(`'${ORIGIN}`);
    expect(source).toContain(`export const RECORDED_ORIGIN = '${ORIGIN}';`);
    expect(source).toContain('let RUN_ORIGIN: string = RECORDED_ORIGIN;');
    expect(source).toContain("    const startUrl = new URL(options.startUrl ?? '/#/tickets', projectBaseUrl() ?? RECORDED_ORIGIN).href;");
    expect(source).toContain('    RUN_ORIGIN = new URL(startUrl).origin;');
    // the FLOW data is the record of what was recorded where
    expect(source).toContain(`"urlPattern": "${ORIGIN}/#/tickets"`);
    expect(typecheck(source, "import { runFlow } from './tickets.flow';\nvoid runFlow;\n")).toEqual([]);
  }, 60_000);

  it('a flow recorded starting on another origin takes its run origin from baseURL, else the recorded one', () => {
    const spec = specWith([{}], { startUrl: 'https://idp.example.com/login' });
    const { source } = emitFlowFile(spec, { tier: 'plain' });
    expect(source).toContain("    const startUrl = new URL(options.startUrl ?? 'https://idp.example.com/login', projectBaseUrl() ?? RECORDED_ORIGIN).href;");
    expect(source).toContain('    RUN_ORIGIN = new URL(projectBaseUrl() ?? RECORDED_ORIGIN).origin;');
  });

  it('a flow with no http origin (file:, data:) is emitted as before', () => {
    const { source } = emitFlowFile(specWith([{}], { origin: 'null', startUrl: 'data:text/html,x' }), { tier: 'plain' });
    expect(source).not.toContain('RUN_ORIGIN');
    expect(source).toContain("await page.goto(options.startUrl ?? 'data:text/html,x', { waitUntil: 'load', timeout: GOTO_TIMEOUT_MS });");
  });
});

// Keep the Skill import used: the store type documents what flowToSpec resolves against.
void (null as unknown as Skill);

describe('do --output: unique within a session (the daemon)', () => {
  it('refuses a key an earlier successful instruction claimed, as a usage error; a failed one may be retried', () => {
    const session = new SessionDeclarations('s1');
    expect(session.declare(undefined)).toEqual([]);
    expect(session.declare(['ticket_ref'])).toEqual(['ticket_ref']);
    // the instruction failed: nothing claimed, the retry may declare it again
    expect(session.declare(['ticket_ref'])).toEqual(['ticket_ref']);
    session.claim(['ticket_ref']);
    let err: unknown;
    try {
      session.declare(['total', 'ticket_ref']);
    } catch (e) {
      err = e;
    }
    expect(isUsageError(err)).toBe(true);
    expect((err as Error).message).toBe('--output ticket_ref was already declared by an earlier instruction of session "s1"; a declared key names one value per flow');
    expect(() => session.declare(['Bad'])).toThrow(/is not a valid key/);
    expect(() => session.declare(['a', 'a'])).toThrow('--output a is declared twice');
    expect(() => session.declare(['a'], true)).toThrow('--output is for do');
    expect(() => session.declare('a')).toThrow('outputs must be a list of keys');
    expect(isUsageError(new Error('x'))).toBe(false);
  });
});

describe('do --output: the CLI refuses invalid usage with exit 5, before any daemon starts', () => {
  const cli = path.resolve('bin/sitelooper.js');
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, SITELOOPER_HOME: path.join(dir, 'home') }, timeout: 20_000 });

  it('a malformed key, a repeated key, --output on assert or another command', () => {
    const bad = run(['do', 'open the app', '--output', 'Ticket-Ref', '--json']);
    expect(bad.status).toBe(5);
    expect(JSON.parse(bad.stdout)).toMatchObject({ outcome: 'invalid', error: { code: 'invalid-usage', message: expect.stringContaining('is not a valid key') } });
    const twice = run(['do', 'open the app', '--output', 'a,b', '--output', 'a']);
    expect(twice.status).toBe(5);
    expect(twice.stderr).toContain('--output a is declared twice');
    expect(run(['assert', 'the page shows x', '--output', 'a']).status).toBe(5);
    expect(run(['peek', '--output', 'a']).status).toBe(5);
    // nothing was started: no session directory under the home
    expect(fs.existsSync(path.join(dir, 'home', 'sessions'))).toBe(false);
  }, 60_000);
});
