/**
 * The `.spec.ts` sitelooper 0.8 scaffolded (emitSpecFile before the `flow`
 * fixture). It is the user's file and never rewritten, so every flow module
 * a later version emits must keep compiling and passing under it.
 * `vars` is the object literal it passed, e.g. `{ runid: process.env['RUNID'] ?? '' }`.
 */
export function scaffold08(flowModule: string, vars = '{}'): string {
  return [
    "import { test } from '@playwright/test';",
    `import { createFlowRun, runFlow, steps, BUDGET_MS, RECORDED_USE } from './${flowModule}.flow';`,
    '',
    'test.use(RECORDED_USE);',
    '',
    "test('flow', async ({ page }) => {",
    '  test.setTimeout(BUDGET_MS);',
    '  const run = createFlowRun();',
    '  try {',
    `    const outputs = await runFlow(page, ${vars}, {`,
    '      run,',
    '      startUrl: process.env.SITELOOPER_TARGET_URL,',
    '    });',
    '    void outputs;',
    '    void steps;',
    '  } finally {',
    "    await test.info().attach('sitelooper-drift', {",
    "      body: run.drift.join('\\n'),",
    "      contentType: 'text/plain',",
    '    });',
    '  }',
    '});',
    '',
  ].join('\n');
}
