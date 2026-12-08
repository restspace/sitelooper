import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SkillStore } from '../src/skills/store.js';
import type { SpecFlow, SpecSegment, SpecStep } from '../src/spec/ir.js';
import { commandHelpText, overviewText } from '../src/cli/help.js';
import { carryFingerprints, carryRecipeSnapshot, flowToSpec } from '../src/spec/ir.js';
import { FINGERPRINT_DIMS } from '../src/execution/fingerprint.js';
import { emitFlowFile } from '../src/spec/emit.js';
import { ComponentStore, seedRecipeId, seedRecipes, snapshotRecipes, type Recipe } from '../src/skills/components.js';
import {
  coveringSkill,
  describeSpecChanges,
  diffSpecChanges,
  foldPatchedVariants,
  foldTicketEvidence,
  orderByEvidence,
  pinReason,
  reloadStaged,
  reorderByEvidence,
  notConverged,
  replayedSkillId,
  rerecordDiagnostics,
  stageRepair,
  ticketIsNews,
  type RunFacts,
  type StepRunFact,
} from '../src/spec/repair.js';
import type { Diagnostic } from '../src/spec/diagnostics.js';
import { envName, errorSites, findStepAnchor, parseSpecReport, verdictFor } from '../src/spec/check.js';
import { candidateExpr, type LocatorCandidate } from '../src/daemon/recorder.js';
import type { DriftTicket } from '../src/skills/repair.js';

// The repair summary is a pure function of two IRs, so every interesting case
// — a fallback promoted, a model-proposed locator, a re-pin to a variant, an
// expectation dropped — is reachable by hand-building the before/after specs.
// The live loop (daemon run, drift drain, converge gate) is a manual demo
// against the bench app; what is unit-tested here is everything that does not
// need a browser.

function chain(...exprs: Array<Record<string, unknown>>) {
  return exprs as never;
}

function segment(id: string, extra: Partial<SpecSegment> = {}): SpecSegment {
  return {
    id,
    template: 'add a part named {{v1}}',
    params: { v1: { example: 'Part A', usedIn: [1] } },
    preconditions: { urlPattern: 'http://127.0.0.1:4180/#/tickets/:id' },
    steps: [
      {
        tool: 'click',
        args: { target: 'Add part' },
        expect: { addedContains: ['Part A'] },
        locators: {
          target: chain(
            { kind: 'testid', attr: 'data-testid', value: 'add-part' },
            { kind: 'role', role: 'button', name: 'Add part' },
            { kind: 'css', selector: '#view > section > header > button' },
          ),
        },
      },
      {
        tool: 'fill',
        args: { target: 'Part name', value: '{{v1}}' },
        locators: { target: chain({ kind: 'testid', attr: 'data-testid', value: 'field-name' }, { kind: 'label', label: 'Part name *' }) },
      },
    ],
    ...extra,
  };
}

function specOf(segments: SpecSegment[], stepExtra: Partial<SpecStep> = {}): SpecFlow {
  return {
    version: 1,
    name: 'demo',
    origin: 'http://127.0.0.1:4180',
    startUrl: 'http://127.0.0.1:4180/',
    vars: ['runid'],
    steps: [{ id: '02-add', instruction: 'add a part', params: { v1: '{{runid}} Part A' }, outputs: ['part_price'], segments, ...stepExtra }],
  };
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

describe('describeSpecChanges', () => {
  it('says "no change" for an untouched step', () => {
    const before = specOf([segment('s_1')]);
    expect(describeSpecChanges(before, clone(before))).toEqual(['02-add: no change']);
  });

  it('names a promoted fallback with the chain position it came from', () => {
    const before = specOf([segment('s_1')]);
    const after = clone(before);
    const c = after.steps[0].segments[0].steps[0].locators.target;
    c.unshift(c.splice(1, 1)[0]); // promoteFallback's own move: fallback #1 to primary
    const lines = describeSpecChanges(before, after);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('02-add: candidate promoted:');
    expect(lines[0]).toContain("page.getByRole('button', { name: 'Add part', exact: true })");
    expect(lines[0]).toContain('now primary (was #1)');
    expect(lines[0]).toContain('s_1 step 1 target');
  });

  it('reports a locator that was never in the chain as model-proposed', () => {
    const before = specOf([segment('s_1')]);
    const after = clone(before);
    after.steps[0].segments[0].steps[0].locators.target.unshift({ kind: 'testid', attr: 'data-testid', value: 'part-attach' } as never);
    const lines = describeSpecChanges(before, after);
    expect(lines[0]).toContain("new locator: page.getByTestId('part-attach') (model-proposed)");
  });

  it('reports a re-pin to a variant, and attributes the new locator to it', () => {
    const before = specOf([segment('s_1')]);
    const after = specOf([segment('s_1~repair')]);
    after.steps[0].segments[0].steps[0].locators.target.unshift({ kind: 'testid', attr: 'data-testid', value: 'part-attach' } as never);
    const lines = describeSpecChanges(before, after);
    expect(lines[0]).toBe('02-add: step re-pinned to variant s_1~repair (was s_1)');
    expect(lines[1]).toContain('(model-proposed variant s_1~repair)');
  });

  it('walks loop bodies, so a chain that drifted inside a loop is still named', () => {
    const looped = segment('s_1', {
      steps: [
        {
          tool: 'loop',
          args: {},
          locators: {},
          while: chain({ kind: 'css', selector: '.part-row' }),
          max: 20,
          body: [
            {
              tool: 'click',
              args: { target: 'Delete' },
              locators: { target: chain({ kind: 'testid', attr: 'data-testid', value: 'part-delete' }, { kind: 'role', role: 'button', name: 'Delete' }) },
            },
          ],
        },
      ],
    });
    const before = specOf([looped]);
    const after = clone(before);
    const c = after.steps[0].segments[0].steps[0].body![0].locators.target;
    c.unshift(c.splice(1, 1)[0]);
    const lines = describeSpecChanges(before, after);
    expect(lines[0]).toContain('s_1 step 1.body.1 target');
    expect(lines[0]).toContain('now primary (was #1)');
  });

  it('flags a dropped expectation as a refusal, not a diff line', () => {
    const before = specOf([segment('s_1')]);
    const after = clone(before);
    delete after.steps[0].segments[0].steps[0].expect;
    const diff = diffSpecChanges(before, after);
    expect(diff.droppedExpectations).toHaveLength(1);
    expect(diff.droppedExpectations[0]).toContain('no longer asserts anything about the page it produced');
    expect(diff.lines[0]).toContain('EXPECTATION DROPPED');
  });

  it('flags a weakened, not merely changed, expectation', () => {
    const before = specOf([segment('s_1')]);
    const kept = clone(before);
    kept.steps[0].segments[0].steps[0].expect = { addedContains: ['Part A', 'Part B'] };
    expect(diffSpecChanges(before, kept).droppedExpectations).toEqual([]); // adding is fine
    const weakened = clone(before);
    weakened.steps[0].segments[0].steps[0].expect = { addedContains: [] };
    expect(diffSpecChanges(before, weakened).droppedExpectations[0]).toContain('page text "Part A"');
  });

  it('notices a step that lost or gained a segment rather than mis-aligning the rest', () => {
    const before = specOf([segment('s_1'), segment('s_2')]);
    const after = specOf([segment('s_1')]);
    expect(describeSpecChanges(before, after)[0]).toBe('02-add: procedure now has 1 segment(s) (was 2)');
  });

  it('reports steps that appeared or vanished between the two IRs', () => {
    const before = specOf([segment('s_1')]);
    const after = clone(before);
    after.steps.push({ id: '03-verify', instruction: 'check', params: {}, outputs: [], segments: [] });
    expect(describeSpecChanges(before, after)).toContain('03-verify: new step');
    expect(describeSpecChanges(after, before)).toContain('03-verify: step is gone from the repaired flow');
  });
});

describe('stageRepair / reloadStaged', () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sitelooper-repair-test-'));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('writes the lowered flow and its skills into an ISOLATED store, and nowhere else', () => {
    const spec = specOf([segment('s_1'), segment('s_2')]);
    const dir = tmp();
    const staged = stageRepair(spec, dir);
    expect(staged.skillsDir).toBe(path.join(dir, 'skills'));
    expect(fs.existsSync(staged.flowFile)).toBe(true);
    // The store the run will mutate is the staged one — a fresh SkillStore
    // opened on that dir sees exactly the spec's segments and nothing else.
    const store = new SkillStore(staged.skillsDir);
    expect(store.list(spec.origin).map((s) => s.id).sort()).toEqual(['s_1', 's_2']);
    expect(store.origins()).toEqual([spec.origin]);
    const flow = JSON.parse(fs.readFileSync(staged.flowFile, 'utf8'));
    expect(flow.name).toBe('demo');
    expect(flow.steps[0].skill).toBe('s_1'); // the chain starts at segment 0
  });

  it('round-trips: reloading an untouched staged workspace reproduces the spec', () => {
    const spec = specOf([segment('s_1'), segment('s_2')]);
    const staged = stageRepair(spec, tmp());
    const { spec: back, warnings } = reloadStaged(staged);
    expect(warnings).toEqual([]);
    expect(back).toEqual(spec);
    expect(describeSpecChanges(spec, back)).toEqual(['02-add: no change']);
  });

  it('sees a promotion made in the staged store, exactly as the repair pass would', () => {
    const spec = specOf([segment('s_1')]);
    const staged = stageRepair(spec, tmp());
    // What promoteFallback does to the store, done by hand: the run proved the
    // role fallback resolves, so it becomes the primary.
    const store = new SkillStore(staged.skillsDir);
    const skill = store.get('s_1')!;
    const c = skill.steps[0].locators.target;
    c.unshift(c.splice(1, 1)[0]);
    store.put(skill);
    const after = reloadStaged(staged).spec;
    const lines = describeSpecChanges(spec, after);
    expect(lines[0]).toContain("candidate promoted: page.getByRole('button', { name: 'Add part', exact: true }) now primary (was #1)");
  });

  it('sees a re-pin the run wrote back into the staged flow file', () => {
    const spec = specOf([segment('s_1')]);
    const staged = stageRepair(spec, tmp());
    const store = new SkillStore(staged.skillsDir);
    const variant = JSON.parse(JSON.stringify(store.get('s_1')!));
    variant.id = 's_1~repair';
    variant.status = 'validated';
    variant.variantOf = 's_1';
    variant.steps[0].locators.target.unshift({ kind: 'testid', attr: 'data-testid', value: 'part-attach' });
    store.put(variant);
    // runFlow's own write-back: the flow file's step now points at the variant.
    const flow = JSON.parse(fs.readFileSync(staged.flowFile, 'utf8'));
    flow.steps[0].skill = 's_1~repair';
    fs.writeFileSync(staged.flowFile, JSON.stringify(flow, null, 2));

    const after = reloadStaged(staged).spec;
    const lines = describeSpecChanges(spec, after);
    expect(lines[0]).toBe('02-add: step re-pinned to variant s_1~repair (was s_1)');
    expect(lines[1]).toContain("new locator: page.getByTestId('part-attach') (model-proposed variant s_1~repair)");
  });

  it('carries a store the emitted IR can be rebuilt from without the original spec object', () => {
    const spec = specOf([segment('s_1')]);
    const staged = stageRepair(spec, tmp());
    const flow = JSON.parse(fs.readFileSync(staged.flowFile, 'utf8'));
    const { spec: rebuilt } = flowToSpec(flow, new SkillStore(staged.skillsDir));
    expect(rebuilt).toEqual(spec);
  });
});

