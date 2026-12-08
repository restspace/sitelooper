import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findProjectConfig, loadProjectConfig, ProjectConfigError } from '../src/project.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function project(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-project-'));
  dirs.push(dir);
  return dir;
}

describe('project config', () => {
  it('finds the nearest config from a nested working directory and resolves its paths at the project root', () => {
    const root = project();
    const nested = path.join(root, 'packages', 'app');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(root, 'sitelooper.config.json'), JSON.stringify({
      targetUrl: 'http://localhost:4173',
      requiredVars: ['runid', 'account'],
      vars: { account: 'test-account' },
      resetCommand: 'npm run reset:e2e',
      playwright: { config: 'test/playwright.config.ts', project: 'chromium' },
      fixtureIsolation: true,
      verificationRuns: 4,
      negativeSpec: 'test/fault.spec.ts',
      outputDir: 'test/generated',
      snapshotFile: '.sitelooper/demo.bundle.json',
      bundleDir: 'e2e/bundles',
      style: 'readable',
    }));

    expect(findProjectConfig(nested)).toBe(path.join(root, 'sitelooper.config.json'));
    expect(loadProjectConfig(nested)).toEqual({
      file: path.join(root, 'sitelooper.config.json'),
      root,
      targetUrl: 'http://localhost:4173',
      requiredVars: ['runid', 'account'],
      vars: { account: 'test-account' },
      resetCommand: 'npm run reset:e2e',
      playwright: { config: path.join(root, 'test/playwright.config.ts'), project: 'chromium' },
      fixtureIsolation: true,
      verificationRuns: 4,
      negativeSpec: path.join(root, 'test/fault.spec.ts'),
      outputDir: path.join(root, 'test/generated'),
      snapshotFile: path.join(root, '.sitelooper/demo.bundle.json'),
      bundleDir: path.join(root, 'e2e/bundles'),
      style: 'readable',
    });
  });

  it('has stable project-local defaults when no config exists', () => {
    const root = project();
    expect(loadProjectConfig(root)).toMatchObject({
      file: null,
      root,
      requiredVars: [],
      vars: {},
      playwright: {},
      verificationRuns: 3,
      outputDir: path.join(root, 'tests/sitelooper'),
      snapshotFile: path.join(root, '.sitelooper/procedures.json'),
      bundleDir: path.join(root, '.sitelooper/flows'),
      // The readable style is opt-in in this release.
      style: 'runtime',
    });
  });

  it('rejects a bundleDir that is not a non-empty string', () => {
    const root = project();
    fs.writeFileSync(path.join(root, 'sitelooper.config.json'), JSON.stringify({ bundleDir: '' }));
    expect(() => loadProjectConfig(root)).toThrow(/bundleDir must be a non-empty string/);
  });

  it('rejects a style that is neither readable nor runtime', () => {
    const root = project();
    fs.writeFileSync(path.join(root, 'sitelooper.config.json'), JSON.stringify({ style: 'pretty' }));
    expect(() => loadProjectConfig(root)).toThrow(/style must be "readable" or "runtime"/);
  });

  it('rejects invalid readiness settings with a useful field name', () => {
    const root = project();
    fs.writeFileSync(path.join(root, 'sitelooper.config.json'), JSON.stringify({ verificationRuns: 0 }));
    expect(() => loadProjectConfig(root)).toThrow(/verificationRuns must be a positive integer/);
  });

  describe('isolation and vars forms', () => {
    function load(config: object) {
      const root = project();
      fs.writeFileSync(path.join(root, 'sitelooper.config.json'), JSON.stringify(config));
      return () => loadProjectConfig(root);
    }

    it('isolation "fixtures" derives fixtureIsolation', () => {
      const cfg = load({ isolation: 'fixtures' })();
      expect(cfg.fixtureIsolation).toBe(true);
      expect(cfg.resetCommand).toBeUndefined();
    });

    it('isolation { reset } derives resetCommand', () => {
      const cfg = load({ isolation: { reset: 'npm run reset:e2e' } })();
      expect(cfg.resetCommand).toBe('npm run reset:e2e');
      expect(cfg.fixtureIsolation).toBeUndefined();
    });

    it('legacy resetCommand and fixtureIsolation still work, and agreeing duplicates are fine', () => {
      expect(load({ resetCommand: 'x' })().resetCommand).toBe('x');
      expect(load({ fixtureIsolation: true })().fixtureIsolation).toBe(true);
      expect(load({ isolation: 'fixtures', fixtureIsolation: true })().fixtureIsolation).toBe(true);
      expect(load({ isolation: { reset: 'x' }, resetCommand: 'x' })().resetCommand).toBe('x');
    });

    it('conflicting isolation forms are a ProjectConfigError', () => {
      for (const config of [
        { isolation: 'fixtures', resetCommand: 'x' },
        { isolation: 'fixtures', fixtureIsolation: false },
        { isolation: { reset: 'x' }, resetCommand: 'y' },
        { isolation: { reset: 'x' }, fixtureIsolation: true },
      ]) {
        const fn = load(config);
        expect(fn).toThrow(ProjectConfigError);
        expect(fn).toThrow(/conflicts/);
      }
    });

    it('rejects malformed isolation', () => {
      expect(load({ isolation: 'reset' })).toThrow(/isolation must be/);
      expect(load({ isolation: { reset: '' } })).toThrow(/isolation.reset/);
      expect(load({ isolation: { reset: 'x', other: 1 } })).toThrow(/only "reset"/);
    });

    it('vars accept strings and { value, required } and merge into requiredVars', () => {
      const cfg = load({
        requiredVars: ['a'],
        vars: { plain: 'p', both: { value: 'v', required: true }, onlyReq: { required: true }, onlyVal: { value: 'w' }, no: { required: false } },
      })();
      expect(cfg.vars).toEqual({ plain: 'p', both: 'v', onlyVal: 'w' });
      expect(cfg.requiredVars).toEqual(['a', 'both', 'onlyReq']);
    });

    it('rejects malformed vars entries', () => {
      expect(load({ vars: { a: 3 } })).toThrow(/vars.a must be a string or an object/);
      expect(load({ vars: { a: { value: 3 } } })).toThrow(/vars.a.value/);
      expect(load({ vars: { a: { required: 'yes' } } })).toThrow(/vars.a.required/);
      expect(load({ vars: { a: { nope: 1 } } })).toThrow(/unknown key/);
    });
  });
});
