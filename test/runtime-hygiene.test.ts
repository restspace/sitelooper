/**
 * The shared runtime (`_sitelooper/runtime-<hash>.ts`) is copied from the
 * execution modules into every user's test directory, comments included, so
 * it must not carry the bench apps' seed credentials (smoke-dx-api-2 note 6).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXECUTION_MODULES } from '../src/spec/runtime-source.js';

const SEED_CREDENTIALS = [/bench-pass-\d+/, /bench-admin-pass/];

describe('shared runtime hygiene', () => {
  it('no execution module copied into the runtime names a bench seed credential', () => {
    for (const name of EXECUTION_MODULES) {
      const source = fs.readFileSync(path.join('src', 'execution', `${name}.ts`), 'utf8');
      for (const pattern of SEED_CREDENTIALS) expect(source, `src/execution/${name}.ts`).not.toMatch(pattern);
    }
  });
});
