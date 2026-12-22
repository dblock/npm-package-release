# Design

## Purpose and Scope

`npm-package-release` ports [ruby-gem-release](https://github.com/dblock/ruby-gem-release) to npm with class-based, strongly typed workflow composition. The default workflow releases one public root npm package with a numeric or SemVer prerelease version, Intridea or Keep a Changelog notes, npm publication, Git, and an optional GitHub Release. `publisher: null` removes the registry when the GitHub Release is the only destination. Workspaces and alternate package registries and hosts are deferred; [container registries](#container-images) receive only the images among the release assets.

TypeScript in `src/` compiles to ESM JavaScript, declarations, and source maps in ignored `dist/`. The `npr` executable lives in `bin/`, tests in `test/` (contracts in `test/types/`, installed-package tests in `test/integration/`), and maintenance tools in `scripts/`. `npr.config.js` is the trusted configuration module. The implementation uses public Node.js, npm, Git, and GitHub APIs, SemVer for incrementing, and mdast for source-preserving changelog edits.

## Composition Boundaries

`Step<Input, Output>` is the public contract, and `Workflow.start<Input>().then(step)` builds an immutable sequence that type-checks adjacent steps. Steps are class instances with stable identifiers, not string-named hooks or an untyped context bag. Built-in release records are frozen snapshots whose types record completed stages, so publication cannot be composed before validation, commitment, and artifact preparation.

- `ReleaseWorkflow` assembles the built-in steps against service interfaces (`ReleaseRepository`, `PackageProject`, `PackagePublisher`, `Changelog`, `VersionPolicy`, `DevelopmentPolicy`, `ReleaseHost`, `ReleaseValidator`, `ReleaseStore`, `RegistryVerifier`). Services are passed as instances in workflow options; `InitializeRelease` fills omitted ones with defaults, such as `KeepAChangelog`.
- Standard workflows shallow-copy and freeze their configuration, but not service instances.
- Custom workflows may omit or replace compatible steps and own any safety guarantee they bypass; types cannot verify arbitrary custom behavior.
- The runner executes steps in order, emits observer events, and stops on failure without retrying. It has no npm or Git side effects and no parallel scheduler.
- `release()` and CLI configuration modules take workflow instances only, with no configuration-object adapters or format, hosting, or validation selectors.

Lifecycle hooks are immutable registries of typed classes. Preparation hooks run inside trusted Git staging so their edits land in the commits; other hooks may not edit files or the index. A hook failure keeps the original exception and adds diagnostic metadata.

Like the sibling libraries, `successCommand` and `failureCommand` run a program once after a whole release, as argv with `NPR_` variables. `ReleaseWorkflow.run` runs them, not a step, so preparation alone never does and a failed `successCommand` cannot mark a complete release as failed. The Actions interfaces cover failures before `npr release` with a final `npr notify-failure` step, which reads the version and error that preparation retained, instead of running publication after a failed upload.

See [Composable Workflows](docs/workflows.md) and [Lifecycle Hooks](docs/hooks.md).

## Execution Boundaries

Domain `Release` data, frozen execution snapshots, and provider clients stay separate. `LocalExecutionProvider` and `GitHubExecutionProvider` own platform metadata, default-branch and timezone inputs, policy checks, and summaries; npm publication and hosted releases are separate services. GitHub is selected only by the scoped Actions flag, and an injected provider takes precedence. Contexts are data, never platform clients, environments, or raw event payloads.

Each invocation has independent history. A failing reporter cannot hide the original error or stop other reporters, and a failing success notification never rewrites verification outcomes or retries publication.

From ruby-gem-release this adopts the context/provider separation and independently repeatable operations, not Rake or RubyGems credential exchange. A new dispatch uses its current checkout and inputs, never a downloaded workflow descriptor. See [Execution Providers and Contexts](docs/execution.md).

## Release Sequence

The reusable Actions workflow and composite action run the same CLI and configuration as local callers. The reusable workflow owns the release environment, manual-dispatch guard, checkout of the dispatched branch, runner, dependency setup, concurrency, Git identity (`git-user-name` and `git-user-email`, as in the sibling libraries), and artifact uploads; composite callers supply these. It never references a moving composite-action version. The CLI, not the YAML, decides which branches may release, so both interfaces and local callers share one rule. Like rust-crate-release, callers may pin `runs-on`, run the job in a `container`, and install missing system tools with `system-setup-command`. System setup runs first, from JSON argv. It gets no action inputs, no `GH_TOKEN`, and no `ACTIONS_*` runner credentials. The defaults leave existing callers unchanged. The reusable workflow declares no permissions and uses the caller's, because a called workflow that requests a permission its caller doesn't grant fails to start. So opt-in `attestations` can need `attestations: write` without every caller granting it.

This repository's `self-release.yml` calls the local `release.yml` with `build-command: npm run build`, so it runs the checkout's own CLI rather than a published version of itself. Consumers usually leave `build-command` empty and use their installed tool. Unlike `system-setup-command`, it is a shell string: it runs trusted project code after checkout with the job environment, as `npm run build` did, so argv would add quoting without isolating anything. No enablement variable is required.

### Preflight

Like ruby-gem-release, both interfaces run `npr preflight` before preparation. Preflight never edits, commits, tags, pushes, packs, or publishes. It reuses the release's checkout and branch checks, exchanges the job's OIDC token at npm as `npm publish` does, runs `git push --dry-run`, reads the tags of each configured container repository, and reads the GitHub rulesets that would reject the branch, release tag, or floating tag pushes. The exchanged npm credential is masked and never used. Classic branch protection is unreadable without admin access, so it only warns. Tests inject the HTTP client and `gh`, and never reach npm or GitHub.

Like rust-crate-release, the reusable workflow's `dry-run` also runs `npr prepare` and uploads its artifacts, so a build or packaging error shows up before a real release. Preparation is local: it commits and tags only in the job's checkout and pushes and publishes nothing. Project commands and hooks run as in a release, so they must not push or publish either. The job then skips attestation, publication, and the final upload.

### Registry Bootstrap

npm configures Trusted Publishing only for an existing package, so a maintainer reserves a new name with an empty `0.0.0` placeholder, configures Trusted Publishing, and lets the workflow publish the first real release; no real release is published by hand.

- `npr reserve` deprecates the placeholder instead of removing it with `npm unpublish`, because deprecation imposes no republication delay. If npm is still processing the new package, deprecate it after the first release.
- The publisher looks up only the exact release version and publishes with `latest` from the default branch, so the placeholder neither blocks the first release nor stays `latest`.
- `npr reserve`, `trust`, and `bootstrap` run npm attached to the terminal so npm owns authentication and 2FA, refuse existing names, and validate trust inputs before publishing anything.
- Staging is not supported; a pending stage blocks direct publication of that version.

Each setup or registry mutation needs explicit approval. See [New Project Setup](docs/usage.md#new-project-setup).

### Steps

1. **Initialize.** Validate inputs and the checkout (root, default branch, clean tree, remote tip, version, tags, registry availability, configuration), then assemble services. A dirty tree fails with its paths. Git folds each untracked directory into one entry, and the error lists a `.gitignore` line for each untracked entry.
2. **Prepare.** Synchronize the manifest and optional lockfile. `versionReferences` follow the package version in both commits, and `releaseReferences` pin the released version, like ruby-gem-release's `Version::References`. Every selected file and pattern is matched before anything is written, and only captures change. Preparation runs inside trusted staging: only its changes are staged, and any later unstaged, untracked, or index change fails validation.
3. **Commit.** Commit release metadata, or reuse an existing tagged commit only when its tree matches.
4. **Download.** With `download`, check that every target directory is ignored, inside the repository, and empty, then download run artifacts, release assets, and pinned HTTPS files into them.
5. **Assets.** With `assets`, run the package command on the release commit, copy the selected files unchanged with an inventory into the artifacts directory, and run the artifact check command against the copies.
6. **Build.** Pack once, check that every packed file matches its Git blob at the release commit unless it matches `generated` or lies in a download directory, check the embedded manifest and SHA-512/SHA-1 checksums, and install the archive in an isolated strict-engine consumer without lifecycle scripts. Builds may not modify tracked or non-ignored source, and rebuilds must be byte-identical.
7. **Tag.** With `containers`, first read the image archives and each registry; see [Container Images](#container-images). Create a lightweight tag, or an annotated one carrying generated notes, and a Git recovery bundle, then repeat conflict checks.
8. **Attest.** On Actions with `attestations: build-provenance`, `actions/attest` signs the files listed in `attestation-subjects.txt` after the prepublication upload. Publication keeps that list, and `RecordAttestation` checks that the rebuilt files still have those digests and records the attestation.
9. **Publish.** Publish the exact verified tarball with lifecycle scripts disabled.
10. **Push.** Atomically push the release commit and tag and read back the remote refs.
11. **Host.** Create the GitHub Release with notes, the archives, and any release assets. Then, with `containers`, push the images to each registry.
12. **Next development.** Edit, synchronize, validate, commit, push, and verify the next version. These commands get an empty `PACKAGE_ARCHIVE`, so consumer validation builds the development version instead of reusing the release archive.
13. **Verify.** Check registry metadata; see [Verification and Recovery](#verification-and-recovery).

`ReleaseWorkflow.prepare` stops after the archive without publishing; `run` repeats preparation and continues. Actions requires a successful artifact upload between the two. Reruns reuse matching changelog sections and release commits without changing dates, and `SOURCE_DATE_EPOCH` defaults to the captured source timestamp. There is no restoration API or checkpoint schema.

`ReleaseRepository.commitRelease` and `commitNext` select release and next-development reconciliation explicitly; plain `commit` has no release meaning. `Git` checks exact trees, rejects conflicting refs and release rewinds, and reuses a remote next-development commit only with a direct parent and matching message. See [Upgrading](UPGRADING.md).

## Container Images

`containers` publishes images that the project's build saved as release assets, following rust-crate-release. npr speaks the OCI distribution API itself with `fetch`, so the release job needs no container runtime and only `contents: write` and `packages: write`. This is the only registry besides npm that npr writes to, and it takes only images: it does not build, pull, sign, or delete them. `ContainerPublisher` is the replaceable service.

- The input is the retained, verified release assets. The index is deterministic: platforms are sorted, and layers that npr compresses have a zero modification time.
- The check runs before the release tag exists, so an unreadable image, a missing login, or a taken version fails while nothing is public. It records each target and index digest in `release.json`, so verification fails for a registry that never received the image. Publication follows the GitHub Release, which holds the archives a retry needs.
- A version tag is never replaced, and `latest` and `X.Y` never move back. Tags are planned again after the uploads, because another release can finish meanwhile, and are read back after they are written. Registries offer no compare and swap, so two releases that write tags at the same moment can still race; the Actions concurrency group prevents that within one repository.
- Credentials go only to the registry origin and its HTTPS token realm. Upload locations and tag pages must stay on the registry origin. The `github-token` login is accepted only for `ghcr.io`, checked when the configuration loads; GitHub Enterprise Server releases are not supported, so its registry gets no exception. Redirects are not followed, requests are not retried, and errors carry no request details. `release.json` is not trusted with credentials: without configuration, `npr verify` sends the GitHub token only to `ghcr.io`.

## Changelog Boundaries

Changelogs and `MarkdownSection` share one mdast parser and section implementation. Edits replace original source slices rather than rendering an AST, so unrelated Markdown, Unicode offsets, and CRLF survive. Headings, HTML, comments, definitions, and thematic breaks are not meaningful notes, and notes are never borrowed from history. Project-specific wording belongs in trusted hooks. See [Changelog Templates](docs/changelogs.md) and [Updating Markdown Sections](docs/markdown.md).

A changelog may instead generate notes through the optional `Changelog.generate`, which is not specific to any provider. `InitializeRelease` calls it once per invocation after capturing the source and before edits, then passes the text to `release`. With the GitHub provider, the text is saved in the invocation's private state file, like semantic analysis, so publication and later commands in the same job reuse it without regenerating. Like nuget-package-release, `BuildArtifact` then creates an annotated release tag whose message carries the notes after a `Release X.Y.Z.` subject and an empty line, written from a file with verbatim cleanup. A new invocation reads the notes from an existing local or remote tag instead of generating them again, so reruns after the tag is pushed reuse them. A tag without notes is refused when the changelog generates notes, and a tag with them when it does not. A checkout without the tag fetches the pushed tag object, and a local annotated tag must be that same object. Before the tag exists, a new invocation generates notes again, and the host refuses an existing release whose notes differ. Other releases keep lightweight tags. Saved state without notes fails rather than regenerating, and saved notes require a generating changelog. `GitHubReleaseNotes` uses this to call GitHub's generate-notes API through `gh`, the same client and `GH_TOKEN` as `GitHubReleaseHost`, bounded by the captured source commit and the highest reachable stable tag. It never touches a changelog file, rejects templates, and is numeric only: semantic releases generate their own notes. Tests replace `gh` with an injected runner or an isolated executable and never reach GitHub. A later generator, such as a command that writes notes, can plug in the same way.

## Semantic Releases

`SemanticReleaseWorkflow` is opt-in and leaves the numeric workflow unchanged. Replaceable services separate Git history, Conventional Commits analysis, version selection, and notes. History starts at the highest numeric tag reachable from the source commit, and the decision is frozen and bound to that source, version, override, and notes before committing. Actions keeps the analysis only for the current invocation, so publication does not rediscover history against the tag created during preparation. See [Semantic Releases](docs/semantic.md).

## Projects and Versions

`ZipArchive` releases a build directory, such as a private browser extension, as `NAME-vVERSION.zip`. It shares versioning with `NpmPackage` but allows private packages and runs an argument-array build without a shell. Zips are reproducible without new dependencies: sorted entries, `SOURCE_DATE_EPOCH` DOS timestamps clamped to 1980, fixed attributes, no extra fields, `zlib.deflateRawSync`, and `zlib.crc32`. Links that escape, dangle, or point to directories, empty directories, special files, and Git metadata are rejected. Projects receive invocation paths and environment through an optional `bind` method, because configuration is constructed before an invocation exists.

`GitHubAction` releases JavaScript actions, which run from a Git ref rather than a package.

- After building, it creates an unsigned `Build release VERSION` commit from a temporary index with the ignored output force-added. Its only parent is the release commit, whose author, committer, and date it copies, so rebuilds produce the same commit.
- The tag points at the build commit, and `PushRelease` pushes the release commit to the branch and the tag in one non-forced atomic push. `Git` recognizes the parent of a build commit as the release commit, so reruns reuse it and next-development commits stay on the branch.
- Semantic releases reject it, because build tags are unreachable from branch history.

`projects` releases several projects with one version, rather than adding package options to `GitHubAction`. `project: x` means `projects: [x]`. The first project owns the version and lockfile, and all projects must read the same name and version. `BuildArtifact` keeps one entry per project in `artifacts` (older state with a single `artifact` reads as a list of one). At most one archive carries a build `commit`, used for tags and verification; later projects are packed from the files of that commit, extracted with `git archive` and scripts disabled, rather than from the working copy. Construction rejects zips without a host and a publisher with nothing to publish.

`VersionPolicy` selects the release version and `DevelopmentPolicy` the version after it, instead of a boolean deciding whether to prepare one. `development: null` omits `PrepareNextVersion`, and `ReleaseState.nextVersion` exists only with a policy, so state never describes a commit that will not be made. A `next` hook without a policy is a configuration error. Older semantic plans recorded a `nextDevelopment` boolean, which is read and dropped.

## Patch Branches

A release runs from the default branch unless `branches` lists exact branch names. The list replaces the default rather than adding to it, so a configuration says in one place where releases may run. `Git` releases the checked-out branch when it is listed and remembers the default branch, which comes from the provider or the remote HEAD. All pushes, remote comparisons, and the Actions dispatch check then use the release branch.

A listed branch other than the default is a maintenance branch. Its releases must not replace what users get by default, so the default publisher uses the dist-tag `release-BRANCH`, or `distTag`, and the default host passes `--latest=false`. The tag is set at publication and never changed afterwards. Explicit `publisher` and `host` instances are used as given. `distTag` is a plain name, because npm rejects tags that read as a version or range. The default branch publishes stable versions with `latest`.

A SemVer prerelease, such as `1.2.0-rc.1`, must not replace what users get by default either. So from any branch, the default publisher uses `prereleaseDistTag` (`next`), never `latest` or a maintenance tag. `GitHubReleaseHost` marks the release as a prerelease with `--latest=false` and reconciles that flag, even when `latest: true` is configured. Floating tags never move, and only numeric `vX.Y.Z` tags count when a later stable release moves them. `releaseReferences` stay at the last stable release, and an explicit `NpmPackage` refuses to publish a prerelease with `latest`. A version reference capture followed by `-` or `+` fails, because replacing it would leave a prerelease suffix behind. `PatchDevelopment` continues with the next prerelease, `1.2.0-rc.2`, so the final release is an explicit version. Build metadata is rejected, because npm ignores it when comparing versions. Semantic releases choose numeric versions only and reject prereleases.

A pre-release channel, such as `next`, releases each CI build of the default branch as `BASE-CHANNEL.N`, where `BASE` is the next stable version. It is opt-in: `channels` declares each channel as a `Channel` value, and a run selects one by passing its name as the version, so the same workflow and `version` input make releases and builds. Channel settings are values, such as `destinations: ["github", "npm"]`, not switches, and an undeclared name fails instead of guessing. A build must never change the branch, so `Git` in channel mode accepts the default branch or a detached checkout that the remote default branch contains, commits the version on a detached HEAD, and pushes only the tag. The changelog is not touched and no next version is prepared. `N` is one more than the highest matching tag, and a rerun reuses the tag built from the source, whose release commit has the source as its only parent, so reconciliation works as for a release. The tag is pushed before npm publication, so it claims the number. There is no retry when another run pushes the same tag first: the Actions concurrency group serializes runs, and a collision fails clearly before publication. Builds go to GitHub by default, and to npm with the channel as the dist-tag only when `destinations` include `npm`, because npm installs a moved dist-tag immediately. The reusable workflow runs a build after CI only for a push to the default branch of the repository itself, and checks that in the job condition. `github.ref` is the default branch for every `workflow_run`, so the environment's branch restriction can't stop a run for another branch, and the check in the CLI comes after install and build scripts have run. `keep` prunes GitHub Releases only, after the build is hosted, so a failed prune never loses the new build, and a rerun prunes again. A tag counts as a build only when the remote branch doesn't contain its commit, so a manual prerelease named like a channel is never deleted. The build just released is never pruned, even when its version sorts below the newest `keep` builds, as for a rerun of an older source. Semantic releases reject channels and channel versions for now; their base version would come from the commit analysis.

`SemanticReleaseWorkflow` rejects `branches`. Commits on a maintenance branch could select a minor or major version that the default branch already owns.

## Verification and Recovery

Every operation reconciles actual outputs instead of trusting saved progress: matching registry checksums, Git refs, hosted assets, and next-development trees are reused; missing outputs are created; conflicts fail. This relies on deterministic builds: npm archives use the captured `SOURCE_DATE_EPOCH`, zips are byte-reproducible with the same Node.js version, and `GitHubAction` build commits are identical for the same release commit and output. A different rebuild conflicts with the existing tag and fails. Dirty trees and later local history require inspection, never automatic rewinds.

- **Registry visibility.** Acceptance and visibility are separate. Verification checks the retained artifact against the explicit released name and version, never the advanced manifest or HEAD. Only npm E404 responses are retried, with bounded waits; a timeout records an unverified outcome without failing the release or republishing, and other errors fail.
- **Without a registry.** With `publisher: null`, the host is required and is the only destination. `release.json` records `registry: false`, and Git tags and hosted asset checksums are the reconciliation boundary.
- **Floating tags.** Release tags are immutable. Opt-in `floatingTags` are the one exception: after hosting, `vX` and/or `vX.Y` move to the release commit, never backwards past a later release, in an atomic push with per-ref `--force-with-lease`, separate from the non-forced release push.
- **Release assets.** Package commands need not be reproducible, such as when they sign files, so assets are not rebuilt and compared like archives. Copies retained for the same release commit are checked against their inventory and reused, and the artifact check runs again. Copies are bound to their release commit, and those of another version in a reused artifacts directory are discarded. Hosted assets are reconciled by SHA-256 like archives.
- **Downloads.** Downloads are not reproducible either: an artifact or a URL can change. `downloads.json` in the artifacts directory records the configured downloads, each downloaded file's checksum, and the release commit, so `npr release` after `npr prepare` in the same job reuses unchanged files instead of downloading into non-empty directories. A new attempt downloads again. Credentials go only to the GitHub API, never to redirects such as signed storage, and the job's own `npm-release-*` artifacts never match. The CLI downloads artifacts itself through the REST API, rather than the workflow running `actions/download-artifact`, so both Actions interfaces and local callers share one implementation, and downloads happen after the release commit. This needs `actions: read`, which every caller must grant. The `GH_TOKEN` that project commands already see can then also read the repository's workflow runs and artifacts, a small addition to `contents: write`.
- **Diagnostics.** `release.json` records phases, steps, identity, refs, checksums, and errors with atomic replacement. It is diagnostic state, never a completion protocol: phase flags never skip work.
- **Retention.** Actions uploads prepared artifacts before publication, and an upload failure prevents publication. Like rust-crate-release, `VerifyPreservedRelease` then downloads that upload through the REST API and compares the retained archives, notes, and assets byte for byte, so publication never relies on the upload step's success alone. It reuses the download client and ZIP reader of `download`, which check the run, expiry, size, and digest; the artifact name binds the run and attempt. It runs only on GitHub with `NPR_ARTIFACT_ID` set, which both interfaces always pass, and logs when it is missing. Git bundles need not rebuild byte for byte, and `release.json` changes, so neither is compared. Local callers arrange their own durable storage. Downloaded artifacts support inspection, not automatic restoration.
- **Attestations.** GitHub has no CLI or API to create attestations outside `actions/attest`, so the YAML creates them and the CLI decides what they cover. Preparation writes `attestation-subjects.txt` in `sha256sum` format, listing each archive and release asset by its released name, for `subject-checksums`. The attest step runs between the upload and publication, so a failure publishes nothing. Its outputs reach publication as `NPR_ATTESTATION_ID` and `NPR_ATTESTATION_URL`, with `NPR_ATTESTATIONS` so that a missing ID fails. Attestations are a list of kinds rather than a switch, so later kinds fit the same input; preflight rejects unknown kinds. Publication repeats preparation but keeps the attested list, which `VerifyPreservedRelease` compares with the upload, and `RecordAttestation` compares the rebuilt files with it. npm provenance from Trusted Publishing is separate and unchanged. A rerun attests the same bytes again rather than looking up an earlier attestation.
- **`npr verify`** rechecks the retained artifact, remote release tag, and registry metadata without republishing or changing Git history. With `--attestations build-provenance` it runs `gh attestation verify` for each attested file first.

See [Recovery and Reconciliation](docs/recovery.md).

## Runtime and Tests

Consumers require Node.js 22.14+, 24, or 26+; development uses Node.js 26 and npm 12, and tooling requirements stay separate from strict consumer engines. npm 11 and 12 emit different pack/view JSON, so only one unambiguous record is accepted and package CI exercises both.

Lint and Package PR jobs skip their checks when the PR description carries a matching `already-tested` claim, keeping required job names. Missing or stale claims run normal CI. The Test workflow, `master` pushes, coverage, and release workflows never use claims. Claims are trusted statements, not execution evidence; see [Local Check Claims](CONTRIBUTING.md#local-check-claims).

Release tests run the real implementation against isolated Git remotes, actual tarballs, and installed consumers, intercepting only registry and hosted-release calls. They do not prove live OIDC, provenance, or Actions artifact uploads, and PR CI never dispatches a publishing workflow. The optional `npm-package-release/testing` export gives consumers disposable local Git projects and explicit publisher and host adapters; see [Testing Custom Workflows](docs/testing.md).

## Artwork

The logo is a package box with an upward release arrow and a transparent packing-tape cutout. Its geometry and red (`#cb3837`) draw on the [npm](https://www.npmjs.com) aesthetic, but it is original artwork, not the npm wordmark or an npm endorsement. GitHub Copilot created the SVG on behalf of @dblock. No third-party artwork or fonts are embedded, and both assets use the project's [MIT license](LICENSE).

To change it:

1. Edit [assets/logo.svg](assets/logo.svg), the source of truth. It contains only paths and no external resources.
2. Regenerate the transparent 512-pixel [assets/logo.png](assets/logo.png) with `rsvg-convert --width 512 --height 512 --output assets/logo.png assets/logo.svg`.
3. Inspect the full-size PNG and a 160-pixel rendering on light and dark backgrounds for clipping, contrast, and a recognizable box-and-arrow silhouette. Keep the padding and tape cutout transparent; do not add a background.

Keep both files in the npm archive. The README shows the logo above its title at 160 pixels with alt text, using an absolute raw GitHub URL because npm resolves relative URLs against its package page.
