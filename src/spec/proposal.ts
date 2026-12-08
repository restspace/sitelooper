import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { SpecCheckResult } from './check.js';
import type { FlowFileSet } from './emit-split.js';
import { dataFileOf, flowSetFor, pruneRuntimes, readFlowSource, retargetFlowSource, stageFlowSet } from './flow-set.js';

export const sourceHash = (source: string): string => createHash('sha256').update(source).digest('hex');

export interface RepairProposal {
  schemaVersion: 1;
  kind: 'sitelooper-repair';
  createdAt: string;
  target: string;
  originalHash: string;
  candidateHash: string;
  source: string;
  specFile: string;
  specHash: string;
  candidateFile: string;
  candidateSpec: string;
  changes: string[];
  liveExecutions: number;
  verification: SpecCheckResult | null;
  /**
   * A readable flow file's repair changes its recording too (the bundle its
   * `// @sitelooper-source` line names): the bundle as it was proposed, and
   * the hash of the one it replaces. `apply` writes it with the flow file.
   */
  recording?: { file: string; originalHash: string; source: string };
  /**
   * The split layout's other files (flow-set.ts): the data file and the shared
   * runtime, each staged beside the candidate and copied to `target` by apply.
   * Absent for a single-file candidate.
   */
  files?: ProposalFile[];
}

export interface ProposalFile {
  /** Where apply writes it. */
  target: string;
  /** The verified copy apply reads it from (the runtime is staged in place: same path). */
  staged: string;
  hash: string;
}

export interface StagedProposal {
  flowFile: string;
  specFile: string;
  originalSpec: string;
  originalSpecHash: string;
  /** The candidate flow text as it will be written at the target (its data import names the target's data file). */
  source: string;
  files?: ProposalFile[];
}

/** Where `repair <name.flow.ts>` writes its proposal when --propose names none: `<name>.repair.json` beside the file. */
export function defaultProposalFile(flowFile: string): string {
  const absolute = path.resolve(flowFile);
  return path.join(path.dirname(absolute), `${path.basename(absolute).replace(/\.flow\.ts$/, '')}.repair.json`);
}

/**
 * Make room for a proposal at the default path. An earlier proposal there that
 * can no longer apply (it was applied, or its target moved on since) is
 * removed with its staged candidate, and `cleared` is returned. One that still
 * applies is the reviewer's: `pending`, and nothing is touched.
 */
export function clearStaleProposal(file: string): 'absent' | 'cleared' | 'pending' {
  if (!fs.existsSync(file)) return 'absent';
  let p: Partial<RepairProposal>;
  try {
    p = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<RepairProposal>;
  } catch {
    return 'pending';
  }
  if (p.kind !== 'sitelooper-repair' || typeof p.target !== 'string') return 'pending';
  // The flow file with its data file, as the proposal hashed it (readFlowSource).
  const current = fs.existsSync(p.target) ? sourceHash(readFlowSource(p.target)) : null;
  if (current === p.originalHash) return 'pending';
  removeStagedCandidate(p.candidateFile, p.target);
  fs.unlinkSync(file);
  return 'cleared';
}

/**
 * Remove a proposal's staged candidate pair (`<name>.proposal-<id>.flow.ts` and
 * its `.flow.data.ts`), and only that: a file beside the target with the staged
 * name, never another path a proposal names. A shared runtime is pruneRuntimes'.
 */
function removeStagedCandidate(candidateFile: unknown, target: string): void {
  if (typeof candidateFile !== 'string') return;
  const candidate = path.resolve(candidateFile);
  if (path.dirname(candidate) !== path.dirname(path.resolve(target)) || !/\.proposal-[0-9a-f]{8}\.flow\.ts$/.test(candidate)) return;
  for (const staged of [candidate, dataFileOf(candidate)]) if (fs.existsSync(staged)) fs.unlinkSync(staged);
}

