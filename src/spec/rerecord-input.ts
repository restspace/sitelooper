import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadFlowFile, saveFlow, type Flow } from '../skills/flow.js';
import { SkillStore, skillsDir as globalSkillsDir, type Skill } from '../skills/store.js';
import { compilerProvenance, exportFlowBundle, isFlowBundle, loadFlowBundle, locateFlow, type FlowLookup } from './bundle.js';
import { emitFlowFile } from './emit.js';
import { carryFactSnapshot, carryFingerprints, carryRecipeSnapshot, flowToSpec, type SpecFlow } from './ir.js';
import { ComponentStore } from '../skills/components.js';
import { SiteFactStore, siteFactStore } from '../skills/facts.js';
import type { Diagnostic } from './diagnostics.js';
import { isReadableFlowFile, liftFlowFile } from './lift.js';
import { readFlowSource, writeFlowSet } from './flow-set.js';
import { compileFlow, readableTarget, type CompileResult, type SpecStyle } from './index.js';
import { specToFlow } from './lower.js';
import type { RecipeSnapshot } from '../execution/recipes.js';

export interface RerecordInput {
  flow: Flow;
  /** Persistent source artifact: raw flow JSON, procedure snapshot, or generated .flow.ts. */
  file: string;
  kind: 'flow' | 'bundle' | 'compiled';
  /** Present when the source artifact carries its procedures. */
  skills?: Skill[];
  /** A compiled artifact's recipe snapshot: kept when the store the rerecord ran with still chooses the same, else replaced and reported (carryRecipeSnapshot). */
  recipes?: RecipeSnapshot;
  /** A compiled artifact's lifted spec: its per-segment page fingerprints are carried onto the re-emitted file (carryFingerprints). */
  lifted?: SpecFlow;
  /**
   * A readable flow file named as the target: its recording (the bundle its
   * `// @sitelooper-source` line names, or the user store's flow) is what is
   * re-recorded, as `kind` says, and the file is recompiled from it after a
   * successful re-record (recompileAfterRerecord).
   */
  readable?: { flowFile: string };
}

export interface StagedRerecordInput {
  flowFile: string;
  skillsDir: string;
  store: SkillStore;
  /** Isolated evidence is intentionally retained when a bundle/compiled rerecord fails. */
  workspace?: string;
}

function fromBundle(file: string): RerecordInput | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!isFlowBundle(raw)) return null;
  return { flow: raw.flow, file: path.resolve(file), kind: 'bundle', skills: raw.skills };
}

function fromCompiled(file: string): RerecordInput | null {
  let source: string;
  try {
    source = readFlowSource(file);
  } catch {
    return null;
  }
  try {
    const lifted = liftFlowFile(source).spec;
    const lowered = specToFlow(lifted);
    return { flow: lowered.flow, file: path.resolve(file), kind: 'compiled', skills: lowered.skills, lifted, ...(lifted.recipes ? { recipes: lifted.recipes } : {}) };
  } catch {
    return null;
  }
}

/**
 * A readable flow file carries no recording of its own: the bundle (or user
 * store flow) its source line leads to is the input, re-recorded in place.
 * Throws when the file is readable but its recording cannot be found, rather
 * than falling through to "not a flow": the file says what it is.
 */
function fromReadable(file: string, lookup: FlowLookup): RerecordInput | null {
  let source: string;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  if (!isReadableFlowFile(source)) return null;
  const target = readableTarget(file, lookup);
  const readable = { flowFile: path.resolve(file) };
  if (target.bundleFile) {
    const bundle = fromBundle(target.bundleFile);
    if (!bundle) throw new Error(`${JSON.stringify(target.bundleFile)}, the bundle ${file} was compiled from, is not a procedure snapshot`);
    return { ...bundle, readable };
  }
  const loaded = loadFlowFile(target.target);
  if (!loaded?.flow || !Array.isArray(loaded.flow.steps)) throw new Error(`no rerecordable flow ${JSON.stringify(target.target)} behind ${file}`);
  return { flow: loaded.flow, file: path.resolve(loaded.file), kind: 'flow', readable };
}

/**
 * Resolve every artifact diagnostics may name back into the replayable Flow shape.
 * `lookup` is the project's bundle dir and legacy snapshot (a bare string is the
 * snapshot, as before); a name is looked up in locateFlow's order.
 */
export function resolveRerecordInput(nameOrPath: string, lookupIn?: string | FlowLookup): RerecordInput {
  const lookup: FlowLookup = typeof lookupIn === 'string' ? { snapshotFile: lookupIn } : (lookupIn ?? {});
  if (fs.existsSync(nameOrPath)) {
    const readable = fromReadable(nameOrPath, lookup);
    if (readable) return readable;
    const bundle = fromBundle(nameOrPath);
    if (bundle) return bundle;
    const compiled = fromCompiled(nameOrPath);
    if (compiled) return compiled;
    const direct = loadFlowFile(nameOrPath);
    if (direct?.flow && typeof direct.flow.name === 'string' && Array.isArray(direct.flow.steps)) {
      return { flow: direct.flow, file: path.resolve(direct.file), kind: 'flow' };
    }
    // An explicit existing path is authoritative. Falling through to a
    // same-named project snapshot would conceal a corrupt artifact.
    throw new Error(`${JSON.stringify(nameOrPath)} is not a flow JSON, procedure snapshot, or generated .flow.ts`);
  }

  const located = locateFlow(nameOrPath, lookup);
  if (located.bundleFile) {
    const bundle = loadFlowBundle(located.bundleFile);
    return { flow: bundle.flow, file: located.bundleFile, kind: 'bundle', skills: bundle.skills };
  }

  const loaded = loadFlowFile(nameOrPath);
  // loadFlowFile intentionally accepts arbitrary JSON. Avoid labelling a
  // malformed object as a raw Flow merely because JSON.parse worked.
  if (loaded?.flow && typeof loaded.flow.name === 'string' && Array.isArray(loaded.flow.steps)) {
    return { flow: loaded.flow, file: path.resolve(loaded.file), kind: 'flow' };
  }
  throw new Error(`no rerecordable flow ${JSON.stringify(nameOrPath)} (expected a flow JSON, procedure snapshot, or generated .flow.ts)`);
}

