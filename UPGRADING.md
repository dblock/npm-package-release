# Upgrading

## 0.6.0 to 0.7.0

### Registry Outcomes

`RegistryVerifier.verify` may now return `{ verification, status }` as well as `"verified"` or `"unverified"`; standalone verification records `status` as `registryStatus` in `release.json`. `ReleaseState.registry` is `false` for releases without a registry or a `RegistryDescription` for a registry other than npm, such as the Chrome Web Store. Code that calls a verifier directly or narrows `registry` to `false` must handle both. `PackagePublisher` gains optional `bind`, `checksums`, `registry`, and `publishes` members; existing publishers and configurations need no changes.

## 0.5.0 to 0.6.0

### Development Policy

`SemanticReleaseWorkflow`'s `nextDevelopment` boolean is replaced by a `development` policy, available in both workflows; `nextDevelopment` is now rejected. Replace `nextDevelopment: true` with:

```js
import { PatchDevelopment, SemanticReleaseWorkflow } from "npm-package-release";

export default new SemanticReleaseWorkflow({ development: new PatchDevelopment() });
```

Remove `nextDevelopment: false`, the semantic default. A semantic workflow with a `next` hook but no `development` policy is now rejected instead of skipping the hook. `ReleaseWorkflow` still prepares the next patch by default; pass `development: null` to skip the next-development commit.

`VersionPolicy.select` must return only `{ version }`; returning `nextVersion` fails. Move a custom next version into a class with a `next(version)` method and pass it as `development`. Without a policy, `release.json` omits `nextVersion`.

## 0.4.0 to 0.5.0

### Workflow Files in Version References

`versionReferences` and `releaseReferences` no longer accept files under `.github/workflows/`. A workflow's `GITHUB_TOKEN` can never update workflow files, so such a release failed at push time, after publication, with `refusing to allow a GitHub App to create or update workflow ... without workflows permission`. Construction now rejects these paths and globs that can match them, such as `.github/**` or `**/*.yml`, and preparation rejects any tracked workflow file a glob selects.

Remove workflow files from these options and narrow broad globs, for example `docs/**/*.md` instead of `**/*.md` when a Markdown file lives under `.github/workflows/`. A workflow that needs the package version should read it at run time, such as from the caller's installed package. Composite actions outside `.github/workflows/`, such as `action.yml`, can stay.

## 0.1.1 to 0.2.0

### Named Git Commit Operations

Ordinary `npr.config.js` configurations need no changes. This affects code that calls or implements `ReleaseRepository` directly.

`ReleaseRepository` now requires `commitRelease(version, tree)` and `commitNext(version, tree)` alongside `commit(message, tree)`. `Git.commit` no longer parses messages such as `Prepare release 1.2.3` or `Prepare next development iteration, 1.2.4` to select release-specific reconciliation; every message is now an ordinary guarded commit. Replace:

```js
export async function commitVersions(repository, version, nextVersion, releaseTree, nextTree) {
  await repository.commit(`Prepare release ${version}`, releaseTree);
  await repository.commit(`Prepare next development iteration, ${nextVersion}`, nextTree);
}
```

With:

```js
export async function commitVersions(repository, version, nextVersion, releaseTree, nextTree) {
  await repository.commitRelease(version, releaseTree);
  await repository.commitNext(nextVersion, nextTree);
}
export async function commitCustom(repository, tree) {
  await repository.commit("Update project metadata", tree);
}
```

- `commitRelease` checks local and remote tags for the version, reuses an existing commit only when its tree matches, rejects conflicting tag targets and rewinds of later history, and creates new commits only from the captured release source.
- `commitNext` reuses an immediate remote development commit with the standard message and identical tree, or creates one.
- All three methods reject changes outside the prepared tree, and none publishes, pushes, or tags.
- The named methods write the same standard messages as before. Messages still help identify a remote next-development commit but no longer select the operation.

Custom `ReleaseRepository` adapters must add `commitRelease(version: string, tree: string): Promise<string>` and `commitNext(version: string, tree: string): Promise<string>`. Preserve version/tag identity, exact-tree guards, direct-parent checks, and no-rewind protections; do not just alias both to `commit`.

`Git` subclasses inherit both. Override them to observe the whole operation, including reuse of an existing commit:

```js
import { Git } from "npm-package-release";

export class ProjectRepository extends Git {
  async commitRelease(version, tree) {
    return super.commitRelease(version, tree);
  }
  async commitNext(version, tree) {
    return super.commitNext(version, tree);
  }
}
```

An existing `commit(message, tree)` override still sees new commits but not reuse of an existing release or development commit.
