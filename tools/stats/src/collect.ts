/**
 * One invocation of the puller: list every repository's runs, work out which ones are new
 * or have gained an attempt, and store what happened in each.
 *
 * There is deliberately no watermark or cursor. Re-enumerating every run of every fork
 * costs ~127 requests, which is cheap enough that the puller can diff the full list against
 * the stored index each time. A watermark would permanently skip any run that was still in
 * progress when it was first seen, and would never notice a retry of an older run, because
 * re-running does not change `created_at`.
 */

import { branchKeyFromRef, UNKNOWN_BRANCH_KEY } from './branch-key.js';
import { classifyJob, toExecutions, type JobRow, type JobShapes } from './executions.js';
import { GitHub, RateLimitReached, type WorkflowRun } from './github.js';
import { parseLog } from './parse-log.js';
import { Store } from './store.js';
import type { BranchKeySource, Execution, RunFile } from './types.js';

/** A repository whose forks run the campaigns, and the workflows that are campaigns there. */
export interface Source {
  root: string;
  workflows: string[];
  /** Scan only the forks pushed since this date. */
  forksPushedSince?: string;
  /** False for the repository alone. Default: its forks too. */
  forks?: boolean;
  /** The events whose runs are collected. Default: `workflow_dispatch` alone. */
  events?: string[];
  /** Stored on each run when the source does not test the open source core, e.g. `classic`. */
  edition?: string;
  /** The branch a workflow always tests, by workflow file, when its runs print none. */
  baseBranches?: Record<string, string>;
  /** The branch a run tested, as the first group of this pattern on its title, when its log tells none. */
  titleBranch?: RegExp;
  /** The database its campaigns run on, for the runs that print none. */
  database?: string;
  /** Its job and step names, when they are not the ones executions.ts knows. */
  jobs?: JobShapes;
  /** Keep a run only when its jobs print `core_public: true`: this source also tests code that is not public. */
  publicCoreOnly?: boolean;
  /** The `owner/name` its runs are stored under, to keep its own name and the links to its runs out of the data. */
  alias?: string;
}

function storedName(repo: string, source?: Source): string {
  return source?.alias ?? repo;
}

/** Both tools run side by side until ga.tests.ui.pr is archived, so both are read. */
export const SOURCES: Source[] = [
  {
    root: 'PrestaShop/ga.tests.ui.pr',
    workflows: ['pr_test_one.yml', 'pr_test.yml', 'pr_test_single_campaign.yml', 'pr_security_test_one.yml'],
  },
  {
    root: 'PrestaShop/PrestaShop',
    workflows: ['ui_tests.yml'],
    // The core has thousands of forks, and none can hold a workflow older than its last push.
    forksPushedSince: '2026-12-01',
  },
];

/** Workflows whose runs are UI test campaigns. Anything else in a fork is ignored. */
export const TEST_WORKFLOWS = SOURCES.flatMap((source) => source.workflows);

/** Workflows printing the inputs and resolved-version blocks in their campaign jobs only. */
const BLOCKS_IN_CAMPAIGN_JOBS = new Set(['ui_tests.yml']);

/** Security runs are counted, but nothing identifying the PR is stored and logs are not read. */
const SECURITY_WORKFLOW = 'pr_security_test_one.yml';

/** The repository pull requests are opened against; used to resolve a run's target branch. */
const UPSTREAM = 'PrestaShop/PrestaShop';

/** A head slice this big holds the inputs and the resolved-version block (a whole log is ~274 KB). */
const LOG_HEAD_BYTES = 64 * 1024;

/** Retries stop at attempt 6 (auto_retry_failed_jobs.yml), so a failure there is final. */
const MAX_ATTEMPTS = 6;

/** Job logs are kept 90 days at most: past that, reading a run again cannot find more. */
const LOG_RETENTION_MS = 90 * 24 * 3600 * 1000;

/** How often the index is written out mid-run, so a hard kill costs at most this many runs. */
const FLUSH_EVERY_RUNS = 25;

/**
 * How often progress is reported.
 *
 * A backfill invocation spends most of an hour downloading job logs, roughly six per run at
 * a quarter of a megabyte each, and a GitHub Actions job publishes no log at all until it
 * finishes. Without this the live view shows one line and then nothing for half an hour,
 * which is indistinguishable from a hang.
 */
const PROGRESS_EVERY_RUNS = 10;
const PROGRESS_EVERY_MS = 30_000;

