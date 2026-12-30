import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import console from "node:console";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { gt, valid } from "semver";
import { command, isPrerelease, knownOptions, releaseVersion } from "./command.js";
import { unmoved } from "./checkout.js";
import { meaningfulNotes } from "./changelog.js";
import { ChannelNotes, channelBuildVersion, channelOptions, selectedChannel } from "./channel.js";
import { GitHubAction } from "./action.js";
import { Git } from "./git.js";
import { branchContains, branchHead, branchUpdateOptions, higherRelease, pullRequestBranch, releasedAt } from "./branch-updates.js";
import { NpmPackage, branchDistTag, distTag } from "./package.js";
import { ZipArchive } from "./zip.js";
import { ASSET_DIRECTORY, ReleaseAssets, buildAssets, retainedAssets } from "./assets.js";
import type { SbomGenerator } from "./assets.js";
import { sbomImages } from "./container-images.js";
import { OciContainerPublisher, containerOptions } from "./container.js";
import type { ContainerPublisher, ContainerRelease } from "./container.js";
import { verifyPreservation } from "./preservation.js";
import { checkSbomGenerator, generateSbom } from "./sbom-generator.js";
import type { SbomImage } from "./sbom-images.js";
import { retainSbom, retainedSbom, retainedSbomPath, readSbom, sbomName, validateSbom } from "./sbom.js";
import { ATTESTATION_SUBJECTS, attestedFiles, recordedAttestations, releaseAttestation, requestedAttestations, subjectCount, writeAttestationSubjects } from "./attestation.js";
import { auditPackage, generatedPatterns } from "./audit.js";
import { Download, downloadFiles, releaseDownloader } from "./download.js";
import { Release } from "./release-description.js";
import { lifecycleFor } from "./lifecycle.js";
import { updateReferences, versionReferences } from "./references.js";
import type { LifecycleInvocation, LifecycleFailure } from "./lifecycle.js";
import { matchingPublication } from "./package.js";
import { currentExecutionProvider } from "./execution.js";
import type { ExecutionContext, ExecutionProvider } from "./execution.js";
import {
  DirectoryReleaseStore, GitHubPullRequests, GitHubReleaseHost, githubRepository, HookValidator, KeepAChangelog, NumericPatchVersions,
  packageArchive, PatchDevelopment, RegistryVisibility, releaseArtifacts, snapshot, verificationOptions,
} from "./services.js";
import type {
  Artifact, Changelog, Command, DevelopmentPolicy, Environment, HookContext, Log, PackageManifest, PackageProject, ProjectContext, PublishedContainer, PullRequestHost, Configuration, ReleaseOptions, ReleaseRepository,
  ReleaseServices, ReleaseState, Verification,
} from "./contracts.js";
import type { Step, StepEvent, WorkflowObserver } from "./workflow.js";
import { workspacePackages } from "./workspaces.js";
import { checkChannel, checkMerged, openPullRequest } from "./pull-request.js";

export function scopedCommand(cwd: string, run: Command, timezone: string, phase: string, env: Environment): Command {
  return (program, args, options = {}) => run(program, args, {
    cwd, ...options,
    // The next development version is not the released one.
    env: { ...env, TZ: timezone, ...(phase === "next" ? { PACKAGE_ARCHIVE: "", NPR_RELEASE_VERSION: undefined } : {}), ...options.env },
  });
}

export async function artifactDirectory(cwd: string, run: Command, path?: string): Promise<string> {
  return resolve(cwd, path?.trim() || (await run("git", ["rev-parse", "--git-path", "npr-release"])).trim());
}

export class ReleaseRuntime {
  constructor(
    readonly config: Configuration,
    readonly cwd: string,
    readonly run: Command,
    readonly log: Log,
    readonly env: Environment,
    readonly services: ReleaseServices,
    readonly identity: ReleaseState,
    readonly provider: ExecutionProvider = currentExecutionProvider(env),
    readonly lifecycle?: LifecycleInvocation,
    /** Notes the changelog generated from the captured source, retained for this release; see `Changelog.generate`. */
    readonly generatedNotes?: string,
  ) {}

  description(): Release {
    return new Release({
      name: this.identity.name, version: this.identity.version, manifestVersion: this.identity.previousVersion,
      date: this.identity.date, nextVersion: this.identity.nextVersion,
    });
  }

  hook(phase: string, execution = this.provider.context({
    release: this.description(), step: { id: phase }, steps: {}, workflow: { id: "npm-release", steps: [] },
  })): HookContext {
    return Object.freeze({
      execution,
      cwd: this.cwd,
      version: phase === "next" ? this.identity.nextVersion ?? this.identity.version : this.identity.version,
      releasedVersion: this.identity.version, previousVersion: this.identity.previousVersion,
      date: this.identity.date, phase,
      run: scopedCommand(this.cwd, this.run, this.identity.timezone, phase, this.env),
    });
  }

  async report<State extends ReleaseState>(state: State, phase: string): Promise<Readonly<State>> {
    const { activeStep } = await this.services.store.read();
    const updated = snapshot({ ...state, phase, activeStep });
    await this.services.store.save(updated);
    this.log(`[npr] ${phase}: ${state.name}@${state.version}`);
    return updated;
  }
}

export interface ReleaseContext<Stage extends string, State extends ReleaseState = ReleaseState> {
  readonly kind: Stage;
  readonly runtime: ReleaseRuntime;
  readonly state: Readonly<State>;
  readonly release: Release;
}
export type InitializedRelease = ReleaseContext<"initialized">;
type PreparedState = ReleaseState & { readonly preparedTree: string };
export type PreparedRelease = ReleaseContext<"prepared", PreparedState> & { readonly notes: string };
export type ValidatedRelease = ReleaseContext<"validated", PreparedState> & { readonly notes: string };
type CommittedState = PreparedState & { readonly releaseCommit: string };
export type CommittedRelease = ReleaseContext<"committed", CommittedState> & { readonly notes: string };
type ArtifactState = CommittedState & { readonly artifacts: readonly Artifact[] };
export type BuiltRelease = ReleaseContext<"built", ArtifactState>;
export type PublishedRelease = ReleaseContext<"published", ArtifactState>;
export type PushedRelease = ReleaseContext<"pushed", ArtifactState>;
export type HostedRelease = ReleaseContext<"hosted", ArtifactState>;
export type NextRelease = ReleaseContext<"next", ArtifactState & { readonly nextCommit: string }>;
export type VerifiedRelease = ReleaseContext<"verified", ArtifactState>;

export class ReleaseObserver implements WorkflowObserver {
  async started({ id, input }: StepEvent): Promise<void> {
    if (!isReleaseContext(input)) return;
    const { runtime } = input;
    await runtime.services.store.save({ ...await runtime.services.store.read(), activeStep: id });
    runtime.log(`[npr] step ${id}`);
  }

  async completed({ input, output }: StepEvent & { readonly output: unknown }): Promise<void> {
    const context = isReleaseContext(output) ? output : input;
    if (!isReleaseContext(context)) return;
    const { store } = context.runtime.services;
    await store.save({ ...await store.read(), activeStep: undefined });
  }

  async failed({ id, input, output, error }: LifecycleFailure): Promise<void> {
    const context = isReleaseContext(input) ? input : output;
    if (!isReleaseContext(context)) return;
    const { runtime } = context;
    // Restoring comes first, so a state file that cannot be saved does not prevent it.
    if (!context.state.releaseCommit) await restore(runtime);
    const state = await runtime.services.store.read();
    const failedHook = runtime.lifecycle?.details(error);
    await runtime.services.store.save({
      ...state, activeStep: id, error: error instanceof Error ? error.message : String(error), failedStep: id,
      ...(failedHook ? { failedHook } : {}),
      ...(id === "next" && state.verification !== "verified" ? { verification: "failed" } : {}),
    });
    runtime.log(`[npr] failed step ${id}; last phase ${state.phase}; recovery artifacts: ${runtime.services.store.directory}`);
  }
}

/** Puts back the edits of a release that failed before its commit. */
async function restore(runtime: ReleaseRuntime): Promise<void> {
  try {
    const left = await runtime.services.repository.restore?.();
    if (!left) return;
    runtime.log(left.length ? `[npr] Restored the release files. These other changes are left in the checkout:\n${left.join("\n")}`
      : "[npr] Restored the release files.");
  } catch (error) {
    // The error that stopped the release is the one to report.
    runtime.log(`[npr] Restoring the release files failed. ${error instanceof Error ? error.message : String(error)}`);
  }
}

