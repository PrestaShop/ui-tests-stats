import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readSourceFile, toSource } from './source-file.js';

const described = {
  repository: 'acme/builder',
  workflows: ['ui-tests.yml'],
  events: ['schedule', 'pull_request', 'workflow_dispatch'],
  edition: 'classic',
  database: 'mysql',
  base_branches: { 'nightly_develop.yml': 'develop' },
  title_branch: '^Nightly of (\\S+)$',
  jobs: { campaign: '^Campaign \\((.+)\\)$', build: '^Build release$', test_step: '^Run the campaign$' },
};

test('a described source is read with its job names as patterns', () => {
  const source = toSource(described);

  assert.equal(source.root, 'acme/builder');
  assert.deepEqual(source.workflows, ['ui-tests.yml']);
  assert.deepEqual(source.events, ['schedule', 'pull_request', 'workflow_dispatch']);
  assert.equal(source.edition, 'classic');
  assert.equal(source.database, 'mysql');
  assert.deepEqual(source.baseBranches, { 'nightly_develop.yml': 'develop' });
  assert.equal(source.titleBranch!.exec('Nightly of 9.2.x')![1], '9.2.x');
  assert.equal(source.jobs!.campaign!.exec('Campaign (sanity)')![1], 'sanity');
  assert.ok(source.jobs!.build!.test('Build release'));
  assert.ok(source.jobs!.testStep!.test('Run the campaign'));
});

test('an alias is read, and refused when it could not stand for one repository', () => {
  assert.equal(toSource(described).alias, undefined);
  assert.equal(toSource({ ...described, alias: 'classic/ui-tests' }).alias, 'classic/ui-tests');
  assert.throws(() => toSource({ ...described, alias: 'classic' }), /"alias" must be owner\/name/);
  assert.throws(() => toSource({ ...described, alias: 'classic/ui-tests', forks: true }), /"alias" cannot be used with "forks"/);
});

test('a source says when only its runs on public code are kept', () => {
  assert.equal(toSource(described).publicCoreOnly, undefined);
  assert.equal(toSource({ ...described, public_core_only: true }).publicCoreOnly, true);
  assert.throws(() => toSource({ ...described, public_core_only: 'yes' }), /"public_core_only" must be true or false/);
});

test('a described source is the repository alone unless its forks are asked for', () => {
  assert.equal(toSource(described).forks, false);
  assert.equal(toSource({ ...described, forks: true, forks_pushed_since: '2026-12-01' }).forks, true);
  assert.equal(toSource({ ...described, forks: true, forks_pushed_since: '2026-12-01' }).forksPushedSince, '2026-12-01');
});

test('a description that cannot be right is refused, with what is wrong', () => {
  assert.throws(() => toSource({ ...described, repository: 'builder' }), /"repository" must be owner\/name/);
  assert.throws(() => toSource({ ...described, workflows: [] }), /"workflows" must be a non-empty list/);
  // A misspelt key would otherwise leave the default in place without a word.
  assert.throws(() => toSource({ ...described, event: ['schedule'] }), /unknown key event/);
  assert.throws(() => toSource({ ...described, jobs: { campaigns: 'x' } }), /unknown key "jobs".campaigns/);
  assert.throws(() => toSource({ ...described, jobs: { campaign: '(' } }), /"jobs".campaign is not a regular expression/);
  assert.throws(() => toSource({ ...described, title_branch: '[' }), /"title_branch" is not a regular expression/);
  assert.throws(() => toSource({ ...described, edition: '' }), /"edition" must be a non-empty string/);
  assert.throws(() => toSource('acme/builder'), /expected an object/);
});

test('a file holds one source or a list of them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stats-source-'));
  try {
    const one = join(dir, 'one.json');
    const two = join(dir, 'two.json');
    await writeFile(one, JSON.stringify(described));
    await writeFile(two, JSON.stringify([described, { repository: 'acme/archive', workflows: ['build.yml'] }]));

    assert.deepEqual((await readSourceFile(one)).map((s) => s.root), ['acme/builder']);
    assert.deepEqual((await readSourceFile(two)).map((s) => s.root), ['acme/builder', 'acme/archive']);

    await writeFile(one, '[]');
    await assert.rejects(readSourceFile(one), /describes no source/);
    await writeFile(one, '{ not json');
    await assert.rejects(readSourceFile(one), /could not be read as JSON/);
    await assert.rejects(readSourceFile(join(dir, 'absent.json')), /could not be read as JSON/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
