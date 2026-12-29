import { compare, inc, valid } from "semver";
import { channelBuild } from "./channel.js";
import type { BranchUpdates, Configuration } from "./contracts.js";

export type GitCommand = (...args: string[]) => Promise<string>;

const TRAILER = "Branch-Updates";
const RELEASE = "Prepare release ";
const BUILD = "Build release ";
// A command line has a length limit on Windows.
const BATCH = 50;

/** The validated `branchUpdates` setting. */
export function branchUpdateOptions(config: Configuration): Pick<Configuration, "branchUpdates"> {
  if (!config || typeof config !== "object" || config.branchUpdates === undefined) return {};
  const { branchUpdates } = config;
  if (!["push", "pull-request", "none"].includes(branchUpdates)) throw new Error('branchUpdates must be "push", "pull-request", or "none".');
  return { branchUpdates };
}

/** The branch of the pull request that brings a release to its release branch. */
export function pullRequestBranch(version: string): string {
  return `release/v${version}`;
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
  /** The release commit, which a build commit was built from, or the tagged commit itself. */
  readonly release: string;
  /** The setting that kept the release commit off its branch, absent for a release that pushed it. */
  readonly updates?: Exclude<BranchUpdates, "push">;
  /** The version that the message of the release commit names, absent for a commit that no release made. */
  readonly version?: string;
}

/**
 * Places tagged commits. The commit of a release that pushed only its tag may be on no branch, also after its pull request
 * was squashed or rebased, so its source commit, the only parent, stands for it. A build commit stands for the release
 * commit it was built from. Any other commit stands for itself.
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
      const trailer = body.find((line) => line.startsWith(`${TRAILER}: `))?.slice(TRAILER.length + 2);
      const updates = trailer === "pull-request" || trailer === "none" ? trailer : undefined;
      const [parent, ...others] = parents.split(" ").filter(Boolean);
      const made = parent !== undefined && !others.length;
      if (made && valid(subject.slice(BUILD.length)) && subject.startsWith(BUILD)) builds.set(commit, parent);
      const released = made && subject.startsWith(RELEASE) && valid(subject.slice(RELEASE.length));
      placed.set(commit, Object.freeze({
        branch: released && updates ? parent : commit, source: released ? parent : commit, release: commit,
        ...(released && updates ? { updates } : {}), ...(released ? { version: subject.slice(RELEASE.length) } : {}),
      }));
    }
  }
  if (builds.size) {
    const releases = await placements(git, [...builds.values()]);
    for (const [commit, release] of builds) placed.set(commit, releases.get(release)!);
  }
  return placed;
}

/** Fetches the commits of remote tags that this checkout lacks. Creates no tag. */
export async function fetchTags(git: GitCommand, remote: string, tags: ReadonlyMap<string, string>): Promise<void> {
  const commits = [...new Set(tags.values())];
  const present = new Set<string>();
  for (let index = 0; index < commits.length; index += BATCH) {
    const found = await git("rev-list", "--no-walk", "--ignore-missing", ...commits.slice(index, index + BATCH), "--");
    for (const line of found.split(/\r?\n/u)) present.add(line.trim());
  }
  await fetchRefs(git, remote, [...tags].filter(([, commit]) => !present.has(commit)).map(([tag]) => `refs/tags/${tag}`));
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
  const stable = (tag: string) => STABLE.test(tag) && valid(tag.slice(1)) === tag.slice(1) &&
    (below === undefined || compare(tag.slice(1), below) < 0);
  const local = await localTags(git, stable);
  if (remote === undefined) return taggedReleases(git, local);
  return taggedReleases(git, new Map([...local, ...await pushedTags(git, remote, (tag) => stable(tag) && !local.has(tag))]));
}

/** The selected release tags of this checkout with their commits. A tag that is not on a commit is left out. */
async function localTags(git: GitCommand, select: (tag: string) => boolean): Promise<ReadonlyMap<string, string>> {
  const tags = new Map<string, string>();
  for (const line of (await git("for-each-ref", "--format=%(refname) %(objecttype) %(objectname) %(*objecttype) %(*objectname)", "refs/tags/v*")).split(/\r?\n/u)) {
    const [ref = "", type, object, peeledType, peeled] = line.trim().split(" ");
    const tag = ref.slice("refs/tags/".length);
    const commit = type === "commit" ? object : peeledType === "commit" ? peeled : undefined;
    if (commit && select(tag)) tags.set(tag, commit);
  }
  return tags;
}

