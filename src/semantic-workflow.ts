import { gitUserOptions } from "./git.js";
import { namesChannel } from "./channel.js";
import { branchUpdateOptions, releasedFrom } from "./branch-updates.js";
import process from "node:process";
import { valid } from "semver";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { command } from "./command.js";
import { generatedChangelog } from "./changelog.js";
import { Workflow } from "./workflow.js";
import { GitHubAction } from "./action.js";
import { currentExecutionProvider } from "./execution.js";
import { containerOptions } from "./container.js";
import { prepareRelease, finishRelease } from "./release.js";
import { callbackOptions, notifyReleaseFailure, releaseWithCallbacks } from "./callbacks.js";
import { lifecycleOptions } from "./lifecycle.js";
import { preflight } from "./preflight.js";
import type { PreflightOptions, PreflightReport } from "./preflight.js";
import { snapshot } from "./services.js";
import { sbomOptions } from "./sbom.js";
import { GitHistory, SemanticRelease, SemanticDecision, prereleaseVersion, semanticPlan } from "./semantic.js";
import {
  InitializeRelease, PrepareRelease,
  ReleaseRuntime, ReleaseObserver, configuredProjects, developmentOptions, downloadOptions, generatedOptions, floatingTagOptions, tagUpdateOptions, referenceOptions, releaseRepository, scopedCommand, validateDestinations, configurationKeys, unlistedNotes,
} from "./steps.js";
import type { Step } from "./workflow.js";
import type { ExecutionContext, ExecutionProvider } from "./execution.js";
import type { SemanticServices } from "./semantic.js";
import type { Changelog, Configuration, ReleaseOptions, ReleaseState } from "./contracts.js";
import type { BuiltRelease, InitializedRelease, PreparedRelease } from "./steps.js";

export interface SemanticReleaseConfig extends Omit<Configuration, "changelog">, Partial<SemanticServices> {
  readonly changelog?: Changelog | null;
}
const SEMANTIC_SERVICES: readonly string[] = Object.keys({
  history: true, analyzer: true, selector: true, notes: true,
} satisfies Record<keyof SemanticServices, true>);
export interface AnalyzedReleaseOptions extends ReleaseOptions {
  readonly analysis: SemanticDecision;
}

export class AnalyzeSemanticRelease implements Step<ReleaseOptions, AnalyzedReleaseOptions> {
  readonly id = "analyze";
  constructor(readonly config: SemanticReleaseConfig = {}) {}
  async run(options: ReleaseOptions, execution?: ExecutionContext, injectedProvider?: ExecutionProvider): Promise<AnalyzedReleaseOptions> {
    rejectChannel(options.version);
    const { cwd = process.cwd(), run = command, env = process.env } = options;
    const execute = scopedCommand(cwd, run, this.config.timezone || "UTC", "analyze", env);
    const { branchUpdates, remote = "origin" } = this.config;
    const requested = options.version?.trim();
    if (branchUpdates === "pull-request" && !env.NPR_SOURCE_COMMIT && requested && valid(requested)) {
      const provider = options.provider || injectedProvider || this.config.provider || currentExecutionProvider(env);
      const repository = await releaseRepository({ ...this.config, changelog: null }, cwd, execute, provider);
      await repository.resume?.(requested);
    }
    const head = env.NPR_SOURCE_COMMIT || (await execute("git", ["rev-parse", "HEAD"])).trim();
    const saved = env.NPR_STATE_FILE ? JSON.parse(await readFile(env.NPR_STATE_FILE, "utf8")) : {};
    if (!saved || typeof saved !== "object" || Array.isArray(saved) ||
      Object.keys(saved).some((key) => key !== "analysis")) throw new Error("Invalid invocation analysis state.");
    const semantic = new SemanticRelease({
      history: this.config.history || new GitHistory(execute, remote, branchUpdates),
      analyzer: this.config.analyzer, selector: this.config.selector, notes: this.config.notes,
    });
    let version = options.version?.trim() || undefined;
    let analysis = saved.analysis ? new SemanticDecision(saved.analysis) : await semantic.analyze(head, version ?? null);
    if (branchUpdates !== undefined && branchUpdates !== "push" && version === undefined) {
      // Without a version, a rerun finishes the release already made from this commit, whatever version it was given.
      if (saved.analysis) version = analysis.explicitVersion ?? undefined;
      else {
        const released = await releasedFrom((...args) => execute("git", args), head, remote);
        if (released !== undefined && released !== analysis.version) analysis = await semantic.analyze(head, version = released);
      }
    }
    analysis.check(head, analysis.version, version ?? null);
    if (!analysis.releasable) throw new Error("Nothing to release: no release-eligible commits.");
    return Object.freeze({ ...options, ...(version === undefined ? {} : { version }), analysis });
  }
}

