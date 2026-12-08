import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_CONFIG_NAME } from '../project.js';

/**
 * `sitelooper init`: write sitelooper.config.json after looking at what the
 * project already has (a Playwright config, its baseURL, a reset/seed npm
 * script), so the first `build` needs as little hand-editing as possible.
 */

const PLAYWRIGHT_CONFIGS = ['playwright.config.ts', 'playwright.config.mts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs'];
/** In priority order: the first one present wins. */
const RESET_SCRIPTS = ['reset:e2e', 'e2e:reset', 'db:reset', 'reset', 'seed', 'test:reset', 'db:seed'];

export interface InitDetected {
  playwrightConfig?: string;
  targetUrl?: string;
  resetScript?: string;
}

export interface InitResult {
  file: string;
  config: Record<string, unknown>;
  detected: InitDetected;
  /** What the user still has to fill in. */
  remaining: string[];
}

export class InitExistsError extends Error {
  constructor(public readonly file: string) {
    super(`${file} already exists; edit it, or run \`sitelooper init --force\` to overwrite it`);
  }
}

function detectBaseUrl(source: string): string | undefined {
  const match = /\bbaseURL\s*:[^\n,]*?(['"`])((?:https?:\/\/|\/)[^'"`$\n]*)\1/.exec(source);
  return match?.[2];
}

function detectResetScript(dir: string): string | undefined {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> };
    const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    return RESET_SCRIPTS.find((name) => typeof scripts[name] === 'string');
  } catch {
    return undefined;
  }
}

export function detectProject(dir: string): InitDetected {
  const detected: InitDetected = {};
  const configName = PLAYWRIGHT_CONFIGS.find((name) => fs.existsSync(path.join(dir, name)));
  if (configName) {
    detected.playwrightConfig = configName;
    try {
      detected.targetUrl = detectBaseUrl(fs.readFileSync(path.join(dir, configName), 'utf8'));
    } catch {
      // An unreadable config just means no baseURL was detected.
    }
  }
  detected.resetScript = detectResetScript(dir);
  if (!detected.targetUrl) delete detected.targetUrl;
  if (!detected.resetScript) delete detected.resetScript;
  return detected;
}

export function runInit(dir: string, options: { force?: boolean } = {}): InitResult {
  const file = path.join(dir, PROJECT_CONFIG_NAME);
  if (fs.existsSync(file) && !options.force) throw new InitExistsError(file);
  const detected = detectProject(dir);
  const config: Record<string, unknown> = {
    ...(detected.targetUrl ? { targetUrl: detected.targetUrl } : {}),
    ...(detected.playwrightConfig ? { playwright: { config: detected.playwrightConfig } } : {}),
    ...(detected.resetScript ? { isolation: { reset: `npm run ${detected.resetScript}` } } : {}),
    vars: {},
    bundleDir: '.sitelooper/flows',
    outputDir: 'tests/sitelooper',
    verificationRuns: 3,
  };
  const remaining: string[] = [];
  if (!detected.targetUrl) remaining.push('targetUrl: the URL the flow starts from (or set baseURL in your Playwright config)');
  if (!detected.resetScript) {
    remaining.push('isolation: "fixtures" if the spec creates its own data, or { "reset": "<command>" } to restore the app between runs');
  }
  remaining.push('vars: values the flow needs, as "name": "value" or "name": { "value": "...", "required": true } (secrets belong in the environment)');
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
  return { file, config, detected, remaining };
}

/** The human-readable report printed after a successful init. ASCII only. */
export function initReport(result: InitResult): string[] {
  const { detected } = result;
  const lines = [`created ${result.file}`];
  const found = [
    detected.playwrightConfig && `playwright config: ${detected.playwrightConfig}`,
    detected.targetUrl && `targetUrl: ${detected.targetUrl} (from baseURL)`,
    detected.resetScript && `isolation.reset: npm run ${detected.resetScript}`,
  ].filter((l): l is string => Boolean(l));
  lines.push(found.length ? 'detected:' : 'detected: nothing (no Playwright config or reset/seed script found)');
  for (const l of found) lines.push(`  ${l}`);
  lines.push('still to fill in:');
  for (const l of result.remaining) lines.push(`  ${l}`);
  return lines;
}