/** Stage beside the user's spec so relative fixture imports retain their meaning. */
export function stageProposal(target: string, candidate: string | FlowFileSet): StagedProposal {
  const absolute = path.resolve(target);
  const base = path.basename(absolute, '.flow.ts');
  const originalSpec = path.join(path.dirname(absolute), `${base}.spec.ts`);
  if (!fs.existsSync(originalSpec)) throw new Error(`no sibling spec: ${originalSpec}`);
  const name = `${base}.proposal-${randomUUID().slice(0, 8)}`;
  const flowFile = path.join(path.dirname(absolute), `${name}.flow.ts`);
  const specFile = path.join(path.dirname(absolute), `${name}.spec.ts`);
  const original = fs.readFileSync(originalSpec, 'utf8');
  const moduleName = `./${base}.flow`;
  let count = 0;
  const scaffold = original.replace(/(['"])([^'"\r\n]+)\1/g, (whole, quote: string, value: string) => {
    if (![moduleName, `${moduleName}.ts`, `${moduleName}.js`].includes(value)) return whole;
    count++;
    return `${quote}./${name}.flow${value.slice(moduleName.length)}${quote}`;
  });
  if (!count) throw new Error(`the spec must import ${moduleName} to validate a staged repair`);
  const source = typeof candidate === 'string' ? candidate : flowSetFor(candidate, absolute).flow;
  let files: ProposalFile[] | undefined;
  if (typeof candidate === 'string') fs.writeFileSync(flowFile, candidate, { flag: 'wx' });
  else {
    const staged = stageFlowSet(flowFile, candidate);
    files = [
      { target: dataFileOf(absolute), staged: staged.dataFile, hash: sourceHash(fs.readFileSync(staged.dataFile, 'utf8')) },
      { target: staged.runtimeFile, staged: staged.runtimeFile, hash: sourceHash(candidate.runtime.source) },
    ];
  }
  fs.writeFileSync(specFile, scaffold, { flag: 'wx' });
  return { flowFile, specFile, originalSpec, originalSpecHash: sourceHash(original), source, ...(files ? { files } : {}) };
}

export function saveProposal(file: string, data: Omit<RepairProposal, 'schemaVersion' | 'kind' | 'createdAt' | 'candidateHash' | 'specHash'>): RepairProposal {
  const proposal: RepairProposal = {
    ...data, schemaVersion: 1, kind: 'sitelooper-repair', createdAt: new Date().toISOString(),
    candidateHash: sourceHash(data.source), specHash: sourceHash(fs.readFileSync(data.specFile, 'utf8')),
  };
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(proposal, null, 2) + '\n', { flag: 'wx' });
  return proposal;
}

/** Apply the exact checked candidate, refusing stale inputs or changed evidence. No browser run. */
export function applyProposal(file: string): { target: string; changes: string[]; liveExecutions: 0 } {
  const p = JSON.parse(fs.readFileSync(file, 'utf8')) as RepairProposal;
  if (p.schemaVersion !== 1 || p.kind !== 'sitelooper-repair' || typeof p.source !== 'string') throw new Error('unsupported repair proposal');
  if (!p.verification?.ran || !p.verification.passed || p.verification.timedOut || p.verification.skippedCount || p.verification.driftCount || p.verification.satisfied?.length) {
    throw new Error('proposal has no clean compiled-spec verification; create a new verified proposal');
  }
  if (sourceHash(p.source) !== p.candidateHash) throw new Error('proposal candidate changed after verification');
  // The staged flow imports its staged data file; at the target it imports the target's.
  if (sourceHash(retargetFlowSource(fs.readFileSync(p.candidateFile, 'utf8'), p.target)) !== p.candidateHash) throw new Error('staged candidate changed after verification');
  for (const f of p.files ?? []) {
    if (!fs.existsSync(f.staged) || sourceHash(fs.readFileSync(f.staged, 'utf8')) !== f.hash) throw new Error(`staged candidate file changed after verification: ${f.staged}`);
  }
  // The flow file and its data file together (readFlowSource): either one edited is a changed target.
  if (sourceHash(readFlowSource(p.target)) !== p.originalHash) throw new Error('target changed since proposal; create a new proposal');
  if (sourceHash(fs.readFileSync(p.specFile, 'utf8')) !== p.specHash) throw new Error('user spec changed since verification; create a new proposal');
  if (p.recording) {
    if (typeof p.recording.source !== 'string' || typeof p.recording.file !== 'string' || !fs.existsSync(p.recording.file)) throw new Error('unsupported repair proposal');
    if (sourceHash(fs.readFileSync(p.recording.file, 'utf8')) !== p.recording.originalHash) throw new Error(`recording ${p.recording.file} changed since proposal; create a new proposal`);
  }
  const write = (file: string, text: string) => {
    const temp = `${file}.${randomUUID()}.tmp`;
    fs.writeFileSync(temp, text, { flag: 'wx' });
    try { fs.renameSync(temp, file); } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
  };
  // The recording first: a flow file naming a newer recording than its bundle holds would read as stale.
  if (p.recording) write(p.recording.file, p.recording.source);
  // Data and runtime first, so the flow file never names a file that is not there yet.
  for (const f of p.files ?? []) if (path.resolve(f.staged) !== path.resolve(f.target)) write(f.target, fs.readFileSync(f.staged, 'utf8'));
  write(p.target, p.source);
  if (p.files?.length) pruneRuntimes(path.dirname(p.target));
  // The staged pair has served its purpose: the target now holds it.
  removeStagedCandidate(p.candidateFile, p.target);
  return { target: p.target, changes: p.changes, liveExecutions: 0 };
}
