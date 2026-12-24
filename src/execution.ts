import { readFileSync } from "node:fs";
import { appendFile, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import process from "node:process";
import type { Environment } from "./contracts.js";
import { Release } from "./release-description.js";

export type StepOutcome = "success" | "failure" | "cancelled" | "skipped";
export interface ExecutionStep {
  readonly id: string;
  readonly outcome?: StepOutcome;
  readonly conclusion?: StepOutcome;
}
export type StepHistory = Readonly<Record<string, ExecutionStep>>;
export interface ExecutionRun {
  readonly id?: string;
  readonly attempt?: string;
  readonly url?: string;
  readonly repository?: string;
  readonly workflow?: string;
  readonly event?: string;
  readonly ref?: string;
  readonly commit?: string;
}
export interface WorkflowDescription {
  readonly id: string;
  readonly steps: readonly string[];
}
export interface ExecutionAttributes {
  readonly release?: Release | null;
  readonly step: ExecutionStep;
  readonly steps: StepHistory;
  readonly workflow: WorkflowDescription;
}

function stepSnapshot(step: ExecutionStep): ExecutionStep {
  if (typeof step.id !== "string" || !step.id.trim()) throw new Error("Expected an execution step identifier.");
  for (const status of [step.outcome, step.conclusion]) {
    if (status !== undefined && !["success", "failure", "cancelled", "skipped"].includes(status)) {
      throw new Error("Invalid execution step status.");
    }
  }
  return Object.freeze({ id: step.id, outcome: step.outcome, conclusion: step.conclusion });
}

export class ExecutionContext {
  readonly provider: string;
  readonly release: Release | null;
  readonly step: ExecutionStep;
  readonly steps: StepHistory;
  readonly workflow: WorkflowDescription;
  readonly run: ExecutionRun | null;

  constructor(provider: string, attributes: ExecutionAttributes, run: ExecutionRun | null = null) {
    if (attributes.release != null && !(attributes.release instanceof Release)) throw new Error("Expected an immutable Release.");
    if (run !== null && Object.values({
      id: run.id, attempt: run.attempt, url: run.url, repository: run.repository,
      workflow: run.workflow, event: run.event, ref: run.ref, commit: run.commit,
    }).some((value) => value !== undefined && typeof value !== "string")) throw new Error("Invalid execution run metadata.");
    this.provider = provider;
    this.release = attributes.release || null;
    this.step = stepSnapshot(attributes.step);
    this.steps = Object.freeze(Object.fromEntries(Object.entries(attributes.steps)
      .map(([id, step]) => [id, stepSnapshot({ ...step, id })])));
    this.workflow = Object.freeze({ id: attributes.workflow.id, steps: Object.freeze([...attributes.workflow.steps]) });
    this.run = run === null ? null : Object.freeze({
      id: run.id, attempt: run.attempt, url: run.url, repository: run.repository,
      workflow: run.workflow, event: run.event, ref: run.ref, commit: run.commit,
    });
    Object.freeze(this);
  }

  withRelease(release: Release): ExecutionContext {
    return new ExecutionContext(this.provider, { ...this, release }, this.run);
  }
}

export interface ExecutionProvider {
  readonly name: string;
  readonly defaultBranch?: string;
  readonly timezone?: string;
  context(attributes: ExecutionAttributes): ExecutionContext;
  /** Checks the run may release from the branch; a build of a `channel`, such as `next`, may also run on a push or a `workflow_run`. */
  validateReleaseBranch(branch: string, options?: { readonly channel?: string }): void;
  /** The branch whose commit the run builds, which a detached checkout does not name. */
  readonly sourceBranch?: string;
  summary(message: string): Promise<void>;
  capture?(inputs: Environment): Promise<Environment>;
  /** Sets an output of the step that runs the release, such as the path of the SBOM for the step that attests it. The `sbom` attestation kind needs it. */
  output?(name: string, value: string): Promise<void>;
}

export class LocalExecutionProvider implements ExecutionProvider {
  readonly name: string = "local";
  readonly #environment: Environment;

  constructor(environment: Environment = process.env) {
    this.#environment = Object.freeze({ ...environment });
  }

  protected value(name: string): string | undefined { return this.#environment[name]; }
  protected runMetadata(): ExecutionRun | null { return null; }
  protected observedSteps(): StepHistory { return {}; }
  get defaultBranch(): string | undefined { return this.value("NPR_DEFAULT_BRANCH"); }
  get timezone(): string | undefined { return this.value("NPR_TIMEZONE"); }

  context(attributes: ExecutionAttributes): ExecutionContext {
    return new ExecutionContext(this.name, {
      ...attributes, steps: { ...this.observedSteps(), ...attributes.steps },
    }, this.runMetadata());
  }

  validateReleaseBranch(branch: string): void {
    if (!branch.trim()) throw new Error("Expected a release branch.");
  }

  readonly summary: (message: string) => Promise<void> = async () => {};
}

export class GitHubExecutionProvider extends LocalExecutionProvider {
  override readonly name: string = "github";
  readonly #steps: StepHistory;

  constructor(environment: Environment = process.env, observedSteps: StepHistory = {}) {
    super(environment);
    this.#steps = new ExecutionContext(this.name, {
      step: { id: "capture" }, steps: observedSteps, workflow: { id: "capture", steps: [] },
    }).steps;
  }

  protected override observedSteps(): StepHistory { return this.#steps; }

  async capture(inputs: Environment): Promise<Environment> {
    const destination = this.value("GITHUB_ENV");
    if (!destination) return inputs;
    let state = this.value("NPR_STATE_FILE");
    if (!state) {
      state = join(await mkdtemp(join(this.value("RUNNER_TEMP") || tmpdir(), "npr-invocation-")), "state.json");
      await writeFile(state, "{}", { mode: 0o600 });
    }
    const captured = Object.freeze({ ...inputs, NPR_STATE_FILE: state });
    const fields = ["NPR_SOURCE_COMMIT", "NPR_MANIFEST_VERSION", "NPR_RELEASE_DATE", "SOURCE_DATE_EPOCH", "NPR_STATE_FILE"];
    if (Object.entries(captured).some(([name, value]) =>
      !fields.includes(name) || typeof value !== "string" || /[\r\n]/u.test(value))) {
      throw new Error("Invalid release invocation exports.");
    }
    await appendFile(destination, Object.entries(captured).map(([name, value]) => `${name}=${value}\n`).join(""));
    return captured;
  }

  async output(name: string, value: string): Promise<void> {
    const destination = this.value("GITHUB_OUTPUT");
    if (!destination) return;
    if (/[\r\n]/u.test(value)) throw new Error(`The step output ${name} must be one line.`);
    await appendFile(destination, `${name}=${value}\n`);
  }

  protected override runMetadata(): ExecutionRun {
    const repository = this.value("GITHUB_REPOSITORY");
    const id = this.value("GITHUB_RUN_ID");
    const server = this.value("GITHUB_SERVER_URL");
    return {
      id, repository, attempt: this.value("GITHUB_RUN_ATTEMPT"),
      url: server && repository && id ? `${server}/${repository}/actions/runs/${id}` : undefined,
      workflow: this.value("GITHUB_WORKFLOW"), event: this.value("GITHUB_EVENT_NAME"),
      ref: this.value("GITHUB_REF"), commit: this.value("GITHUB_SHA"),
    };
  }

  /** A `workflow_run` names the branch it tested only in its event payload; its ref is the default branch. */
  get sourceBranch(): string | undefined {
    if (this.value("GITHUB_EVENT_NAME") !== "workflow_run") return /^refs\/heads\/(.+)$/u.exec(this.value("GITHUB_REF") ?? "")?.[1];
    const path = this.value("GITHUB_EVENT_PATH");
    if (!path) return undefined;
    const branch = (JSON.parse(readFileSync(path, "utf8")) as { workflow_run?: { head_branch?: unknown } }).workflow_run?.head_branch;
    return typeof branch === "string" ? branch : undefined;
  }

  override validateReleaseBranch(branch: string, { channel }: { readonly channel?: string } = {}): void {
    super.validateReleaseBranch(branch);
    const event = this.value("GITHUB_EVENT_NAME");
    const ref = this.value("GITHUB_REF") === `refs/heads/${branch}`;
    if (channel !== undefined) {
      const source = event === "workflow_run" ? this.sourceBranch : undefined;
      if (!(source === undefined ? ref : source === branch) || !["workflow_dispatch", "push", "workflow_run"].includes(event ?? "")) {
        throw new Error("Actions channel releases require a manual dispatch, push, or workflow_run on the release branch.");
      }
    } else if (event !== "workflow_dispatch" || !ref) {
      throw new Error("Actions publication requires manual dispatch from the release branch.");
    }
  }

  override readonly summary = async (message: string): Promise<void> => {
    const path = this.value("GITHUB_STEP_SUMMARY");
    if (path) await writeFile(path, message, { flag: "a" });
  };
}

export function currentExecutionProvider(environment: Environment = process.env): ExecutionProvider {
  return environment.GITHUB_ACTIONS === "true" ? new GitHubExecutionProvider(environment) : new LocalExecutionProvider(environment);
}
