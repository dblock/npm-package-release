import { branchContains, branchHead, placements, pullRequestBranch, unmergedRelease } from "./branch-updates.js";
import type { GitCommand, RemoteBranch } from "./branch-updates.js";
import type { Changelog, PullRequest, PullRequestHost, ReleaseState } from "./contracts.js";

/** The other setting for a repository that cannot open the pull request of a release. */
export const PULL_REQUEST_ADVICE = 'Or set branchUpdates: "none" to release without a pull request.';

/**
 * Stops a new release until the pull request of the last release from the same branch is merged. Until then the branch
 * has the old version and changelog, so another release could publish the same changelog entries again.
 */
export async function checkMerged(host: PullRequestHost, git: GitCommand, target: RemoteBranch & { readonly channels?: readonly string[] }): Promise<void> {
  const release = await unmergedRelease(git, target);
  if (!release) return;
  const { version, tag, commit, placement } = release;
  // The tag of a build commit has built files, which do not belong on the branch.
  const released = commit === placement.release ? `the tag ${tag}` : `the release commit ${placement.release}`;
  const { branch: base } = target;
  const branch = pullRequestBranch(version);
  const all = await host.find(branch);
  const requests = all.filter((request) => request.base === base);
  if (requests.some(({ state }) => state === "merged")) return;
  // A merged pull request keeps the old name of a branch that was renamed.
  const merges = all.flatMap(({ state, mergeCommit }) => state === "merged" && mergeCommit !== undefined ? [mergeCommit] : []);
  if (merges.length) {
    const history = new Set((await git("rev-list", await branchHead(git, target))).split(/\r?\n/u).map((line) => line.trim()));
    if (merges.some((commit) => history.has(commit))) return;
  }
  const open = requests.find(({ state }) => state === "open");
  if (open) throw new Error(`The pull request of the last release ${version} is still open: ${open.url}. Merge it before the next release.`);
  if (requests.length) {
    throw new Error(`The pull request of the last release ${version} was closed without merging: ${requests[0]!.url}. ` +
      `Reopen and merge it, or merge ${released} into ${base}, before the next release.`);
  }
  if (all.length) {
    const [other] = all;
    throw new Error(`The pull request of the last release ${version} does not go to ${base}: ${other!.url}. ` +
      `${other!.state === "open" ? `Change its base to ${base} and merge it, or merge` : "Merge"} ${released} into ${base}, before the next release.`);
  }
  throw new Error(`The last release ${version} has no pull request from ${branch} into ${base}. ` +
    `Release ${version} again to open it, and merge it before the next release.`);
}

/** Stops a channel build, whose version comes from the branch, while the pull request of the last release is open. */
export async function checkChannel(host: PullRequestHost, git: GitCommand, target: RemoteBranch & { readonly channels?: readonly string[] }): Promise<void> {
  const version = (await unmergedRelease(git, target))?.version;
  if (version === undefined) return;
  const open = (await host.find(pullRequestBranch(version))).find(({ base, state }) => base === target.branch && state === "open");
  if (open) throw new Error(`The pull request of the last release ${version} is still open: ${open.url}. Merge it before the next prerelease channel build.`);
}

/** Whether the changelog file on the branch changed after the source commit of a release. */
async function changelogChanged(git: GitCommand, source: string, head: string, changelog: Changelog | null): Promise<boolean> {
  if (!changelog?.path || changelog.generate) return false;
  try { await git("diff", "--quiet", source, head, "--", changelog.path); return false; } catch (error) {
    if ((error as { code?: unknown }).code === 1) return true;
    throw error;
  }
}

function description(state: ReleaseState, source: string, changed: string | undefined): string {
  const built = state.artifacts?.some(({ commit }) => commit !== undefined);
  const { version, releaseCommit, nextCommit, nextVersion, branch } = state;
  return [
    `This pull request brings release ${version} to \`${branch}\`. The release is already published.`, "",
    ...(releaseCommit === source ? [] : [`- ${releaseCommit} is the release commit${built ? ", built for" : ", tagged"} \`v${version}\`.`]),
    ...(nextCommit === undefined ? [] : [`- ${nextCommit} prepares ${nextVersion} development.`]), "",
    "Merge it before the next release. Any merge method works.",
    ...(changed === undefined ? [] : ["", "> [!WARNING]",
      `> \`${changed}\` changed on \`${branch}\` after the source commit of this release. An entry that was added since then can merge into the ${version} section without a conflict. Move such an entry to the unreleased section before merging.`]),
  ].join("\n") + "\n";
}

/**
 * Opens the pull request that brings a published release to its branch, or returns the one that exists, whether it is
 * open, merged, or closed. Returns `undefined` when the branch already has the commits of the release.
 */
export async function openPullRequest(state: ReleaseState, { host, git, changelog, push, log }: {
  readonly host: PullRequestHost;
  readonly git: GitCommand;
  readonly changelog: Changelog | null;
  readonly push: (commit: string) => Promise<void>;
  readonly log: (message: string) => void;
}): Promise<string | undefined> {
  const { version, branch: base, remote } = state;
  const branch = pullRequestBranch(version);
  const existing: PullRequest | undefined = (await host.find(branch))[0];
  if (existing) return existing.url;
  const commit = state.nextCommit ?? state.releaseCommit!;
  if (await branchContains(git, commit, { remote, branch: base })) return undefined;
  // A rerun from the tag starts at the release commit, not at the source of the release.
  const { source } = (await placements(git, [state.releaseCommit!])).get(state.releaseCommit!)!;
  const changed = await changelogChanged(git, source, await branchHead(git, { remote, branch: base }), changelog)
    ? changelog!.path : undefined;
  if (changed !== undefined) {
    log(`[npr] warning: ${changed} changed on ${base} after the source commit of this release; check the ${version} section before merging the pull request`);
  }
  await push(commit);
  return host.open({ branch, base, title: `Release ${version}`, body: description(state, source, changed) });
}
