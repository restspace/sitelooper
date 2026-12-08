/**
 * Per-flow bundles (notes/dx-contract.md items 1b + 2): the one lookup order
 * every `<flow-or-bundle>` command uses, and the procedure store that goes with
 * where the flow was found. The pinned bug: recordedSpec used the legacy
 * snapshot's procedures whenever the snapshot FILE existed, so building flow B
 * from the user store while .sitelooper/procedures.json held flow A lost every
 * one of B's procedures (missing-skill).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { saveFlow, type Flow } from '../src/skills/flow.js';
import { SkillStore, type Skill } from '../src/skills/store.js';
import { bundleFileFor, exportFlowBundle, locateFlow, recordedSpec, readableTarget } from '../src/spec/index.js';
import { resolveRerecordInput } from '../src/spec/rerecord-input.js';

const saved = { skills: process.env.SITELOOPER_SKILLS_DIR, flows: process.env.SITELOOPER_FLOWS_DIR };
let dir: string;
let store: SkillStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-flow-lookup-'));
  process.env.SITELOOPER_SKILLS_DIR = path.join(dir, 'skills');
  process.env.SITELOOPER_FLOWS_DIR = path.join(dir, 'flows');
  store = new SkillStore(process.env.SITELOOPER_SKILLS_DIR);
});
afterEach(() => {
  if (saved.skills === undefined) delete process.env.SITELOOPER_SKILLS_DIR;
  else process.env.SITELOOPER_SKILLS_DIR = saved.skills;
  if (saved.flows === undefined) delete process.env.SITELOOPER_FLOWS_DIR;
  else process.env.SITELOOPER_FLOWS_DIR = saved.flows;
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A one-step flow `name` pinned to procedure `s_<name>`, in the user store (flows dir + skills dir). */
function userFlow(name: string, instruction = `open ${name}`): Flow {
  const skill: Skill = {
    id: `s_${name}`, origin: 'http://app.test', template: instruction, params: {},
    preconditions: { urlPattern: 'http://app.test/' },
    steps: [{ tool: 'goto', args: { url: `http://app.test/${name}` }, locators: {} }],
    stats: { uses: 2, successes: 2, partial: 0, created: '2026-12-01T00:00:00.000Z', failedAtStep: {}, fallthroughs: 0 },
    status: 'validated',
    provenance: { session: 'author', instruction, created: '2026-12-01T00:00:00.000Z' },
  };
  store.put(skill, { overwrite: true });
  const flow: Flow = {
    name, origin: skill.origin, startUrl: `${skill.origin}/`, vars: [],
    steps: [{ id: '01-open', instruction, skill: skill.id, outputs: [], recorded: {} }],
    provenance: { session: 'author', created: '2026-12-01T00:00:00.000Z' },
  };
  saveFlow(flow);
  return flow;
}

/** Export the user-store flow `name` to `file` as a bundle. */
function bundle(name: string, file: string): string {
  return exportFlowBundle(name, { outFile: file, store }).file;
}

describe('locateFlow: one lookup order', () => {
  it('takes an existing path, then <bundleDir>/<name>.json, then the snapshot when it holds the flow, then the user store', () => {
    userFlow('alpha');
    const bundleDir = path.join(dir, 'project', '.sitelooper', 'flows');
    const snapshotFile = path.join(dir, 'project', '.sitelooper', 'procedures.json');

    // Nothing in the project: the user store.
    expect(locateFlow('alpha', { bundleDir, snapshotFile })).toEqual({ target: 'alpha', bundleFile: null, via: 'store' });

    // The legacy snapshot holding it.
    bundle('alpha', snapshotFile);
    expect(locateFlow('alpha', { bundleDir, snapshotFile })).toMatchObject({ bundleFile: path.resolve(snapshotFile), via: 'snapshot' });

    // A per-flow bundle wins over the snapshot.
    const own = bundle('alpha', bundleFileFor(bundleDir, 'alpha'));
    expect(own).toBe(path.join(bundleDir, 'alpha.json'));
    expect(locateFlow('alpha', { bundleDir, snapshotFile })).toEqual({ target: own, bundleFile: own, via: 'bundle-dir' });

    // An existing path wins over everything.
    const elsewhere = bundle('alpha', path.join(dir, 'elsewhere.json'));
    expect(locateFlow(elsewhere, { bundleDir, snapshotFile })).toEqual({ target: elsewhere, bundleFile: elsewhere, via: 'path' });
  });

  it('ignores a snapshot holding another flow, and an unreadable one', () => {
    userFlow('alpha');
    userFlow('beta');
    const snapshotFile = path.join(dir, 'procedures.json');
    bundle('alpha', snapshotFile);
    expect(locateFlow('beta', { snapshotFile }).via).toBe('store');
    fs.writeFileSync(snapshotFile, '{ not json');
    expect(locateFlow('alpha', { snapshotFile }).via).toBe('store');
  });

  it('maps a flow name to a safe bundle file name, as the flows dir does', () => {
    expect(path.basename(bundleFileFor(dir, 'my flow/v2'))).toBe('my_flow_v2.json');
  });
});

