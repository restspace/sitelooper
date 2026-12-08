/**
 * Declared outputs (`sitelooper do --output <key>`): stable names a caller
 * gives the values an instruction must report, so a re-record cannot rename
 * what a user's spec reads. Shared by the CLI (flag validation), the daemon
 * (session uniqueness, the report check) and compile (typing, credential
 * filtering).
 */

/** What a declared key must look like: a lower-case identifier, safe as a TS property and an env-free JSON key. */
export const DECLARED_OUTPUT_RE = /^[a-z][a-z0-9_]*$/;

/**
 * An output key that names a credential. Such a value never becomes an
 * output, an observed value or a `SITELOOPER_SPEC_OUTPUTS` entry, whatever
 * the recording reported under it.
 */
export const CREDENTIAL_KEY_RE = /pass(word)?|secret|token|otp|totp|api[_-]?key|credential/i;

/** A usage error the daemon raises (exit 5 on the CLI side, errorKind 'usage'). */
export class UsageError extends Error {
  readonly usage = true;
}

/** Whether an error is a UsageError, across module copies (checked by shape). */
export function isUsageError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { usage?: unknown }).usage === true);
}

/**
 * Every `--output` value in argv (the flag repeats, and each value may be a
 * comma list), validated. Returns the keys in order, or the first problem.
 * `parseArgv` keeps only the last value of a repeated flag, so the CLI
 * re-scans argv, as it does for `--var`.
 */
export function parseDeclaredOutputs(argv: readonly string[]): { keys: string[] } | { error: string } {
  const keys: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--output') continue;
    const raw = argv[i + 1];
    if (raw === undefined || raw.startsWith('--')) return { error: '--output needs a key (e.g. --output ticket_ref)' };
    i++;
    for (const part of raw.split(',')) {
      const k = part.trim();
      const problem = declaredKeyProblem(k);
      if (problem) return { error: problem };
      if (keys.includes(k)) return { error: `--output ${k} is declared twice` };
      keys.push(k);
    }
  }
  return { keys };
}

/** Why `key` cannot be a declared output, or null. */
export function declaredKeyProblem(key: string): string | null {
  if (!DECLARED_OUTPUT_RE.test(key)) return `--output ${JSON.stringify(key)} is not a valid key: use lower-case letters, digits and _ , starting with a letter (e.g. ticket_ref)`;
  if (CREDENTIAL_KEY_RE.test(key)) return `--output ${key} names a credential; credential values are never outputs`;
  return null;
}

/** The declared keys a report left out (absent, or empty). */
export function missingDeclared(declared: readonly string[], values: Record<string, unknown> | undefined): string[] {
  return declared.filter((k) => {
    const v = values?.[k];
    return v === undefined || v === null || String(v).trim() === '';
  });
}

/** The failure summary for a report that left declared outputs out. */
export function missingDeclaredSummary(missing: readonly string[], summary: string): string {
  return `declared output${missing.length === 1 ? '' : 's'} ${missing.join(', ')} ${missing.length === 1 ? 'was' : 'were'} not reported (evidence.values must carry ${missing.length === 1 ? 'that key' : 'those keys'} exactly). The report said: ${summary}`;
}

/** The instruction suffix that tells the model which keys to report. */
export function declaredOutputsLine(declared: readonly string[]): string {
  return `[outputs] Report these values in evidence.values under exactly these keys: ${declared.join(', ')}. Use no other name for them; a declared key missing from your report fails the instruction.`;
}

/**
 * A session's declared outputs: each `do` request's keys validated (shape, no
 * repeat in the request, none already claimed by an earlier instruction of the
 * session), and claimed once the instruction that declared them succeeds, so
 * a failed instruction may be retried with the same keys. Refusals are
 * UsageErrors (exit 5).
 */
export class SessionDeclarations {
  private readonly claimed = new Set<string>();

  constructor(private readonly session: string) {}

  /** The request's `outputs` argument, validated; [] when there is none. */
  declare(raw: unknown, asserting = false): string[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.some((k) => typeof k !== 'string')) throw new UsageError('outputs must be a list of keys');
    const keys = raw as string[];
    if (!keys.length) return [];
    if (asserting) throw new UsageError('--output is for do: an assertion publishes no values');
    const seen = new Set<string>();
    for (const k of keys) {
      const problem = declaredKeyProblem(k);
      if (problem) throw new UsageError(problem);
      if (seen.has(k)) throw new UsageError(`--output ${k} is declared twice`);
      if (this.claimed.has(k)) throw new UsageError(`--output ${k} was already declared by an earlier instruction of session "${this.session}"; a declared key names one value per flow`);
      seen.add(k);
    }
    return keys;
  }

  /** The instruction that declared `keys` succeeded: they are the session's now. */
  claim(keys: readonly string[]): void {
    for (const k of keys) this.claimed.add(k);
  }
}
