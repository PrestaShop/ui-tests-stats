import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { collect, isTestWorkflow, isFinal, TEST_WORKFLOWS, type CollectOptions, type Source } from './collect.js';
import type { JobRow } from './executions.js';
import { RateLimitReached, type GitHub, type WorkflowRun } from './github.js';
import { readJson, Store } from './store.js';
import type { RunFile } from './types.js';

test('only the UI test workflows are collected', () => {
  for (const file of TEST_WORKFLOWS) {
    assert.equal(isTestWorkflow({ path: `.github/workflows/${file}` }), true, file);
  }
  assert.equal(isTestWorkflow({ path: '.github/workflows/auto_retry_failed_jobs.yml' }), false);
  assert.equal(isTestWorkflow({ path: '.github/workflows/stats.yml' }), false);
  assert.equal(isTestWorkflow({}), false);
});

test('a run is final once it is green, capped, or simply old', () => {
  const now = Date.parse('2026-09-11T12:00:00Z');
  const base = { status: 'completed', updated_at: '2026-09-11T11:00:00Z' };

  assert.equal(isFinal({ ...base, conclusion: 'success', run_attempt: 1 }, now), true);
  assert.equal(isFinal({ ...base, conclusion: 'failure', run_attempt: 6 }, now), true, 'the auto-retry cap');
  assert.equal(isFinal({ ...base, conclusion: 'failure', run_attempt: 2 }, now), false, 'a retry may still come');
  assert.equal(
    isFinal({ status: 'completed', conclusion: 'failure', run_attempt: 2, updated_at: '2026-09-01T00:00:00Z' }, now),
    true,
    'left alone for days',
  );
  assert.equal(isFinal({ status: 'in_progress', conclusion: null, run_attempt: 1 }, now), false);
});

/**
 * A GitHub the tests can steer. Only the five methods `collect()` calls are implemented, and
 * each one can be told to fail, so the paths that only appear when something goes wrong —
 * which is where the isolation and the index flushing live — can be driven deliberately.
 */
interface FakeOptions {
  forks?: string[];
  /** root -> its forks, when several sources are scanned */
  forksByRoot?: Record<string, string[]>;
  /** repo -> run rows, or null for "unreadable" */
  runs?: Record<string, WorkflowRun[] | null>;
  /** run id -> job rows */
  jobs?: Record<number, JobRow[]>;
  /** repo -> Error to throw when listing */
  failRepos?: Record<string, Error>;
  /** run id -> Error to throw when reading jobs */
  failRuns?: Record<number, Error>;
}

class FakeGitHub {
  readonly forks: string[];
  readonly forksByRoot: Record<string, string[]>;
  readonly forkCalls: Array<{ root: string; pushedSince: string | undefined }> = [];
  readonly runs: Record<string, WorkflowRun[] | null>;
  readonly jobs: Record<number, JobRow[]>;
  readonly failRepos: Record<string, Error>;
  readonly failRuns: Record<number, Error>;
  requestCount = 0;
  readonly seenRuns: number[] = [];
  readonly seenLogs: number[] = [];
  /** What a readable log says. Enough for parseLog to find the resolved-version block. */
  logText = [
    'Resolved from PR / detected PrestaShop version:',
    '  base_branch (PR target): 9.2.x',
    '  ps_version (detected): 9.2.0',
  ].join('\n');
  onListJobs: ((runId: number) => Promise<void>) | null = null;

  constructor({ forks = [], forksByRoot = {}, runs = {}, jobs = {}, failRepos = {}, failRuns = {} }: FakeOptions = {}) {
    this.forks = forks;
    this.forksByRoot = forksByRoot;
    this.runs = runs;
    this.jobs = jobs;
    this.failRepos = failRepos;
    this.failRuns = failRuns;
  }

  async listForks(root: string, { pushedSince }: { pushedSince?: string | undefined } = {}): Promise<string[]> {
    this.forkCalls.push({ root, pushedSince });
    return this.forksByRoot[root] ?? this.forks;
  }

  /** Per repository: the events its runs were asked for. */
  readonly eventCalls: Record<string, string[] | undefined> = {};

  async listRuns(repo: string, events?: string[]): Promise<WorkflowRun[] | null> {
    this.requestCount += 1;
    this.eventCalls[repo] = events;
    const failure = this.failRepos[repo];
    if (failure) throw failure;
    return this.runs[repo] ?? null;
  }

  async listRunJobs(_repo: string, runId: number): Promise<JobRow[]> {
    this.requestCount += 1;
    this.seenRuns.push(runId);
    await this.onListJobs?.(runId);
    const failure = this.failRuns[runId];
    if (failure) throw failure;
    return this.jobs[runId] ?? [];
  }

  /** Per job id: the status the log store answers with. Anything unlisted is a readable log. */
  logStatus: Record<number, number> = {};

  async getJobLog(_repo: string, jobId: number): Promise<{ status: number; text: string | null }> {
    this.requestCount += 1;
    this.seenLogs.push(jobId);
    const status = this.logStatus[jobId] ?? 200;
    return { status, text: status === 200 ? this.logText : null };
  }

