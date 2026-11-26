import type { ExecutionContext, ExecutionProvider } from "./execution.js";
import type { WorkflowObserver } from "./workflow.js";
import type { SemanticPlan } from "./semantic.js";
import type { LifecycleHooks, LifecycleHookFailure } from "./lifecycle.js";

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
export type Verification = "verified" | "unverified";
/** A verification result with the registry's own status, such as a store review state. */
export interface RegistryOutcome { readonly verification: Verification; readonly status: string }
/** JSON-safe, credential-free identification of a registry other than npm, recorded in `release.json`. */
export interface RegistryDescription { readonly kind: string; readonly name: string; readonly [field: string]: string }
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
  readonly registry?: false | RegistryDescription;
  readonly registryStatus?: string;
  readonly phase: string;
  readonly activeStep?: string;
  readonly preparedTree?: string;
  readonly releaseCommit?: string;
  /** Archives built by the projects, in project order. */
  readonly artifacts?: readonly Artifact[];
  /** The single archive retained by releases before projects, read as `artifacts: [artifact]`. */
  readonly artifact?: Artifact;
  readonly nextCommit?: string;
  readonly floatingTags?: readonly string[];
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
export interface ReleaseConfig extends Partial<ReleaseServices> {
  readonly hooks?: LifecycleHooks;
  readonly observer?: WorkflowObserver;
  readonly provider?: ExecutionProvider;
  readonly branch?: string;
  readonly remote?: string;
  readonly timezone?: string;
  readonly versionReferences?: Readonly<Record<string, readonly RegExp[]>>;
  readonly releaseReferences?: Readonly<Record<string, readonly RegExp[]>>;
  readonly floatingTags?: readonly FloatingTag[];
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
  readonly version?: string;
  readonly artifacts?: string;
  readonly run?: Command;
  readonly log?: Log;
  readonly env?: Environment;
}

export interface ReleaseRepository {
  readonly branch: string;
  readonly remote: string;
  readonly initialCommit: string;
  initialize(sourceCommit?: string): Promise<void>;
  clean(): Promise<void>;
  current(expected: string, version?: string): Promise<void>;
  stage(edits: () => Promise<void>): Promise<string>;
  unchanged(tree: string): Promise<void>;
  commit(message: string, tree: string): Promise<string>;
  commitRelease(version: string, tree: string): Promise<string>;
  commitNext(version: string, tree: string): Promise<string>;
  nextIteration(releaseCommit: string, nextVersion: string): Promise<{ readonly commit: string; readonly tree: string } | null>;
  tag(version: string, commit?: string): Promise<void>;
  bundle(path: string, version: string): Promise<void>;
  push(commit: string, version?: string, tagCommit?: string): Promise<void>;
  verifyTag(version: string, commit: string): Promise<void>;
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
  /** Returns a publisher for each invocation's directory, command runner, and environment. */
  bind?(context: ProjectContext): PackagePublisher;
  /** `false` when the registry reports versions but no archive checksums, so reconciliation is by version only. */
  readonly checksums?: false;
  /** Recorded in `release.json` so standalone verification can find a registry other than npm. */
  readonly registry?: RegistryDescription;
  /** Whether the publisher publishes a retained archive; npm `.tgz` packages when omitted. */
  publishes?(artifact: Artifact): boolean;
  view(name: string, version: string): Promise<RegistryMetadata | null>;
  publish(archive: string): Promise<void>;
}
export interface Changelog {
  release(identity: { readonly version: string; readonly date: string; readonly cwd?: string }): Promise<string>;
  next(identity: { readonly version: string; readonly releasedVersion: string; readonly cwd?: string }): Promise<void>;
}
export interface VersionPolicy {
  select(current: string, requested?: string): { readonly version: string };
}
export interface DevelopmentPolicy {
  /** The development version that follows a release, committed after the release. */
  next(version: string): string;
}
export interface ReleaseHost {
  create(release: ReleaseIdentity, artifact: { readonly archive: string; readonly notes: string }): Promise<void>;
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
    options: VerificationOptions, log: Log): Promise<Verification | RegistryOutcome>;
}
export interface ReleaseServices {
  readonly repository: ReleaseRepository;
  readonly project: PackageProject;
  /** Projects released together, in build order; the first sets the version. Defaults to `[project]`. */
  readonly projects?: readonly PackageProject[];
  readonly publisher: PackagePublisher | null;
  readonly changelog: Changelog | null;
  readonly versions: VersionPolicy;
  /** Prepares the next development version after a release; `null` releases without one. */
  readonly development?: DevelopmentPolicy | null;
  readonly host: ReleaseHost | null;
  readonly validator: ReleaseValidator;
  readonly store: ReleaseStore;
  readonly verifier: RegistryVerifier | null;
}
export interface VerifyOptions extends ReleaseOptions {
  readonly services?: Partial<ReleaseServices>;
}
