/**
 * What a compiled spec publishes, and under which names (item 5c + 6a).
 *
 *  - Declared outputs (`sitelooper do --output <key>`, FlowStep.declaredOutputs):
 *    when a flow declares any, the typed `Outputs` / `OutputKey` hold only
 *    those keys, unprefixed, and every other value goes to an untyped
 *    `observed` record keyed "<stepId>.<output>". A flow with none keeps the
 *    prefixed typing it always had.
 *  - Credential-like values never become outputs: a key matching
 *    CREDENTIAL_KEY_RE, or a recorded value that IS a credential (an
 *    `{{env:}}`/`{{totp:}}` marker, or the value of a credential-named
 *    environment variable). The artifact applies the same rule at run time
 *    against the resolved values (emit.ts `credentialFree`).
 */
import { CREDENTIAL_KEY_RE } from '../shared/declared-outputs.js';
import { credentialVars } from '../shared/secrets.js';
import type { SpecFlow } from './ir.js';

export { CREDENTIAL_KEY_RE };

/** A whole `{{env:NAME}}` / `{{totp:NAME}}` marker. */
const MARKER_RE = /^\{\{(?:env|totp):[A-Za-z_][A-Za-z0-9_]*\}\}$/;

/** The output part of a "<stepId>.<output>" key (step ids carry no dot). */
export function outputLeaf(key: string): string {
  const dot = key.indexOf('.');
  return dot < 0 ? key : key.slice(dot + 1);
}

/**
 * Whether an output is a credential: its NAME says so, or its recorded value
 * is a credential marker or the value of a credential-named environment
 * variable (shared/secrets.ts credentialVars, which skips values shorter than
 * the scrub minimum and paths).
 */
export function isCredentialOutput(name: string, recorded?: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (CREDENTIAL_KEY_RE.test(outputLeaf(name))) return true;
  if (recorded === undefined) return false;
  const v = String(recorded).trim();
  if (!v) return false;
  if (MARKER_RE.test(v)) return true;
  return credentialVars(env).some((c) => c.value === v);
}

/** One declared output: its key and the step that reports it. */
export interface DeclaredOutput {
  key: string;
  step: string;
}

/**
 * The flow's declared outputs in step order, first declaration winning (the
 * daemon refuses a repeat within a session, so a repeat here is a
 * hand-edited flow). Credential-named keys are left out.
 */
export function declaredOutputsOf(spec: Pick<SpecFlow, 'steps'>): DeclaredOutput[] {
  const out: DeclaredOutput[] = [];
  const seen = new Set<string>();
  for (const step of spec.steps) {
    for (const key of step.declaredOutputs ?? []) {
      if (seen.has(key) || CREDENTIAL_KEY_RE.test(key)) continue;
      seen.add(key);
      out.push({ key, step: step.id });
    }
  }
  return out;
}

/** A TS object member name: bare when it is an identifier (declared keys always are). */
function member(name: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
}

/**
 * The public output types of a flow that declares outputs: `OutputKey` is the
 * declared keys, and `Outputs` carries them unprefixed plus `observed`.
 */
export function declaredOutputTypeLines(declared: readonly DeclaredOutput[]): string[] {
  return [
    `export type OutputKey = ${declared.map((d) => JSON.stringify(d.key).replace(/^"|"$/g, "'")).join(' | ')};`,
    '/**',
    ' * What the flow publishes: the outputs declared at record time (`sitelooper do --output <key>`),',
    ' * under the names declared, and every other value it observed in `observed`, keyed',
    ' * "<stepId>.<output>" (untyped: those names may change when a step is re-recorded).',
    ' */',
    `export type Outputs = { ${declared.map((d) => `${member(d.key)}?: string`).join('; ')}; observed: Record<string, string | undefined> };`,
  ];
}

/** Where each declared key's value is read from in the step-keyed map: `{ key: "<stepId>.<key>" }`, as source. */
export function declaredSourceLiteral(declared: readonly DeclaredOutput[]): string {
  return `{ ${declared.map((d) => `${member(d.key)}: ${JSON.stringify(`${d.step}.${d.key}`).replace(/^"|"$/g, "'")}`).join(', ')} }`;
}