describe('recordedSpec: the procedures come from where the flow came from', () => {
  it('builds flow B from the user store while the legacy snapshot holds flow A (the mixed-store bug)', () => {
    userFlow('alpha');
    userFlow('beta');
    const snapshotFile = path.join(dir, 'procedures.json');
    bundle('alpha', snapshotFile);

    const built = recordedSpec('beta', { snapshotFile });
    expect(built.diagnostics.filter((d) => d.code === 'missing-skill')).toEqual([]);
    expect(built.spec.steps[0].segments.flatMap((s) => s.steps).length).toBeGreaterThan(0);
    expect(built.bundleFile).toBeNull();

    // And A still comes from the snapshot, with the snapshot's procedures.
    const a = recordedSpec('alpha', { snapshotFile });
    expect(a.bundleFile).toBe(path.resolve(snapshotFile));
    expect(a.diagnostics.filter((d) => d.code === 'missing-skill')).toEqual([]);
  });

  it('uses a bundle-dir bundle with its own procedures, not the user store', () => {
    userFlow('alpha');
    const bundleDir = path.join(dir, 'bundles');
    const file = bundle('alpha', bundleFileFor(bundleDir, 'alpha'));
    // The user store loses the procedure: the bundle still carries it.
    fs.rmSync(process.env.SITELOOPER_SKILLS_DIR!, { recursive: true, force: true });
    const built = recordedSpec('alpha', { bundleDir });
    expect(built.bundleFile).toBe(file);
    expect(built.diagnostics.filter((d) => d.code === 'missing-skill')).toEqual([]);
  });

  it('names every place it looked when the flow is nowhere', () => {
    expect(() => recordedSpec('ghost', { bundleDir: path.join(dir, 'b') })).toThrow(/bundle dir/);
  });
});

describe('readableTarget and rerecord input use the same order', () => {
  it('finds a readable file\'s recording in the bundle dir when its source line names no bundle', () => {
    userFlow('alpha');
    const bundleDir = path.join(dir, 'bundles');
    const file = bundle('alpha', bundleFileFor(bundleDir, 'alpha'));
    const flowTs = path.join(dir, 'alpha.flow.ts');
    // A source line whose own bundle is gone: the bundle dir is next.
    fs.writeFileSync(flowTs, `// Generated by sitelooper 0.9.0
// @sitelooper-source ${JSON.stringify({ flow: 'alpha', bundle: './missing.json', specHash: 'abc' })}
`);
    expect(readableTarget(flowTs, { bundleDir })).toMatchObject({ flow: 'alpha', target: file, bundleFile: file });
    // Without the bundle dir: the user store.
    expect(readableTarget(flowTs, {})).toMatchObject({ flow: 'alpha', target: 'alpha', bundleFile: null });
  });

  it('rerecord resolves a name to its bundle-dir bundle, and a snapshot holding another flow to the user store', () => {
    userFlow('alpha');
    userFlow('beta');
    const bundleDir = path.join(dir, 'bundles');
    const snapshotFile = path.join(dir, 'procedures.json');
    const file = bundle('alpha', bundleFileFor(bundleDir, 'alpha'));
    bundle('alpha', snapshotFile);
    expect(resolveRerecordInput('alpha', { bundleDir, snapshotFile })).toMatchObject({ kind: 'bundle', file });
    expect(resolveRerecordInput('beta', { bundleDir, snapshotFile })).toMatchObject({ kind: 'flow' });
    // The old string form still means the snapshot.
    expect(resolveRerecordInput('alpha', snapshotFile)).toMatchObject({ kind: 'bundle', file: path.resolve(snapshotFile) });
  });
});
