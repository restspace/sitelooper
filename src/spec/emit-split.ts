/**
 * The runtime `.flow.ts` as a SET of files (DX item 5b).
 *
 * One emitted runtime flow used to be a single ~16k-line file: ~5k lines of
 * FLOW data, ~11k of embedded execution engine, and the few hundred lines a
 * reviewer actually reads. It is written as three files instead:
 *
 * - `<name>.flow.ts`: the generated step code and every export. Reviewable.
 * - `<name>.flow.data.ts`: `export const FLOW = {...}` between the lift markers.
 *   TypeScript, not JSON, so it imports in CJS and ESM Playwright projects
 *   with no `resolveJsonModule` or import attributes.
 * - `_sitelooper/runtime-<hash8>.ts`: the engine (every shared execution module
 *   and every fixed helper that does not read per-flow state), named by the
 *   hash of its own text, so every flow compiled by the same engine shares it.
 *
 * The engine text is independent of the flow: it carries ALL shared modules and
 * ALL flow-independent helpers, not the ones this flow happens to use, so two
 * flows compiled by one compiler always import the same file. Helpers that read
 * per-flow state (FLOW, the recipe and facts snapshots, the run types) stay in
 * the flow file, which imports what it uses from the runtime by name.
 *
 * Emission builds the classic single-file text too (`emitFlowFile().source`):
 * it is what the emitter's own tests read and what `compilationBlockers`
 * judges. The set below is assembled from exactly the same lines, so the two
 * cannot disagree about what runs.
 */
import { createHash } from 'node:crypto';
import { executionClosure, EXECUTION_MODULES } from './runtime-source.js';

/** The directory, beside the flow files, that holds the shared runtime files. */
export const RUNTIME_DIR = '_sitelooper';
/** First line of a runtime file: what pruning checks before it removes one. */
export const RUNTIME_HEADER = '// @sitelooper-runtime v1';
/** First line of a data file. */
export const DATA_HEADER = '// @sitelooper-flow-data v1';
/** Stands in for the data module specifier until the flow file's own name is known (flowSetFor). */
export const DATA_SPECIFIER_PLACEHOLDER = './@sitelooper-flow-data@';
/** A runtime file name: `runtime-<8 hex>.ts`. */
export const RUNTIME_FILE = /^runtime-[0-9a-f]{8}\.ts$/;

export interface RuntimeFile {
  /** `runtime-<hash8>.ts`, relative to RUNTIME_DIR. */
  name: string;
  source: string;
}

/** The three texts of one runtime flow, the flow text still naming its data module by placeholder. */
export interface FlowFileSet {
  flow: string;
  data: string;
  runtime: RuntimeFile;
}

/** A helper as emission chose it (emit.ts neededHelpers). */
export interface ChosenHelper {
  source: string[];
  kind: 'shared' | 'perFlow' | 'fixed';
  name?: string;
}

/**
 * Names the flow file itself declares, at top level, that a fixed helper may
 * read. A helper naming any of them, or naming a helper that does, is
 * flow-bound: it stays in the flow file. A fixed list rather than a scan of
 * the flow's own text, so the runtime's content (and hash) never depends on
 * which flow was compiled.
 */
const FLOW_SCOPE = [
  'FLOW', 'flowStepIds', 'requiredInputNames', 'requiredEnvNames', 'faultSites', 'assertStepIds',
  'Vars', 'OutputKey', 'Outputs', 'FlowRun', 'RunOptions', 'RECORDED_BROWSER', 'RECORDED_USE',
  'createFlowRun', 'BUDGET_MS', 'DRIFT', 'validateInputs', 'steps', 'runFlow',
  // The per-flow helpers (emit.ts recipesHelper, factsHelper).
  'RECIPES', 'recipeBook', 'FACTS', 'siteFactsAt',
];