/** `6m02s`, or `18s`. */
function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}

function megabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export interface CollectStats {
  repos: number;
  reposUnreadable: number;
  reposErrored: number;
  runsListed: number;
  runsQueued: number;
  runsProcessed: number;
  /** Read, and not stored: nothing says their core is public. */
  runsLeftOut: number;
  runsFailed: number;
  executions: number;
  rateLimited: boolean;
  /** Stopped on `timeBudgetMs`: the runs left are processed by the next invocation. */
  outOfTime: boolean;
  /** Wall clock of the whole invocation, and the log bytes that account for most of it. */
  elapsedMs: number;
  bytesRead: number;
  error?: string;
  failures: Array<{ repo: string; run_id?: number; message: string }>;
  unclassifiedJobNames: string[];
}

export interface CollectOptions {
  github: GitHub;
  store: Store;
  sources?: Source[];
  /** Explicit list, skips fork discovery. */
  repos?: string[] | undefined;
  /** Cap on runs processed, not on runs listed. */
  maxRuns?: number;
  /** No run is started past this, so the invocation ends in time to publish what it stored. */
  timeBudgetMs?: number | undefined;
  /** Read a log head to resolve the PrestaShop version. */
  withLogs?: boolean;
  /** Also read failing jobs' logs for the scenario that failed. */
  withTests?: boolean;
  /** Also read again the stored runs that have no version line, while their logs can still exist. */
  rereadUnknown?: boolean;
  log?: (msg: string) => void;
}