function isReleaseContext(value: unknown): value is ReleaseContext<string> {
  return typeof value === "object" && value !== null && "runtime" in value && value.runtime instanceof ReleaseRuntime;
}

// The type requires every configuration key here, so a new setting cannot be rejected as unknown.
const CONFIGURATION: Record<keyof Configuration, true> = {
  hooks: true, observer: true, provider: true, defaultBranch: true, branches: true, branchUpdates: true, tagUpdates: true, distTag: true, prereleaseDistTag: true,
  channels: true, remote: true, timezone: true, versionReferences: true, releaseReferences: true, floatingTags: true,
  assets: true, sbom: true, containers: true, download: true, generatedFiles: true, gitUserName: true, gitUserEmail: true,
  successCommand: true, failureCommand: true, prepare: true, next: true, containerPublisher: true, pullRequests: true, repository: true,
  project: true, projects: true, workspaces: true, publisher: true, changelog: true, versions: true, development: true,
  host: true, validator: true, store: true, verifier: true,
};

const RENAMED: Readonly<Record<string, string>> = {
  branch: "defaultBranch", generated: "generatedFiles", nextDevelopment: "development",
};

/** Rejects removed, renamed, and unknown configuration keys; `additional` names the keys another workflow takes. */
export function configurationKeys(config: Configuration, additional: readonly string[] = []): void {
  if (!config || typeof config !== "object") return;
  for (const option of ["github", "verification", "validate", "validateArtifact"]) {
    if (Object.hasOwn(config, option)) throw new Error(`Unsupported release option: ${option}; configure a service instance instead.`);
  }
  for (const [option, name] of Object.entries(RENAMED)) {
    if (Object.hasOwn(config, option)) throw new Error(`Unsupported release option: ${option}; use ${name}.`);
  }
  knownOptions("release", config, [...Object.keys(CONFIGURATION), ...additional]);
}

/** Run options are not checked as a whole, but the renamed one would silently use the default directory. */
export function renamedRunOptions(options: object): void {
  if (Object.hasOwn(options, "artifacts")) throw new Error("Unsupported run option: artifacts; use artifactDirectory.");
}

function validateConfig(config: Configuration): void {
  if (!config || typeof config !== "object") throw new Error("Expected a release configuration object.");
  configurationKeys(config);
  if (config.changelog !== undefined && config.changelog !== null &&
    (typeof config.changelog.release !== "function" || typeof config.changelog.next !== "function")) {
    throw new Error("Changelog must implement release and next; use a changelog class, not a format object.");
  }
  if (config.changelog?.generate !== undefined && typeof config.changelog.generate !== "function") {
    throw new Error("Changelog generate must be a function.");
  }
  for (const hook of ["prepare", "next"] as const) {
    if (config[hook] !== undefined && typeof config[hook] !== "function") throw new Error(`${hook} must be a function.`);
  }
  validateDestinations(config);
  referenceOptions(config);
  floatingTagOptions(config);
  branchUpdateOptions(config);
  tagUpdateOptions(config);
  developmentOptions(config);
  branchOptions(config);
  prereleaseOptions(config);
  channelOptions(config);
  generatedOptions(config);
}

/** The validated `prereleaseDistTag`: a plain dist-tag other than `latest`. */
export function prereleaseOptions(config: Configuration): Pick<Configuration, "prereleaseDistTag"> {
  if (!config || typeof config !== "object" || config.prereleaseDistTag === undefined) return {};
  if (distTag(config.prereleaseDistTag) === "latest") throw new Error("prereleaseDistTag must not be latest.");
  return { prereleaseDistTag: config.prereleaseDistTag };
}

export function developmentOptions(config: Configuration,
  fallback: DevelopmentPolicy | null = new PatchDevelopment()): { readonly development: DevelopmentPolicy | null } {
  const tagOnly = config?.branchUpdates === "none";
  if (tagOnly && (config.development || config.next !== undefined)) {
    throw new Error('branchUpdates: "none" leaves the branch alone, so it prepares no next development version; omit development and next.');
  }
  const development = config?.development === undefined ? (tagOnly ? null : fallback) : config.development;
  if (development !== null && (typeof development !== "object" || typeof development.next !== "function")) {
    throw new Error("development must implement next, or be null.");
  }
  if (development === null && config?.next !== undefined) {
    throw new Error("The next hook needs a development policy; configure development.");
  }
  return { development };
}

/** The validated `branches` list as a frozen copy, with `distTag` checked against it. */
export function branchOptions(config: Configuration): Pick<Configuration, "branches"> {
  if (!config || typeof config !== "object") return {};
  const { branches } = config;
  if (branches === undefined) {
    if (config.distTag !== undefined) throw new Error("distTag applies to releases from listed branches; configure branches.");
    return {};
  }
  if (!Array.isArray(branches) || !branches.length || new Set(branches).size !== branches.length ||
    branches.some((branch) => typeof branch !== "string" || !branch.trim())) {
    throw new Error("branches must be a nonempty list of distinct branch names.");
  }
  if (config.defaultBranch !== undefined) throw new Error("Configure defaultBranch or branches, not both.");
  if (config.distTag !== undefined) distTag(config.distTag);
  return { branches: Object.freeze([...branches]) };
}

/** Whether a project builds an archive that does not take its version from package.json. */
const archives = (project: PackageProject) => project instanceof GitHubAction || project instanceof ZipArchive;

/** The validated `tagUpdates` setting, checked against the settings that need a commit with the released version. */
export function tagUpdateOptions(config: Configuration): Pick<Configuration, "tagUpdates"> {
  if (!config || typeof config !== "object" || config.tagUpdates === undefined) return {};
  const { tagUpdates } = config;
  if (tagUpdates !== "commit" && tagUpdates !== "none") throw new Error('tagUpdates must be "commit" or "none".');
  if (tagUpdates === "commit") return { tagUpdates };
  const source = 'tagUpdates: "none" releases the source commit as it is, so';
  if (config.branchUpdates !== "none") throw new Error(`${source} branchUpdates must be "none".`);
  const projects = configuredProjects(config);
  if (projects.some((project) => project instanceof GitHubAction)) {
    throw new Error(`${source} it cannot tag the build commit of a GitHubAction; use tagUpdates: "commit".`);
  }
  const [channel] = Object.keys(config.channels ?? {});
  if (channel !== undefined && !(projects.length && projects.every(archives))) {
    throw new Error(`Channel ${channel} builds an npm package, which needs the version of each build in package.json, so tagUpdates must be "commit".`);
  }
  return { tagUpdates };
}

/** Fails when an npm package would have another version than the release, because `tagUpdates: "none"` writes none into package.json. */
export function checkSourceVersion(config: Configuration, manifest: PackageManifest, version: string): void {
  if (config.tagUpdates !== "none" || manifest.version === version) return;
  const projects = configuredProjects(config);
  if (projects.length && projects.every(archives)) return;
  throw new Error(`An npm package takes its version from package.json, which has ${manifest.version}, and tagUpdates: "none" does not write ${version} into it. ` +
    "Set the version on the branch first.");
}

export function floatingTagOptions(config: Configuration): Pick<Configuration, "floatingTags"> {
  if (!config || typeof config !== "object" || config.floatingTags === undefined) return {};
  const tags = config.floatingTags;
  if (!Array.isArray(tags) || !tags.length || tags.some((tag) => tag !== "major" && tag !== "minor") ||
    new Set(tags).size !== tags.length) {
    throw new Error('floatingTags must be a nonempty list of distinct "major" and "minor" entries.');
  }
  return { floatingTags: Object.freeze([...tags]) };
}

export function referenceOptions(config: Configuration): Pick<Configuration, "versionReferences" | "releaseReferences"> {
  if (!config || typeof config !== "object") return {};
  const options: { versionReferences?: Configuration["versionReferences"]; releaseReferences?: Configuration["releaseReferences"] } = {};
  const tagOnly = config.branchUpdates === "none";
  for (const option of ["versionReferences", "releaseReferences"] as const) {
    const references = versionReferences(config[option], option, { tagOnly });
    if (references) options[option] = references;
  }
  return options;
}

function updateVersionReferences(runtime: ReleaseRuntime, phase: string, version: string,
  execution?: ExecutionContext): Promise<void> {
  const { versionReferences: references, releaseReferences, branchUpdates } = runtime.config;
  return updateReferences([
    { references, version, option: "versionReferences" },
    // Release references, such as install snippets, keep pointing at the last stable release during prereleases.
    ...(isPrerelease(runtime.identity.version) ? [] : [
      { references: releaseReferences, version: runtime.identity.version, option: "releaseReferences" },
    ]),
  ], runtime.cwd, runtime.hook(phase, execution).run, { tagOnly: branchUpdates === "none" });
}

