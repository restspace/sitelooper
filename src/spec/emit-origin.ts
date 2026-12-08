/**
 * Runtime-style specs stop pinning the recorded origin (item 6a).
 *
 * The emitted step code names recorded urls as string literals: gotos, url
 * checks, url preconditions, `stayOnOrigin`, probe pages, url-valued params.
 * Every literal that STARTS with the recorded origin is rewritten to read the
 * run's origin instead (`RUN_ORIGIN`, set by runFlow from the url it actually
 * starts on: SITELOOPER_TARGET_URL, else the Playwright baseURL, else the
 * recorded origin). A url on any other origin (an identity provider, another
 * host) is not touched, and neither is the FLOW data, which stays the record
 * of what was recorded where.
 *
 * Only a literal whose first characters are the origin is rewritten: the
 * origin in the middle of prose or of a selector is text the page showed, not
 * a place to go.
 */

/** The identifier the emitted code reads the run's origin from. */
export const RUN_ORIGIN = 'RUN_ORIGIN';

/** Whether `origin` is one a run can be moved off: http(s), scheme and host only. */
export function rebasableOrigin(origin: string | undefined): origin is string {
  return typeof origin === 'string' && /^https?:\/\/[^/?#\s'"`\\]+$/i.test(origin);
}

/**
 * `url` relative to `origin` when it is on it (`/path?query#hash`, at least
 * `/`), else null: a cross-origin url stays absolute.
 */
export function relativeToOrigin(url: string, origin: string): string | null {
  if (!rebasableOrigin(origin) || !url.startsWith(origin)) return null;
  const rest = url.slice(origin.length);
  if (rest === '') return '/';
  return /^[/?#]/.test(rest) ? (rest.startsWith('/') ? rest : `/${rest}`) : null;
}

/** The character after the origin that ends it: a path, query, hash, or the literal's own close. */
const ENDS_ORIGIN = (ch: string | undefined, quote: string): boolean => ch === '/' || ch === '?' || ch === '#' || ch === quote;

/**
 * `source` with every string literal that begins with `origin` reading
 * RUN_ORIGIN instead:
 *   'ORIGIN'          -> RUN_ORIGIN
 *   'ORIGIN/rest'     -> (RUN_ORIGIN + '/rest')
 *   `ORIGIN/${x}`     -> `${RUN_ORIGIN}/${x}`
 * Same for double quotes. A literal is recognised by its opening quote
 * directly before the origin; its end by the matching unescaped quote.
 */
export function rebaseRecordedOrigin(source: string, origin: string): string {
  if (!rebasableOrigin(origin) || !source.includes(origin)) return source;
  let out = '';
  let i = 0;
  for (;;) {
    const at = source.indexOf(origin, i);
    if (at < 0) break;
    const quote = source[at - 1];
    const after = source[at + origin.length];
    if ((quote !== "'" && quote !== '"' && quote !== '`') || at - 1 < i || !ENDS_ORIGIN(after, quote) || escaped(source, at - 1)) {
      out += source.slice(i, at + origin.length);
      i = at + origin.length;
      continue;
    }
    if (quote === '`') {
      out += source.slice(i, at) + '${' + RUN_ORIGIN + '}';
      i = at + origin.length;
      continue;
    }
    // Find the literal's closing quote.
    let end = at + origin.length;
    while (end < source.length && source[end] !== quote && source[end] !== '\n') end += source[end] === '\\' ? 2 : 1;
    if (source[end] !== quote) {
      out += source.slice(i, at + origin.length);
      i = at + origin.length;
      continue;
    }
    const rest = source.slice(at + origin.length, end);
    out += source.slice(i, at - 1) + (rest === '' ? RUN_ORIGIN : `(${RUN_ORIGIN} + ${quote}${rest}${quote})`);
    i = end + 1;
  }
  return out + source.slice(i);
}

/** Whether the character at `pos` is escaped by an odd run of backslashes before it. */
function escaped(source: string, pos: number): boolean {
  let n = 0;
  for (let k = pos - 1; k >= 0 && source[k] === '\\'; k--) n++;
  return n % 2 === 1;
}

/**
 * The module-level lines a rebased flow file carries: where it was recorded,
 * and where this run is (set by runFlow before its first goto).
 */
export function runOriginLines(origin: string): string[] {
  return [
    '/** Where the app was when this flow was recorded. Recorded urls on it are resolved against RUN_ORIGIN. */',
    `export const RECORDED_ORIGIN = ${JSON.stringify(origin).replace(/^"|"$/g, "'")};`,
    '/**',
    " * The origin this run is on: runFlow sets it from the url it starts on (startUrl, i.e.",
    ' * SITELOOPER_TARGET_URL in the generated spec, else the Playwright baseURL, else',
    ' * RECORDED_ORIGIN). Every recorded url on RECORDED_ORIGIN is read against it, so the',
    ' * flow runs on whatever host and port the app is served from.',
    ' */',
    `let ${RUN_ORIGIN}: string = RECORDED_ORIGIN;`,
    '/** The Playwright project baseURL, when this runs inside a test that has one. */',
    'function projectBaseUrl(): string | undefined {',
    '  try {',
    '    return test.info().project.use.baseURL || undefined;',
    '  } catch {',
    '    return undefined;',
    '  }',
    '}',
  ];
}
