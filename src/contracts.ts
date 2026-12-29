import type { ExecutionContext, ExecutionProvider } from "./execution.js";
import type { WorkflowObserver } from "./workflow.js";
import type { SemanticPlan } from "./semantic.js";
import type { LifecycleHooks, LifecycleHookFailure } from "./lifecycle.js";
import type { ReleaseAssetFile, ReleaseAssets } from "./assets.js";
import type { GeneratedSbom, ReleaseSbom } from "./sbom.js";
import type { Download } from "./download.js";
import type { AttestationKind, ReleaseAttestation } from "./attestation.js";
import type { Channel } from "./channel.js";
import type { ContainerTarget, ContainerPublisher } from "./container.js";

export type Environment = Readonly<Record<string, string | undefined>>;

export interface CommandOptions {
  cwd?: string;
  env?: Environment;
  timeout?: number;
  output?: string;
}

export type Command = (program: string, args: string[], options?: CommandOptions) => Promise<string>;
export type Log = (message: string) => void;
export interface ReleaseIdentity { readonly name: string; readonly version: string }
export interface Artifact {
  readonly filename: string;
  readonly integrity: string;
  readonly shasum: string;
  /** The package of the archive, when it differs from the release name, as in a `workspaces` release. */
  readonly name?: string;
  /** Commit the release tag points at instead of the release commit, when the shipped artifact is a Git commit. */
  readonly commit?: string;
}
export interface PackageManifest extends ReleaseIdentity {
  repository?: { url?: string };
  private?: boolean;
  workspaces?: unknown;
  publishConfig?: { directory?: string; registry?: string; tag?: string };
}
export interface Lockfile {
  name: string;
  version: string;
  packages?: Record<string, { name?: string; version: string }>;
}
export interface RegistryMetadata extends ReleaseIdentity {
  readonly dist?: { readonly integrity?: string; readonly shasum?: string };
}
export interface VerificationOptions { readonly attempts: number; readonly delay: number }
export type Verification = "verified" | "not-visible";
export interface ReleaseState extends ReleaseIdentity {
  readonly semantic?: SemanticPlan;
  readonly previousVersion: string;
  /** The next development version, absent when the release has no development policy. */
  readonly nextVersion?: string;
  readonly date: string;
  readonly timezone: string;
  readonly branch: string;
  readonly remote: string;
  readonly initialCommit: string;
  readonly verificationOptions: VerificationOptions;
  readonly registry?: false;
  /** What the release does to its branch, absent for `push`. */
  readonly branchUpdates?: BranchUpdates;
  /** Set to `none` when the tag is on the source commit, absent for `commit`. */
  readonly tagUpdates?: "none";
  /** The pre-release channel of a channel release, which is tagged but never committed to a branch. */
  readonly channel?: string;
  readonly phase: string;
  readonly activeStep?: string;
  readonly preparedTree?: string;
  readonly releaseCommit?: string;
  /** Archives built by the projects, in project order. */
  readonly artifacts?: readonly Artifact[];
  /** The single archive retained by releases before projects, read as `artifacts: [artifact]`. */
  readonly artifact?: Artifact;
  /** Release assets retained in `assets/` of the artifacts directory, ending with their inventory. */
  readonly assets?: readonly ReleaseAssetFile[];
  /** The SBOM of the release, retained in `assets/` with the release assets, or in `sbom/` without any. */
  readonly sbom?: ReleaseSbom;
  /** The container repositories and index digests this release publishes, recorded before publication. */
  readonly containers?: readonly PublishedContainer[];
  readonly nextCommit?: string;
  /** The URL of the pull request that brings the release to its branch, with `branchUpdates: "pull-request"`. */
  readonly pullRequest?: string;
  readonly floatingTags?: readonly string[];
  /** The attestations of the released files and images, created before publication when the workflow attests. */
  readonly attestation?: ReleaseAttestation;
  readonly verification?: Verification | "failed";
  readonly error?: string;
  readonly failedStep?: string;
  readonly failedHook?: LifecycleHookFailure;
}
export interface HookContext {
  readonly execution: ExecutionContext;
  readonly cwd: string;
  readonly version: string;
  readonly releasedVersion: string;
  readonly previousVersion: string;
  readonly date: string;
  readonly phase: string;
  readonly run: Command;
}
export interface ArtifactContext extends HookContext {
  readonly archive: string;
  readonly consumer: string;
}
/** A floating tag moved to each release: `major` is `vX`, `minor` is `vX.Y`. */
export type FloatingTag = "major" | "minor";
export type ChangelogFormat = "intridea" | "keep-a-changelog";
/**
 * What a release does to its branch: `push` commits the release and the next development version to it, `pull-request`
 * pushes only the release tag and opens a pull request with those commits, and `none` leaves the branch alone, so that only
 * the release tag points at the release commit.
 */