// Repair and rerecord verify a flow through the DAEMON, whose recipes are the
// machine's component store as it stands now, then re-emit from a staged store
// that never held a snapshot. The written file must carry the snapshot those
// runs executed with, and say so when it moved.
describe('carryRecipeSnapshot', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const storeWith = (recipes: Recipe[]): ComponentStore => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-carry-recipes-'));
    dirs.push(dir);
    const file = path.join(dir, 'components.json');
    if (recipes.length) fs.writeFileSync(file, JSON.stringify({ version: 1, recipes }));
    return new ComponentStore(file);
  };
  const learned: Recipe = {
    id: 'r_learn1', family: 'monaco', intent: 'set-value',
    steps: [{ action: 'click' }, { action: 'insertText', text: '{{value}}' }, { action: 'settle', ms: 300 }],
    verifyRead: '.view-lines', status: 'validated',
    stats: { uses: 3, successes: 3, origins: { 'http://127.0.0.1:4180': 3 }, failStreak: 0, created: 't' },
    provenance: { session: 'sess-1', created: 't' },
  };
  const seeds = () => snapshotRecipes(seedRecipes()).recipes;
  const flowRegion = (source: string) => /\/\/ @sitelooper-flow-begin\n([\s\S]*?)\n\/\/ @sitelooper-flow-end/.exec(source)![1];
  /** What repair's reloadStaged hands back: the same IR, no snapshot. */
  const reloaded = (spec: SpecFlow): SpecFlow => {
    const copy = clone(spec);
    delete copy.recipes;
    return copy;
  };

  it('adopts a store snapshot that differs from the file, with a change line per recipe that moved', () => {
    const before = { ...specOf([segment('s_1')]), recipes: seeds() };
    const after = reloaded(before);
    const { changes, diagnostics } = carryRecipeSnapshot(before.recipes, after, storeWith([learned]));
    expect(changes).toEqual([`recipes: monaco/set-value ${seedRecipeId('monaco', 'set-value')} -> r_learn1`]);
    expect(after.recipes!.recipes.find((r) => r.family === 'monaco' && r.intent === 'set-value')!.id).toBe('r_learn1');
    // ...and what a compile would say about the store it now carries
    expect(diagnostics.map((d) => d.line)).toEqual([
      'recipe snapshot: monaco/set-value: uses learned recipe r_learn1 learned in session sess-1 (validated) rather than the shipped seed; the artifact carries it as data',
    ]);
    expect(flowRegion(emitFlowFile(after, { tier: 'plain' }).source)).toContain('"id": "r_learn1"');
  });

  it('names a recipe the store no longer offers as removed', () => {
    const before = { ...specOf([segment('s_1')]), recipes: seeds() };
    const demoted = seedRecipes().find((r) => r.family === 'codemirror6' && r.intent === 'set-value')!;
    demoted.status = 'demoted';
    demoted.stats.failStreak = 2;
    const after = reloaded(before);
    const { changes, diagnostics } = carryRecipeSnapshot(before.recipes, after, storeWith([demoted]));
    expect(changes).toEqual([`recipes: codemirror6/set-value removed ${demoted.id} (the component store has no usable recipe for it)`]);
    expect(diagnostics.map((d) => d.code)).toEqual(['recipe-snapshot', 'recipe-snapshot']);
  });

  it('keeps an identical snapshot as it was: no change line, no warning, a byte-equal FLOW', () => {
    const before = { ...specOf([segment('s_1')]), recipes: seeds() };
    const original = emitFlowFile(before, { tier: 'plain' }).source;
    const after = reloaded(before);
    expect(carryRecipeSnapshot(before.recipes, after, storeWith([]))).toEqual({ changes: [], diagnostics: [] });
    expect(after.recipes).toBe(before.recipes);
    expect(flowRegion(emitFlowFile(after, { tier: 'plain' }).source)).toBe(flowRegion(original));
  });

  it('a file that predates snapshots gets one, a change line, and a warning that type/select now go through recipes', () => {
    const before = specOf([segment('s_1')]);
    const after = reloaded(before);
    const { changes, diagnostics } = carryRecipeSnapshot(undefined, after, storeWith([]));
    expect(after.recipes).toEqual(seeds());
    expect(changes).toEqual(['recipes: the file carried no recipe snapshot; it now carries the one the verification run(s) used']);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ code: 'recipe-snapshot', severity: 'warning' });
    expect(diagnostics[0].line).toContain('predates recipe snapshots');
    expect(diagnostics[0].line).toContain('shipped seed recipes');
    expect(diagnostics[0].line).toContain('type and select go through recipes');
    expect(diagnostics[0].line).toContain('replaces its content rather than appending');
    expect(diagnostics[0].fix).toContain('sitelooper compile');
    // against a store that has moved on, the moved recipe is named too
    const again = reloaded(before);
    expect(carryRecipeSnapshot(undefined, again, storeWith([learned])).changes).toEqual([
      'recipes: the file carried no recipe snapshot; it now carries the one the verification run(s) used',
      `recipes: monaco/set-value ${seedRecipeId('monaco', 'set-value')} -> r_learn1`,
    ]);
  });

  it('leaves a flow that never fills, types or selects exactly as it was — loop bodies are looked into', () => {
    const clickOnly = segment('s_1');
    clickOnly.steps = clickOnly.steps.filter((s) => s.tool !== 'fill');
    const plain = specOf([clickOnly]);
    const after = reloaded(plain);
    expect(carryRecipeSnapshot(undefined, after, storeWith([learned]))).toEqual({ changes: [], diagnostics: [] });
    expect('recipes' in after).toBe(false);
    // a fill inside a loop body counts
    const looped = segment('s_2');
    looped.steps = [{ tool: 'loop', args: {}, locators: {}, body: segment('s_x').steps, max: 3 }];
    const inLoop = reloaded(specOf([looped]));
    expect(carryRecipeSnapshot(undefined, inLoop, storeWith([])).changes).toHaveLength(1);
    expect(inLoop.recipes).toEqual(seeds());
  });
});