/** The validated `download` list as a frozen copy. */
export function downloadOptions(config: Configuration): Pick<Configuration, "download"> {
  if (!config || typeof config !== "object") return {};
  const { download } = config;
  if (download === undefined) return {};
  if (!Array.isArray(download) || download.some((entry) => !(entry instanceof Download))) {
    throw new Error("download must be a list of Download instances.");
  }
  return { download: Object.freeze([...download]) };
}

/** The validated `generatedFiles` globs as a frozen copy. */
export function generatedOptions(config: Configuration): Pick<Configuration, "generatedFiles"> {
  const generatedFiles = config && typeof config === "object" ? generatedPatterns(config.generatedFiles) : undefined;
  return generatedFiles ? { generatedFiles } : {};
}

/** The projects a configuration releases, in build order; empty for the default npm package. */
export function configuredProjects(config: Configuration): readonly PackageProject[] {
  if (config.projects === undefined) return config.project ? [config.project] : [];
  if (config.project !== undefined) throw new Error("Configure project or projects, not both.");
  if (!Array.isArray(config.projects) || !config.projects.length ||
    config.projects.some((project) => !project || typeof project !== "object")) {
    throw new Error("projects must be a nonempty array of projects.");
  }
  if (config.projects.filter((project) => project instanceof GitHubAction).length > 1) {
    throw new Error("Only one GitHubAction can build the tagged commit; list its actions in one GitHubAction.");
  }
  return config.projects;
}

export function validateDestinations(config: Configuration): void {
  if (!config || typeof config !== "object") return;
  const projects = configuredProjects(config);
  if (projects.some(archives) && config.host === null) {
    throw new Error("A ZIP archive needs a release host to attach it to; omit host: null.");
  }
  if (projects.length && projects.every(archives) && config.publisher !== null) {
    throw new Error("No project builds an npm package to publish; set publisher: null.");
  }
  validateSbom(config);
  const { download } = downloadOptions(config);
  if (config.assets !== undefined) {
    if (!(config.assets instanceof ReleaseAssets)) throw new Error("assets must be a ReleaseAssets instance.");
    if (config.host === null) throw new Error("Release assets need a release host to attach them to; omit host: null.");
    if (!config.assets.packageCommand && !download?.length) {
      throw new Error("ReleaseAssets needs a packageCommand unless download lists files to attach.");
    }
  }
  if (containerOptions(config).containers) {
    if (config.host === null) throw new Error("Containers are published after the GitHub Release; omit host: null.");
    if (config.assets === undefined) throw new Error("Containers are built from release assets; configure assets.");
  }
  if (config.publisher === null) {
    if (config.host === null) {
      throw new Error("A release without a registry (publisher: null) requires a release host, such as GitHubReleaseHost.");
    }
    if (config.verifier !== undefined && config.verifier !== null) {
      throw new Error("A registry verifier requires a publisher; omit verifier when publisher is null.");
    }
  } else if (config.verifier === null) {
    throw new Error("verifier: null requires publisher: null; registry releases always verify visibility.");
  }
}

export function bindProjects(config: Configuration, context: ProjectContext, npm: PackageProject): readonly PackageProject[] {
  const projects = configuredProjects(config);
  return projects.length ? projects.map((project) => project.bind ? project.bind(Object.freeze(context)) : project) : [npm];
}

/** The packages or projects a release builds, in order. */
export async function configuredReleaseProjects(config: Configuration, context: ProjectContext,
  npm: PackageProject): Promise<readonly PackageProject[]> {
  return config.workspaces ? workspacePackages(context, config.workspaces) : bindProjects(config, context, npm);
}

export async function sharedManifest(projects: readonly PackageProject[]): Promise<PackageManifest> {
  const [manifest, ...others] = await Promise.all(projects.map((project) => project.read()));
  if (others.some(({ name, version }) => name !== manifest.name || version !== manifest.version)) {
    throw new Error("Projects must share the package name and version.");
  }
  return manifest;
}

function releaseHost(config: Configuration, run: Command, manifest: PackageManifest, older: boolean) {
  // A release from a maintenance branch, or one that a higher release followed, never replaces the latest GitHub Release.
  return config.host !== undefined ? config.host :
    new GitHubReleaseHost(run, githubRepository(manifest) || "", older ? { latest: false } : {});
}

/** The host of the release's pull request, which only `branchUpdates: "pull-request"` needs. */
export function pullRequestHost(config: Configuration, run: Command, manifest: PackageManifest): PullRequestHost | undefined {
  if (config.branchUpdates !== "pull-request") return undefined;
  if (config.pullRequests) return config.pullRequests;
  const repository = githubRepository(manifest);
  if (!repository) {
    throw new Error('branchUpdates: "pull-request" needs a GitHub repository; set an HTTPS GitHub repository URL in package.json, or configure pullRequests.');
  }
  return new GitHubPullRequests(run, repository);
}

/** Invocation state saved by an earlier command of the same Actions invocation, such as preparation. */
async function savedInvocation(path: string | undefined): Promise<Readonly<Record<string, unknown>> | null> {
  if (!path) return null;
  const saved: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error("Invalid saved invocation state.");
  return saved as Record<string, unknown>;
}

/**
 * The notes a generating changelog produced for the captured source: restored from the invocation state saved by
 * preparation, or generated once and saved there before any edits. Saved state never regenerates missing notes.
 */
async function generatedNotes(changelog: Changelog | null, saved: Readonly<Record<string, unknown>> | null,
  state: string | undefined, source: Parameters<NonNullable<Changelog["generate"]>>[0],
  repository: ReleaseRepository): Promise<string | undefined> {
  if (!changelog?.generate) {
    if (saved && Object.hasOwn(saved, "notes")) throw new Error("Saved release notes require a changelog that generates notes.");
    return undefined;
  }
  if (saved) {
    if (typeof saved.notes !== "string") throw new Error("Saved invocation state is missing generated release notes.");
    return saved.notes;
  }
  // A release tag pushed by an earlier invocation carries the notes it generated.
  const tagged = await repository.releaseNotes?.(source.version);
  if (tagged === null) throw new Error(`Release tag v${source.version} has no generated release notes; inspect it before retrying.`);
  const notes = tagged ?? await changelog.generate(Object.freeze({ ...source }));
  if (typeof notes !== "string" || !meaningfulNotes(notes)) throw new Error("Generated release notes must not be empty.");
  if (state) await writeFile(state, JSON.stringify({ notes }), { mode: 0o600 });
  return notes;
}

function releaseServices(config: Configuration,
  core: Pick<ReleaseServices, "repository" | "publisher" | "versions" | "development" | "store" | "host" | "changelog" | "pullRequests"> &
    { readonly projects: readonly PackageProject[] }): ReleaseServices {
  return Object.freeze({
    ...core,
    project: core.projects[0],
    projects: Object.freeze([...core.projects]),
    validator: config.validator || new HookValidator(),
    verifier: core.publisher ? config.verifier || new RegistryVisibility(core.publisher) : null,
    ...(config.containers ? { containerPublisher: config.containerPublisher ?? new OciContainerPublisher() } : {}),
  });
}

/** The initialized repository of a release, checked to support its channel or tag-only release. */
export async function releaseRepository(config: Configuration, cwd: string, execute: Command, provider: ExecutionProvider,
  { channel, sourceCommit }: { readonly channel?: string; readonly sourceCommit?: string } = {}): Promise<ReleaseRepository> {
  if (await realpath(cwd) !== await realpath((await execute("git", ["rev-parse", "--show-toplevel"])).trim())) {
    throw new Error("Run releases from the repository root.");
  }
  const { branchUpdates = "push", tagUpdates = "commit" } = config;
  const repository = config.repository ||
    new Git(execute, {
      defaultBranch: config.defaultBranch || provider.defaultBranch, branches: config.branches, remote: config.remote, channel,
      sourceBranch: provider.sourceBranch, branchUpdates, tagUpdates, channels: Object.keys(config.channels ?? {}),
      userName: config.gitUserName, userEmail: config.gitUserEmail,
    });
  if (channel !== undefined && (typeof repository.channelVersion !== "function" || typeof repository.pushTag !== "function")) {
    throw new Error("Prerelease channels require a repository that implements channelVersion and pushTag.");
  }
  const required = branchUpdates === "push" ? [] : branchUpdates === "none" ? ["pushTag"] as const : ["pushTag", "pushReleaseBranch"] as const;
  if ((repository.branchUpdates ?? "push") !== branchUpdates || required.some((method) => typeof repository[method] !== "function")) {
    throw new Error(`branchUpdates: "${branchUpdates}" requires a repository with the same branchUpdates${required.length ? ` that implements ${required.join(" and ")}` : ""}.`);
  }
  if ((repository.tagUpdates ?? "commit") !== tagUpdates) throw new Error(`tagUpdates: "${tagUpdates}" requires a repository with the same tagUpdates.`);
  await repository.initialize(sourceCommit);
  provider.validateReleaseBranch(repository.branch, { channel });
  return repository;
}

