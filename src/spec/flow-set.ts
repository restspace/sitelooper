/**
 * A runtime flow on disk as the set of files emit-split.ts describes:
 * `<name>.flow.ts`, `<name>.flow.data.ts` and `_sitelooper/runtime-<hash8>.ts`.
 *
 * Every reader and writer of a runtime flow goes through here, so the layout
 * is decided in one place. A flow file written by 0.8 or earlier carries its
 * FLOW constant and engine inline: it has no data or runtime import, and every
 * function below treats it as a set of one, so it still lifts, checks and
 * repairs. Writing always writes the split layout.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DATA_HEADER, DATA_SPECIFIER_PLACEHOLDER, RUNTIME_DIR, RUNTIME_FILE, RUNTIME_HEADER, type FlowFileSet } from './emit-split.js';

const DATA_IMPORT = /^import \{ FLOW \} from '(\.\/[^'\r\n]+)';\r?$/m;
const RUNTIME_IMPORT = new RegExp(`^\\} from '\\./${RUNTIME_DIR}/(runtime-[0-9a-f]{8})';\\r?$`, 'm');

/** `<dir>/<name>.flow.data.ts` for `<dir>/<name>.flow.ts`. */
export function dataFileOf(flowFile: string): string {
  return flowFile.replace(/\.flow\.ts$/, '') + '.flow.data.ts';
}

/** The data module specifier a flow file at `flowFile` imports its FLOW by. */
const dataSpecifier = (flowFile: string): string => `./${path.basename(flowFile).replace(/\.flow\.ts$/, '')}.flow.data`;

/** The set's texts for a flow file written at `flowFile` (the flow text names its own data file). */
export function flowSetFor(set: FlowFileSet, flowFile: string): FlowFileSet {
  return { ...set, flow: set.flow.replace(`'${DATA_SPECIFIER_PLACEHOLDER}'`, `'${dataSpecifier(flowFile)}'`) };
}

/** The flow text with its data import pointing at the data file beside `flowFile` instead. */
export function retargetFlowSource(flowSource: string, flowFile: string): string {
  return flowSource.replace(DATA_IMPORT, (line, spec: string) => line.replace(`'${spec}'`, `'${dataSpecifier(flowFile)}'`));
}

/** The files a flow source on disk names, besides itself: null for each it does not import (a 0.8 single file). */
export function importedFiles(flowFile: string, flowSource: string): { data: string | null; runtime: string | null } {
  const dir = path.dirname(flowFile);
  const data = DATA_IMPORT.exec(flowSource)?.[1];
  const runtime = RUNTIME_IMPORT.exec(flowSource)?.[1];
  return {
    data: data ? path.join(dir, `${data}.ts`) : null,
    runtime: runtime ? path.join(dir, RUNTIME_DIR, `${runtime}.ts`) : null,
  };
}

/** True when the flow source is the split layout (it imports its FLOW). */
export const isSplitFlowSource = (flowSource: string): boolean => DATA_IMPORT.test(flowSource);

/**
 * The flow file's text with its data file's appended: what lift, marker and
 * metadata readers read. For a single-file flow this is the file itself. A
 * missing data file is left out, and lift then says which file is missing.
 */
export function readFlowSource(flowFile: string): string {
  const flow = fs.readFileSync(flowFile, 'utf8');
  const { data } = importedFiles(flowFile, flow);
  if (!data || !fs.existsSync(data)) return flow;
  return `${flow}\n${fs.readFileSync(data, 'utf8')}`;
}

/** Every file of the set on disk, the flow file first; a file the flow imports but is missing is still listed. */
export function flowSetFiles(flowFile: string): string[] {
  const flow = fs.readFileSync(flowFile, 'utf8');
  const { data, runtime } = importedFiles(flowFile, flow);
  return [flowFile, ...(data ? [data] : []), ...(runtime ? [runtime] : [])];
}