export async function collect({
  github,
  store,
  sources = SOURCES,
  repos,
  maxRuns = 150,
  timeBudgetMs,
  withLogs = true,
  withTests = true,
  rereadUnknown = false,
  log = () => {},
}: CollectOptions): Promise<CollectStats> {
  const stats: CollectStats = {
    repos: 0,
    // Answered 404/403: private, deleted, or Actions disabled. Expected and harmless.
    reposUnreadable: 0,
    // Failed for any other reason. Kept apart, because this one means data is missing.
    reposErrored: 0,
    runsListed: 0,
    runsQueued: 0,
    runsProcessed: 0,
    runsLeftOut: 0,
    runsFailed: 0,
    executions: 0,
    rateLimited: false,
    outOfTime: false,
    elapsedMs: 0,
    bytesRead: 0,
    failures: [],
    /** Job names no rule matched; a workflow rename shows up here first. */
    unclassifiedJobNames: [],
  };
  const unclassified = new Set<string>();

  const startedAt = Date.now();
  const targets: Array<{ repo: string; workflows: string[]; source?: Source | undefined }> = [];
  if (repos) {
    const workflows = sources.flatMap((source) => source.workflows);
    // A fork is not told from its root here: only a root itself gets what its source says.
    for (const repo of repos) targets.push({ repo, workflows, source: sources.find((s) => s.root === repo) });
  } else {
    for (const source of sources) {
      const { root, workflows, forksPushedSince } = source;
      const forks = source.forks === false ? [] : await github.listForks(root, { pushedSince: forksPushedSince });
      for (const repo of [root, ...forks]) targets.push({ repo, workflows, source });
    }
  }
  log(`${targets.length} repositories to scan`);

  const reread = rereadUnknown ? await runsWithoutVersion(store) : new Set<string>();
  if (rereadUnknown) log(`${reread.size} stored runs without a version line will be read again`);

  const queue: Array<{ repo: string; run: WorkflowRun; stored: boolean; source?: Source | undefined }> = [];

  try {
    // One line per repository, not a periodic summary: listing ~128 forks is its own few
    // minutes, each fork is a separate paginated call, and when it stalls the useful question
    // is which fork it stalled on. 128 lines costs nothing to read and answers that directly.
    let scanned = 0;
    for (const { repo, workflows, source } of targets) {
      scanned += 1;
      const at = `[${scanned}/${targets.length}]`;

      let runs: WorkflowRun[] | null;
      try {
        runs = await github.listRuns(repo, source?.events);
      } catch (err) {
        if (err instanceof RateLimitReached) throw err;
        // One fork failing to list must not cost the scan every fork after it.
        stats.reposErrored += 1;
        stats.failures.push({ repo, message: message(err) });
        log(`${at} ${repo}: could not be listed — ${message(err)}`);
        continue;
      }
      if (runs === null) {
        stats.reposUnreadable += 1;
        log(`${at} ${repo}: unreadable (private, deleted, or Actions disabled)`);
        continue;
      }
      stats.repos += 1;

      let listed = 0;
      let queued = 0;
      for (const run of runs) {
        if (!isTestWorkflow(run, workflows)) continue;
        stats.runsListed += 1;
        listed += 1;
        // A run still queued or in progress will be listed again next time, so it can never
        // be stranded by being skipped now.
        if (run.status !== 'completed') continue;
        // Waiting for an approval, nothing ran. Once approved it runs under the same attempt,
        // so a file stored now would never be read again.
        if (run.conclusion === 'action_required') continue;
        const name = storedName(repo, source);
        const stored = store.isUpToDate(name, run);
        if (stored && !reread.has(Store.key(name, run.id))) continue;
        queue.push({ repo, run, stored, source });
        queued += 1;
      }
      log(
        `${at} ${repo}: ${listed} test run${listed === 1 ? '' : 's'}, ${queued} to process`
          + (queued > 0 ? ` (${queue.length} queued so far)` : ''),
      );
    }

    stats.runsQueued = queue.length;
    // Newest first: fresh data lands before a long backfill drains.
    queue.sort((a, b) => Date.parse(b.run.created_at) - Date.parse(a.run.created_at));
    log(`${stats.runsListed} runs listed, ${stats.runsQueued} to process, cap ${maxRuns}`);

    const batch = queue.slice(0, maxRuns);
    const processingFrom = Date.now();
    let sinceFlush = 0;
    let lastProgressAt = Date.now();
    let done = 0;

    for (const { repo, run, stored, source } of batch) {
      if (timeBudgetMs !== undefined && Date.now() - startedAt >= timeBudgetMs) {
        stats.outOfTime = true;
        log(`stopping early: the time budget is spent, ${batch.length - done} runs left for the next invocation`);
        break;
      }
      try {
        const runFile = await processRun({ github, store, repo, run, source, withLogs, withTests, log });
        stats.runsProcessed += 1;
        if (runFile === null) {
          // Not indexed either: it is read again next time, in case its log was only unreadable.
          stats.runsLeftOut += 1;
          log(`run ${repo}#${run.id} left out: its jobs do not say its core is public`);
        } else {
          // Read again for its version line only: without one the stored file is kept, as it
          // may hold details of logs that have expired since.
          if (!stored || runFile.branch_key !== UNKNOWN_BRANCH_KEY) await store.saveRun(storedName(repo, source), runFile);
          stats.executions += runFile.executions.length;
          for (const name of runFile.unclassified_job_names ?? []) unclassified.add(name);
        }
      } catch (err) {
        // A rate-limit stop is global: nothing further in the queue could succeed either.
        if (err instanceof RateLimitReached) throw err;
        // Anything else belongs to this one run — a truncated log, a job deleted mid-read, a
        // 502 on one endpoint. The queue is sorted newest first, so letting it unwind would
        // keep fresh runs flowing while every older run stalls behind it for good, which is
        // exactly the backfill this tool exists to drain.
        stats.runsFailed += 1;
        stats.failures.push({ repo, run_id: run.id, message: message(err) });
        log(`run ${repo}#${run.id} failed: ${message(err)}`);
      }

      // The index is what lets the next invocation skip what is already on disk. Flushing it
      // only at the end covers a throw, but not SIGKILL, an OOM kill, or the workflow's
      // `timeout-minutes`, which fires on precisely the long backfill invocations. Losing it
      // there means redoing every run again, so the backlog may never drain.
      sinceFlush += 1;
      if (sinceFlush >= FLUSH_EVERY_RUNS) {
        await store.saveIndex();
        sinceFlush = 0;
      }

      done += 1;
      const now = Date.now();
      if (done % PROGRESS_EVERY_RUNS === 0 || now - lastProgressAt >= PROGRESS_EVERY_MS) {
        lastProgressAt = now;
        const elapsed = now - processingFrom;
        // Linear from what has actually been measured. Runs vary — a green one downloads no
        // log at all — so this moves around, but it answers "minutes or hours".
        const left = done > 0 ? (elapsed / done) * (batch.length - done) : 0;
        log(
          `${done}/${batch.length} runs (${Math.round((done / batch.length) * 100)}%) · `
            + `${duration(elapsed)} elapsed · ~${duration(left)} left · `
            + `${stats.executions} executions · ${github.requestCount} requests · `
            + `${megabytes(github.bytesRead)} of logs`
            // Infinity until a response carries the header, and never set at all on a replay.
            + (Number.isFinite(github.remaining) ? ` · ${github.remaining} quota left` : ''),
        );
      }
    }
  } catch (err) {
    // Whatever went wrong, every run already written stays written and the index below
    // records it, so the next invocation resumes instead of starting over. The queue is
    // rebuilt from scratch each time, so nothing is lost by stopping here.
    if (err instanceof RateLimitReached) {
      stats.rateLimited = true;
      log(`stopping early: ${err.message}`);
    } else {
      stats.error = message(err);
      log(`stopping early after an unexpected error: ${message(err)}`);
    }
  } finally {
    await store.saveIndex();
  }

  stats.unclassifiedJobNames = [...unclassified].sort();
  stats.elapsedMs = Date.now() - startedAt;
  stats.bytesRead = github.bytesRead;
  return stats;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isTestWorkflow(
  run: { path?: string } | null | undefined,
  workflows: string[] = TEST_WORKFLOWS,
): boolean {
  const file = (run?.path ?? '').split('/').pop();
  return file !== undefined && workflows.includes(file);
}

/** The stored runs worth reading again: no version line, and logs that can still exist. */
async function runsWithoutVersion(store: Store, now = Date.now()): Promise<Set<string>> {
  const keys = new Set<string>();
  for await (const run of store.allRuns()) {
    if (run.branch_key !== UNKNOWN_BRANCH_KEY || run.is_security) continue;
    if (now - Date.parse(run.created_at) > LOG_RETENTION_MS) continue;
    keys.add(Store.key(run.repo, run.run_id));
  }
  return keys;
}

/** Everything worth keeping about one run. */
async function processRun({
  github,
  store,
  repo,
  run,
  source,
  withLogs,
  withTests,
  log,
}: {
  github: GitHub;
  store: Store;
  repo: string;
  run: WorkflowRun;
  source?: Source | undefined;
  withLogs: boolean;
  withTests: boolean;
  log: (msg: string) => void;
}): Promise<RunFile | null> {
  const jobs = await github.listRunJobs(repo, run.id);
  const shapes = source?.jobs;
  const { executions, branchFromJobName, buildShopFailed, rawRows, unclassified } = toExecutions(jobs, shapes);
  const workflow = (run.path ?? '').split('/').pop() ?? '';
  const isSecurity = workflow === SECURITY_WORKFLOW;
  const workflowBase = source?.baseBranches?.[workflow];
  const declaredBase = workflowBase ?? source?.titleBranch?.exec(run.display_title ?? '')?.[1];

  const version = await resolveVersion({
    github,
    store,
    repo,
    // A source that names its own jobs prints the blocks in its campaign jobs, like ui_tests.yml.
    // With publicCoreOnly no other job is read: a run kept without a campaign then holds nothing of a log.
    jobs: BLOCKS_IN_CAMPAIGN_JOBS.has(workflow) || shapes || source?.publicCoreOnly ? campaignJobsThatRan(jobs, shapes) : jobs,
    branchFromJobName,
    at: run.created_at,
    declaredBase,
    // A pull request of an edition is not one of the core: its number is not looked up there.
    upstreamPr: !source?.edition,
    // The runs of a workflow with a declared branch print nothing to find it from.
    withLogs: withLogs && !isSecurity && !workflowBase,
    log,
  });

  // A failed shop prebuild means the campaigns never ran. Recording them as failures would
  // invent ~45 phantom failures per run, so the run is marked and left out of the rates.
  const aborted = buildShopFailed || executions.length === 0;
  // The data is public. Only a run without a campaign job has no result to give away: `aborted`
  // does not tell, it is also true when the build failed once and a retry ran the campaigns.
  if (source?.publicCoreOnly && executions.length > 0 && !version.corePublic) return null;

  if (withTests && !isSecurity) {
    await attachFailingTests({ github, repo, executions, log });
  }

  const name = storedName(repo, source);

  return {
    repo: name,
    owner: name.split('/')[0]!,
    run_id: run.id,
    run_number: run.run_number,
    run_attempt: Number(run.run_attempt) || 1,
    workflow,
    status: run.status ?? 'completed',
    conclusion: run.conclusion ?? null,
    created_at: run.created_at,
    updated_at: run.updated_at ?? null,
    // A link would give away the name the alias stands for.
    html_url: source?.alias ? '' : run.html_url ?? '',
    is_security: isSecurity,
    aborted,
    final: isFinal(run),
    // Always a number: the logs print it as a string, and PR identity is used as a Set key
    // when measuring how many distinct pull requests a campaign fails on.
    pr_number: isSecurity || source?.edition ? null : Number(version.prNumber) || null,
    db: version.db ?? source?.database ?? null,
    branch_key: version.branchKey,
    branch_key_source: version.source,
    base_branch: version.baseBranch ?? null,
    ps_version: version.psVersion ?? null,
    ...(source?.edition ? { edition: source.edition } : {}),
    ...(run.event ? { event: run.event } : {}),
    raw_job_rows: rawRows,
    ...(unclassified.length > 0 ? { unclassified_job_names: unclassified } : {}),
    executions: source?.alias ? executions.map((execution) => ({ ...execution, job_url: null })) : executions,
  };
}

/** Everything `isFinal` looks at, which is rather less than a whole run. */
export interface RunStaleness {
  status?: string;
  conclusion?: string | null;
  run_attempt?: number | null;
  updated_at?: string | null;
  created_at?: string;
}

/**
 * A run stops changing once it went green, hit the retry cap, or has simply been left
 * alone for a while. Non-final runs are re-listed and re-diffed on every invocation
 * anyway, so this is informational rather than load-bearing.
 */
export function isFinal(run: RunStaleness, now = Date.now()): boolean {
  if (run.status !== 'completed') return false;
  if (run.conclusion === 'success') return true;
  if ((Number(run.run_attempt) || 1) >= MAX_ATTEMPTS) return true;
  const age = now - Date.parse(run.updated_at ?? run.created_at ?? '');
  return Number.isFinite(age) && age > 2 * 24 * 3600 * 1000;
}

interface ResolvedVersion {
  branchKey: string;
  source: BranchKeySource;
  prNumber?: unknown;
  db?: string | null;
  baseBranch?: string;
  psVersion?: string | null;
  corePublic?: boolean;
}

/**
 * Works out which PrestaShop version line a run tested.
 *
 * Order matters, and it is not the cheapest-first order: the log's
 * `base_branch (PR target)` is the only source that is unambiguous in every generation.
 * An older workflow printed `branch_key (matrix key): develop` on a run whose PR targeted
 * 9.2.x, and named its matrix jobs `test (<campaign>, develop)` to match, so trusting
 * either would file those runs under the wrong version. The job name is therefore only a
 * last resort, used when the log has expired (past 90 days).
 */
async function resolveVersion({
  github,
  store,
  repo,
  jobs,
  branchFromJobName,
  at,
  declaredBase,
  upstreamPr = true,
  withLogs,
  log,
}: {
  github: GitHub;
  store: Store;
  repo: string;
  jobs: JobRow[];
  branchFromJobName: string | null;
  /** Date of the run: which version `develop` was on, when the run recorded none. */
  at: string;
  /** The branch the source gives for this run, used when its log tells none. */
  declaredBase?: string | undefined;
  /** Whether a pull request number is one of the core, whose target can be looked up. */
  upstreamPr?: boolean;
  withLogs: boolean;
  log: (msg: string) => void;
}): Promise<ResolvedVersion> {
  const out: ResolvedVersion = { branchKey: UNKNOWN_BRANCH_KEY, source: 'none' };

  if (withLogs) {
    const parsed = await readRunLog({ github, repo, jobs });
    if (parsed) {
      out.corePublic = parsed.resolved?.corePublic === true;
      if (parsed.inputs) {
        out.prNumber = parsed.inputs.PR_NUMBER ?? parsed.inputs.pr_number ?? null;
        out.db = (parsed.inputs.DB_SERVER ?? parsed.inputs.database ?? null) as string | null;
      }
      // ui_tests.yml finds the pull request from the launched branch: no input holds it then.
      if (!out.prNumber && parsed.resolved?.prNumber) out.prNumber = parsed.resolved.prNumber;
      if (!out.db && parsed.resolved?.database) out.db = parsed.resolved.database;
      if (parsed.resolved?.baseBranch) {
        out.baseBranch = parsed.resolved.baseBranch;
        out.psVersion = parsed.resolved.psVersion ?? null;
        out.branchKey = branchKeyFromRef(parsed.resolved.baseBranch, parsed.resolved.psVersion, at);
        out.source = 'resolved-log';
        return out;
      }
      // A run launched from a branch that has no pull request prints no target branch, only
      // its version line. The `(version)` label tells it from the older matrix key.
      if (parsed.resolved?.branchKeyIsVersion && parsed.resolved.branchKey) {
        out.psVersion = parsed.resolved.psVersion ?? null;
        out.branchKey = branchKeyFromRef(parsed.resolved.branchKey, parsed.resolved.psVersion, at);
        out.source = 'resolved-log';
        return out;
      }
      // A log without the resolved block still gives the PR number, and a pull request
      // never expires, so its target branch is still reachable.
      if (out.prNumber && upstreamPr) {
        const pr = await lookupPr({ github, store, number: Number(out.prNumber), log });
        if (pr?.base_ref) {
          out.baseBranch = pr.base_ref;
          out.branchKey = branchKeyFromRef(pr.base_ref, parsed.resolved?.psVersion, at);
          out.source = 'pr-lookup';
          return out;
        }
      }
    }
  }

  if (declaredBase) {
    out.baseBranch = declaredBase;
    out.branchKey = branchKeyFromRef(declaredBase, null, at);
    out.source = 'declared';
    return out;
  }

  if (branchFromJobName) {
    out.baseBranch = branchFromJobName;
    out.branchKey = branchKeyFromRef(branchFromJobName, null, at);
    out.source = 'job-name';
    return out;
  }

  return out;
}

/**
 * Reads which scenario failed inside each red campaign.
 *
 * The mocha report sits at the very end of the log, and the store does not honour suffix
 * ranges, so finding it with a range would mean one request to learn the size and another
 * to fetch the tail. The whole log is one request for about seven times the bytes, and the
 * rate limit is the scarce resource here, not bandwidth.
 *
 * Only campaigns whose test step failed are read: an environment failure has no mocha
 * report to find, and a passing campaign has nothing to say.
 */
async function attachFailingTests({
  github,
  repo,
  executions,
  log,
}: {
  github: GitHub;
  repo: string;
  executions: Execution[];
  log: (msg: string) => void;
}): Promise<void> {
  for (const exec of executions) {
    if (exec.failure_kind !== 'test' || !exec.job_id) continue;
    try {
      const { text } = await github.getJobLog(repo, exec.job_id);
      if (text === null) continue; // expired past 90 days, or this one job has no log
      const { failingTests, summary } = parseLog(text);
      // `--bail` usually stops at the first, but it is not always on, and a campaign that
      // reported three failing scenarios should be credited with three.
      if (failingTests?.length) exec.failing_tests = failingTests;
      if (summary) exec.test_counts = summary;
    } catch (err) {
      if (err instanceof RateLimitReached) throw err;
      log(`could not read the log of job ${exec.job_id}: ${message(err)}`);
    }
  }
}

/** A cancelled campaign may have no log, and one that never started has none. */
function campaignJobsThatRan(jobs: JobRow[], shapes?: JobShapes): JobRow[] {
  return jobs.filter(
    (job) =>
      (job?.conclusion === 'success' || job?.conclusion === 'failure')
      && classifyJob(job?.name, shapes).kind === 'campaign',
  );
}

/**
 * The inputs and resolved-version blocks live near the top of every job of a run, so one
 * 64 KB head slice of any job is enough.
 */
async function readRunLog({ github, repo, jobs }: { github: GitHub; repo: string; jobs: JobRow[] }) {
  for (const job of jobs.slice(0, 3)) {
    if (!job?.id) continue;
    const { status, text } = await github.getJobLog(repo, job.id, { bytes: LOG_HEAD_BYTES });
    // 410 is the retention cutoff and applies to the whole run, so stop: trying the other
    // two candidates would cost two more requests per expired run, and most of an 1800 run
    // backfill is expired. A 404 is about this job alone — a cancelled sibling with no log
    // should not cost the run its version, which is the whole point of preferring the log
    // over the job name.
    if (status === 410) return null;
    if (text === null) continue;
    const parsed = parseLog(text);
    if (parsed.inputs || parsed.resolved) return parsed;
  }
  return null;
}

async function lookupPr({
  github,
  store,
  number,
  log,
}: {
  github: GitHub;
  store: Store;
  number: number;
  log: (msg: string) => void;
}): Promise<{ base_ref: string | null }> {
  const cached = store.getPr(number);
  if (cached) return cached;

  const pr = await github.getPullRequest(UPSTREAM, number);
  const value = { base_ref: pr?.base?.ref ?? null };
  store.setPr(number, value);
  if (!value.base_ref) log(`PR #${number} not found on ${UPSTREAM}`);
  return value;
}
