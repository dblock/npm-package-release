import console from "node:console";
import process from "node:process";
import { workspaceOptions } from "./workspaces.js";
import { command } from "./command.js";
import { Git, gitUserOptions } from "./git.js";
import { NpmPackage } from "./package.js";
import { ZipArchive } from "./zip.js";
import { GitHubAction } from "./action.js";
import { Workflow } from "./workflow.js";
import { callbackOptions, notifyReleaseFailure, releaseWithCallbacks } from "./callbacks.js";
import { lifecycleOptions } from "./lifecycle.js";
import { preflight as checkPrerequisites } from "./preflight.js";
import type { PreflightOptions, PreflightReport } from "./preflight.js";
import { currentExecutionProvider } from "./execution.js";
import { attestationKinds, verifyAttestations } from "./attestation.js";
import { channelOptions } from "./channel.js";
import { branchUpdateOptions } from "./branch-updates.js";
import { containerOptions, OciContainerPublisher } from "./container.js";
import { sbomOptions } from "./sbom.js";
import type { ExecutionContext, ExecutionProvider } from "./execution.js";
import type { Step } from "./workflow.js";
import type { Configuration, ReleaseOptions, ReleaseState, VerifyOptions } from "./contracts.js";
import {
  DirectoryReleaseStore, HookValidator, NumericPatchVersions, RegistryVisibility, releaseArtifacts,
} from "./services.js";
import {
  InitializeRelease, PrepareRelease, ValidateRelease, CommitRelease, DownloadFiles, BuildAssets, BuildArtifact, PublishArtifact,
  VerifyPreservedRelease, RecordAttestation, PushRelease, CreateHostedRelease, CheckContainers, PublishContainers, MoveFloatingTags, PruneChannelBuilds, PrepareNextVersion, VerifyRelease, VerifyPublishedRelease, OpenPullRequest, ReleaseObserver,
  artifactDirectory, branchOptions, prereleaseOptions, developmentOptions, downloadOptions, generatedOptions, floatingTagOptions, tagUpdateOptions, referenceOptions, scopedCommand, validateDestinations, verifyRetained, configurationKeys, renamedRunOptions,
} from "./steps.js";
import type { BuiltRelease, PreparedRelease } from "./steps.js";

export function prepareRelease(workflow: Workflow<ReleaseOptions, PreparedRelease>,
  config: Pick<Configuration, "assets" | "download" | "containers"> = {}): Workflow<ReleaseOptions, BuiltRelease> {
  const committed = workflow.then(new ValidateRelease()).then(new CommitRelease());
  const downloaded = config.download?.length ? committed.then(new DownloadFiles()) : committed;
  const built = config.assets !== undefined ? downloaded.then(new BuildAssets()) : downloaded;
  return (config.containers !== undefined ? built.then(new CheckContainers()) : built).then(new BuildArtifact());
}

export function finishRelease(workflow: Workflow<ReleaseOptions, BuiltRelease>,
  config: Pick<Configuration, "development" | "floatingTags" | "channels" | "containers" | "branchUpdates">): Workflow<ReleaseOptions, ReleaseState> {
  const created = workflow.then(new VerifyPreservedRelease()).then(new RecordAttestation()).then(new PublishArtifact()).then(new PushRelease()).then(new CreateHostedRelease());
  const published = config.containers !== undefined ? created.then(new PublishContainers()) : created;
  const moved = config.floatingTags !== undefined ? published.then(new MoveFloatingTags()) : published;
  const hosted = Object.values(config.channels ?? {}).some((channel) => channel.keep !== undefined) ? moved.then(new PruneChannelBuilds()) : moved;
  const next = config.development ? hosted.then(new PrepareNextVersion()) : hosted;
  return config.branchUpdates === "pull-request" ? next.then(new VerifyPublishedRelease()).then(new OpenPullRequest()) : next.then(new VerifyRelease());
}

export class ReleaseWorkflow implements Step<ReleaseOptions, ReleaseState> {
  readonly id = "npm-release";
  readonly workflow: Workflow<ReleaseOptions, ReleaseState>;
  readonly preparation: Workflow<ReleaseOptions, BuiltRelease>;

  constructor(readonly config: Configuration = {}) {
    configurationKeys(config);
    validateDestinations(config);
    config = Object.freeze({
      ...config, ...referenceOptions(config), ...floatingTagOptions(config), ...developmentOptions(config),
      ...branchOptions(config), ...sbomOptions(config), ...branchUpdateOptions(config), ...tagUpdateOptions(config), ...prereleaseOptions(config), ...containerOptions(config), ...channelOptions(config), ...downloadOptions(config), ...generatedOptions(config), ...callbackOptions(config), ...gitUserOptions(config), ...workspaceOptions(config),
    });
    this.config = config;
    this.preparation = prepareRelease(Workflow.start<ReleaseOptions>(new ReleaseObserver(), config.provider)
      .then(new InitializeRelease(config))
      .then(new PrepareRelease()), config);
    this.workflow = finishRelease(this.preparation, config);
  }

