import fs from 'node:fs';
import path from 'node:path';

export const PROJECT_CONFIG_NAME = 'sitelooper.config.json';

/** An invalid sitelooper.config.json: the CLI reports it as invalid usage (exit 5). */
export class ProjectConfigError extends Error {}

export interface ProjectConfig {
  /** Entry URL used for verification. An absolute URL or a path resolved against Playwright baseURL. */
  targetUrl?: string;
  /** Flow variables the caller must bind before a live run. */
  requiredVars?: string[];
  /**
   * Non-secret default/template values. Secrets should be supplied by the environment or CLI.
   * A value is a string, or `{ value?, required? }` (`required` adds it to requiredVars).
   */
  vars?: Record<string, string | { value?: string; required?: boolean }>;
  /**
   * How a verification run gets a clean app: `"fixtures"` (the spec creates its own data) or
   * `{ reset: "<command>" }`. Replaces resetCommand / fixtureIsolation, which still work.
   */
  isolation?: 'fixtures' | { reset: string };
  resetCommand?: string;
  playwright?: {
    config?: string;
    project?: string;
  };
  fixtureIsolation?: boolean;
  verificationRuns?: number;
  /** Optional spec used to prove the test fails under a controlled fault. */
  negativeSpec?: string;
  outputDir?: string;
  /** Portable procedure bundle used instead of the user-level skill store. */
  snapshotFile?: string;
  /** Where per-flow bundles live: one `<bundleDir>/<name>.json` per flow. Default `.sitelooper/flows`. */
  bundleDir?: string;
  /**
   * The style `compile`/`build` write a NEW flow file in: `runtime` (the
   * self-healing file, the default) or `readable` (plain Playwright code).
   * An existing file keeps its own style unless `--style` is given.
   */
  style?: 'readable' | 'runtime';
}

export interface ResolvedProjectConfig extends Omit<ProjectConfig, 'vars' | 'playwright' | 'outputDir' | 'snapshotFile' | 'bundleDir' | 'negativeSpec' | 'style'> {
  file: string | null;
  root: string;
  playwright: { config?: string; project?: string };
  outputDir: string;
  snapshotFile: string;
  bundleDir: string;
  negativeSpec?: string;
  requiredVars: string[];
  vars: Record<string, string>;
  verificationRuns: number;
  style: 'readable' | 'runtime';
}

/** Find the nearest project config, walking from startDir to the filesystem root. */
export function findProjectConfig(startDir: string = process.cwd()): string | null {
  let dir = path.resolve(startDir);
  try {
    if (fs.statSync(dir).isFile()) dir = path.dirname(dir);
  } catch {
    // A not-yet-created path is treated as a directory, which is useful to callers.
  }
  while (true) {
    const candidate = path.join(dir, PROJECT_CONFIG_NAME);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function object(value: unknown, at: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${at} must be an object`);
  return value as Record<string, unknown>;
}

function optionalString(value: unknown, at: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${at} must be a non-empty string`);
  return value;
}

function resolveFrom(root: string, value: string | undefined, fallback: string): string {
  return path.resolve(root, value ?? fallback);
}

function parseVars(value: unknown): { vars: Record<string, string>; required: string[] } {
  const input = object(value, 'vars');
  const vars: Record<string, string> = {};
  const required: string[] = [];
  for (const [name, entry] of Object.entries(input)) {
    if (typeof entry === 'string') {
      vars[name] = entry;
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`vars.${name} must be a string or an object with value and/or required`);
    }
    const spec = entry as Record<string, unknown>;
    const unknown = Object.keys(spec).filter((k) => k !== 'value' && k !== 'required');
    if (unknown.length) throw new Error(`vars.${name} has unknown key ${unknown[0]} (expected value, required)`);
    if (spec.value !== undefined) {
      if (typeof spec.value !== 'string') throw new Error(`vars.${name}.value must be a string`);
      vars[name] = spec.value;
    }
    if (spec.required !== undefined) {
      if (typeof spec.required !== 'boolean') throw new Error(`vars.${name}.required must be a boolean`);
      if (spec.required) required.push(name);
    }
  }
  return { vars, required };
}

type ParsedConfig = Omit<ProjectConfig, 'vars'> & { vars?: Record<string, string> };

