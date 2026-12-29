import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compare, valid } from "semver";
import { channelBase, channelBuild, channelName } from "./channel.js";
import { numericVersion, releaseVersion, knownOptions, isPrerelease } from "./command.js";
import { baseAfterReleases, branchHead, channelTags, fetchRefs, fetchTags, placements, pullRequestBranch, releaseCommitMessage, resumeRelease, sourceBuild, taggedReleases, wasBase } from "./branch-updates.js";
import type { BranchUpdates, Command, FloatingTag, Configuration, ReleaseRepository, TagUpdates } from "./contracts.js";

/** Subject of the commit that adds build output on top of a release commit, such as a GitHub Action's. */
export function buildCommitMessage(version: string): string {
  return `Build release ${releaseVersion(version)}`;
}

/** The subject of an annotated release tag that carries generated notes after an empty line. */
export function releaseTagSubject(version: string): string {
  return `Release ${releaseVersion(version)}.`;
}

/** Floating tag names for a numeric release version, in option order: `major` is `vX`, `minor` is `vX.Y`. */
export function floatingTagNames(version: string, kinds: readonly FloatingTag[]): string[] {
  const [major, minor] = numericVersion(version).split(".");
  return kinds.map((kind) => kind === "major" ? `v${major}` : `v${major}.${minor}`);
}

/** The validated `gitUserName` and `gitUserEmail`. */
export function gitUserOptions(config: Configuration) {
  const options: { gitUserName?: string; gitUserEmail?: string } = {};
  for (const option of ["gitUserName", "gitUserEmail"] as const) {
    const value = config[option];
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.trim() || /[\0\r\n<>]/u.test(value)) {
      throw new Error(`\`${option}\` must be a nonempty single line without angle brackets.`);
    }
    options[option] = value;
  }
  return options;
}

function describeChange([status, path, source]: [string, string, string?]): string {
  return `  ${status} ${JSON.stringify(path)}${source === undefined ? "" : ` (from ${JSON.stringify(source)})`}`;
}

interface PreparedEdits {
  /** The tree of the checkout as preparation left it. */
  readonly tree: string;
  readonly files: readonly { readonly path: string; readonly added: boolean }[];
}

export class Git implements ReleaseRepository {
  readonly run: (...args: string[]) => Promise<string>;
  branch: string;
  /** The default branch, known once a release branch was selected from `branches`. */
  defaultBranch?: string;
  readonly branches?: readonly string[];
  readonly remote: string;
  /** The channel this repository builds, such as `next`: tagged on a detached commit, never pushed to a branch. */
  readonly channel: string | undefined;
  readonly branchUpdates: BranchUpdates;
  readonly tagUpdates: TagUpdates;
  /** The declared channels, whose builds never count as releases of a branch. */
  readonly channels: readonly string[];
  /** The files the last `stage` edited, until they are committed or restored. */
  private edits?: PreparedEdits;
  /** The channel build that an earlier job chose before a stable release of the branch. */
  private chosen?: string;
  /** The branch a detached channel checkout was built from, when the execution provider knows it. */
  readonly sourceBranch: string | undefined;
  initialCommit = "";

