import { readFile, writeFile, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { inc, rcompare, valid } from "semver";
import { isPrerelease, releaseVersion, knownOptions } from "./command.js";
import { datedSection, releaseChangelog, nextChangelog, changelogTemplate, meaningfulNotes } from "./changelog.js";
import { previousRelease } from "./branch-updates.js";
import type { ChangelogTemplate } from "./changelog.js";
import { matchingPublication } from "./package.js";
import { semanticPlan } from "./semantic.js";
import type {
  Artifact, ArtifactContext, Changelog, ChangelogFormat, Command, HookContext, Log, PackageManifest, PackagePublisher, PullRequest, PullRequestHost,
  RegistryVerifier, ReleaseNotesSource, ReleaseHost, ReleaseIdentity, ReleaseState, ReleaseStore,
  ReleaseValidator, ValidationHooks, Verification, VerificationOptions, VersionPolicy, DevelopmentPolicy,
} from "./contracts.js";

export function verificationOptions(options: Partial<VerificationOptions> = {}): VerificationOptions {
  const { attempts = 60, delay = 10_000 } = options;
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 60 ||
    !Number.isInteger(delay) || delay < 0 || delay > 60_000) throw new Error("Invalid bounded verification options.");
  return Object.freeze({ attempts, delay });
}

/** The archives a release state retains, reading the single archive of earlier releases as a list of one. */
export function releaseArtifacts(state: ReleaseState): readonly Artifact[] {
  if (state.artifacts !== undefined) {
    if (!Array.isArray(state.artifacts) || state.artifacts.some((artifact) => !artifact || typeof artifact !== "object")) {
      throw new Error("Invalid retained archives.");
    }
    return state.artifacts;
  }
  return state.artifact ? [state.artifact] : [];
}

/** Whether an archive is an npm package, which the publisher publishes. */
export function packageArchive(artifact: Artifact): boolean {
  return artifact.filename.endsWith(".tgz");
}

export function snapshot<State extends ReleaseState>(state: State): Readonly<State> {
  const artifacts = releaseArtifacts(state);
  const current = Object.fromEntries(Object.entries(state).filter(([key]) => key !== "artifact")) as State;
  return Object.freeze({
    ...current,
    verificationOptions: Object.freeze({ ...state.verificationOptions }),
    ...(state.artifacts !== undefined || state.artifact ? { artifacts: Object.freeze(artifacts.map((item) => Object.freeze({ ...item }))) } : {}),
    ...(state.floatingTags ? { floatingTags: Object.freeze([...state.floatingTags]) } : {}),
    ...(state.assets ? { assets: Object.freeze(state.assets.map((asset) => Object.freeze({ ...asset }))) } : {}),
    ...(state.sbom ? { sbom: Object.freeze({ ...state.sbom }) } : {}),
    ...(state.semantic ? { semantic: semanticPlan(state.semantic) } : {}),
    ...(state.attestation ? { attestation: Object.freeze({
      ...state.attestation, ...(state.attestation.sbom ? { sbom: Object.freeze({ ...state.attestation.sbom }) } : {}),
      subjects: Object.freeze(state.attestation.subjects.map((subject) => Object.freeze({ ...subject }))),
    }) } : {}),
  });
}

export class NumericPatchVersions implements VersionPolicy {
  select(current: string, requested?: string) {
    const version = releaseVersion(requested?.trim() || current);
    if (!valid(version)) throw new Error("Invalid semantic version.");
    return Object.freeze({ version });
  }
}

export class PatchDevelopment implements DevelopmentPolicy {
  /** The next patch, or after a prerelease such as `1.2.0-rc.1`, the next prerelease, `1.2.0-rc.2`. */
  next(version: string): string {
    const nextVersion = valid(version) && inc(version, isPrerelease(version) ? "prerelease" : "patch");
    if (!nextVersion) throw new Error("Cannot increment the selected version.");
    return nextVersion;
  }
}

export abstract class MarkdownChangelog implements Changelog {
  abstract readonly format: ChangelogFormat;
  constructor(readonly path = "CHANGELOG.md", protected readonly template: ChangelogTemplate = {}) {}

  async release(identity: { version: string; date: string; cwd?: string }): Promise<string> {
    const path = resolve(identity.cwd || ".", this.path);
    const updated = releaseChangelog(await readFile(path, "utf8"), { ...identity, ...this.template, format: this.format });
    await writeFile(path, updated.source);
    return updated.notes;
  }

