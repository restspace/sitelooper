import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyProposal, clearStaleProposal, defaultProposalFile, saveProposal, sourceHash, stageProposal } from '../src/spec/proposal.js';
import type { SpecCheckResult } from '../src/spec/check.js';

let dir: string;
let target: string;
const original = 'export const value = 1;';
const repaired = 'export const value = 2;';
const verification = { ran: true, passed: true, driftCount: 0, satisfied: [] } as unknown as SpecCheckResult;
beforeEach(() => {
  dir = fs.mkdtempSync(path.resolve('test/.proposal-test-'));
  target = path.join(dir, 'demo.flow.ts');
  fs.writeFileSync(target, original);
  fs.writeFileSync(path.join(dir, 'demo.spec.ts'), "import { test } from './fixtures';\nimport { value } from './demo.flow';\n");
});
afterEach(() => {
  expect(path.dirname(dir)).toBe(path.resolve('test'));
  expect(path.basename(dir)).toMatch(/^\.proposal-test-/);
  fs.rmSync(dir, { recursive: true, force: true });
});
function propose(check = verification) {
  const staged = stageProposal(target, repaired);
  const file = path.join(dir, 'proposal.json');
  saveProposal(file, { target, originalHash: sourceHash(original), source: repaired,
    specFile: staged.originalSpec, candidateFile: staged.flowFile, candidateSpec: staged.specFile,
    changes: ['save: candidate promoted'], liveExecutions: 3, verification: check });
  return { file, staged };
}
describe('staged repair application', () => {
  it('preserves relative fixture imports and only applies the exact candidate after review', () => {
    const { file, staged } = propose();
    expect(fs.readFileSync(target, 'utf8')).toBe(original);
    expect(fs.readFileSync(staged.specFile, 'utf8')).toContain("from './fixtures'");
    expect(fs.readFileSync(staged.specFile, 'utf8')).not.toContain("from './demo.flow'");
    expect(applyProposal(file)).toMatchObject({ target, liveExecutions: 0 });
    expect(fs.readFileSync(target, 'utf8')).toBe(repaired);
    expect(fs.readFileSync(staged.originalSpec, 'utf8')).toContain("from './demo.flow'");
  });
  it.each(['target', 'spec', 'candidate'] as const)('refuses a stale %s', (kind) => {
    const { file, staged } = propose();
    fs.appendFileSync(kind === 'target' ? target : kind === 'spec' ? staged.originalSpec : staged.flowFile, '\n// changed');
    expect(() => applyProposal(file)).toThrow(/changed/);
  });
  it('refuses failed, drifted or skipped verification', () => {
    const { file } = propose({ ...verification, driftCount: 1 });
    expect(() => applyProposal(file)).toThrow(/no clean/);
    expect(fs.readFileSync(target, 'utf8')).toBe(original);
  });
});

describe('a readable repair carries its recording', () => {
  const bundleBefore = '{"flow":"before"}';
  const bundleAfter = '{"flow":"after"}';
  function proposeWithRecording() {
    const bundle = path.join(dir, 'procedures.json');
    fs.writeFileSync(bundle, bundleBefore);
    const staged = stageProposal(target, repaired);
    const file = path.join(dir, 'proposal.json');
    saveProposal(file, { target, originalHash: sourceHash(original), source: repaired,
      specFile: staged.originalSpec, candidateFile: staged.flowFile, candidateSpec: staged.specFile,
      changes: ['round 1: re-recorded 02-save'], liveExecutions: 4, verification,
      recording: { file: bundle, originalHash: sourceHash(bundleBefore), source: bundleAfter } });
    return { file, bundle };
  }
  it('writes the bundle and the flow file together on apply', () => {
    const { file, bundle } = proposeWithRecording();
    expect(fs.readFileSync(bundle, 'utf8')).toBe(bundleBefore);
    applyProposal(file);
    expect(fs.readFileSync(bundle, 'utf8')).toBe(bundleAfter);
    expect(fs.readFileSync(target, 'utf8')).toBe(repaired);
  });
  it('refuses, writing neither, when the bundle changed since the proposal', () => {
    const { file, bundle } = proposeWithRecording();
    fs.writeFileSync(bundle, '{"flow":"edited"}');
    expect(() => applyProposal(file)).toThrow(/recording .* changed since proposal/);
    expect(fs.readFileSync(target, 'utf8')).toBe(original);
    expect(fs.readFileSync(bundle, 'utf8')).toBe('{"flow":"edited"}');
  });
});

describe('the default proposal path', () => {
  it('is <name>.repair.json beside the flow file', () => {
    expect(defaultProposalFile(target)).toBe(path.join(dir, 'demo.repair.json'));
  });
  it('keeps an unapplied proposal, and clears an applied one with its staged candidate', () => {
    const fallback = defaultProposalFile(target);
    expect(clearStaleProposal(fallback)).toBe('absent');
    const staged = stageProposal(target, repaired);
    saveProposal(fallback, { target, originalHash: sourceHash(original), source: repaired,
      specFile: staged.originalSpec, candidateFile: staged.flowFile, candidateSpec: staged.specFile,
      changes: [], liveExecutions: 2, verification });
    expect(clearStaleProposal(fallback)).toBe('pending');
    expect(fs.existsSync(fallback)).toBe(true);
    applyProposal(fallback);
    expect(clearStaleProposal(fallback)).toBe('cleared');
    expect(fs.existsSync(fallback)).toBe(false);
    expect(fs.existsSync(staged.flowFile)).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe(repaired);
  });
  it('treats a file it cannot read as a proposal as pending, and never deletes it', () => {
    const fallback = defaultProposalFile(target);
    fs.writeFileSync(fallback, 'not json');
    expect(clearStaleProposal(fallback)).toBe('pending');
    expect(fs.readFileSync(fallback, 'utf8')).toBe('not json');
  });
});
