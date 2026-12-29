# Execution Providers and Contexts

## Release Data Versus Execution

Steps and hooks see two kinds of data:

- `Release` (`input.release`): immutable `name`, `version`, `manifestVersion` (the manifest at capture, not the last published release), `date`, and optional `nextVersion` and `notes`. `withVersion`, `withNextVersion`, and `withNotes` return new instances.
- `ExecutionContext`: an immutable snapshot of the run, the second argument of `run(input, execution, provider)`. The third is the `ExecutionProvider` client.

| Execution Field | Meaning |
| --- | --- |
| `provider` | Provider name, not a platform client. |
| `release` | Immutable `Release`, or `null` before successful initialization. |
| `step` | Current logical step ID and any observed outcome/conclusion. |
| `steps` | Frozen snapshots of observed prior/completed steps, keyed by ID. |
| `workflow` | Frozen workflow ID and configured step identifiers. |
| `run` | Allowlisted platform run metadata, or `null` locally. |

- `outcome` and `conclusion` differ: a GitHub step can fail yet conclude successfully. Unobserved steps are absent, not skipped.
- Each invocation starts a fresh history; nested workflows share the enclosing provider and observations.
- GitHub `run` metadata has only ID, attempt, URL, repository, workflow name, event name, ref, and commit. Snapshots never contain environments, credentials, or raw event payloads, but step events and lifecycle records can, so do not serialize them.
- In legacy hooks, `context.execution` is the snapshot; `context.run` is the command executor.

## Select or Implement a Provider

By default, `GitHubExecutionProvider` is selected when the scoped `env` has `GITHUB_ACTIONS=true`, and `LocalExecutionProvider` otherwise. Pass a provider explicitly to override detection:

- `new ReleaseWorkflow({ provider })` or `Workflow.start(observer, provider)`.
- A per-run `provider` option, which overrides the configured one.
- Standalone `verify({ provider })`, which also uses it for summaries.

`ExecutionProvider` defines `name`, optional `defaultBranch`/`timezone`, `context(attributes)`, `validateReleaseBranch(branch, { channel })`, where `channel` names the channel of a build, such as `next`, `summary(message)`, and an optional `output(name, value)`, which sets an output of the release step. The [`sbom` attestations](usage.md#sbom-attestations) need `output`, and a release [through a pull request](usage.md#releases-through-pull-requests) sets `pull-request` to its URL. Implement it directly or extend `LocalExecutionProvider`, which has no summaries or outputs. The GitHub provider adds run metadata, manual-dispatch and branch validation (a [channel build](usage.md#pre-release-channels) may also run on a push or `workflow_run`), job summaries and step outputs; its optional second constructor argument takes already observed step snapshots.

A custom provider takes over execution policy, such as requiring manual dispatch on the release branch, but not repository protections, permissions, or npm authentication.

## Class-based Notifications

Add an observer in `npr.config.js` without replacing the built-in steps:

```js
import console from "node:console";
import { ReleaseWorkflow } from "npm-package-release";

class ReleaseNotifications {
  async succeeded({ execution }) {
    console.log(`Released ${execution.release.name}@${execution.release.version}`);
  }

  async failed({ id, execution, error }) {
    console.error(`Release stopped at ${id}: ${error instanceof Error ? error.message : String(error)}`);
    console.error(`Provider: ${execution.provider}`);
  }
}

export default new ReleaseWorkflow({
  observer: new ReleaseNotifications(),
});
```

`WorkflowObserver` methods are all optional:

| Method | Called |
| --- | --- |
| `started` | Before a step. |
| `completed` | After a step, with its output and observation. |
| `failed` | On failure, with the original thrown value. Initialization failures arrive with `execution.release === null`. |
| `succeeded` | Once after the workflow completes, including after a `not-visible` registry-visibility timeout. |

The built-in failure reporter always runs too; if a reporter throws, the others still run and the original error wins. A throwing `succeeded` is reported as `workflow:success` and fails the invocation without republishing. Notifications are not retried and may repeat on reruns, so give receivers a stable release key.

## Input Transport and Recovery

On GitHub, the provider passes the source commit, original manifest version, release date, source timestamp, and a private invocation-state path, holding semantic analysis or generated release notes, between steps through `GITHUB_ENV`; custom providers may implement `capture(inputs)`. A new dispatch never reuses them, and saved artifacts never restore a workflow; see [Recovery and Reconciliation](recovery.md).