/** The selected release tags of the remote with their commits, which are fetched when missing. Creates no tag. */
async function pushedTags(git: GitCommand, remote: string, select: (tag: string) => boolean): Promise<ReadonlyMap<string, string>> {
  const tags = new Map<string, string>();
  for (const line of (await git("ls-remote", "--tags", remote, "refs/tags/v*")).split(/\r?\n/u).filter(Boolean)) {
    const [object = "", ref = ""] = line.split(/\s+/u);
    // The peeled line of an annotated tag, which names its commit, comes last.
    const tag = ref.slice("refs/tags/".length).replace(/\^\{\}$/u, "");
    if (select(tag)) tags.set(tag, object);
  }
  await fetchTags(git, remote, tags);
  return tags;
}

/**
 * Places tagged releases, highest version first. A tag on the release commit of another version, which `tagUpdates: "none"`
 * allows, is a release of that commit itself.
 */
export async function taggedReleases(git: GitCommand, tags: ReadonlyMap<string, string>): Promise<readonly BranchRelease[]> {
  const placed = await placements(git, [...tags.values()]);
  return [...tags].map(([tag, commit]) => {
    const version = tag.slice(1);
    const placement = placed.get(commit)!;
    const made = placement.version === undefined || placement.version === version;
    return { tag, version, commit, placement: made ? placement : Object.freeze({ branch: commit, source: commit, release: commit }) };
  }).sort((a, b) => compare(b.version, a.version));
}

/**
 * Whether a release is a build of a declared channel that is tagged on its source commit. It belongs to no branch, although
 * a branch has the commit.
 */
export function sourceBuild({ tag, commit, placement }: BranchRelease, channels: readonly string[] = []): boolean {
  return placement.version === undefined && placement.release === commit && channels.some((channel) => channelBuild(tag, channel) !== undefined);
}

