/**
 * `record` / `save`, and where a saved flow goes inside a project.
 *
 *   sitelooper record <name> <url> [--session S]
 *       starts session S (default: <name>) with learning on, opens <url>, and
 *       makes S the current session, remembering <name>.
 *   sitelooper save [<name>]
 *       the current session's `stop --save-flow <name>` (default: the
 *       remembered name); clears the current session.
 *
 * `stop --save-flow <name>` inside a project (a sitelooper.config.json found
 * from the cwd) also exports the bundle to `<bundleDir>/<name>.json`, unless
 * `--no-export`. Outside a project it saves to the user store only, as before.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findProjectConfig, loadProjectConfig, type ResolvedProjectConfig } from '../project.js';
import { saveFlow } from '../skills/flow.js';
import { SkillStore } from '../skills/store.js';
import { bundleFileFor, exportFlowBundle, flowFileName, loadFlowBundle, locateFlow, type FlowLookup } from '../spec/bundle.js';
import { validateSessionName } from '../shared/paths.js';
import type { CurrentSession } from './session.js';

/** A usage error: the caller exits 5. */
export class UsageError extends Error {}

/** The lookup a project's config gives locateFlow: its bundle dir, and the legacy snapshot when it exists. */
export function flowLookup(project: Pick<ResolvedProjectConfig, 'bundleDir' | 'snapshotFile'>): FlowLookup {
  return { bundleDir: project.bundleDir, ...(fs.existsSync(project.snapshotFile) ? { snapshotFile: project.snapshotFile } : {}) };
}

export interface RecordArgs {
  flow: string;
  url: string;
  session: string;
}

/** `record <name> <url> [--session S]`. Throws UsageError. */
export function parseRecordArgs(positional: string[], flags: Map<string, string | boolean>): RecordArgs {
  const usage = 'usage: record <name> <url> [--session <name>]';
  const [flow, url, ...extra] = positional;
  if (!flow || !url) throw new UsageError(usage);
  if (extra.length) throw new UsageError(`record takes a name and a url, got extra argument(s): ${extra.join(' ')}. ${usage}`);
  if (!/^(https?|file|about|data):/i.test(url)) throw new UsageError(`record: "${url}" is not a url (expected http(s)://...). ${usage}`);
  const given = flags.get('session');
  if (given === '') throw new UsageError('--session needs a name');
  const session = given !== undefined && given !== true ? String(given) : flow;
  try {
    validateSessionName(session);
  } catch (err) {
    const hint = given === undefined ? ` (the session is named after the flow; pass --session <name> to choose another)` : '';
    throw new UsageError(`${(err as Error).message}${hint}`);
  }
  return { flow, url, session };
}

/**
 * `save [<name>]`: the flow name to save under. The name given wins; else the
 * name `record` remembered for this session. Throws UsageError.
 */
export function parseSaveArgs(positional: string[], session: string, current: CurrentSession | null): string {
  const [name, ...extra] = positional;
  if (extra.length) throw new UsageError(`save takes at most one flow name, got: ${positional.join(' ')}. usage: save [<name>]`);
  if (name) return name;
  if (current && current.session === session && current.flow) return current.flow;
  throw new UsageError(
    `save needs a flow name: session "${session}" was not started by \`sitelooper record <name> <url>\`. usage: save [<name>] (or: stop --session ${session} --save-flow <name>)`,
  );
}

export interface ExportedBundle {
  file: string;
  missingSkills: string[];
}

/**
 * After `stop --save-flow <name>` saved `flowPath`: inside a project, export
 * its bundle to `<bundleDir>/<name>.json`. Returns null outside a project or
 * with `noExport`. Throws when the project config cannot be read or the export
 * fails; the caller reports that as a warning (the flow itself is saved).
 */
export function exportSavedFlow(o: {
  name: string;
  flowPath: string;
  cwd?: string;
  noExport?: boolean;
  store?: SkillStore;
}): ExportedBundle | null {
  if (o.noExport) return null;
  const cwd = o.cwd ?? process.cwd();
  if (!findProjectConfig(cwd)) return null;
  const project = loadProjectConfig(cwd);
  const outFile = bundleFileFor(project.bundleDir, o.name);
  const result = exportFlowBundle(o.flowPath, { outFile, store: o.store ?? new SkillStore() });
  return { file: result.file, missingSkills: result.missingSkills };
}

/**
 * `run <flow-or-bundle>`: when the lookup finds a bundle (a bundle path, the
 * project's `<bundleDir>/<name>.json`, or the legacy snapshot holding that
 * flow), stage it as rerecord stages one: its procedures in a scratch store,
 * its flow beside them, so the replay uses the bundle's procedures and never
 * mutates the user store. Returns null when the flow comes from the user store
 * (or is a plain flow file): the daemon loads it as before.
 */
export function stageRunBundle(nameOrPath: string, lookup: FlowLookup): { flowFile: string; skillsDir: string; bundleFile: string; workspace: string } | null {
  const located = locateFlow(nameOrPath, lookup);
  if (!located.bundleFile) return null;
  const bundle = loadFlowBundle(located.bundleFile);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sitelooper-run-'));
  const skillsDir = path.join(workspace, 'skills');
  const store = new SkillStore(skillsDir);
  for (const skill of bundle.skills) store.put(skill, { overwrite: true });
  const flowFile = saveFlow(bundle.flow, path.join(workspace, flowFileName(bundle.flow.name)));
  return { flowFile, skillsDir, bundleFile: located.bundleFile, workspace };
}
