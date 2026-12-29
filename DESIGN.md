# Design

## Purpose and Scope

`npm-package-release` releases npm packages, zip archives and JavaScript GitHub Actions with class-based, strongly typed workflow composition. The [releases-as-code design](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md) states what it shares with the other libraries. This document covers only what is particular to this one.

The default workflow releases one public root npm package. `publisher: null` removes the registry when the GitHub Release is the only destination. [`workspaces`](#projects-and-versions) share one version. Independent versions, alternate package registries and other hosts are deferred. [Container registries](#container-images) receive only the images among the release assets.

TypeScript in `src/` compiles to ESM JavaScript, declarations and source maps in ignored `dist/`. The `npr` executable lives in `bin/`, tests in `test/` (contracts in `test/types/`, installed-package tests in `test/integration/`) and maintenance tools in `scripts/`. `npr.config.js` is the trusted configuration module. It holds JavaScript objects instead of data keys, so projects can replace services. The implementation uses public Node.js, npm, Git and GitHub APIs, SemVer for incrementing, and mdast for source-preserving changelog edits.

## Composition Boundaries

`Step<Input, Output>` is the public contract, and `Workflow.start<Input>().then(step)` builds an immutable sequence that type-checks adjacent steps. Steps are class instances with stable identifiers, not string-named hooks or an untyped context bag. Built-in release records are frozen snapshots whose types record completed stages, so publication cannot be composed before validation, commitment and artifact preparation.

- `ReleaseWorkflow` assembles the built-in steps against service interfaces (`ReleaseRepository`, `PackageProject`, `PackagePublisher`, `Changelog`, `VersionPolicy`, `DevelopmentPolicy`, `ReleaseHost`, `ReleaseValidator`, `ReleaseStore`, `RegistryVerifier`). Services are passed as instances in workflow options, and `InitializeRelease` fills omitted ones with defaults, such as `KeepAChangelog`.
- Standard workflows shallow-copy and freeze their configuration, but not service instances.
- Custom workflows may omit or replace compatible steps and own any safety guarantee they bypass. Types cannot verify arbitrary custom behavior.
- The runner executes steps in order, emits observer events and stops on failure without retrying. It has no npm or Git side effects and no parallel scheduler.
- `release()` and CLI configuration modules take workflow instances only, with no configuration-object adapters or format, hosting or validation selectors.

Lifecycle hooks are immutable registries of typed classes. Preparation hooks run inside trusted Git staging so their edits land in the commits. `Git.stage` remembers what preparation edited, and `ReleaseObserver` restores it when the release fails before its commit. Only the files that are still as preparation left them are put back, and no new file is deleted. A hook failure keeps the original exception and adds diagnostic metadata.

`ReleaseWorkflow.run` runs `successCommand` and `failureCommand`, not a step. So preparation alone never runs them, and a failed `successCommand` cannot mark a complete release as failed. The Actions interfaces cover failures before `npr release` with a final `npr notify-failure` step, which reads the version and error that preparation retained instead of running publication after a failed upload.

See [Composable Workflows](docs/workflows.md) and [Lifecycle Hooks](docs/hooks.md).

## Execution Boundaries

Domain `Release` data, frozen execution snapshots and provider clients stay separate. `LocalExecutionProvider` and `GitHubExecutionProvider` own platform metadata, default-branch and timezone inputs, policy checks and summaries. npm publication and hosted releases are separate services. GitHub is selected only by the scoped Actions flag, and an injected provider takes precedence. Contexts are data, never platform clients, environments or raw event payloads.

Each invocation has independent history. A failing reporter cannot hide the original error or stop other reporters, and a failing success notification never rewrites verification outcomes. A new dispatch uses its current checkout and inputs, never a downloaded workflow descriptor. See [Execution Providers and Contexts](docs/execution.md).

## Actions Interfaces

The reusable workflow, composite action and local callers run the same CLI and configuration. The reusable workflow owns the release environment, the manual-dispatch guard, checkout, the runner, dependency setup, concurrency, the Git identity and artifact uploads. Composite callers supply these. The workflow never references a moving composite-action version. The CLI, not the YAML, decides which branches may release, so all callers share one rule. The reusable workflow [declares no permissions](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#workflows), because a called workflow that requests a permission its caller doesn't grant fails to start. So opt-in attestations need `attestations: write` only from callers that use them.

This repository's `self-release.yml` calls the local `release.yml` with `build-command: npm run build`, so it runs the checkout's own CLI rather than a published version. Consumers usually leave `build-command` empty and use their installed tool. Unlike `system-setup-command`, it is a shell string: it runs trusted project code after checkout with the job environment, so argv would add quoting without isolating anything.

## Registry Bootstrap

npm configures Trusted Publishing only for an existing package, so npr provides the [new package commands](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#new-packages).

- `npr reserve` deprecates the placeholder instead of removing it with `npm unpublish`, because deprecation imposes no republication delay. If npm is still processing the new package, deprecate it after the first release.
- The first real release publishes its exact version with `latest` from the default branch, so the placeholder neither blocks it nor stays `latest`.
- The commands run npm attached to the terminal, so npm owns authentication and 2FA.
- Staging is not supported. A pending stage blocks direct publication of that version.
- After setup, `npr trust` and `npr bootstrap` import the release configuration for `branchUpdates` and the branches, and read the rules through `gh`. The result is only advice, so whatever cannot be read is logged and the command still succeeds.

## Release Steps

The steps follow the [shared release order](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#release-order). What npr adds:

- **Initialize.** A dirty tree fails with its paths. Git folds each untracked directory into one entry, and the error lists a `.gitignore` line for each untracked entry.
- **Prepare.** `versionReferences` and `releaseReferences` are [shared](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#version-and-release-references). Every selected file and pattern is matched before anything is written. Preparation runs inside trusted staging: only its changes are staged, and any later unstaged, untracked or index change fails validation.
- **Commit.** An existing tagged commit is reused only when its tree matches.
- **Build.** Pack once, check that every packed file matches its Git blob at the release commit unless it matches `generatedFiles` or lies in a download directory, check the embedded manifest and SHA-512/SHA-1 checksums, and install the archive in an isolated strict-engine consumer without lifecycle scripts. Builds may not modify tracked or non-ignored source. Rebuilds must be byte-identical, and `SOURCE_DATE_EPOCH` defaults to the captured source timestamp.
- **Tag.** Create the tag and the Git recovery bundle, then repeat the conflict checks.
- **Publish.** Publish the verified tarball with lifecycle scripts disabled.
- **Push.** Push the release commit and tag atomically, then read back the remote refs.
- **Next development.** The next version gets an empty `PACKAGE_ARCHIVE` in its commands, so consumer validation builds the development version instead of reusing the release archive.

`ReleaseWorkflow.prepare` stops after the archive. `run` repeats preparation and continues, and Actions requires a successful artifact upload between the two. `ReleaseRepository.commitRelease` and `commitNext` select release and next-development reconciliation explicitly, and plain `commit` has no release meaning. `Git` checks exact trees, rejects conflicting refs and release rewinds, and reuses a remote next-development commit only with a direct parent and matching message. See [Upgrading](UPGRADING.md).

## SBOM

A release has at most one [SBOM](docs/usage.md#sbom), which npr generates or the project builds. npr reads its format, retains it and publishes those bytes. It never edits one that the project built.

- Actions prepares a release twice, and an SBOM generator can write a new serial number each time. So the first copy is retained for its release commit, in `sbom/` or among the release assets, and publication reuses it.
- The `sbom` kind runs `actions/attest` a second time, with the same subjects and the SBOM as the predicate. The action signs build provenance when its `sbom-path` is empty. So preparation returns the path as a step output, the step runs only with a path, and publication fails without an attestation ID for each requested kind.
- `npr verify` asks `gh` for the attestations with the predicate type recorded for the SBOM in `release.json`. One of them must hold the retained SBOM. The others can come from an attempt that failed and ran again. npr compares JSON values and not bytes, because signing rewrites the JSON.

### Generated SBOM

`sbom: { generate: "cyclonedx" }` runs the project's own `npm sbom`, so npr has no generator of its own for npm packages. A release of other files lists the package of the project too, because npr cannot know what those files contain.

- **Dependencies.** npm reads a copy of the lockfile in a temporary directory, which has only the released packages and what their users get. On the whole lockfile, `npm sbom` also lists what the root and unreleased workspaces need, and `--omit dev` leaves out a peer dependency that is a development dependency too. The copy also keeps the checkout unchanged.
- **Versions.** The lockfile chose them, so the copy has no ranges for npm to check. This also accepts a lockfile with `overrides`. `npm-shrinkwrap.json` comes first only with npm 11 and earlier, as in npm itself.
- **Scope.** npr finds which packages a user always gets and marks the others `optional`. The lockfile also counts development dependencies and unreleased workspaces.
- **Package URLs.** A package that is never published has none, because the registry can have another package with that name. That is a private package of the repository, or a released one with `publisher: null`.
- **Images.** npr reads the databases of apk and dpkg from the image layers itself. They are text files with few fields, and an external scanner would be another tool to install and pin. npr refuses an operating system whose packages it cannot read, because a list that looks complete and is not is worse than none. It cannot recognize programs that were only copied into an image.
- **Included files.** A project lists what npr cannot find in CycloneDX files of its own. npr takes their components and dependencies, with the name of the file in front of each reference. It leaves out metadata and annotations, which change with each run of a tool, and refuses a file with anything else instead of dropping it. It removes user names and passwords from URLs itself, because the files come from any tool, and refuses a URL where a password cannot be told from a path. npm writes version 1.5 of the format, and npr writes 1.6 with included files, which can have fields of that version.
- **Time of the check.** The npm version and the lockfile are checked before the release changes anything. The SBOM is generated from the release commit, after packing. With release assets, it is generated from their retained copies, and becomes one of them before the inventory is written.
- **Reproducible bytes.** npr sets the time to `SOURCE_DATE_EPOCH`, and the serial number to a UUID from the SHA-256 of the rest of the document. npm gets no `npm_config_*` variable and no `.npmrc` of the user or project, which could select a workspace or stop it.
- **Names.** npr names each component after its package, because npm 10 names some after a directory or an alias. It also removes the repeated components of npm 10.
- **Credentials.** The copy has no user, password or query in a URL, also in text such as a description. So neither the document nor an error of npm can repeat one.

## Container Images

`containers` follows the [shared container rules](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#container-images). npr speaks the OCI distribution API with `fetch`, so the release job needs only `contents: write` and `packages: write`. `ContainerPublisher` is the replaceable service.

- The index is deterministic: platforms are sorted, and layers that npr compresses have a zero modification time.
- The check before the tag records each target and index digest in `release.json`, so verification fails for a registry that never received the image.
- Tags are planned again after the uploads, because another release can finish meanwhile, and are read back after they are written. Registries offer no compare and swap, so two releases that write tags at the same moment can still race. The Actions concurrency group prevents that within one repository.
- Upload locations and tag pages must stay on the registry origin, and errors carry no request details.
- The `github-token` login is accepted only for `ghcr.io`, checked when the configuration loads. GitHub Enterprise Server releases are not supported, so its registry gets no exception.
- `release.json` is not trusted with credentials: without configuration, `npr verify` sends the GitHub token only to `ghcr.io`.

## Changelog Boundaries

Changelogs and `MarkdownSection` share one mdast parser and section implementation. Edits replace original source slices rather than rendering an AST, so unrelated Markdown, Unicode offsets and CRLF survive. Headings, HTML, comments, definitions and thematic breaks are not meaningful notes, and notes are never borrowed from history. Project-specific wording belongs in trusted hooks. See [Changelog Templates](docs/changelogs.md) and [Updating Markdown Sections](docs/markdown.md).

A changelog may instead generate notes through the optional `Changelog.generate`, which is not specific to any provider. `GitHubReleaseNotes` implements [GitHub release notes](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#github-release-notes) with it, calling GitHub through the same `gh` client and `GH_TOKEN` as `GitHubReleaseHost`, bounded by the captured source commit and the highest stable tag of the branch.

- `InitializeRelease` generates the notes once per invocation, before edits, and passes the text to `release`.
- On GitHub the text is saved in the invocation's private state file, so publication reuses it. Saved state without notes fails rather than regenerating, and saved notes require a generating changelog.
- `BuildArtifact` writes the annotated tag message from a file with verbatim cleanup, after a `Release X.Y.Z.` subject and an empty line. Other releases keep lightweight tags.
- A new invocation reads the notes from an existing local or remote tag. A tag without notes is refused when the changelog generates notes, and a tag with them when it does not. A checkout without the tag fetches the pushed tag object, and a local annotated tag must be that same object.
- Before the tag exists, a new invocation generates notes again.

Tests replace `gh` with an injected runner or an isolated executable. A later generator, such as a command that writes notes, can plug in the same way.

## Semantic Releases

`SemanticReleaseWorkflow` implements [semantic releases](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#semantic-releases) and leaves the numeric workflow unchanged. Replaceable services separate Git history, Conventional Commits analysis, version selection and notes. The decision is frozen and bound to the source, version, override and notes before committing. Actions keeps the analysis only for the current invocation, so publication does not rediscover history against the tag created during preparation. It also rejects `branches`, channels, `workspaces`, `GitHubAction` and changelogs that generate notes. See [Semantic Releases](docs/semantic.md).

## Projects and Versions

`ZipArchive` releases a build directory, such as a private browser extension, as `NAME-vVERSION.zip`. It shares versioning with `NpmPackage` but allows private packages and runs an argument-array build. Zips are reproducible without new dependencies: sorted entries, `SOURCE_DATE_EPOCH` DOS timestamps clamped to 1980, fixed attributes, no extra fields, `zlib.deflateRawSync` and `zlib.crc32`. Links that escape, dangle or point to directories, empty directories, special files and Git metadata are rejected. Projects receive invocation paths and environment through an optional `bind` method, because configuration is constructed before an invocation exists.

`GitHubAction` releases JavaScript actions, which run from a Git ref rather than a package.

- After building, it creates an unsigned `Build release VERSION` commit from a temporary index with the ignored output force-added. Its only parent is the release commit, whose author, committer and date it copies, so rebuilds produce the same commit.
- The tag points at the build commit, and `PushRelease` pushes the release commit to the branch and the tag in one atomic push. `Git` recognizes the parent of a build commit as the release commit, so reruns reuse it and next-development commits stay on the branch.
- Semantic releases reject it, because build tags are unreachable from branch history.

`projects` releases several projects with one version, rather than adding package options to `GitHubAction`. `project: x` means `projects: [x]`. The first project owns the version and lockfile, and all projects must read the same name and version. `BuildArtifact` keeps one entry per project in `artifacts` (older state with a single `artifact` reads as a list of one). At most one archive carries a build `commit`, used for tags and verification. Later projects are packed from the files of that commit, extracted with `git archive` and scripts disabled, rather than from the working copy. Construction rejects zips without a host and a publisher with nothing to publish.

`workspaces` releases several npm packages with one version, without Lerna. It is a list of package names, because the private root is the release identity and npm names workspaces that way. Each listed package is a project whose `read`, `setVersion` and `lockfile` act on the root and all of them, so preparation, building and recovery stay the same as for `projects`. Its artifact records the package `name`, which integrity and registry checks use instead of the release name. `npm query` finds the workspaces. The graph is validated before any edit: private or differently versioned members, dependencies on unlisted workspaces, cycles and specifiers that a version edit cannot move are rejected. `devDependencies` get the new version but do not order publication, where cycles are common. Consumer checks install the archives of the needed packages together, since no registry has them yet, so publication needs no wait between packages: npm accepts a package before its dependencies are visible. Semantic releases reject `workspaces`.

`VersionPolicy` selects the release version and `DevelopmentPolicy` the version after it. So the `development` option is a policy object rather than the shared `next-version` value. `development: null` omits `PrepareNextVersion`, and `ReleaseState.nextVersion` exists only with a policy, so state never describes a commit that will not be made. A `next` hook without a policy is a configuration error. Older semantic plans recorded a `nextDevelopment` boolean, which is read and dropped.

## Branches and Channels

`branches`, [maintenance releases](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#release-branches), [prereleases](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#prereleases) and [channels](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#prerelease-channels) are shared. What npm adds is the dist-tag:

- The default branch publishes stable versions with `latest`. A maintenance branch uses `release-BRANCH`, or `distTag`. A prerelease from any branch uses `prereleaseDistTag`, `next`. A channel build publishes with the channel as the tag, or `CHANNEL-BRANCH` from a maintenance branch.
- The tag is set at publication and never changed afterwards. Explicit `publisher` and `host` instances are used as given, but an explicit `NpmPackage` refuses to publish a prerelease with `latest`.
- `distTag` is a plain name, because npm rejects tags that read as a version or range.
- The default `GitHubReleaseHost` passes `--latest=false` for maintenance releases. Every `GitHubReleaseHost` passes it for prereleases, even with `latest: true`, and reconciles the prerelease flag.

`Git` releases the checked-out branch when it is listed and remembers the default branch, which comes from the provider or the remote HEAD. All pushes, remote comparisons and the Actions dispatch check then use the release branch.

A channel is a `Channel` value, and a run selects it by passing its name as the version, so the same `version` input makes releases and builds. An exact version that is a build of a declared channel, such as `1.2.0-next.14`, selects that channel too, because an earlier job may have chosen it. `channelBuildVersion` stops when it is not the next build of the commit. In channel mode `Git` accepts the same branches as a release, where `branches` replaces the default branch, or a detached checkout that the remote branch contains; a `workflow_run` takes the branch of a detached checkout from its event payload. It commits the version on a detached HEAD and pushes only the tag. A rerun reuses the tag built from the source, whose release commit has the source as its only parent. It looks for that tag before it chooses a version, so a stable release in between changes nothing. With `branchUpdates: "none"`, `baseAfterReleases` takes the version of a new build from the releases of the branch. `wasBase` accepts one that an earlier job chose before the last of them. There is no retry when another run pushes the same tag first: the concurrency group serializes runs, and a collision fails before publication. npm moves a dist-tag immediately for everyone who installs it, which is why npm is not a default destination.

`branchUpdates: "none"` makes [tag-only releases](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#tag-only-releases) in the same way: a detached HEAD, a release commit and only its tag pushed. The commit carries a `Branch-Updates: none` trailer, which separates it from a build. `src/branch-updates.ts` is the one place that reads it. `placements` maps a tagged commit to the commit that a branch must contain for the release to belong to it: the source commit for a tag-only release, and the tagged commit itself otherwise. Version checks, the semantic baseline, the start of generated notes and the pruning of builds all use it, never the ancestry of the tag alone.

`tagUpdates: "none"` [tags the source commit](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#a-tag-on-the-source-commit) itself. `Git.stage` stops when preparation changed a file, so the existing commit step has nothing to commit and returns the source. A tagged commit whose subject is not `Prepare release` and the version of the tag is therefore a source commit. `taggedReleases` tells the two apart, and a rerun of a channel looks only for builds of the current setting. A build on a commit of the branch looks like a manual prerelease, so `sourceBuild` knows it by the name of a declared channel, and version checks ignore it. `NPR_RELEASE_VERSION` is set once the version is known, for every command of the release except those of the next development version.

`branchUpdates: "pull-request"` makes [releases through pull requests](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#releases-through-tags-and-pull-requests). They push the tag and belong to a branch in the same way, and differ in what comes after publication. `finishRelease` adds two steps: `VerifyPublishedRelease` verifies the release first, and `OpenPullRequest` then pushes `release/vX.Y.Z` and opens the pull request. `src/pull-request.ts` decides when a release or a build waits for the last pull request, and what the new one says. `PullRequestHost` only finds and opens pull requests, so another host can implement it.

The reusable workflow checks in the job condition that a build after CI is for a push to the default branch, or a branch in its `branches` input, of the repository itself. The list is an input because the configuration is code from the checkout, which the job must not run before the check. `github.ref` is the default branch for every `workflow_run`, so the environment's branch restriction can't stop a run for another branch, and the check in the CLI comes after install and build scripts have run. `keep` prunes after the build is hosted, so a failed prune never loses the new build, and a rerun prunes again. A tag counts as a build only when it belongs to no release branch, so a manual prerelease named like a channel is never deleted.

## Verification and Recovery

npr follows the shared rules for [recovery and reruns](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#recovery-and-reruns), [verification](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#verification) and [attestations](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#attestations). Reconciliation relies on deterministic builds: npm archives use the captured `SOURCE_DATE_EPOCH`, zips are byte-reproducible with the same Node.js version, and `GitHubAction` build commits are identical for the same release commit and output. A different rebuild conflicts with the existing tag and fails. Dirty trees and later local history require inspection, never automatic rewinds. There is no restoration API or checkpoint schema.

- **Registry visibility.** Only npm E404 responses are retried.
- **Without a registry.** With `publisher: null`, the host is required. `release.json` records `registry: false`, and Git tags and hosted asset checksums are the reconciliation boundary.
- **Release assets.** Package commands need not be reproducible, such as when they sign files, so assets are not rebuilt and compared like archives. Copies retained for the same release commit are checked against their inventory and reused, and the artifact check runs again. Copies of another version in a reused artifacts directory are discarded. Hosted assets are reconciled by SHA-256.
- **Downloads.** `downloads.json` in the artifacts directory records the configured downloads, each file's checksum and the release commit, so `npr release` after `npr prepare` in the same job reuses unchanged files. The CLI downloads artifacts itself through the REST API, rather than the workflow running `actions/download-artifact`, so all callers share one implementation, and downloads happen after the release commit. The job's own `npm-release-*` artifacts never match. This needs `actions: read`, which every caller grants. So the `GH_TOKEN` that project commands already see can also read the repository's workflow runs and artifacts.
- **Diagnostics.** `release.json` records phases, steps, identity, refs, checksums and errors with atomic replacement. Phase flags never skip work.
- **Preservation.** `VerifyPreservedRelease` downloads the upload through the REST API and compares the retained archives, notes and assets byte for byte, reusing the download client and ZIP reader of `download`, which check the run, expiry, size and digest. The artifact name binds the run and attempt. GitHub may not show an upload at once, so only a missing listing or a 404 from its download is tried again, within the same bound as an unseen tag. It runs only on GitHub with `NPR_ARTIFACT_ID` set, which both Actions interfaces pass, and logs when it is missing. Git bundles and `release.json` are not compared. Local callers arrange their own durable storage.
- **Attestations.** GitHub creates attestations only through `actions/attest`, so the YAML creates them and the CLI decides what they cover. Preparation writes `attestation-subjects.txt` in `sha256sum` format, listing each archive, release asset and SBOM by its released name, then each container image by its `registry/repository` and the digest of its index. `CheckContainers` computes that digest from the retained files before any push. The attest step runs between the upload and publication. Its outputs reach publication as `NPR_ATTESTATION_ID` and `NPR_ATTESTATION_URL`, and those of the [SBOM](#sbom) step as `NPR_SBOM_ATTESTATION_ID` and `NPR_SBOM_ATTESTATION_URL`, with `NPR_ATTESTATIONS` so that a missing ID fails. Publication repeats preparation but keeps the attested list, and `RecordAttestation` checks the rebuilt files against it. Preflight rejects unknown kinds. npm provenance from Trusted Publishing is separate.
- **`npr verify`** rechecks the retained artifact, remote release tag and registry metadata without republishing or changing Git history. With `--attestations` it runs `gh attestation verify` for each attested file and image and each kind first. It fails if they are not exactly the ones that the attestation in `release.json` records. It trusts `release.json` and never reads the configuration at the tag. The version tag in the registry must hold the recorded image. npr downloads that index and gives it to `gh` as a file, so `gh` needs no registry login.

See [Recovery and Reconciliation](docs/recovery.md).

## Runtime and Tests

Consumers require Node.js 22.14+, 24 or 26+. Development uses Node.js 26 and npm 12, and tooling requirements stay separate from strict consumer engines. npm 11 and 12 emit different pack and view JSON, so only one unambiguous record is accepted and package CI exercises both. Preflight tests inject the HTTP client and `gh`.

Lint and Package PR jobs skip their checks when the PR description carries a matching `already-tested` claim, keeping required job names. Missing or stale claims run normal CI. The Test workflow, `master` pushes, coverage and release workflows never use claims. Claims are trusted statements, not execution evidence. See [Local Check Claims](CONTRIBUTING.md#local-check-claims).

Release tests run the real implementation against isolated Git remotes, actual tarballs and installed consumers, intercepting only registry and hosted-release calls. They do not prove live OIDC, provenance or Actions artifact uploads. The optional `npm-package-release/testing` export gives consumers disposable local Git projects and explicit publisher and host adapters. See [Testing Custom Workflows](docs/testing.md).

## Artwork

The logo is a package box with an upward release arrow and a transparent packing-tape cutout. Its geometry and red (`#cb3837`) draw on the [npm](https://www.npmjs.com) aesthetic, but it is original artwork, not the npm wordmark or an npm endorsement. GitHub Copilot created the SVG on behalf of @dblock. No third-party artwork or fonts are embedded, and both assets use the project's [MIT license](LICENSE).

To change it:

1. Edit [assets/logo.svg](assets/logo.svg), the source of truth. It contains only paths and no external resources.
2. Regenerate the transparent 512-pixel [assets/logo.png](assets/logo.png) with `rsvg-convert --width 512 --height 512 --output assets/logo.png assets/logo.svg`.
3. Inspect the full-size PNG and a 160-pixel rendering on light and dark backgrounds for clipping, contrast and a recognizable box-and-arrow silhouette. Keep the padding and tape cutout transparent. Do not add a background.

Keep both files in the npm archive. The README shows the logo above its title at 160 pixels with alt text, using an absolute raw GitHub URL because npm resolves relative URLs against its package page.