export class GeneratedChangelog implements Changelog {
  constructor(readonly decision: SemanticDecision, readonly path = "CHANGELOG.md") {}
  async release({ version, date, cwd }: { version: string; date: string; cwd?: string }): Promise<string> {
    this.decision.check(this.decision.head, version);
    if (!this.decision.notes) throw new Error("Semantic release notes are missing.");
    const path = resolve(cwd || ".", this.path);
    let source = "# Changelog\n";
    try { source = await readFile(path, "utf8"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const updated = generatedChangelog(source, { version, date, notes: this.decision.notes });
    if (updated !== source) await writeFile(path, updated);
    return this.decision.notes;
  }
  async next(): Promise<void> {}
  /** The notes come from commits, so a tag-only release takes nothing that its branch would keep as unreleased. */
  async checkDated(): Promise<void> {}
}

/** Semantic releases choose numeric versions, so a version naming a channel, such as next, fails. */
function rejectChannel(version: string | undefined): void {
  if (namesChannel(version?.trim())) throw new Error("SemanticReleaseWorkflow does not support prerelease channels; use ReleaseWorkflow.");
}

function numericNotesOnly(config: SemanticReleaseConfig): void {
  if (typeof config?.changelog?.generate === "function") {
    throw new Error("SemanticReleaseWorkflow does not support changelogs that generate notes, such as GitHubReleaseNotes; use ReleaseWorkflow.");
  }
}

function unchangedChangelog(config: SemanticReleaseConfig): void {
  if (config?.tagUpdates === "none" && config.changelog === undefined) {
    throw new Error('tagUpdates: "none" releases the source commit as it is, so a semantic release cannot write its notes to the changelog; set changelog: null.');
  }
}

function defaultBranchOnly(config: SemanticReleaseConfig): void {
  if (config && typeof config === "object" && (config.branches !== undefined || config.distTag !== undefined)) {
    throw new Error("SemanticReleaseWorkflow does not support branches: it releases only from the default branch.");
  }
  if (config && typeof config === "object" && config.prereleaseDistTag !== undefined) {
    throw new Error("SemanticReleaseWorkflow does not support prereleases; use ReleaseWorkflow.");
  }
  if (config && typeof config === "object" && config.channels !== undefined) {
    throw new Error("SemanticReleaseWorkflow does not support prerelease channels; use ReleaseWorkflow.");
  }
}

export class InitializeSemanticRelease implements Step<AnalyzedReleaseOptions, InitializedRelease> {
  readonly id = "capture";
  constructor(readonly config: SemanticReleaseConfig = {}) {}
  async run(options: AnalyzedReleaseOptions, execution?: ExecutionContext, provider?: ExecutionProvider): Promise<InitializedRelease> {
    defaultBranchOnly(this.config);
    numericNotesOnly(this.config);
    unchangedChangelog(this.config);
    rejectChannel(options.version);
    const { analysis } = options;
    if (!analysis.releasable) throw new Error("Nothing to release: no release-eligible commits.");
    const { cwd = process.cwd(), run = command, env = process.env } = options;
    const execute = scopedCommand(cwd, run, this.config.timezone || "UTC", "analyze", env);
    analysis.check(env.NPR_SOURCE_COMMIT || (await execute("git", ["rev-parse", "HEAD"])).trim(),
      analysis.version, options.version?.trim() || null);
    // The analysis services are not release configuration.
    const release = Object.fromEntries(Object.entries(this.config).filter(([key]) => !SEMANTIC_SERVICES.includes(key)));
    const config: Configuration = {
      ...release, ...developmentOptions(this.config, null), changelog: this.config.changelog === undefined ? new GeneratedChangelog(analysis) : this.config.changelog,
    };
    const input = await new InitializeRelease(config).run({ ...options, version: analysis.version! }, execution, provider);
    if (prereleaseVersion(input.state.previousVersion)) {
      throw new Error("Semantic releases do not support prerelease versions; set a numeric package version, or use ReleaseWorkflow.");
    }
    analysis.check(input.state.initialCommit, input.state.version);
    const state = snapshot({
      ...input.state, semantic: semanticPlan({ decision: analysis }),
    });
    const runtime = new ReleaseRuntime(config, input.runtime.cwd, input.runtime.run, input.runtime.log,
      input.runtime.env, input.runtime.services, state, input.runtime.provider, input.runtime.lifecycle);
    await runtime.services.store.save(state);
    if (runtime.env.NPR_STATE_FILE) await writeFile(runtime.env.NPR_STATE_FILE, JSON.stringify({ analysis }), { mode: 0o600 });
    return Object.freeze({ ...input, state, runtime });
  }
}

export class ValidateSemanticDecision implements Step<PreparedRelease, PreparedRelease> {
  readonly id = "semantic-decision";
  async run(input: PreparedRelease): Promise<PreparedRelease> {
    const decision = input.state.semantic?.decision;
    if (!decision) throw new Error("Semantic decision is missing.");
    decision.check(input.state.initialCommit, input.release.version);
    const notes = input.runtime.services.changelog === null ? unlistedNotes(input.release.version) : decision.notes;
    if (input.notes !== notes) throw new Error("Prepared notes differ from semantic decision.");
    return input;
  }
}

export class SemanticReleaseWorkflow implements Step<ReleaseOptions, ReleaseState> {
  readonly id = "npm-semantic-release";
  readonly config: SemanticReleaseConfig;
  readonly preparation: Workflow<ReleaseOptions, BuiltRelease>;
  readonly workflow: Workflow<ReleaseOptions, ReleaseState>;

  constructor(config: SemanticReleaseConfig = {}) {
    configurationKeys(config, SEMANTIC_SERVICES);
    validateDestinations(config);
    defaultBranchOnly(config);
    numericNotesOnly(config);
    unchangedChangelog(config);
    if (configuredProjects(config).some((project) => project instanceof GitHubAction)) {
      throw new Error("SemanticReleaseWorkflow does not support GitHubAction: its release tags are not on the default branch history.");
    }
    if (config.workspaces !== undefined) throw new Error("SemanticReleaseWorkflow does not support workspaces.");
    config = Object.freeze({
      ...config, ...referenceOptions(config), ...floatingTagOptions(config), ...developmentOptions(config, null), ...sbomOptions(config), ...branchUpdateOptions(config), ...tagUpdateOptions(config), ...downloadOptions(config), ...generatedOptions(config), ...callbackOptions(config), ...gitUserOptions(config), ...containerOptions(config),
    });
    this.config = config;
    this.preparation = prepareRelease(Workflow.start<ReleaseOptions>(new ReleaseObserver(), config.provider)
      .then(new AnalyzeSemanticRelease(config))
      .then(new InitializeSemanticRelease(config))
      .then(new PrepareRelease())
      .then(new ValidateSemanticDecision()), config);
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

  /** Check release prerequisites without changes; the release tag is unknown until analysis, so tag rules are skipped. */
  async preflight(options: PreflightOptions = {}): Promise<PreflightReport> {
    rejectChannel(options.version);
    return preflight(this.config, options, { semantic: true });
  }
}