  /**
   * With `branches`, the checked-out branch is released when listed, and `defaultBranch` names the default branch. With
   * `channel`, or `branchUpdates` other than `push`, only the release tag is pushed, so the checkout may also be a detached commit
   * that the remote release branch contains.
   */
  constructor(run: Command,
    options: { defaultBranch?: string; branches?: readonly string[]; remote?: string; channel?: string; sourceBranch?: string;
      branchUpdates?: BranchUpdates; tagUpdates?: TagUpdates; channels?: readonly string[]; userName?: string; userEmail?: string } = {}) {
    knownOptions("Git", options, ["defaultBranch", "branches", "remote", "channel", "sourceBranch", "branchUpdates", "tagUpdates", "channels", "userName", "userEmail"]);
    const { defaultBranch = "", branches, remote = "origin", channel, sourceBranch, branchUpdates = "push", tagUpdates = "commit", channels = [], userName, userEmail } = options;
    // Without an identity, commits and tags use the one from the Git configuration.
    const identity = [["user.name", userName], ["user.email", userEmail]]
      .flatMap(([key, value]) => value === undefined ? [] : ["-c", `${key}=${value}`]);
    this.run = (...args) => run("git", [...identity, ...args]);
    this.branch = defaultBranch;
    this.branches = branches;
    this.remote = remote;
    this.channel = channel === undefined ? undefined : channelName(channel);
    this.sourceBranch = sourceBranch;
    this.branchUpdates = branchUpdates;
    this.tagUpdates = tagUpdates;
    this.channels = Object.freeze([...channels]);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(remote)) throw new Error("Invalid Git remote name.");
  }

  /** The kind of a release that pushes only its tag, whose commit is on no branch, or `undefined` for one that pushes it. */
  private get tagOnly(): "Channel" | "Tag-only" | "Pull request" | undefined {
    if (this.channel !== undefined) return "Channel";
    return this.branchUpdates === "none" ? "Tag-only" : this.branchUpdates === "pull-request" ? "Pull request" : undefined;
  }

  async resume(version: string): Promise<void> {
    this.initialCommit = await resumeRelease(this.run, releaseVersion(version), this.remote) ?? this.initialCommit;
  }

  async initialize(sourceCommit?: string) {
    await this.checkout();
    this.initialCommit = sourceCommit || (await this.run("rev-parse", "HEAD")).trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(this.initialCommit) ||
      !await this.ancestor(this.initialCommit, "HEAD")) throw new Error("Release source differs from the checkout.");
  }

  private async checkout() {
    this.branch ||= (await this.run("symbolic-ref", `refs/remotes/${this.remote}/HEAD`)).trim()
      .slice(`refs/remotes/${this.remote}/`.length);
    await this.run("check-ref-format", "--branch", this.branch);
    const branch = (await this.run("branch", "--show-current")).trim();
    // A channel build, or a release that pushes only its tag, builds a release branch, often a detached commit CI tested; current() checks the
    // remote branch has it. Listed branches replace the default branch.
    if (this.tagOnly && this.branches) {
      this.defaultBranch ??= this.branch;
      const listed = (name: string) => this.branches!.includes(name);
      const source = branch || (this.sourceBranch && listed(this.sourceBranch) ? this.sourceBranch
        : (this.channel === undefined ? await this.detachedBranch() : undefined) ?? this.defaultBranch);
      if (!listed(source)) {
        throw new Error(`${this.tagOnly} releases run from a listed release branch (${this.branches.join(", ")}), ` +
          "or a detached commit on one.");
      }
      this.branch = source;
    } else if (this.tagOnly) {
      if (branch && branch !== this.branch) throw new Error(`${this.tagOnly} releases run from the default branch or a detached commit on it.`);
    } else if (this.branches) {
      if (!this.branches.includes(branch)) {
        throw new Error(`Release checkout must be on a listed release branch: ${this.branches.join(", ")}.`);
      }
      this.defaultBranch ??= this.branch;
      this.branch = branch;
    } else if (branch !== this.branch) throw new Error("Release checkout must be on the configured default branch.");
    await this.clean();
  }

  /** The listed branch that a detached checkout came from, also when a finished release left it at one of its own commits. */
  private async detachedBranch(): Promise<string | undefined> {
    const existing = new Set((await this.run("ls-remote", "--heads", this.remote)).split(/\r?\n/u)
      .map((line) => line.trim().split(/\s+/u)[1]));
    // Above the source are at most the release commit, and a build commit or the next version commit.
    const commits = (await this.run("rev-list", "--first-parent", "--max-count=3", "HEAD")).trim().split(/\s+/u);
    const heads: [string, string][] = [];
    for (const branch of this.branches!.filter((name) => existing.has(`refs/heads/${name}`))) {
      heads.push([branch, await branchHead(this.run, { remote: this.remote, branch })]);
    }
    for (const commit of commits) {
      const found: string[] = [];
      for (const [branch, head] of heads) if (await this.ancestor(commit, head)) found.push(branch);
      if (found.length > 1) {
        throw new Error(`The detached commit ${commits[0]} is on more than one release branch (${found.join(", ")}); check out the branch to release.`);
      }
      if (found.length) return found[0];
    }
    return undefined;
  }

  private async ancestor(commit: string, descendant: string): Promise<boolean> {
    try { await this.run("merge-base", "--is-ancestor", commit, descendant); return true; } catch (error) {
      if ((error as { code?: unknown }).code === 1) return false;
      throw error;
    }
  }

  private async remoteHead(): Promise<string> {
    await this.run("fetch", "--no-tags", this.remote, `refs/heads/${this.branch}`);
    return (await this.run("rev-parse", "FETCH_HEAD")).trim();
  }

  private async changes(): Promise<[string, string, string?][]> {
    // Git folds untracked directories, such as node_modules/ written by setup, into one entry each.
    const fields = (await this.run("status", "--porcelain=v1", "-z", "--untracked-files=normal")).split("\0");
    const entries: [string, string, string?][] = [];
    while (fields.length) {
      const field = fields.shift()!;
      if (!field) continue;
      const status = field.slice(0, 2);
      entries.push([status, field.slice(3), /[RC]/u.test(status) ? fields.shift() : undefined]);
    }
    return entries;
  }

  async clean() {
    const entries = await this.changes();
    if (!entries.length) return;
    const details = entries.slice(0, 20).map(describeChange);
    if (entries.length > 20) details.push(`  ... ${entries.length - 20} more paths`);
    // Escape glob characters and trailing spaces; a name with control characters gets no line.
    const ignores = entries.filter(([status, path]) => status === "??" && !/[\x00-\x1f\x7f]/u.test(path))
      .map(([, path]) => `  /${path.replace(/[*?[\\]/gu, "\\$&").replace(/ +$/u, (spaces) => spaces.replaceAll(" ", "\\ "))}`);
    throw new Error(`Expected a clean checkout, including the index and untracked files (${entries.length} paths):\n` +
      details.join("\n") + (ignores.length ? "\nIf setup, a build, or a hook wrote the untracked files, add these lines to .gitignore:\n" +
        ignores.join("\n") : ""));
  }

  async head(): Promise<string> {
    return (await this.run("rev-parse", "HEAD")).trim();
  }

  async current(expected: string, version?: string) {
    const remote = await this.remoteHead();
    if (remote === expected) return;
    if (this.tagOnly) {
      if (await this.ancestor(expected, remote)) return;
      // A rerun from the tagged release itself: its release commit's only parent is on the branch.
      if (version && this.tagUpdates === "commit" && await this.existingRelease(version) === expected) {
        const { source, updates, version: made } = (await placements(this.run, [expected])).get(expected)!;
        // The message of a channel build has no trailer. Any other commit without one was not made by such a release.
        if (made === version && (updates || this.channel !== undefined) && await this.ancestor(source, remote)) return;
      }
      throw new Error(`${this.tagOnly} release source ${expected} is not on the remote ${this.branch} branch.`);
    }
    const release = version ? await this.existingRelease(version) : null;
    if (release && (await this.ancestor(release, remote) ||
      (release === (await this.run("rev-parse", "HEAD")).trim() && await this.ancestor(remote, release)))) return;
    throw new Error("Remote branch advanced; inspect the release before retrying.");
  }

  /**
   * Fails unless the version is higher than every release tagged on the history of the release source, so a maintenance
   * branch can still release an older line. The source of a release that pushed only its tag stands for it. A rerun of
   * the same release passes. A channel build is compared with stable releases only, so a manual prerelease such as
   * `1.2.0-rc.1` doesn't block `1.2.0-next.N`, which sorts below it. A build of a declared channel never blocks a release.
   * A build that an earlier job chose may be lower than a stable release made since then.
   */
  async checkVersion(version: string): Promise<void> {
    releaseVersion(version);
    // `channelVersion` compared it with the releases below it. A later one does not stop it.
    if (version === this.chosen) return;
    const remote = await this.remoteTags();
    const local = (await this.run("tag", "--list", "v*")).split(/\r?\n/u).map((tag) => tag.trim());
    const tagged = [...new Set([...remote.keys(), ...local])]
      .filter((tag) => tag.startsWith("v") && valid(tag.slice(1)) === tag.slice(1) && compare(tag.slice(1), version) >= 0)
      .filter((tag) => this.channel === undefined || !isPrerelease(tag.slice(1)) || tag.slice(1) === version)
      .map((tag) => tag.slice(1)).sort((a, b) => compare(a, b));
    if (!tagged.length) return;
    // A tag only on the remote, such as one on a build commit, is fetched to find the release it belongs to.
    await fetchTags(this.run, this.remote, new Map(tagged.flatMap((other) => {
      const commit = remote.get(`v${other}`)?.commit;
      return commit ? [[`v${other}`, commit] as const] : [];
    })));
    const commits = new Map<string, string>();
    for (const other of tagged) commits.set(`v${other}`, remote.get(`v${other}`)?.commit ?? (await this.tagCommit(other))!);
    const releases = (await taggedReleases(this.run, commits)).toReversed();
    // A channel or tag-only release may be of an older commit, so it is compared with everything released on the branch since.
    const history = this.tagOnly ? await this.remoteHead() : this.initialCommit;
    for (const { version: other, commit, placement, tag } of releases) {
      if (other !== version && sourceBuild({ tag, version: other, commit, placement }, this.channels)) continue;
      if (other === version) {
        const release = await this.releaseOf(commit, other);
        if (release === this.initialCommit) return;
        const [parents, subject] = (await this.run("show", "-s", "--format=%P%n%s", release)).split("\n");
        if (this.tagUpdates === "commit" && parents.trim() === this.initialCommit && subject === `Prepare release ${version}`) return;
        if (this.tagOnly) {
          throw new Error(remote.has(`v${version}`) ? `Version ${version} is already released from another commit; choose a higher version.` :
            `Release tag v${version} is only in this checkout, at a commit that is not this release. ` +
            `Check that the version is not published, then delete the tag with git tag --delete v${version}.`);
        }
      }
      if (await this.ancestor(placement.branch, history)) {
        throw new Error(other === version ? `Version ${version} is already released on this branch; choose a higher version.` :
          `Version ${version} is not higher than ${other}, which is released on this branch.`);
      }
      // A shallow checkout cannot show that a release is not on the history.
      if ((await this.run("rev-parse", "--is-shallow-repository")).trim() === "true") {
        throw new Error(`Checking that ${version} is higher than ${other} requires full history, not a shallow checkout.`);
      }
    }
  }

  async stage(edits: () => Promise<void>) {
    // Edits kept from an earlier release must not be restored if this one cannot start.
    this.edits = undefined;
    await this.clean();
    try {
      await edits();
      await this.run("add", "--all", "--", ".");
      if (this.tagUpdates === "none") await this.unedited();
      return (await this.run("write-tree")).trim();
    } finally {
      // Kept for `restore`; an error here must not replace one of the edits.
      this.edits = await this.preparedEdits().catch(() => undefined);
    }
  }

  /** Fails when preparation changed a file, because the tag goes to the source commit. */
  private async unedited(): Promise<void> {
    const paths = (await this.run("diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD")).split("\0").filter(Boolean);
    if (!paths.length) return;
    const listed = [...paths.slice(0, 20).map((path) => `  ${JSON.stringify(path)}`), ...(paths.length > 20 ? [`  ... ${paths.length - 20} more paths`] : [])];
    throw new Error(`tagUpdates: "none" releases the source commit as it is, but preparing the release changed these files:\n${listed.join("\n")}`);
  }

  private async preparedEdits(): Promise<PreparedEdits> {
    await this.run("add", "--all", "--", ".");
    const tree = (await this.run("write-tree")).trim();
    const fields = (await this.run("diff", "--cached", "--name-status", "--no-renames", "-z", "HEAD")).split("\0");
    const files = [];
    for (let index = 0; index + 1 < fields.length; index += 2) {
      files.push({ path: fields[index + 1]!, added: fields[index] === "A" });
    }
    return { tree, files };
  }

  async restore(): Promise<readonly string[] | undefined> {
    const edits = this.edits;
    this.edits = undefined;
    if (!edits) return undefined;
    const names = async (...args: string[]) => (await this.run(...args)).split("\0").filter(Boolean);
    // A file that changed after preparation is left as it is.
    const changed = new Set(await names("diff", "--name-only", "--no-renames", "-z", edits.tree, "--"));
    // So is one that could only be put back by deleting a new file, such as a directory that became a file.
    const added = edits.files.filter((file) => file.added).map(({ path }) => path);
    // An untracked directory ends with a slash. A release file can be put back into it, but not in place of it.
    const created = [...added, ...await names("ls-files", "--others", "--directory", "-z")];
    const overlaps = (path: string) => created.some((other) =>
      other === path || other.startsWith(`${path}/`) || (!other.endsWith("/") && path.startsWith(`${other}/`)));
    const literal = (path: string) => `:(top,literal)${path}`;
    const restored = edits.files.filter(({ path, added }) => !added && !changed.has(path) && !overlaps(path));
    if (edits.files.length) await this.run("reset", "--quiet", "HEAD", "--", ...edits.files.map(({ path }) => literal(path)));
    if (restored.length) await this.run("checkout", "--quiet", "HEAD", "--", ...restored.map(({ path }) => literal(path)));
    const left = (await this.changes()).map(describeChange);
    return edits.files.length || left.length ? left : undefined;
  }

  async unchanged(tree: string) {
    if ((await this.run("write-tree")).trim() !== tree ||
      (await this.run("diff", "--name-only")).trim() ||
      (await this.run("ls-files", "--others", "--exclude-standard")).trim()) {
      throw new Error("Unexpected working-tree or index changes after trusted preparation.");
    }
  }

  async commit(message: string, tree: string) {
    await this.unchanged(tree);
    if ((await this.run("diff", "--cached", "--name-only")).trim()) await this.run("commit", "-m", message);
    this.edits = undefined;
    await this.clean();
    return (await this.run("rev-parse", "HEAD")).trim();
  }

  async commitRelease(version: string, tree: string) {
    releaseVersion(version);
    await this.unchanged(tree);
    // The release commit of these releases is only tagged, so committing or reusing it leaves the checked-out branch where it is.
    if (this.tagOnly) await this.run("switch", "--quiet", "--detach");
    const existing = await this.existingRelease(version);
    const head = (await this.run("rev-parse", "HEAD")).trim();
    if (existing) {
      if (head !== existing && !await this.ancestor(head, existing)) {
        throw new Error("Checkout advanced beyond the matching release; refusing to rewind it.");
      }
      return this.reuseCommit(existing, tree, head);
    }
    if (head !== this.initialCommit) throw new Error("Checkout advanced beyond the captured release source.");
    // A build of a channel belongs to no branch, so its commit does not say what the channel does to one.
    return this.commit(releaseCommitMessage(version, this.channel === undefined ? this.branchUpdates : "push"), tree);
  }

  async channelVersion(base: string, channel: string, requested?: string): Promise<string> {
    const builds = await channelTags(this.run, this.remote, (tag) => channelBuild(tag, channel) !== undefined);
    const unmoved = ({ tag, moved }: { readonly tag: string; readonly moved: boolean }) => {
      if (moved) throw new Error(`Release tag ${tag} points at another commit on the remote.`);
    };
    // A rerun for the same source finishes its build, whatever was released since and whatever version the branch has now.
    // A manual prerelease that is named like a build belongs to a branch, so it is not one. After a change of tagUpdates, the
    // builds of the other setting do not count, so the source gets a new one.
    const onSource = this.tagUpdates === "none";
    const made = builds.filter(({ commit, placement }) => onSource ? commit === this.initialCommit && placement.version === undefined
      : placement.updates === undefined && (placement.source === this.initialCommit || placement.release === this.initialCommit));
    const branch = made.length && !onSource ? await this.releaseBranchCommits() : new Set<string>();
    const existing = made.find(({ placement }) => !branch.has(placement.release));
    if (existing) {
      unmoved(existing);
      return existing.version;
    }
    const next = (stable: string) => {
      const numbered = builds.filter(({ tag }) => channelBuild(tag, channel)!.base === stable);
      numbered.forEach(unmoved);
      return `${stable}-${channel}.${numbered.length ? channelBuild(numbered[0]!.tag, channel)!.build + 1 : 1}`;
    };
    let stable = channelBase(base);
    if (this.branchUpdates === "none") {
      const earlier = requested === undefined ? undefined : channelBuild(`v${requested}`, channel)?.base;
      if (earlier !== undefined && next(earlier) === requested && await wasBase(this.run, stable, earlier, this.initialCommit, this)) {
        this.chosen = requested;
        return requested;
      }
      stable = await baseAfterReleases(this.run, stable, this.initialCommit, this);
      if (await this.remoteTagObject(stable)) {
        throw new Error(`v${stable} is already released from another branch; set a higher version in package.json before building on the ${channel} channel.`);
      }
    }
    return next(stable);
  }

  async channelBuilds(channel: string): Promise<string[]> {
    channelName(channel);
    const pattern = new RegExp(`^v(\\d+\\.\\d+\\.\\d+-${channel}\\.(?:0|[1-9]\\d*))$`, "u");
    // A build belongs to no branch, so a tag that belongs to one is a manual prerelease, such as v1.2.0-beta.1, also when
    // that release pushed only its tag. Any release branch counts, so a build of one line never prunes another line's.
    const branch = await this.releaseBranchCommits();
    // With tagUpdates: "none", builds are tagged on commits of the branch too.
    const onSource = this.tagUpdates === "none";
    const tags = new Map([...await this.remoteTags()].filter(([tag, { commit }]) => pattern.test(tag) && (onSource || !branch.has(commit)))
      .map(([tag, { commit }]) => [tag, commit]));
    await fetchTags(this.run, this.remote, tags);
    return (await taggedReleases(this.run, tags))
      .filter((release) => !branch.has(release.placement.branch) || (onSource && sourceBuild(release, [channel]))).map(({ version }) => version);
  }

  private async releaseBranchCommits(): Promise<Set<string>> {
    const heads = [await this.remoteHead()];
    const others = [...new Set([this.defaultBranch, ...(this.branches ?? [])])]
      .filter((name) => name !== undefined && name !== this.branch).map((name) => `refs/heads/${name}`);
    // A listed branch that was deleted, or not pushed yet, has no commits.
    const found = others.length ? (await this.run("ls-remote", "--heads", this.remote, ...others)).split(/\r?\n/u)
      .map((line) => line.trim().split("\t")).filter(([, ref]) => others.includes(ref!)) : [];
    if (found.length) {
      await this.run("fetch", "--no-tags", this.remote, ...found.map(([, ref]) => ref!));
      heads.push(...found.map(([sha]) => sha!));
    }
    return new Set((await this.run("rev-list", ...heads)).split(/\r?\n/u).map((line) => line.trim()));
  }

  /** The source of `version`: the captured commit, or its parent when the run captured the release commit itself. */
  async sourceOf(version: string): Promise<string> {
    if (this.tagUpdates === "none") return this.initialCommit;
    const [parents, subject] = (await this.run("show", "-s", "--format=%P%n%s", this.initialCommit)).split("\n");
    const parent = parents!.trim();
    if (subject?.trim() !== `Prepare release ${version}` || !parent || parent.includes(" ")) return this.initialCommit;
    return await this.existingRelease(version) === this.initialCommit ? parent : this.initialCommit;
  }

  /**
   * The day of the commit that already released `version`, in the time zone of the release. Without a release commit, it is
   * the day of the source commit, also for the first run, so that a rerun on a later day builds the same files.
   */
  async releaseDate(version: string): Promise<string | undefined> {
    const onSource = this.tagUpdates === "none";
    const release = onSource ? this.initialCommit : await this.existingRelease(version);
    if (!release) return undefined;
    const [subject, date] = (await this.run("show", "-s", "--format=%s%n%cd", "--date=format-local:%Y-%m-%d", release)).split("\n");
    return onSource || subject!.trim() === `Prepare release ${version}` ? date!.trim() : undefined;
  }

  async commitNext(version: string, tree: string, releasedVersion?: string) {
    releaseVersion(version);
    await this.unchanged(tree);
    const message = `Prepare next development iteration, ${version}`;
    const head = (await this.run("rev-parse", "HEAD")).trim();
    if (releasedVersion !== undefined) {
      const pushed = await this.releaseBranchHead(releasedVersion);
      if (pushed) await fetchRefs(this.run, this.remote, [`refs/heads/${pullRequestBranch(releasedVersion)}`]);
      // Another commit is left for the push of the branch to refuse.
      return pushed && (await this.run("show", "-s", "--format=%P%n%T%n%B", pushed)).trim() === `${head}\n${tree}\n${message}`
        ? this.reuseCommit(pushed, tree, head) : this.commit(message, tree);
    }
    const remote = await this.remoteHead();
    const next = (await this.run("rev-list", "--first-parent", "--reverse", `${head}..${remote}`)).trim().split(/\s+/u)[0];
    if (next && (await this.run("rev-list", "--parents", "-n", "1", next)).trim() === `${next} ${head}` &&
      (await this.run("log", "-1", "--format=%s", next)).trim() === message) return this.reuseCommit(next, tree, head);
    return this.commit(message, tree);
  }

  private async reuseCommit(commit: string, tree: string, head: string) {
    if ((await this.run("rev-parse", `${commit}^{tree}`)).trim() !== tree) {
      throw new Error("Existing release or development tree differs from the intended changes.");
    }
    await this.run("update-ref", "HEAD", commit, head);
    this.edits = undefined;
    await this.clean();
    return commit;
  }

  async nextIteration(releaseCommit: string, nextVersion: string): Promise<{ commit: string; tree: string } | null> {
    const head = (await this.run("rev-parse", "HEAD")).trim();
    if (head === releaseCommit) return null;
    const parents = (await this.run("rev-list", "--parents", "-n", "1", head)).trim().split(/\s+/u);
    if (parents.length !== 2 || parents[1] !== releaseCommit ||
      (await this.run("log", "-1", "--format=%s", head)).trim() !== `Prepare next development iteration, ${nextVersion}`) {
      throw new Error("Checkout advanced beyond the matching development iteration; refusing to rewind it.");
    }
    return Object.freeze({ commit: head, tree: (await this.run("rev-parse", `${head}^{tree}`)).trim() });
  }

  private async tagCommit(version: string): Promise<string | null> {
    try { return (await this.run("rev-parse", "--verify", `refs/tags/v${version}^{commit}`)).trim(); } catch (error) {
      // show-ref distinguishes a missing ref from an unreadable repository.
      try { await this.run("show-ref", "--verify", "--quiet", `refs/tags/v${version}`); } catch (missing) {
        if ((missing as { code?: unknown }).code === 1) return null;
        throw missing;
      }
      throw error;
    }
  }

  private async remoteTagObject(version: string): Promise<string | undefined> {
    const line = (await this.run("ls-remote", "--tags", this.remote, `refs/tags/v${version}`)).trim().split(/\r?\n/u)[0];
    return line?.split(/\s+/u)[0] || undefined;
  }

  private async remoteTag(version: string): Promise<string | null> {
    const entries = (await this.run("ls-remote", "--tags", this.remote,
      `refs/tags/v${version}`, `refs/tags/v${version}^{}`)).trim().split(/\r?\n/u).filter(Boolean).map((line) => line.split(/\s+/u));
    return entries.find(([, ref]) => ref.endsWith("^{}"))?.[0] || entries[0]?.[0] || null;
  }

  private async existingRelease(version: string): Promise<string | null> {
    const local = await this.tagCommit(version);
    const remote = await this.remoteTag(version);
    if (local && remote && local !== remote) throw new Error("Release tag points at another commit.");
    if (!local && remote) {
      await this.run("fetch", "--no-tags", this.remote, `refs/tags/v${version}`);
      return this.releaseOf((await this.run("rev-parse", "FETCH_HEAD^{commit}")).trim(), version);
    }
    return local && this.releaseOf(local, version);
  }

  // A tag on a build commit identifies the release commit it was built from: its only parent.
  private async releaseOf(commit: string, version: string): Promise<string> {
    const [parents, subject] = (await this.run("show", "-s", "--format=%P%n%s", commit)).split("\n");
    const parent = parents.trim().split(/\s+/u);
    return parent.length === 1 && parent[0] && subject === buildCommitMessage(version) ? parent[0] : commit;
  }

  async tag(version: string, commit?: string, notes?: string) {
    commit ||= (await this.run("rev-parse", "HEAD")).trim();
    const local = await this.tagCommit(version);
    const remote = await this.remoteTag(version);
    if ((local && local !== commit) || (remote && remote !== commit)) throw new Error("Release tag points at another commit.");
    if (local || remote) {
      const existing = await this.releaseNotes(version);
      if (notes !== undefined && existing !== notes) {
        throw new Error(existing === null ?
          `Release tag v${version} has no generated release notes; inspect it before retrying.` :
          `Release tag v${version} has other release notes; inspect it before retrying.`);
      }
      if (notes === undefined && typeof existing === "string") {
        throw new Error(`Release tag v${version} carries generated release notes, but the changelog does not generate notes.`);
      }
    }
    if (local) {
      // An annotated tag must be the very object on the remote, or its notes could differ from the pushed ones.
      if (remote && notes !== undefined && (await this.run("rev-parse", `refs/tags/v${version}`)).trim() !== await this.remoteTagObject(version)) {
        throw new Error(`Release tag v${version} differs from the remote tag; inspect it before retrying.`);
      }
      return;
    }
    if (remote) {
      // Reuse the pushed tag object rather than creating another one with a different tagger date.
      await this.run("fetch", "--no-tags", this.remote, `refs/tags/v${version}:refs/tags/v${version}`);
      return;
    }
    if (notes === undefined) {
      await this.run("tag", "--no-sign", `v${version}`, commit);
      return;
    }
    // Git keeps the message verbatim from a file, so the notes survive exactly, also when they are long.
    const directory = await mkdtemp(join(tmpdir(), "npr-tag-"));
    try {
      const message = join(directory, "message");
      await writeFile(message, `${releaseTagSubject(version)}\n\n${notes}\n`);
      await this.run("tag", "--no-sign", "--annotate", "--cleanup=verbatim", "--file", message, `v${version}`, commit);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async releaseNotes(version: string): Promise<string | null | undefined> {
    let object: string;
    if (await this.tagCommit(version)) object = `refs/tags/v${version}`;
    else if (await this.remoteTag(version)) {
      await this.run("fetch", "--no-tags", this.remote, `refs/tags/v${version}`);
      object = (await this.run("rev-parse", "FETCH_HEAD")).trim();
    } else return undefined;
    if ((await this.run("cat-file", "-t", object)).trim() !== "tag") return null;
    const tag = await this.run("cat-file", "tag", object);
    const message = tag.slice(tag.indexOf("\n\n") + 2);
    const header = `${releaseTagSubject(version)}\n\n`;
    return message.startsWith(header) && message.endsWith("\n") ? message.slice(header.length, -1) : null;
  }

  async bundle(path: string, version: string) {
    await this.run("bundle", "create", path, "HEAD", `refs/tags/v${version}`);
  }

  async verifyTag(version: string, commit: string) {
    await this.verify(null, version, commit);
  }

  async push(commit: string, version?: string, tagCommit = commit) {
    const remote = await this.remoteHead();
    const alreadyPushed = await this.ancestor(commit, remote);
    if (!alreadyPushed && !await this.ancestor(remote, commit)) throw new Error("Remote branch advanced; refusing to overwrite it.");
    const tag = version ? await this.remoteTag(version) : null;
    if (version && (await this.tagCommit(version) !== tagCommit || (tag && tag !== tagCommit))) {
      throw new Error("Release tag points at another commit.");
    }
    const refs = [
      ...(!alreadyPushed ? [`${commit}:refs/heads/${this.branch}`] : []),
      ...(version && !tag ? [`refs/tags/v${version}`] : []),
    ];
    if (refs.length) await this.run("push", ...(version ? ["--atomic"] : []), this.remote, ...refs);
    await this.verify(commit, version, tagCommit);
  }

  async pushTag(version: string, commit: string) {
    releaseVersion(version);
    const remote = await this.remoteTag(version);
    if (await this.tagCommit(version) !== commit || (remote && remote !== commit)) throw new Error("Release tag points at another commit.");
    if (!remote) {
      try {
        await this.run("push", this.remote, `refs/tags/v${version}`);
      } catch (error) {
        if (await this.remoteTag(version)) {
          throw new Error(`Release tag v${version} appeared on the remote meanwhile; another run released it. ` +
            `Serialize ${this.channel === undefined ? "" : "channel "}releases with a concurrency group, then run again.`, { cause: error });
        }
        throw error;
      }
    }
    await this.verify(null, version, commit);
  }

  private async releaseBranchHead(version: string): Promise<string | undefined> {
    const ref = `refs/heads/${pullRequestBranch(version)}`;
    return (await this.run("ls-remote", "--heads", this.remote, ref)).split(/\r?\n/u)
      .map((line) => line.trim().split(/\s+/u)).find(([, name]) => name === ref)?.[0];
  }

  async pushReleaseBranch(version: string, commit: string): Promise<void> {
    const branch = pullRequestBranch(releaseVersion(version));
    if (branch === this.branch) throw new Error(`A release from ${branch} cannot open a pull request from the same branch.`);
    const ref = `refs/heads/${branch}`;
    const existing = await this.releaseBranchHead(version);
    if (existing === commit) return;
    // A branch with only the release commit gets the next version commit.
    if (existing && existing !== (await this.run("rev-list", "--parents", "-n", "1", commit)).trim().split(/\s+/u)[1]) {
      throw new Error(`The branch ${branch} has commits that this release did not make; delete it, and run the release again to open its pull request.`);
    }
    let refused: unknown;
    // The lease only creates the branch or adds to the one just read, and never moves one that changes meanwhile.
    try { await this.run("push", `--force-with-lease=${ref}:${existing ?? ""}`, this.remote, `${commit}:${ref}`); } catch (error) { refused = error; }
    const pushed = await this.releaseBranchHead(version);
    if (pushed === commit) return;
    if (pushed) throw new Error(`The branch ${branch} changed while it was pushed; run the release again.`, { cause: refused });
    throw new Error(`The release cannot push the branch ${branch}; grant contents: write.${refused ? ` ${(refused as Error).message}` : ""}`, { cause: refused });
  }

  // Remote tag refs: the ref value (for leases) and the commit it resolves to.
  private async remoteTags(): Promise<Map<string, { ref: string; commit: string }>> {
    const tags = new Map<string, { ref: string; commit: string }>();
    for (const line of (await this.run("ls-remote", "--tags", this.remote)).split(/\r?\n/u).filter(Boolean)) {
      const [object, ref] = line.split(/\s+/u);
      const peeled = ref.endsWith("^{}");
      const name = ref.slice("refs/tags/".length, peeled ? -3 : undefined);
      const tag = tags.get(name);
      if (peeled && tag) tag.commit = object;
      else if (!peeled) tags.set(name, { ref: object, commit: tags.get(name)?.commit ?? object });
    }
    return tags;
  }

  // The highest release version tagged at a floating tag's commit within the same major (and minor) line.
  private floatingVersion(tags: Map<string, { commit: string }>, name: string, commit: string): string | null {
    const versions = [...tags].filter(([tag, { commit: tagged }]) => tagged === commit &&
      /^v\d+\.\d+\.\d+$/u.test(tag) && `${tag}.`.startsWith(`${name}.`)).map(([tag]) => tag.slice(1));
    return versions.sort(compare).at(-1) ?? null;
  }

  /** Fails for a floating tag that cannot be moved, so the release stops before anything is published. */
  async checkFloatingTags(version: string, kinds: readonly FloatingTag[]): Promise<void> {
    const tags = await this.remoteTags();
    for (const name of floatingTagNames(version, kinds)) this.floatingTarget(tags, name);
  }

  // The release version a floating tag currently points at, or null when the tag does not exist.
  private floatingTarget(tags: Map<string, { commit: string }>, name: string): string | null {
    const current = tags.get(name);
    if (!current) return null;
    const pointed = this.floatingVersion(tags, name, current.commit);
    if (!pointed) {
      throw new Error(`Floating tag ${name} points at a commit without a ${name} release tag; inspect it before moving it.`);
    }
    return pointed;
  }

  async floatingTags(version: string, commit: string, kinds: readonly FloatingTag[]): Promise<readonly string[]> {
    await this.verify(null, version, commit);
    const tags = await this.remoteTags();
    const names: string[] = [];
    const moves: string[] = [];
    for (const name of floatingTagNames(version, kinds)) {
      const current = tags.get(name);
      // Never move a floating tag backwards: a later release in its line keeps it.
      if (current && current.commit !== commit && compare(this.floatingTarget(tags, name)!, version) >= 0) continue;
      names.push(name);
      if (current?.commit !== commit) moves.push(name);
    }
    if (moves.length) {
      await this.run("push", "--atomic", ...moves.map((name) => `--force-with-lease=refs/tags/${name}:${tags.get(name)?.ref ?? ""}`),
        this.remote, ...moves.map((name) => `${commit}:refs/tags/${name}`));
    }
    const pushed = await this.remoteTags();
    for (const name of names) {
      if (pushed.get(name)?.commit !== commit) throw new Error(`Remote ref mismatch: refs/tags/${name}`);
    }
    return Object.freeze(names);
  }

  async verifyFloatingTags(version: string, names: readonly string[]): Promise<void> {
    numericVersion(version);
    const tags = await this.remoteTags();
    for (const name of names) {
      if (typeof name !== "string" || !/^v\d+(?:\.\d+)?$/u.test(name) || !`${version}.`.startsWith(`${name.slice(1)}.`)) {
        throw new Error("Invalid retained floating tag.");
      }
      const current = tags.get(name);
      const pointed = current && this.floatingVersion(tags, name, current.commit);
      if (!pointed || compare(pointed, version) < 0) throw new Error(`Remote ref mismatch: refs/tags/${name}`);
    }
  }

  async verify(commit: string | null, version?: string, tagCommit = commit) {
    if (commit && !await this.ancestor(commit, await this.remoteHead())) throw new Error(`Remote ref mismatch: refs/heads/${this.branch}`);
    if (version && await this.remoteTag(version) !== tagCommit) throw new Error(`Remote ref mismatch: refs/tags/v${version}`);
  }
}
