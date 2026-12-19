# Changelog

## 0.7.0 (Next)

- [#81](https://github.com/dblock/npm-package-release/pull/81): Release patches from maintenance branches listed in `branches`, published with the `release-BRANCH` dist-tag or `distTag` and a GitHub Release that is not marked latest; the reusable workflow checks out the dispatched branch - [@dblock](https://github.com/dblock).
- [#82](https://github.com/dblock/npm-package-release/pull/82): Publish GitHub's generated pull request notes instead of a changelog file with `changelog: new GitHubReleaseNotes()`, generated once during preparation and reused by publication and retries in the same job - [@dblock](https://github.com/dblock).
- [#83](https://github.com/dblock/npm-package-release/pull/83): Attach project-built files to the GitHub Release with `assets: new ReleaseAssets({ files, packageCommand, artifactCheckCommand })`, retained with a SHA-256 inventory, checked by a project command, preserved with the prepared artifacts, and verified by `npr verify`; `TestReleaseHost` keeps files other than the npm tarball at `host.asset(name, version, filename)` - [@dblock](https://github.com/dblock).
- [#84](https://github.com/dblock/npm-package-release/pull/84): Download artifacts of the current Actions run, assets of an earlier release, and pinned HTTPS files with `download: [new ArtifactDownload({ name, into })]`, `ReleaseAssetDownload`, and `UrlDownload`, after the release commit and before the package command, for the npm tarball or release assets; callers of the reusable workflow must now grant `actions: read` - [@dblock](https://github.com/dblock).
- [#86](https://github.com/dblock/npm-package-release/pull/86): Run the reusable workflow on a pinned runner or in a container with `runs-on` and `container`, and install missing system tools first with `system-setup-command` - [@dblock](https://github.com/dblock).
- [#87](https://github.com/dblock/npm-package-release/pull/87): Check release prerequisites with `npr preflight` before every Actions release: a clean checkout, npm Trusted Publishing, push access, and GitHub rulesets. The reusable workflow's `dry-run` input runs only these checks - [@dblock](https://github.com/dblock).
- [#88](https://github.com/dblock/npm-package-release/pull/88): Before publishing from Actions, download the `npm-release-prepared-RUN-ATTEMPT` upload through the GitHub REST API with the new `VerifyPreservedRelease` step. It checks the run, attempt, size, and digest of the upload, and compares the retained archives, notes, and assets byte for byte. Custom Actions workflows should pass the `artifact-id` of the upload as `NPR_ARTIFACT_ID` - [@dblock](https://github.com/dblock).
- [#89](https://github.com/dblock/npm-package-release/pull/89): Check that every file in the npm tarball matches Git at the release commit before tagging or publishing. Packages that ship build output Git ignores must list it in the new `generated` option, such as `generated: ["dist/**"]`; see UPGRADING. Files under `download` directories are always allowed - [@dblock](https://github.com/dblock).
- [#90](https://github.com/dblock/npm-package-release/pull/90): Name the changed paths when the checkout is not clean, and the `.gitignore` lines that would ignore untracked setup or build output, such as `/node_modules/` - [@dblock](https://github.com/dblock).
- [#91](https://github.com/dblock/npm-package-release/pull/91): Keep generated release notes in the message of an annotated release tag, so a re-run attempt or a new dispatch after the tag is pushed reuses them instead of calling GitHub again - [@dblock](https://github.com/dblock).
- [#92](https://github.com/dblock/npm-package-release/pull/92): Attest the npm tarball, zip archives, and release assets with `actions/attest` before publication with the new `attestations: build-provenance` input. The attestation is recorded in `release.json` with its kind, and `npr verify --attestations build-provenance` checks it. npm provenance is unchanged. The reusable workflow now uses its caller's permissions, so callers grant `attestations: write` only for `build-provenance` - [@dblock](https://github.com/dblock).
- [#93](https://github.com/dblock/npm-package-release/pull/93): Release SemVer prerelease versions, such as `1.2.0-rc.1`, with the npm dist-tag `next` or `prereleaseDistTag`, never `latest`. The GitHub Release is marked as a prerelease and not latest, floating tags and maintenance dist-tags don't move, and the next development version is `1.2.0-rc.2` - [@dblock](https://github.com/dblock).
- Your contribution here.

## 0.6.0 (2026/12/04)

- [#74](https://github.com/dblock/npm-package-release/pull/74): Release several projects with one version with `projects`, such as `GitHubAction` with an `NpmPackage` packed from its build commit, so one release ships actions and a command-line tool - [@dblock](https://github.com/dblock).
- [#75](https://github.com/dblock/npm-package-release/pull/75): Choose the next development version with a `development` policy, `new PatchDevelopment()` by default or `null` to release without a next-development commit, replacing `SemanticReleaseWorkflow`'s `nextDevelopment` boolean - [@dblock](https://github.com/dblock).
- [#76](https://github.com/dblock/npm-package-release/pull/76): Simplify the documentation, leading each page with what to do and moving internals to DESIGN - [@dblock](https://github.com/dblock).

## 0.5.0 (2026/12/04)

- [#63](https://github.com/dblock/npm-package-release/pull/63): Document `gh api` commands that restrict the `release` environment to the default branch, with separate README sections for new and existing npm packages - [@dblock](https://github.com/dblock).
- [#64](https://github.com/dblock/npm-package-release/pull/64): Document that `npr reserve` may not deprecate the `0.0.0` placeholder while npm is still processing a new package, and how to deprecate it after the first release - [@dblock](https://github.com/dblock).
- [#66](https://github.com/dblock/npm-package-release/pull/66): Let the new-package commands run unchanged from a package checkout by reading the default branch, repository, package name, and version from `gh` and `package.json` instead of hard-coding `master` and placeholders - [@dblock](https://github.com/dblock).
- [#67](https://github.com/dblock/npm-package-release/pull/67): Make the detailed usage guide self-contained by copying the installation, configuration, and release workflow steps instead of referring to the README - [@dblock](https://github.com/dblock).
- [#68](https://github.com/dblock/npm-package-release/pull/68): Reject `versionReferences` and `releaseReferences` that select files under `.github/workflows/`, which a workflow's `GITHUB_TOKEN` cannot push, when the workflow is constructed and before references are written - [@dblock](https://github.com/dblock).
- [#59](https://github.com/dblock/npm-package-release/pull/59): Run every Test environment as runtime-balanced shards with testlanes, merging shard coverage for Coveralls; Test no longer uses local claims - [@dblock](https://github.com/dblock).
- [#69](https://github.com/dblock/npm-package-release/pull/69): Split the release tests into three files so testlanes can balance them across shards; on Windows they took more than 100 seconds in one file - [@dblock](https://github.com/dblock).
- [#71](https://github.com/dblock/npm-package-release/pull/71): Update testlanes to 0.3.0, which has no separate planning job, cutting the Test workflow from 380 to 261 seconds - [@dblock](https://github.com/dblock).
- [#72](https://github.com/dblock/npm-package-release/pull/72): Release several JavaScript actions from one repository with the `GitHubAction` option `actions`, which lists the directories that hold each action's metadata; `ActionBuild.metadata` is now a list of paths - [@dblock](https://github.com/dblock).

## 0.4.0 (2026/11/26)

- [#60](https://github.com/dblock/npm-package-release/pull/60): Document reserving a new package name with a `0.0.0` placeholder so the release workflow publishes the first real version through Trusted Publishing instead of a manual first release - [@dblock](https://github.com/dblock).
- [#61](https://github.com/dblock/npm-package-release/pull/61): Add `npr reserve`, `npr trust`, and `npr bootstrap` to publish a deprecated `0.0.0` placeholder for a new npm name and configure GitHub Actions Trusted Publishing, with `--dry-run` previews - [@dblock](https://github.com/dblock).

## 0.3.0 (2026/11/25)

- [#38](https://github.com/dblock/npm-package-release/pull/38): Upgrade already-tested Action and CLI installer pins to v0.2.0 while preserving environment-specific claims and independent coverage and publication checks - [@dblock](https://github.com/dblock).
- [#51](https://github.com/dblock/npm-package-release/pull/51): Release without a package registry with `publisher: null`, making the GitHub Release the only destination and skipping registry lookup, publication, and visibility checks - [@dblock](https://github.com/dblock).
- [#52](https://github.com/dblock/npm-package-release/pull/52): Add `versionReferences` and `releaseReferences` to update version captures in other files, such as manifests and install snippets, in the release and next-development commits - [@dblock](https://github.com/dblock).
- [#53](https://github.com/dblock/npm-package-release/pull/53): Add `ZipArchive`, a project that releases a byte-reproducible zip of a build directory, such as a private browser extension, as a GitHub Release asset - [@dblock](https://github.com/dblock).
- [#55](https://github.com/dblock/npm-package-release/pull/55): Add `GitHubAction`, a project that releases a JavaScript GitHub Action by tagging a reproducible build commit containing its ignored build output on top of the release commit - [@dblock](https://github.com/dblock).
- [#56](https://github.com/dblock/npm-package-release/pull/56): Add opt-in `floatingTags` (`["major", "minor"]` or `["major"]`) to move `vX` and `vX.Y` forward to each release with leased atomic pushes, never backwards and never for `vX.Y.Z` - [@dblock](https://github.com/dblock).

## 0.2.0 (2026/11/13)

- [#27](https://github.com/dblock/npm-package-release/pull/27): Validate self-release documentation against its captured source instead of a fixed historical version and finish next-development metadata after the verified 0.1.1 publication - [@dblock](https://github.com/dblock).
- [#28](https://github.com/dblock/npm-package-release/pull/28): Make the logo's packing-tape cutout transparent in both SVG and PNG assets - [@dblock](https://github.com/dblock).
- [#30](https://github.com/dblock/npm-package-release/pull/30): Track active steps separately from completed phases and mark early next-development failures as failed verification without retrying publication - [@dblock](https://github.com/dblock).
- [#31](https://github.com/dblock/npm-package-release/pull/31): Separate release and next-development Git commit operations from ordinary commit messages while preserving reconciliation guards - [@dblock](https://github.com/dblock).
- [#32](https://github.com/dblock/npm-package-release/pull/32): Snapshot numeric workflow configuration at construction without freezing injected service instances - [@dblock](https://github.com/dblock).
- [#33](https://github.com/dblock/npm-package-release/pull/33): Extract date selection, repository preflight, and captured-input transport from release initialization without changing side-effect ordering - [@dblock](https://github.com/dblock).
- [#34](https://github.com/dblock/npm-package-release/pull/34): Reuse parsed Markdown and heading boundaries for unchanged changelog source while preserving source offsets and line endings - [@dblock](https://github.com/dblock).
- [#36](https://github.com/dblock/npm-package-release/pull/36): Adopt environment-specific already-tested PR claims while preserving default-branch CI, coverage uploads, and publication checks - [@dblock](https://github.com/dblock).

## 0.1.1 (2026/11/11)

- [#24](https://github.com/dblock/npm-package-release/pull/24): Document manual first-release approval and subsequent Trusted Publishing setup with command-first consumer instructions, verified release metadata, the npm version badge, and an npm-compatible README logo URL - [@dblock](https://github.com/dblock).
- [#25](https://github.com/dblock/npm-package-release/pull/25): Configure Trusted Publishing for self-release with a master-only environment and verified direct-push release protections - [@dblock](https://github.com/dblock).
- [#26](https://github.com/dblock/npm-package-release/pull/26): Keep offline CLI lookup from blocking nested npm installs, test self-release with a cold npm cache, and show failed command output in CLI diagnostics - [@dblock](https://github.com/dblock).

## 0.1.0 (2026/11/11)

- [#2](https://github.com/dblock/npm-package-release/pull/2): Shorten the CLI name to `npr` and the planned configuration filename to `npr.config.js` - [@dblock](https://github.com/dblock).
- [#3](https://github.com/dblock/npm-package-release/pull/3): Implement npm release orchestration, changelog/version preparation, exact-artifact validation and publication, reusable Actions interfaces, and recovery verification - [@dblock](https://github.com/dblock).
- [#4](https://github.com/dblock/npm-package-release/pull/4): Compose configurable release workflows from class-based steps and strongly typed service interfaces, with TypeScript declarations and a compatible default workflow - [@dblock](https://github.com/dblock).
- [#5](https://github.com/dblock/npm-package-release/pull/5): Separate immutable release data from provider-neutral execution contexts, with injectable local/GitHub providers, frozen step history, and structured success/failure reporting - [@dblock](https://github.com/dblock).
- [#6](https://github.com/dblock/npm-package-release/pull/6): Reconcile matching npm, Git, and hosted-release outputs and preserve prepublication recovery artifacts - [@dblock](https://github.com/dblock).
- [#7](https://github.com/dblock/npm-package-release/pull/7): Add opt-in semantic releases with replaceable history, Conventional Commits analysis, version selection, generated notes, and immutable decisions without reanalysis - [@dblock](https://github.com/dblock).
- [#8](https://github.com/dblock/npm-package-release/pull/8): Add a tested self-release configuration with installed SDK/CLI validation and a concrete, separately authorized first-publication procedure - [@dblock](https://github.com/dblock).
- [#9](https://github.com/dblock/npm-package-release/pull/9): Share release service defaults and preparation sequences without changing workflow contracts or recovery checks - [@dblock](https://github.com/dblock).
- [#10](https://github.com/dblock/npm-package-release/pull/10): Default to KeepAChangelog with class-based service options and workflow-instance exports, remove unreleased configuration adapters, and document minimal Trusted Publishing setup targeting 0.1.0 - [@dblock](https://github.com/dblock).
- [#11](https://github.com/dblock/npm-package-release/pull/11): Add typed, ordered lifecycle hook classes for numeric and semantic workflows with trusted preparation edits, success/failure notifications, and precise failure diagnostics - [@dblock](https://github.com/dblock).
- [#12](https://github.com/dblock/npm-package-release/pull/12): Add an original npm-inspired box-and-arrow logo with editable artwork and packaged README assets - [@dblock](https://github.com/dblock).
- [#13](https://github.com/dblock/npm-package-release/pull/13): Reuse the release workflow for this library's own checkout SDK with optional tooling builds, durable prepublication artifacts, and documented setup/recovery - [@dblock](https://github.com/dblock).
- [#14](https://github.com/dblock/npm-package-release/pull/14): Support categorized Intridea notes and opt-in Keep a Changelog contribution templates with safe prompt/category cleanup - [@dblock](https://github.com/dblock).
- [#15](https://github.com/dblock/npm-package-release/pull/15): Add source-preserving Markdown section updates with exact-heading validation for release-managed documentation - [@dblock](https://github.com/dblock).
- [#16](https://github.com/dblock/npm-package-release/pull/16): Add an optional consumer testing kit with disposable Git projects, local publication adapters, safe explicit fixture copying, and an executable lifecycle example - [@dblock](https://github.com/dblock).
- [#18](https://github.com/dblock/npm-package-release/pull/18): Overload Markdown section replacement with optional literal or regular-expression substitutions while preserving surrounding content - [@dblock](https://github.com/dblock).
- [#19](https://github.com/dblock/npm-package-release/pull/19): Copy whole fixture projects by default, including hidden files, with optional glob strings or exact file lists and Git metadata/alias protection - [@dblock](https://github.com/dblock).
- [#20](https://github.com/dblock/npm-package-release/pull/20): Follow ruby-gem-release's independently idempotent operations, remove checkpoint restoration and complete APIs, and preserve upload-gated reproducible artifacts with invocation-local semantic analysis - [@dblock](https://github.com/dblock).
- [#21](https://github.com/dblock/npm-package-release/pull/21): Update README and documentation package/Actions pins to the published version during self-release development preparation - [@dblock](https://github.com/dblock).
- [#22](https://github.com/dblock/npm-package-release/pull/22): Verify GitHub release assets without API digests by downloading and hashing their raw bytes - [@dblock](https://github.com/dblock).
- [#23](https://github.com/dblock/npm-package-release/pull/23): Maintain dated, source-preserving changelog files from captured semantic release notes - [@dblock](https://github.com/dblock).
- [#24](https://github.com/dblock/npm-package-release/pull/24): Document a staged bootstrap for the first real release through Trusted Publishing, with explicit approval and registry verification gates - [@dblock](https://github.com/dblock).