async function ancestor(git: GitCommand, commit: string, descendant: string): Promise<boolean> {
  try { await git("merge-base", "--is-ancestor", commit, descendant); return true; } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

/** The highest stable release that belongs to the history of `head`, among those that `select` accepts. */
export async function previousRelease(git: GitCommand, head: string,
  { select = () => true, ...options }: { readonly remote?: string; readonly below?: string; readonly select?: (release: BranchRelease) => boolean } = {}):
  Promise<BranchRelease | undefined> {
  for (const release of await stableReleases(git, options)) {
    if (select(release) && await ancestor(git, release.placement.branch, head)) return release;
  }
  return undefined;
}

/** The highest stable version already released from a commit, such as one that a rerun finishes. */
export async function releasedFrom(git: GitCommand, commit: string, remote: string): Promise<string | undefined> {
  return (await stableReleases(git, { remote })).find(({ placement }) => placement.source === commit)?.version;
}

/** Whether the release branch of the remote already has a stable release higher than a version. */
export async function higherRelease(git: GitCommand, version: string, { remote, branch }: { readonly remote: string; readonly branch: string }): Promise<boolean> {
  const highest = await previousRelease(git, await branchHead(git, { remote, branch }), { remote });
  return highest !== undefined && compare(highest.version, version) > 0;
}

/**
 * The stable version that builds of a channel precede when no release updates the branch: the version on the branch while it
 * is higher than the highest stable release of the branch, and otherwise the next patch after that release. Fails when the
 * commit to build does not have the source of that release, because the build would sort after it without its changes.
 */
export async function baseAfterReleases(git: GitCommand, version: string, commit: string, { remote, branch }: RemoteBranch): Promise<string> {
  await fullHistory(git);
  const released = await previousRelease(git, await branchHead(git, { remote, branch }), { remote });
  await hasChanges(git, released, commit, branch);
  return nextBase(version, released);
}

/**
 * Whether builds came before the stable version `base` until a later stable release of the branch, so an earlier job may
 * have chosen such a build. Fails when the commit to build does not have the source of the highest release below `base`.
 */
export async function wasBase(git: GitCommand, version: string, base: string, commit: string, { remote, branch }: RemoteBranch): Promise<boolean> {
  await fullHistory(git);
  const head = await branchHead(git, { remote, branch });
  const latest = await previousRelease(git, head, { remote });
  if (!latest || compare(latest.version, base) < 0) return false;
  // Another branch may have released it.
  const taken = (await stableReleases(git, { remote })).find((release) => release.version === base);
  if (taken && !await ancestor(git, taken.placement.branch, head)) return false;
  const before = await previousRelease(git, head, { remote, below: base });
  if (nextBase(version, before) !== base) return false;
  await hasChanges(git, before, commit, branch);
  return true;
}

function nextBase(version: string, released: BranchRelease | undefined): string {
  return released === undefined || compare(version, released.version) > 0 ? version : inc(released.version, "patch")!;
}

async function fullHistory(git: GitCommand): Promise<void> {
  if ((await git("rev-parse", "--is-shallow-repository")).trim() === "true") {
    throw new Error('Choosing the version of a channel build with branchUpdates: "none" requires full history, not a shallow checkout; with actions/checkout, set fetch-depth: 0.');
  }
}

async function hasChanges(git: GitCommand, released: BranchRelease | undefined, commit: string, branch: string): Promise<void> {
  if (released && !await ancestor(git, released.placement.source, commit)) {
    throw new Error(`Commit ${commit} does not have the changes of ${released.version}, which was released from ${released.placement.source}; ` +
      `build the channel from that commit of ${branch} or a later one.`);
  }
}

/** The builds that `select` accepts, highest version first, from the tags of this checkout and the remote. */
export async function channelTags(git: GitCommand, remote: string, select: (tag: string) => boolean):
  Promise<readonly (BranchRelease & { readonly moved: boolean })[]> {
  const local = await localTags(git, select);
  const pushed = await pushedTags(git, remote, select);
  return (await taggedReleases(git, new Map([...local, ...pushed]))).map((release) =>
    ({ ...release, moved: pushed.has(release.tag) && (local.get(release.tag) ?? release.commit) !== release.commit }));
}

/** A branch of the remote. */
export interface RemoteBranch { readonly remote: string; readonly branch: string }

/** The head of a remote branch, which may have moved since it was last fetched. */
export async function branchHead(git: GitCommand, { remote, branch }: RemoteBranch): Promise<string> {
  await git("fetch", "--no-tags", remote, `refs/heads/${branch}`);
  return (await git("rev-parse", "FETCH_HEAD")).trim();
}

/** Whether the remote branch has a commit in its history. */
export async function branchContains(git: GitCommand, commit: string, branch: RemoteBranch): Promise<boolean> {
  return ancestor(git, commit, await branchHead(git, branch));
}

/** Whether a version is already tagged, here or on the remote, as a release of a commit or as the commit itself. */
export async function releasedAt(git: GitCommand, version: string, commit: string, remote: string): Promise<boolean> {
  const tag = `v${version}`;
  let releases = await taggedReleases(git, await pushedTags(git, remote, (name) => name === tag));
  if (!releases.length) {
    // `npr prepare` tags a release that `npr release` then pushes.
    const tagged = (await git("for-each-ref", "--format=%(objectname)", `refs/tags/${tag}`)).trim();
    if (!tagged) return false;
    releases = await taggedReleases(git, new Map([[tag, (await git("rev-parse", `refs/tags/${tag}^{commit}`)).trim()]]));
  }
  return releases.some((release) => release.commit === commit || release.placement.source === commit);
}

/** The source commit of a pushed release when the checkout is a later commit, from where a rerun of its version finishes it. */
export async function earlierSource(git: GitCommand, version: string, remote: string): Promise<string | undefined> {
  const [release] = await taggedReleases(git, await pushedTags(git, remote, (tag) => tag === `v${version}`));
  if (!release) return undefined;
  const { source } = release.placement;
  const head = (await git("rev-parse", "HEAD")).trim();
  if (head === source || head === release.commit || !await ancestor(git, source, head)) return undefined;
  return source;
}

/**
 * Moves the checkout back to the source commit of a pushed release, so that a rerun of a given version finishes it after
 * the branch moved on. Returns the source, or `undefined` when the checkout stays where it is.
 */
export async function resumeRelease(git: GitCommand, version: string, remote: string): Promise<string | undefined> {
  const source = await earlierSource(git, version, remote);
  if (source !== undefined) await git("switch", "--quiet", "--detach", source);
  return source;
}

/**
 * The last release that belongs to a branch, when only a pull request brings it there: one made with `pull-request` whose
 * release commit the branch does not have. Older releases do not count, and a channel build belongs to no branch.
 */
export async function unmergedRelease(git: GitCommand, branch: RemoteBranch & { readonly channels?: readonly string[] }): Promise<BranchRelease | undefined> {
  const releases = (await taggedReleases(git, await pushedTags(git, branch.remote, (tag) => valid(tag.slice(1)) === tag.slice(1))))
    .filter((release) => !sourceBuild(release, branch.channels));
  if (!releases.length) return undefined;
  const history = new Set((await git("rev-list", await branchHead(git, branch))).split(/\r?\n/u).map((line) => line.trim()));
  for (const release of releases) {
    const { placement } = release;
    if (history.has(placement.release)) return undefined;
    if (history.has(placement.branch)) return placement.updates === "pull-request" ? release : undefined;
  }
  return undefined;
}

const VERSION = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`;
const RELEASE_COMMIT = new RegExp(String.raw`^(?:(?:Prepare release|Prepare next development iteration,|Release) ${VERSION}(?: \(#\d+\))?` +
  String.raw`|Merge pull request #\d+ from [^\s/]+/release/v${VERSION})$`, "u");

/** Whether a commit message is that of a release: its commits, or the merge or squash of its pull request. */
export function releaseMessage(message: string): boolean {
  return RELEASE_COMMIT.test(message.split(/\r?\n/u, 1)[0]!.trim());
}
