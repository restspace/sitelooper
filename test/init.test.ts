import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InitExistsError, initReport, runInit } from '../src/cli/init.js';
import { loadProjectConfig } from '../src/project.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function proj(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-init-'));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}
const pkg = (scripts: Record<string, string>) => JSON.stringify({ scripts });

describe('init detection', () => {
  it('detects the playwright config, its baseURL and a reset script', () => {
    const dir = proj({
      'playwright.config.ts': "export default { use: { baseURL: 'http://localhost:3000' } };",
      'package.json': pkg({ test: 'x', 'reset:e2e': 'node reset.js' }),
    });
    const r = runInit(dir);
    expect(r.detected).toEqual({ playwrightConfig: 'playwright.config.ts', targetUrl: 'http://localhost:3000', resetScript: 'reset:e2e' });
    expect(r.config).toMatchObject({
      targetUrl: 'http://localhost:3000',
      playwright: { config: 'playwright.config.ts' },
      isolation: { reset: 'npm run reset:e2e' },
      bundleDir: '.sitelooper/flows',
      vars: {},
    });
    // The written file loads through the real parser.
    const loaded = loadProjectConfig(dir);
    expect(loaded.resetCommand).toBe('npm run reset:e2e');
    expect(loaded.playwright.config).toBe(path.join(dir, 'playwright.config.ts'));
    const report = initReport(r).join('\n');
    expect(report).toContain('isolation.reset: npm run reset:e2e');
    expect(report).toContain('still to fill in');
    expect(report).not.toContain('isolation:');
  });

  it.each(['mts', 'js', 'mjs', 'cjs'])('finds playwright.config.%s', (ext) => {
    const dir = proj({ [`playwright.config.${ext}`]: 'module.exports = { use: { baseURL: "https://app.test/" } };' });
    expect(runInit(dir).detected).toEqual({ playwrightConfig: `playwright.config.${ext}`, targetUrl: 'https://app.test/' });
  });

  it('picks reset scripts in priority order', () => {
    expect(runInit(proj({ 'package.json': pkg({ seed: 'a', 'db:reset': 'b' }) })).detected.resetScript).toBe('db:reset');
    expect(runInit(proj({ 'package.json': pkg({ 'db:seed': 'a', 'test:reset': 'b' }) })).detected.resetScript).toBe('test:reset');
  });

  it('ignores a templated or env-only baseURL', () => {
    const dir = proj({ 'playwright.config.ts': 'export default { use: { baseURL: process.env.BASE_URL } };' });
    const r = runInit(dir);
    expect(r.detected).toEqual({ playwrightConfig: 'playwright.config.ts' });
    expect(r.remaining.join('\n')).toContain('targetUrl');
  });

  it('detects nothing in an empty directory and says what to fill in', () => {
    const r = runInit(proj());
    expect(r.detected).toEqual({});
    expect(r.config).not.toHaveProperty('isolation');
    expect(r.config).not.toHaveProperty('targetUrl');
    const report = initReport(r).join('\n');
    expect(report).toContain('detected: nothing');
    expect(report).toContain('isolation:');
    expect(report).toContain('targetUrl');
    expect(/^[\x20-\x7e\n]*$/.test(report)).toBe(true);
  });

  it('survives an unreadable package.json', () => {
    expect(runInit(proj({ 'package.json': '{nope' })).detected).toEqual({});
  });
});

describe('init existing config', () => {
  it('refuses to overwrite, and --force does', () => {
    const dir = proj({ 'sitelooper.config.json': '{"targetUrl":"http://old"}' });
    expect(() => runInit(dir)).toThrow(InitExistsError);
    expect(fs.readFileSync(path.join(dir, 'sitelooper.config.json'), 'utf8')).toContain('http://old');
    runInit(dir, { force: true });
    expect(fs.readFileSync(path.join(dir, 'sitelooper.config.json'), 'utf8')).not.toContain('http://old');
  });
});
