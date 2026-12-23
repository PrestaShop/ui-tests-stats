/**
 * Maps what a run tested to a `branch_key`, its version line (`9.3.x`, `9.2.x`, ..., `1.7.8.x`).
 *
 * `develop` is not a version line: it builds a different version every year. A run that
 * targets it is filed under the version it tested, so the runs of 9.3 stay apart from
 * those of the version `develop` builds next.
 */

/** Branch key used when nothing could be resolved. Shown as its own bucket, never merged away. */
export const UNKNOWN_BRANCH_KEY = 'unknown';

/**
 * Strips a fully qualified ref down to its branch name.
 * `refs/heads/9.2.x` -> `9.2.x`, `origin/develop` -> `develop`.
 */
export function normalizeRef(ref: string | null | undefined): string {
  if (typeof ref !== 'string') return '';
  return ref.trim().replace(/^refs\/heads\//, '').replace(/^origin\//, '');
}

/**
 * When `develop` moved to a version line: the merges that changed `src/Core/Version.php`
 * on it. Only for a run that recorded no version (older workflows, expired logs). It can
 * be off for a run of the days around a date, whose branch still held the previous version.
 * A new line is only needed while a workflow that records no version is still in use.
 */
const DEVELOP_LINES: ReadonlyArray<readonly [since: string, line: string]> = [
  ['2023-05-31T07:10:57Z', '9.0.x'],
  ['2025-06-18T09:53:49Z', '9.1.x'],
  ['2026-02-26T09:54:07Z', '9.2.x'],
  ['2026-08-03T09:12:46Z', '9.3.x'],
];

/** The version line `develop` was on at a date, or null when it cannot be told. */
export function developLineAt(date: string | null | undefined): string | null {
  const at = Date.parse(date ?? '');
  if (!Number.isFinite(at)) return null;
  let line: string | null = null;
  for (const [since, value] of DEVELOP_LINES) {
    if (at >= Date.parse(since)) line = value;
  }
  return line;
}

/**
 * @param ref       Target branch of the pull request (`base.ref`), or the tested branch.
 * @param psVersion PrestaShop version of the tested code, e.g. `9.2.0`. Not consulted for
 *                  a release branch.
 * @param at        Date of the run, for a `develop` run that recorded no version.
 * @returns the branch key, or UNKNOWN_BRANCH_KEY when it cannot be derived.
 */
export function branchKeyFromRef(
  ref: string | null | undefined,
  psVersion?: string | null,
  at?: string | null,
): string {
  const branch = normalizeRef(ref);

  // 1.7.* -> 1.7.8.x (the only 1.7 line still tested)
  if (/^1\.7(\.|$)/.test(branch)) return '1.7.8.x';

  // The version the run recorded, else the one develop was on that day. With neither, the
  // run stays under `develop` rather than under a guess.
  if (branch === 'develop') return versionLine(psVersion) ?? developLineAt(at) ?? branch;

  // master and any release branch (9.2.x, 10.0.x, ...) are already the key, so a new
  // version line needs no change here.
  if (branch === 'master') return branch;
  if (/^\d+\.\d+\.x$/.test(branch)) return branch;

  // Anything else (a feature branch, a fork branch): fall back on the detected version.
  return versionLine(psVersion) ?? UNKNOWN_BRANCH_KEY;
}

/** A stored run, with the `develop` key of the files stored before it stopped being one replaced. */
export function withVersionLine<T extends { branch_key: string; ps_version?: string | null; created_at: string }>(
  run: T,
): T {
  if (run.branch_key !== 'develop') return run;
  return { ...run, branch_key: branchKeyFromRef('develop', run.ps_version, run.created_at) };
}

function versionLine(psVersion: string | null | undefined): string | null {
  const parsed = parsePsVersion(psVersion);
  if (!parsed) return null;
  return parsed.major === 1 ? '1.7.8.x' : `${parsed.major}.${parsed.minor}.x`;
}

/** @param version e.g. `9.2.0`, `1.7.8.11` */
export function parsePsVersion(version: string | null | undefined): { major: number; minor: number } | null {
  if (typeof version !== 'string') return null;
  const m = version.trim().match(/^(\d+)\.(\d+)/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]) };
}
