import { compare, valid } from "semver";
import type { BranchUpdates, Configuration } from "./contracts.js";

type GitCommand = (...args: string[]) => Promise<string>;

const TRAILER = "Branch-Updates";
const RELEASE = "Prepare release ";
const BUILD = "Build release ";
// A command line has a length limit on Windows.
const BATCH = 50;

/** The validated `branchUpdates` setting. */
export function branchUpdateOptions(config: Configuration): Pick<Configuration, "branchUpdates"> {
  if (!config || typeof config !== "object" || config.branchUpdates === undefined) return {};
  const { branchUpdates } = config;
  if (branchUpdates !== "push" && branchUpdates !== "none") throw new Error('branchUpdates must be "push" or "none".');
  return { branchUpdates };
}

/** The message of a release commit. Its trailer says that a release did not push the commit to its branch. */
export function releaseCommitMessage(version: string, updates: BranchUpdates = "push"): string {
  return `${RELEASE}${version}${updates === "push" ? "" : `\n\n${TRAILER}: ${updates}`}`;
}

/** Where a tagged commit belongs. */
export interface Placement {
  /** The commit that a branch must contain for the release to belong to it. */
  readonly branch: string;
  /** The commit the release was made from. */
  readonly source: string;
}

/**
 * Places tagged commits. The commit of a release that pushed only its tag is on no branch, so its source commit, the
 * only parent, stands for it. A build commit stands for the release commit it was built from. Any other commit stands
 * for itself.
 */
export async function placements(git: GitCommand, commits: readonly string[]): Promise<ReadonlyMap<string, Placement>> {
  const placed = new Map<string, Placement>();
  const builds = new Map<string, string>();
  const unique = [...new Set(commits)];
  for (let index = 0; index < unique.length; index += BATCH) {
    const output = await git("log", "--no-walk=unsorted", "-z",
      "--format=%H%n%P%n%B", ...unique.slice(index, index + BATCH), "--");
    for (const entry of output.split("\0").filter((text) => text.trim())) {
      const [commit = "", parents = "", subject = "", ...body] = entry.trimStart().split("\n").map((line) => line.trim());
      // Git's own trailer format needs a newer Git than minimal images have.
      const updates = body.find((line) => line.startsWith(`${TRAILER}: `))?.slice(TRAILER.length + 2);
      const [parent, ...others] = parents.split(" ").filter(Boolean);
      const made = parent !== undefined && !others.length;
      if (made && valid(subject.slice(BUILD.length)) && subject.startsWith(BUILD)) builds.set(commit, parent);
      const released = made && subject.startsWith(RELEASE) && valid(subject.slice(RELEASE.length));
      placed.set(commit, Object.freeze({
        branch: released && updates === "none" ? parent : commit, source: released ? parent : commit,
      }));
    }
  }
  if (builds.size) {
    const releases = await placements(git, [...builds.values()]);
    for (const [commit, release] of builds) placed.set(commit, releases.get(release)!);
  }
  return placed;
}

/** Fetches the commits of remote refs without creating any ref. */
export async function fetchRefs(git: GitCommand, remote: string, refs: readonly string[]): Promise<void> {
  for (let index = 0; index < refs.length; index += BATCH) await git("fetch", "--no-tags", remote, ...refs.slice(index, index + BATCH));
}

export interface BranchRelease {
  readonly tag: string;
  readonly version: string;
  /** The tagged commit. */
  readonly commit: string;
  readonly placement: Placement;
}

const STABLE = /^v\d+\.\d+\.\d+$/u;

/**
 * The stable releases, highest first, from the tags of this checkout and, with `remote`, those that only the remote has.
 * A plain fetch leaves out the tag of a release that pushed only its tag. Fetches missing commits, but creates no tag.
 */
export async function stableReleases(git: GitCommand, { remote, below }: { readonly remote?: string; readonly below?: string } = {}):
  Promise<readonly BranchRelease[]> {
  const tags = new Map<string, string>();
  const missing: string[] = [];
  const stable = (tag: string) => STABLE.test(tag) && valid(tag.slice(1)) === tag.slice(1) &&
    (below === undefined || compare(tag.slice(1), below) < 0);
  for (const line of (await git("for-each-ref", "--format=%(refname) %(objecttype) %(objectname) %(*objecttype) %(*objectname)", "refs/tags/v*")).split(/\r?\n/u)) {
    const [ref = "", type, object, peeledType, peeled] = line.trim().split(" ");
    const tag = ref.slice("refs/tags/".length);
    const commit = type === "commit" ? object : peeledType === "commit" ? peeled : undefined;
    if (commit && stable(tag)) tags.set(tag, commit);
  }
  if (remote !== undefined) {
    const pushed = new Map<string, string>();
    for (const line of (await git("ls-remote", "--tags", remote, "refs/tags/v*")).split(/\r?\n/u).filter(Boolean)) {
      const [object = "", ref = ""] = line.split(/\s+/u);
      // The peeled line of an annotated tag, which names its commit, comes last.
      const tag = ref.slice("refs/tags/".length).replace(/\^\{\}$/u, "");
      if (stable(tag) && !tags.has(tag)) pushed.set(tag, object);
    }
    for (const [tag, commit] of pushed) {
      tags.set(tag, commit);
      try { await git("cat-file", "-e", `${commit}^{commit}`); } catch { missing.push(`refs/tags/${tag}`); }
    }
    await fetchRefs(git, remote, missing);
  }
  const placed = await placements(git, [...tags.values()]);
  return [...tags].map(([tag, commit]) => ({ tag, version: tag.slice(1), commit, placement: placed.get(commit)! }))
    .sort((a, b) => compare(b.version, a.version));
}

/** The highest stable release that belongs to the history of `head`, among those that `select` accepts. */
export async function previousRelease(git: GitCommand, head: string,
  { select = () => true, ...options }: { readonly remote?: string; readonly below?: string; readonly select?: (release: BranchRelease) => boolean } = {}):
  Promise<BranchRelease | undefined> {
  for (const release of await stableReleases(git, options)) {
    if (!select(release)) continue;
    try { await git("merge-base", "--is-ancestor", release.placement.branch, head); return release; } catch (error) {
      if ((error as { code?: unknown }).code !== 1) throw error;
    }
  }
  return undefined;
}

/** The highest stable version already released from a commit, such as one that a rerun finishes. */
export async function releasedFrom(git: GitCommand, commit: string, remote: string): Promise<string | undefined> {
  return (await stableReleases(git, { remote })).find(({ placement }) => placement.source === commit)?.version;
}

/** Whether the release branch of the remote already has a stable release higher than a version. */
export async function higherRelease(git: GitCommand, version: string, { remote, branch }: { readonly remote: string; readonly branch: string }): Promise<boolean> {
  // The branch may have moved since it was last fetched.
  await git("fetch", "--no-tags", remote, `refs/heads/${branch}`);
  const highest = await previousRelease(git, (await git("rev-parse", "FETCH_HEAD")).trim(), { remote });
  return highest !== undefined && compare(highest.version, version) > 0;
}
