import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emitReadableFlowFile, emitStandaloneSpecFile, NO_FALLBACK_WARNING } from '../src/spec/emit-readable.js';
import { emitSpecFile } from '../src/spec/emit.js';
import { scaffold08 } from './fixture/scaffold-08.js';
import { findStepAnchor } from '../src/spec/check.js';
import { isReadableFlowFile, readableSource, readableSpecHash } from '../src/spec/lift.js';
import type { SpecFlow, SpecSegment, SpecStep } from '../src/spec/ir.js';
import type { SkillStep } from '../src/skills/store.js';

/**
 * The readable style (src/spec/emit-readable.ts): a compiled flow as plain
 * Playwright code. The primary fixture is the real SpecFlow of the Snipe-IT
 * pilot (cloud run sie2e1), whose runtime-style file was 17,700 lines.
 */
const SNIPEIT = JSON.parse(fs.readFileSync(path.resolve('test/fixture/readable-snipeit.spec.json'), 'utf8')) as SpecFlow;
const EXPECTED = path.resolve('test/fixture/readable-snipeit.flow.ts');
const OPTS = { compilerVersion: '0.8.0', bundleRelPath: '../.sitelooper/procedures.json' };
const emit = (spec: SpecFlow) => emitReadableFlowFile(spec, OPTS);

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.resolve('test/.emit-readable-'));
});
afterAll(() => {
  expect(path.basename(dir)).toMatch(/^\.emit-readable-/);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Type-check files against the repo's @playwright/test, as a consumer project would compile them. */
function typeErrors(files: Record<string, string>): string[] {
  const sub = fs.mkdtempSync(path.join(dir, 'tc-'));
  const paths = Object.entries(files).map(([name, source]) => {
    const p = path.join(sub, name);
    fs.writeFileSync(p, source);
    return p;
  });
  const program = ts.createProgram(paths, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  });
  return ts.getPreEmitDiagnostics(program).map((d) => {
    const where = d.file && d.start !== undefined ? `${path.basename(d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start).line + 1} ` : '';
    return where + ts.flattenDiagnosticMessageText(d.messageText, ' ');
  });
}

/** The emitted module, transpiled and imported (only what runs before any `test.*` call is exercised). */
async function load(source: string, name: string): Promise<Record<string, any>> {
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const file = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(file, js);
  return import(pathToFileURL(file).href);
}

const lines = (source: string) => source.split('\n').map((l) => l.trim());

// --- small SpecFlow builders for the synthetic cases ---------------------------

const ORIGIN = 'http://app.test';
const role = (r: string, name: string) => ({ kind: 'role' as const, role: r, name });
const css = (selector: string) => ({ kind: 'css' as const, selector });
const point = { kind: 'point' as const, x: 1, y: 1, w: 1, h: 1, role: null, tag: 'div', vw: 1280, vh: 900 };

function seg(id: string, url: string, steps: SkillStep[], extra: Partial<SpecSegment> = {}): SpecSegment {
  return { id, template: id, params: {}, preconditions: { urlPattern: `${ORIGIN}${url}` }, steps, ...extra };
}
function flow(steps: SpecStep[], extra: Partial<SpecFlow> = {}): SpecFlow {
  return { version: 2, name: 'synthetic', origin: ORIGIN, startUrl: `${ORIGIN}/`, vars: [], steps, ...extra };
}
function fstep(id: string, segments: SpecSegment[], extra: Partial<SpecStep> = {}): SpecStep {
  return { id, instruction: `do ${id}`, params: {}, outputs: [], segments, ...extra };
}
const click = (target: unknown[], expect?: SkillStep['expect']): SkillStep => ({ tool: 'click', args: {}, locators: { target: target as never }, ...(expect ? { expect } : {}) });

describe('the Snipe-IT pilot', () => {
  const out = emit(SNIPEIT);

  it('compiles to the committed file, byte for byte, well under 250 lines', () => {
    expect(out.source).toBe(fs.readFileSync(EXPECTED, 'utf8'));
    expect(out.source.split('\n').length).toBeLessThan(250);
    expect(out.diagnostics).toEqual([]);
    expect(out.warnings[0]).toBe(NO_FALLBACK_WARNING);
  });

  it('is deterministic: the same SpecFlow (or a deep copy) gives identical source', () => {
    expect(emit(SNIPEIT).source).toBe(out.source);
    expect(emit(JSON.parse(JSON.stringify(SNIPEIT))).source).toBe(out.source);
  });

  it('type-checks against @playwright/test together with the shared scaffold', () => {
    expect(typeErrors({ 'asset-checkout.flow.ts': out.source, 'asset-checkout.spec.ts': emitSpecFile(SNIPEIT) })).toEqual([]);
  }, 60_000);

  it('still type-checks a spec scaffolded by 0.8 (createFlowRun, runFlow, steps, BUDGET_MS, RECORDED_USE)', () => {
    expect(typeErrors({ 'asset-checkout.flow.ts': out.source, 'asset-checkout.spec.ts': scaffold08('asset-checkout', "{ runid: process.env['RUNID'] ?? '' }") })).toEqual([]);
  }, 60_000);

  it('puts the fixture above the first @step marker, so a frame in it is never anchored to a step', () => {
    const at = out.source.indexOf('const flowTest = test.extend');
    expect(at).toBeGreaterThan(out.source.indexOf('export const steps = {'));
    expect(at).toBeLessThan(out.source.indexOf('// @step '));
    const line = out.source.slice(0, out.source.indexOf('runFlow(page, { ...varsFromEnv()')).split('\n').length;
    expect(findStepAnchor(out.source, line)).toBeNull();
  });

  it('fills an unset input with a fresh alphanumeric value, and still refuses one that is only whitespace', async () => {
    const mod = await load(out.source, 'snipeit-env');
    const saved = process.env.RUNID;
    try {
      delete process.env.RUNID;
      const a = mod.varsFromEnv().runid as string;
      expect(a).toMatch(/^ci[a-z0-9]{10,}$/);
      process.env.RUNID = '';
      expect(mod.varsFromEnv().runid).toMatch(/^ci[a-z0-9]+$/);
      expect(mod.freshVar('runid')).not.toBe(mod.freshVar('runid'));
      process.env.RUNID = 'r42';
      expect(mod.varsFromEnv()).toEqual({ runid: 'r42' });
      process.env.RUNID = '   ';
      expect(mod.varsFromEnv()).toEqual({ runid: '   ' });
      await expect(mod.runFlow({ goto: async () => {} }, mod.varsFromEnv())).rejects.toThrow(/missing required flow inputs?: RUNID/);
    } finally {
      if (saved === undefined) delete process.env.RUNID;
      else process.env.RUNID = saved;
    }
  });

  it('carries the header, marker and source line every tool detects it by', () => {
    const head = out.source.split('\n').slice(0, 4);
    expect(head[0]).toBe('// Generated by sitelooper 0.8.0 from flow "asset-checkout" (readable style) — regenerate, don\'t edit:');
    expect(head[1]).toBe('//   sitelooper compile asset-checkout --style readable');
    expect(head[2]).toBe('// @sitelooper-readable v1');
    expect(isReadableFlowFile(out.source)).toBe(true);
    expect(readableSource(out.source)).toEqual({ flow: 'asset-checkout', bundle: '../.sitelooper/procedures.json', specHash: readableSpecHash(SNIPEIT) });
    expect(out.source.match(/^import .*$/gm)).toEqual(["import { expect, test, type Locator, type Page } from '@playwright/test';"]);
  });

  it('exports the metadata readiness parses, in its exact syntax', () => {
    const metadata = (name: string) => JSON.parse(out.source.match(new RegExp(`export const ${name} = (\\[[^;]*?\\]) as const;`))![1]);
    expect(metadata('flowStepIds')).toEqual(['01-signin', '02-create', '03-verify', '04-assert']);
    expect(metadata('requiredInputNames')).toEqual(['runid']);
    expect(metadata('requiredEnvNames')).toEqual(['E2E_ADMIN_PASSWORD', 'E2E_ADMIN_USERNAME']);
    for (const name of ['createFlowRun', 'runFlow', 'steps', 'BUDGET_MS', 'RECORDED_USE']) expect(out.source).toMatch(new RegExp(`export (?:async )?(?:function|const) ${name}\\b`));
  });

  it('writes relative urls: the recorded origin appears only as the last-resort fallback', () => {
    expect(out.source.split('http://127.0.0.1:8000').length - 1).toBe(1);
    expect(out.source).toContain("export const RECORDED_ORIGIN = 'http://127.0.0.1:8000';");
    const l = lines(out.source);
    expect(l).toContain("await visit(page, '/hardware/create');");
    expect(l).toContain('await expect(page).toHaveURL(/:\\/\\/[^/]+\\/$/);');
    expect(l).toContain('await visit(page, `/hardware/${hardwareId}`);');
  });

  it("captures 02-create's minted asset id from the url and hands it to 03-verify as {{02-create.url.p1}}", () => {
    const l = lines(out.source);
    const at = l.indexOf('await expect(page).toHaveURL(/\\/hardware\\/(\\d+)$/);');
    expect(at).toBeGreaterThan(0);
    expect(l[at + 1]).toBe('const hardwareId = page.url().match(/\\/hardware\\/(\\d+)$/)![1];');
    expect(l).toContain("outputs['02-create.url.p1'] = hardwareId;");
    expect(l).toContain("const hardwareId = need(outputs, '02-create.url.p1', '03-verify');");
    expect(l).toContain('await page.locator(`.box-header a[href$="/hardware/${hardwareId}/checkout"]`).click();');
  });

  it('chooses one readable locator per action from the recorded evidence', () => {
    const l = lines(out.source);
    // The stored Playwright role selector vouches for the role candidate of the same name.
    expect(l).toContain("await page.getByRole('button', { name: 'Login', exact: true }).click();");
    // Recorded as ambiguous (nth 0): the first match is the one the recording acted on.
    expect(l).toContain("await page.getByRole('button', { name: 'Save', exact: true }).first().click();");
    // Only the primary was checked against the element; the label after it is unverified.
    expect(l).toContain('await page.locator(\'input[name="name"]\').fill(`${vars.runid} E2E Laptop`);');
    // A select2 opener is found by the field the option set (its hidden select), not its place on the page.
    expect(l).toContain("await pick(page, page.locator('select[name=\"assigned_user\"] + .select2-container'), page.getByRole('option', { name: 'E2E Assignee (e2e-assignee)', exact: true }));");
    expect(l).toContain("await pick(page, page.locator('select[name=\"status_id\"] + .select2-container'), page.getByRole('option', { name: 'Ready to Deploy', exact: true }));");
    expect(out.source).not.toContain(".select2-container').nth(");
    expect(out.source).not.toMatch(/@[ef]\d+/);
    // One locator per action: no unions in the step bodies (the pick helper's own listbox-or-menu check aside).
    expect(out.source.slice(out.source.indexOf('async function step01Signin'))).not.toContain('.or(');
  });

  it('reads secrets from the environment and names no value', () => {
    expect(lines(out.source)).toContain("await page.getByRole('textbox', { name: 'Password', exact: true }).fill(env.E2E_ADMIN_PASSWORD);");
  });

  it('waits only where the recording shows the page moved or a submit raised an alert', () => {
    const l = lines(out.source);
    expect(l).toContain("await expect(page.getByText('You have successfully logged in.')).toBeVisible();");
    expect(l).toContain("await expect(page.getByText('Asset checked out successfully.')).toBeVisible();");
    // The option click's alert is not a submit's: no wait for it.
    expect(out.source).not.toContain('This asset can be checked out');
    // The checkout page's start pattern and its actions' expectations name one page: no url wait between them.
    // Login, Save, the asset link, Checkout, and the checkout link (whose url carries the asset id); the
    // unlabelled nav links are visits, which wait for their own load.
    expect(out.source.match(/toHaveURL\(/g)).toHaveLength(5);
    expect(out.source).toContain("await expect(page.locator('select[name=\"assigned_user\"]')).toBeVisible({ timeout: 8000 });");
  });

  it('keeps the reads a later step or the outputs use, and drops the report-only ones', () => {
    const published = [...out.source.matchAll(/outputs\['([^']+)'\] = /g)].map((m) => m[1]);
    expect(published).toEqual([
      '01-signin.dashboard_heading',
      '01-signin.final_url',
      '02-create.minted',
      '02-create.asset_page_url',
      '02-create.url.p1',
      '03-verify.asset_page_heading',
      '03-verify.checked_out_to',
    ]);
    // (read-back) targets, the title, and value reads of what 02-create typed
    expect(out.source).not.toMatch(/login_flash|page_title|asset_tag|item_1_value|purchase_date'\]|02-create\.asset_name/);
  });

  it('turns the unlabelled nav clicks into visits and prunes what that leaves dead, reporting each', () => {
    expect(out.warnings.slice(1)).toEqual([
      '02-create: s_499c57/1 recorded as a click on an unlabelled link (header > nav > div:nth-of-type(2) > ul > li:nth-of-type(2) > a) — written as a visit to where it went',
      '02-create: s_50255e/4 recorded as a click on an unlabelled link (div:nth-of-type(2) > ul > li:nth-of-type(9) > ul > li:nth-of-type(1) > a) — written as a visit to where it went',
      '02-create: left out s_50255e/1, s_50255e/2 (toggle opened and closed again: the recording shows it changed nothing)',
      '02-create: left out s_50255e/3 (opened a menu only for the step after it, which is now a visit)',
      '02-create: left out s_499c57/1 (a visit followed at once by another visit)',
      '03-verify: s_130a91/1 recorded as a click on an unlabelled link (header > nav > div:nth-of-type(2) > ul > li:nth-of-type(3) > a) — written as a visit to where it went',
      '03-verify: left out s_d9fe3e/5, s_d9fe3e/6 (opened a dropdown and dismissed it with Escape, choosing nothing)',
      '03-verify: left out s_130a91/1 (a visit followed at once by another visit)',
    ]);
    const kept = [...out.source.matchAll(/\/\/ @step (\S+ s_\w+\/\d+)/g)].map((m) => m[1]);
    for (const gone of ['02-create s_499c57/1', '02-create s_50255e/1', '02-create s_50255e/2', '02-create s_50255e/3', '03-verify s_d9fe3e/5', '03-verify s_d9fe3e/6', '03-verify s_130a91/1']) {
      expect(kept).not.toContain(gone);
    }
    // 02-create now opens the create form directly, as a person would write it.
    const create = lines(out.source.slice(out.source.indexOf('async function step02Create')));
    expect(create.slice(1, 5)).toEqual([
      '// s_50255e — recorded on /hardware',
      '// @step 02-create s_50255e/4',
      '// recorded as a click on an unlabelled link (div:nth-of-type(2) > ul > li:nth-of-type(9) > ul > li:nth-of-type(1) > a)',
      "await visit(page, '/hardware/create');",
    ]);
    // The Escape after the date fill closes the date picker: it follows a fill, not a dropdown, and stays.
    expect(kept).toContain('02-create s_bfea11/13');
  });

  it("writes the assertion's checks as expects with its sentence, none skippable", () => {
    const l = lines(out.source);
    expect(l).toContain("const failed = `assertion failed: the page of the asset '${vars.runid} E2E Laptop' shows it is checked out to E2E Assignee`;");
    // The recorded text check on a link found by that same exact name can't fail: it is written as
    // the visibility check, which the recording also made, so it is said once.
    expect(out.source).not.toContain(".toHaveText('E2E Assignee'");
    expect(l.filter((x) => x === "await expect(page.getByRole('link', { name: 'E2E Assignee', exact: true }), failed).toBeVisible();")).toHaveLength(1);
    expect(l).toContain("await expect(page.locator('h1'), failed).toContainText(`${vars.runid} E2E Laptop`, { useInnerText: true });");
    expect(out.source).toContain('export const assertStepIds = ["04-assert"] as const;');
    const body = out.source.slice(out.source.indexOf('async function step04Assert'));
    expect(body.slice(0, body.indexOf('\n}\n'))).not.toMatch(/\b(?:if|catch|try)\b/);
  });

  it('puts a findStepAnchor-parsable @step marker above every action, and a [sitelooper step] line after each step', () => {
    const src = out.source.split('\n');
    const markers = src.map((l, i) => [l.trim(), i] as const).filter(([l]) => l.startsWith('// @step'));
    expect(markers.length).toBe(32);
    for (const [line, i] of markers) {
      expect(line).toMatch(/^\/\/ @step [\w-]+ s_[0-9a-f]{6}\/\d+$/);
      // The next code line under the marker anchors to the nearest marker above it — this one, or for a
      // pick (opener and option markers stacked over one call) the option's.
      const code = src.findIndex((l, k) => k > i && !l.trim().startsWith('//'));
      const anchor = findStepAnchor(out.source, code + 1)!;
      const stacked = src[i + 1].trim().startsWith('// @step') ? src[i + 1].trim().slice('// @step '.length) : null;
      expect(anchor).toBe(stacked ?? line.slice('// @step '.length));
    }
    const at = src.findIndex((l) => l.includes("await page.getByRole('button', { name: 'Login', exact: true }).click();"));
    expect(findStepAnchor(out.source, at + 1)).toBe('01-signin s_6e55ea/3');
    // A frame inside a helper has no marker above it, so check.ts walks on to the calling step line.
    for (const helper of ['function need(', 'async function visit(', 'async function pick(']) {
      const h = src.findIndex((l) => l.startsWith(helper));
      expect(h).toBeGreaterThan(0);
      expect(findStepAnchor(out.source, h + 3)).toBeNull();
    }
    for (const id of ['01-signin', '02-create', '03-verify', '04-assert']) {
      expect(out.source).toContain(`  console.log('[sitelooper step] ${id}');`);
    }
    expect(out.source).toContain("await test.step('01-signin: Sign in as {{env:E2E_ADMIN_USERNAME}} with password {{env:E2E_ADMIN_PASSWORD}} and verify the dashboard opens', () => step01Signin(page, ctx));");
  });

  it('budgets 30 s plus 5 s per action, capped at 10 minutes, and fails a stuck action fast', () => {
    expect(out.source).toContain('export const BUDGET_MS = 190000;');
    expect(out.source).toContain('export const RECORDED_USE = {"viewport":{"width":1280,"height":900},"actionTimeout":15000,"navigationTimeout":30000};');
    const many = flow([fstep('01-a', [seg('s_aaaaaa', '/', Array.from({ length: 200 }, () => ({ tool: 'press', args: { key: 'Tab' }, locators: {} })))])]);
    expect(emit(many).source).toContain('export const BUDGET_MS = 600000;');
  });

  it('validates every missing input up front, before the browser goes anywhere', async () => {
    const mod = await load(out.source, 'snipeit');
    let navigated = false;
    const page = { goto: async () => { navigated = true; } };
    const saved = { u: process.env.E2E_ADMIN_USERNAME, p: process.env.E2E_ADMIN_PASSWORD };
    delete process.env.E2E_ADMIN_USERNAME;
    delete process.env.E2E_ADMIN_PASSWORD;
    try {
      await expect(mod.runFlow(page, { runid: '' })).rejects.toThrow('missing required flow inputs: RUNID, E2E_ADMIN_PASSWORD, E2E_ADMIN_USERNAME');
      process.env.E2E_ADMIN_USERNAME = 'admin';
      await expect(mod.runFlow(page, { runid: 'r1' })).rejects.toThrow(/^missing required flow input: E2E_ADMIN_PASSWORD$/);
      expect(navigated).toBe(false);
      expect(mod.createFlowRun()).toEqual({ drift: [], warnings: [], echoed: [] });
      expect(Object.keys(mod.steps)).toEqual(['01-signin', '02-create', '03-verify', '04-assert']);
    } finally {
      for (const [k, v] of [['E2E_ADMIN_USERNAME', saved.u], ['E2E_ADMIN_PASSWORD', saved.p]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('stops a step whose reference was never published, naming it as converge reads it', async () => {
    const mod = await load(out.source, 'snipeit-need');
    await expect(mod.steps['03-verify']({}, { vars: { runid: 'r' }, env: {}, outputs: {} })).rejects.toThrow('03-verify needs {{02-create.url.p1}}, and this run never published it');
  });
});

describe('noise pruning only where the recording proves a no-op', () => {
  const menu = [css('#menu-toggle'), point];
  const opened = { addedContains: ['- link "Asset"', '- link "License"'] };
  const closed = { removedContains: ['- link "Asset"', '- link "License"'] };
  const go = click([role('link', 'Asset')], { urlPattern: `${ORIGIN}/asset/new` });
  const one = (steps: SkillStep[]) => emit(flow([fstep('01-a', [seg('s_aaaaaa', '/', steps)])]));
  const markers = (source: string) => [...source.matchAll(/\/\/ @step 01-a s_aaaaaa\/(\d+)/g)].map((m) => Number(m[1]));

  it('(a) drops a toggle opened and closed again on the same target', () => {
    const r = one([click(menu, opened), click(menu, closed), click(menu, opened), go]);
    expect(markers(r.source)).toEqual([3, 4]);
    expect(r.warnings.some((w) => w.includes('left out s_aaaaaa/1, s_aaaaaa/2 (toggle opened and closed again'))).toBe(true);
  });

  it('(a) near misses are kept: another target, other lines, or something between', () => {
    expect(markers(one([click(menu, opened), click([css('#other'), point], closed), go]).source)).toEqual([1, 2, 3]);
    expect(markers(one([click(menu, opened), click(menu, { removedContains: ['- link "Asset"'] }), go]).source)).toEqual([1, 2, 3]);
    const between: SkillStep = { tool: 'press', args: { key: 'Escape' }, locators: {} };
    expect(markers(one([click(menu, opened), between, click(menu, closed), go]).source)).toEqual([1, 2, 3, 4]);
    // A close that also navigated did something.
    expect(markers(one([click(menu, opened), click(menu, { ...closed, urlPattern: `${ORIGIN}/elsewhere` })]).source)).toEqual([1, 2]);
  });

  it('(b) drops a navigation away and a goto straight back with nothing done on the page between', () => {
    const away = click([role('link', 'Licenses')], { urlPattern: `${ORIGIN}/licenses` });
    const back: SkillStep = { tool: 'goto', args: { url: `${ORIGIN}/` }, locators: {} };
    const r = one([away, back, go]);
    expect(markers(r.source)).toEqual([3]);
    expect(r.warnings.some((w) => w.includes('navigated away and straight back'))).toBe(true);
  });

  it('(b) near misses are kept: a goto somewhere else, or a read on the page between', () => {
    const away = click([role('link', 'Licenses')], { urlPattern: `${ORIGIN}/licenses` });
    const elsewhere: SkillStep = { tool: 'goto', args: { url: `${ORIGIN}/hardware/1` }, locators: {} };
    expect(markers(one([away, elsewhere]).source)).toEqual([1, 2]);
    const back: SkillStep = { tool: 'goto', args: { url: `${ORIGIN}/` }, locators: {} };
    const read: SkillStep = { tool: 'read', args: { what: 'text' }, label: 'count', locators: { target: [css('.count')] } };
    const r = emit(flow([fstep('01-a', [seg('s_aaaaaa', '/', [away, read, back])], { outputs: ['count'] })]));
    expect(markers(r.source)).toEqual([1, 2, 3]);
  });
});

describe('writing it the way a person would', () => {
  const linkPoint = { ...point, role: 'link', tag: 'a' };
  const navLink = (sel: string, to: string, extra: Partial<SkillStep> = {}): SkillStep => ({ ...click([css(sel), linkPoint], { urlPattern: `${ORIGIN}${to}` }), ...extra });
  const name: SkillStep = { tool: 'fill', args: { value: 'x' }, locators: { target: [role('textbox', 'Name')] } };
  const escape: SkillStep = { tool: 'press', args: { key: 'Escape' }, locators: {} };
  const one = (steps: SkillStep[], url = '/') => emit(flow([fstep('01-a', [seg('s_aaaaaa', url, steps)])]));
  const markers = (source: string) => [...source.matchAll(/\/\/ @step 01-a s_aaaaaa\/(\d+)/g)].map((m) => Number(m[1]));
  const body = (source: string) => lines(source.slice(source.indexOf('async function step01A')));

  it('(1) writes a click on an unlabelled link to a literal page as a visit, with no url wait', () => {
    const r = one([navLink('nav > li:nth-of-type(2) > a', '/hardware'), name]);
    expect(body(r.source).slice(2, 5)).toEqual(['// @step 01-a s_aaaaaa/1', '// recorded as a click on an unlabelled link (nav > li:nth-of-type(2) > a)', "await visit(page, '/hardware');"]);
    expect(r.source).not.toContain('toHaveURL');
    expect(r.warnings).toContain('01-a: s_aaaaaa/1 recorded as a click on an unlabelled link (nav > li:nth-of-type(2) > a) — written as a visit to where it went');
    // No point at all, or a point with no role, is still an unlabelled link.
    expect(one([{ ...click([css('a.x')], { urlPattern: `${ORIGIN}/hardware` }) }, name]).source).toContain("await visit(page, '/hardware');");
    expect(one([{ ...click([css('a.x'), point], { urlPattern: `${ORIGIN}/hardware` }) }, name]).source).toContain("await visit(page, '/hardware');");
  });

  it('(1) near misses stay clicks: a named target, a run-dependent url, no navigation, another effect, a non-link point', () => {
    const stays = (s: SkillStep, url = '/') => expect(one([s, name], url).source).not.toContain('await visit(');
    stays({ ...click([css('nav a'), role('link', 'Assets'), linkPoint], { urlPattern: `${ORIGIN}/hardware` }) });
    stays({ ...click([css('role=link[name="Assets"]'), linkPoint], { urlPattern: `${ORIGIN}/hardware` }) });
    stays(navLink('nav a', '/hardware/:id'));
    stays(navLink('nav a', '/hardware/{{v1}}'));
    stays(navLink('nav a', '/hardware'), '/hardware');
    stays(navLink('nav a', '/hardware', { expect: { urlPattern: `${ORIGIN}/hardware`, alertContains: 'Saved' } }));
    stays(navLink('nav a', '/hardware', { mints: { at: 'p1' } }));
    stays({ ...click([css('div.tile'), { ...point, role: 'button', tag: 'div' }], { urlPattern: `${ORIGIN}/hardware` }) });
  });

  it('(2) drops a visit followed at once by another visit; anything between keeps it', () => {
    const goto = (to: string): SkillStep => ({ tool: 'goto', args: { url: `${ORIGIN}${to}` }, locators: {} });
    const r = one([goto('/a'), goto('/b'), name]);
    expect(markers(r.source)).toEqual([2, 3]);
    expect(r.warnings).toContain('01-a: left out s_aaaaaa/1 (a visit followed at once by another visit)');
    expect(markers(one([navLink('nav a', '/licenses'), goto('/b'), name]).source)).toEqual([2, 3]);
    // near misses: an action, a wait or a kept read between
    expect(markers(one([goto('/a'), name, goto('/b')]).source)).toEqual([1, 2, 3]);
    const wait: SkillStep = { tool: 'wait_for', args: { state: 'visible' }, locators: { target: [css('h1')] } };
    expect(markers(one([goto('/a'), wait, goto('/b')]).source)).toEqual([1, 2, 3]);
    const read: SkillStep = { tool: 'read', args: { what: 'url' }, label: 'u', locators: {} };
    const kept = emit(flow([fstep('01-a', [seg('s_aaaaaa', '/', [goto('/a'), read, goto('/b')])], { outputs: ['u'] })]));
    expect(markers(kept.source)).toEqual([1, 2, 3]);
  });

  it('(3) drops the menu opener whose next step became a visit — and only then', () => {
    const opener = click([css('nav li:nth-of-type(9) > a'), linkPoint], { addedContains: ['- link "Asset"', '- link "License"'] });
    const r = one([opener, navLink('nav li:nth-of-type(9) li > a', '/hardware/create'), name], '/hardware');
    expect(markers(r.source)).toEqual([2, 3]);
    expect(r.warnings).toContain('01-a: left out s_aaaaaa/1 (opened a menu only for the step after it, which is now a visit)');
    // near misses: the next step is still a click (named), or the opener added more than a menu
    expect(markers(one([opener, click([role('link', 'Asset')], { urlPattern: `${ORIGIN}/hardware/create` }), name], '/hardware').source)).toEqual([1, 2, 3]);
    const panel = click([css('#more')], { addedContains: ['- link "Asset"', '- textbox "Notes"'] });
    expect(markers(one([panel, navLink('nav a', '/hardware/create'), name], '/hardware').source)).toEqual([1, 2, 3]);
  });

  it('(4) drops a dropdown opened and dismissed with Escape, choosing nothing', () => {
    const dropdown = click([css('#checkout_form div.redirect')], { addedContains: ['- listbox "Return to all Assets Go to Asset"', '- option "Return to all Assets"', '- option "Go to Asset"'] });
    const submit = click([role('button', 'Checkout')], { urlPattern: `${ORIGIN}/hardware` });
    const r = one([name, dropdown, escape, submit], '/checkout');
    expect(markers(r.source)).toEqual([1, 4]);
    expect(r.warnings).toContain('01-a: left out s_aaaaaa/2, s_aaaaaa/3 (opened a dropdown and dismissed it with Escape, choosing nothing)');
  });

  it('(4) near misses are kept: Escape after a fill (a date picker), a pick after the Escape, more than a listbox, nothing dismissed', () => {
    const dropdown = click([css('.select2-container')], { addedContains: ['- listbox "Sizes"', '- option "Large"'] });
    const date: SkillStep = { tool: 'fill', args: { value: '2026-03-15' }, locators: { target: [css('input[name="purchase_date"]')] }, expect: { addedContains: ['- row "March 2026"'] } };
    const submit = click([role('button', 'Save')], { urlPattern: `${ORIGIN}/done` });
    expect(markers(one([date, escape, submit], '/form').source)).toEqual([1, 2, 3]);
    expect(markers(one([dropdown, escape, click([role('option', 'Large')]), submit], '/form').source)).toEqual([1, 2, 3, 4]);
    const panel = click([css('.select2-container')], { addedContains: ['- listbox "Sizes"', '- textbox "Search"'] });
    expect(markers(one([panel, escape, submit], '/form').source)).toEqual([1, 2, 3]);
    expect(markers(one([dropdown, name, escape, submit], '/form').source)).toEqual([1, 2, 3, 4]);
  });
});

describe('every recorded tool', () => {
  const steps: SkillStep[] = [
    { tool: 'goto', args: { url: 'https://other.example/login' }, locators: {} },
    { tool: 'back', args: {}, locators: {} },
    { tool: 'goto', args: { url: `${ORIGIN}/items?tab=all` }, locators: {} },
    { tool: 'fill', args: { value: '{{v1}}' }, locators: { target: [{ kind: 'label', label: 'Name' }] } },
    { tool: 'type', args: { text: 'hello', delay_ms: 20 }, locators: { target: [{ kind: 'placeholder', placeholder: 'Search' }] } },
    { tool: 'press', args: { key: 'Enter', target: 'x' }, locators: { target: [{ kind: 'testid', attr: 'data-testid', value: 'search' }] } },
    { tool: 'press', args: { key: 'Escape' }, locators: {} },
    { tool: 'select', args: { option: 'Large' }, locators: { target: [css('select#size')] } },
    { tool: 'check', args: { checked: false }, locators: { target: [role('checkbox', 'Agree')] } },
    { tool: 'hover', args: {}, locators: { target: [{ kind: 'text', text: 'Menu' }] } },
    { tool: 'dblclick', args: {}, locators: { target: [role('row', 'Item 1')] } },
    { tool: 'right_click', args: {}, locators: { target: [role('row', 'Item 1')] } },
    { tool: 'modifier_click', args: { modifiers: ['Shift'] }, locators: { target: [role('row', 'Item 2')] } },
    { tool: 'scroll_into_view', args: {}, locators: { target: [{ kind: 'id', selector: '#footer' }] } },
    { tool: 'upload', args: { paths: ['fixtures/a.png'] }, locators: { target: [css('input[type=file]')] } },
    { tool: 'download', args: {}, locators: { target: [role('link', 'Export')] } },
    { tool: 'drag', args: {}, locators: { source: [css('.card')], target: [css('.lane-2')] } },
    { tool: 'eval', args: { expression: 'window.scrollTo(0, 0)' }, locators: {} },
    { tool: 'dialog_expect', args: { action: 'accept' }, locators: {} },
    { tool: 'set_viewport', args: { width: 800, height: 600 }, locators: {} },
    { tool: 'set_offline', args: { offline: false }, locators: {} },
    { tool: 'screenshot', args: { path: 'x.png' }, locators: {} },
    { tool: 'click', args: {}, locators: { target: [{ kind: 'scoped', container: 'tr', hasText: '{{v1}}', selector: 'a.edit' }] } },
    { tool: 'click', args: {}, locators: { target: [role('button', 'Pay')] }, contexts: { target: { frame: [{ selectors: ['iframe[name="pay"]'] }] } } },
    { tool: 'click', args: {}, locators: { target: [role('link', 'Open report')] }, effect: { kind: 'popup' } },
    { tool: 'tabs', args: { switch_to: 0 }, locators: {} },
    { tool: 'read', args: { what: 'attr', attr: 'href' }, label: 'link', locators: { target: [css('a.permalink')] } },
    { tool: 'read', args: { what: 'count' }, label: 'rows', locators: { target: [css('tbody tr')] } },
    { tool: 'read', args: { what: 'title' }, label: 'title', locators: {} },
    {
      tool: 'loop', args: {}, locators: {}, while: [css('tr.draft')], max: 5, scope: 'drain',
      body: [{ tool: 'click', args: {}, locators: { target: [css('tr.draft button.delete')] } }],
    },
    { tool: 'wait_for', args: { state: 'hidden' }, locators: { target: [css('.spinner')] } },
    { tool: 'click', args: {}, locators: { target: [point] } },
    { tool: 'teleport', args: {}, locators: {} },
  ];
  const spec = flow(
    [
      fstep('01-sign', [seg('s_111111', '/login', [{ tool: 'fill', args: { value: '{{v1}}' }, locators: { target: [role('textbox', 'Code')] } }])], { params: { v1: '{{totp:MFA_SEED}}' } }),
      fstep('02-all', [seg('s_222222', '/', steps)], { params: { v1: '{{name}}' }, outputs: ['link', 'rows', 'title'] }),
    ],
    { vars: ['name'] },
  );
  const out = emit(spec);
  const l = lines(out.source);

  it('writes one plain Playwright call per tool', () => {
    for (const line of [
      "await visit(page, '/items?tab=all');",
      "await page.goto('https://other.example/login');",
      'await page.goBack();',
      "await page.getByLabel('Name').fill(vars.name);",
      "await page.getByPlaceholder('Search').pressSequentially('hello', { delay: 20 });",
      "await page.getByTestId('search').press('Enter');",
      "await page.keyboard.press('Escape');",
      "await page.locator('select#size').selectOption('Large');",
      "await page.getByRole('checkbox', { name: 'Agree', exact: true }).uncheck();",
      "await page.getByText('Menu', { exact: true }).hover();",
      "await page.getByRole('row', { name: 'Item 1', exact: true }).dblclick();",
      "await page.getByRole('row', { name: 'Item 1', exact: true }).click({ button: 'right' });",
      "await page.getByRole('row', { name: 'Item 2', exact: true }).click({ modifiers: ['Shift'] });",
      "await page.locator('#footer').scrollIntoViewIfNeeded();",
      "await page.locator('input[type=file]').setInputFiles(['fixtures/a.png']);",
      "const download = page.waitForEvent('download');",
      "await page.locator('.card').dragTo(page.locator('.lane-2'));",
      "await page.evaluate('window.scrollTo(0, 0)');",
      "page.once('dialog', (dialog) => dialog.accept());",
      'await page.setViewportSize({ width: 800, height: 600 });',
      'await page.context().setOffline(false);',
      "await page.locator('tr', { hasText: vars.name }).locator('a.edit').click();",
      "await page.frameLocator('iframe[name=\"pay\"]').getByRole('button', { name: 'Pay', exact: true }).click();",
      "const popup = page.waitForEvent('popup');",
      'page = ctx.page = await popup;',
      'page = ctx.page = page.context().pages()[0];',
      "outputs['02-all.link'] = (await page.locator('a.permalink').getAttribute('href')) ?? '';",
      "outputs['02-all.rows'] = String(await page.locator('tbody tr').count());",
      "for (let pass = 0; pass < 5 && (await page.locator('tr.draft').count()) > 0; pass++) {",
      "await page.locator('tr.draft button.delete').first().click();",
      "await expect(page.locator('tr.draft')).toHaveCount(0);",
      "await expect(page.locator('.spinner')).toBeHidden();",
      "await page.getByRole('textbox', { name: 'Code', exact: true }).fill(await totp(env.MFA_SEED, 'MFA_SEED'));",
    ]) expect(l, line).toContain(line);
    expect(out.source).toContain('async function totp(seed: string, name: string)');
    expect(out.source).toContain('export const requiredEnvNames = ["MFA_SEED"] as const;');
  });

  it('never omits in silence: what has no plain form is a TODO, a throw and a diagnostic', () => {
    expect(out.source).toContain('// TODO: (click) has no locator a plain Playwright file can express (the recording kept only a position)');
    expect(out.source).toContain('// TODO: uses tool teleport, which has no plain Playwright form');
    expect(out.diagnostics.map((d) => [d.code, d.step])).toEqual([
      ['unsupported-capability', '02-all'],
      ['unsupported-capability', '02-all'],
    ]);
    expect(out.warnings.some((w) => w.includes('screenshot'))).toBe(true);
    // The title read is report-only.
    expect(out.source).not.toContain("outputs['02-all.title']");
  });

  it('type-checks, popups and tab switches included', () => {
    expect(typeErrors({ 'synthetic.flow.ts': out.source, 'synthetic.spec.ts': emitSpecFile(spec) })).toEqual([]);
    expect(out.source).toContain('export interface StepContext { vars: Vars; env: Env; outputs: Outputs; page?: Page }');
    expect(out.source).toContain('() => step02All(ctx.page ?? page, ctx)');
  }, 60_000);

  it('computes the TOTP code RFC 6238 gives for the test seed', async () => {
    const mod = await load(out.source.replace('async function totp(', 'export async function totp('), 'totp');
    const realNow = Date.now;
    // RFC 6238 appendix B, SHA-1, T = 59 s: 94287082 (8 digits) → 287082 (6 digits); seed "12345678901234567890" in base32.
    Date.now = () => 59_000 - 10_000;
    try {
      expect(await mod.totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 'MFA_SEED')).toBe(String(94287082 % 1e6).padStart(6, '0'));
    } finally {
      Date.now = realNow;
    }
  });
});

describe('references, minted values and url outputs', () => {
  it('publishes a consumed url part a step minted on a url it visited, and refuses a reference nothing can publish', () => {
    const create = fstep(
      '01-create',
      [
        seg('s_aaaaaa', '/tasks/new', [click([role('button', 'Save')], { urlPattern: `${ORIGIN}/tasks/{{d1}}` })], { derived: { d1: { step: 1, at: 'p1', example: 'abc12' } } }),
        seg('s_bbbbbb', '/tasks/{{d1}}', [
          click([role('link', 'Back to list')], { urlPattern: `${ORIGIN}/tasks` }),
          { tool: 'read', args: { what: 'text', target: '(read-back)' }, label: 'secret', locators: { target: [css('.x')] } },
        ]),
      ],
      { urlRoutes: { 'url.p1': `${ORIGIN} p0=tasks` } },
    );
    const use = fstep('02-open', [seg('s_cccccc', '/tasks', [{ tool: 'goto', args: { url: `${ORIGIN}/tasks/{{v1}}/edit` }, locators: {} }, { tool: 'fill', args: { value: '{{v2}}' }, locators: { target: [role('textbox', 'Ref')] } }])], {
      params: { v1: '{{01-create.url.p1}}', v2: '{{01-create.secret}}' },
    });
    const out = emit(flow([create, use]));
    const l = lines(out.source);
    expect(l).toContain('await expect(page).toHaveURL(/\\/tasks\\/([^/]+)$/);');
    expect(l).toContain('const taskId = page.url().match(/\\/tasks\\/([^/]+)$/)![1];');
    expect(l).toContain("outputs['01-create.url.p1'] = taskId;");
    // A consumed read is kept even when it is a read-back.
    expect(l).toContain("outputs['01-create.secret'] = (await page.locator('.x').innerText()).trim();");
    expect(l).toContain("const taskId = need(outputs, '01-create.url.p1', '02-open');");
    expect(l).toContain('await visit(page, `/tasks/${taskId}/edit`);');
    expect(l).toContain("await page.getByRole('textbox', { name: 'Ref', exact: true }).fill(secret);");
    expect(out.diagnostics).toEqual([]);

    const orphan = fstep('02-open', [seg('s_cccccc', '/tasks', [{ tool: 'fill', args: { value: '{{v1}}' }, locators: { target: [role('textbox', 'Ref')] } }])], { params: { v1: '{{01-create.nothing}}' } });
    const refused = emit(flow([create, orphan]));
    expect(refused.diagnostics.map((d) => [d.code, d.step, d.severity])).toEqual([['unsourced-ref', '01-create', 'error']]);
    expect(refused.source).toContain('// TODO: publish 01-create.nothing');
  });

  it('refuses a slot the step acts by that the flow never binds', () => {
    const s = fstep('01-a', [seg('s_aaaaaa', '/', [{ tool: 'fill', args: { value: '{{v1}}' }, locators: { target: [role('textbox', 'Name')] } }], { params: { v1: { example: 'run-1 thing', usedIn: [1], binding: 'var:runid' } } })]);
    const out = emit(flow([s]));
    expect(out.diagnostics.map((d) => [d.code, d.severity])).toEqual([['unbound-slot', 'error']]);
    expect(out.source).toContain("throw new Error('01-a: slot v1 has no flow binding — re-record this step');");
  });
});

describe('standalone readable files', () => {
  const load = async () => {
    const fsMod = await import('node:fs');
    const spec = JSON.parse(fsMod.readFileSync(new URL('./fixture/readable-snipeit.spec.json', import.meta.url), 'utf8'));
    return { spec, handed: emitReadableFlowFile(spec, { compilerVersion: '0.8.0', bundleRelPath: '../.sitelooper/procedures.json', standalone: true }).source };
  };

  it('drops the regenerate header, marker and source line, and is no longer a sitelooper file', async () => {
    const { flowFileStyle } = await import('../src/spec/lift.js');
    const { handed } = await load();
    expect(handed.split('\n').slice(0, 2)).toEqual([
      '// Written with sitelooper 0.8.0 from the recorded flow "asset-checkout".',
      '// Plain @playwright/test with no other dependency: edit it like any other test.',
    ]);
    expect(handed).not.toContain('@sitelooper-readable');
    expect(handed).not.toContain('@sitelooper-source');
    expect(flowFileStyle(handed)).toBeNull();
  });

  it("carries none of sitelooper's bookkeeping: markers, step logs, metadata exports, run record", async () => {
    const { handed } = await load();
    expect(handed).not.toMatch(/\/\/ @step /);
    expect(handed).not.toMatch(/\/\/ s_[0-9a-f]{6} — recorded on/);
    expect(handed).not.toContain('[sitelooper step]');
    for (const name of ['flowStepIds', 'requiredInputNames', 'assertStepIds', 'createFlowRun', 'FlowRun']) expect(handed).not.toContain(name);
    expect(handed).not.toContain('export const requiredEnvNames');
    expect(handed).toContain('const requiredEnvNames = ["E2E_ADMIN_PASSWORD","E2E_ADMIN_USERNAME"] as const;');
    for (const name of ['runFlow', 'steps', 'BUDGET_MS', 'RECORDED_USE']) expect(handed).toMatch(new RegExp(`export (?:async )?(?:function|const) ${name}\\b`));
  });

  it('keeps only the values a later step uses', async () => {
    const { handed } = await load();
    expect(handed.match(/^ {2}outputs\['[^']+'\] = /gm)).toEqual(["  outputs['02-create.url.p1'] = "]);
    expect(handed).toContain("const hardwareId = need(outputs, '02-create.url.p1', '03-verify');");
  });

  it("titles steps without template markers: env values by name, flow inputs by this run's value", async () => {
    const { handed } = await load();
    expect(handed).toContain("await test.step('01-signin: Sign in as $E2E_ADMIN_USERNAME with password $E2E_ADMIN_PASSWORD and verify the dashboard opens', () => step01Signin(page, ctx));");
    expect(handed).toContain("await test.step(`04-assert: the page of the asset '${ctx.vars.runid} E2E Laptop' shows it is checked out to E2E Assignee`, () => step04Assert(page, ctx));");
    expect(handed).toContain("/** Create an asset named '<runid> E2E Laptop' of model");
    expect(handed).not.toContain('{{');
  });

  it('carries the short pick helper when no dropdown types a search', async () => {
    const { handed } = await load();
    expect(handed).toContain('async function pick(page: Page, opener: Locator, option: Locator): Promise<void> {');
    expect(handed).not.toContain('typed');
  });

  it('type-checks with its standalone scaffold, which has no run record', async () => {
    const { spec, handed } = await load();
    const scaffold = emitStandaloneSpecFile(spec, 'asset-checkout.flow');
    // The same five lines as a generated file's scaffold: the fixture is plain Playwright.
    expect(scaffold).toBe(emitSpecFile(spec));
    expect(scaffold).toContain("import { test, expect } from './asset-checkout.flow';");
    expect(scaffold).toContain('const outputs = await flow.run();');
    // The standalone fixture keeps no run record and attaches nothing sitelooper reads.
    const fixture = handed.slice(handed.indexOf('export function freshVar'));
    expect(fixture).not.toMatch(/createFlowRun|drift|SITELOOPER_TARGET_URL/);
    expect(fixture).toContain("return { runid: process.env.RUNID || freshVar('runid') };");
    expect(fixture).toContain('export { flowTest as test, expect };');
    expect(typeErrors({ 'asset-checkout.flow.ts': handed, 'asset-checkout.spec.ts': scaffold })).toEqual([]);
  }, 60_000);
});

describe('a dropdown opener and its option are one pick', () => {
  const opener = (added = ['- listbox "Sizes"', '- option "Large"']): SkillStep => click([css('.select2-container >> nth=1')], { addedContains: added });
  const option = click([css('role=option[name="Large"]'), role('option', 'Large')]);
  const save = click([role('button', 'Save')], { urlPattern: `${ORIGIN}/done` });
  const one = (steps: SkillStep[]) => emit(flow([fstep('01-a', [seg('s_aaaaaa', '/form', steps)])]));
  const body = (source: string) => lines(source.slice(source.indexOf('async function step01A')));
  const PICK = "await pick(page, page.locator('.select2-container').nth(1), page.getByRole('option', { name: 'Large', exact: true }));";

  it('writes the opener and the option as one pick, both markers above it, with the helper once', () => {
    const r = one([opener(), option, save]);
    expect(body(r.source).slice(2, 5)).toEqual(['// @step 01-a s_aaaaaa/1', '// @step 01-a s_aaaaaa/2', PICK]);
    expect(r.source.match(/^async function pick\(/gm)).toHaveLength(1);
    expect(r.source).toContain("import { expect, test, type Locator, type Page } from '@playwright/test';");
    const src = r.source.split('\n');
    expect(findStepAnchor(r.source, src.findIndex((l) => l.trim() === PICK) + 1)).toBe('01-a s_aaaaaa/2');
  });

  it("finds a positional select2 opener by the field its option set, and only on that evidence", () => {
    const set = (lines: string[]) => click([css('role=option[name="Large"]'), role('option', 'Large')], { addedContains: lines });
    const pickLine = (steps: SkillStep[]) => lines(one(steps).source).find((l) => l.startsWith('await pick('));
    expect(pickLine([opener(), set(['- combobox "size_id": {{*}}', '- textbox "Large"']), save])).toBe(
      "await pick(page, page.locator('select[name=\"size_id\"] + .select2-container'), page.getByRole('option', { name: 'Large', exact: true }));",
    );
    // No field named, two fields named, or an opener that is not select2 by position: left as recorded.
    expect(pickLine([opener(), set(['- textbox "Large"']), save])).toBe(PICK);
    expect(pickLine([opener(), set(['- combobox "a": x', '- combobox "b": y']), save])).toBe(PICK);
    const named = click([role('button', 'Size')], { addedContains: ['- listbox "Sizes"', '- option "Large"'] });
    expect(pickLine([named, set(['- combobox "size_id": {{*}}']), save])).toBe(
      "await pick(page, page.getByRole('button', { name: 'Size', exact: true }), page.getByRole('option', { name: 'Large', exact: true }));",
    );
  });

  it('near misses stay two plain clicks: no list opened, a navigation, something between, not an option next', () => {
    const plain = (steps: SkillStep[]) => expect(one(steps).source).not.toContain('pick(');
    plain([opener(['- textbox "Notes"']), option, save]);
    plain([click([css('#tab')], { urlPattern: `${ORIGIN}/other`, addedContains: ['- listbox "Sizes"'] }), option, save]);
    plain([opener(), { tool: 'press', args: { key: 'ArrowDown' }, locators: {} }, option, save]);
    plain([opener(), save]);
    plain([opener(), click([role('button', 'Large')]), save]);
    // …and a click that reveals something the next action targets, not a list, is left to auto-waiting.
    plain([click([css('#optional_info')], { addedContains: ['- textbox "Warranty"'] }), { tool: 'fill', args: { value: '3' }, locators: { target: [role('textbox', 'Warranty')] } }]);
    expect(one([opener(), save]).source).not.toContain('async function pick(');
  });

  it('writes a typed-search dropdown (opener, typing, option) as one pick that types again', () => {
    const add = click([role('button', 'Add a product')], { addedContains: ['- combobox "Type to find a product..."'] });
    const type: SkillStep = { tool: 'type', args: { text: 'Desk', delay_ms: 50 }, locators: { target: [role('combobox', 'Type to find a product...')] } };
    const desk = click([role('option', '[FURN_1118] Corner Desk')]);
    const r = one([add, type, desk, save]);
    expect(body(r.source).slice(2, 6)).toEqual([
      '// @step 01-a s_aaaaaa/1',
      '// @step 01-a s_aaaaaa/2',
      '// @step 01-a s_aaaaaa/3',
      "await pick(page, page.getByRole('button', { name: 'Add a product', exact: true }), page.getByRole('option', { name: '[FURN_1118] Corner Desk', exact: true }), { search: page.getByRole('combobox', { name: 'Type to find a product...', exact: true }), text: 'Desk', delay: 50 });",
    ]);
    const fill: SkillStep = { tool: 'fill', args: { value: 'prod' }, locators: { target: [role('combobox', 'Type to find a product...')] } };
    expect(one([add, fill, desk]).source).toContain(", { search: page.getByRole('combobox', { name: 'Type to find a product...', exact: true }), text: 'prod' });");
    // near miss: the opener's effect showed no list or search box
    const other = click([role('button', 'Add a product')], { addedContains: ['- row "New line"'] });
    expect(one([other, type, desk]).source).not.toContain('pick(');
  });

  it('type-checks with the helper', () => {
    const add = click([role('button', 'Add a product')], { addedContains: ['- combobox "Find"'] });
    const type: SkillStep = { tool: 'type', args: { text: 'Desk' }, locators: { target: [role('combobox', 'Find')] } };
    expect(typeErrors({ 'pick.flow.ts': one([opener(), option, add, type, click([role('option', 'Desk')]), save]).source })).toEqual([]);
  }, 60_000);
});
