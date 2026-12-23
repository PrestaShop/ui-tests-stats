import { test } from 'vitest';
import assert from 'node:assert/strict';

import { branchKeyFromRef, developLineAt, normalizeRef, parsePsVersion, UNKNOWN_BRANCH_KEY, withVersionLine } from './branch-key.js';

test('release branches are already the key', () => {
  // One case per release branch offered by the workflows' base_branch dropdown.
  assert.equal(branchKeyFromRef('master'), 'master');
  assert.equal(branchKeyFromRef('9.2.x'), '9.2.x');
  assert.equal(branchKeyFromRef('9.1.x'), '9.1.x');
  assert.equal(branchKeyFromRef('9.0.x'), '9.0.x');
  assert.equal(branchKeyFromRef('8.2.x'), '8.2.x');
  assert.equal(branchKeyFromRef('8.1.x'), '8.1.x');
  assert.equal(branchKeyFromRef('8.0.x'), '8.0.x');
  assert.equal(branchKeyFromRef('1.7.8.x'), '1.7.8.x');
});

test('a future version line needs no change here', () => {
  assert.equal(branchKeyFromRef('9.3.x'), '9.3.x');
  assert.equal(branchKeyFromRef('10.0.x'), '10.0.x');
});

test('every 1.7 branch collapses onto 1.7.8.x', () => {
  assert.equal(branchKeyFromRef('1.7.8.x'), '1.7.8.x');
  assert.equal(branchKeyFromRef('1.7.7.x'), '1.7.8.x');
  assert.equal(branchKeyFromRef('1.7'), '1.7.8.x');
});

test('an unknown ref falls back on the detected PrestaShop version', () => {
  assert.equal(branchKeyFromRef('feature/some-branch', '9.2.0'), '9.2.x');
  assert.equal(branchKeyFromRef('fix-thing', '8.1.7'), '8.1.x');
  assert.equal(branchKeyFromRef('whatever', '1.7.8.11'), '1.7.8.x');
});

test('with neither a release branch nor a version, the key is unknown, never a guess', () => {
  assert.equal(branchKeyFromRef('feature/some-branch'), UNKNOWN_BRANCH_KEY);
  assert.equal(branchKeyFromRef(''), UNKNOWN_BRANCH_KEY);
  assert.equal(branchKeyFromRef(undefined), UNKNOWN_BRANCH_KEY);
  assert.equal(branchKeyFromRef('feature/x', 'not-a-version'), UNKNOWN_BRANCH_KEY);
});

test('qualified refs are normalised first', () => {
  assert.equal(normalizeRef('refs/heads/9.2.x'), '9.2.x');
  assert.equal(normalizeRef('origin/develop'), 'develop');
  assert.equal(normalizeRef('  develop  '), 'develop');
  assert.equal(branchKeyFromRef('refs/heads/8.2.x'), '8.2.x');
});

test('version parsing tolerates the shapes both version files produce', () => {
  assert.deepEqual(parsePsVersion('9.2.0'), { major: 9, minor: 2 });
  assert.deepEqual(parsePsVersion('1.7.8.11'), { major: 1, minor: 7 });
  assert.deepEqual(parsePsVersion('10.0.0-beta.1'), { major: 10, minor: 0 });
  assert.equal(parsePsVersion('nope'), null);
  assert.equal(parsePsVersion(undefined), null);
});

test('a run targeting develop is filed under the version it tested', () => {
  assert.equal(branchKeyFromRef('develop', '9.3.0'), '9.3.x');
  assert.equal(branchKeyFromRef('refs/heads/develop', '10.0.0-beta.1'), '10.0.x');
  // The pull request that bumped develop to 9.3.0 ran eleven days before it was merged:
  // what the run recorded wins over the date.
  assert.equal(branchKeyFromRef('develop', '9.3.0', '2026-07-23T10:00:00Z'), '9.3.x');
  // And a branch not merged with develop since the bump still tested the previous version.
  assert.equal(branchKeyFromRef('develop', '9.2.0', '2026-12-08T10:00:00Z'), '9.2.x');
});

test('a develop run that recorded no version takes the one develop was on that day', () => {
  assert.equal(branchKeyFromRef('develop', null, '2025-07-24T10:00:00Z'), '9.1.x');
  assert.equal(branchKeyFromRef('develop', undefined, '2026-03-01T10:00:00Z'), '9.2.x');
  assert.equal(branchKeyFromRef('develop', 'not-a-version', '2026-09-10T10:00:00Z'), '9.3.x');
  // The merges that changed src/Core/Version.php on develop, to the second.
  assert.equal(developLineAt('2026-08-03T09:12:45Z'), '9.2.x');
  assert.equal(developLineAt('2026-08-03T09:12:46Z'), '9.3.x');
  assert.equal(developLineAt('2026-02-26T09:54:06Z'), '9.1.x');
  assert.equal(developLineAt('2025-06-18T09:53:48Z'), '9.0.x');
  assert.equal(developLineAt('2023-01-01T00:00:00Z'), null, 'before the first known line');
});

test('with neither a version nor a date, a develop run stays under develop', () => {
  assert.equal(branchKeyFromRef('develop'), 'develop');
  assert.equal(branchKeyFromRef('develop', null, 'not-a-date'), 'develop');
  assert.equal(developLineAt(undefined), null);
});

test('the date is only for develop', () => {
  assert.equal(branchKeyFromRef('9.2.x', '9.1.0', '2026-09-10T10:00:00Z'), '9.2.x');
  assert.equal(branchKeyFromRef('feature/x', null, '2026-09-10T10:00:00Z'), UNKNOWN_BRANCH_KEY);
});

test('a file stored under develop is filed under its version line, the others are left alone', () => {
  const run = { branch_key: 'develop', created_at: '2026-06-10T10:00:00Z', owner: 'someone' };
  assert.deepEqual(withVersionLine(run), { ...run, branch_key: '9.2.x' });
  assert.equal(withVersionLine({ ...run, ps_version: '9.3.0' }).branch_key, '9.3.x');

  const release = { branch_key: '9.2.x', ps_version: '9.1.0', created_at: '2026-06-10T10:00:00Z' };
  assert.equal(withVersionLine(release), release);
  const unknown = { branch_key: UNKNOWN_BRANCH_KEY, created_at: '2026-06-10T10:00:00Z' };
  assert.equal(withVersionLine(unknown), unknown);
});