  async checkDated({ version, cwd }: { version: string; cwd?: string }): Promise<void> {
    if (!datedSection(await readFile(resolve(cwd || ".", this.path), "utf8"), { version, format: this.format })) {
      throw new Error(`${this.path} has no dated section for ${version}, and a tag-only release does not date it on the branch. ` +
        "Date it in a pull request first.");
    }
  }

  async next(identity: { version: string; releasedVersion: string; cwd?: string }): Promise<void> {
    const path = resolve(identity.cwd || ".", this.path);
    await writeFile(path, nextChangelog(await readFile(path, "utf8"), { ...identity, ...this.template, format: this.format }));
  }
}

export class KeepAChangelog extends MarkdownChangelog {
  readonly format = "keep-a-changelog";
  constructor(path = "CHANGELOG.md", template: ChangelogTemplate = {}) {
    knownOptions("KeepAChangelog", template, ["placeholder", "sections"]);
    super(path, changelogTemplate("keep-a-changelog", template));
  }
}

export class IntrideaChangelog extends MarkdownChangelog {
  readonly format = "intridea";
  constructor(path = "CHANGELOG.md", template: { readonly placeholder?: string } = {}) {
    knownOptions("IntrideaChangelog", template, ["placeholder", "sections"]);
    super(path, changelogTemplate("intridea", template));
  }
}

/** The GitHub owner/repository of an HTTPS `repository` URL in a package manifest. */
export function githubRepository(manifest: Pick<PackageManifest, "repository">): string | undefined {
  return manifest.repository?.url?.replace(/^git\+/u, "").match(
    /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/u,
  )?.[1];
}

/** A successful `gh api --include` response body, or an error naming the request. */
function apiBody(output: string, request: string): string {
  const response = /^HTTP\/[\d.]+ 200[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n([\s\S]*)$/u.exec(output);
  if (!response) throw new Error(`Invalid ${request} response.`);
  return response[1];
}

interface GitHubPullRequest {
  readonly html_url?: unknown;
  readonly state?: unknown;
  readonly merged_at?: unknown;
  readonly merge_commit_sha?: unknown;
  readonly base?: { readonly ref?: unknown };
  readonly head?: { readonly ref?: unknown; readonly repo?: { readonly full_name?: string } | null };
}

const RELEASE_ENTRY = /^\* Release \d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)? by @\S+ in (https:\/\/\S+)$/u;