  async run(options: ReleaseOptions = {}, execution?: ExecutionContext, provider?: ExecutionProvider): Promise<ReleaseState> {
    return releaseWithCallbacks(this.config, options, (tracked) => this.workflow.run(tracked, execution, provider));
  }

  async prepare(options: ReleaseOptions = {}): Promise<BuiltRelease> {
    return this.preparation.run(lifecycleOptions(this.config, options, false));
  }

  /** Run `failureCommand` for a release that failed outside `run`, such as during preparation in Actions. */
  async notifyFailure(options: ReleaseOptions = {}): Promise<void> {
    return notifyReleaseFailure(this.config, options);
  }

  /** Check release prerequisites without editing, committing, tagging, pushing, building, or publishing. */
  async preflight(options: PreflightOptions = {}): Promise<PreflightReport> {
    return checkPrerequisites(this.config, options);
  }
}

function workflowInstance(workflow: unknown): boolean {
  return typeof workflow === "object" && workflow !== null &&
    Object.getPrototypeOf(workflow) !== Object.prototype && Object.getPrototypeOf(workflow) !== null;
}

export async function prepare<Prepared>(
  workflow: Step<ReleaseOptions, unknown> & { prepare(options: ReleaseOptions): Promise<Prepared> },
  options: ReleaseOptions = {},
): Promise<Prepared> {
  if (!workflowInstance(workflow) || typeof workflow.prepare !== "function" || typeof workflow.run !== "function") {
    throw new Error("Export a workflow instance implementing prepare and run.");
  }
  return workflow.prepare(options);
}

export async function preflight(
  workflow: { preflight(options: PreflightOptions): Promise<PreflightReport> }, options: PreflightOptions = {},
): Promise<PreflightReport> {
  if (!workflowInstance(workflow) || typeof workflow.preflight !== "function") {
    throw new Error("Export a workflow instance implementing preflight.");
  }
  return workflow.preflight(options);
}

export async function notifyFailure(
  workflow: { notifyFailure(options: ReleaseOptions): Promise<void> }, options: ReleaseOptions = {},
): Promise<void> {
  if (!workflowInstance(workflow) || typeof workflow.notifyFailure !== "function") {
    throw new Error("Export a workflow instance implementing notifyFailure.");
  }
  return workflow.notifyFailure(options);
}

export async function release<Output>(workflow: Step<ReleaseOptions, Output>, options: ReleaseOptions = {}): Promise<Output> {
  if (!workflowInstance(workflow) || !workflow.id?.trim() || typeof workflow.run !== "function") {
    throw new Error("Export a workflow instance with an id and run method.");
  }
  return workflow.run(options);
}

export async function verify(options: VerifyOptions = {}): Promise<ReleaseState> {
  renamedRunOptions(options);
  const {
    cwd = process.cwd(), artifactDirectory: directory, run = command, log = console.log, env = process.env, services = {},
    provider = currentExecutionProvider(env), attestations, repository,
  } = options;
  const kinds = attestationKinds(attestations);
  if (repository !== undefined && !kinds.length) throw new Error("repository applies to attestations.");
  const execute = scopedCommand(cwd, run, "UTC", "verify", env);
  const store = services.store || new DirectoryReleaseStore(await artifactDirectory(cwd, execute, directory));
  const state = await store.read();
  if (kinds.length) {
    await verifyAttestations({
      directory: store.directory, state, kinds, repository, run: execute, log, env,
      publisher: services.containerPublisher ?? new OciContainerPublisher(),
    });
  }
  const npm = new NpmPackage(cwd, execute);
  const publisher = state.registry === false ? null : services.publisher || npm;
  const projects = services.projects ?? (services.project ? [services.project] : releaseArtifacts(state).map((artifact) =>
    artifact?.commit !== undefined ? new GitHubAction({ cwd, run: execute, env })
      : artifact?.filename?.endsWith(".zip") ? new ZipArchive({ cwd, run: execute, env }) : npm));
  return verifyRetained(log, provider, {
    repository: services.repository || new Git(execute, { defaultBranch: state.branch, remote: state.remote }),
    project: projects[0] ?? npm, projects, publisher, store,
    verifier: publisher ? services.verifier || new RegistryVisibility(publisher) : null,
    changelog: services.changelog || null, host: services.host || null,
    validator: services.validator || new HookValidator(), versions: services.versions || new NumericPatchVersions(),
    ...(services.containerPublisher ? { containerPublisher: services.containerPublisher } : {}),
  }, { env });
}
