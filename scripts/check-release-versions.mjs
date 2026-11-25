#!/usr/bin/env node
// Check that every published-version pin matches package.json's version.
//
//   node scripts/check-release-versions.mjs
//
// Checks server.json (both version fields), the Dockerfile, and every
// `sitelooper@X.Y.Z` in the README, docs/mcp.md and the plugin. Exits 1 on a
// mismatch. The plugin's own version (plugin/.claude-plugin/plugin.json) is
// separate and only printed: bump it whenever anything under plugin/ changes.
// See docs/RELEASING.md.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');
const want = JSON.parse(read('package.json')).version;
const problems = [];

const server = JSON.parse(read('server.json'));
if (server.version !== want) problems.push(`server.json version ${server.version}`);
for (const p of server.packages ?? []) {
  if (p.identifier === 'sitelooper' && p.version !== want) problems.push(`server.json packages[].version ${p.version}`);
}
if (server.description.length > 100) problems.push(`server.json description is ${server.description.length} chars (registry max 100)`);

const pinned = [
  'Dockerfile',
  'README.md',
  'docs/mcp.md',
  'plugin/README.md',
  'plugin/skills/sitelooper/SKILL.md',
  'plugin/skills/write-browser-test/SKILL.md',
  'plugin/skills/fix-browser-test/SKILL.md',
];
for (const f of pinned) {
  read(f).split('\n').forEach((line, i) => {
    for (const m of line.matchAll(/sitelooper@(\d+\.\d+\.\d+)/g)) {
      if (m[1] !== want) problems.push(`${f}:${i + 1} pins sitelooper@${m[1]}`);
    }
  });
}

const plugin = JSON.parse(read('plugin/.claude-plugin/plugin.json')).version;
console.log(`package.json ${want}; plugin.json ${plugin} (plugin's own version)`);
if (problems.length) {
  console.error(`Pins that do not match ${want}:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log('All pins match.');