/** Leaves the pull requests of earlier releases out of GitHub's generated notes, with the headings that they leave empty. */
function withoutReleasePullRequests(body: string): string {
  const lines = body.split(/\r?\n/u);
  const urls = lines.flatMap((line) => RELEASE_ENTRY.exec(line.trim())?.[1] ?? []);
  if (!urls.length) return body;
  const kept = lines.filter((line) => !(line.startsWith("* ") && urls.some((url) => line.trimEnd().endsWith(` ${url}`))));
  const level = (line: string) => /^(#+) /u.exec(line)?.[1]!.length;
  for (let index = kept.length - 1; index >= 0; index--) {
    const heading = level(kept[index]!);
    if (heading === undefined) continue;
    let end = index + 1;
    while (end < kept.length && !kept[end]!.trim()) end++;
    const next = kept[end];
    if (next === undefined || next.startsWith("**Full Changelog**") || (level(next) ?? Infinity) <= heading) kept.splice(index, end - index);
  }
  return kept.join("\n");
}

/** Whether GitHub's generated notes say more than the comparison link it always appends. */
function generatedNotesContent(body: string): boolean {
  return meaningfulNotes(body.split(/\r?\n/u).filter((line) => !line.trimStart().startsWith("**Full Changelog**")).join("\n"));
}

/**
 * GitHub's generated release notes, which summarize merged pull requests and contributors, instead of a changelog file.
 * Never reads or writes a changelog. Supported only by numeric releases.
 */
export class GitHubReleaseNotes implements Changelog {
  /** The GitHub owner/repository; read from the package `repository` URL when omitted. */
  readonly repository?: string;

  constructor(options: { readonly repository?: string } = {}) {
    if (typeof options === "string") throw new Error("GitHubReleaseNotes never reads or writes a changelog file; it takes no path.");
    if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("Expected GitHubReleaseNotes options.");
    for (const option of Object.keys(options)) {
      if (option === "placeholder" || option === "sections") {
        throw new Error("GitHubReleaseNotes does not accept handwritten changelog templates such as placeholder or sections.");
      }
      if (option !== "repository") throw new Error(`Unsupported GitHubReleaseNotes option: ${option}.`);
    }
    if (options.repository !== undefined && (typeof options.repository !== "string" ||
      !/^[\w.-]+\/[\w.-]+$/u.test(options.repository))) throw new Error("Configure a GitHub owner/repository.");
    this.repository = options.repository;
    Object.freeze(this);
  }

  /** Asks GitHub to generate notes for the source, starting at the highest stable release it follows. */
  async generate({ cwd, commit, version, remote, run }: ReleaseNotesSource): Promise<string> {
    releaseVersion(version);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit)) throw new Error("GitHub release notes require a captured commit SHA.");
    const repository = this.repository ??
      githubRepository(JSON.parse(await readFile(resolve(cwd, "package.json"), "utf8")));
    if (!repository) throw new Error("GitHub release notes require a GitHub repository; set an HTTPS GitHub repository URL.");
    const git = (...args: string[]) => run("git", args, { cwd });
    if ((await git("rev-parse", "--is-shallow-repository")).trim() === "true") {
      throw new Error("GitHub release notes require full history and tags, not a shallow checkout.");
    }
    const previous = (await previousRelease(git, commit, { remote, below: version }))?.tag;
    const output = await run("gh", ["api", "--include", "--method", "POST", `repos/${repository}/releases/generate-notes`,
      "-f", `tag_name=v${version}`, "-f", `target_commitish=${commit}`,
      ...(previous ? ["-f", `previous_tag_name=${previous}`] : [])], { cwd });
    const generated = JSON.parse(apiBody(output, "GitHub release notes"));
    if (!generated || typeof generated !== "object" || typeof generated.body !== "string") {
      throw new Error("Invalid GitHub release notes response.");
    }
    const notes = withoutReleasePullRequests(generated.body);
    if (!generatedNotesContent(notes)) throw new Error("GitHub generated empty release notes.");
    return notes;
  }

  /** Returns the generated notes unchanged, without touching any file. */
  async release({ notes }: { readonly notes?: string }): Promise<string> {
    if (typeof notes !== "string" || !generatedNotesContent(notes)) throw new Error("GitHub release notes were not generated.");
    return notes;
  }

  async next(): Promise<void> {}
}

/** Finds and opens the pull requests of releases with the GitHub CLI. */
export class GitHubPullRequests implements PullRequestHost {
  constructor(readonly run: Command, readonly repository: string) {
    if (!/^[\w.-]+\/[\w.-]+$/u.test(repository)) throw new Error("Configure a GitHub owner/repository.");
  }

  private async api(...args: string[]): Promise<unknown> {
    const output = await this.run("gh", ["api", "-H", "X-GitHub-Api-Version: 2022-11-28", ...args]);
    try { return JSON.parse(output); } catch { throw new Error("Invalid GitHub pull request response."); }
  }

  async find(branch: string): Promise<readonly PullRequest[]> {
    const [owner] = this.repository.split("/");
    const found = await this.api(`repos/${this.repository}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&sort=created&direction=desc&per_page=100`);
    if (!Array.isArray(found)) throw new Error("Invalid GitHub pull request response.");
    return (found as GitHubPullRequest[])
      // A fork of the same owner, or one that was deleted, never stands for the repository.
      .filter(({ head }) => head?.ref === branch && head.repo?.full_name?.toLowerCase() === this.repository.toLowerCase())
      .map((request) => ({
        url: this.url(request), base: String(request.base?.ref), state: request.merged_at ? "merged" : request.state === "open" ? "open" : "closed",
        // An open pull request has a test merge here, which is on no branch.
        ...(request.merged_at && typeof request.merge_commit_sha === "string" ? { mergeCommit: request.merge_commit_sha } : {}),
      }));
  }

  async open({ branch, base, title, body }: Parameters<PullRequestHost["open"]>[0]): Promise<string> {
    let created: unknown;
    try {
      created = await this.api("--method", "POST", `repos/${this.repository}/pulls`,
        "-f", `title=${title}`, "-f", `head=${branch}`, "-f", `base=${base}`, "-f", `body=${body}`);
    } catch (error) {
      const { message, stdout = "" } = error as Error & { stdout?: unknown };
      const reason = `${message}${String(stdout)}`;
      const hint = /not permitted to create/iu.test(reason) ? "Allow GitHub Actions to create pull requests in the Actions settings of the repository."
        : /Resource not accessible/iu.test(reason) ? "Grant pull-requests: write to the release job." : undefined;
      if (hint === undefined) throw error;
      throw new Error(`GitHub refused the pull request. ${hint}`, { cause: error });
    }
    return this.url(created as GitHubPullRequest);
  }