/** Fails without the exact version that a tag-only release needs, because its branch does not keep the released one. */
export function checkRequestedVersion(config: Configuration, requested: string | undefined, channel: string | undefined): void {
  if (config.branchUpdates === "none" && channel === undefined && !requested?.trim()) {
    throw new Error('A release with branchUpdates: "none" needs an exact version, such as 1.2.0, because the branch does not keep the released version.');
  }
}

/** Refuses the `commit` input of the Actions interfaces for a release that brings its commits to the branch. */
export function checkCommitInput(config: Configuration, env: Environment, channel: string | undefined): void {
  if (env.NPR_COMMIT && config.branchUpdates !== "none" && channel === undefined) {
    throw new Error('The commit input needs a channel or branchUpdates: "none"; any other release starts at the head of its branch.');
  }
}

/**
 * Stops a new release through a pull request that is not made from the head of its branch, or while the pull request of the
 * last release waits. A rerun finishes its own release. It may start before the tag is pushed, after the branch moved.
 */
export async function checkNewRelease(host: PullRequestHost, run: Command, { branch, remote, initialCommit, channels }: ReleaseRepository,
  { version, rerun }: { readonly version?: string; readonly rerun: boolean }): Promise<boolean> {
  const git = (...args: string[]) => run("git", args);
  if (version !== undefined && await releasedAt(git, version, initialCommit, remote)) return false;
  if (!rerun && await branchHead(git, { remote, branch }) !== initialCommit) {
    throw new Error(`${version === undefined ? "A release" : `Release ${version}`} must start from the latest commit of ${branch}; update the checkout, or start a new run.`);
  }
  await checkMerged(host, git, { remote, branch, channels });
  return true;
}

/** Whether this process continues a release: a later attempt of the same run, or a command after preparation. */
export function continuesRelease(env: Environment): boolean {
  return Boolean(env.NPR_SOURCE_COMMIT) || Number(env.GITHUB_RUN_ATTEMPT ?? 1) > 1;
}

/** Fails for a tag-only release whose changelog file has no dated section, before anything is edited. */
export async function checkDatedChangelog(config: Configuration, version: string, cwd: string): Promise<boolean> {
  const changelog: Changelog | null = config.changelog === undefined ? new KeepAChangelog() : config.changelog;
  if (config.branchUpdates !== "none" || !changelog || changelog.generate) return false;
  if (typeof changelog.checkDated !== "function") {
    throw new Error('branchUpdates: "none" requires a changelog that implements checkDated or generates its notes, or null.');
  }
  await changelog.checkDated({ version, cwd });
  return true;
}

export class InitializeRelease implements Step<ReleaseOptions, InitializedRelease> {
  readonly id = "capture";
  constructor(readonly config: Configuration = {}) {}

  private date(timezone: string, env: Environment): string {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date());
    const date = env.NPR_RELEASE_DATE ||
      ["year", "month", "day"].map((type) => parts.find((part) => part.type === type)!.value).join("-");
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) throw new Error("Invalid release date.");
    return date;
  }

  private async capture(execute: Command, provider: ExecutionProvider, env: Environment,
    source: string, timestamped: string, manifestVersion: string, date: string) {
    // Every build of a release, including a rerun, gets the source commit's time, so it packs the same bytes.
    const epoch = (await execute("git", ["show", "-s", "--format=%ct", timestamped])).trim();
    if (!/^\d+$/u.test(epoch)) throw new Error("Invalid source timestamp.");
    const previousVersion = releaseVersion(env.NPR_MANIFEST_VERSION || manifestVersion);
    const inputs = {
      NPR_SOURCE_COMMIT: source, NPR_MANIFEST_VERSION: previousVersion,
      NPR_RELEASE_DATE: date, SOURCE_DATE_EPOCH: epoch,
    };
    const captured = await provider.capture?.(inputs);
    return { env: Object.freeze({ ...env, ...inputs, ...captured }), previousVersion };
  }

  async run(options: ReleaseOptions, execution?: ExecutionContext, injectedProvider?: ExecutionProvider): Promise<InitializedRelease> {
    const config = this.config;
    validateConfig(config);
    renamedRunOptions(options);
    const { cwd = process.cwd(), run = command, log = console.log } = options;
    let env = Object.freeze({ ...(options.env || process.env) });
    const saved = await savedInvocation(env.NPR_STATE_FILE);
    const provider = options.provider || injectedProvider || config.provider || currentExecutionProvider(env);
    requestedAttestations(env, config, provider);
    const timezone = config.timezone || provider.timezone || "UTC";
    const today = this.date(timezone, env);
    const verification = verificationOptions(config.verifier?.options);
    let execute = scopedCommand(cwd, run, timezone, "release", env);
    // A version that names a declared channel, such as next, or is a build of one releases a build of that channel.
    const selection = selectedChannel(config, options.version);
    const channel = selection?.name;
    checkRequestedVersion(config, options.version, channel);
    checkCommitInput(config, env, channel);
    const publish = !selection || selection.channel.destinations.includes("npm");
    const hosted = !selection || selection.channel.destinations.includes("github");
    const repository = await releaseRepository(config, cwd, execute, provider, { channel, sourceCommit: env.NPR_SOURCE_COMMIT });
    const requested = options.version?.trim();
    if (config.branchUpdates === "pull-request" && channel === undefined && !env.NPR_SOURCE_COMMIT && requested && valid(requested)) {
      await repository.resume?.(requested);
    }
    const projects = await configuredReleaseProjects(config, { cwd, run: execute, env }, new NpmPackage(cwd, execute));
    const manifest = await sharedManifest(projects);
    const pullRequests = pullRequestHost(config, execute, manifest);
    if (typeof config.sbom === "object") await checkSbomGenerator({ cwd, run: execute, project: projects[0]!, workspaces: config.workspaces, published: config.publisher !== null });
    const versions = config.versions || new NumericPatchVersions();
    const selected = versions.select(manifest.version, channel === undefined ? options.version : undefined);
    if (Object.hasOwn(selected, "nextVersion")) {
      throw new Error("VersionPolicy selects only the release version; choose the next version with development.");
    }
    // A channel release numbers builds of the next stable version, such as 1.2.0-next.14, and prepares no next version.
    const version = selection === undefined ? selected.version : await channelBuildVersion(repository, selection, selected.version);
    const development = channel === undefined ? developmentOptions(config).development : null;
    const nextVersion = development?.next(version);
    if (nextVersion !== undefined && (typeof nextVersion !== "string" || !valid(nextVersion) || !gt(nextVersion, version))) {
      throw new Error("The next development version must be a version after the release.");
    }
    if (pullRequests) {
      if (channel === undefined) await checkNewRelease(pullRequests, execute, repository, { version, rerun: continuesRelease(env) });
      // A build that exists is finished, whatever the branch waits for.
      else if (!await releasedAt((...args) => execute("git", args), version, repository.initialCommit, repository.remote)) {
        await checkChannel(pullRequests, (...args) => execute("git", args), repository);
      }
    }
    await repository.current(repository.initialCommit, version);
    await repository.checkVersion?.(version);
    checkSourceVersion(config, manifest, version);
    if (channel === undefined) await checkDatedChangelog(config, version, cwd);
    // Channel releases and prereleases never move floating tags.
    if (config.floatingTags && channel === undefined && !isPrerelease(version)) {
      await repository.checkFloatingTags?.(version, config.floatingTags);
    }
    // A rerun on a later day dates its files like the release that it finishes.
    const date = env.NPR_RELEASE_DATE ? today : await repository.releaseDate?.(version) ?? today;
    const captured = await this.capture(execute, provider, env, repository.initialCommit,
      await repository.sourceOf?.(version) ?? repository.initialCommit, manifest.version, date);
    env = Object.freeze({ ...captured.env, NPR_RELEASE_VERSION: version });
    const { previousVersion } = captured;
    execute = scopedCommand(cwd, run, timezone, "release", env);
    const configured: Changelog | null = config.changelog === undefined ? new KeepAChangelog() : config.changelog;
    // A channel release never changes the changelog: its notes are generated, by the changelog if it can.
    const changelog = channel === undefined ? configured : new ChannelNotes();
    const notes = await generatedNotes(channel !== undefined && configured?.generate ? configured : changelog, saved,
      env.NPR_STATE_FILE, { cwd, commit: repository.initialCommit, version, remote: repository.remote, run: execute }, repository);
    // A listed branch other than the default is a maintenance branch: its releases keep `latest` where it is.
    const maintenance = repository.defaultBranch !== undefined && repository.branch !== repository.defaultBranch;
    // A prerelease goes to its own dist-tag from any branch, so it moves neither `latest` nor a maintenance tag.
    // A channel release publishes only when configured, with the channel as its dist-tag.
    // A maintenance channel build goes to its own dist-tag, such as next-1-stable, so the channel's tag never moves back a line.
    const tag = channel !== undefined ? (maintenance ? branchDistTag(repository.branch, channel) : channel)
      : isPrerelease(version) ? config.prereleaseDistTag ?? "next"
        : maintenance ? config.distTag ?? branchDistTag(repository.branch) : undefined;
    const npm = new NpmPackage(cwd, execute, tag === undefined ? {} : { tag });
    const publisher = !publish ? null : config.publisher === undefined ? npm : config.publisher;
    // The branch may have a higher release by the time that a rerun finishes one that did not push it.
    const superseded = config.branchUpdates !== undefined && config.branchUpdates !== "push" && channel === undefined &&
      await higherRelease((...args) => execute("git", args), version, repository);
    const host = hosted ? releaseHost(config, execute, manifest, maintenance || superseded) : null;
    for (const name of config.workspaces ?? [manifest.name]) {
      const published = await publisher?.view(name, version);
      if (published && (!published.dist?.integrity || !published.dist.shasum)) {
        throw new Error("Published archive integrity is unavailable.");
      }
    }
    const store = config.store || new DirectoryReleaseStore(await artifactDirectory(cwd, execute, options.artifactDirectory));
    const state = snapshot({
      name: manifest.name, version, previousVersion, ...(nextVersion === undefined ? {} : { nextVersion }),
      date, timezone, branch: repository.branch, remote: repository.remote, initialCommit: repository.initialCommit,
      verificationOptions: verification, ...(publisher ? {} : { registry: false as const }),
      ...(config.branchUpdates === undefined || config.branchUpdates === "push" ? {} : { branchUpdates: config.branchUpdates }),
      ...(config.tagUpdates === "none" ? { tagUpdates: config.tagUpdates } : {}),
      ...(channel === undefined ? {} : { channel }), phase: "started",
    });
    await store.initialize(state);
    const services = releaseServices(config, {
      repository, projects: await configuredReleaseProjects(config, { cwd, run: execute, env }, npm), publisher, versions, development, store, host, changelog, ...(pullRequests ? { pullRequests } : {}),
    });
    const runtime = new ReleaseRuntime(config, cwd, run, log, env, services, state, provider, lifecycleFor(options), notes);
    return Object.freeze({ kind: "initialized", runtime, state, release: runtime.description() });
  }
}

