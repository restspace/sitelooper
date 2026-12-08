/**
 * Item 6a end to end: a runtime-style spec compiled from a recording made on
 * one origin (127.0.0.1:<A>) passes against the same app served on another
 * (127.0.0.1:<B>), given SITELOOPER_TARGET_URL. The recording's own server is
 * stopped before the spec runs, so a recorded url that still pinned origin A
 * (a goto, a url check, the precondition gate) could only fail.
 *
 *   BP_BROWSER_TESTS=1 npx vitest run test/origin-rebase.browser.test.ts --pool=forks --poolOptions.forks.maxForks=1
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Page } from 'playwright-core';
import { executeTool } from '../src/agent/tools.js';
import { BrowserSession } from '../src/daemon/browser.js';
import type { RecordedEntry } from '../src/daemon/recorder.js';
import { compileSkills } from '../src/skills/compile.js';
import type { Skill } from '../src/skills/store.js';
import { runSpecCheck } from '../src/spec/check.js';
import { emitFlowFile, emitSpecFile } from '../src/spec/emit.js';
import type { SpecFlow } from '../src/spec/ir.js';

const enabled = process.env.BP_BROWSER_TESTS === '1';
const d = enabled ? describe : describe.skip;

/** One order-server process (test/fixture/order-server.mjs) on a port of its own. */
async function startApp(): Promise<{ proc: ChildProcess; origin: string }> {
  const proc = spawn(process.execPath, [path.resolve('test/fixture/order-server.mjs')], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<number>((resolve, reject) => {
    proc.stdout!.on('data', (chunk) => {
      const m = /listening (\d+)/.exec(String(chunk));
      if (m) resolve(Number(m[1]));
    });
    proc.once('exit', (code) => reject(new Error(`order fixture exited ${code}`)));
  });
  return { proc, origin: `http://127.0.0.1:${port}` };
}

d('a runtime spec recorded on one origin runs on another', () => {
  let recordedOn: { proc: ChildProcess; origin: string };
  let servedOn: { proc: ChildProcess; origin: string };
  let home = '';
  let session: BrowserSession;
  let page: Page;
  let specDir = '';

  const ask = async (origin: string, pathname: string, method = 'GET'): Promise<string> => {
    const once = async () => (await fetch(`${origin}${pathname}`, { method, headers: { connection: 'close' } })).text();
    try {
      return await once();
    } catch {
      return once();
    }
  };

  beforeAll(async () => {
    recordedOn = await startApp();
    servedOn = await startApp();
    expect(servedOn.origin).not.toBe(recordedOn.origin);
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-origin-rebase-'));
    process.env.SITELOOPER_HOME = home;
    process.env.SITELOOPER_SKILLS_DIR = path.join(home, 'skills');
    process.env.SITELOOPER_COMPONENTS_FILE = path.join(home, 'components.json');
    session = new BrowserSession({ session: `origin-rebase-${Date.now()}`, persist: false, learn: true });
    page = await session.getPage();
    specDir = fs.mkdtempSync(path.resolve('test/.origin-rebase-'));
  }, 60_000);

  afterAll(async () => {
    await session?.close();
    recordedOn?.proc.kill();
    servedOn?.proc.kill();
    delete process.env.SITELOOPER_HOME;
    delete process.env.SITELOOPER_SKILLS_DIR;
    delete process.env.SITELOOPER_COMPONENTS_FILE;
    if (home) fs.rmSync(home, { recursive: true, force: true });
    if (specDir) {
      expect(path.dirname(specDir)).toBe(path.resolve('test'));
      expect(path.basename(specDir)).toMatch(/^\.origin-rebase-/);
      fs.rmSync(specDir, { recursive: true, force: true });
    }
  });

  it('records on origin A, compiles, and the spec passes on origin B with A gone', async () => {
    const A = recordedOn.origin;
    await ask(A, '/reset?dup=0', 'POST');
    await page.goto(`${A}/`);
    const instruction = 'open the order and submit it';
    session.script!.beginInstruction(instruction, { url: page.url() });
    const tool = (name: string, args: Record<string, unknown>) => executeTool(session, name, args, os.tmpdir());
    expect((await tool('goto', { url: `${A}/` })).isError).toBe(false);
    expect((await tool('click', { target: '#submit' })).isError).toBe(false);
    expect(JSON.parse(await ask(A, '/state')).submitted).toBe(true);

    const entries: RecordedEntry[] = [{ k: 'instruction', text: instruction, url: `${A}/` }, ...session.script!.stepsThisInstruction()];
    const skills = compileSkills({ entries, instruction, report: { status: 'success', summary: 'submitted', evidence: { values: {} } }, session: 'origin-rebase', now: '2026-12-08T00:00:00.000Z' });
    expect(skills.length).toBeGreaterThan(0);
    const flow: SpecFlow = {
      version: 1,
      name: 'order',
      origin: A,
      startUrl: `${A}/`,
      vars: [],
      steps: [
        {
          id: '01-submit',
          instruction,
          params: {},
          outputs: [],
          segments: skills.map((skill: Skill) => ({ id: skill.id, template: skill.template, params: skill.params, preconditions: { urlPattern: skill.preconditions.urlPattern }, steps: skill.steps })),
        },
      ],
    };
    const source = emitFlowFile(flow, { tier: 'plain' }).source;
    // the recording's urls are in the step code only as RUN_ORIGIN-relative
    const steps = source.slice(source.indexOf('export const steps = {'));
    expect(steps).toContain("(RUN_ORIGIN + '/')");
    expect(steps).not.toContain(`'${A}`);
    const flowFile = path.join(specDir, 'order.flow.ts');
    fs.writeFileSync(flowFile, source);
    fs.writeFileSync(path.join(specDir, 'order.spec.ts'), emitSpecFile(flow));

    // The recording's app goes away; the same app answers on B.
    recordedOn.proc.kill();
    await new Promise((r) => recordedOn.proc.once('exit', r));
    const B = servedOn.origin;
    await ask(B, '/reset?dup=0', 'POST');
    const run = runSpecCheck({ flowFile, isolated: true, env: { SITELOOPER_TARGET_URL: `${B}/` } });
    expect(run.passed, run.error ?? run.skipped ?? '').toBe(true);
    expect(JSON.parse(await ask(B, '/state'))).toMatchObject({ submitted: true });
  }, 300_000);
});
