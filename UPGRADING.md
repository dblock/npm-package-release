# Upgrading

## 0.8.0 to 0.9.0

### Image Attestations

`attestations: build-provenance` now also attests the [container images](docs/usage.md#container-images) that a stable release publishes. Workflows and `npr.config.js` need no change.

`npr verify --attestations build-provenance` checks the images too. It fails for a release made before 0.9.0 that published images, because they were not attested. Check the files of such a release with `gh attestation verify`, as [Build Provenance Attestations](docs/usage.md#build-provenance-attestations) shows.

For a custom `ContainerPublisher`, add an `index` method that returns the bytes of the image index under the version tag. With a custom registry client, add a `manifest` method that returns the bytes of a manifest by digest. Without them, only this check of the images fails.

A custom `ContainerPublisher` must also return the same images and digests from `publish` as from `check`. The release fails after publication if they differ.

### SBOM

The new [`sbom`](docs/usage.md#sbom) configuration key and the [`sbom`](docs/usage.md#sbom-attestations) attestation kind are optional. Releases do not change for a project that uses neither. The key is the path of an SBOM that your project builds, or [`{ generate: "cyclonedx" }`](docs/usage.md#generate-an-sbom) to generate one. A workflow of your own that calls `npr prepare`, `actions/attest` and `npr release` needs a second attest step for `sbom`, as [`action.yml`](action.yml) shows.

A custom `ExecutionProvider` needs an `output(name, value)` method for the `sbom` attestation kind. npr calls it with `sbom` and the path of the file, which your attest step needs. Without the method, a release that asks for `sbom` attestations stops before it changes anything. `LocalExecutionProvider` has no such method.

The optional [`include`](docs/usage.md#include-your-own-files) list of a generated SBOM adds CycloneDX files of your own. Its globs also match a file whose name is the glob itself, and they refuse malformed syntax that `assets` accepts.

In TypeScript, the `sbom` key of `Configuration` is a `string` or a `GeneratedSbom`. `AttestationKind` and `ATTESTATION_KINDS` have the new value `sbom`. So the `kind` of the `ReleaseAttestation` in `release.json` can be `sbom`. With both kinds, it is `build-provenance`, and the new `sbom` field has the ID and URL of the other attestation. The error of `npr verify --attestations` now names the kind that is missing.

### Releases Through Pull Requests

A release can now [open a pull request](docs/usage.md#releases-through-pull-requests) instead of pushing to its branch, with `branchUpdates: "pull-request"`. Nothing changes without that line, except that [GitHub Release Notes](docs/changelogs.md#github-release-notes), channel notes and [semantic releases](docs/semantic.md) leave out release pull requests. npr knows them by the title `Release X.Y.Z`.

### Generated Files

A leading `!` in a [`generatedFiles`](docs/usage.md#package-contents) glob no longer negates it. An entry such as `!foo.js` exempted almost every packed file from the comparison with Git. Now it matches only a file with that exact name, so it usually matches nothing, and npr does not report that. Remove such entries, and list only the files that your build writes. Also replace an entry such as `!(foo.js)`, which still matches every top-level file except `foo.js`. A release that depended on one now fails before tagging and names the files that are not in Git or differ from it.

A leading `#` made an entry a comment. Now `#foo.js` matches a file with that name.

### Exact Channel Versions

A `version` input or `--release-version` that is a build of a declared [channel](docs/usage.md#pre-release-channels), such as `1.2.0-next.14` with a channel named `next`, now releases that build. Before, it was an ordinary prerelease, which was pushed to the branch and published to npm. It must be the next build of the commit. For a manual prerelease, use a name that is not a channel, such as `1.2.0-rc.1`.

A custom `repository` gets the exact version as a new third argument of `channelVersion`. The release stops if the method returns another version.

## 0.7.0 to 0.8.0

### Shared Names

Public names now match the [shared names](https://github.com/dblock/releases-as-code/blob/master/design/names.md) of the Releases as Code libraries. The old names are removed and have no aliases. What a release does is unchanged.

| Where | Old | New |
| --- | --- | --- |
| CLI | `--version X.Y.Z` | `--release-version X.Y.Z` |
| CLI | `--artifacts DIR` | `--artifact-directory DIR` |
| Run options | `artifacts` | `artifactDirectory` |
| Configuration and `Git` options | `branch` | `defaultBranch` |
| Configuration | `generated` | `generatedFiles` |
| Hook step and state step | `initialize` | `capture` |
| `verification` value and `NPR_VERIFICATION` | `unverified` | `not-visible` |
| Type | `ReleaseConfig` | `Configuration` |
| Types | `LifecycleStages`, `LifecycleStage`, `LifecycleContext` | `ReleaseSteps`, `ReleaseStep`, `ReleaseHookContext` |
| Channels | `ChannelDestination`, `CHANNEL_DESTINATIONS` | `Destination`, `DESTINATIONS` |
| Testing | `TestPublisher`, `TestReleaseHost`, `TestGitHubDownloader` | `SimulatedRegistry`, `SimulatedReleaseHost`, `SimulatedGitHubDownloader` |
| `ReleaseTestProject` | `create({ branch })`, `.branch`, `.artifacts` | `create({ defaultBranch })`, `.defaultBranch`, `.artifactDirectory` |

`npr --version` still prints the installed version. The `version` input of the reusable workflow and the Action is unchanged.

Old names fail with an error, including configuration keys, `Git` and `ReleaseTestProject.create` options, and `artifacts` in run options. Code that compares `verification` with `unverified` no longer matches.

The reusable workflow passes the new flags to the installed package. Update the workflow tag and the `npm-package-release` version in your lockfile together.

### Stricter Checks

- Unknown settings fail by name, such as a misspelled configuration key or service option. Remove keys that earlier versions ignored.
- A version must be higher than every release tagged on the current branch's history. See [Release Versions](docs/usage.md#release-versions).
- A [floating tag](docs/usage.md#floating-tags) on a commit without a release tag of its line now fails before anything changes, not after publication.
- With `changelog: null`, the release notes are `Release X.Y.Z.` instead of empty. `SemanticReleaseWorkflow` now accepts `changelog: null`.
- `SOURCE_DATE_EPOCH` is always the committer time of the source commit. A value you set is ignored.
- A release that fails before its commit restores the files it edited, instead of leaving them. See [Failures Before the Release Commit](docs/usage.md#failures-before-the-release-commit).

### Channel Builds and `branches`

Channel builds now also come from the branches in `branches`, which were rejected before. The list replaces the default branch, as for releases: if `branches` leaves out the default branch, builds from it now fail. Add the default branch to the list to keep building from it, or remove it from your `workflow_run` filter, `push` trigger and composite action condition. With `npm` in `destinations`, they use the `CHANNEL-BRANCH` dist-tag. To build after CI, pass the same branches in the new `branches` input of the reusable workflow. If you use the composite action, extend the `head_branch` condition as in [Composite Action](docs/usage.md#composite-action).

## 0.6.0 to 0.7.0

### GitHub Release Notes

To publish GitHub's generated pull request notes instead of a changelog file, replace your changelog with `GitHubReleaseNotes`:

```js
import { GitHubReleaseNotes, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({ changelog: new GitHubReleaseNotes() });
```

Preparation then calls GitHub with the `GH_TOKEN` that both Actions interfaces already pass to it, and leaves any changelog file untouched. See [GitHub Release Notes](docs/changelogs.md#github-release-notes). Existing configurations are unchanged. The SDK changes are additive: `Changelog` gains an optional `generate` method, `release` may receive `notes`, and `ReleaseRuntime` takes an optional trailing `generatedNotes` argument.

### Package Contents

Every file in the npm tarball must now match Git at the release commit. If your package ships build output that Git ignores, such as a compiled `dist/`, list it in `generated`, or the release fails before tagging or publishing with the files to add:

```js
import { ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({ generated: ["dist/**"] });
```

Files under `download` directories need no entry. See [Package Contents](docs/usage.md#package-contents).

### Release Workflow Permissions

The reusable `release.yml` now needs `actions: read`, so that [artifact downloads](docs/usage.md#download-files-built-elsewhere) and the check of the prepublication upload can read the run's artifacts. It no longer declares permissions of its own and uses the ones your caller grants. So add `actions: read` to your caller's permissions when you upgrade, and keep declaring them: a caller without `permissions` passes the repository's default token permissions to the job. To create [build provenance attestations](docs/usage.md#build-provenance-attestations), also grant `attestations: write`.

```yaml
permissions:
  actions: read
  contents: write
  id-token: write
```

Composite action callers need `actions: read` only to download artifacts.

### Version References

A `versionReferences` or `releaseReferences` capture followed by `-` or `+` and a letter or digit now fails, because replacing it would leave a [prerelease](docs/usage.md#prerelease-versions) suffix such as `-rc.1` behind. If a pattern fails, capture the whole version with `(?<version>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)`.

### Build Command

The reusable `release.yml` replaces the `build` boolean input with `build-command`, a shell command run in the same place. Callers that passed `build: true` now pass the command instead:

```yaml
    with:
      build-command: npm run build
```

A caller that still passes `build` fails, because GitHub rejects inputs a reusable workflow doesn't declare. Callers that didn't pass `build` need no change.

### Release Branch Checks

The reusable `release.yml` now checks out the dispatched branch instead of always the default branch, and no longer skips the job on other branches. The CLI makes the decision: a dispatch from a branch that is not the default, or not listed in [`branches`](docs/usage.md#patch-branches), fails in Prepare Release with `Release checkout must be on the configured default branch.` Nothing changes for releases from the default branch.

If you use the composite action, check out `${{ github.ref }}` as in the [example](examples/action-release.yml) to release from a patch branch. The Actions error for a mismatched dispatch now reads `Actions publication requires manual dispatch from the release branch.`

### Custom Steps After `PrepareNextVersion`

`PrepareNextVersion` passes a [channel build](docs/usage.md#pre-release-channels) through unchanged, so its output is now `NextRelease | HostedRelease | PushedRelease`. A custom step chained after it that accepts only `NextRelease` no longer type-checks. Accept the union, as `VerifyRelease` does, or check `kind` first.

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