// A segment's page fingerprint rides the same carry-forward as the recipe
// snapshot: repair and rerecord rebuild the spec from a staged store, and the
// written file must keep the file's vector unless the skill the run used
// recorded a different one.
describe('carryFingerprints', () => {
  const vector = (k: number) => Array.from({ length: FINGERPRINT_DIMS }, (_, i) => (i % k === 0 ? 0.2 : 0));
  const fingerprinted = (id: string, fingerprint: number[], extra: Partial<SpecSegment> = {}) =>
    segment(id, { preconditions: { urlPattern: 'http://127.0.0.1:4180/#/tickets/:id', fingerprint }, ...extra });
  const flowRegion = (source: string) => /\/\/ @sitelooper-flow-begin\n([\s\S]*?)\n\/\/ @sitelooper-flow-end/.exec(source)![1];

  it('survives repair staging on its own, and an unchanged file re-emits byte-equal with nothing to say', () => {
    const before = specOf([fingerprinted('s_1', vector(3))]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-carry-fp-'));
    try {
      const after = reloadStaged(stageRepair(before, dir)).spec;
      expect(after).toEqual(before);
      expect(carryFingerprints(before, after)).toEqual({ changes: [], diagnostics: [] });
      expect(emitFlowFile(after, { tier: 'plain' }).source).toBe(emitFlowFile(before, { tier: 'plain' }).source);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('carries the file\'s vector onto a rebuilt segment that lost it, at the same start pattern only', () => {
    const before = specOf([fingerprinted('s_1', vector(3))]);
    const lost = specOf([segment('s_1')]);
    expect(carryFingerprints(before, lost)).toEqual({ changes: [], diagnostics: [] });
    expect(lost).toEqual(before);
    // a re-pin to a variant keeps the page the vector describes
    const variant = specOf([segment('s_1~repair')]);
    carryFingerprints(before, variant);
    expect(variant.steps[0].segments[0].preconditions.fingerprint).toEqual(vector(3));
    // a segment that now starts elsewhere is another page: the vector is not
    // carried, but the gate is not loosened silently either (see below)
    const moved = specOf([segment('s_2', { preconditions: { urlPattern: 'http://127.0.0.1:4180/#/parts' } })]);
    carryFingerprints(before, moved);
    expect(moved.steps[0].segments[0].preconditions).toEqual({ urlPattern: 'http://127.0.0.1:4180/#/parts', fingerprinted: true });
  });

  it('keeps the legacy flag when repair widened the start pattern, and says to recompile', () => {
    const before = specOf([segment('s_1', { preconditions: { urlPattern: 'http://127.0.0.1:4180/#/tickets/7', fingerprinted: true } })]);
    const widened = specOf([segment('s_1', { preconditions: { urlPattern: 'http://127.0.0.1:4180/#/tickets/:id' } })]);
    const { changes, diagnostics } = carryFingerprints(before, widened);
    expect(widened.steps[0].segments[0].preconditions).toEqual({ urlPattern: 'http://127.0.0.1:4180/#/tickets/:id', fingerprinted: true });
    expect(changes).toEqual([]);
    expect(diagnostics).toEqual([expect.objectContaining({ code: 'unmeasured-precondition', step: '02-add', severity: 'warning' })]);
    // and the re-emitted file still refuses the soft match it cannot measure
    const { source, warnings } = emitFlowFile(widened, { tier: 'plain' });
    expect(source).toContain("'02-add s_1', 'unmeasured');");
    expect(warnings).toEqual([diagnostics[0].line]);
  });

  it('does not carry a vector across a widened pattern, and falls back to the flag with a change line saying why', () => {
    const before = specOf([fingerprinted('s_1', vector(3), { preconditions: { urlPattern: 'http://127.0.0.1:4180/#/tickets/7', fingerprint: vector(3) } })]);
    const widened = specOf([segment('s_1', { preconditions: { urlPattern: 'http://127.0.0.1:4180/#/tickets/:id' } })]);
    const { changes, diagnostics } = carryFingerprints(before, widened);
    const pre = widened.steps[0].segments[0].preconditions;
    expect(pre.fingerprint).toBeUndefined();
    expect(pre.fingerprinted).toBe(true);
    expect(changes).toEqual([
      "fingerprint: 02-add segment s_1 does not carry the file's start-page fingerprint — it was recorded at http://127.0.0.1:4180/#/tickets/7 and the segment now starts at http://127.0.0.1:4180/#/tickets/:id, and the verification run's skill recorded none — so a soft url match is refused here until it is recompiled",
    ]);
    expect(diagnostics).toEqual([expect.objectContaining({ code: 'unmeasured-precondition', step: '02-add' })]);
  });

  it('says the file had only the flag, not none, when the run recorded a vector over a flagged segment', () => {
    const before = specOf([segment('s_1', { preconditions: { urlPattern: 'http://127.0.0.1:4180/#/tickets/:id', fingerprinted: true } })]);
    expect(carryFingerprints(before, specOf([fingerprinted('s_1', vector(5))])).changes).toEqual([
      "fingerprint: 02-add segment s_1 now carries the start-page fingerprint the verification run's skill recorded (the file had only the legacy fingerprinted flag, no vector)",
    ]);
  });

  /**
   * Segments of one chain share their template, so position is no evidence of
   * identity once a rerecord inserts or removes a segment: a segment is
   * matched by id, and by position only when it replaced its counterpart in
   * a chain of unchanged length.
   */
  describe('matching a rebuilt segment to the file', () => {
    it('matches by id when a rerecord inserts a segment before an existing one on the same template', () => {
      const before = specOf([fingerprinted('s_a', vector(3)), segment('s_b', { preconditions: { urlPattern: 'http://127.0.0.1:4180/#/tickets/:id', fingerprinted: true } })]);
      // [A, B] -> [X, A, B]: X is new, on the same start pattern and template as A
      const after = specOf([segment('s_x'), segment('s_a'), segment('s_b')]);
      const { changes, diagnostics } = carryFingerprints(before, after);
      const [x, a, b] = after.steps[0].segments.map((s) => s.preconditions);
      expect(x).toEqual({ urlPattern: 'http://127.0.0.1:4180/#/tickets/:id' });
      expect(a.fingerprint).toEqual(vector(3));
      expect(a.fingerprinted).toBeUndefined();
      expect(b).toEqual({ urlPattern: 'http://127.0.0.1:4180/#/tickets/:id', fingerprinted: true });
      expect(changes).toEqual([]);
      expect(diagnostics.map((d) => d.line)).toEqual([expect.stringContaining('segment s_b')]);
    });

    it('carries nothing positionally when the chain changed length under new ids', () => {
      const before = specOf([fingerprinted('s_a', vector(3)), segment('s_b', { preconditions: { urlPattern: 'http://127.0.0.1:4180/#/tickets/:id', fingerprinted: true } })]);
      // [A, B] -> [A', X, B']: all new ids, one template — position says nothing
      const after = specOf([segment('s_a2'), segment('s_x'), segment('s_b2')]);
      expect(carryFingerprints(before, after)).toEqual({ changes: [], diagnostics: [] });
      for (const s of after.steps[0].segments) expect(s.preconditions).toEqual({ urlPattern: 'http://127.0.0.1:4180/#/tickets/:id' });
    });

    it('does not carry by position onto a new segment while the file\'s segment at that position is still in the rebuild', () => {
      const before = specOf([fingerprinted('s_a', vector(3)), segment('s_b')]);
      // [A, B] -> [X, A]: same length, but A moved rather than being replaced
      const after = specOf([segment('s_x'), segment('s_a')]);
      carryFingerprints(before, after);
      expect(after.steps[0].segments[0].preconditions).toEqual({ urlPattern: 'http://127.0.0.1:4180/#/tickets/:id' });
      expect(after.steps[0].segments[1].preconditions.fingerprint).toEqual(vector(3));
    });

    it('carries by position onto a replacement of equal template in a chain of unchanged length', () => {
      const before = specOf([fingerprinted('s_a', vector(3)), fingerprinted('s_b', vector(5))]);
      const after = specOf([segment('s_a'), segment('s_b~repair')]);
      carryFingerprints(before, after);
      expect(after.steps[0].segments[1].preconditions.fingerprint).toEqual(vector(5));
      // another template in that slot is another procedure: nothing carried
      const other = specOf([segment('s_a'), segment('s_c', { template: 'remove a part named {{v1}}' })]);
      carryFingerprints(before, other);
      expect(other.steps[0].segments[1].preconditions).toEqual({ urlPattern: 'http://127.0.0.1:4180/#/tickets/:id' });
    });
  });

  it('keeps the vector the run\'s skill recorded, with a change line, when it differs or the file had none', () => {
    const before = specOf([fingerprinted('s_1', vector(3))]);
    const after = specOf([fingerprinted('s_1', vector(5))]);
    expect(carryFingerprints(before, after)).toEqual({
      changes: ["fingerprint: 02-add segment s_1 carries the start-page fingerprint the verification run's skill recorded (it differs from the file's)"],
      diagnostics: [],
    });
    expect(after.steps[0].segments[0].preconditions.fingerprint).toEqual(vector(5));
    const none = specOf([segment('s_1')]);
    expect(carryFingerprints(none, clone(after)).changes).toEqual([
      "fingerprint: 02-add segment s_1 now carries the start-page fingerprint the verification run's skill recorded (the file had none)",
    ]);
  });

  it('keeps the legacy flag of an old file, which still cannot be measured, and says to recompile', () => {
    const before = specOf([segment('s_1', { preconditions: { urlPattern: 'http://127.0.0.1:4180/#/tickets/:id', fingerprinted: true } })]);
    const after = specOf([segment('s_1')]);
    const { changes, diagnostics } = carryFingerprints(before, after);
    expect(changes).toEqual([]);
    expect(after).toEqual(before);
    expect(diagnostics).toEqual([expect.objectContaining({ code: 'unmeasured-precondition', step: '02-add', severity: 'warning', fix: expect.stringMatching(/recompile/) })]);
    // the FLOW is what the old file carried, flag and all
    expect(flowRegion(emitFlowFile(after, { tier: 'plain' }).source)).toBe(flowRegion(emitFlowFile(before, { tier: 'plain' }).source));
  });

  it('is wired into repair beside the recipe snapshot, before the file is emitted', () => {
    const body = fs.readFileSync(path.resolve(__dirname, '../src/cli.ts'), 'utf8');
    const repair = body.slice(body.indexOf('async function repairFlowCommand'));
    expect(repair).toMatch(/const fingerprints = carryFingerprints\(before, finalSpec\);/);
    expect(repair.indexOf('carryFingerprints(')).toBeLessThan(repair.indexOf("emitFlowFile(finalSpec, { tier: 'plain' })"));
  });
});

// The `repair` command itself drives a browser, so what can be checked without
// one is its wiring: the same source-level approach test/spec-cli.test.ts takes
// (importing src/cli.ts would run main()).
describe('cli: repair command wiring', () => {
  const cliSource = fs.readFileSync(path.resolve(__dirname, '../src/cli.ts'), 'utf8') + fs.readFileSync(path.resolve(__dirname, '../src/cli/help.ts'), 'utf8');

  it('documents the command in USAGE', () => {
    expect(commandHelpText('repair')).toContain('repair <name.flow.ts> [--propose <proposal.json>]');
  });

  it('takes --converge as a value flag', () => {
    const valueFlags = cliSource.match(/const valueFlags = new Set\(\[([\s\S]*?)\]\);/);
    expect(valueFlags![1]).toMatch(/'converge'/);
  });

  it('dispatches "repair" before any session is spawned, like compile', () => {
    const dispatch = cliSource.indexOf("if (command === 'repair')");
    const spawnPoint = cliSource.indexOf('const conn = await connectOrSpawn(session, {');
    expect(dispatch).toBeGreaterThan(0);
    expect(dispatch).toBeLessThan(spawnPoint);
  });

  it('refuses a hand-edited file with the contracted message and exit 5', () => {
    expect(cliSource).toMatch(
      /this file was edited by hand or is not a sitelooper flow file; refusing to repair[\s\S]{0,40}, 5\)/,
    );
  });

  it('points the run at the staged store, never the user store', () => {
    expect(cliSource).toMatch(/process\.env\.SITELOOPER_SKILLS_DIR = staged\.skillsDir;/);
  });

  it('exits 3 without writing when the converge gate fails', () => {
    expect(cliSource).toMatch(/not converged: \$\{bad\.join\(', '\)\}/);
    expect(cliSource).toMatch(/console\.error\(`not converged[\s\S]{0,80}process\.exit\(3\)/);
  });

  it('writes the recipe snapshot the convergence runs used, and reports the change beside the others', () => {
    const body = cliSource.slice(cliSource.indexOf('async function repairFlowCommand'));
    expect(body).not.toMatch(/finalSpec\.recipes = before\.recipes/);
    expect(body).toMatch(/const carried = carryRecipeSnapshot\(before\.recipes, finalSpec, new ComponentStore\(\)\);/);
    expect(body).toMatch(/changes: \[\.\.\.diff\.lines, \.\.\.evidenceLines, \.\.\.recipeLines\]/);
    // computed after the last converge run, before the file is emitted
    expect(body.indexOf('carryRecipeSnapshot(')).toBeGreaterThan(body.indexOf('for (let i = 1; i <= converge; i++)'));
    expect(body.indexOf('carryRecipeSnapshot(')).toBeLessThan(body.indexOf("emitFlowFile(finalSpec, { tier: 'plain' })"));
  });

  it('never writes the .spec.ts or the flow file: it stages a candidate and saves a proposal', () => {
    const body = cliSource.slice(cliSource.indexOf('async function repairFlowCommand'), cliSource.indexOf('// --- rerecord one step'));
    expect(body).not.toMatch(/emitSpecFile|\.spec\.ts'/);
    expect(body).not.toMatch(/fs\.writeFileSync\((?:outFile|file),/);
    expect(body).toContain('const candidate = stageProposal(file, emitted.files);');
    expect(body).toContain('const proposalFile = repairProposalFile(file, flags);');
  });
});

describe('mintVars', () => {
  it('replaces every {n} in a var value with the run number and leaves other values alone', async () => {
    const { mintVars } = await import('../src/spec/repair.js');
    expect(mintVars({ runid: 'fix-{n}', other: 'x' }, 0)).toEqual({ runid: 'fix-0', other: 'x' });
    expect(mintVars({ runid: '{n}-{n}' }, 3)).toEqual({ runid: '3-3' });
  });
});

// The in-session drain: `repair` asks the DAEMON to drain, on the same
// connection, before the session stops — a cold browser gets the login page
// for every authenticated url and cannot reach a run-minted one at all. Source
// level, like the tests above: importing src/cli.ts runs main().
describe('in-session drain wiring', () => {
  const cliSource = fs.readFileSync(path.resolve(__dirname, '../src/cli.ts'), 'utf8') + fs.readFileSync(path.resolve(__dirname, '../src/cli/help.ts'), 'utf8');
  const serverSource = fs.readFileSync(path.resolve(__dirname, '../src/daemon/server.ts'), 'utf8');
  const protocolSource = fs.readFileSync(path.resolve(__dirname, '../src/shared/protocol.ts'), 'utf8');
  const skillsRepair = fs.readFileSync(path.resolve(__dirname, '../src/skills/repair.js'.replace('.js', '.ts')), 'utf8');

  it('"patch" is a protocol command and a daemon case', () => {
    expect(protocolSource).toMatch(/\|\s*'patch'/);
    expect(serverSource).toMatch(/case 'patch': \{/);
  });

  it('the daemon drains on ITS store and ITS live page', () => {
    const body = serverSource.slice(serverSource.indexOf("case 'patch': {"), serverSource.indexOf("case 'stop': {"));
    expect(body).toMatch(/const store = this\.browser\.learn;/);
    expect(body).toMatch(/const page = await this\.browser\.getPage\(\);/);
    expect(body).toMatch(/propose: cascadeProposer\(this\.systemOne\(\), llmProposer\(provider\)/);
    expect(body).toMatch(/this\.recoveryProvider\(model\)/); // --model M reaches the proposer
  });

  it('the run puts the fallback cause on the STEP, not only on a ticket', () => {
    // A ticket is filed only when a pinned skill was actually INVOKED, so a
    // skill that refused the page it was handed (sp4od 06-open) recovered,
    // learned a new skill and left no record of why anywhere.
    expect(protocolSource).toMatch(/export interface FlowStepResult \{/);
    expect(protocolSource).toMatch(/recovered\?: boolean;/);
    expect(protocolSource).toMatch(/fellBack\?: string;/);
    const push = serverSource.slice(serverSource.indexOf('      stepResults.push({\n        id: step.id,'));
    expect(push.slice(0, 900)).toContain('...(recovered ? { fellBack } : {})');
  });

  it('the run writes the concrete url onto every ticket it files', () => {
    expect(serverSource).toMatch(/const pageUrl = sk\.replayUrl;/);
    expect(serverSource).toMatch(/\.\.\.\(pageUrl \? \{ pageUrl \} : \{\}\)/);
  });

  it('the drain helpers live in skills/repair.ts, shared by all three callers', () => {
    expect(skillsRepair).toMatch(/export async function drainDrift/);
    expect(skillsRepair).toMatch(/export function llmProposer/);
    expect(skillsRepair).toMatch(/export function repairPageUrl/);
    expect(cliSource).toMatch(/import \{ drainDrift, llmProposer, triage, type DrainSummary, type DriftTicket \} from '\.\/skills\/repair\.js';/);
    // ...and no longer in cli.ts.
    expect(cliSource).not.toMatch(/^async function drainDrift/m);
    expect(cliSource).not.toMatch(/^function llmProposer/m);
  });

  it('repair patches on the SAME connection, before the session is stopped', () => {
    const body = cliSource.slice(cliSource.indexOf('async function runStagedFlow'), cliSource.indexOf('function runResetCmd'));
    const runAt = body.indexOf("request(conn, 'run'");
    const patchAt = body.indexOf("'patch',");
    const stopAt = body.indexOf('stopSessionQuietly(session)');
    expect(runAt).toBeGreaterThan(0);
    expect(patchAt).toBeGreaterThan(runAt);
    expect(stopAt).toBeGreaterThan(patchAt);
  });

  it('passes --model through to the drain (repair always proposes: never a dry-run drain)', () => {
    expect(cliSource).toContain("drain: { dryRun: false, model: flags.get('model') ? String(flags.get('model')) : undefined }");
    expect(cliSource).toMatch(/dryRun: opts\.drain\.dryRun, model: opts\.drain\.model/);
  });

  it('the standalone --drift path says it is the cold one', () => {
    expect(cliSource).toContain('repair-procedures --drift');
    expect(cliSource).toContain('repair <name.flow.ts> [--propose');
  });
});

describe('expectation loss on a repair variant', () => {
  it('is reported for review, not refused — patchSegment drops it by construction', () => {
    const before = specOf([segment('s_1')]);
    // A variant: new id, model-proposed locator first, and the recorded
    // page-change expectation gone (it named the control that moved).
    const after = specOf([segment('s_1~repair')]);
    after.steps[0].segments[0].steps[0].locators.target.unshift({ kind: 'testid', attr: 'data-testid', value: 'part-attach' } as never);
    delete after.steps[0].segments[0].steps[0].expect;
    const diff = diffSpecChanges(before, after);
    expect(diff.droppedExpectations).toEqual([]);
    expect(diff.weakenedByVariant).toHaveLength(1);
    expect(diff.lines.some((l) => l.includes('REVIEW — the repair variant no longer asserts'))).toBe(true);
  });

  it('but the same loss with no variant behind it stays a refusal', () => {
    const before = specOf([segment('s_1')]);
    const after = clone(before);
    delete after.steps[0].segments[0].steps[0].expect;
    const diff = diffSpecChanges(before, after);
    expect(diff.weakenedByVariant).toEqual([]);
    expect(diff.droppedExpectations).toHaveLength(1);
  });
});

describe('foldPatchedVariants', () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sitelooper-fold-'));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  /** A staged workspace whose skill has been patched: variant stored beside the original. */
  const staged = () => {
    const spec = specOf([segment('s_1')]);
    const st = stageRepair(spec, tmp());
    const store = new SkillStore(st.skillsDir);
    const variant = JSON.parse(JSON.stringify(store.get('s_1')!));
    variant.id = 's_1~repair';
    variant.variantOf = 's_1';
    variant.status = 'provisional';
    delete variant.steps[0].expect; // patchSegment drops it
    variant.steps[0].locators.target.unshift({ kind: 'testid', attr: 'data-testid', value: 'part-attach' });
    store.put(variant);
    return { spec, st, store };
  };

  it('puts the proposal first in the REAL chain and drops the variant', () => {
    const { spec, st, store } = staged();
    const lines = foldPatchedVariants(store, [{ skill: 's_1', step: '1', key: 'target', variant: 's_1~repair' }]);
    expect(lines[0]).toContain("page.getByTestId('part-attach') folded in as primary");
    expect(store.get('s_1~repair')).toBeNull();
    const after = reloadStaged(st).spec;
    // One segment, not two: the whole point — a mid-chain variant used to
    // compile as an extra segment beside the drifted one.
    expect(after.steps[0].segments).toHaveLength(1);
    const chain = after.steps[0].segments[0].steps[0].locators.target;
    expect(chain.map((c) => (c as { kind: string }).kind)).toEqual(['testid', 'testid', 'role', 'css']);
    expect((chain[0] as { value: string }).value).toBe('part-attach');
    expect(describeSpecChanges(spec, after)[0]).toContain("new locator: page.getByTestId('part-attach') (model-proposed)");
  });

  it('keeps the dead candidate in the chain, and the step expectation intact', () => {
    const { spec, st, store } = staged();
    foldPatchedVariants(store, [{ skill: 's_1', step: '1', key: 'target', variant: 's_1~repair' }]);
    const after = reloadStaged(st).spec;
    expect(after.steps[0].segments[0].steps[0].expect).toEqual(spec.steps[0].segments[0].steps[0].expect);
    expect(diffSpecChanges(spec, after).droppedExpectations).toEqual([]);
    expect(diffSpecChanges(spec, after).weakenedByVariant).toEqual([]);
  });

  it('is idempotent and says so when the ticket no longer maps', () => {
    const { st, store } = staged();
    const rows = [{ skill: 's_1', step: '1', key: 'target', variant: 's_1~repair' }];
    foldPatchedVariants(store, rows);
    expect(foldPatchedVariants(store, rows)[0]).toContain('could not fold');
    expect(reloadStaged(st).spec.steps[0].segments[0].steps[0].locators.target).toHaveLength(4);
  });
});

// The evidence codemod is the one repair action notes/PLAN-self-updating-spec.md
// calls "cheap, no model": reorder / retire from sidecar evidence, never a
// guess. Every rule it has is stated here directly, because the live proof
// (fwrd42's 06-report, which filed the same ticket on every run until the
// chronically-missing candidate was retired) costs a browser and ten minutes.
describe('orderByEvidence', () => {
  const c = (over: Record<string, unknown>) => ({ kind: 'role', role: 'button', name: 'x', ...over }) as never as LocatorCandidate;
  const scoped = (over: Record<string, unknown> = {}) => c({ kind: 'scoped', container: 'tr', hasText: 'A', selector: 'button', ...over });
  const css = (selector: string, over: Record<string, unknown> = {}) => c({ kind: 'css', selector, ...over });
  const names = (list: LocatorCandidate[]) => list.map((x) => candidateExpr(x));

  it('leaves a chain with no evidence exactly as recorded', () => {
    const chain = [scoped(), c({ name: 'Delete' }), css('tr:nth-of-type(1) button')];
    expect(orderByEvidence(chain)).toEqual(chain);
  });

  it('sorts a demonstrated-volatile candidate last: never hit, missed twice', () => {
    const dead = c({ name: 'Delete', seen: { hit: 0, miss: 2 } });
    const chain = [dead, c({ name: 'Remove' }), css('td button')];
    expect(names(orderByEvidence(chain))).toEqual([
      "page.getByRole('button', { name: 'Remove', exact: true })",
      "page.locator('td button')",
      "page.getByRole('button', { name: 'Delete', exact: true })",
    ]);
  });

  it('keeps a candidate that missed ONCE where it was — one miss is a transient', () => {
    const chain = [c({ name: 'Delete', seen: { hit: 0, miss: 1 } }), c({ name: 'Remove' })];
    expect(orderByEvidence(chain)).toEqual(chain);
  });

  it('puts a candidate that has resolved ahead of one that has only missed', () => {
    const chain = [c({ name: 'Delete', seen: { hit: 0, miss: 2 } }), c({ name: 'Remove', seen: { hit: 3, miss: 0 } })];
    expect(names(orderByEvidence(chain))[0]).toBe("page.getByRole('button', { name: 'Remove', exact: true })");
  });

  it('breaks an evidence tie by specOf class, then by recorded order', () => {
    // All three carry the same verdict, so nothing may move: identity first,
    // handle next, path last is both specOf's order and the recorded one.
    const chain = [scoped(), c({ name: 'Delete' }), css('div > button')];
    expect(orderByEvidence(chain)).toEqual(chain);
    // Same verdict, recorded the other way round: the class order decides.
    const shuffled = [css('div > button'), c({ name: 'Delete' }), scoped()];
    expect(names(orderByEvidence(shuffled))).toEqual([
      "page.locator('tr', { hasText: 'A' }).locator('button')",
      "page.getByRole('button', { name: 'Delete', exact: true })",
      "page.locator('div > button')",
    ]);
  });

  it('never floats a structural path over an identity/handle candidate that has hits', () => {
    // The structural path is the ONLY thing with a recorded hit, and it still
    // does not become primary: a css path names a position, not a control, and
    // promoting one on evidence is how a chain stops testing what it says it
    // tests (fwrd26l retired two identity anchors that way).
    const anchor = c({ name: 'Delete', seen: { hit: 2, miss: 0 } });
    const path = css('tr:nth-of-type(1) button', { seen: { hit: 5, miss: 0 } });
    expect(names(orderByEvidence([anchor, path]))[0]).toBe("page.getByRole('button', { name: 'Delete', exact: true })");
    expect(names(orderByEvidence([path, anchor]))[0]).toBe("page.getByRole('button', { name: 'Delete', exact: true })");
  });

  it('lets a structural path rise only when nothing non-structural has ever resolved', () => {
    const path = css('tr:nth-of-type(1) button', { seen: { hit: 1, miss: 0 } });
    const dead = c({ name: 'Delete', seen: { hit: 0, miss: 2 } });
    expect(names(orderByEvidence([dead, path]))[0]).toBe("page.locator('tr:nth-of-type(1) button')");
  });
});

describe('foldTicketEvidence / reorderByEvidence', () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sitelooper-evidence-test-'));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  const ticket = (over: Partial<DriftTicket> = {}): DriftTicket => ({
    flow: 'demo',
    step: '02-add',
    skill: 's_1',
    atStep: '1',
    key: 'target',
    similarity: 1,
    missedLocator: "page.getByTestId('add-part')",
    fallbackUsed: null,
    recovered: false,
    ...over,
  });

  const staged = () => {
    const s = stageRepair(specOf([segment('s_1')]), tmp());
    return new SkillStore(s.skillsDir);
  };

  it('banks a miss for a DEAD chain — the case replay itself banks nothing for', () => {
    const store = staged();
    expect(foldTicketEvidence(store, [ticket()])).toBe(1);
    expect(store.get('s_1')!.steps[0].locators.target[0].seen).toEqual({ hit: 0, miss: 1 });
  });

  it('banks a miss when a STRUCTURAL fallback won: the win is not trusted, the miss still happened', () => {
    const store = staged();
    const t = ticket({ fallbackUsed: "page.locator('#view > section > header > button')", fallbackIndex: 2 });
    expect(foldTicketEvidence(store, [t])).toBe(1);
    expect(store.get('s_1')!.steps[0].locators.target[0].seen).toEqual({ hit: 0, miss: 1 });
  });

  it('leaves a structural fallthrough the replay already banked (an ambiguous named primary, fwen9-luna) alone', () => {
    const store = staged();
    const t = ticket({ fallbackUsed: "page.locator('#view > section > header > button')", fallbackIndex: 2, banked: true });
    expect(foldTicketEvidence(store, [t])).toBe(0);
    expect(store.get('s_1')!.steps[0].locators.target[0].seen).toBeUndefined();
  });

  it('never invents a hit — only ever a miss', () => {
    const store = staged();
    foldTicketEvidence(store, [ticket(), ticket(), ticket()]);
    const seen = store.get('s_1')!.steps[0].locators.target.map((c) => c.seen);
    expect(seen.every((s) => (s?.hit ?? 0) === 0)).toBe(true);
  });

  it('leaves a non-structural fallthrough alone — replay already banked that one', () => {
    const store = staged();
    const t = ticket({ fallbackUsed: "page.getByRole('button', { name: 'Add part', exact: true })", fallbackIndex: 1 });
    expect(foldTicketEvidence(store, [t])).toBe(0);
    expect(store.get('s_1')!.steps[0].locators.target[0].seen).toBeUndefined();
  });

  it('counts one miss per RUN, not one per loop iteration', () => {
    const store = staged();
    // A folded loop files the same ticket under 1.1.x, 1.2.x, ... — the same
    // bad locator seen once, not nine times.
    expect(foldTicketEvidence(store, [ticket(), ticket(), ticket()])).toBe(1);
    expect(store.get('s_1')!.steps[0].locators.target[0].seen).toEqual({ hit: 0, miss: 1 });
  });

  it('matches a ticket against a SLOTTED candidate, whose expression carries {{v1}}', () => {
    const store = staged();
    const skill = store.get('s_1')!;
    skill.steps[0].locators.target.unshift({ kind: 'text', text: '{{v1}}' } as never);
    store.put(skill);
    // The ticket recorded the expression with this run's parameter filled in.
    const n = foldTicketEvidence(store, [ticket({ missedLocator: "page.getByText('Part A', { exact: true })" })]);
    expect(n).toBe(1);
    expect(store.get('s_1')!.steps[0].locators.target[0].seen).toEqual({ hit: 0, miss: 1 });
  });

  it('retires a chronic candidate on its SECOND run and says so in the change list', () => {
    const store = staged();
    foldTicketEvidence(store, [ticket()]);
    expect(reorderByEvidence(store)).toEqual([]); // one miss is a transient
    foldTicketEvidence(store, [ticket()]);
    const lines = reorderByEvidence(store);
    // The chain also reordered: the retired testid is now behind the two that
    // still have no verdict against them.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      "candidate retired: page.getByTestId('add-part') — missed 2 run(s), never hit; now last — s_1 step 1 target",
    );
    const chain = store.get('s_1')!.steps[0].locators.target;
    expect(candidateExpr(chain[chain.length - 1])).toBe("page.getByTestId('add-part')");
  });

  it('reports a retirement even when nothing can move — a chain of one', () => {
    // The fwrd42 case exactly: `wait_for` on one text candidate. Nothing to
    // reorder, and the retirement is the whole news, because from the next run
    // on that miss stops counting against the converge gate.
    const store = staged();
    const skill = store.get('s_1')!;
    skill.steps[0].locators.target = [{ kind: 'text', text: 'Part A' }] as never;
    store.put(skill);
    const t = ticket({ missedLocator: "page.getByText('Part A', { exact: true })" });
    foldTicketEvidence(store, [t]);
    foldTicketEvidence(store, [t]);
    expect(reorderByEvidence(store)).toEqual([
      "candidate retired: page.getByText('Part A', { exact: true }) — missed 2 run(s), never hit; now last — s_1 step 1 target",
    ]);
  });

  it('says each retirement once across a whole repair, not once per run', () => {
    const store = staged();
    const reported = new Set<string>();
    foldTicketEvidence(store, [ticket()]);
    foldTicketEvidence(store, [ticket()]);
    expect(reorderByEvidence(store, reported)).toHaveLength(1);
    // A third run re-observes the same miss; the change list has said it.
    foldTicketEvidence(store, [ticket()]);
    expect(reorderByEvidence(store, reported)).toEqual([]);
  });

  it('is idempotent: a second pass over an already-ordered store moves nothing', () => {
    const store = staged();
    foldTicketEvidence(store, [ticket()]);
    foldTicketEvidence(store, [ticket()]);
    const reported = new Set<string>();
    expect(reorderByEvidence(store, reported)).toHaveLength(1);
    const order = store.get('s_1')!.steps[0].locators.target.map((c) => candidateExpr(c));
    reorderByEvidence(store, reported);
    expect(store.get('s_1')!.steps[0].locators.target.map((c) => candidateExpr(c))).toEqual(order);
  });
});

describe('ticketIsNews (the converge gate rule)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const staged = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sitelooper-gate-test-'));
    dirs.push(d);
    return new SkillStore(stageRepair(specOf([segment('s_1')]), d).skillsDir);
  };
  const ticket = (over: Partial<DriftTicket> = {}): DriftTicket => ({
    flow: 'demo', step: '02-add', skill: 's_1', atStep: '1', key: 'target',
    similarity: 1, missedLocator: "page.getByTestId('add-part')", fallbackUsed: null, recovered: false, ...over,
  });

  it('is not news for a step that was recorded without any locator', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitelooper-news-'));
    const store = new SkillStore(dir);
    store.put({
      id: 's_r', origin: 'http://app.test', template: 'verify', params: {},
      preconditions: { urlPattern: 'http://app.test/' },
      steps: [{ tool: 'read', args: { target: '(read-back)', what: 'text' }, locators: { target: [] } }],
      stats: { uses: 1, successes: 1, partial: 0, created: 'now', failedAtStep: {}, fallthroughs: 0 },
      status: 'validated', provenance: { session: 's', instruction: 'verify', created: 'now' },
    });
    expect(ticketIsNews(store, { flow: 'f', step: '07', skill: 's_r', atStep: '1', key: 'target', similarity: null, missedLocator: '(none recorded)', fallbackUsed: null, recovered: false })).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('counts a first miss: two runs is the cheapest evidence that is not one bad afternoon', () => {
    const store = staged();
    expect(ticketIsNews(store, ticket())).toBe(true);
    foldTicketEvidence(store, [ticket()]);
    expect(ticketIsNews(store, ticket())).toBe(true);
  });

  it('stops counting once the candidate is retired BY EVIDENCE — that is no longer drift', () => {
    const store = staged();
    foldTicketEvidence(store, [ticket()]);
    foldTicketEvidence(store, [ticket()]);
    reorderByEvidence(store);
    expect(ticketIsNews(store, ticket())).toBe(false);
  });

  it('still counts a miss on a candidate that has ever resolved', () => {
    const store = staged();
    const skill = store.get('s_1')!;
    skill.steps[0].locators.target[0].seen = { hit: 1, miss: 9 };
    store.put(skill);
    expect(ticketIsNews(store, ticket())).toBe(true);
  });

  it('counts a recovery with no locator to blame — very much news', () => {
    const store = staged();
    expect(ticketIsNews(store, ticket({ missedLocator: null, recovered: true, fellBack: 'no matching skill' }))).toBe(true);
  });

  it('counts a ticket it cannot map onto the store at all', () => {
    const store = staged();
    expect(ticketIsNews(store, ticket({ skill: 's_gone' }))).toBe(true);
    expect(ticketIsNews(store, ticket({ atStep: '99' }))).toBe(true);
  });
});

describe('cli: --reset-cmd and the evidence codemod wiring', () => {
  const cliSource = fs.readFileSync(path.resolve(__dirname, '../src/cli.ts'), 'utf8') + fs.readFileSync(path.resolve(__dirname, '../src/cli/help.ts'), 'utf8');

  it('takes --reset-cmd as a value flag, so the whole shell command survives parsing', () => {
    expect(cliSource).toMatch(/'converge',\s*\n\s*'reset-cmd',/);
  });

  it('documents it next to {n}, the other answer to run-to-run state', () => {
    expect(cliSource).toContain('prepare fresh state before each execution');
  });

  it('runs it through a shell and refuses to continue when it fails', () => {
    expect(cliSource).toMatch(/spawnSync\(cmd, \{ shell: true/);
    expect(cliSource).toContain('refusing to run against an app that was not reset');
  });

  it('resets before run 1 AND before every converge run', () => {
    expect(cliSource).toContain("runResetCmd(resetCmd, 'run 1', say)");
    expect(cliSource).toMatch(/for \(let i = 1; i <= converge; i\+\+\) \{\s*\n\s*runResetCmd\(resetCmd, `converge/);
  });

  it('folds ticket evidence and reorders after run 1 and after each converge run', () => {
    expect(cliSource.match(/foldTicketEvidence\(staged\.store/g)).toHaveLength(2);
    expect(cliSource.match(/reorderByEvidence\(staged\.store, retirementsReported\)/g)).toHaveLength(2);
  });

  it('carries ONE retirement set across the whole repair, so each is said once', () => {
    expect(cliSource).toContain('const retirementsReported = new Set<string>();');
  });

  it('prints the failing tickets, not just the step ids, when the gate does not hold', () => {
    expect(cliSource).toContain('for (const t of checkTickets) {');
  });

  it('gates the converge run on the store, so a retired candidate stops counting', () => {
    expect(cliSource).toContain('notConverged(check, staged.store, flagged)');
    // The gate itself lives in spec/repair.ts (unit-tested below); the CLI only wires it up.
    const repairSource = fs.readFileSync(path.resolve(__dirname, '../src/spec/repair.ts'), 'utf8');
    expect(repairSource).toContain('if (store && !ticketIsNews(store, t)) continue;');
  });

  it('puts the tickets themselves in the --json report, not just how many', () => {
    expect(cliSource).toMatch(/\r?\n    tickets,\r?\n/);
  });

  it('says every progress line under --json too, on stderr so stdout stays parseable', () => {
    expect(cliSource).toMatch(/const say = \(m: string\) => \{\s*\r?\n\s*if \(json\) console\.error\(m\);\s*\r?\n\s*else console\.log\(m\);/);
  });

  it('records every run in the --json report, run 1 and each converge run', () => {
    expect(cliSource).toMatch(/\r?\n    runs,\r?\n/);
    expect(cliSource).toContain("noteRun('run 1', run, tickets.length);");
    expect(cliSource).toContain('noteRun(`converge ${i}/${converge}`, check, checkTickets.length);');
  });

  it('carries the per-step cause into the run report', () => {
    const note = cliSource.slice(cliSource.indexOf('const noteRun ='), cliSource.indexOf('runResetCmd(resetCmd,', cliSource.indexOf('const noteRun =')));
    expect(note).toContain('recovered: Boolean(st.recovered)');
    expect(note).toContain('...(st.fellBack ? { fellBack: st.fellBack } : {})');
  });
});

// The convergence gate's vocabulary. It moved out of cli.ts so it can be
// called directly: importing src/cli.ts runs main().
describe('notConverged', () => {
  const step = (id: string, extra: Record<string, unknown> = {}) => ({ id, status: 'success', tier: 'A', ...extra }) as never;

  it('says nothing about a clean tier-A run', () => {
    expect(notConverged({ steps: [step('01-open'), step('02-add')], total: 2 })).toEqual([]);
  });

  it('names a step that did not succeed by its status', () => {
    expect(notConverged({ steps: [step('01-open', { status: 'blocked' })], total: 1 })).toEqual(['01-open (blocked)']);
  });

  it('names the tier of a step that needed the model', () => {
    expect(notConverged({ steps: [step('06-open', { tier: 'B' })], total: 1 })).toEqual(['06-open (tier B)']);
    expect(notConverged({ steps: [step('06-open', { tier: null })], total: 1 })).toEqual(['06-open (tier none)']);
  });

  it('adds WHY the step fell back when the run recorded it', () => {
    const steps = [step('06-open', { tier: 'B', recovered: true, fellBack: 'not on the page this procedure starts from' })];
    expect(notConverged({ steps, total: 1 })).toEqual(['06-open (tier B — not on the page this procedure starts from)']);
  });

  it('counts a drift ticket on an otherwise clean step, and lets the step verdict win', () => {
    const t = { flow: 'f', step: '03-open', skill: 's_a', similarity: 0.9, missedLocator: 'getByRole(button)', fallbackUsed: null, recovered: false } as DriftTicket;
    expect(notConverged({ steps: [step('03-open')], total: 1, driftTickets: [t] })).toEqual(['03-open (drift (getByRole(button)))']);
    expect(notConverged({ steps: [step('03-open', { status: 'blocked' })], total: 1, driftTickets: [t] })).toEqual(['03-open (blocked)']);
  });

  it('reports the steps a halted run never reached', () => {
    expect(notConverged({ steps: [step('01-open')], total: 3 })).toEqual(['(unreached) (2 step(s) the run never got to)']);
  });
});

// --- the spec check ----------------------------------------------------------
//
// `repair` replays the IR through the daemon, so an EMITTER defect is invisible
// to it: cloud set 2 reported "converged, 5/5, no changes" on kanboard and wrote
// the owned file while the emitted spec failed deterministically under plain
// Playwright. `--check-spec` closes that by running the spec once for real; what
// is unit-testable about it is the parsing that turns a Playwright JSON report
// into a sentence a reviewer can act on.

/** The shape the JSON reporter actually emits, trimmed to what check.ts reads. */
function pwReport(
  t: { status: string; duration?: number; error?: Record<string, unknown>; stdout?: unknown[]; stderr?: unknown[] },
  title = 'fwrd42',
) {
  return {
    stats: { duration: t.duration ?? 9123 },
    suites: [
      {
        title: 'fwrd42.spec.ts',
        specs: [
          {
            title,
            tests: [
              {
                status: t.status,
                results: [{ duration: t.duration ?? 9123, error: t.error, stdout: t.stdout ?? [], stderr: t.stderr ?? [] }],
              },
            ],
          },
        ],
      },
    ],
  };
}

describe('spec check: the Playwright JSON report', () => {
  it('reads a pass, its duration, and no error', () => {
    const r = parseSpecReport(pwReport({ status: 'expected', duration: 9123 }));
    expect(r.passed).toBe(true);
    expect(r.durationMs).toBe(9123);
    expect(r.error).toBeNull();
    expect(r.drift).toEqual([]);
    expect(r.tests[0].title).toBe('fwrd42');
  });

  it('reads a failure with its message and the flow-file line the stack blames', () => {
    const r = parseSpecReport(
      pwReport({
        status: 'unexpected',
        error: {
          message:
            '\u001b[31mError:\u001b[39m expect(locator).toBeVisible() failed\n\nLocator: heading "Nope"\nTimeout: 5000ms',
          stack:
            'Error: expect(locator).toBeVisible() failed\n    at Object.step (/tmp/x/fwrd42.flow.ts:412:26)\n    at runFlow (/tmp/x/fwrd42.flow.ts:980:3)\n    at /tmp/x/fwrd42.spec.ts:6:19',
        },
      }),
      ['/tmp/x/fwrd42.flow.ts', '/tmp/x/fwrd42.spec.ts'],
    );
    expect(r.passed).toBe(false);
    // ANSI stripped: the verdict is a sentence, not a terminal painting.
    expect(r.error).toContain('expect(locator).toBeVisible() failed');
    expect(r.error).not.toContain('\u001b[31m');
    expect(r.errorFile).toBe('/tmp/x/fwrd42.flow.ts');
    expect(r.errorLine).toBe(412);
  });

  it('prefers Playwright own error.location to scraping the stack', () => {
    const r = parseSpecReport(
      pwReport({
        status: 'unexpected',
        error: { message: 'boom', location: { file: 'C:\\tmp\\x\\fwrd42.flow.ts', line: 77, column: 4 }, stack: 'Error: boom\n    at nowhere.js:1:1' },
      }),
      ['C:\\tmp\\x\\fwrd42.flow.ts', 'C:\\tmp\\x\\fwrd42.spec.ts'],
    );
    expect(r.errorFile).toBe('C:\\tmp\\x\\fwrd42.flow.ts');
    expect(r.errorLine).toBe(77);
  });

  it('collects [sitelooper drift] lines from stdout and stderr, base64 chunks included', () => {
    const r = parseSpecReport(
      pwReport({
        status: 'expected',
        stdout: [{ text: 'something ordinary\n[sitelooper drift] 03-add s_1/2: primary missed; used #2\n' }],
        stderr: [{ buffer: Buffer.from('[sitelooper drift] 04-open s_2/1: primary missed; used #3\n').toString('base64') }],
      }),
    );
    expect(r.drift).toEqual([
      '[sitelooper drift] 03-add s_1/2: primary missed; used #2',
      '[sitelooper drift] 04-open s_2/1: primary missed; used #3',
    ]);
  });

  it('does NOT call an empty report a pass: a spec that never loaded ran nothing', () => {
    expect(parseSpecReport({ stats: { duration: 12 }, suites: [] }).passed).toBe(false);
    expect(parseSpecReport(null).passed).toBe(false);
  });

  it('walks nested suites', () => {
    const nested = { suites: [{ suites: [pwReport({ status: 'expected' }).suites[0]] }] };
    expect(parseSpecReport(nested).tests).toHaveLength(1);
  });
});

describe('spec check: the @step anchor', () => {
  const source = [
    "import { expect, type Page } from '@playwright/test';", // 1
    '', // 2
    '// @step 03-add s_9c11a4/2', // 3
    'await page.click();', // 4
    '', // 5
    '// @step 04-open s_1e46d8/10', // 6
    'const target = pick(page, [', // 7
    '  page.heading,', // 8
    ']);', // 9
    'await expect(target).toBeVisible();', // 10
  ].join('\n');

  it('finds the nearest marker above the failing line', () => {
    expect(findStepAnchor(source, 10)).toBe('04-open s_1e46d8/10');
    expect(findStepAnchor(source, 4)).toBe('03-add s_9c11a4/2');
  });

  it('counts the marker line itself as its own anchor', () => {
    expect(findStepAnchor(source, 6)).toBe('04-open s_1e46d8/10');
  });

  it('returns null above the first marker, rather than inventing one', () => {
    expect(findStepAnchor(source, 2)).toBeNull();
  });

  it('survives CRLF and a line number past the end of the file', () => {
    expect(findStepAnchor(source.split('\n').join('\r\n'), 10)).toBe('04-open s_1e46d8/10');
    expect(findStepAnchor(source, 9999)).toBe('04-open s_1e46d8/10');
  });
});

describe('spec check: the verdict', () => {
  const base = {
    ran: true,
    skipped: null,
    passed: true,
    durationMs: 9123,
    exitCode: 0,
    timedOut: false,
    error: null as string | null,
    anchor: null as string | null,
    errorFile: null as string | null,
    errorLine: null as number | null,
    drift: [] as string[],
    driftCount: 0,
    workspace: '/tmp/w',
    specFile: '/tmp/w/fwrd42.spec.ts',
  };

  it('says how long a pass took and how much drift it logged', () => {
    expect(verdictFor(base, true)).toBe('spec check: passed in 9 s, 0 drift');
    expect(verdictFor({ ...base, driftCount: 2 }, true)).toBe('spec check: passed in 9 s, 2 drift');
  });

  it('names the @step and blames the EMITTER when the live replay had just passed', () => {
    const v = verdictFor(
      {
        ...base,
        passed: false,
        exitCode: 1,
        anchor: '04-open s_1e46d8/10',
        error: 'expect(locator).toBeVisible() failed\nLocator: heading "Nope"',
      },
      true,
    );
    expect(v).toContain('spec check: FAILED at @step 04-open s_1e46d8/10');
    expect(v).toContain('expect(locator).toBeVisible() failed');
    expect(v).toContain('emitter defect, not drift: the live replay passed this step');
  });

  it('makes no emitter claim from the standalone check, which has no live replay behind it', () => {
    const v = verdictFor({ ...base, passed: false, anchor: '04-open s_1/2', error: 'boom' }, false);
    expect(v).toContain('FAILED at @step 04-open s_1/2');
    expect(v).not.toContain('emitter defect');
  });

  it('falls back to file:line when no @step marker sits above the failure', () => {
    const v = verdictFor({ ...base, passed: false, error: 'boom', errorFile: '/tmp/w/fwrd42.flow.ts', errorLine: 412 }, true);
    expect(v).toContain('at fwrd42.flow.ts:412');
  });

  it('reports missing prerequisites as unavailable', () => {
    const v = verdictFor({ ...base, ran: false, passed: false, skipped: '@playwright/test could not be resolved' }, true);
    expect(v).toBe('spec check: unavailable \u2014 @playwright/test could not be resolved');
  });

  it('blames the RECORDING, not the emitter, at a step repair already flagged', () => {
    // sp8od's --check-spec said "this is an emitter defect, not drift: the live
    // replay passed this step" about 08-open. The live replay HAD passed it —
    // with a different skill than the one the spec emits. The claim was true
    // and the conclusion was wrong, which is the worst kind of report.
    const flagged = new Map<string, Diagnostic>([
      [
        '08-open',
        {
          code: 'needs-rerecord',
          step: '08-open',
          what: '08-open only passes because the engine replays s_fcb896 (read-only) instead of its demoted pin s_c86522; a compiled spec halts here',
          why: 'run 1: recovered',
          fix: 'sitelooper rerecord fwod34.flow.ts 08-open',
          severity: 'error',
        },
      ],
    ]);
    const r = { ...base, passed: false, anchor: '08-open s_c86522/1', error: 'none of 3 recorded locators resolved' };
    const v = verdictFor(r, true, flagged);
    expect(v).toContain('spec check: FAILED at @step 08-open');
    expect(v).toContain("the step's recording is the problem, not the emitter:");
    expect(v).toContain('instead of its demoted pin s_c86522');
    expect(v).not.toContain('emitter defect');
    // An UNflagged step keeps the emitter wording it earned.
    expect(verdictFor({ ...r, anchor: '04-open s_1/2' }, true, flagged)).toContain('emitter defect, not drift');
  });

  it('mentions the timeout when the runner was killed', () => {
    expect(verdictFor({ ...base, passed: false, timedOut: true, exitCode: null, error: 'boom' }, false)).toContain('killed on timeout');
  });
});

describe('spec check: run vars reach the scaffold under the name it reads', () => {
  it('uppercases and underscores, exactly as emitSpecFile spells process.env.<VAR>', () => {
    expect(envName('runid')).toBe('RUNID');
    expect(envName('order-id')).toBe('ORDER_ID');
    expect(envName('v1')).toBe('V1');
  });
});

describe('cli: --check-spec and the check command', () => {
  const cliSource = fs.readFileSync(path.resolve(__dirname, '../src/cli.ts'), 'utf8') + fs.readFileSync(path.resolve(__dirname, '../src/cli/help.ts'), 'utf8');

  it('documents exit 4 and the check command in USAGE', () => {
    expect(commandHelpText('check')).toContain('check <name.flow.ts>');
    expect(overviewText()).toContain('4  compiled spec or readiness failed');
  });

  it('takes --check-spec as a boolean flag and dispatches check without a daemon', () => {
    const booleanFlags = cliSource.match(/const booleanFlags = new Set\(\[([\s\S]*?)\]\);/);
    expect(booleanFlags![1]).toMatch(/'check-spec'/);
    expect(cliSource).toMatch(/if \(command === 'check'\) \{\s*\n\s*checkSpecCommand\(positional, flags, json, onProgress\);/);
  });

  it('checks the staged candidate before the proposal is saved, and exits 4 when it fails', () => {
    const body = cliSource.slice(cliSource.indexOf('async function repairFlowCommand'));
    const stage = body.indexOf('const candidate = stageProposal(file, emitted.files);');
    const check = body.indexOf('specCheck = runSpecCheck({');
    expect(stage).toBeGreaterThan(0);
    expect(check).toBeGreaterThan(stage);
    expect(body.indexOf('const proposal = saveProposal(proposalFile, {')).toBeGreaterThan(check);
    expect(cliSource).toMatch(/if \(!clean\) process\.exit\(check\.ran \? 4 : 2\);/);
  });

  it('gives the check its own {n} slot and the same reset, being one more real run', () => {
    expect(cliSource).toContain('vars: mintVars(vars, converge + 1)');
    expect(cliSource).toContain('liveReplayPassed: true,');
  });

  it('puts the verdict in the --json report as specCheck', () => {
    expect(cliSource).toMatch(/\r?\n    specCheck,\r?\n/);
    expect(cliSource).toContain("emitJson({ file, style: fileStyle(file), specCheck: result }, 'spec-check'");
  });
});

describe('spec check: which stack frame gets named', () => {
  // pick() throws from the helper block at the TOP of the flow file, hundreds
  // of lines above the first `// @step`. Naming that frame tells a reviewer
  // nothing, so every emitted-file frame is kept, topmost first, and the
  // caller is the one that carries an anchor.
  const stack = [
    'Error: none of 1 recorded locators resolved: getByTestId(x)',
    '    at pick (/w/fwrd42.flow.ts:3981:11)',
    '    at Object.step (/w/fwrd42.flow.ts:4089:23)',
    '    at /w/fwrd42.spec.ts:6:19',
    '    at /w/node_modules/playwright/lib/worker.js:100:5',
  ].join(String.fromCharCode(10));

  it('keeps every emitted-file frame in stack order and drops the runner frames', () => {
    expect(errorSites({ stack }, ['/w/fwrd42.flow.ts', '/w/fwrd42.spec.ts'])).toEqual([
      { file: '/w/fwrd42.flow.ts', line: 3981 },
      { file: '/w/fwrd42.flow.ts', line: 4089 },
      { file: '/w/fwrd42.spec.ts', line: 6 },
    ]);
  });

  it('lets the caller anchor a frame the helper frame cannot', () => {
    const source = ['function pick() {', '  throw new Error();', '}', '// @step 01-open s_8d7c18/2', 'await el.fill(x);'].join(String.fromCharCode(10));
    const sites = errorSites({ stack: ['at pick (/w/f.flow.ts:2:3)', ' at step (/w/f.flow.ts:5:3)'].join(String.fromCharCode(10)) }, ['/w/f.flow.ts']);
    expect(findStepAnchor(source, sites[0].line)).toBeNull();
    expect(findStepAnchor(source, sites[1].line)).toBe('01-open s_8d7c18/2');
  });

  it('reports no site at all when the failure never touches the emitted files', () => {
    expect(errorSites({ stack: 'at Object.<anonymous> (/w/other.js:3:1)' }, ['/w/fwrd42.flow.ts'])).toEqual([]);
  });
});

// The sp8od report is the fixture this whole block is written against: three
// runs of fwod34, `9/9 tier A` every time, `no change`, file written — on a
// step (08-open) whose PINNED skill is demoted, was therefore never offered to
// selection, and never ran. What actually passed the step was a learned,
// READ-ONLY skill that resolved on the same page. A compiled spec emits the
// PIN's procedure, so the spec halts where the live replay sailed through.
//
// Everything below is that judgement as a pure function of two things the tool
// already had: the per-run step facts, and the staged store.
describe('rerecordDiagnostics: is the RECORDING the problem?', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  /** A staged store holding the pin s_1, plus whatever else the case needs. */
  const staged = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitelooper-rerec-'));
    dirs.push(dir);
    const st = stageRepair(specOf([segment('s_1')]), dir);
    return { st, store: new SkillStore(st.skillsDir) };
  };

  /** A read-only sibling: same page, binds the same instruction, changes nothing. */
  const readOnlySibling = (store: SkillStore, id = 's_read'): void => {
    const pin = store.get('s_1')!;
    store.put({
      ...clone(pin),
      id,
      template: 'add a part',
      params: {},
      // `mutates` walks the tools: no click, no fill, nothing that changes the page.
      steps: [{ tool: 'read_text', args: { target: 'Parts' }, locators: { target: pin.steps[0].locators.target } }] as never,
      status: 'validated',
      stats: { ...pin.stats, uses: 3, successes: 3 },
    });
  };

  const demote = (store: SkillStore, id = 's_1'): void => {
    const pin = store.get(id)!;
    pin.status = 'demoted';
    pin.stats = { ...pin.stats, uses: 4, successes: 1, failedAtStep: { '1': 3 }, lastUsed: '2026-09-05T21:00:00.000Z' };
    store.put(pin);
  };

  const fact = (over: Partial<StepRunFact> = {}): StepRunFact => ({ id: '02-add', status: 'success', tier: 'A', ...over });
  const runs = (...steps: StepRunFact[][]): RunFacts[] =>
    steps.map((s, i) => ({ label: i === 0 ? 'run 1' : `converge ${i}/${steps.length - 1}`, steps: s }));

  const diagnose = (st: { flowFile: string }, store: SkillStore, rs: RunFacts[]) =>
    rerecordDiagnostics({
      flowFile: 'flows/fwod34.flow.ts',
      steps: (JSON.parse(fs.readFileSync(st.flowFile, 'utf8')) as { steps: never[] }).steps,
      runs: rs,
      store,
    });

  it('flags a step that only passes because a READ-ONLY skill covered its demoted pin', () => {
    const { st, store } = staged();
    demote(store);
    readOnlySibling(store);
    const found = diagnose(st, store, runs(
      [fact({ status: 'success', tier: null, recovered: true, fellBack: 'every candidate refused — s_1: failed at step 1 before touching the page' })],
      [fact()],
      [fact()],
    ));
    const d = found.get('02-add')!;
    expect(d).toBeDefined();
    expect(d.code).toBe('needs-rerecord');
    expect(d.severity).toBe('error');
    expect(d.what).toBe('02-add only passes because the engine replays s_read (read-only) instead of its demoted pin s_1; a compiled spec halts here');
    // The evidence is every run, in order, plus the store's verdict on the pin.
    expect(d.why).toContain('run 1: success, tier none — recovered');
    expect(d.why).toContain('converge 1/2: success, tier A');
    expect(d.why).toContain('converge 2/2: success, tier A');
    expect(d.why).toContain('s_1 is demoted — 4 use(s), 1 success(es), failed at step 1 on 3 replay(s)');
    expect(d.fix).toBe('sitelooper rerecord flows/fwod34.flow.ts 02-add');
  });

  it('names the covering skill from the run report when the run named one', () => {
    const { st, store } = staged();
    demote(store);
    readOnlySibling(store, 's_fcb896');
    const d = diagnose(st, store, runs([fact({ replayed: 's_fcb896' })], [fact({ replayed: 's_fcb896' })]))!.get('02-add')!;
    expect(d.what).toContain('replays s_fcb896 (read-only)');
    expect(d.why).toContain('via s_fcb896');
  });

  it('reads a "3/7" steps-replayed fraction as no skill at all, not as a skill id', () => {
    expect(replayedSkillId('2/2')).toBeNull();
    expect(replayedSkillId(null)).toBeNull();
    expect(replayedSkillId(undefined)).toBeNull();
    expect(replayedSkillId('s_c86522')).toBe('s_c86522');
  });

  it('says so plainly when the pin is demoted and nothing else covers the step', () => {
    const { st, store } = staged();
    demote(store);
    const d = diagnose(st, store, runs([fact({ status: 'blocked', tier: null })], [fact({ status: 'blocked', tier: null })])).get('02-add')!;
    expect(d.what).toBe("02-add's pinned skill s_1 is demoted and no other procedure covers it; a compiled spec halts here");
  });

  it('leaves a clean step alone: a healthy pin that replayed at tier A is not a re-recording', () => {
    const { st, store } = staged();
    readOnlySibling(store);
    expect(diagnose(st, store, runs([fact()], [fact()], [fact()])).size).toBe(0);
  });

  it('leaves ORDINARY recovery alone: a pin that fell back, covered by a skill doing the same work', () => {
    const { st, store } = staged();
    // A mutating sibling — the repair loop's business, not a re-recording's.
    const pin = store.get('s_1')!;
    store.put({ ...clone(pin), id: 's_2', template: 'add a part', params: {}, status: 'validated' });
    const found = diagnose(st, store, runs([fact({ tier: 'B', recovered: true, fellBack: 'a locator missed' })], [fact()]));
    expect(found.size).toBe(0);
  });

  it('flags a mutating pin covered by a read-only skill even when the pin is not demoted', () => {
    // fwrd14l-n2's failure mode, REPORTED rather than merely prevented: a read
    // chain resolves on a plausible page and reports success, having changed
    // nothing. `canAdoptPin` refuses the re-pin and says nothing; this does.
    const { st, store } = staged();
    readOnlySibling(store);
    const pin = store.get('s_1')!;
    // Out-ranks the pin on record, so selection reaches it first.
    pin.stats = { ...pin.stats, uses: 5, successes: 1 };
    pin.status = 'provisional';
    store.put(pin);
    const d = diagnose(st, store, runs([fact({ tier: null, recovered: true, fellBack: 'refused: wrong page' })], [fact()])).get('02-add')!;
    expect(d.what).toContain('s_read (read-only) instead of its pin s_1');
    expect(d.what).not.toContain('demoted pin');
  });

  it('asks the engine’s own selector who covered the step', () => {
    const { st, store } = staged();
    demote(store);
    readOnlySibling(store);
    const flow = JSON.parse(fs.readFileSync(st.flowFile, 'utf8')) as { steps: Array<{ id: string; instruction: string; skill?: string }> };
    expect(coveringSkill(store, flow.steps[0])).toBe('s_read');
  });

  it('reports a pin that is not in the store at all rather than pretending to stats', () => {
    const { store } = staged();
    expect(pinReason(store, 's_gone')).toBe('s_gone is not in the store');
  });
});

describe('notConverged: a flagged step is not converged, whatever its tier said', () => {
  const flagged = new Map<string, Diagnostic>([
    ['08-open', { code: 'needs-rerecord', step: '08-open', what: 'the engine replays s_fcb896 instead of its demoted pin', why: 'x', severity: 'error' }],
  ]);

  it('adds the step even when it reported success at tier A', () => {
    const run = { steps: [{ id: '08-open', status: 'success', tier: 'A' }], total: 1 };
    expect(notConverged(run)).toEqual([]);
    expect(notConverged(run, undefined, flagged)).toEqual([
      '08-open (needs re-record — the engine replays s_fcb896 instead of its demoted pin)',
    ]);
  });

  it('replaces the weaker reason when the step also failed, because "tier B" is the misleading half', () => {
    const run = { steps: [{ id: '08-open', status: 'success', tier: 'B' }], total: 1 };
    expect(notConverged(run, undefined, flagged)[0]).toContain('needs re-record');
  });
});