/** The notes of a release without a changelog. */
export function unlistedNotes(version: string): string {
  return `Release ${version}.`;
}

export class PrepareRelease implements Step<InitializedRelease, PreparedRelease> {
  readonly id = "prepare";
  async run(input: InitializedRelease, execution?: ExecutionContext): Promise<PreparedRelease> {
    const { runtime, state } = input;
    const { project, repository, changelog } = runtime.services;
    let notes = "";
    const preparedTree = await repository.stage(async () => {
      const before = runtime.hook("prepare", execution);
      await runtime.lifecycle?.invoke("prepare", "before", before, before.execution);
      // With tagUpdates: "none", the repository stops the release when preparation changes package.json or another file.
      const writesVersion = state.tagUpdates !== "none";
      if (writesVersion) await project.setVersion(state.version);
      await updateVersionReferences(runtime, "prepare", state.version, execution);
      const generated = runtime.generatedNotes;
      notes = changelog ? await changelog.release({ ...input.release, cwd: runtime.cwd, ...(generated === undefined ? {} : { notes: generated }) }) || ""
        : unlistedNotes(state.version);
      if (generated !== undefined && notes.trim() !== generated.trim()) throw new Error("Prepared notes differ from the generated release notes.");
      await runtime.config.prepare?.(runtime.hook("prepare", execution?.withRelease(input.release.withNotes(notes))));
      const after = runtime.hook("prepare", execution?.withRelease(input.release.withNotes(notes)));
      await runtime.lifecycle?.invoke("prepare", "after", after, after.execution);
      if (writesVersion && (await project.read()).version !== state.version) throw new Error("Preparation changed the selected version.");
      await project.lockfile(await project.read());
    });
    return Object.freeze({
      kind: "prepared", runtime, notes, release: input.release.withNotes(notes),
      state: await runtime.report({ ...state, preparedTree }, "prepared"),
    });
  }
}

export class ValidateRelease implements Step<PreparedRelease, ValidatedRelease> {
  readonly id = "validate";
  async run(input: PreparedRelease, execution?: ExecutionContext): Promise<ValidatedRelease> {
    const { runtime, state } = input;
    await runtime.report(state, "validating");
    await runtime.services.validator.validate(runtime.hook("validate", execution));
    await runtime.services.repository.unchanged(state.preparedTree);
    return Object.freeze({ ...input, kind: "validated", state: await runtime.report(state, "validated") });
  }
}

export class CommitRelease implements Step<ValidatedRelease, CommittedRelease> {
  readonly id = "commit";
  async run(input: ValidatedRelease): Promise<CommittedRelease> {
    const { runtime, state } = input;
    const releaseCommit = await runtime.services.repository.commitRelease(state.version, state.preparedTree);
    const updated = snapshot({ ...state, releaseCommit, activeStep: this.id });
    await runtime.services.store.save(updated);
    return Object.freeze({ ...input, kind: "committed", state: updated });
  }
}

/** The projects a release builds, in order. */
export function releaseProjects(services: Pick<ReleaseServices, "project" | "projects">): readonly PackageProject[] {
  return services.projects?.length ? services.projects : [services.project];
}

/** The commit the release tag points at when a project builds one, such as the build commit of a GitHub Action. */
export function buildCommit(artifacts: readonly Artifact[]): string | undefined {
  const commits = artifacts.map(({ commit }) => commit).filter((commit) => commit !== undefined);
  if (commits.length > 1) throw new Error("Only one project can build the tagged commit.");
  return commits[0];
}

/** Check every retained archive with the project that built it. */
async function intact(services: ReleaseServices, state: ReleaseState): Promise<void> {
  const projects = releaseProjects(services);
  const artifacts = releaseArtifacts(state);
  if (!artifacts.length) throw new Error("Missing retained archive.");
  if (artifacts.length !== projects.length) throw new Error("Retained archives differ from the configured projects.");
  for (const [index, artifact] of artifacts.entries()) {
    await projects[index].intact(services.store.directory, { ...state, artifact });
  }
  await retainedAssets(services.store.directory, state);
  await retainedSbom(services.store.directory, state);
}

/** Extract the files of a build commit, so that the projects after the one that built it pack what the tag holds. */
async function buildCommitFiles(runtime: ReleaseRuntime, commit: string) {
  const temporary = await mkdtemp(join(tmpdir(), "npr-build-commit-"));
  const cwd = join(temporary, "tree");
  await mkdir(cwd);
  const run = scopedCommand(runtime.cwd, runtime.run, runtime.identity.timezone, "release", runtime.env);
  await run("git", ["archive", "--format=tar", `--output=${join(temporary, "tree.tar")}`, commit]);
  await run("tar", ["-xf", join(temporary, "tree.tar"), "-C", cwd]);
  const env = Object.freeze({ ...runtime.env, npm_config_ignore_scripts: "true" });
  return { temporary, context: Object.freeze({ cwd, env, run: scopedCommand(cwd, runtime.run, runtime.identity.timezone, "release", env) }) };
}

function fromBuildCommit(project: PackageProject, context: ProjectContext): PackageProject {
  if (!project.bind) throw new Error("A project after the one that builds the tagged commit must implement bind.");
  return project.bind(context);
}

