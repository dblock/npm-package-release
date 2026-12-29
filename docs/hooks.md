# Lifecycle Hooks

Hooks add ordered behavior around the operations of `ReleaseWorkflow` or `SemanticReleaseWorkflow`. Pass an immutable `LifecycleHooks` instance:

```js
import { LifecycleHooks, ReleaseWorkflow } from "npm-package-release";

class UpdateReadme {
  id = "update-readme";

  async run({ context }) {
    await context.run("node", ["scripts/update-readme.js", context.version]);
  }
}

export default new ReleaseWorkflow({
  hooks: new LifecycleHooks()
    .after("prepare", new UpdateReadme())
    .after("next", new UpdateReadme()),
});
```

`before` and `after` return a new registry; keep the returned value. Before hooks run in registration order, then the operation, then after hooks if it succeeded.

To only run a program after a release succeeds or fails, configure [`successCommand` or `failureCommand`](usage.md#success-and-failure-commands) instead.

Edit README content with [MarkdownSection](markdown.md) rather than regular expressions. The [complete lifecycle example](../examples/lifecycle-hooks/README.md) shares its builder with [consumer tests](testing.md). To change the sequence itself, compose custom [steps](workflows.md).

## Context and Types

A hook class has a nonempty `id` and an async `run(hookContext)`. The frozen context contains:

| Property | Contents |
| --- | --- |
| `stage`, `timing` | The operation and `"before"` or `"after"`. |
| `hook`, `index` | The registered ID and one-based position within that stage and timing. |
| `execution` | The immutable [execution context](execution.md); its `release` is `null` before capture. |
| `input` | The step's input record, for before hooks. |
| `output` | The step's output record, for after hooks. |
| `context` | For `prepare` and `next` at both timings, the command-capable `HookContext` instead of `input`/`output`. |

Each is strongly typed:

```ts
import type { ReleaseHookContext, LifecycleHook } from "npm-package-release";

class InspectArchive implements LifecycleHook<"build", "after"> {
  readonly id = "inspect-archive";

  async run({ output }: ReleaseHookContext<"build", "after">): Promise<void> {
    for (const artifact of output.state.artifacts) output.runtime.log(artifact.integrity);
  }
}
```

Useful values by stage:

- After `prepare`, release notes are in `execution.release.notes`.
- In `next` hooks, `context.version` is the development version, `context.releasedVersion` the published one, and `PACKAGE_ARCHIVE` is empty in command environments.
- Semantic analysis is `output.analysis` after `analyze`, then `input.state.semantic` or `output.state.semantic` on later records.

## Stages and Order

| Invocation | Stages |
| --- | --- |
| Numeric preparation | `capture` → `prepare` → `validate` → `commit` → `build`. |
| Semantic preparation | `analyze` → `capture` → `prepare` → `semantic-decision` → `validate` → `commit` → `build`. |
| Publication | `publish` → `push` → `host` → `next` → `verify` → `success`. |
| `run` | Preparation followed by publication through success. |
| Failure | `failure`, after the built-in diagnostic reporter. |

- `build` includes installed-consumer checks, tagging, and the recovery bundle; `next` covers only development-file preparation.
- Hooks are skipped with their operation: `host` with `host: null`, `publish` without a registry, and `next` without a development policy or when an existing local development commit is reused.
- `success` and `failure` hooks surround the observer's `succeeded` and `failed` callbacks. Preparation alone never runs `success`.
- Actions runs preparation twice, before the artifact upload and during release, so preparation hooks must be repeatable.

## Edits, Failures, and Recovery

Only `prepare` and `next` hooks may edit files. They run in the same trusted staging as the version and changelog updates, around those edits, and are captured in the same commit after version and lockfile checks. Other hooks' file or index edits are rejected. No hook, package script or build command may commit or check out another commit. npr stops when one does, because the released files may not come from the tagged commit. A commit made before or during `build` stops the release before the tag, and one made by a `before publish` hook stops it before publication. A commit made later stops it at that point and is not pushed. Fix the hook, check out the release source again, and [rerun the release](recovery.md#rerun-the-release) to finish it.

A failed hook stops the release and preserves the original error. Before the release commit, the release files are [restored](usage.md#failures-before-the-release-commit). Failure observers receive `event.hook` (stage, timing, ID, and index), also saved as `failedHook` in `release.json`.

Hooks run again on reruns, including around an already published artifact, so make external effects idempotent and load the same configuration in every process. Hooks are trusted code; they cannot authorize duplicate publication, moving tags, or bypassing [output reconciliation](recovery.md).