  private url(request: GitHubPullRequest | null): string {
    if (typeof request?.html_url !== "string" || !request.html_url.startsWith("https://")) throw new Error("Invalid GitHub pull request response.");
    return request.html_url;
  }
}

export class GitHubReleaseHost implements ReleaseHost {
  /** Whether the release is marked latest: `false` keeps the current latest release, and GitHub decides when omitted. */
  readonly latest?: boolean;

  constructor(readonly run: Command, readonly repository: string, options: { latest?: boolean } = {}) {
    knownOptions("GitHubReleaseHost", options, ["latest"]);
    const { latest } = options;
    if (!/^[\w.-]+\/[\w.-]+$/u.test(repository)) throw new Error("Configure a GitHub owner/repository.");
    if (latest !== undefined && typeof latest !== "boolean") throw new Error("latest must be true or false.");
    this.latest = latest;
  }

  async create(release: ReleaseIdentity, { archive, notes }: { archive: string; notes: string }) {
    // A prerelease is marked as one and never replaces the latest release.
    const prerelease = isPrerelease(release.version);
    const body = (await readFile(notes, "utf8")).replaceAll("\r\n", "\n").trimEnd();
    const digest = "sha256:" + createHash("sha256").update(await readFile(archive)).digest("hex");
    const name = basename(archive);
    const inspect = async () => {
      const metadata = await this.metadata(release.version);
      if (!metadata) return null;
      if (metadata.tag_name !== `v${release.version}` || metadata.name !== release.version ||
        typeof metadata.body !== "string" || metadata.body.replaceAll("\r\n", "\n").trimEnd() !== body ||
        metadata.draft !== false || metadata.prerelease !== prerelease || !Array.isArray(metadata.assets)) {
        throw new Error("Hosted release metadata differs; refusing to overwrite it.");
      }
      const assets = metadata.assets.filter((asset) => asset.name === name);
      if (assets.length > 1 || (assets.length === 1 && await this.assetDigest(assets[0]) !== digest)) {
        throw new Error("Hosted release asset checksum differs or is unavailable.");
      }
      return assets.length === 1;
    };
    const existing = await inspect();
    if (existing === true) return;
    const args = existing === null
      ? ["release", "create", `v${release.version}`, archive, "--repo", this.repository,
        "--verify-tag", "--title", release.version, "--notes-file", notes,
        ...(prerelease ? ["--prerelease", "--latest=false"] : this.latest === undefined ? [] : [`--latest=${this.latest}`])]
      : ["release", "upload", `v${release.version}`, archive, "--repo", this.repository];
    for (let attempt = 1; ; attempt++) {
      try {
        await this.run("gh", args);
        break;
      } catch (error) {
        // GitHub can take a moment to see a tag that was just pushed; --verify-tag then fails before creating anything.
        if (attempt < 6 && String((error as Error).message).includes("aborting due to --verify-tag flag")) {
          await new Promise((resolve) => globalThis.setTimeout(resolve, 5_000));
          continue;
        }
        if (await inspect() === true) return;
        throw error;
      }
    }
    if (await inspect() !== true) throw new Error("Hosted release output could not be verified.");
  }

  /**
   * Deletes the GitHub prereleases of channel `builds` beyond the newest `keep`, with their tags, never the `current`
   * version or the highest build of a base version, which numbers its next one, such as that of a maintenance branch.
   * Builds are ordered by version, so `1.3.0-next.1` is newer than `1.2.0-next.9`. Drafts, releases that aren't
   * prereleases, and tags that aren't builds are left alone. Returns the deleted tags, newest first.
   */
  async prune({ builds, keep, current }: { readonly builds: readonly string[]; readonly keep: number; readonly current: string }): Promise<string[]> {
    if (!Number.isSafeInteger(keep) || keep < 1) throw new Error("Channel keep must be a positive integer.");
    const confirmed = new Set(builds.filter((version) => valid(version) !== null));
    const output = await this.run("gh", ["api", "--paginate", `repos/${this.repository}/releases?per_page=100`,
      "--jq", ".[] | select(.prerelease and (.draft | not)) | .tag_name"]);
    const hosted = [...new Set(output.split(/\r?\n/u).map((line) => line.trim().slice(1))
      .filter((version) => confirmed.has(version)))].sort(rcompare);
    const base = (version: string) => version.slice(0, version.indexOf("-"));
    const highest = new Set(hosted.filter((version, index) => hosted.findIndex((other) => base(other) === base(version)) === index));
    const stale = hosted.slice(keep).filter((version) => version !== current && !highest.has(version));
    for (const version of stale) {
      await this.run("gh", ["release", "delete", `v${version}`, "--repo", this.repository, "--cleanup-tag", "--yes"]);
    }
    return stale.map((version) => `v${version}`);
  }

