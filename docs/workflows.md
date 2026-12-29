# Composable Workflows

A release workflow is a class instance exported from `npr.config.js`, which the CLI, composite action, and reusable workflow all load. Everything is exported from `npm-package-release` as ESM with TypeScript declarations. Choose the smallest tool for the change:

- Replace a [service](#replace-services) to change how one part works, such as versioning, publication, or hosting.
- Add [lifecycle hooks](hooks.md) for before/after behavior around the standard sequence.
- [Compose steps](#compose-a-release) to change the sequence itself.

## Use the Standard Workflow

Export `new ReleaseWorkflow(options)` for the standard sequence. Options take service instances, `hooks`, `observer`, `provider`, and runtime settings, and are copied and frozen at construction (service instances stay mutable).

`SemanticReleaseWorkflow` adds commit analysis and generated notes, with no next-development commit by default; see [Semantic Releases](semantic.md).

Run a workflow with `npr release`, `await release(workflow, options)`, or `await workflow.run(options)`; the result is the final step's output. Run options include `cwd`, `version`, `artifactDirectory`, `run`, `log`, scoped `env`, `provider`, and `observer`. See [Execution Providers and Contexts](execution.md) for providers, run metadata, and notifications.

## Replace Services

Pass service instances to `ReleaseWorkflow(options)` or `InitializeRelease(options)`; omitted services use the defaults.

| Service | Interface | Default and Alternatives |
| --- | --- | --- |
| `repository` | `ReleaseRepository` | `Git`, with trusted staging, atomic release pushes, ref verification, optional [floating tag](usage.md#floating-tags) methods, an optional `restore()` that [restores the release files](usage.md#failures-before-the-release-commit) after a failure, and an optional `releaseNotes(version)` that reads [generated notes](changelogs.md#github-release-notes) from a release tag. |
| `project` | `PackageProject` | `NpmPackage`; [`ZipArchive`](usage.md#zip-archives) for a reproducible zip of a build directory; [`GitHubAction`](usage.md#github-actions-releases) for a build commit tagged on top of the release commit. |
| `publisher` | `PackagePublisher` | `NpmPackage`, with checksum reconciliation and exact-archive publication, under `latest` or the [patch branch](usage.md#patch-branches) dist-tag; `null` for [releases without a registry](usage.md#releases-without-a-registry). |
| `changelog` | `Changelog` | `KeepAChangelog`; `IntrideaChangelog`, [`GitHubReleaseNotes`](changelogs.md#github-release-notes), a custom class, or `null` to skip built-in notes. A changelog with `generate` produces notes once before edits; see [Changelog Templates](changelogs.md#github-release-notes). |
| `versions` | `VersionPolicy` | `NumericPatchVersions`, selecting the requested or current version. |
| `development` | `DevelopmentPolicy` | `PatchDevelopment`, choosing the next patch; `null` for no next-development commit (the `SemanticReleaseWorkflow` default). |
| `pullRequests` | `PullRequestHost` | `GitHubPullRequests`, which finds and opens the [release pull request](usage.md#releases-through-pull-requests). Used only with `branchUpdates: "pull-request"`. |
| `host` | `ReleaseHost` | `GitHubReleaseHost`, not marked latest on a [patch branch](usage.md#patch-branches), or `null` to skip hosting. A channel with `keep` needs a host with `prune`, and a `repository` with the optional `channelBuilds`. |
| `validator` | `ReleaseValidator` | `HookValidator`, running validation hooks or npm tests and lint. |
| `store` | `ReleaseStore` | `DirectoryReleaseStore`, writing diagnostic `release.json` to the recovery directory. |
| `verifier` | `RegistryVerifier` | `RegistryVisibility`, bounded lookups against the selected publisher; `null` when `publisher` is `null`. |

For example, replace next-version selection with a class:

```js
import { ReleaseWorkflow } from "npm-package-release";

class NextMinorDevelopment {
  next(version) {
    const [major, minor] = version.split(".").map(Number);
    return `${major}.${minor + 1}.0`;
  }
}

export default new ReleaseWorkflow({ development: new NextMinorDevelopment() });
```

In TypeScript, implement the matching interface, such as `DevelopmentPolicy`. Notes:

- A supplied `host` replaces GitHub repository inference.
- With `publisher: null`, `runtime.services.publisher` and `runtime.services.verifier` are `null`; custom steps must handle that.
- Another registry needs its own classes, not just a different URL.
- A project may implement `bind({ cwd, run, env })` to return a project for each invocation, and its artifact may set `commit` to the commit the release tag points at.
- Custom repositories implement `commit(message, tree)`, `commitRelease(version, tree)`, `commitNext(version, tree)`, and `nextIteration`; commits must reject files that differ from the prepared tree. See [Upgrading](../UPGRADING.md).

## Compose a Release

This configuration adds a project-specific check between building and publication:

```js
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  Workflow, ReleaseObserver, InitializeRelease, PrepareRelease, ValidateRelease,
  CommitRelease, BuildArtifact, VerifyPreservedRelease, RecordAttestation, PublishArtifact, PushRelease, CreateHostedRelease,
  PrepareNextVersion, VerifyRelease,
} from "npm-package-release";

class CheckArchiveSize {
  id = "check-archive-size";

  async run(input) {
    for (const { filename } of input.state.artifacts) {
      const path = join(input.runtime.services.store.directory, filename);
      if ((await stat(path)).size > 10_000_000) throw new Error("Archive exceeds the project size limit.");
    }
    return input;
  }
}

const config = {};
const preparation = Workflow.start(new ReleaseObserver())
  .then(new InitializeRelease(config))
  .then(new PrepareRelease())
  .then(new ValidateRelease())
  .then(new CommitRelease())
  .then(new BuildArtifact())
  .then(new CheckArchiveSize());

const publication = preparation
  .then(new VerifyPreservedRelease())
  .then(new RecordAttestation())
  .then(new PublishArtifact())
  .then(new PushRelease())
  .then(new CreateHostedRelease())
  .then(new PrepareNextVersion())
  .then(new VerifyRelease());

class ProjectRelease {
  id = "project-release";
  async prepare(options) { return preparation.run(options); }
  async run(options) { return publication.run(options); }
}

export default new ProjectRelease();
```

Actions calls `prepare` and uploads its artifacts before calling `run`, which repeats preparation. A class with only `run` works with `npr release`. Report whole-release success only from `run`, as `ReleaseWorkflow` does.

### Steps and Types

A `Step<Input, Output>` has a stable, nonempty `id` and `run(input, execution?, provider?): Promise<Output>`, where the optional arguments are the [execution snapshot](execution.md) and provider client. Workflows are steps and can be nested. Each `then` returns a new workflow; duplicate step IDs fail at construction.

Built-in records are frozen and typed by stage, from initialized to next-development; for example, `PublishArtifact` requires a `BuiltRelease`.

In TypeScript, declare `class CheckArchiveSize implements Step<BuiltRelease, BuiltRelease>` to reject an incompatible order at compile time. Compile TypeScript configuration to ESM before passing it to `--config`.

### Ordering and Safety

Custom workflows may add, replace, omit, or reorder compatible steps. For example, `VerifyRelease` accepts pushed, hosted, or next-development records, so hosting and next-development can be omitted. The standard workflows add `DownloadFiles` after `CommitRelease` only when `download` is configured, `BuildAssets` before `BuildArtifact` only when `assets` is configured, `MoveFloatingTags` after `CreateHostedRelease` only when `floatingTags` is configured, `PruneChannelBuilds` after them only when a [channel](usage.md#pre-release-channels) sets `keep`, `PrepareNextVersion` only when `development` is not `null`, and `VerifyPublishedRelease` and `OpenPullRequest` last only with [`branchUpdates: "pull-request"`](usage.md#releases-through-pull-requests). `PrepareNextVersion` passes a [channel build](usage.md#pre-release-channels) through unchanged.

Types describe data dependencies only; a custom workflow owns any safety guarantee it bypasses. See [DESIGN.md](../DESIGN.md#composition-boundaries).

### Observers and Diagnostics

Start compositions with `ReleaseObserver`, which logs steps and records the active and failing step in `release.json`. When a step fails before the release commit, it also [restores the release files](usage.md#failures-before-the-release-commit). The runner stops on the first failure without retrying. Custom observers supplement it; see [Class-based Notifications](execution.md#class-based-notifications).

Custom steps save diagnostics with `runtime.services.store.save(state)`, or `runtime.report(state, phase)` to also log. `verify({ services })` accepts replacement services; `npr verify` uses the defaults. See [Recovery and Reconciliation](recovery.md).
