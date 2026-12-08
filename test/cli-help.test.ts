import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { commandHelpText, helpCommands, helpText, overviewText } from '../src/cli/help.js';

const cliSource = fs.readFileSync(path.resolve(__dirname, '../src/cli.ts'), 'utf8');

describe('cli help', () => {
  it('is plain ASCII, overview and every command', () => {
    for (const name of helpCommands()) {
      const text = commandHelpText(name);
      expect(text, name).not.toBeNull();
      // eslint-disable-next-line no-control-regex
      expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text!), `help for ${name} is not ASCII`).toBe(true);
    }
    expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(overviewText())).toBe(true);
  });

  it('keeps the overview short and lists exit code 5', () => {
    const text = overviewText();
    expect(text.split('\n').length).toBeLessThanOrEqual(60);
    expect(text).toContain('5  invalid usage');
  });

  it('has an entry for every dispatched command', () => {
    const dispatched = new Set<string>();
    for (const m of cliSource.matchAll(/command === '([a-z-]+)'/g)) dispatched.add(m[1]);
    const start = cliSource.indexOf('switch (command) {');
    const sw = cliSource.slice(start, cliSource.indexOf('// --- skills', start));
    for (const m of sw.matchAll(/^\s+case '([a-z-]+)':/gm)) dispatched.add(m[1]);
    // the new homes and hidden aliases the dispatcher knows about
    for (const name of ['verify', 'procedures', 'skills', 'debug', 'script']) dispatched.add(name);
    expect(dispatched.size).toBeGreaterThan(20);
    const known = new Set(helpCommands());
    expect([...dispatched].filter((c) => !known.has(c))).toEqual([]);
  });

  it('documents the new commands and options', () => {
    const all = helpCommands().map((c) => commandHelpText(c)).join('\n');
    for (const needle of ['record <name> <url>', 'save [<name>]', '--no-export', '--output <key>', 'verify <name.flow.ts>', 'procedures list', 'debug script', 'init [--force]', 'repair apply']) {
      expect(all, needle).toContain(needle);
    }
  });

  it('hides the skills alias from the overview and answers unknown topics with null', () => {
    expect(overviewText()).not.toMatch(/^\s+skills\b/m);
    expect(helpText('nope')).toBeNull();
  });
});
