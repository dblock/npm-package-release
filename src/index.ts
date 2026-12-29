import metadata from "../package.json" with { type: "json" };

export const version = metadata.version;
export { release, verify, prepare, preflight, notifyFailure } from "./release.js";
export type { PreflightOptions, PreflightReport } from "./preflight.js";
export { releaseChangelog, nextChangelog } from "./changelog.js";
export type { ChangelogTemplate } from "./changelog.js";
export { MarkdownSection } from "./markdown.js";
export type * from "./contracts.js";
export { Workflow } from "./workflow.js";
export { LifecycleHooks } from "./lifecycle.js";
export type {
  LifecycleHook, ReleaseHookContext, ReleaseSteps, ReleaseStep, HookTiming, LifecycleHookFailure, LifecycleFailure,
} from "./lifecycle.js";
export type { Step, StepEvent, WorkflowObserver, WorkflowRunOptions } from "./workflow.js";
export { ContainerTarget, OciContainerPublisher } from "./container.js";
export type { ContainerAuth, ContainerTargetOptions, ContainerPublisher, ContainerRelease, RegistryClientFactory } from "./container.js";
export { RegistryClient, RegistryCredentials, RegistryError } from "./container-registry.js";
export type { ContainerRepositoryClient } from "./container-registry.js";
export { Release } from "./release-description.js";
export type { ReleaseDescription } from "./release-description.js";
export { ExecutionContext, LocalExecutionProvider, GitHubExecutionProvider, currentExecutionProvider } from "./execution.js";
export type {
  ExecutionProvider, ExecutionAttributes, ExecutionStep, StepHistory, StepOutcome, ExecutionRun, WorkflowDescription,
} from "./execution.js";
export { Git, buildCommitMessage, floatingTagNames } from "./git.js";
export { NpmPackage } from "./package.js";
export { bootstrap, reserve, trust } from "./bootstrap.js";
export type { BootstrapOptions, InteractiveCommand } from "./bootstrap.js";
export { ReleaseAssets } from "./assets.js";
export type { ReleaseAssetsOptions, ReleaseAssetFile, ReleaseAssetInventory } from "./assets.js";
export { ArtifactDownload, Download, ReleaseAssetDownload, UrlDownload } from "./download.js";
export type {
  DownloadedFile, Downloader, DownloadRecordFile, DownloadWriter,
} from "./download.js";
export { DESTINATIONS, Channel } from "./channel.js";
export type { Destination } from "./channel.js";
export { ATTESTATION_KINDS, ATTESTATION_SUBJECTS, attestationKinds } from "./attestation.js";
export { SBOM_FORMATS } from "./sbom.js";
export type { GeneratedSbom, ReleaseSbom, SbomFormat } from "./sbom.js";
export type { AttestationKind, AttestationReference, AttestationSubject, ReleaseAttestation } from "./attestation.js";
export { ZipArchive } from "./zip.js";
export type { ZipArchiveOptions, ZipEntry } from "./zip.js";
export { GitHubAction, actionEntryPoints } from "./action.js";
export type { GitHubActionOptions, ActionBuild } from "./action.js";
export {
  NumericPatchVersions, PatchDevelopment, MarkdownChangelog, KeepAChangelog, IntrideaChangelog,
  GitHubPullRequests, GitHubReleaseHost, GitHubReleaseNotes, HookValidator, DirectoryReleaseStore, RegistryVisibility,
} from "./services.js";
export {
  InitializeRelease, PrepareRelease, ValidateRelease, CommitRelease, DownloadFiles, BuildAssets, BuildArtifact, VerifyPreservedRelease,
  RecordAttestation, PublishArtifact, PushRelease, CreateHostedRelease, CheckContainers, PublishContainers, MoveFloatingTags, PruneChannelBuilds, PrepareNextVersion, VerifyRelease, VerifyPublishedRelease, OpenPullRequest, ReleaseRuntime, ReleaseObserver,
} from "./steps.js";
export type {
  ReleaseContext, InitializedRelease, PreparedRelease, ValidatedRelease, CommittedRelease, BuiltRelease,
  PublishedRelease, PushedRelease, HostedRelease, NextRelease,
} from "./steps.js";
export { ReleaseWorkflow } from "./release.js";
export {
  SemanticRelease, SemanticDecision, GitHistory, ConventionalCommits, SemanticVersionSelector, GeneratedReleaseNotes,
} from "./semantic.js";
export type {
  ReleaseType, SemanticCommit, SemanticTag, SemanticHistoryData, SemanticHistory, CommitAnalyzer, SemanticSelection,
  SemanticVersionPolicy, SemanticNotes, SemanticServices, SemanticDecisionData, SemanticPlan, ParsedCommit, ReleaseRule,
} from "./semantic.js";
export {
  SemanticReleaseWorkflow, AnalyzeSemanticRelease, InitializeSemanticRelease, GeneratedChangelog, ValidateSemanticDecision,
} from "./semantic-workflow.js";
export type { SemanticReleaseConfig, AnalyzedReleaseOptions } from "./semantic-workflow.js";