  async getPullRequest(): Promise<null> {
    return null;
  }
}

/** A completed `pr_test_one.yml` run row. */
const runRow = (id: number, extra: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id,
  run_number: id,
  run_attempt: 1,
  path: '.github/workflows/pr_test_one.yml',
  status: 'completed',
  conclusion: 'success',
  created_at: `2026-09-${String((id % 28) + 1).padStart(2, '0')}T10:00:00Z`,
  updated_at: `2026-09-${String((id % 28) + 1).padStart(2, '0')}T11:00:00Z`,
  html_url: `https://github.com/o/r/actions/runs/${id}`,
  ...extra,
});

/** One green campaign job, which is all `toExecutions` needs to produce an execution. */
const jobRows = (id: number, name = 'test (audit, develop)'): JobRow[] => [
  {
    id: id * 10,
    run_attempt: 1,
    name,
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-09-10T11:58:23Z',
    completed_at: '2026-09-10T12:06:03Z',
    html_url: `https://github.com/o/r/actions/runs/${id}/job/${id * 10}`,
  },
];

async function withStore<T>(fn: (dir: string, store: Store) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'stats-collect-'));
  try {
    return await fn(dir, await new Store(dir).load());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const REPO = 'someone/ga.tests.ui.pr';

/** A stored run file, for seeding the index before a collection. */
const storedRun = (id: number, attempt: number): RunFile => ({
  repo: REPO,
  owner: REPO.split('/')[0]!,
  run_id: id,
  run_attempt: attempt,
  workflow: 'pr_test_one.yml',
  status: 'completed',
  created_at: '2026-09-10T10:00:00Z',
  html_url: `https://github.com/${REPO}/actions/runs/${id}`,
  is_security: false,
  aborted: false,
  pr_number: null,
  db: null,
  branch_key: 'develop',
  branch_key_source: 'job-name',
  executions: [],
});
const collectFrom = (github: FakeGitHub, store: Store, extra: Partial<CollectOptions> = {}) =>
  collect({
    github: github as unknown as GitHub,
    store,
    repos: [REPO],
    withLogs: false,
    withTests: false,
    ...extra,
  });

test('only what is new or has gained an attempt is queued', async () => {
  await withStore(async (_dir, store) => {
    const github = new FakeGitHub({
      runs: {
        [REPO]: [
          runRow(1),
          runRow(2, { run_attempt: 2 }),
          runRow(3, { status: 'in_progress', conclusion: null }),
          { ...runRow(4), path: '.github/workflows/auto_retry_failed_jobs.yml' },
        ],
      },
      jobs: { 1: jobRows(1), 2: jobRows(2) },
    });

    // Run 1 is already stored at this attempt; run 2 is stored a retry behind.
    await store.saveRun(REPO, storedRun(1, 1));
    await store.saveRun(REPO, storedRun(2, 1));

    const stats = await collectFrom(github, store);

    assert.equal(stats.runsListed, 3, 'the retry workflow is not a test campaign');
    assert.equal(stats.runsQueued, 1, 'run 1 is current, run 3 is unfinished');
    assert.deepEqual(github.seenRuns, [2]);
    assert.equal(stats.runsProcessed, 1);
    assert.equal(stats.executions, 1);
    assert.equal(stats.runsFailed, 0);
  });
});

test('the cap limits what is processed, not what is listed, newest first', async () => {
  await withStore(async (_dir, store) => {
    const rows = [1, 2, 3, 4, 5].map((id) => runRow(id, { created_at: `2026-09-0${id}T10:00:00Z` }));
    const github = new FakeGitHub({
      runs: { [REPO]: rows },
      jobs: Object.fromEntries(rows.map((r) => [r.id, jobRows(r.id)])),
    });

    const stats = await collectFrom(github, store, { maxRuns: 2 });

    assert.equal(stats.runsListed, 5);
    assert.equal(stats.runsQueued, 5, 'the whole diff is known, so the backlog is reportable');
    assert.equal(stats.runsProcessed, 2);
    assert.deepEqual(github.seenRuns, [5, 4], 'fresh data lands before a long backfill drains');
  });
});

test('one run that throws does not strand the rest of the queue', async () => {
  await withStore(async (_dir, store) => {
    const rows = [1, 2, 3].map((id) => runRow(id, { created_at: `2026-09-0${id}T10:00:00Z` }));
    const github = new FakeGitHub({
      runs: { [REPO]: rows },
      jobs: Object.fromEntries(rows.map((r) => [r.id, jobRows(r.id)])),
      failRuns: { 2: new Error('GitHub 502 on /jobs') },
    });

    const stats = await collectFrom(github, store);

    // The queue is newest first, so unwinding here would keep fresh runs flowing while every
    // older run stalled behind the same broken one for good.
    assert.equal(stats.runsProcessed, 2);
    assert.equal(stats.runsFailed, 1);
    assert.deepEqual(github.seenRuns, [3, 2, 1], 'run 1 was still reached');
    assert.deepEqual(stats.failures, [{ repo: REPO, run_id: 2, message: 'GitHub 502 on /jobs' }]);

    const stored: number[] = [];
    for await (const r of store.allRuns()) stored.push(r.run_id);
    assert.deepEqual(stored.sort(), [1, 3]);
  });
});

test('hitting the rate-limit floor stops everything and keeps what was written', async () => {
  await withStore(async (dir, store) => {
    const rows = [1, 2, 3].map((id) => runRow(id, { created_at: `2026-09-0${id}T10:00:00Z` }));
    const github = new FakeGitHub({
      runs: { [REPO]: rows },
      jobs: Object.fromEntries(rows.map((r) => [r.id, jobRows(r.id)])),
      failRuns: { 2: new RateLimitReached(12) },
    });

    const stats = await collectFrom(github, store);

    assert.equal(stats.rateLimited, true);
    assert.equal(stats.runsProcessed, 1, 'nothing further could have succeeded');
    assert.equal(stats.runsFailed, 0, 'a quota stop is not a broken run');
    assert.deepEqual(github.seenRuns, [3, 2]);

    // Everything already written stays written, and the index records it, so the next
    // invocation resumes instead of starting over.
    const reloaded = await new Store(dir).load();
    assert.equal(reloaded.isUpToDate(REPO, { id: 3, run_attempt: 1, status: 'completed' }), true);
    assert.equal(reloaded.isUpToDate(REPO, { id: 2, run_attempt: 1, status: 'completed' }), false);
  });
});

test('the index reaches disk before the queue is finished', async () => {
  await withStore(async (dir, store) => {
    const rows = Array.from({ length: 30 }, (_, i) => runRow(i + 1));
    const github = new FakeGitHub({
      runs: { [REPO]: rows },
      jobs: Object.fromEntries(rows.map((r) => [r.id, jobRows(r.id)])),
    });

    // Flushing only at the end survives a throw but not SIGKILL, an OOM kill or the
    // `timeout-minutes` the workflow sets on exactly the long backfill invocations. Reading
    // the index from disk part-way through is what a next invocation would see after one.
    let seenPartWay: number | null = null;
    github.onListJobs = async () => {
      if (github.seenRuns.length === 28 && seenPartWay === null) {
        seenPartWay = Object.keys((await new Store(dir).load()).index.runs).length;
      }
    };

    const stats = await collectFrom(github, store);

    assert.equal(stats.runsProcessed, 30);
    assert.equal(seenPartWay, 25, 'a kill at run 28 would cost 2 runs, not all 27');
    assert.equal(Object.keys((await new Store(dir).load()).index.runs).length, 30);
  });
});

test('a repository that cannot be read and one that failed are counted apart', async () => {
  await withStore(async (_dir, store) => {
    const github = new FakeGitHub({
      runs: {
        'a/r': [runRow(1)],
        'b/r': null, //                          404 or 403: private, deleted, Actions off
        'd/r': [runRow(4)],
      },
      jobs: { 1: jobRows(1), 4: jobRows(4) },
      failRepos: { 'c/r': new Error('GitHub 502 on /runs') },
    });

    const stats = await collect({
      github: github as unknown as GitHub,
      store,
      repos: ['a/r', 'b/r', 'c/r', 'd/r'],
      withLogs: false,
      withTests: false,
    });

    assert.equal(stats.repos, 2);
    assert.equal(stats.reposUnreadable, 1, 'deliberately closed, and expected');
    assert.equal(stats.reposErrored, 1, 'a transport failure, which means data is missing');
    assert.equal(stats.runsProcessed, 2, 'the scan carried on past the broken one');
    assert.deepEqual(stats.failures, [{ repo: 'c/r', message: 'GitHub 502 on /runs' }]);
  });
});

test('a workflow rename surfaces as job names rather than as aborted runs', async () => {
  await withStore(async (_dir, store) => {
    const github = new FakeGitHub({
      runs: { [REPO]: [runRow(1)] },
      jobs: { 1: jobRows(1, 'run the campaign [audit]') },
    });

    const stats = await collectFrom(github, store);

    assert.deepEqual(stats.unclassifiedJobNames, ['run the campaign [audit]']);
    const runs = [];
    for await (const r of store.allRuns()) runs.push(r);
    const [stored] = runs;
    assert.deepEqual(stored!.executions, []);
    assert.equal(stored!.aborted, true, 'which is why the names have to come out with it');
    assert.deepEqual(stored!.unclassified_job_names, ['run the campaign [audit]']);
  });
});

test('an expired log stops the run, a missing one only skips that job', async () => {
  await withStore(async (_dir, store) => {
    const github = new FakeGitHub({
      runs: { [REPO]: [runRow(1)] },
      // Three job rows, so readRunLog has siblings to fall back on. The campaign row is the
      // one that carries the branch in its name, which is the fallback being avoided.
      jobs: {
        1: [
          { id: 11, run_attempt: 1, name: 'Resolve PR context / Resolve PR + PrestaShop version', conclusion: 'success' },
          { id: 12, run_attempt: 1, name: 'test (audit, develop)', conclusion: 'success', started_at: '2026-09-10T11:58:23Z' },
          { id: 13, run_attempt: 1, name: 'test (sanity, develop)', conclusion: 'success', started_at: '2026-09-10T11:58:24Z' },
        ],
      },
    });
    // The first job has no log at all; the others do.
    github.logStatus = { 11: 404 };

    const stats = await collect({
      github: github as unknown as GitHub,
      store,
      repos: [REPO],
      withTests: false,
    });

    assert.equal(stats.runsProcessed, 1);
    const stored: RunFile[] = [];
    for await (const r of store.allRuns()) stored.push(r);

    assert.deepEqual(github.seenLogs, [11, 12], 'a 404 moves on to the next candidate');
    assert.equal(stored[0]!.branch_key_source, 'resolved-log',
      'one job without a log must not cost the run its version');
    assert.equal(stored[0]!.branch_key, '9.2.x');
  });
});

test('an expired log is not re-asked for on every job of the run', async () => {
  await withStore(async (_dir, store) => {
    const github = new FakeGitHub({
      runs: { [REPO]: [runRow(1)] },
      jobs: {
        1: [
          { id: 11, run_attempt: 1, name: 'Resolve PR context / Resolve PR + PrestaShop version', conclusion: 'success' },
          { id: 12, run_attempt: 1, name: 'test (audit, develop)', conclusion: 'success', started_at: '2026-09-10T11:58:23Z' },
          { id: 13, run_attempt: 1, name: 'test (sanity, develop)', conclusion: 'success', started_at: '2026-09-10T11:58:24Z' },
        ],
      },
    });
    // Past the 90 day retention: the whole run is gone, not just this job.
    github.logStatus = { 11: 410, 12: 410, 13: 410 };

    await collect({ github: github as unknown as GitHub, store, repos: [REPO], withTests: false });

    // Most of an 1800 run backfill is expired, so two extra requests per run is not free.
    assert.deepEqual(github.seenLogs, [11], 'one 410 answers for the whole run');
    const stored: RunFile[] = [];
    for await (const r of store.allRuns()) stored.push(r);
    assert.equal(stored[0]!.branch_key_source, 'job-name', 'and the job name is the fallback');
    assert.equal(stored[0]!.base_branch, 'develop');
    // No version was recorded: the one develop was on when the run was created.
    assert.equal(stored[0]!.branch_key, '9.3.x');
  });
});

test('a long queue reports progress instead of going quiet', async () => {
  await withStore(async (_dir, store) => {
    const rows = Array.from({ length: 30 }, (_, i) => runRow(i + 1));
    const github = new FakeGitHub({
      runs: { [REPO]: rows },
      jobs: Object.fromEntries(rows.map((r) => [r.id, jobRows(r.id)])),
    });
    const lines: string[] = [];

    await collectFrom(github, store, { log: (m) => lines.push(m) });

    // A GitHub Actions job publishes no log until it finishes, so the live view is all there
    // is while a backfill spends half an hour downloading job logs. One line and then silence
    // is indistinguishable from a hang.
    const progress = lines.filter((l) => /^\d+\/\d+ runs \(/.test(l));
    assert.equal(progress.length, 3, 'one line per ten runs');
    assert.match(progress[0]!, /^10\/30 runs \(33%\)/);
    assert.match(progress[2]!, /^30\/30 runs \(100%\)/);
    // The numbers that answer "is this stuck, and how much longer".
    assert.match(progress[0]!, /elapsed/);
    assert.match(progress[0]!, /left/);
    assert.match(progress[0]!, /requests/);
    assert.match(progress[0]!, /MB of logs/);
    // The fake never sets a rate-limit header, so the quota is unknown and stays out.
    assert.ok(!progress[0]!.includes('Infinity'), 'an unknown quota is omitted, not printed raw');
  });
});


test('the time budget stops the queue and keeps what was stored', async () => {
  await withStore(async (dir, store) => {
    const github = new FakeGitHub({
      runs: { [REPO]: [runRow(1), runRow(2), runRow(3)] },
      jobs: { 1: jobRows(1), 2: jobRows(2), 3: jobRows(3) },
    });
    // Each run outlasts the whole budget, so the queue cannot be drained in one invocation.
    github.onListJobs = () => new Promise((resolve) => setTimeout(resolve, 30));

    const stats = await collectFrom(github, store, { timeBudgetMs: 10 });

    assert.equal(stats.outOfTime, true);
    assert.equal(stats.runsQueued, 3);
    assert.ok(stats.runsProcessed < 3, 'the runs left are for the next invocation');
    const index = (await new Store(dir).load()).index;
    assert.equal(Object.keys(index.runs).length, stats.runsProcessed, 'what was processed is in the index');
  });
});

test('each source is scanned for its own workflows, the core through its recently pushed forks', async () => {
  await withStore(async (_dir, store) => {
    const core = (id: number) => ({ ...runRow(id), path: '.github/workflows/ui_tests.yml' });
    const github = new FakeGitHub({
      forksByRoot: {
        'PrestaShop/ga.tests.ui.pr': ['a/ga.tests.ui.pr'],
        'PrestaShop/PrestaShop': ['a/PrestaShop'],
      },
      runs: {
        'PrestaShop/ga.tests.ui.pr': [],
        'a/ga.tests.ui.pr': [runRow(1)],
        // The core has other manual workflows, and a fork of it has no reason to hold a
        // workflow of ga.tests.ui.pr.
        'PrestaShop/PrestaShop': [{ ...runRow(2), path: '.github/workflows/create-merge-pr.yml' }],
        'a/PrestaShop': [core(3), runRow(4)],
      },
      jobs: { 1: jobRows(1), 3: jobRows(3, 'test (sanity)') },
    });

    const stats = await collect({ github: github as unknown as GitHub, store, withLogs: false, withTests: false });

    assert.deepEqual(github.forkCalls, [
      { root: 'PrestaShop/ga.tests.ui.pr', pushedSince: undefined },
      { root: 'PrestaShop/PrestaShop', pushedSince: '2026-12-01' },
    ]);
    assert.equal(stats.repos, 4);
    assert.deepEqual([...github.seenRuns].sort(), [1, 3]);
  });
});

test('a core run takes its version and its pull request from a campaign job that ran', async () => {
  await withStore(async (_dir, store) => {
    const CORE = 'someone/PrestaShop';
    const github = new FakeGitHub({
      runs: { [CORE]: [{ ...runRow(1), path: '.github/workflows/ui_tests.yml', conclusion: 'failure' }] },
      jobs: {
        1: [
          { id: 11, run_attempt: 1, name: 'Resolve what to test', conclusion: 'success' },
          { id: 12, run_attempt: 1, name: 'test (cldr)', conclusion: 'cancelled', started_at: '2026-12-14T12:19:00Z' },
          { id: 13, run_attempt: 1, name: 'test (sanity)', conclusion: 'success', started_at: '2026-12-14T12:19:55Z' },
          { id: 14, run_attempt: 1, name: 'Check the tested commit', conclusion: 'failure' },
        ],
      },
    });
    // A real log of ui_tests.yml: launched with PR_NUMBER=43895 on MariaDB, target 9.2.x.
    github.logText = readFileSync(fileURLToPath(new URL('../fixtures/log-core-pass.txt', import.meta.url)), 'utf8');

    const stats = await collect({ github: github as unknown as GitHub, store, repos: [CORE], withTests: false });

    // Not the first job, which prints no block, nor the cancelled campaign, which may have no log.
    assert.deepEqual(github.seenLogs, [13]);
    assert.deepEqual(stats.unclassifiedJobNames, []);

    const stored: RunFile[] = [];
    for await (const r of store.allRuns()) stored.push(r);
    assert.equal(stored[0]!.workflow, 'ui_tests.yml');
    assert.equal(stored[0]!.pr_number, 43895);
    assert.equal(stored[0]!.db, 'mariadb');
    assert.equal(stored[0]!.branch_key, '9.2.x');
    assert.equal(stored[0]!.branch_key_source, 'resolved-log');
    assert.equal(stored[0]!.aborted, false);
    assert.deepEqual(stored[0]!.executions.map((e) => `${e.campaign}:${e.conclusion}`), ['cldr:cancelled', 'sanity:success']);
  });
});

test('a core run launched without a pull request takes its version line from the log', async () => {
  await withStore(async (_dir, store) => {
    const CORE = 'someone/PrestaShop';
    const github = new FakeGitHub({
      runs: { [CORE]: [{ ...runRow(1), path: '.github/workflows/ui_tests.yml' }] },
      jobs: {
        1: [
          { id: 11, run_attempt: 1, name: 'Resolve what to test', conclusion: 'success' },
          { id: 12, run_attempt: 1, name: 'test (cldr)', conclusion: 'success', started_at: '2026-12-19T09:12:00Z' },
          { id: 13, run_attempt: 1, name: 'Check the tested commit', conclusion: 'success' },
        ],
      },
    });
    // A real log of ui_tests.yml: no pull request was opened from the launched branch.
    github.logText = readFileSync(fileURLToPath(new URL('../fixtures/log-core-no-pr.txt', import.meta.url)), 'utf8');

    await collect({ github: github as unknown as GitHub, store, repos: [CORE], withTests: false });

    const stored: RunFile[] = [];
    for await (const r of store.allRuns()) stored.push(r);
    assert.equal(stored[0]!.pr_number, null);
    assert.equal(stored[0]!.base_branch, null, 'no pull request, so no target branch');
    assert.equal(stored[0]!.branch_key, '9.2.x');
    assert.equal(stored[0]!.branch_key_source, 'resolved-log');
    assert.equal(stored[0]!.ps_version, '9.2.3');
    assert.equal(stored[0]!.db, 'mariadb');
  });
});

test('an older matrix key is not taken for a version line', async () => {
  await withStore(async (_dir, store) => {
    const github = new FakeGitHub({
      runs: { [REPO]: [runRow(1)] },
      jobs: { 1: jobRows(1, 'test (sanity)') },
    });
    // No target branch either, so nothing in this block says which version was tested.
    github.logText = ['Resolved from PR / detected PrestaShop version:', '  branch_key (matrix key): develop'].join('\n');

    await collect({ github: github as unknown as GitHub, store, repos: [REPO], withTests: false });

    const stored: RunFile[] = [];
    for await (const r of store.allRuns()) stored.push(r);
    assert.equal(stored[0]!.branch_key, 'unknown');
    assert.equal(stored[0]!.branch_key_source, 'none');
  });
});

/** A stored run that has no version line, created `daysAgo` days ago. */
const storedUnknown = (id: number, daysAgo: number, extra: Partial<RunFile> = {}): RunFile => ({
  ...storedRun(id, 1),
  branch_key: 'unknown',
  branch_key_source: 'none',
  created_at: new Date(Date.now() - daysAgo * 24 * 3600 * 1000).toISOString(),
  ...extra,
});

test('runs stored without a version line are read again on request, while their logs can exist', async () => {
  await withStore(async (_dir, store) => {
    const github = new FakeGitHub({
      runs: { [REPO]: [runRow(1), runRow(2), runRow(3), runRow(4)] },
      jobs: { 1: jobRows(1), 2: jobRows(2), 3: jobRows(3), 4: jobRows(4) },
    });
    await store.saveRun(REPO, storedUnknown(1, 5));
    await store.saveRun(REPO, storedUnknown(2, 120)); // its logs have expired
    await store.saveRun(REPO, storedRun(3, 1)); //       has a version line
    await store.saveRun(REPO, storedUnknown(4, 5, { is_security: true })); // logs are never read

    const asUsual = await collectFrom(github, store, { withLogs: true });
    assert.equal(asUsual.runsQueued, 0, 'a stored run is not read again by default');

    const stats = await collectFrom(github, store, { withLogs: true, rereadUnknown: true });

    assert.deepEqual(github.seenRuns, [1]);
    assert.equal(stats.runsProcessed, 1);
    const stored: RunFile[] = [];
    for await (const r of store.allRuns()) stored.push(r);
    const reread = stored.find((r) => r.run_id === 1)!;
    assert.equal(reread.branch_key, '9.2.x');
    assert.equal(reread.branch_key_source, 'resolved-log');
  });
});

test('a run read again that still has no version line keeps its stored file', async () => {
  await withStore(async (_dir, store) => {
    const github = new FakeGitHub({
      runs: { [REPO]: [runRow(1)] },
      jobs: { 1: jobRows(1, 'test (sanity)') },
    });
    // The log has expired since: a new file would have less to say than the stored one.
    github.logStatus = { 10: 410 };
    await store.saveRun(REPO, storedUnknown(1, 5, { html_url: 'the stored file' }));

    const stats = await collectFrom(github, store, { withLogs: true, rereadUnknown: true });

    assert.deepEqual(github.seenRuns, [1]);
    assert.equal(stats.runsFailed, 0);
    const stored: RunFile[] = [];
    for await (const r of store.allRuns()) stored.push(r);
    assert.equal(stored.length, 1);
    assert.equal(stored[0]!.html_url, 'the stored file');
  });
});

test('a run targeting develop is stored under the version it tested', async () => {
  await withStore(async (_dir, store) => {
    const github = new FakeGitHub({
      runs: { [REPO]: [runRow(1)] },
      jobs: { 1: jobRows(1, 'test (sanity)') },
    });
    github.logText = [
      'Resolved from PR / detected PrestaShop version:',
      '  base_branch (PR target): develop',
      '  ps_version (detected): 10.0.0',
    ].join('\n');

    await collect({ github: github as unknown as GitHub, store, repos: [REPO], withTests: false });

    const stored: RunFile[] = [];
    for await (const r of store.allRuns()) stored.push(r);
    assert.equal(stored[0]!.base_branch, 'develop', 'the target is kept');
    // Not the 9.3.x of its date: the code said which version develop had moved to.
    assert.equal(stored[0]!.branch_key, '10.0.x');
    assert.equal(stored[0]!.branch_key_source, 'resolved-log');
  });
});

/** A source as its own repository describes it: one repository, its own job names, an edition. */
const BUILDER = 'acme/builder';
const DESCRIBED: Source = {
  root: BUILDER,
  workflows: ['ui-tests.yml', 'nightly_develop.yml'],
  forks: false,
  events: ['schedule', 'pull_request'],
  edition: 'classic',
  baseBranches: { 'nightly_develop.yml': 'develop' },
  jobs: { campaign: /^Campaign \((.+)\)$/, build: /^Build release$/, ignore: /^Testing CLI/, testStep: /^Run the campaign$/ },
};
const builderRun = (id: number, extra: Partial<WorkflowRun> = {}): WorkflowRun =>
  runRow(id, { path: '.github/workflows/ui-tests.yml', event: 'schedule', created_at: '2026-12-20T01:00:00Z', ...extra });

test('a described source is collected alone, for its events, and its runs carry its edition', async () => {
  await withStore(async (_dir, store) => {
    const github = new FakeGitHub({
      forks: ['someone/builder'],
      runs: { [BUILDER]: [builderRun(1), builderRun(2, { event: 'pull_request' })] },
      jobs: {
        1: [...jobRows(1, 'Campaign (sanity)'), ...jobRows(11, 'Testing CLI runs normally (admin)')],
        2: jobRows(2, 'Campaign (sanity)'),
      },
    });
    github.logText = [
      'Resolved from the pull request / the tested code:',
      '  pr_number:               968',
      '  base_branch (PR target): develop',
      '  branch_key (version):    9.3.x',
      '  ps_version:              9.3.0',
      '  database:                mysql',
    ].join('\n');

    const stats = await collect({ github: github as unknown as GitHub, store, sources: [DESCRIBED], withTests: false });

    assert.deepEqual(github.forkCalls, [], 'its forks are not listed');
    assert.deepEqual(github.eventCalls[BUILDER], ['schedule', 'pull_request']);
    assert.deepEqual(stats.unclassifiedJobNames, []);

    const stored: RunFile[] = [];
    for await (const r of store.allRuns()) stored.push(r);
    stored.sort((a, b) => a.run_id - b.run_id);
    assert.deepEqual(stored.map((r) => [r.edition, r.event]), [['classic', 'schedule'], ['classic', 'pull_request']]);
    assert.deepEqual(stored.map((r) => r.executions.map((e) => e.campaign)), [['sanity'], ['sanity']]);
    // The block of its campaign jobs is read like the one of the core.
    assert.equal(stored[0]!.branch_key, '9.3.x');
    assert.equal(stored[0]!.branch_key_source, 'resolved-log');
    assert.equal(stored[0]!.db, 'mysql');
    // Its pull requests are not those of the core: no number is kept, and none is looked up.
    assert.equal(stored[1]!.pr_number, null);
  });
});

test('a workflow with a declared branch needs no log to be filed', async () => {
  await withStore(async (_dir, store) => {
    const github = new FakeGitHub({
      runs: { [BUILDER]: [builderRun(3, { path: '.github/workflows/nightly_develop.yml', created_at: '2026-06-10T01:00:00Z' })] },
      jobs: { 3: jobRows(3, 'Campaign (sanity)') },
    });

    await collect({ github: github as unknown as GitHub, store, sources: [DESCRIBED], withTests: false });

    const stored: RunFile[] = [];
    for await (const r of store.allRuns()) stored.push(r);
    assert.deepEqual(github.seenLogs, [], 'its runs print nothing to read');
    assert.equal(stored[0]!.base_branch, 'develop');
    assert.equal(stored[0]!.branch_key_source, 'declared');
    // The version develop was on in June 2026.
    assert.equal(stored[0]!.branch_key, '9.2.x');
  });
});

test('a source with an alias is stored under it, without its name or a link to its runs', async () => {
  await withStore(async (dir, store) => {
    const github = new FakeGitHub({
      runs: { [BUILDER]: [{ ...builderRun(4), html_url: `https://github.com/${BUILDER}/actions/runs/4` }] },
      jobs: { 4: jobRows(4, 'Campaign (sanity)').map((job) => ({ ...job, html_url: `https://github.com/${BUILDER}/actions/runs/4/job/40` })) },
    });
    const sources = [{ ...DESCRIBED, alias: 'classic/ui-tests' }];

    await collect({ github: github as unknown as GitHub, store, sources, withTests: false });

    const stored: RunFile[] = [];
    for await (const r of store.allRuns()) stored.push(r);
    assert.deepEqual([stored[0]!.repo, stored[0]!.owner, stored[0]!.html_url], ['classic/ui-tests', 'classic', '']);
    // The ids stay, for who can open the repository.
    assert.deepEqual(stored[0]!.executions.map((e) => [e.job_id, e.job_url]), [[40, null]]);

    const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    assert.deepEqual(files.map((file) => file.name).sort(), ['4.json', 'index.json']);
    for (const file of files) {
      const content = await readFile(join(file.parentPath, file.name), 'utf8');
      assert.ok(!content.includes('acme') && !content.includes('github.com'), `${file.name} names the repository`);
    }

    // It is found again under its alias, and not read twice.
    const again = await collect({ github: github as unknown as GitHub, store, sources, withTests: false });
    assert.equal(again.runsQueued, 0);
  });
});

test('a source that also tests code that is not public only keeps the runs said to be on public code', async () => {
  await withStore(async (_dir, store) => {
    const block = (line: string) => ['Resolved from the pull request / the tested code:', '  base_branch (PR target): 9.2.x', line].join('\n');
    const logs: Record<number, string> = {
      7: block('  core_public: true'),
      8: block('  core_public: false'),
      9: block('  ps_version: 9.2.3'),
      11: block('  core_public: false'),
    };
    const [campaign] = jobRows(11, 'Campaign (sanity)');
    const github = new FakeGitHub({
      runs: { [BUILDER]: [7, 8, 9, 10, 11].map((id) => builderRun(id, { event: 'pull_request' })) },
      jobs: {
        7: jobRows(7, 'Campaign (sanity)'),
        8: jobRows(8, 'Campaign (sanity)').map((job) => ({ ...job, conclusion: 'failure', steps: [{ name: 'Run the campaign', conclusion: 'failure' }] })),
        9: jobRows(9, 'Campaign (sanity)'),
        // Stopped before its campaigns: it has no result to give away.
        10: [],
        // Marked aborted for its first build, and its campaigns ran on the retry.
        11: [
          { ...campaign!, id: 111, name: 'Build release', conclusion: 'failure' },
          { ...campaign!, id: 112, name: 'Build release', run_attempt: 2 },
          { ...campaign!, run_attempt: 2 },
        ],
      },
    });
    github.onListJobs = async (runId) => {
      github.logText = logs[runId] ?? '';
    };
    const sources = [{ ...DESCRIBED, publicCoreOnly: true }];

    const stats = await collect({ github: github as unknown as GitHub, store, sources });

    const stored: RunFile[] = [];
    for await (const r of store.allRuns()) stored.push(r);
    stored.sort((a, b) => a.run_id - b.run_id);
    assert.deepEqual(stored.map((r) => [r.run_id, r.aborted]), [[7, false], [10, true]]);
    assert.deepEqual([stats.runsProcessed, stats.runsLeftOut], [5, 3]);
    // Nothing of a run left out is written, its place in the index included.
    assert.deepEqual(Object.keys(store.index.runs).sort(), [`${BUILDER}#10`, `${BUILDER}#7`]);
    // Read once, for its block: its failing tests are not looked for.
    assert.equal(github.seenLogs.filter((job) => job === 80).length, 1);

    // A source that does not ask for it keeps them all.
    await withStore(async (other, all) => {
      await collect({ github: github as unknown as GitHub, store: all, sources: [DESCRIBED], withTests: false });
      assert.equal(Object.keys(all.index.runs).length, 5);
      const retried = (await readJson<RunFile>(join(other, 'runs', 'acme', '11.json')))!;
      assert.deepEqual([retried.aborted, retried.executions.length], [true, 1]);
    });
  });
});

test('the built-in sources still collect the runs launched by hand, with no edition', async () => {
  await withStore(async (_dir, store) => {
    const github = new FakeGitHub({ runs: { [REPO]: [runRow(1, { event: 'workflow_dispatch' })] }, jobs: { 1: jobRows(1) } });

    await collectFrom(github, store);

    const stored: RunFile[] = [];
    for await (const r of store.allRuns()) stored.push(r);
    assert.equal(github.eventCalls[REPO], undefined, 'the default of the listing');
    assert.equal(stored[0]!.edition, undefined);
    assert.equal(stored[0]!.event, 'workflow_dispatch');
  });
});

test('the title of a run and the database of its source fill in what its log does not tell', async () => {
  await withStore(async (_dir, store) => {
    const source: Source = { ...DESCRIBED, titleBranch: /^Nightly of (\S+)$/, database: 'mysql' };
    const github = new FakeGitHub({
      runs: { [BUILDER]: [builderRun(4, { display_title: 'Nightly of 9.2.x' }), builderRun(5, { display_title: 'Update the config' })] },
      jobs: { 4: jobRows(4, 'Campaign (sanity)'), 5: jobRows(5, 'Campaign (sanity)') },
    });
    github.logText = 'nothing about the version here';

    await collect({ github: github as unknown as GitHub, store, sources: [source], withTests: false });

    const stored: RunFile[] = [];
    for await (const r of store.allRuns()) stored.push(r);
    stored.sort((a, b) => a.run_id - b.run_id);
    assert.ok(github.seenLogs.includes(40), 'the log is still read first');
    assert.deepEqual(stored.map((r) => [r.branch_key, r.branch_key_source, r.db]), [
      ['9.2.x', 'declared', 'mysql'],
      ['unknown', 'none', 'mysql'],
    ]);
  });
});

test('a run waiting for an approval is left for the collection that follows it', async () => {
  await withStore(async (_dir, store) => {
    const waiting = builderRun(6, { event: 'pull_request', conclusion: 'action_required' });
    const github = new FakeGitHub({ runs: { [BUILDER]: [waiting] }, jobs: {} });

    const first = await collect({ github: github as unknown as GitHub, store, sources: [DESCRIBED], withTests: false });
    assert.equal(first.runsQueued, 0);
    assert.equal(store.isUpToDate(BUILDER, waiting), false);

    // Approved: the same run, the same attempt, and now its jobs.
    const ran = { ...waiting, conclusion: 'success' };
    const later = new FakeGitHub({ runs: { [BUILDER]: [ran] }, jobs: { 6: jobRows(6, 'Campaign (sanity)') } });
    const second = await collect({ github: later as unknown as GitHub, store, sources: [DESCRIBED], withTests: false });
    assert.equal(second.runsProcessed, 1);
    assert.equal(second.executions, 1);
  });
});