  private async assetDigest(asset: HostedMetadata["assets"][number]): Promise<string> {
    if (typeof asset.digest === "string" && /^sha256:[0-9a-f]{64}$/u.test(asset.digest)) return asset.digest;
    if (!Number.isSafeInteger(asset.id) || asset.id! <= 0) {
      throw new Error("Hosted release asset checksum differs or is unavailable: expected a positive download ID.");
    }
    const directory = await mkdtemp(join(tmpdir(), "npr-github-asset-"));
    try {
      const output = join(directory, "asset");
      await this.run("gh", ["api", `repos/${this.repository}/releases/assets/${asset.id}`,
        "--header", "Accept: application/octet-stream"], { output });
      return "sha256:" + createHash("sha256").update(await readFile(output)).digest("hex");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async metadata(version: string): Promise<HostedMetadata | null> {
    let output: string;
    try {
      output = await this.run("gh", ["api", "--include", `repos/${this.repository}/releases/tags/v${version}`]);
    } catch (error) {
      if (/^HTTP\/[\d.]+ 404\b/u.test((error as { stdout?: string }).stdout || "")) return null;
      throw error;
    }
    const metadata = JSON.parse(apiBody(output, "hosted release"));
    if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) throw new Error("Invalid hosted release metadata.");
    return metadata;
  }
}

interface HostedMetadata {
  tag_name: string;
  name: string;
  body: string;
  draft: boolean;
  prerelease: boolean;
  assets: { name: string; digest?: string; id?: number }[];
}

export class HookValidator implements ReleaseValidator {
  constructor(readonly hooks: ValidationHooks = {}) {
    // Only an object literal is a list of settings; an instance that implements the hooks may hold other fields.
    if (Object.getPrototypeOf(hooks) === Object.prototype) knownOptions("HookValidator", hooks, ["validate", "validateArtifact"]);
  }

  async validate(context: HookContext): Promise<void> {
    if (this.hooks.validate) return this.hooks.validate(context);
    // A project's tests and lint take as long as they take. The job's own time limit still applies.
    await context.run("npm", ["test"], { timeout: 0 });
    await context.run("npm", ["run", "lint"], { timeout: 0 });
  }

  async artifact(context: ArtifactContext): Promise<void> {
    await this.hooks.validateArtifact?.(context);
  }
}

export class DirectoryReleaseStore implements ReleaseStore {
  constructor(readonly directory: string) {}

  async initialize(state: ReleaseState): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    await this.save(state);
  }

  async read(): Promise<ReleaseState> {
    const state: ReleaseState = JSON.parse(await readFile(join(this.directory, "release.json"), "utf8"));
    return snapshot(state);
  }

  async save(state: ReleaseState): Promise<void> {
    await writeFile(join(this.directory, "release.json.tmp"), JSON.stringify(state, null, 2) + "\n");
    await rename(join(this.directory, "release.json.tmp"), join(this.directory, "release.json"));
  }
}

export class RegistryVisibility implements RegistryVerifier {
  readonly options: VerificationOptions;
  constructor(readonly publisher: PackagePublisher, options: Partial<VerificationOptions> = {}) {
    knownOptions("RegistryVisibility", options, ["attempts", "delay"]);
    this.options = verificationOptions(options);
  }

  async verify(state: ReleaseIdentity & { readonly artifact: Artifact },
    options: VerificationOptions, log: Log): Promise<Verification> {
    const { attempts, delay } = verificationOptions(options);
    for (let attempt = 0; attempt < attempts; attempt++) {
      const metadata = await this.publisher.view(state.name, state.version);
      if (metadata) {
        matchingPublication(metadata, state.artifact);
        return "verified";
      }
      if (attempt + 1 < attempts) {
        log(`[npr] waiting for registry visibility (${attempt + 1}/${attempts})`);
        await setTimeout(delay);
      }
    }
    return "not-visible";
  }
}