/** Download the configured files on the release commit, before the release assets and the project archives. */
export class DownloadFiles implements Step<CommittedRelease, CommittedRelease> {
  readonly id = "download";
  async run(input: CommittedRelease): Promise<CommittedRelease> {
    const { runtime, state } = input;
    const { download } = runtime.config;
    if (!download?.length) return input;
    const { repository, store } = runtime.services;
    const run = scopedCommand(runtime.cwd, runtime.run, state.timezone, "release", runtime.env);
    const downloader = releaseDownloader(runtime.config, { cwd: runtime.cwd, run, env: runtime.env });
    await downloadFiles(download, {
      cwd: runtime.cwd, run, directory: store.directory, commit: state.releaseCommit, downloader, log: runtime.log,
    });
    await unmoved(repository, state.releaseCommit);
    await repository.clean();
    return input;
  }
}

/** Generate the SBOM of a release from its release commit. */
function generatedSbom({ cwd, run, env, config, services }: ReleaseRuntime, { version, timezone, registry }: ReleaseState, images: readonly SbomImage[] = []) {
  return generateSbom({
    cwd, run: scopedCommand(cwd, run, timezone, "release", env), project: services.project, workspaces: config.workspaces, env, epoch: env.SOURCE_DATE_EPOCH!,
    version, published: registry !== false, images, artifacts: services.store.directory,
    ...(typeof config.sbom === "object" && config.sbom.include ? { include: config.sbom.include } : {}),
  });
}

/** Build or reuse the configured release assets on the release commit, before the project archives. */
export class BuildAssets implements Step<CommittedRelease, CommittedRelease> {
  readonly id = "assets";
  async run(input: CommittedRelease): Promise<CommittedRelease> {
    const { runtime, state } = input;
    const { assets, sbom: source } = runtime.config;
    if (!assets) return input;
    const sbom: string | SbomGenerator | undefined = typeof source !== "object" ? source : async (directory, files) =>
      (await generatedSbom(runtime, state, await sbomImages(runtime.config.containers ?? [], { directory, assets: files }))).bytes;
    const { repository, store } = runtime.services;
    const records = await buildAssets(assets, {
      cwd: runtime.cwd, run: scopedCommand(runtime.cwd, runtime.run, state.timezone, "release", runtime.env),
      directory: store.directory, name: state.name, version: state.version, commit: state.releaseCommit,
      clean: async () => {
        await unmoved(repository, state.releaseCommit);
        await repository.clean();
      },
      log: runtime.log, sbom,
    });
    const updated = snapshot({
      ...state, assets: records,
      ...(sbom === undefined ? {} : { sbom: (await readSbom(join(store.directory, ASSET_DIRECTORY), sbomName(source!))).sbom }),
    });
    await store.save(updated);
    return Object.freeze({ ...input, state: updated });
  }
}

/** The directory of a project with a `cwd` inside the repository, with `/` separators; empty at the repository root. */
function packagePrefix(root: string, project: PackageProject): string {
  const cwd = (project as { readonly cwd?: unknown }).cwd;
  const path = typeof cwd === "string" ? relative(root, resolve(root, cwd)) : "";
  return !path || path.startsWith("..") || isAbsolute(path) ? "" : path.split(sep).join("/");
}

export class BuildArtifact implements Step<CommittedRelease, BuiltRelease> {
  readonly id = "build";
  async run(input: CommittedRelease, execution?: ExecutionContext): Promise<BuiltRelease> {
    const { runtime, state, notes, release } = input;
    const { repository, validator, store } = runtime.services;
    const building = await runtime.report(state, "building");
    let updated = snapshot({ ...building, artifacts: [] as readonly Artifact[] });
    const artifacts: Artifact[] = [];
    let build: { readonly temporary: string; readonly context: ProjectContext } | undefined;
    try {
      for (const configured of releaseProjects(runtime.services)) {
        const project = build ? fromBuildCommit(configured, build.context) : configured;
        const artifact = await project.pack(store.directory, release);
        await unmoved(repository, state.releaseCommit);
        if (packageArchive(artifact)) {
          // A package packed from a build commit is checked against that commit, which holds the build output.
          await auditPackage(join(store.directory, artifact.filename), {
            run: scopedCommand(runtime.cwd, runtime.run, state.timezone, "release", runtime.env),
            commit: buildCommit(artifacts) ?? state.releaseCommit, prefix: build ? "" : packagePrefix(runtime.cwd, project),
            generated: runtime.config.generatedFiles, downloads: runtime.config.download?.map(({ into }) => into),
          });
        }
        artifacts.push(artifact);
        updated = snapshot({ ...updated, artifacts: [...artifacts] });
        await store.save(updated);
        const archive = join(store.directory, artifact.filename);
        await project.consumer(archive, (consumer) =>
          validator.artifact(Object.freeze({ ...runtime.hook("artifact", execution), archive, consumer })));
        await project.intact(store.directory, { ...updated, artifact });
        if (artifact.commit !== undefined && !build) build = await buildCommitFiles(runtime, artifact.commit);
      }
    } finally {
      if (build) await rm(build.temporary, { recursive: true, force: true });
    }
    const checkout = async () => {
      await unmoved(repository, state.releaseCommit);
      await repository.clean();
    };
    // Before the SBOM is retained for the release commit too, or a rerun would reuse one from another commit.
    await checkout();
    const { sbom } = runtime.config;
    // Read after the archives, whose scripts can build it. With assets, it is already one of them.
    if (sbom !== undefined && !state.assets) {
      const { name, version, releaseCommit: commit } = state;
      const read = () => typeof sbom === "string" ? readSbom(runtime.cwd, sbom) : generatedSbom(runtime, state);
      updated = snapshot({ ...updated, sbom: await retainSbom(sbomName(sbom), { read, directory: store.directory, name, version, commit, log: runtime.log }) });
    }
    const filenames = new Set(artifacts.map(({ filename }) => filename));
    const collision = [...state.assets ?? [], ...(updated.sbom ? [updated.sbom] : [])].find(({ name }) => filenames.has(name));
    if (collision) throw new Error(`Release asset ${collision.name} collides with a project archive.`);
    await checkout();
    await repository.current(state.initialCommit, state.version);
    await repository.tag(state.version, buildCommit(artifacts) ?? state.releaseCommit, runtime.generatedNotes);
    await repository.bundle(join(store.directory, "release.bundle"), state.version);
    await writeFile(join(store.directory, "release-notes.md"), notes + "\n");
    await writeAttestationSubjects(store.directory, updated, runtime.env);
    const retained = retainedSbomPath(updated);
    if (retained) await runtime.provider.output?.("sbom", join(store.directory, ...retained.split("/")));
    return Object.freeze({ kind: "built", runtime, release, state: await runtime.report(updated, "built") });
  }
}

/**
 * On GitHub Actions with `NPR_ARTIFACT_ID`, which both Actions interfaces set from the prepublication upload, downloads
 * that upload through the REST API and checks that it belongs to this run attempt and holds the retained archives,
 * notes, and release assets byte for byte, before anything is published.
 */
export class VerifyPreservedRelease implements Step<BuiltRelease, BuiltRelease> {
  readonly id = "preservation";

  async run(input: BuiltRelease): Promise<BuiltRelease> {
    const { runtime, state } = input;
    if (runtime.provider.name !== "github") return input;
    if (runtime.env.NPR_ARTIFACT_ID === undefined) {
      runtime.log("[npr] prepublication upload not verified: NPR_ARTIFACT_ID is not set");
      return input;
    }
    const sbom = retainedSbomPath(state);
    const required = [
      // Git bundles need not be byte-identical when rebuilt, so the archives, notes, and assets identify the release.
      ...releaseArtifacts(state).map(({ filename }) => filename), "release-notes.md", ATTESTATION_SUBJECTS,
      ...new Set([...(state.assets ?? []).map(({ name }) => `${ASSET_DIRECTORY}/${name}`), ...(sbom ? [sbom] : [])]),
    ];
    const run = scopedCommand(runtime.cwd, runtime.run, state.timezone, "release", runtime.env);
    const downloader = releaseDownloader(runtime.config, { cwd: runtime.cwd, run, env: runtime.env });
    runtime.log(`[npr] ${await verifyPreservation({ downloader, env: runtime.env, directory: runtime.services.store.directory, required })}`);
    return input;
  }
}

/**
 * Records the attestations that the Actions interfaces create with `actions/attest` between the prepublication upload
 * and publication, for the kinds that `NPR_ATTESTATIONS` lists. `NPR_ATTESTATION_ID` and `NPR_ATTESTATION_URL` carry the
 * outputs for `build-provenance`, and `NPR_SBOM_ATTESTATION_ID` and `NPR_SBOM_ATTESTATION_URL` those for `sbom`.
 * Preparation in the same job keeps the checksums file that was attested, and the retained files must still have its
 * digests. A listed kind without an attestation ID fails. Without any, it does nothing.
 */
