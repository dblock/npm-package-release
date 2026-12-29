# Working on npm-package-release

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [DESIGN.md](DESIGN.md) before making changes. CONTRIBUTING has the setup, commands, tests, local check claims, and pull request rules. DESIGN has the architecture, and links to the [releases-as-code design](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md) for release behavior. [Detailed Usage](docs/usage.md) is the CLI, API, hooks, and recovery contract. This package releases npm packages, zip archives, and JavaScript GitHub Actions; it is not a general release service.

## Implementation and Validation

- Write strict TypeScript in `src/`. Keep `npm-package-release` as the repository and npm package name, `npr` as the CLI, and `npr.config.js` as its configuration module.
- Support Node.js 22.14+, 24, and 26+, and develop with Node.js 26 and npm 12. Keep consumer engine checks strict and separate from development-tool requirements.
- Use public Node.js, npm, Git, and GitHub interfaces. Verify and prefer current stable tool and dependency releases.
- Run `npm test` and `npm run lint` before every push, including PR updates, and `npm run test:package` before committing packaging or public-entry changes. Inspect and install the real archive, not just source files.
- Run `npm run test:coverage` and aim near full line and branch coverage, especially of real error paths, without trivial assertions or hiding implementation code.
- Claim a check in a PR only after running it completely as described in [Local Check Claims](CONTRIBUTING.md#local-check-claims). Omit claims for environments you did not reproduce.

## Release Invariants

- Preserve clean-checkout and trusted-staging boundaries, immutable release identity, reproducible exact-artifact publication, nonempty release notes, conflicting-output guards, atomic release pushes, and recovery after partial failure.
- Never retry publication automatically, and never validate the advanced manifest instead of the released artifact.
- Audit every packed npm tarball against Git blobs at the release (or build) commit. Only `generatedFiles` globs and download directories are exempt. Keep zips byte-reproducible.
- Reconcile from the current checkout and supplied inputs: registry checksums, Git trees and refs, archive bytes, and hosted outputs. Never use `release.json` phases to skip or republish, and do not add a saved workflow descriptor or bundle restoration API.
- Never rewind descendants or overwrite conflicting archives, assets, or tags, including `GitHubAction` build tags. Push only source commits to the branch. The only tags that move are opt-in [floating tags](docs/usage.md#floating-tags), after the release tag is pushed and verified, never backwards, never `vX.Y.Z`, and with a leased force push separate from the non-forced release push.
- With `branchUpdates: "none"`, push only the release tag, never the branch. With `"pull-request"`, never push to the release branch or force a `release/` branch. Either release belongs to the branch that has its source commit; place tagged commits with `src/branch-updates.ts`, never with `git tag --merged`. With `tagUpdates: "none"`, the tag is on the source commit, so no step may commit or keep a changed file.
- A [prerelease](docs/usage.md#prerelease-versions) or [channel build](docs/usage.md#pre-release-channels) never publishes with `latest`, and a [patch branch](docs/usage.md#patch-branches) never does by default. Validate the whole [workspace graph](docs/usage.md#several-packages) before any change and never publish a private package. Independent workspace versions and alternate package registries and hosts stay deferred.
- [Containers](docs/usage.md#container-images) only push images among the retained release assets, without a container runtime. Keep credentials on the registry origin and its HTTPS token realm, never replace a version tag or move `latest` or `X.Y` back, and test against fake registries only.
- Keep `npr preflight` read-only: no edits, commits, tags, pushes, packs, uploads, or publication, and never use the npm credential its OIDC exchange returns. The reusable workflow's `dry-run` also prepares and uploads the release, and must never push, publish, attest, or create a hosted release.
- Gate the Actions release on a successful prepublication upload, and keep both Actions interfaces passing its `artifact-id` as `NPR_ARTIFACT_ID`. Keep reusable and composite CLI behavior consistent, preserve failure-aware uploads, and never make a pinned workflow depend on a moving action reference.
- Keep [attestations](docs/usage.md#build-provenance-attestations) opt-in: a list of kinds, never a boolean. Never run `actions/attest` with an empty `sbom-path`, which signs build provenance instead. The reusable workflow declares no permissions.
- Keep semantic releases opt-in and numeric, manual-changelog behavior unchanged. Never restore analysis from downloaded artifacts or cache it on a reusable workflow instance. No eligible changes fail before project edits. See [Semantic Releases](docs/semantic.md).

## API Invariants

- Compose class-based `Step<Input, Output>` contracts with typed lifecycle records, not an untyped shared bag. Keep the runner provider-independent and accept service instances directly in workflow options. CLI modules and release API calls require workflow instances, not configuration objects.
- Default numeric notes to `KeepAChangelog`; `IntrideaChangelog`, `GitHubReleaseNotes`, and custom classes are selected explicitly.
- A changelog with `generate` runs once per invocation before edits. Save its notes only in the current Actions invocation state and the annotated release tag's message, read them back from an existing tag instead of regenerating, never restore them from artifacts, keep it numeric-only and template-free, and never reach GitHub in tests.
- Do not restore format objects, hosting flags, legacy validation hooks, separate service-argument adapters, or other unreleased compatibility paths.
- Do not weaken contracts with `any`, hide failed negative type tests, or assume types prove that custom steps preserve release safety. Test custom composition, replacement services, frozen records, and installed declarations. See [Composable Workflows](docs/workflows.md).
- [Public parameters](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#public-parameters) take values that say what they mean, not true/false switches. This covers workflow and action inputs, configuration options, CLI flags, and documented outputs. For example, `publisher: null`, `development: null` (a `DevelopmentPolicy`, see [Projects and Versions](DESIGN.md#projects-and-versions)), and `attestations: build-provenance`. `dry-run` (`--dry-run`, `dryRun`) is the exception, and semantic rule matchers such as `breaking` filter commits rather than switch behavior. Released booleans stay until a breaking release replaces them; don't add new ones. `GitHubReleaseHost`'s `latest` predates this rule and is due to be replaced.
- [Version references](docs/usage.md#version-references) are validated at workflow construction into frozen copies whose patterns capture `version`, and may not target `.github/workflows/`. Read every selected file and match every pattern before writing, replace only captures, keep repeated preparation byte-identical, and apply them inside trusted staging.
- Keep [lifecycle hook](docs/hooks.md) registries immutable and invocation failures isolated. Preparation hooks run inside trusted staging; other hooks may not smuggle edits into commits. Nothing but the release itself may commit: check the checked-out commit with `unmoved` after running project code. Preserve original exceptions, report hook identity, skip hooks for disabled operations, and suppress whole-release success during preparation.
- Keep [changelog templates](docs/changelogs.md) on class instances. Strip prompts only outside opaque Markdown examples, reject prompt-only notes before writing, preserve references and source offsets, and restore only the intended category template.
- Edit Markdown sections with the shared parser, not regular expressions over whole documents. Keep both `replace` forms on [`MarkdownSection`](docs/markdown.md), with exact-heading checks, preserved surrounding content and newline style, and pre-write validation.
- Keep the [testing API](docs/testing.md) on the optional `npm-package-release/testing` subpath with no test-framework dependency. Preserve owned temporary cleanup, isolated environments, local remotes and publication, exact-byte reconciliation, all-files-before-copy preflight with canonical symlink boundaries, and rejection of Git metadata.
- Keep domain `Release` data, execution metadata, and provider clients separate. Never place environments, credentials, or raw event payloads in [execution snapshots](docs/execution.md), and preserve the original error when failure reporters fail.

## Documentation and Versions

- Keep Markdown paragraphs on one line. Update documentation with behavior, keep DESIGN current, and do not write an implementation diary.
- Add changelog entries in the [CONTRIBUTING format](CONTRIBUTING.md#pull-requests).
- Preserve the logo files under `assets/`, their provenance, and their place in the README and npm archive. Follow [artwork maintenance](DESIGN.md#artwork).
- Before changing the version, check the npm registry to establish whether the current version was released; ask if you cannot. Keep unreleased versions unchanged. If released, bump in the same PR as the change and synchronize `package.json`, `package-lock.json`, and the Next changelog heading. Features in `0.x` increment minor and reset patch (`0.1.1` to `0.2.0`); features in `1.x` and later increment minor and preserve patch (`5.3.1` to `5.4.1`). Breaking changes in `0.x` increment minor and reset patch without a major bump. In `1.x` and later, ask before choosing a major bump. Document breaking behavior and migration guidance.
- Documentation pins target verified published versions. Keep the package and Actions interfaces at the same version.

## Git and Publication Safety

- Inspect status, branches, and worktrees before switching, and preserve unrelated work. Use topic branches in the existing checkout; use worktrees only for parallel tasks. Follow the [pull request rules](CONTRIBUTING.md#pull-requests).
- After merges, fetch and prune, verify the merged state through GitHub, and remove only clean, unneeded worktrees and merged branches. Never delete active branches or discard work.
- Never merge, publish, tag, create releases, or set up credentials without explicit authorization. Never overwrite published versions or release tags. Staging, approval, rejection, registry tag updates, credentials, protections, and release dispatch each need explicit approval.
- Release automation may push release and next-development commits directly to `master`, only after separate release authorization. Ordinary development still requires PRs. Keep the `release` environment restricted to `master` and npm trust restricted to `dblock/npm-package-release`, caller `self-release.yml`, environment `release`. See [RELEASING.md](RELEASING.md).
- Keep `self-release.yml` a thin manual caller of the local `release.yml` with `build-command: npm run build`, not a duplicate pipeline or repository-variable gate. Build the checkout before invoking its CLI.
- The root `npr.config.js` is this repository's release configuration, not a consumer default. Preserve its installed-archive checks, test it unchanged against isolated fixtures, and never substitute checkout imports for consumer checks. Its `next` hook pins README and docs references to the released version and preserves everything else.
- Consumer docs reserve a new name with an empty, deprecated `0.0.0` placeholder and let the workflow publish the first real release; never instruct a manual publication of a real release. `npr reserve`, `trust`, and `bootstrap` never store or read npm tokens, contact npm only after validating every input, and make no npm calls with `--dry-run`; test them with injected runners.
- A pending stage blocks direct publication of that version. Never present a rebuilt archive as the published one. Do not store long-lived npm tokens.

## Sibling Projects

This is one of several [Releases as Code](https://code.dblock.org/2026/11/12/releases-as-code.html) libraries, whose features we keep uniform. Before you add, change or remove a feature, or fix a bug the others may share, read and follow <https://raw.githubusercontent.com/dblock/releases-as-code/master/CONVENTIONS.md>. If you cannot read it, tell the user.