/**
 * Put an unpinned flow where the ordinary daemon runner can update it.
 * Raw flows already own a store and file; self-contained artifacts use a
 * scratch store so rerecording cannot mutate the user's global procedures.
 */
export function stageRerecordInput(input: RerecordInput, patchedFlow: Flow): StagedRerecordInput {
  if (input.kind === 'flow') {
    saveFlow(patchedFlow, input.file);
    const skillsDir = globalSkillsDir();
    return { flowFile: input.file, skillsDir, store: new SkillStore(skillsDir) };
  }

  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sitelooper-rerecord-'));
  const skillsDir = path.join(workspace, 'skills');
  const store = new SkillStore(skillsDir);
  // Importing into a brand-new temp store, from procedures that may carry a
  // revision belonging to whatever store exported them. Comparing those
  // numbers against this one's would be comparing two unrelated histories.
  for (const skill of input.skills ?? []) store.put(skill, { overwrite: true });
  const flowFile = saveFlow(patchedFlow, path.join(workspace, `${safeName(patchedFlow.name)}.json`));
  return { flowFile, skillsDir, store, workspace };
}

function safeName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, '_') || 'flow';
}

function stagedFlow(staged: StagedRerecordInput): Flow {
  const loaded = loadFlowFile(staged.flowFile);
  if (!loaded) throw new Error(`staged rerecord flow disappeared: ${staged.flowFile}`);
  return loaded.flow;
}

/**
 * Persist only the artifact type the caller supplied; never touch a sibling user spec.
 *
 * A compiled input is re-emitted with the recipe snapshot the rerecord run
 * actually executed with: the daemon's recipes are `components` (the
 * machine's store by default, including anything the run itself learned), so
 * `recipeChanges` names each recipe that moved from the file's snapshot and
 * `diagnostics` what the store holds that the snapshot cannot express
 * (carryRecipeSnapshot). Each segment's page fingerprint is carried from the
 * file unless the skill the run used recorded a different one, with a change
 * line when it moved (carryFingerprints). The site facts are refreshed from
 * the live store (carryFactSnapshot), with one line when any origin moved.
 */
export function persistRerecordInput(
  input: RerecordInput,
  staged: StagedRerecordInput,
  success: boolean,
  components: ComponentStore = new ComponentStore(),
  facts: SiteFactStore = siteFactStore(),
): { file: string; wrote: boolean; recipeChanges?: string[]; diagnostics?: Diagnostic[] } {
  if (input.kind === 'flow') return { file: input.file, wrote: false };
  if (!success) return { file: input.file, wrote: false };

  if (input.kind === 'bundle') {
    exportFlowBundle(staged.flowFile, { outFile: input.file, store: staged.store });
    return { file: input.file, wrote: true };
  }

  const flow = stagedFlow(staged);
  const { spec, diagnostics } = flowToSpec(flow, staged.store, { flowFile: input.file });
  const carried = carryRecipeSnapshot(input.recipes, spec, components);
  const fingerprints = input.lifted ? carryFingerprints(input.lifted, spec) : { changes: [], diagnostics: [] };
  // Site facts: always the live store's, which the rerecord run observed into.
  const factsCarried = carryFactSnapshot(input.lifted?.facts, spec, facts);
  const factLines = factsCarried.changed ? [`facts: ${factsCarried.changed} origin snapshot(s) refreshed from the site-facts store`] : [];
  const found = [...carried.diagnostics, ...fingerprints.diagnostics];
  const emitted = emitFlowFile(spec, { tier: 'plain', diagnostics: [...diagnostics, ...found] });
  const compiler = compilerProvenance();
  // The split layout (flow-set.ts), whatever layout the file had: a 0.8 single file is rewritten as the set.
  writeFlowSet(input.file, emitted.files, { header: `// Generated by ${compiler.name} ${compiler.version}` });
  return { file: input.file, wrote: true, recipeChanges: [...carried.changes, ...fingerprints.changes, ...factLines], diagnostics: found };
}

/**
 * Recompile after a successful re-record, so the generated file matches the
 * recording it now has. A readable target is recompiled next to itself in
 * `style` (default readable); a bundle or flow given with `--style` is
 * compiled into `outDir` in that style. Returns null when there is nothing to
 * recompile (a runtime `.flow.ts` is rewritten by persistRerecordInput itself,
 * and a bundle or flow without `--style` stays a recording only).
 */
export function recompileAfterRerecord(
  input: RerecordInput,
  o: { style?: SpecStyle; outDir?: string } & FlowLookup,
): CompileResult | null {
  const source = input.kind === 'compiled' ? null : input.file;
  if (!source) return null;
  if (input.readable) {
    return compileFlow(source, { outDir: path.dirname(input.readable.flowFile), style: o.style ?? 'readable' });
  }
  if (!o.style) return null;
  return compileFlow(source, { outDir: o.outDir, style: o.style, snapshotFile: o.snapshotFile, bundleDir: o.bundleDir });
}