export class RecordAttestation implements Step<BuiltRelease, BuiltRelease> {
  readonly id = "attestation";
  async run(input: BuiltRelease): Promise<BuiltRelease> {
    const { runtime, state } = input;
    const { store } = runtime.services;
    const attestation = await releaseAttestation(store.directory, state, runtime.env);
    if (!attestation) return input;
    const updated = snapshot({ ...state, attestation });
    await store.save(updated);
    for (const { kind, id, url } of recordedAttestations(attestation)) {
      runtime.log(`[npr] attested ${subjectCount(attestation.subjects)} (${kind}): ${url ?? id}`);
    }
    return Object.freeze({ ...input, state: updated });
  }
}

export class PublishArtifact implements Step<BuiltRelease, PublishedRelease> {
  readonly id = "publish";
  async run(input: BuiltRelease): Promise<PublishedRelease> {
    const { runtime, state } = input;
    const { publisher, repository, store } = runtime.services;
    await intact(runtime.services, state);
    // Checked again for a later invocation: a tag may have changed since the release was prepared.
    const kinds = runtime.config.floatingTags;
    if (kinds && state.channel === undefined && !isPrerelease(state.version)) {
      await repository.checkFloatingTags?.(state.version, kinds);
    }
    if (!publisher) return Object.freeze({ ...input, kind: "published", state });
    const packages = releaseArtifacts(state).filter(packageArchive);
    if (!packages.length) throw new Error("No npm package to publish; set publisher: null.");
    // A registry that has other bytes under any of the names stops the release before the first of them is published.
    if (packages.length > 1) {
      for (const artifact of packages) {
        const published = await publisher.view(artifact.name ?? state.name, state.version);
        if (published) matchingPublication(published, artifact);
      }
    }
    // A channel build claims its number by pushing the tag first, so a run that loses the race publishes nothing.
    if (state.channel !== undefined) {
      await runtime.services.repository.pushTag!(state.version, buildCommit(releaseArtifacts(state)) ?? state.releaseCommit);
    }
    await runtime.report(state, "publishing");
    for (const artifact of packages) await publisher.publish(join(store.directory, artifact.filename));
    const published = await runtime.report(state, "published");
    await intact(runtime.services, state);
    return Object.freeze({ ...input, kind: "published", state: published });
  }
}

export class PushRelease implements Step<PublishedRelease, PushedRelease> {
  readonly id = "push";
  async run(input: PublishedRelease): Promise<PushedRelease> {
    const { runtime, state } = input;
    const { repository } = runtime.services;
    const tagCommit = buildCommit(releaseArtifacts(state));
    // A channel build, or a release that leaves its branch alone, pushes only its tag.
    if (state.channel !== undefined || state.branchUpdates !== undefined) await repository.pushTag!(state.version, tagCommit ?? state.releaseCommit);
    else await repository.push(state.releaseCommit, state.version, tagCommit);
    return Object.freeze({ ...input, kind: "pushed", state: await runtime.report(state, "pushed") });
  }
}

export class CreateHostedRelease implements Step<PushedRelease, HostedRelease> {
  readonly id = "host";
  async run(input: PushedRelease): Promise<HostedRelease> {
    const { runtime, state } = input;
    const { store, host } = runtime.services;
    if (host) {
      await retainedAssets(store.directory, state);
      await retainedSbom(store.directory, state);
    }
    for (const { name, path: archive } of host ? attestedFiles(store.directory, state) : []) {
      try {
        await host!.create(input.release, { archive, notes: join(store.directory, "release-notes.md") });
      } catch (error) {
        if (name !== state.sbom?.name || !/checksum differs/u.test((error as Error).message)) throw error;
        throw new Error(`The GitHub Release already has another ${name}, which is not replaced. ` +
          (typeof runtime.config.sbom === "object" ?
            `Retry with the retained artifacts, or with the npm version${runtime.config.sbom.include ? " and included files" : ""} that generated it.`
            : "Build the SBOM with a fixed serial number or document namespace, and the time in SOURCE_DATE_EPOCH."), { cause: error });
      }
    }
    return Object.freeze({ ...input, kind: "hosted", state: await runtime.report(state, "hosted") });
  }
}

/** The configured containers and the retained image archives of this release, after checking the assets again. */
async function containerRelease({ runtime, state }: { readonly runtime: ReleaseRuntime; readonly state: ReleaseState }): Promise<ContainerRelease & { readonly publisher: ContainerPublisher }> {
  const { store, containerPublisher } = runtime.services;
  await retainedAssets(store.directory, state);
  return {
    publisher: containerPublisher ?? new OciContainerPublisher(),
    containers: runtime.config.containers ?? [], version: state.version, channel: state.channel,
    // The last asset is the inventory, which is not an image, and neither is the SBOM.
    assets: (state.assets ?? []).slice(0, -1).filter(({ name }) => name !== state.sbom?.name), directory: join(store.directory, ASSET_DIRECTORY),
    env: runtime.env, log: runtime.log,
  };
}

/** Reads the image archives and the registries, without writing, before the release tag exists. */
export class CheckContainers implements Step<CommittedRelease, CommittedRelease> {
  readonly id = "containers-check";
  async run(input: CommittedRelease): Promise<CommittedRelease> {
    const { publisher, ...release } = await containerRelease(input);
    const containers = await publisher.check(release);
    if (!containers.length) return input;
    // Recorded before publication, so verification fails for a registry that never received the image.
    const updated = snapshot({ ...input.state, containers });
    await input.runtime.services.store.save(updated);
    return Object.freeze({ ...input, state: updated });
  }
}

/** Refuses images other than the ones that were checked, and attested, before publication. */
function samePublishedImages(checked: readonly PublishedContainer[], published: readonly PublishedContainer[]): void {
  const digests = (images: readonly PublishedContainer[]) =>
    new Map(images.map(({ registry, repository, digest }) => [`${registry}/${repository}`, digest]));
  const [before, after] = [digests(checked), digests(published)];
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(name) !== after.get(name)) {
      throw new Error(`The container publisher published ${after.get(name) ?? "no image"} to ${name}, but checked ${before.get(name) ?? "none"} before publication.`);
    }
  }
}

/** Pushes the release image to each registry after the GitHub Release holds its archives. */
export class PublishContainers implements Step<HostedRelease, HostedRelease> {
  readonly id = "containers";
  async run(input: HostedRelease): Promise<HostedRelease> {
    const { publisher, ...release } = await containerRelease(input);
    const containers = await publisher.publish(release);
    samePublishedImages(input.state.containers ?? [], containers);
    if (!containers.length) return input;
    const updated = snapshot({ ...input.state, containers });
    await input.runtime.services.store.save(updated);
    return Object.freeze({ ...input, state: updated });
  }
}

export class MoveFloatingTags implements Step<HostedRelease, HostedRelease> {
  readonly id = "floating-tags";
  async run(input: HostedRelease): Promise<HostedRelease> {
    const { runtime, state } = input;
    const kinds = runtime.config.floatingTags;
    if (!kinds?.length) return input;
    if (isPrerelease(state.version)) {
      runtime.log(`[npr] floating tags not moved for prerelease v${state.version}`);
      return input;
    }
    const { repository } = runtime.services;
    if (!repository.floatingTags) throw new Error("Floating tags require a repository that implements floatingTags.");
    const floatingTags = await repository.floatingTags(state.version, buildCommit(releaseArtifacts(state)) ?? state.releaseCommit, kinds);
    const updated = snapshot({ ...state, floatingTags });
    await runtime.services.store.save(updated);
    runtime.log(`[npr] floating tags at v${state.version}: ${floatingTags.join(", ") || "none"}`);
    return Object.freeze({ ...input, state: updated });
  }
}

/** Deletes the GitHub Releases of the channel beyond its `keep`, after this build is hosted; other releases pass through. */
export class PruneChannelBuilds implements Step<HostedRelease, HostedRelease> {
  readonly id = "prune";
  async run(input: HostedRelease): Promise<HostedRelease> {
    const { runtime, state } = input;
    const keep = state.channel === undefined ? undefined : runtime.config.channels?.[state.channel]?.keep;
    if (keep === undefined) return input;
    const { host, repository } = runtime.services;
    if (typeof host?.prune !== "function") throw new Error("Channel keep requires a release host that implements prune.");
    if (typeof repository.channelBuilds !== "function") throw new Error("Channel keep requires a repository that implements channelBuilds.");
    const builds = await repository.channelBuilds(state.channel!);
    const deleted = await host.prune({ builds, keep, current: state.version });
    runtime.log(`[npr] kept the newest ${keep} ${state.channel} builds; deleted ${deleted.length ? deleted.join(", ") : "none"}`);
    return input;
  }
}

