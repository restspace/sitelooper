/**
 * DX item 5b: a runtime flow is written as a set of files, `<name>.flow.ts`,
 * `<name>.flow.data.ts` and the shared `_sitelooper/runtime-<hash8>.ts`
 * (src/spec/emit-split.ts, src/spec/flow-set.ts). These tests pin the split,
 * the runtime's content-hash naming and pruning, lift of both layouts,
 * proposal staging and apply of a set, and the readiness evidence hash.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emitFlowFile } from '../src/spec/emit.js';
import { DATA_HEADER, DATA_SPECIFIER_PLACEHOLDER, RUNTIME_DIR, RUNTIME_HEADER, type FlowFileSet } from '../src/spec/emit-split.js';
import { dataFileOf, flowSetEvidenceHash, flowSetFiles, importedFiles, isSplitFlowSource, pruneRuntimes, readFlowSource, writeFlowSet } from '../src/spec/flow-set.js';
import { LiftError, flowFileStyle, isOwnedFlowFile, liftFlowFile } from '../src/spec/lift.js';
import { applyProposal, clearStaleProposal, defaultProposalFile, saveProposal, sourceHash, stageProposal } from '../src/spec/proposal.js';
import { artifactHash } from '../src/spec/readiness.js';
import type { SpecCheckResult } from '../src/spec/check.js';
import type { SpecFlow, SpecStep } from '../src/spec/ir.js';
import { compileFlow } from '../src/spec/index.js';
import { persistRerecordInput, resolveRerecordInput, stageRerecordInput } from '../src/spec/rerecord-input.js';
import { SkillStore, type Skill } from '../src/skills/store.js';
import { saveFlow, type Flow } from '../src/skills/flow.js';

const origin = 'http://127.0.0.1:4999';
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
const flow = (name = 'tickets', steps: SpecStep[] = [create()]): SpecFlow => ({ version: 1, name, origin, startUrl: `${origin}/`, vars: ['name'], steps });

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.resolve('test/.flow-split-test-'));
});
afterEach(() => {
  expect(path.dirname(dir)).toBe(path.resolve('test'));
  expect(path.basename(dir)).toMatch(/^\.flow-split-test-/);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('emitFlowFile: the split set', () => {
  const emitted = emitFlowFile(flow(), { tier: 'plain' });
  const { files } = emitted;

  it('moves FLOW to the data file and the engine to a runtime the flow file imports by name', () => {
    expect(files.flow).toContain('// @sitelooper-flow v1');
    expect(files.flow).not.toContain('// @sitelooper-flow-begin');
    expect(files.flow).toContain(`import { FLOW } from '${DATA_SPECIFIER_PLACEHOLDER}';`);
    expect(files.flow).toContain('export { FLOW };');
    expect(files.flow).toContain(`} from './${RUNTIME_DIR}/${files.runtime.name.replace(/\.ts$/, '')}';`);
    // The flow's own code stays: exports, step bodies, runFlow.
    for (const own of ['export const flowStepIds', 'export const faultSites', 'export const steps = {', 'export async function runFlow(', 'export function createFlowRun(']) {
      expect(files.flow).toContain(own);
    }
    // ...and the engine does not.
    expect(files.flow).not.toContain('// Shared execution source:');
    expect(files.data.startsWith(DATA_HEADER)).toBe(true);
    expect(files.data).toContain('// @sitelooper-flow-begin\nexport const FLOW = {');
    expect(files.runtime.source.startsWith(RUNTIME_HEADER)).toBe(true);
    expect(files.runtime.source).toContain('// Shared execution source: text.ts.');
    expect(files.runtime.source).toMatch(/^export (?:async )?function isErrorPageUrl\(/m);
    // The classic single-file text is still built from the same lines.
    expect(emitted.source).toContain('// @sitelooper-flow-begin');
  });

  it('names the runtime by the hash of its text, the same for every flow this compiler emits', () => {
    expect(files.runtime.name).toMatch(/^runtime-[0-9a-f]{8}\.ts$/);
    expect(files.runtime.name).toBe(`runtime-${createHash('sha256').update(files.runtime.source).digest('hex').slice(0, 8)}.ts`);
    const other = emitFlowFile(flow('other', [{ ...create(), id: '01-other' }]), { tier: 'plain' }).files;
    expect(other.runtime.name).toBe(files.runtime.name);
    expect(other.runtime.source).toBe(files.runtime.source);
    expect(other.flow).not.toBe(files.flow);
  });

  // tsc in a child process, awaited: an in-process program blocks the worker long enough to time out vitest's RPC.
  it.each([
    ['ESM', { module: 'ESNext', moduleResolution: 'Bundler' }],
    ['CommonJS', { module: 'CommonJS', moduleResolution: 'Node10' }],
  ])('type-checks as a set with only @playwright/test (no @types/node), strict, %s', async (_kind, resolution) => {
    writeFlowSet(path.join(dir, 'tickets.flow.ts'), files);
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

  it('needs nothing but @playwright/test and siblings, and no file of the set is a *.spec.ts', () => {
    for (const text of [files.flow, files.data, files.runtime.source]) {
      const specifiers = [...text.matchAll(/^(?:import|\}) .*?from '([^']+)';/gm)].map((m) => m[1]);
      for (const s of specifiers) expect(s === '@playwright/test' || s.startsWith('./')).toBe(true);
    }
    const written = writeFlowSet(path.join(dir, 'tickets.flow.ts'), files);
    for (const f of [written.flowFile, written.dataFile, written.runtimeFile]) expect(f).not.toMatch(/\.spec\.ts$/);
  });
});

describe('writeFlowSet and pruneRuntimes', () => {
  const files = emitFlowFile(flow(), { tier: 'plain' }).files;

  it('writes the three files, the data import naming the file it was written as', () => {
    const flowFile = path.join(dir, 'tickets.flow.ts');
    const written = writeFlowSet(flowFile, files, { header: '// Generated by sitelooper test' });
    expect(written.dataFile).toBe(dataFileOf(flowFile));
    expect(written.runtimeFile).toBe(path.join(dir, RUNTIME_DIR, files.runtime.name));
    const text = fs.readFileSync(flowFile, 'utf8');
    expect(text.startsWith('// Generated by sitelooper test\n// @sitelooper-flow v1')).toBe(true);
    expect(text).toContain("import { FLOW } from './tickets.flow.data';");
    expect(importedFiles(flowFile, text)).toEqual({ data: written.dataFile, runtime: written.runtimeFile });
    expect(flowSetFiles(flowFile)).toEqual([flowFile, written.dataFile, written.runtimeFile]);
    expect(flowFileStyle(text)).toBe('runtime');
  });

  it('removes only header-carrying runtime files no flow in the directory imports', () => {
    const rt = path.join(dir, RUNTIME_DIR);
    fs.mkdirSync(rt);
    const stale = path.join(rt, 'runtime-deadbeef.ts');
    const otherFlows = path.join(rt, 'runtime-cafebabe.ts');
    const notOurs = path.join(rt, 'runtime-0badf00d.ts');
    const unrelated = path.join(rt, 'notes.txt');
    fs.writeFileSync(stale, `${RUNTIME_HEADER}\n// old engine\n`);
    fs.writeFileSync(otherFlows, `${RUNTIME_HEADER}\n// another flow's engine\n`);
    fs.writeFileSync(notOurs, '// a file the user put here\n');
    fs.writeFileSync(unrelated, 'mine');
    // Another flow in the same directory still imports cafebabe.
    fs.writeFileSync(path.join(dir, 'older.flow.ts'), `// @sitelooper-flow v1\nimport { FLOW } from './older.flow.data';\nimport {\n  pick,\n} from './${RUNTIME_DIR}/runtime-cafebabe';\n`);
    const written = writeFlowSet(path.join(dir, 'tickets.flow.ts'), files);
    expect(written.removed).toEqual([stale]);
    expect(fs.existsSync(otherFlows)).toBe(true);
    expect(fs.existsSync(notOurs)).toBe(true);
    expect(fs.existsSync(unrelated)).toBe(true);
    expect(fs.existsSync(written.runtimeFile)).toBe(true);
    // The other flow moves on: cafebabe goes; the directory stays while it holds anything.
    fs.unlinkSync(path.join(dir, 'older.flow.ts'));
    expect(pruneRuntimes(dir)).toEqual([otherFlows]);
  });

  it('removes the runtime directory when the last runtime in it goes', () => {
    const written = writeFlowSet(path.join(dir, 'tickets.flow.ts'), files);
    fs.unlinkSync(path.join(dir, 'tickets.flow.ts'));
    expect(pruneRuntimes(dir)).toEqual([written.runtimeFile]);
    expect(fs.existsSync(path.join(dir, RUNTIME_DIR))).toBe(false);
  });

  it('refuses to overwrite a data or runtime file sitelooper did not write', () => {
    fs.writeFileSync(path.join(dir, 'tickets.flow.data.ts'), 'export const mine = 1;\n');
    expect(() => writeFlowSet(path.join(dir, 'tickets.flow.ts'), files)).toThrow(/not a sitelooper-generated flow data file/);
    fs.unlinkSync(path.join(dir, 'tickets.flow.data.ts'));
    fs.mkdirSync(path.join(dir, RUNTIME_DIR));
    fs.writeFileSync(path.join(dir, RUNTIME_DIR, files.runtime.name), 'export const mine = 1;\n');
    expect(() => writeFlowSet(path.join(dir, 'tickets.flow.ts'), files)).toThrow(/not a sitelooper-generated runtime file/);
    expect(fs.existsSync(path.join(dir, 'tickets.flow.ts'))).toBe(false);
  });
});

describe('lift and markers: both layouts', () => {
  const spec = flow();
  const emitted = emitFlowFile(spec, { tier: 'plain' });

  it('lifts a split flow through readFlowSource, and an 0.8 single file as before', () => {
    const split = path.join(dir, 'tickets.flow.ts');
    writeFlowSet(split, emitted.files);
    const lifted = liftFlowFile(readFlowSource(split)).spec;
    expect(lifted).toEqual(JSON.parse(JSON.stringify(spec)));
    expect(isOwnedFlowFile(readFlowSource(split))).toBe(true);
    const legacy = path.join(dir, 'legacy.flow.ts');
    fs.writeFileSync(legacy, emitted.source);
    expect(readFlowSource(legacy)).toBe(emitted.source);
    expect(flowSetFiles(legacy)).toEqual([legacy]);
    expect(liftFlowFile(readFlowSource(legacy)).spec).toEqual(lifted);
  });

  it('says which file is missing when the data file is gone', () => {
    const split = path.join(dir, 'tickets.flow.ts');
    writeFlowSet(split, emitted.files);
    fs.unlinkSync(dataFileOf(split));
    expect(() => liftFlowFile(readFlowSource(split))).toThrow(LiftError);
    expect(() => liftFlowFile(readFlowSource(split))).toThrow(/reads its FLOW constant from \.\/tickets\.flow\.data\.ts, which was not found/);
  });
});

describe('readiness evidence hash covers every file of the set', () => {
  it('changes when the data or runtime file changes; an 0.8 single file hashes as it always did', () => {
    const emitted = emitFlowFile(flow(), { tier: 'plain' });
    const flowFile = path.join(dir, 'tickets.flow.ts');
    const specFile = path.join(dir, 'tickets.spec.ts');
    fs.writeFileSync(specFile, "import { runFlow } from './tickets.flow';\n");
    const written = writeFlowSet(flowFile, emitted.files);
    const first = artifactHash(flowFile);
    expect(first).toBe(flowSetEvidenceHash(flowFile, specFile));
    fs.appendFileSync(written.dataFile, '\n');
    const second = artifactHash(flowFile);
    expect(second).not.toBe(first);
    fs.appendFileSync(written.runtimeFile, '\n');
    expect(artifactHash(flowFile)).not.toBe(second);
    const legacy = path.join(dir, 'legacy.flow.ts');
    fs.writeFileSync(legacy, emitted.source);
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    expect(artifactHash(legacy, specFile)).toBe(sha(emitted.source + '\0' + fs.readFileSync(specFile, 'utf8')));
  });
});

describe('repair proposals stage and apply the whole set', () => {
  const verification = { ran: true, passed: true, driftCount: 0, satisfied: [] } as unknown as SpecCheckResult;
  const runtimeName = 'runtime-0123abcd.ts';
  const setOf = (n: number): FlowFileSet => ({
    flow: `// @sitelooper-flow v1\nimport { FLOW } from '${DATA_SPECIFIER_PLACEHOLDER}';\nimport {\n  pick,\n} from './${RUNTIME_DIR}/${runtimeName.replace(/\.ts$/, '')}';\nexport { FLOW };\nexport const value = ${n};\n`,
    data: `${DATA_HEADER}\n// @sitelooper-flow-begin\nexport const FLOW = {"n": ${n}};\n// @sitelooper-flow-end\n`,
    runtime: { name: runtimeName, source: `${RUNTIME_HEADER}\nexport function pick() {}\n` },
  });
  let target: string;
  beforeEach(() => {
    target = path.join(dir, 'demo.flow.ts');
    writeFlowSet(target, setOf(1));
    fs.writeFileSync(path.join(dir, 'demo.spec.ts'), "import { value } from './demo.flow';\n");
  });
  function propose() {
    const originalHash = sourceHash(readFlowSource(target));
    const staged = stageProposal(target, setOf(2));
    const file = path.join(dir, 'proposal.json');
    saveProposal(file, { target, originalHash, source: staged.source, files: staged.files,
      specFile: staged.originalSpec, candidateFile: staged.flowFile, candidateSpec: staged.specFile,
      changes: ['save: candidate promoted'], liveExecutions: 3, verification });
    return { file, staged };
  }

  it('stages flow and data under the candidate name, importing each other, and applies both', () => {
    const { file, staged } = propose();
    const stagedText = fs.readFileSync(staged.flowFile, 'utf8');
    const stagedBase = path.basename(staged.flowFile, '.flow.ts');
    expect(stagedText).toContain(`import { FLOW } from './${stagedBase}.flow.data';`);
    expect(fs.readFileSync(dataFileOf(staged.flowFile), 'utf8')).toContain('{"n": 2}');
    expect(staged.source).toContain("import { FLOW } from './demo.flow.data';");
    expect(staged.files!.map((f) => f.target)).toEqual([dataFileOf(target), path.join(dir, RUNTIME_DIR, runtimeName)]);
    // Nothing of the target changes until apply.
    expect(fs.readFileSync(dataFileOf(target), 'utf8')).toContain('{"n": 1}');
    applyProposal(file);
    expect(fs.readFileSync(target, 'utf8')).toBe(staged.source);
    expect(fs.readFileSync(dataFileOf(target), 'utf8')).toContain('{"n": 2}');
    expect(readFlowSource(target)).toContain('export const FLOW = {"n": 2};');
  });

  it.each(['target flow', 'target data', 'staged flow', 'staged data', 'runtime'] as const)('refuses when the %s changed', (kind) => {
    const { file, staged } = propose();
    const changed = {
      'target flow': target, 'target data': dataFileOf(target),
      'staged flow': staged.flowFile, 'staged data': dataFileOf(staged.flowFile),
      runtime: path.join(dir, RUNTIME_DIR, runtimeName),
    }[kind];
    fs.appendFileSync(changed, '\n// changed');
    expect(() => applyProposal(file)).toThrow(/changed/);
    expect(fs.readFileSync(dataFileOf(target), 'utf8')).toContain('{"n": 1}');
  });

  it('apply removes the staged candidate pair (flow and data); the shared runtime stays, in use', () => {
    const { file, staged } = propose();
    applyProposal(file);
    expect(fs.existsSync(staged.flowFile)).toBe(false);
    expect(fs.existsSync(dataFileOf(staged.flowFile))).toBe(false);
    expect(fs.existsSync(path.join(dir, RUNTIME_DIR, runtimeName))).toBe(true);
    expect(fs.readdirSync(dir).filter((n) => /\.proposal-[0-9a-f]{8}\.flow\./.test(n))).toEqual([]);
    // ...and the applied proposal is stale: the next repair clears it at the default path.
    const fallback = defaultProposalFile(target);
    fs.renameSync(file, fallback);
    expect(clearStaleProposal(fallback)).toBe('cleared');
    expect(fs.existsSync(fallback)).toBe(false);
  });

  it('a stale proposal that was never applied is cleared with its staged pair', () => {
    const { file, staged } = propose();
    const fallback = defaultProposalFile(target);
    fs.renameSync(file, fallback);
    expect(clearStaleProposal(fallback)).toBe('pending');
    // The target moves on (a recompile): the proposal no longer applies.
    writeFlowSet(target, setOf(3));
    expect(clearStaleProposal(fallback)).toBe('cleared');
    expect(fs.existsSync(staged.flowFile)).toBe(false);
    expect(fs.existsSync(dataFileOf(staged.flowFile))).toBe(false);
    expect(fs.existsSync(fallback)).toBe(false);
  });

  it('turns an 0.8 single-file target into the set on apply', () => {
    fs.rmSync(dataFileOf(target));
    fs.writeFileSync(target, '// @sitelooper-flow v1\n// @sitelooper-flow-begin\nexport const FLOW = {"n": 1};\n// @sitelooper-flow-end\n');
    const { file, staged } = propose();
    applyProposal(file);
    expect(fs.readFileSync(target, 'utf8')).toBe(staged.source);
    expect(readFlowSource(target)).toContain('export const FLOW = {"n": 2};');
  });
});

describe('compile, rerecord and a 0.8 single file', () => {
  /** A one-step recording in its own store (the rerecord-input fixture). */
  function recording(): { flowFile: string; store: SkillStore } {
    const store = new SkillStore(path.join(dir, 'skills'));
    const skill: Skill = {
      id: 's_old', origin: 'http://app.test', template: 'open items', params: {},
      preconditions: { urlPattern: 'http://app.test/' },
      steps: [{ tool: 'goto', args: { url: 'http://app.test/items' }, locators: {} }],
      stats: { uses: 2, successes: 2, partial: 0, created: '2026-09-07T00:00:00.000Z', failedAtStep: {}, fallthroughs: 0 },
      status: 'validated',
      provenance: { session: 'author', instruction: 'open items', created: '2026-09-07T00:00:00.000Z' },
    };
    store.put(skill);
    const recorded: Flow = {
      name: 'items', origin: skill.origin, startUrl: `${skill.origin}/`, vars: [],
      steps: [{ id: '01-open', instruction: 'open items', skill: skill.id, outputs: [], recorded: {} }],
      provenance: { session: 'author', created: '2026-09-07T00:00:00.000Z' },
    };
    return { flowFile: saveFlow(recorded, path.join(dir, 'items.json')), store };
  }

  it('compile writes the set, and recompiling an 0.8 single file writes the set without touching the spec', () => {
    const { flowFile, store } = recording();
    const out = path.join(dir, 'generated');
    const first = compileFlow(flowFile, { store, outDir: out });
    expect(first.flowFile).toBe(path.join(out, 'items.flow.ts'));
    expect(first.dataFile).toBe(path.join(out, 'items.flow.data.ts'));
    expect(path.relative(out, first.runtimeFile!).split(path.sep)).toEqual([RUNTIME_DIR, path.basename(first.runtimeFile!)]);
    expect(path.basename(first.runtimeFile!)).toMatch(/^runtime-[0-9a-f]{8}.ts$/);
    expect(fs.readFileSync(first.flowFile!, 'utf8')).toMatch(/^\/\/ Generated by sitelooper .*\n\/\/ @sitelooper-flow v1\n/);
    const spec = fs.readFileSync(first.specFile!, 'utf8') + '\n// my assertion\n';
    fs.writeFileSync(first.specFile!, spec);
    // Make it an 0.8 file: one file, FLOW and engine inline, plus a runtime an older engine left.
    fs.writeFileSync(first.flowFile!, emitFlowFile(first.spec, { tier: 'plain' }).source);
    fs.rmSync(first.dataFile!);
    fs.rmSync(path.join(out, RUNTIME_DIR), { recursive: true });
    fs.mkdirSync(path.join(out, RUNTIME_DIR));
    const old = path.join(out, RUNTIME_DIR, 'runtime-00000000.ts');
    fs.writeFileSync(old, `${RUNTIME_HEADER}\n`);
    expect(liftFlowFile(readFlowSource(first.flowFile!)).spec).toEqual(first.spec);
    const again = compileFlow(flowFile, { store, outDir: out });
    expect(again.specFile).toBeNull();
    expect(fs.readFileSync(path.join(out, 'items.spec.ts'), 'utf8')).toBe(spec);
    expect(fs.existsSync(again.dataFile!)).toBe(true);
    expect(again.removedRuntimes).toEqual([old]);
    expect(liftFlowFile(readFlowSource(again.flowFile!)).spec).toEqual(first.spec);
  });

  it('a rerecord of an 0.8 single file rewrites it as the set', () => {
    const { flowFile, store } = recording();
    const out = path.join(dir, 'generated');
    const compiled = compileFlow(flowFile, { store, outDir: out });
    fs.writeFileSync(compiled.flowFile!, emitFlowFile(compiled.spec, { tier: 'plain' }).source);
    fs.rmSync(compiled.dataFile!);
    const input = resolveRerecordInput(compiled.flowFile!);
    expect(input.kind).toBe('compiled');
    const staged = stageRerecordInput(input, input.flow);
    expect(persistRerecordInput(input, staged, true).wrote).toBe(true);
    expect(isSplitFlowSource(fs.readFileSync(compiled.flowFile!, 'utf8'))).toBe(true);
    expect(fs.existsSync(compiled.dataFile!)).toBe(true);
    expect(resolveRerecordInput(compiled.flowFile!).kind).toBe('compiled');
    if (staged.workspace) fs.rmSync(staged.workspace, { recursive: true, force: true });
  });

  it('a readable recompile over the set removes the set it replaces', () => {
    const { flowFile, store } = recording();
    const out = path.join(dir, 'generated');
    const runtime = compileFlow(flowFile, { store, outDir: out });
    const readable = compileFlow(flowFile, { store, outDir: out, style: 'readable' });
    expect(readable.style).toBe('readable');
    expect(fs.existsSync(runtime.dataFile!)).toBe(false);
    expect(fs.existsSync(path.join(out, RUNTIME_DIR))).toBe(false);
  });
});