function parseConfig(raw: unknown, file: string): ParsedConfig {
  const input = object(raw, file);
  const cfg: ParsedConfig = {};
  cfg.targetUrl = optionalString(input.targetUrl, 'targetUrl');
  cfg.resetCommand = optionalString(input.resetCommand, 'resetCommand');
  cfg.negativeSpec = optionalString(input.negativeSpec, 'negativeSpec');
  cfg.outputDir = optionalString(input.outputDir, 'outputDir');
  cfg.snapshotFile = optionalString(input.snapshotFile, 'snapshotFile');
  cfg.bundleDir = optionalString(input.bundleDir, 'bundleDir');
  if (input.style !== undefined) {
    if (input.style !== 'readable' && input.style !== 'runtime') throw new Error('style must be "readable" or "runtime"');
    cfg.style = input.style;
  }

  if (input.requiredVars !== undefined) {
    if (!Array.isArray(input.requiredVars) || input.requiredVars.some((v) => typeof v !== 'string' || !v.trim())) {
      throw new Error('requiredVars must be an array of non-empty strings');
    }
    cfg.requiredVars = [...new Set(input.requiredVars as string[])];
  }
  if (input.vars !== undefined) {
    const parsed = parseVars(input.vars);
    cfg.vars = parsed.vars;
    if (parsed.required.length) cfg.requiredVars = [...new Set([...(cfg.requiredVars ?? []), ...parsed.required])];
  }
  if (input.playwright !== undefined) {
    const playwright = object(input.playwright, 'playwright');
    cfg.playwright = {
      config: optionalString(playwright.config, 'playwright.config'),
      project: optionalString(playwright.project, 'playwright.project'),
    };
  }
  if (input.fixtureIsolation !== undefined) {
    if (typeof input.fixtureIsolation !== 'boolean') throw new Error('fixtureIsolation must be a boolean');
    cfg.fixtureIsolation = input.fixtureIsolation;
  }
  if (input.isolation !== undefined) {
    const iso = input.isolation;
    let reset: string | undefined;
    if (iso === 'fixtures') {
      if (cfg.fixtureIsolation === false) throw new Error('isolation "fixtures" conflicts with fixtureIsolation: false; use only isolation');
      if (cfg.resetCommand) throw new Error('isolation "fixtures" conflicts with resetCommand; use only isolation');
      cfg.fixtureIsolation = true;
    } else if (iso && typeof iso === 'object' && !Array.isArray(iso)) {
      const keys = Object.keys(iso);
      if (keys.some((k) => k !== 'reset')) throw new Error('isolation object accepts only "reset"');
      reset = optionalString((iso as Record<string, unknown>).reset, 'isolation.reset');
      if (!reset) throw new Error('isolation.reset must be a non-empty string');
      if (cfg.resetCommand && cfg.resetCommand !== reset) throw new Error('isolation.reset conflicts with resetCommand; use only isolation');
      if (cfg.fixtureIsolation) throw new Error('isolation.reset conflicts with fixtureIsolation: true; use only isolation');
      cfg.resetCommand = reset;
    } else {
      throw new Error('isolation must be "fixtures" or { "reset": "<command>" }');
    }
    cfg.isolation = iso as ProjectConfig['isolation'];
  }
  if (input.verificationRuns !== undefined) {
    if (!Number.isInteger(input.verificationRuns) || (input.verificationRuns as number) < 1) {
      throw new Error('verificationRuns must be a positive integer');
    }
    cfg.verificationRuns = input.verificationRuns as number;
  }
  return cfg;
}

/**
 * Load and resolve project settings. Relative paths are anchored at the config
 * directory, so invoking Sitelooper from a nested package produces the same artifacts.
 */
export function loadProjectConfig(startDir: string = process.cwd(), explicitFile?: string): ResolvedProjectConfig {
  const file = explicitFile ? path.resolve(startDir, explicitFile) : findProjectConfig(startDir);
  const root = file ? path.dirname(file) : path.resolve(startDir);
  let cfg: ParsedConfig = {};
  if (file) {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      cfg = parseConfig(raw, file);
    } catch (err) {
      throw new ProjectConfigError(`invalid ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return {
    ...cfg,
    file,
    root,
    requiredVars: cfg.requiredVars ?? [],
    vars: cfg.vars ?? {},
    verificationRuns: cfg.verificationRuns ?? 3,
    style: cfg.style ?? 'runtime',
    playwright: {
      ...(cfg.playwright?.config ? { config: resolveFrom(root, cfg.playwright.config, '') } : {}),
      ...(cfg.playwright?.project ? { project: cfg.playwright.project } : {}),
    },
    outputDir: resolveFrom(root, cfg.outputDir, path.join('tests', 'sitelooper')),
    snapshotFile: resolveFrom(root, cfg.snapshotFile, path.join('.sitelooper', 'procedures.json')),
    bundleDir: resolveFrom(root, cfg.bundleDir, path.join('.sitelooper', 'flows')),
    ...(cfg.negativeSpec ? { negativeSpec: resolveFrom(root, cfg.negativeSpec, '') } : {}),
  };
}