/** `flowSetFiles` with their contents, '' for one that is missing (so a hash over them changes when it goes). */
export function flowSetSources(flowFile: string): { file: string; source: string }[] {
  return flowSetFiles(flowFile).map((file) => ({ file, source: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '' }));
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

function writeAtomic(file: string, source: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(tmp, source);
  try { fs.renameSync(tmp, file); } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}

/**
 * Why writing the set at `flowFile` would overwrite a file sitelooper did not
 * generate, or null. The flow file itself is the caller's to judge (compile
 * already refuses one that is not a sitelooper flow file).
 */
export function flowSetConflict(flowFile: string, set: FlowFileSet): string | null {
  const data = dataFileOf(flowFile);
  if (fs.existsSync(data) && !fs.readFileSync(data, 'utf8').startsWith(DATA_HEADER)) {
    return `${data} exists and is not a sitelooper-generated flow data file; move it or pass --out <dir>`;
  }
  const runtime = path.join(path.dirname(flowFile), RUNTIME_DIR, set.runtime.name);
  if (fs.existsSync(runtime) && !fs.readFileSync(runtime, 'utf8').startsWith(RUNTIME_HEADER)) {
    return `${runtime} exists and is not a sitelooper-generated runtime file; move it`;
  }
  return null;
}

export interface WrittenFlowSet {
  flowFile: string;
  dataFile: string;
  runtimeFile: string;
  /** Runtime files no flow file in the directory imports any more, removed. */
  removed: string[];
}

/**
 * Write the set for `flowFile`: the runtime when it is absent (or not what
 * this engine would write), then the data, then the flow file, so a flow file
 * never names a file that is not there yet. Then prune the directory's
 * runtime files. `header` lines go above the flow file's own (compile's
 * "Generated by" provenance line).
 */
export function writeFlowSet(flowFile: string, set: FlowFileSet, o: { header?: string } = {}): WrittenFlowSet {
  const conflict = flowSetConflict(flowFile, set);
  if (conflict) throw new Error(conflict);
  const texts = flowSetFor(set, flowFile);
  const runtimeFile = path.join(path.dirname(flowFile), RUNTIME_DIR, set.runtime.name);
  if (!fs.existsSync(runtimeFile) || fs.readFileSync(runtimeFile, 'utf8') !== set.runtime.source) writeAtomic(runtimeFile, set.runtime.source);
  const dataFile = dataFileOf(flowFile);
  writeAtomic(dataFile, texts.data);
  writeAtomic(flowFile, o.header ? `${o.header}\n${texts.flow}` : texts.flow);
  return { flowFile, dataFile, runtimeFile, removed: pruneRuntimes(path.dirname(flowFile)) };
}

/**
 * Remove the runtime files in `<dir>/_sitelooper` that no `*.flow.ts` in `dir`
 * imports. Only files named `runtime-<hash8>.ts` that start with the runtime
 * header are candidates; anything else there is left alone, and so is the
 * directory unless it ends up empty.
 */
export function pruneRuntimes(dir: string): string[] {
  const runtimeDir = path.join(dir, RUNTIME_DIR);
  if (!fs.existsSync(runtimeDir)) return [];
  const used = new Set<string>();
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.flow.ts')) continue;
    let source: string;
    try { source = fs.readFileSync(path.join(dir, name), 'utf8'); } catch { continue; }
    const runtime = importedFiles(path.join(dir, name), source).runtime;
    if (runtime) used.add(path.basename(runtime));
  }
  const removed: string[] = [];
  for (const name of fs.readdirSync(runtimeDir)) {
    if (!RUNTIME_FILE.test(name) || used.has(name)) continue;
    const file = path.join(runtimeDir, name);
    let head = '';
    try { head = fs.readFileSync(file, 'utf8').slice(0, RUNTIME_HEADER.length); } catch { continue; }
    if (head !== RUNTIME_HEADER) continue;
    fs.unlinkSync(file);
    removed.push(file);
  }
  if (!fs.readdirSync(runtimeDir).length) fs.rmdirSync(runtimeDir);
  return removed;
}

/**
 * The hash readiness evidence keys a verified artifact by. A single-file flow
 * hashes exactly as before the split (flow, NUL, spec), so evidence recorded by
 * 0.8 stays valid; a split flow appends its data and runtime files.
 */
export function flowSetEvidenceHash(flowFile: string, specFile: string): string {
  const [flow, ...rest] = flowSetSources(flowFile);
  return sha256([flow.source, fs.readFileSync(specFile, 'utf8'), ...rest.map((f) => f.source)].join('\0'));
}

/**
 * Stage the set beside `flowFile` under `stagedFlowFile`'s name: the flow and
 * data texts under the staged name, the runtime in the shared directory (it
 * is content-addressed, so writing it is staging it). Refuses to replace a
 * staged file that exists (the names are random).
 */
export function stageFlowSet(stagedFlowFile: string, set: FlowFileSet): { flowFile: string; dataFile: string; runtimeFile: string } {
  const texts = flowSetFor(set, stagedFlowFile);
  const runtimeFile = path.join(path.dirname(stagedFlowFile), RUNTIME_DIR, set.runtime.name);
  const conflict = fs.existsSync(runtimeFile) && !fs.readFileSync(runtimeFile, 'utf8').startsWith(RUNTIME_HEADER);
  if (conflict) throw new Error(`${runtimeFile} exists and is not a sitelooper-generated runtime file; move it`);
  if (!fs.existsSync(runtimeFile) || fs.readFileSync(runtimeFile, 'utf8') !== set.runtime.source) writeAtomic(runtimeFile, set.runtime.source);
  const dataFile = dataFileOf(stagedFlowFile);
  fs.writeFileSync(dataFile, texts.data, { flag: 'wx' });
  fs.writeFileSync(stagedFlowFile, texts.flow, { flag: 'wx' });
  return { flowFile: stagedFlowFile, dataFile, runtimeFile };
}

/**
 * A flow file rewritten in another layout (readable style) leaves its runtime
 * set behind: remove the data file beside it when sitelooper wrote it, then
 * prune the runtimes nothing imports any more. Returns what was removed.
 */
export function removeFlowSetLeftovers(flowFile: string): string[] {
  const removed: string[] = [];
  const data = dataFileOf(flowFile);
  if (fs.existsSync(data) && fs.readFileSync(data, 'utf8').startsWith(DATA_HEADER)) {
    fs.unlinkSync(data);
    removed.push(data);
  }
  return [...removed, ...pruneRuntimes(path.dirname(flowFile))];
}
