import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('doc fragments', () => {
  it('README, docs, skills and the generated help fragments are in sync', () => {
    const script = path.resolve(__dirname, '../scripts/sync-docs.mjs');
    const res = spawnSync(process.execPath, [script, '--check'], { encoding: 'utf8' });
    expect(res.status, res.stderr).toBe(0);
  });
});
