# Recovery and Reconciliation

## Rerun the Release

After a failure, rerun from the same checkout with the same configuration, version and inputs. Reruns reuse matching outputs, create missing ones and fail on conflicts, as the [shared recovery rules](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#recovery-and-reruns) describe. Recovery changes published outputs, so it needs explicit authorization. Before you rerun:

1. Inspect the registry, remote commits and tags, the GitHub Release, and the retained archive, notes, `release.json`, `release.bundle` and any `next.bundle`. Preserve them before they expire.
2. Confirm the intended checkout and inputs, then rerun only the affected operations.

A [tag-only release](usage.md#tag-only-releases) can be finished from its source commit after the branch moved. Run it again with the same version from that commit. On Actions, from 0.9.0, dispatch it on the branch with that commit as the [`commit` input](usage.md#release-an-earlier-commit).

`release.json` in the artifacts directory is diagnostic only and never lets an operation skip work. `phase` is the last persisted phase, and `activeStep` is the running step, kept on failure with `failedStep` and `error`. For example, failed next-development validation keeps `phase: "hosted"`, records `activeStep: "next"` and marks verification failed without republishing.

## Split a Release

`npr prepare` commits, builds and tests the archive, tags locally, and retains notes and a Git bundle, without publishing or pushing. `npr release` repeats preparation, then publishes:

```sh
npm exec --offline -- npr prepare --config npr.config.js --release-version 1.2.3 --artifact-directory /path/to/artifacts
# Preserve this directory durably before authorizing publication.
npm exec --offline -- npr release --config npr.config.js --release-version 1.2.3 --artifact-directory /path/to/artifacts
```

Builds must be reproducible: a rebuild with different bytes fails before publication. Every hook, check, build and package command, and the built-in packaging, gets `SOURCE_DATE_EPOCH` set to the committer time of the source commit, also on a rerun from the release commit. A supplied value is ignored. Make the [SBOM](usage.md#sbom) reproducible too, because an attached one is never replaced, so a retry from a fresh checkout must build the same bytes. An SBOM that npr generates is reproducible with the same npm version. Local callers must preserve the artifacts directory themselves.

## Actions Artifacts

In GitHub Actions, publication requires a successful `npm-release-prepared-RUN-ATTEMPT` upload of the prepared files (hidden files included). Both interfaces pass its `artifact-id` to `npr release` as `NPR_ARTIFACT_ID`. Before publishing, `npr release` downloads that upload through the GitHub REST API, with the same client and `actions: read` permission as [artifact downloads](usage.md#download-files-built-elsewhere). It checks that the upload belongs to this run and attempt and matches its listed size and SHA-256 digest. Then it checks that the upload holds the retained archives, release notes, release assets, and [SBOM](usage.md#sbom) byte for byte. A Git bundle need not rebuild byte for byte, so it is not compared. GitHub can take a moment to show a new upload, so while the upload is not listed, or its download returns 404, the check is tried up to six times, five seconds apart. Any other failure stops the release at once. A custom Actions workflow that runs `npr release` should pass `NPR_ARTIFACT_ID` too. Without it, the upload is not checked, and the log says so. A separate `npm-release-RUN-ATTEMPT` upload keeps later diagnostics, even on failure. Both are retained for 30 days. A local run or simulated copy does not prove a live upload succeeded.

Captured inputs and semantic analysis pass between steps only within one invocation; see [Input Transport and Recovery](execution.md#input-transport-and-recovery).

## Reconcile Actual Outputs

| Operation | Reused When | Otherwise |
| --- | --- | --- |
| Release commit | The prepared tree equals the existing tagged tree (with its changelog heading and notes). | Commit; a conflicting tree fails. |
| Archive build | Rebuilt bytes equal the existing archive. | Keep the new archive; different existing bytes fail. |
| Downloads | `downloads.json` records the same release commit and the directories hold exactly the recorded files and checksums. | Download into empty directories; a non-empty or changed directory fails until you remove it. In Actions, re-run only failed jobs so that artifacts keep their bytes. |
| Release assets | Retained copies and inventory match the release commit and checksums. | Package and retain them; copies of the same version from another commit, or changed copies, fail. |
| SBOM | Without release assets, `sbom.json` records the same release commit and checksum for the copy in `sbom/`. With them, it is one of the assets. | Retain the file that npr generated or the project built; a copy of the same version from another commit, or a changed copy, fails. |
| npm publication | Registry SHA-512 and SHA-1 both match. | Upload once on a structured E404; other lookup errors or mismatches fail. Skipped without a registry. |
| Build commit | Rebuilding a `GitHubAction` yields the tagged build commit. | Create it; different output fails. |
| Release tag | The local/remote tag points at the intended commit (the build commit for `GitHubAction`). | Create it; a different target fails. |
| Floating tags | Each `vX`/`vX.Y` tag already points at the release tag commit. | Move it forward with a lease; a tag at a later release stays, and one at a commit without a release tag in its line fails. |
| Git push | The remote branch contains the intended commit. A [tag-only release](usage.md#tag-only-releases) or a release [through a pull request](usage.md#releases-through-pull-requests) looks only at the tag. | Push missing refs atomically and fast-forward only; divergent work fails. |
| GitHub Release | Title, tag, status, and SHA-256 of each archive and [release asset](usage.md#release-assets) match. Its notes stay, also when a person edited them. | Create it with its notes, or add missing assets; conflicting metadata, duplicate assets, or unverifiable checksums fail. |
| Container images | A [registry](usage.md#container-images) already holds the blobs, manifests, and tags of the index built from the retained assets. | Upload what is missing; a version tag with another digest fails, and `latest` and `X.Y` never move back. |
| Next development | The immediate development commit/tree matches. | Prepare it from the release commit; unrelated or later local history fails. |
| Release pull request | A [pull request](usage.md#releases-through-pull-requests) from `release/vX.Y.Z` exists, whether it is open, merged or closed. | Push the branch if it is missing, and open the pull request; a branch with other commits fails. |

A failed npm upload or GitHub Release change may still have been accepted, so the operation rereads the output once and accepts an exact match; it never resubmits. The one exception is GitHub not seeing a tag that was just pushed, which fails before anything is created: the GitHub Release is then tried up to six times, five seconds apart. If npm visibility times out, the release still completes and records `verification: "not-visible"`; run `npr verify` later. It never permits republishing. Authentication, network, metadata, identity, and integrity failures are errors. A visible package does not prove that OIDC trusted publishing is configured. Actions artifacts expire after 30 days, so preserve them first.

`GitHubReleaseHost` uses GitHub's `sha256:` asset digest, or downloads and hashes the asset through the authenticated API when the digest is missing or malformed. Custom `Command` adapters must support `options.output`: write binary stdout to that path (relative to `cwd`), return an empty string, and reject failed commands.

## Finish a Release Through a Pull Request

With [`branchUpdates: "pull-request"`](usage.md#releases-through-pull-requests), a run that cannot open the pull request fails after the package is published. Change what the error names, then dispatch the release again with the same `version`. npr finds the tag, publishes nothing twice, and opens the missing pull request. The branch may have moved since. On your own machine, check out the release branch first.

- A pull request that exists is left alone, whether it is open, merged or closed.
- A `release/vX.Y.Z` branch with the release commit, and at most the next-version commit, is reused. npr stops if it has anything else. Look at the branch, then delete it and run again.
- Do not merge the pull request by hand into another branch, or change the tag.

## API Operations

`prepare(workflow, options)` and `workflow.prepare(options)` return a typed `BuiltRelease` whose runtime carries the invocation inputs. Continue a numeric workflow with `await workflow.run({ ...options, env: built.runtime.env })`; Actions does this between CLI processes. A split semantic release also needs the invocation's analysis, and a split release with [GitHub Release Notes](changelogs.md#github-release-notes) needs its saved notes, so use the Actions provider or run both in one process. Otherwise the notes are generated again and may differ. A GitHub Release that exists keeps its own.

Public steps such as `PublishArtifact`, `PushRelease`, `CreateHostedRelease`, and `PrepareNextVersion` each reconcile their typed input independently. Custom preparation, hooks, and notifications may run again, so make their effects idempotent; see [Composable Workflows](workflows.md#compose-a-release).

## Recovery Limits

The checkout of a [tag-only release](usage.md#tag-only-releases) may be behind its branch. A run with the same version from the same source commit finishes it, and a run from another commit fails. A run from the tagged release commit finishes it too, but a tag on any other commit off the branch fails. A release [through a pull request](usage.md#releases-through-pull-requests) can be finished from any later commit of its branch, with its version.

A new dispatch does not resume an old release. It uses a fresh checkout and semantic analysis. An advanced or dirty checkout, changed input, non-reproducible build, conflicting remote output or inaccessible registry needs manual inspection. Bundles are evidence for manual Git recovery. Never edit checksums or move release tags to hide a mismatch.

## Verify

`npr verify --artifact-directory PATH` checks the retained archives against the recorded release identity without publishing or changing Git history, even after the manifest advances:

- With `registry: false` in `release.json`, it checks the archives and remote tag without a registry lookup.
- When an archive records a build `commit`, the remote tag must point at that commit.
- Recorded `floatingTags` must point at this release or a later one in its line.
