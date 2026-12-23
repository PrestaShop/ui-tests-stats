/**
 * Reads the description of sources that are not built in, for a repository that collects its
 * own runs with this tool: what it is called, how its jobs are named and what it tests stay
 * in that repository, and nothing about it is written here.
 *
 *   [{
 *     "repository": "owner/name",
 *     "workflows": ["ui-tests.yml"],
 *     "events": ["schedule", "pull_request", "workflow_dispatch"],
 *     "alias": "classic/ui-tests",
 *     "public_core_only": true,
 *     "edition": "classic",
 *     "database": "mysql",
 *     "base_branches": { "nightly_develop.yml": "develop" },
 *     "title_branch": "^Nightly of (\\S+)$",
 *     "jobs": { "campaign": "^Campaign \\((.+)\\)$", "build": "^Build release$", "test_step": "^Run the campaign$" }
 *   }]
 */

import { readFile } from 'node:fs/promises';

import type { Source } from './collect.js';
import type { JobShapes } from './executions.js';

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const JOB_KEYS = { campaign: 'campaign', build: 'build', prep: 'prep', ignore: 'ignore', test_step: 'testStep' } as const;

export async function readSourceFile(path: string): Promise<Source[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    throw new Error(`${path} could not be read as JSON: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length === 0) throw new Error(`${path} describes no source`);
  return list.map((entry, i) => toSource(entry, `${path}, source ${i + 1}`));
}

export function toSource(entry: unknown, where = 'source'): Source {
  if (!isRecord(entry)) throw new Error(`${where}: expected an object`);
  const known = [
    'repository', 'alias', 'workflows', 'forks', 'forks_pushed_since', 'events', 'edition', 'database',
    'base_branches', 'title_branch', 'jobs', 'public_core_only',
  ];
  // A misspelt key would otherwise be dropped in silence and the default applied.
  const unknown = Object.keys(entry).filter((key) => !known.includes(key));
  if (unknown.length > 0) throw new Error(`${where}: unknown key ${unknown.join(', ')} (known: ${known.join(', ')})`);

  const repository = entry.repository;
  if (typeof repository !== 'string' || !REPOSITORY.test(repository)) {
    throw new Error(`${where}: "repository" must be owner/name`);
  }
  const source: Source = {
    root: repository,
    workflows: strings(entry.workflows, `${where}: "workflows"`),
    // The repository alone, unless its forks are asked for: a described source is rarely forked.
    forks: entry.forks === true,
  };
  if (entry.alias !== undefined) {
    if (typeof entry.alias !== 'string' || !REPOSITORY.test(entry.alias)) throw new Error(`${where}: "alias" must be owner/name`);
    // Its forks would all be stored under the one alias.
    if (source.forks) throw new Error(`${where}: "alias" cannot be used with "forks"`);
    source.alias = entry.alias;
  }
  if (entry.public_core_only !== undefined) {
    if (typeof entry.public_core_only !== 'boolean') throw new Error(`${where}: "public_core_only" must be true or false`);
    source.publicCoreOnly = entry.public_core_only;
  }
  if (entry.forks_pushed_since !== undefined) source.forksPushedSince = text(entry.forks_pushed_since, `${where}: "forks_pushed_since"`);
  if (entry.events !== undefined) source.events = strings(entry.events, `${where}: "events"`);
  if (entry.edition !== undefined) source.edition = text(entry.edition, `${where}: "edition"`);
  if (entry.database !== undefined) source.database = text(entry.database, `${where}: "database"`);
  if (entry.title_branch !== undefined) source.titleBranch = pattern(entry.title_branch, `${where}: "title_branch"`);

  if (entry.base_branches !== undefined) {
    if (!isRecord(entry.base_branches)) throw new Error(`${where}: "base_branches" must map a workflow file to a branch`);
    source.baseBranches = Object.fromEntries(
      Object.entries(entry.base_branches).map(([file, branch]) => [file, text(branch, `${where}: "base_branches".${file}`)]),
    );
  }

  if (entry.jobs !== undefined) {
    if (!isRecord(entry.jobs)) throw new Error(`${where}: "jobs" must be an object`);
    const shapes: JobShapes = {};
    for (const [key, value] of Object.entries(entry.jobs)) {
      const name = JOB_KEYS[key as keyof typeof JOB_KEYS];
      if (!name) throw new Error(`${where}: unknown key "jobs".${key} (known: ${Object.keys(JOB_KEYS).join(', ')})`);
      shapes[name] = pattern(value, `${where}: "jobs".${key}`);
    }
    source.jobs = shapes;
  }
  return source;
}

function pattern(value: unknown, what: string): RegExp {
  try {
    return new RegExp(text(value, what));
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error(`${what} is not a regular expression: ${err.message}`, { cause: err });
    throw err;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${what} must be a non-empty string`);
  return value.trim();
}

function strings(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${what} must be a non-empty list`);
  return value.map((item) => text(item, what));
}