/**
 * Prepares and pushes the next development version; a channel release has none and passes through unchanged. A release
 * through a pull request leaves the push to `OpenPullRequest`, and prepares nothing when its pull request exists.
 */
export class PrepareNextVersion implements Step<HostedRelease | PushedRelease, NextRelease | HostedRelease | PushedRelease> {
  readonly id = "next";
  async run(input: HostedRelease | PushedRelease, execution?: ExecutionContext): Promise<NextRelease | HostedRelease | PushedRelease> {
    const { runtime, state, release } = input;
    if (state.channel !== undefined) {
      runtime.log(`[npr] no next development version for channel release v${state.version}`);
      return input;
    }
    const { project, repository, changelog, validator, store } = runtime.services;
    const { nextVersion, releaseCommit, initialCommit, remote, branch } = state;
    const { pullRequests } = runtime.services;
    if (pullRequests) {
      const git = (...args: string[]) => scopedCommand(runtime.cwd, runtime.run, state.timezone, "next", runtime.env)("git", args);
      if ((await pullRequests.find(pullRequestBranch(state.version))).length ||
        (releaseCommit !== initialCommit && await branchContains(git, releaseCommit, { remote, branch }))) {
        runtime.log(`[npr] the pull request of v${state.version} exists or is merged; no next development version to prepare`);
        return input;
      }
    }
    if (nextVersion === undefined) throw new Error("No next development version; configure development.");
    if (![state.version, nextVersion].includes((await project.read()).version)) {
      throw new Error("Refusing to rewind a later development version.");
    }
    const existing = await repository.nextIteration(state.releaseCommit, nextVersion);
    let nextCommit: string;
    if (existing) {
      if ((await project.read()).version !== nextVersion) throw new Error("Existing development version differs.");
      await project.lockfile(await project.read());
      await validator.validate(runtime.hook("next", execution));
      await repository.unchanged(existing.tree);
      nextCommit = existing.commit;
    } else {
      const nextTree = await repository.stage(async () => {
        const context = runtime.hook("next", execution);
        await runtime.lifecycle?.invoke("next", "before", context, context.execution);
        await project.setVersion(nextVersion);
        await updateVersionReferences(runtime, "next", nextVersion, execution);
        await changelog?.next({ version: nextVersion, releasedVersion: state.version, cwd: runtime.cwd });
        await runtime.config.next?.(runtime.hook("next", execution));
        await runtime.lifecycle?.invoke("next", "after", context, context.execution);
        if ((await project.read()).version !== nextVersion) throw new Error("Next hook changed the development version.");
        await project.lockfile(await project.read());
      });
      await validator.validate(runtime.hook("next", execution));
      await unmoved(repository, state.releaseCommit);
      nextCommit = pullRequests ? await repository.commitNext(nextVersion, nextTree, state.version) : await repository.commitNext(nextVersion, nextTree);
    }
    const updated = snapshot({ ...state, nextCommit, activeStep: this.id });
    await store.save(updated);
    await repository.bundle(join(store.directory, "next.bundle"), state.version);
    if (!pullRequests) await repository.push(nextCommit);
    const next = await runtime.report(updated, "next");
    await intact(runtime.services, next);
    return Object.freeze({ kind: "next", runtime, release, state: next });
  }
}

export class VerifyRelease implements Step<NextRelease | HostedRelease | PushedRelease, ReleaseState> {
  readonly id = "verify";
  async run({ runtime }: NextRelease | HostedRelease | PushedRelease): Promise<ReleaseState> {
    return verifyRetained(runtime.log, runtime.provider, runtime.services, { containers: runtime.config.containers, env: runtime.env });
  }
}

/** Verifies a release whose pull request is opened next. */
export class VerifyPublishedRelease implements Step<NextRelease | HostedRelease | PushedRelease, VerifiedRelease> {
  readonly id = "verify";
  async run(input: NextRelease | HostedRelease | PushedRelease): Promise<VerifiedRelease> {
    const { runtime, release } = input;
    return Object.freeze({ kind: "verified", runtime, release, state: { ...input.state, ...await new VerifyRelease().run(input) } });
  }
}

/** Opens the pull request that brings a published release to its branch, with `branchUpdates: "pull-request"`. */
export class OpenPullRequest implements Step<VerifiedRelease, ReleaseState> {
  readonly id = "pull-request";
  async run({ runtime, state }: VerifiedRelease): Promise<ReleaseState> {
    const { pullRequests, repository, changelog, store } = runtime.services;
    if (state.channel !== undefined || !pullRequests) return state;
    const execute = scopedCommand(runtime.cwd, runtime.run, state.timezone, this.id, runtime.env);
    let url: string | undefined;
    try {
      url = await openPullRequest(state, {
        host: pullRequests, git: (...args) => execute("git", args), changelog, log: runtime.log,
        push: (commit) => repository.pushReleaseBranch!(state.version, commit),
      });
    } catch (error) {
      throw new Error(`Release ${state.version} is published, but its pull request could not be opened: ${(error as Error).message.replace(/(?<![.!?])$/u, ".")} ` +
        "Run the release of this version again to open it.", { cause: error });
    }
    if (url === undefined) {
      runtime.log(`[npr] no pull request for v${state.version}: ${state.branch} has its commits`);
      return state;
    }
    const opened = snapshot({ ...state, pullRequest: url });
    await store.save(opened);
    runtime.log(`[npr] pull request: ${url}`);
    await runtime.provider.output?.("pull-request", url);
    await runtime.provider.summary(`\nPull request: ${url}\n`);
    return opened;
  }
}

export async function verifyRetained(
  log: Log, provider: ExecutionProvider, services: ReleaseServices,
  registries: { readonly containers?: Configuration["containers"]; readonly env?: Environment } = {},
): Promise<ReleaseState> {
  let state = await services.store.read();
  try {
    releaseVersion(state.version);
    if (typeof state.name !== "string" || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/u.test(state.name)) {
      throw new Error("Invalid retained package name.");
    }
    await intact(services, state);
    const artifacts = releaseArtifacts(state);
    if (!state.releaseCommit || !/^[a-f0-9]{40,64}$/u.test(state.releaseCommit)) throw new Error("Missing release commit identity.");
    const commit = buildCommit(artifacts);
    if (commit !== undefined && (typeof commit !== "string" || !/^[a-f0-9]{40,64}$/u.test(commit))) {
      throw new Error("Invalid retained build commit identity.");
    }
    await services.repository.verifyTag(state.version, commit ?? state.releaseCommit);
    if (state.floatingTags !== undefined) {
      if (!Array.isArray(state.floatingTags) || !services.repository.verifyFloatingTags) {
        throw new Error("Retained floating tags cannot be verified.");
      }
      await services.repository.verifyFloatingTags(state.version, state.floatingTags);
    }
    log(`[npr] verifying: ${state.name}@${state.version}`);
    const registry = state.registry !== false;
    if (registry && !services.verifier) throw new Error("Registry verification requires a verifier.");
    const packages = artifacts.filter(packageArchive);
    if (registry && !packages.length) throw new Error("Missing retained npm package.");
    let verification: Verification = "verified";
    for (const artifact of registry ? packages : []) {
      if (await services.verifier!.verify({ ...state, name: artifact.name ?? state.name, artifact }, state.verificationOptions, log) !== "verified") {
        verification = "not-visible";
      }
    }
    if (state.containers?.length) {
      const publisher = services.containerPublisher ?? new OciContainerPublisher();
      const images = await publisher.verify(state.containers, {
        containers: registries.containers, version: state.version, env: registries.env ?? {}, log,
      });
      if (images !== "verified") verification = "not-visible";
    }
    state = snapshot({ ...state, verification, activeStep: undefined });
    await services.store.save(state);
    const message = verification === "verified" ? "verified" : "release could not be verified";
    log(`[npr] ${message}: ${state.name}@${state.version}`);
    const { attestation } = state;
    const attested = attestation ? recordedAttestations(attestation).map(({ kind, id, url }) =>
      `\nAttested ${subjectCount(attestation.subjects)} (${kind}) before publication: ${url ?? `attestation ${id}`}.\n`).join("") : "";
    await provider.summary((registry
      ? `\n## npm Release Verification\n\n${state.name}@${state.version}: ${message}.\n`
      : `\n## Release Verification\n\n${state.name}@${state.version}: ${message} without a package registry.\n`) + attested);
    return state;
  } catch (error) {
    await services.store.save({ ...state, verification: "failed", error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}