const DECLARATION = /^(?:export )?(?:declare )?(?:async )?(function|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;

/** Top-level names a block of embedded source declares, with whether each is a type. */
export function topLevelNames(lines: readonly string[]): { name: string; type: boolean }[] {
  const out: { name: string; type: boolean }[] = [];
  for (const line of lines) {
    const m = DECLARATION.exec(line);
    if (m && !out.some((n) => n.name === m[2])) out.push({ name: m[2], type: m[1] === 'interface' || m[1] === 'type' });
  }
  return out;
}

/** Code without comments, for "does this name it" questions (strings kept: a helper's template text is code too). */
function codeOf(lines: readonly string[]): string {
  return lines
    .join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n')
    .map((line) => (/^\s*\/\//.test(line) ? '' : line))
    .join('\n');
}

/** The identifiers a block of code names, not counting property names (`x.steps`). */
const namesIn = (text: string): Set<string> => new Set(text.match(/(?<![\w$.])[A-Za-z_$][\w$]*/g) ?? []);

/**
 * Which of `fixed` read per-flow state, directly or through another such
 * helper. A helper that declares top-level mutable state (`let`) is per-flow
 * state itself: an imported binding cannot be assigned, and each flow file
 * kept its own copy before the split, so it stays in the flow file.
 */
export function flowBoundHelpers<T extends { source: string[] }>(fixed: readonly T[]): Set<T> {
  const bound = new Set<T>();
  const scope = new Set(FLOW_SCOPE);
  const named = new Map(fixed.map((h) => [h, namesIn(codeOf(h.source))]));
  const reads = (h: T) => [...named.get(h)!].some((n) => scope.has(n));
  for (;;) {
    let added = false;
    for (const h of fixed) {
      if (bound.has(h) || !(reads(h) || h.source.some((line) => /^let\s/.test(line)))) continue;
      bound.add(h);
      for (const n of topLevelNames(h.source)) scope.add(n.name);
      added = true;
    }
    if (!added) return bound;
  }
}

/** The playwright import a block of code needs, only the names it uses. */
function playwrightImport(text: string): string {
  const parts: string[] = [];
  if (/\bElementHandle\b/.test(text)) parts.push('type ElementHandle');
  if (/\bexpect\b/.test(text)) parts.push('expect');
  if (/\btest\b/.test(text)) parts.push('test');
  if (/\bLocator\b/.test(text)) parts.push('type Locator');
  parts.push('type Page');
  return `import { ${parts.join(', ')} } from '@playwright/test';`;
}

const PROCESS_DECLARATION = [
  '// The one Node global this file reads, declared module-scoped so it type-checks',
  '// in a project without @types/node and shadows harmlessly in one that has it.',
  'declare const process: { env: Record<string, string | undefined> };',
];

interface Runtime extends RuntimeFile {
  exports: { name: string; type: boolean }[];
  /** The source arrays of the flow-bound fixed helpers. */
  bound: Set<readonly string[]>;
}

const runtimeCache = new WeakMap<object, Runtime>();

/**
 * The engine file for this compiler: every shared execution module and every
 * fixed helper that is not flow-bound, with `export` on each top-level
 * declaration. Memoised per helper table (the table is a module constant).
 */
export function runtimeFile(fixed: readonly { source: string[] }[]): Runtime {
  const cached = runtimeCache.get(fixed);
  if (cached) return cached;
  const bound = flowBoundHelpers(fixed);
  const blocks = [...executionClosure(EXECUTION_MODULES).map((m) => m.source), ...fixed.filter((h) => !bound.has(h)).map((h) => h.source)];
  const exported = (lines: readonly string[]) => lines.map((line) => (DECLARATION.test(line) && !line.startsWith('export ') ? `export ${line}` : line));
  const body = blocks.flatMap((b) => ['', ...exported(b)]);
  const text = body.join('\n');
  const lines = [
    RUNTIME_HEADER,
    '// Generated by sitelooper: the execution engine the .flow.ts files beside this',
    '// directory import. Shared by every flow compiled with the same engine and named',
    '// by the hash of its text; compile writes it when absent and removes runtime',
    '// files no flow imports any more. Do not edit by hand.',
    playwrightImport(text),
    ...(/\bprocess\./.test(text) ? ['', ...PROCESS_DECLARATION] : []),
    ...body,
    '',
  ];
  const source = lines.join('\n');
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 8);
  const runtime: Runtime = { name: `runtime-${hash}.ts`, source, exports: topLevelNames(body), bound: new Set([...bound].map((h) => h.source)) };
  runtimeCache.set(fixed, runtime);
  return runtime;
}

/** The module specifier a flow file imports its runtime by. */
export const runtimeSpecifier = (runtime: RuntimeFile): string => `./${RUNTIME_DIR}/${runtime.name.replace(/\.ts$/, '')}`;

/**
 * Split the single-file emission into the set.
 *
 * `lines` is the classic file, `region` the indexes of its two lift markers,
 * `helpers` the range of lines the chosen helpers were written to (each as
 * `''` + its source, in `chosen` order). Lines outside both ranges are the
 * flow's own and are carried verbatim, whoever emitted them.
 */
export function splitFlowLines(o: {
  lines: readonly string[];
  region: { begin: number; end: number };
  helpers: { from: number; to: number };
  chosen: readonly ChosenHelper[];
  fixed: readonly { source: string[] }[];
}): FlowFileSet {
  const runtime = runtimeFile(o.fixed);
  const kept = o.chosen.filter((h) => h.kind === 'perFlow' || (h.kind === 'fixed' && runtime.bound.has(h.source)));
  const before = o.lines.slice(0, o.region.begin);
  const between = o.lines.slice(o.region.end + 1, o.helpers.from);
  const after = o.lines.slice(o.helpers.to);
  const own = [...before, ...between, ...kept.flatMap((h) => ['', ...h.source]), ...after];
  const ownText = own.join('\n');
  const local = new Set(topLevelNames(own).map((n) => n.name));
  // Every identifier-shaped word of the flow's own text, once: a runtime export it names is imported.
  const words = new Set(ownText.match(/[A-Za-z_$][\w$]*/g) ?? []);
  const imported = runtime.exports.filter((n) => !local.has(n.name) && words.has(n.name));
  const importIdx = before.findIndex((line) => line.startsWith('import ') && line.includes("'@playwright/test'"));
  const head = before.map((line, i) =>
    i === importIdx
      ? trimPlaywrightImport(line, ownText)
      : line
          .replace('the FLOW constant below is the source of truth', 'the FLOW constant in its .flow.data.ts is the source of truth')
          .replace('This file needs @playwright/test and nothing else.', 'This file and the two it imports need only @playwright/test.'),
  );
  const runtimeImport = imported.length
    ? [
        `import {`,
        ...chunk(imported.map((n) => (n.type ? `type ${n.name}` : n.name)), 8).map((names) => `  ${names.join(', ')},`),
        `} from '${runtimeSpecifier(runtime)}';`,
      ]
    : [];
  const flow = [
    ...head.slice(0, importIdx + 1),
    `import { FLOW } from '${DATA_SPECIFIER_PLACEHOLDER}';`,
    ...runtimeImport,
    ...head.slice(importIdx + 1),
    '// The recording this file runs: lift reads it back from the data file.',
    'export { FLOW };',
    ...between,
    ...kept.flatMap((h) => ['', ...h.source]),
    ...after,
  ].join('\n');
  const data = [
    DATA_HEADER,
    '// Generated by sitelooper: the recording the .flow.ts beside it runs. Do not edit',
    '// by hand; repair and recompile rewrite it with the flow file.',
    ...o.lines.slice(o.region.begin, o.region.end + 1),
    '',
  ].join('\n');
  return { flow, data, runtime: { name: runtime.name, source: runtime.source } };
}

/** The playwright import line with type names the flow's own code does not use removed. */
function trimPlaywrightImport(line: string, ownText: string): string {
  let out = line;
  for (const name of ['ElementHandle', 'Locator']) {
    const uses = ownText.split('\n').filter((l) => l !== line).some((l) => new RegExp(`\\b${name}\\b`).test(l));
    if (!uses) out = out.replace(`type ${name}, `, '');
  }
  return out;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