export type BranchUpdates = "push" | "pull-request" | "none";
/** Where a release puts its tag: on a commit with the released version, `commit`, or on the source commit itself, `none`. */
export type TagUpdates = "commit" | "none";
export interface Configuration extends Partial<ReleaseServices> {
  readonly hooks?: LifecycleHooks;
  readonly observer?: WorkflowObserver;
  readonly provider?: ExecutionProvider;
  /** The branch releases run from; the Actions default branch or the remote HEAD when omitted. */
  readonly defaultBranch?: string;
  /** Exact names of the branches a release may run from, replacing the default branch. */
  readonly branches?: readonly string[];
  /** What a release does to its branch; `push` when omitted. */
  readonly branchUpdates?: BranchUpdates;
  /**
   * `commit`, the default, tags a commit that has the released version, or `none` tags the source commit as it is, which
   * needs `branchUpdates: "none"`. A build then gets the version from `NPR_RELEASE_VERSION`.
   */
  readonly tagUpdates?: TagUpdates;
  /** The npm dist-tag for a release from a listed branch other than the default; `release-BRANCH` when omitted. */
  readonly distTag?: string;
  /** The npm dist-tag for a prerelease version such as `1.2.0-rc.1`, on any branch; `next` when omitted, never `latest`. */
  readonly prereleaseDistTag?: string;
  /**
   * Pre-release channels by name, such as `{ next: new Channel() }`. The version `next` then releases a build such as
   * `1.2.0-next.14` before `1.2.0`, tagged but never committed to a branch.
   */
  readonly channels?: Readonly<Record<string, Channel>>;
  readonly remote?: string;
  readonly timezone?: string;
  readonly versionReferences?: Readonly<Record<string, readonly RegExp[]>>;
  readonly releaseReferences?: Readonly<Record<string, readonly RegExp[]>>;
  readonly floatingTags?: readonly FloatingTag[];
  /** Project-built files attached to the GitHub Release next to the project archives. */
  readonly assets?: ReleaseAssets;
  /**
   * The software bill of materials (SBOM) that is attached to the GitHub Release: the repository-relative path of one that
   * the project builds, such as `build/release.spdx.json` in SPDX 2 JSON, or CycloneDX JSON with a serial number, or
   * `{ generate: "cyclonedx" }` to generate one with `npm sbom`, which also lists the images in `containers`
   * and what your CycloneDX files in `include` list.
   */
  readonly sbom?: string | GeneratedSbom;
  /** Container repositories that receive the images among the release assets; needs `assets` and a release host. */
  readonly containers?: readonly ContainerTarget[];
  /** Files downloaded after the release commit, before the package command and the project archives. */
  readonly download?: readonly Download[];
  /**
   * Globs of npm package files that the build writes instead of Git, such as `dist/**`. Every other packed file must
   * match Git at the release commit byte for byte; files under `download` directories are always allowed.
   */
  readonly generatedFiles?: readonly string[];
  /** The author and committer name of release commits and tags, instead of the one in the Git configuration. */
  readonly gitUserName?: string;
  /** The author and committer email of release commits and tags, instead of the one in the Git configuration. */
  readonly gitUserEmail?: string;
  /** A program and its arguments to run in the repository root after a release succeeds. */
  readonly successCommand?: readonly string[];
  /** A program and its arguments to run in the repository root after a release fails. */
  readonly failureCommand?: readonly string[];
  readonly prepare?: (context: HookContext) => Promise<void>;
  readonly next?: (context: HookContext) => Promise<void>;
}
export interface ValidationHooks {
  readonly validate?: (context: HookContext) => Promise<void>;
  readonly validateArtifact?: (context: ArtifactContext) => Promise<void>;
}
export interface ReleaseOptions {
  readonly provider?: ExecutionProvider;
  readonly observer?: WorkflowObserver;
  readonly cwd?: string;
  /** A release version such as `1.2.0` or `1.2.0-rc.1`, or the name of a declared channel such as `next`. */
  readonly version?: string;
  /** Where the preserved artifacts are. */
  readonly artifactDirectory?: string;
  readonly run?: Command;
  readonly log?: Log;
  readonly env?: Environment;
}

export interface ReleaseRepository {
  readonly branch: string;
  /** The default branch, set when the release branch was selected from a list of branches. */
  readonly defaultBranch?: string;
  readonly remote: string;
  /**
   * What releases do to the branch, `push` when omitted. A repository that implements another setting names it here and
   * implements `pushTag`, and for `pull-request` also `pushReleaseBranch`.
   */
  readonly branchUpdates?: BranchUpdates;
  /** What the repository tags; it must match the configuration. Absent for `commit`. */
  readonly tagUpdates?: TagUpdates;
  /** The declared channels, whose builds never count as releases of a branch. */
  readonly channels?: readonly string[];
  readonly initialCommit: string;
  initialize(sourceCommit?: string): Promise<void>;
  /** Moves the checkout back to the source of a pushed release of `version` that the branch moved past, to finish it. */
  resume?(version: string): Promise<void>;
  clean(): Promise<void>;
  /** The commit that is checked out. Optional; without it, a commit that a hook or command makes during the release is not refused. */
  head?(): Promise<string>;
  current(expected: string, version?: string): Promise<void>;
  /**
   * The source of `version`, whose committer time sets `SOURCE_DATE_EPOCH`: the captured commit, or its parent when a
   * rerun captured the release commit.
   */
  sourceOf?(version: string): Promise<string>;
  /** The day, as `YYYY-MM-DD`, of the commit that already released `version`, so that a rerun prepares the same files. */
  releaseDate?(version: string): Promise<string | undefined>;
  /** Fails for a version that is not higher than the releases on the branch's history; reruns of a release pass. */
  checkVersion?(version: string): Promise<void>;
  stage(edits: () => Promise<void>): Promise<string>;
  /**
   * Puts back the files that the last `stage` edited and that are not committed, leaving new files and other changes.
   * Returns a line for each change left, or `undefined` when there was nothing to restore. Optional; without it, a
   * release that fails before its commit leaves its edits.
   */
  restore?(): Promise<readonly string[] | undefined>;
  unchanged(tree: string): Promise<void>;
  commit(message: string, tree: string): Promise<string>;
  commitRelease(version: string, tree: string): Promise<string>;
  /** Commits the next development version. With `releasedVersion`, reuses the same commit from the branch of its pull request. */
  commitNext(version: string, tree: string, releasedVersion?: string): Promise<string>;
  nextIteration(releaseCommit: string, nextVersion: string): Promise<{ readonly commit: string; readonly tree: string } | null>;
  /** Tag the release; with generated `notes`, an annotated tag whose message carries them, so reruns reuse them. */
  tag(version: string, commit?: string, notes?: string): Promise<void>;
  /**
   * The notes in an existing release tag's message: `undefined` when there is no tag, `null` when the tag carries none.
   * Optional; without it, a new invocation generates notes again.
   */
  releaseNotes?(version: string): Promise<string | null | undefined>;
  bundle(path: string, version: string): Promise<void>;
  push(commit: string, version?: string, tagCommit?: string): Promise<void>;
  /**
   * The version of a channel release of the initial commit: an existing tag of the channel built from it, so reruns reuse
   * it, or one more than the highest build number of `BASE-CHANNEL.N`. `BASE` is the version on the branch. With
   * `branchUpdates: "none"`, it is the next patch after the highest stable release of the branch, unless `base` is higher, and a commit without the changes of that release fails.
   * `requested` is an exact version that an earlier job chose. A stable release made since then changes the version with
   * `branchUpdates: "none"`, so an earlier choice is returned as it is. Any other version than `requested` fails the release. Required for pre-release channels.
   */
  channelVersion?(base: string, channel: string, requested?: string): Promise<string>;
  /**
   * The versions of the channel's builds on the remote: `BASE-CHANNEL.N` tags whose commit the remote branch doesn't
   * contain, so manual prereleases on the branch never count. With `tagUpdates: "none"`, the branch contains the commits of builds too. Required for a channel with `keep`.
   */
  channelBuilds?(channel: string): Promise<readonly string[]>;
  /** Pushes only the release tag, for a channel build or a release that does not push its branch, failing when the tag appeared on the remote meanwhile. */
  pushTag?(version: string, commit: string): Promise<void>;
  /** Creates the branch of the release's pull request at `commit`; never moves one that has other commits. */
  pushReleaseBranch?(version: string, commit: string): Promise<void>;
  verifyTag(version: string, commit: string): Promise<void>;
  /** Fails for a floating tag that cannot be moved; called before anything is published. */
  checkFloatingTags?(version: string, kinds: readonly FloatingTag[]): Promise<void>;
  floatingTags?(version: string, commit: string, kinds: readonly FloatingTag[]): Promise<readonly string[]>;
  verifyFloatingTags?(version: string, tags: readonly string[]): Promise<void>;
}
export interface ProjectContext {
  readonly cwd: string;
  readonly run: Command;
  readonly env: Environment;
}
export interface PackageProject {
  bind?(context: ProjectContext): PackageProject;
  read(): Promise<PackageManifest>;
  setVersion(version: string): Promise<void>;
  lockfile(manifest: PackageManifest): Promise<Lockfile | null>;
  pack(directory: string, identity: ReleaseIdentity): Promise<Artifact>;
  consumer(archive: string, check: (consumer: string) => Promise<void>): Promise<void>;
  intact(directory: string, state: ReleaseIdentity & { readonly artifact: Artifact }): Promise<void>;
}
export interface PackagePublisher {
  view(name: string, version: string): Promise<RegistryMetadata | null>;
  publish(archive: string): Promise<void>;
}
/** The captured release source that a release notes generator describes. */
export interface ReleaseNotesSource {
  readonly cwd: string;
  /** The captured source commit SHA, before any release edits. */
  readonly commit: string;
  readonly version: string;
  /** The Git remote with the release tags. */
  readonly remote?: string;
  readonly run: Command;
}
export interface Changelog {
  /** The changelog file; a release through a pull request warns when its branch changed the file meanwhile. */
  readonly path?: string;
  /**
   * Generates the release notes from the captured source instead of reading them from a file. The workflow calls it
   * once per release before edits, retains the text with the captured invocation inputs, and passes it to `release`.
   */
  generate?(source: ReleaseNotesSource): Promise<string>;
  /** Updates the changelog and returns the release notes; `notes` holds the text `generate` returned. */
  release(identity: {
    readonly version: string; readonly date: string; readonly cwd?: string; readonly notes?: string;
  }): Promise<string>;
  next(identity: { readonly version: string; readonly releasedVersion: string; readonly cwd?: string }): Promise<void>;
  /**
   * Fails unless `release` would leave the changelog file as it is, because it already has a dated section for the
   * version. A tag-only release needs it, unless the changelog generates its notes: its branch would keep the entries as
   * unreleased.
   */
  checkDated?(identity: { readonly version: string; readonly cwd?: string }): Promise<void>;
}
export interface VersionPolicy {
  select(current: string, requested?: string): { readonly version: string };
}
export interface DevelopmentPolicy {
  /** The development version that follows a release, committed after the release. */
  next(version: string): string;
}
/** What one container repository holds after publication. */
export interface PublishedContainer {
  readonly registry: string;
  readonly repository: string;
  readonly digest: string;
}
export interface ReleaseHost {
  create(release: ReleaseIdentity, artifact: { readonly archive: string; readonly notes: string }): Promise<void>;
  /**
   * Deletes the hosted releases of channel `builds` beyond the newest `keep`, never the `current` version, and returns
   * their tags. Needed only for a channel with `keep`.
   */
  prune?(options: { readonly builds: readonly string[]; readonly keep: number; readonly current: string }): Promise<readonly string[]>;
}
/** A pull request from the branch of a release. */
export interface PullRequest {
  readonly url: string;
  /** The branch it merges into. */
  readonly base: string;
  readonly state: "open" | "merged" | "closed";
  /** The commit that merging it made, which shows where it went after a branch is renamed. */
  readonly mergeCommit?: string;
}
/** Finds and opens the pull requests of releases, for `branchUpdates: "pull-request"`. */
export interface PullRequestHost {
  /** The pull requests from a branch of this repository, newest first; never one from a fork. */
  find(branch: string): Promise<readonly PullRequest[]>;
  /** Opens a pull request from `branch` into `base` and returns its URL. */
  open(request: { readonly branch: string; readonly base: string; readonly title: string; readonly body: string }): Promise<string>;
}
export interface ReleaseValidator {
  validate(context: HookContext): Promise<void>;
  artifact(context: ArtifactContext): Promise<void>;
}
export interface ReleaseStore {
  readonly directory: string;
  initialize(state: ReleaseState): Promise<void>;
  read(): Promise<ReleaseState>;
  save(state: ReleaseState): Promise<void>;
}
export interface RegistryVerifier {
  readonly options?: VerificationOptions;
  verify(state: ReleaseIdentity & { readonly artifact: Artifact },
    options: VerificationOptions, log: Log): Promise<Verification>;
}
export interface ReleaseServices {
  /** Publishes `containers`; defaults to `OciContainerPublisher`. */
  readonly containerPublisher?: ContainerPublisher;
  readonly repository: ReleaseRepository;
  readonly project: PackageProject;
  /** Projects released together, in build order; the first sets the version. Defaults to `[project]`. */
  readonly projects?: readonly PackageProject[];
  /** Names of the npm workspaces to release together, with the version of the private root package. */
  readonly workspaces?: readonly string[];
  readonly publisher: PackagePublisher | null;
  readonly changelog: Changelog | null;
  readonly versions: VersionPolicy;
  /** Prepares the next development version after a release; `null` releases without one. */
  readonly development?: DevelopmentPolicy | null;
  readonly host: ReleaseHost | null;
  /** Opens the pull requests of `branchUpdates: "pull-request"`; defaults to `GitHubPullRequests`. */
  readonly pullRequests?: PullRequestHost;
  readonly validator: ReleaseValidator;
  readonly store: ReleaseStore;
  readonly verifier: RegistryVerifier | null;
}
export interface VerifyOptions extends ReleaseOptions {
  readonly services?: Partial<ReleaseServices>;
  /** Attestation kinds to check for every released file, such as `["build-provenance", "sbom"]`, with `gh attestation verify`. */
  readonly attestations?: readonly AttestationKind[];
  /** The `OWNER/REPO` whose attestations to accept; the repository the attestation recorded when omitted. */
  readonly repository?: string;
}
