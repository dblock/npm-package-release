# Detailed Usage

## Requirements

- One public root npm package on `registry.npmjs.org`, or several [workspaces](#several-packages) with one version, with a numeric version or a [prerelease](#prerelease-versions), and an optional matching `package-lock.json`.
- Node.js 22.14+, 24, or 26+, Git, and npm 11.5.1+ for Trusted Publishing. The workflow defaults to Node.js 26 and npm 12.
- `gh` and `GH_TOKEN` for GitHub Releases, and for the repository rules check on GitHub Actions.

Built-in services do not support alternate registries or independent workspace versions; [custom workflows](workflows.md) can supply their own classes. Projects not published to a registry can [release only as a GitHub Release](#releases-without-a-registry), including [JavaScript GitHub Actions](#github-actions-releases).

The CLI is `npr`, installed with this package (not the unrelated npm package named `npr`). Always upgrade the dependency and the pinned workflow or action together.

## New Project Setup

Run these steps from a checkout of **your package's repository** with Node.js 26 and npm 12. The commands read the package name and version from `package.json`, and `gh` infers the GitHub repository and default branch from the checkout.

### 1. Install and Configure

Install the tool as an exact development dependency and commit the lockfile:

```sh
npm install --save-dev --save-exact npm-package-release@0.7.0
```

Create `npr.config.js`:

```js
import { KeepAChangelog, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  changelog: new KeepAChangelog(),
});
```

You need a numeric package version, a GitHub `repository` URL in `package.json`, and a `CHANGELOG.md` with `## [Unreleased]` and real notes. `KeepAChangelog` is the default when omitted, and default validation runs `npm test` and `npm run lint`. CommonJS projects use `npr.config.mjs` and set the workflow's `config` input to match.

### 2. Add the Release Workflow

Add `.github/workflows/release.yml`, from [`examples/release.yml`](../examples/release.yml):

```yaml
name: Release

on:
  workflow_dispatch:
    inputs:
      version:
        description: Optional release version.
        type: string
        required: false

permissions:
  actions: read
  contents: write
  id-token: write

jobs:
  release:
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.7.0
    with:
      version: ${{ inputs.version }}
```

Merge the workflow and the locked dependency into your default branch.

### 3. Reserve the Package Name

Skip this step if your package is already published. npm accepts a trusted publisher only for an existing package, so reserve a new name with an empty `0.0.0` placeholder and let the workflow publish your real first version. Keep your checked-in version at an unpublished `0.1.0`.

```sh
npm exec --offline -- npr reserve --dry-run
npm login --registry=https://registry.npmjs.org
npm exec --offline -- npr reserve
npm view "$(node -p "require('./package.json').name")" versions --json --registry=https://registry.npmjs.org
```

`npr reserve` reads the name, license, and repository URL from `package.json` (`--name` and `--license` override them), fails if the name exists, publishes a placeholder containing only `package.json`, and tries to deprecate it. Complete the npm 2FA prompt yourself.

- If npm is still processing the new package, deprecation prints `npm warn deprecate No version found for 0.0.0`. This is harmless; [deprecate it after your first release](#deprecate-the-placeholder).
- The placeholder stays `latest` until the workflow publishes `0.1.0`. Deprecation does not delay later publication.
- Do not create a Git tag or GitHub Release for the placeholder.

### 4. Configure GitHub

Have an authorized administrator change the default branch's rules so the workflow can push release and next-version commits and release tags (and move `vX`/`vX.Y` tags if you use [floating tags](#floating-tags)):

- Remove blocking PR requirements.
- Keep force-push and deletion protections, with no bypass actors.

This allows fast-forward direct pushes by **all writers**, not only Actions; keep using PRs for ordinary development. The tool never changes repository protections itself.

### 5. Configure Trusted Publishing

Authenticate to npm, then add and inspect the publisher:

```sh
npm exec --offline -- npr trust --dry-run
npm exec --offline -- npr trust
```

`npr trust` runs `npm trust github` with direct-publish permission, then `npm trust list`. Defaults and overrides:

| Field | Default | Override |
| --- | --- | --- |
| Repository | `package.json` `repository`, then the `origin` remote | `--repo YOUR_OWNER/YOUR_REPO` |
| Workflow | `release.yml` | `--file` |
| Environment | `release` | `--env` |

Use the filename of **your calling workflow**, not the reusable one, and check the saved owner, repository, filename, environment, and direct-publish permission. Do not add an npm token or `NODE_AUTH_TOKEN` to GitHub secrets. A new publisher must publish within [two days](https://docs.npmjs.com/trusted-publishers/), so configure it when you are ready; `npr bootstrap` reserves and trusts in one step.

#### Restrict the Release Environment

GitHub creates the unprotected `release` environment on the first run, and npm does not check the branch, so a dispatch from any branch can publish. Restricting it to your default branch is optional; it matters only when some writers can push branches but not the default branch. To restrict it and read both settings back:

```sh
repo="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
branch="$(gh repo view --json defaultBranchRef --jq .defaultBranchRef.name)"
gh api --method PUT "repos/$repo/environments/release" \
  -F "deployment_branch_policy[protected_branches]=false" \
  -F "deployment_branch_policy[custom_branch_policies]=true"
gh api --method POST "repos/$repo/environments/release/deployment-branch-policies" \
  -f name="$branch" -f type=branch
gh api "repos/$repo/environments/release" --jq .deployment_branch_policy
gh api "repos/$repo/environments/release/deployment-branch-policies" --jq '.branch_policies[] | "\(.type) \(.name)"'
```

Expect `{"custom_branch_policies":true,"protected_branches":false}` and `branch master` (or your default branch). Repeat the `POST` with `name` set to each [patch branch](#patch-branches) you release from. Updating the environment is idempotent; adding an existing branch policy fails without changes. To require approval before each release, add reviewers in **Settings → Environments → release**.

### 6. Release From Actions

Merge your release notes and run tests and lint. Then dispatch the checked-in version (`0.1.0` for a new package, otherwise your next unpublished version):

```sh
branch="$(gh repo view --json defaultBranchRef --jq .defaultBranchRef.name)"
gh workflow run release.yml --ref "$branch"
gh run list --workflow release.yml --limit 5
npm view "$(node -p "const p = require('./package.json'); p.name + '@' + p.version")" version dist.integrity dist.shasum --json --registry=https://registry.npmjs.org
```

A dispatch does not confirm publication. Check the run summary, the GitHub tag and release, and that the registry checksums match the retained artifact. Before retrying a failed or ambiguous run, see [Recovery](#recovery).

#### Deprecate the Placeholder

After your first release is `latest`, deprecate the `0.0.0` placeholder if `npr reserve` could not:

```sh
name="$(node -p "require('./package.json').name")"
npm view "$name@0.0.0" deprecated --registry=https://registry.npmjs.org
npm deprecate "$name@0.0.0" "Placeholder reserving this name. Install a later version." --registry=https://registry.npmjs.org
```

Skip `npm deprecate` if `npm view` already prints a message. This step is optional and does not affect later publication. Leave any internal `0.0.0-stage` version alone.

## CLI

```sh
npm exec --offline -- npr --help
npm exec --offline -- npr reserve [--name NAME] [--license SPDX] [--dry-run]
npm exec --offline -- npr trust [--name NAME] [--repo OWNER/REPO] [--file release.yml] [--env release] [--dry-run]
npm exec --offline -- npr bootstrap [--name NAME] [--license SPDX] [--repo OWNER/REPO] [--file release.yml] [--env release] [--dry-run]
npm exec --offline -- npr release
npm exec --offline -- npr release --version 1.2.3 --config npr.config.js
npm exec --offline -- npr prepare --artifacts /path/to/artifacts
npm exec --offline -- npr preflight --version 1.2.3
npm exec --offline -- npr notify-failure --artifacts /path/to/artifacts
npm exec --offline -- npr release --version next
npm exec --offline -- npr verify --artifacts /path/to/retained-artifacts
npm exec --offline -- npr verify --artifacts /path/to/retained-artifacts --attestations build-provenance --repo owner/example
```

| Command | What It Does |
| --- | --- |
| `reserve`, `trust`, `bootstrap` | Set up a [new package](#new-project-setup). They change npm and prompt for authentication; `--dry-run` prints the placeholder and npm commands without contacting the registry. Also exported from `npm-package-release`. |
| `release` | Releases the checked-in version (or `--version`), publishes, pushes, then prepares the next patch version. A `--version` that names a declared channel, such as `next`, releases a [channel build](#pre-release-channels) instead. Get authorization and configure authentication first. |
| `prepare` | Validates, builds the archive, tags locally, and writes the bundle, without publishing or pushing. |
| `preflight` | Checks [release prerequisites](#release-prerequisites) without editing, committing, tagging, pushing, building, or publishing. |
| `notify-failure` | Runs [`failureCommand`](#success-and-failure-commands) for a release that failed outside `release`. The Actions interfaces run it for you. |
| `verify` | Checks the retained `release.json` and archive against the remote release tag and registry, without changing anything. With `--attestations build-provenance`, it first checks the [attestation](#build-provenance-attestations) of each released file. |

`prepare` and `release` accept `--config` (default `npr.config.js`, ESM, so `.mjs` in CommonJS projects), `--version` (such as `1.2.0` or a [prerelease](#prerelease-versions) like `1.2.0-rc.1`), and `--artifacts` (default under Git metadata; keep it outside the source tree or ignored). `preflight` accepts `--config` and `--version`. `notify-failure` accepts `--config`, `--version`, and `--artifacts`. `verify` accepts `--artifacts`, `--attestations` with a list of kinds (only `build-provenance` now), and `--repo OWNER/REPO` with `--attestations`. Empty values count as unset.

To split a release, run `prepare`, preserve the artifacts directory durably, then run `release` with the same checkout and inputs; it repeats preparation and reuses matching outputs. Give `verify` the complete retained directory, never a rebuilt archive.

`--offline` only stops npm from downloading missing tooling, so install the package first; validation and consumer installs still reach the registry.

[`SemanticReleaseWorkflow`](semantic.md) uses the same commands and Actions inputs, but picks versions from Conventional Commits and skips next-version preparation unless configured.

Progress goes to standard output; errors, including a failed child command's output, go to standard error with exit status 1. Success, even an [unverified](#recovery) one, exits 0. Read state from `release.json`, not the log:

```text
[npr] prepared: example@0.1.0
[npr] validating: example@0.1.0
[npr] validated: example@0.1.0
[npr] building: example@0.1.0
[npr] built: example@0.1.0
[npr] publishing: example@0.1.0
[npr] published: example@0.1.0
[npr] pushed: example@0.1.0
[npr] hosted: example@0.1.0
[npr] next: example@0.1.0
[npr] verifying: example@0.1.0
[npr] verified: example@0.1.0
```

## Configuration

`npr.config.js` is trusted JavaScript that runs with release privileges. Export `new ReleaseWorkflow(options)` or a [composed workflow](workflows.md); plain objects are not supported. Pass service instances directly.

```js
import { KeepAChangelog, HookValidator, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  changelog: new KeepAChangelog("CHANGELOG.md"),
  timezone: "UTC",
  validator: new HookValidator({
    async validateArtifact({ consumer, run }) {
      await run("node", ["--input-type=module", "--eval", 'import("example")'], {
        cwd: consumer,
      });
    },
  }),
});
```

Replace `example` with your package's public API and check its real behavior. `validateArtifact` runs before publication inside a temporary consumer that installs the exact archive with strict engines and lifecycle scripts disabled.

| Option | Default | Behavior |
| --- | --- | --- |
| `hooks` | None | A `LifecycleHooks` instance; see [Lifecycle Hooks](hooks.md). |
| `changelog` | `new KeepAChangelog()` | `KeepAChangelog(path)`, `IntrideaChangelog(path)`, [`GitHubReleaseNotes()`](changelogs.md#github-release-notes) for GitHub's generated notes without a file, a custom `Changelog`, or `null` to handle notes in your own steps. Paths default to `CHANGELOG.md`, relative to `cwd`. |
| `branch` | Actions default branch or remote HEAD | Must match the checked-out branch. |
| `branches` | None | Exact names of the branches a release may run from; see [Patch Branches](#patch-branches). Use `branch` or `branches`, not both. |
| `distTag` | `release-BRANCH` | The npm dist-tag for a release from a listed branch other than the default. Requires `branches`. |
| `prereleaseDistTag` | `next` | The npm dist-tag for a [prerelease](#prerelease-versions), from any branch. Never `latest`. |
| `channels` | None | [Pre-release channels](#pre-release-channels) by name, such as `{ next: new Channel() }`. A `version` that names one releases a build of it. |
| `remote` | `origin` | Git remote for concurrency checks and atomic pushes. |
| `repository` | `Git` | A `ReleaseRepository`. |
| `host` | `GitHubReleaseHost` | A `ReleaseHost`, or `null` for no hosted release. Owner/repository come from the HTTPS `repository` URL. `new GitHubReleaseHost(run, "owner/repository", { latest: false })` keeps the current latest release. |
| `timezone` | `NPR_TIMEZONE` or `UTC` | Named timezone for dates and timestamps. |
| `gitUserName`, `gitUserEmail` | Git configuration | Author and committer of release commits and annotated tags. They override Git configuration, including the Actions inputs `git-user-name` and `git-user-email`, but not Git's `GIT_AUTHOR_*` and `GIT_COMMITTER_*` variables or `author.*` and `committer.*` settings. A custom `repository` ignores them. |
| `versionReferences` | None | Files kept at the package version; see [Version References](#version-references). |
| `releaseReferences` | None | Files kept at the released version; see [Version References](#version-references). |
| `floatingTags` | None | `["major", "minor"]` or `["major"]`; see [Floating Tags](#floating-tags). |
| `prepare` | None | Extra release edits after version and changelog updates. |
| `validator` | `new HookValidator()` | A `ReleaseValidator`. `HookValidator({ validate, validateArtifact })` adds checks; the default runs `npm test` and `npm run lint` on release and next-version files. |
| `next` | None | Extra next-version edits. Requires `development`. |
| `successCommand`, `failureCommand` | None | A program and its arguments, such as `["node", "scripts/notify.js"]`, run after a release succeeds or fails; see [Success and Failure Commands](#success-and-failure-commands). |
| `verifier` | `RegistryVisibility` | A `RegistryVerifier`. `new RegistryVisibility(publisher, { attempts: 6, delay: 10000 })` sets lookups (at most 60 attempts, delay at most 60000 ms). Omit or `null` when `publisher` is `null`. |
| `versions` | `NumericPatchVersions` | A `VersionPolicy` selecting the release version. |
| `development` | `new PatchDevelopment()` | A `DevelopmentPolicy` for the next version; `null` skips the next-version commit (the `SemanticReleaseWorkflow` default). |
| `project`, `publisher`, `store` | npm project, npm publisher, directory store | [Service instances](workflows.md#replace-services). `publisher: null` releases [without a registry](#releases-without-a-registry). |
| `projects` | `[project]` | Projects released together, in build order; see [Several Projects](#several-projects). Use `project` or `projects`, not both. |
| `assets` | None | A `ReleaseAssets` instance attaching project-built files to the GitHub Release; see [Release Assets](#release-assets). |
| `containers` | None | A list of `ContainerImage` instances that publish the images among the release assets; see [Container Images](#container-images). |
| `download` | None | A list of `ArtifactDownload`, `ReleaseAssetDownload`, and `UrlDownload` instances for files built elsewhere; see [Download Files Built Elsewhere](#download-files-built-elsewhere). |
| `generated` | None | Globs of npm package files that the build writes instead of Git, such as `["dist/**"]`; see [Package Contents](#package-contents). |
| `provider` | Local/GitHub detection | An `ExecutionProvider`; per-run selection wins. |

Hooks receive a frozen context with `cwd`, `version`, `releasedVersion`, `previousVersion`, `date` (`YYYY-MM-DD`), `phase`, `execution`, and `run(program, argumentArray, options)`, plus `archive` and `consumer` for artifact hooks. In next-version hooks, `version` is the development version and `PACKAGE_ARCHIVE` is empty. `run` returns standard output, rejects nonzero exits, and accepts `cwd`, `env`, and `timeout` (default 120 seconds). See [Execution Providers and Contexts](execution.md) for `execution` and `observer` notifications.

Changelog formats:

- `KeepAChangelog` (default): write notes under `## [Unreleased]`; releases become `## [0.1.0] - YYYY-MM-DD`, and `[Unreleased]: https://github.com/owner/repo/compare/v0.0.1...master` links are updated.
- `IntrideaChangelog`: write notes under `## 0.1.0 (Next)` with at least one `- Your contribution here.` placeholder; releases become `## 0.1.0 (YYYY/MM/DD)`.

Empty sections fail before publication. See [Changelog Templates](changelogs.md) for prompts and categories. Custom `Changelog.release`/`next` methods receive `cwd` with the version and date data.

## Success and Failure Commands

Run a program after a release, for example to notify a team, without writing a [hook](hooks.md):

```js
import { ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  successCommand: ["node", "scripts/notify.js"],
  failureCommand: ["node", "scripts/notify.js"],
});
```

Each is a program and its arguments, run in the repository root without a shell, with a 120-second limit. Its standard output is logged. `successCommand` runs once after `npr release` completes. `failureCommand` runs once when `npr release` fails, even if only a late step, such as pruning old channel builds, failed after publication. `npr prepare` and `npr preflight` run neither, and neither does a [dry run](#dry-run). The Actions interfaces also run `failureCommand` when preparation fails, or when the upload or attestation before publication fails, with `npr notify-failure`. A failed setup or prerequisite check, or a canceled job, runs nothing.

| Variable | Success | Failure |
| --- | --- | --- |
| `NPR_STATUS` | `success` | `failure` |
| `NPR_RELEASE_VERSION` | The released version | The version, or empty when the release failed before it retained one |
| `NPR_NEXT_VERSION` | The next development version, or empty | The same |
| `NPR_CHANNEL` | The [channel](#pre-release-channels) of a channel build, or empty | The same |
| `NPR_TAG` | The release tag | Not set |
| `NPR_RELEASE_COMMIT` | The release commit | Not set |
| `NPR_VERIFICATION` | The [verification result](recovery.md), such as `verified` | Not set |
| `NPR_ERROR` | Not set | The error of the release, cut to 4000 characters. `notify-failure` has only a general message for a failed upload or attestation |

The commands get the environment of `npr`, including `GH_TOKEN` in Actions. The reusable workflow accepts no other secrets for them. When `successCommand` fails, the release is complete, `npr` says so and exits with 1, and a rerun reconciles the release and runs it again. When `failureCommand` fails, `npr` reports it and keeps the error of the release. Both run again on reruns, so make their effects idempotent.

## Several Packages

Release several npm workspaces with one version, one tag, and one GitHub Release by listing their package names:

```js
import { ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  workspaces: ["@example/core", "@example/cli"],
});
```

The root `package.json` must be `"private": true`, declare `workspaces`, and have the `name`, `version`, and `repository` of the release. It is never published. Every listed package must be public and have the root version and the root's `repository`, which Trusted Publishing checks in each package. A listed package that depends on another workspace, other than in `devDependencies`, needs that one listed too, and listed packages cannot depend on each other in a cycle. Dependencies on a listed package must be its version, alone or after `^` or `~`. `devDependencies` and unlisted packages may also use `*`, which a published package may not, since it would install the `latest` version instead of the released one. `npr` checks all of this before it changes anything. It finds the workspaces with `npm query`, which lists only installed ones, so run `npm ci` first.

- Releasing and preparing the next version update the root and the listed packages, every dependency on a listed package, and `package-lock.json`. Other workspaces keep their version.
- There is one root changelog.
- Each package is packed, checked for [unexpected files](#package-contents), and installed with the listed packages it needs before anything is published. Every archive is retained, attested, and attached to the GitHub Release.
- Packages are published in dependency order. npm publication is not atomic: a rerun reuses the packages that the registry has with the same bytes and publishes the rest. A package whose published bytes differ stops the release before anything else is published.
- Each package needs its own [trusted publisher](#5-configure-trusted-publishing), and `preflight` checks each one. Reserve a new name with `npr bootstrap` in its directory.
- `workspaces` cannot be combined with `project` or `projects`, and `SemanticReleaseWorkflow` does not support it.

## Package Contents

Before tagging or publishing, every file in the npm tarball must match its blob in Git at the release commit, byte for byte. This catches a package that ships files you never committed, or edited after the release commit. Build output, such as TypeScript compiled into an ignored `dist/`, is not in Git, so list it in `generated`:

```js
import { ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({ generated: ["dist/**"] });
```

Patterns use `/` separators and match paths inside the package, such as `dist/**` or `types/*.d.ts`. Files under a [`download`](#download-files-built-elsewhere) directory are always allowed. Line endings that Git converts on checkout, such as with `core.autocrlf`, still match.

A package packed from a [GitHub Action's build commit](#several-projects) is checked against that commit, which already holds the build output. A package in a subdirectory of the repository is checked against the files in that directory. Zip archives and action build commits are not audited.

## Version References

`versionReferences` and `releaseReferences` keep other files in step with the package version. Map a path or glob to regular expressions that capture the version in a named `version` group:

```js
import { ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  versionReferences: {
    "public/manifest.json": [/"version": "(?<version>\d+\.\d+\.\d+)"/u],
  },
  releaseReferences: {
    "README.md": [/npm install example@(?<version>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/u],
    "docs/**/*.md": [/example@(?<version>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?![\w.+-])/u],
  },
});
```

- `versionReferences` follow the package version: released version in the release commit, next version in the next-development commit (for example a browser extension's `manifest.json`).
- `releaseReferences` hold the released version in both commits (for example install snippets). [Prereleases](#prerelease-versions) leave them at the last stable release.

Rules:

- Paths are relative to the repository root with `/` separators. Absolute paths, `..`, backslashes, and `.git` paths are rejected.
- A literal path must be an existing file. A glob (`*`, `?`, `[...]`, `{a,b}`) matches tracked files, including hidden ones, and may match nothing.
- Every pattern must match at least once in every selected UTF-8 file. Only the `version` captures change; all other bytes are kept.
- A capture followed by `-` or `+` and a letter or digit fails, because it would leave a prerelease suffix such as `-rc.1` behind. If your versions can be prereleases, capture the suffix with `(?<version>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)`.
- Files selected by several entries get all their patterns, `versionReferences` first.
- Never select files under `.github/workflows/`: a workflow's `GITHUB_TOKEN` cannot push them, so the push would fail after publication. Such paths and globs (including `.github/**`, `**/*.yml`, and `**`) are rejected. Read versions at run time instead. Composite `action.yml` files are fine.

Options are checked when the workflow is constructed, and all files are checked before any is written, so errors change nothing. `SemanticReleaseWorkflow` accepts both options; without next-version preparation only the release commit changes.

## Releases Without a Registry

Set `publisher: null` when a GitHub Release is the only destination:

```js
import { IntrideaChangelog, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  changelog: new IntrideaChangelog(),
  publisher: null,
});
```

The release runs as usual but skips npm, `publish` hooks, and the `publishing`/`published` output. `npr verify` checks only the archive and remote tag. `SemanticReleaseWorkflow` accepts the same option.

Setup differences:

- A host is required: `host: null` or a registry `verifier` fails at construction.
- Skip [Trusted Publishing](#5-configure-trusted-publishing) and name reservation.
- Keep `actions: read`, `contents: write`, and `id-token: write` in the caller; the reusable workflow uses the caller's permissions. No OIDC token is requested.
- The `release` environment and [branch rules](#4-configure-github) still apply.

The default `NpmPackage` project still rejects private packages and attaches an npm tarball. Use [`ZipArchive`](#zip-archives) to attach a zip of a build directory instead.

## Zip Archives

`ZipArchive` releases a zip of a build directory, such as a browser extension, with `publisher: null`. For a private extension built into `build/`, with a `public/manifest.json` version and an Intridea changelog using `*` bullets:

```js
import { IntrideaChangelog, ReleaseWorkflow, ZipArchive } from "npm-package-release";

export default new ReleaseWorkflow({
  changelog: new IntrideaChangelog("CHANGELOG.md", { placeholder: "* Your contribution here." }),
  project: new ZipArchive({ build: ["npm", "run", "build"], directory: "build", name: "example-extension" }),
  publisher: null,
  versionReferences: {
    "public/manifest.json": [/"version": "(?<version>\d+\.\d+\.\d+)"/u],
  },
});
```

Setup: follow steps [1](#1-install-and-configure), [2](#2-add-the-release-workflow) (the caller is the same), and [4](#4-configure-github), optionally [restricting the release environment](#restrict-the-release-environment). Set the HTTPS GitHub `repository` URL in `package.json` (or pass `host: new GitHubReleaseHost(run, "owner/repo")`) and add the build directory to `.gitignore`. No npm setup is needed.

Releasing `1.0.0` updates `package.json`, `package-lock.json`, and `public/manifest.json`, attaches `example-extension-v1.0.0.zip` to the `v1.0.0` GitHub Release, and prepares `1.0.1` with a new `## 1.0.1 (Next)` section.

| Option | Default | Behavior |
| --- | --- | --- |
| `build` | `["npm", "run", "build"]` | Command run without a shell from the repository root, with `SOURCE_DATE_EPOCH` set. |
| `directory` | `build` | Directory to zip, relative and inside the project. Ignore it in Git: a build that changes tracked or unignored files fails. |
| `name` | Package name without `@`, `/` replaced by `-` | Archive is `NAME-vVERSION.zip`. |

- `package.json` needs a valid name and a numeric or prerelease version, though browser extension manifests accept only numeric versions; `"private": true` is allowed and workspaces are not.
- The build directory must contain at least one file and no empty directories, Git metadata, or special files. Symbolic links to files inside it are stored as files; other links fail.
- Zips are [byte-reproducible](../DESIGN.md#verification-and-recovery) with the same Node.js version.
- `validateArtifact` receives the extracted zip as `consumer`.

## GitHub Actions Releases

`GitHubAction` releases a JavaScript GitHub Action built into ignored output, such as an `ncc` bundle in `dist/`. Each release tags a *build commit* that adds the output on top of the release commit; the default branch keeps only source. Use it with `publisher: null`, or with `NpmPackage` in [`projects`](#several-projects) to also publish to npm.

For a private action whose `action.yml` has `runs.main: dist/index.js`, an Intridea changelog with `### 1.0.0 (Next)` headings and `*` bullets, and a `main` default branch:

```js
import { GitHubAction, IntrideaChangelog, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  changelog: new IntrideaChangelog("CHANGELOG.md", { placeholder: "* Your contribution here." }),
  project: new GitHubAction({ build: ["npm", "run", "build"], output: ["dist"], name: "example-action" }),
  publisher: null,
  floatingTags: ["major", "minor"],
});
```

Set up as for [zip archives](#zip-archives), ignoring the build output. Dispatching from `main` releases `1.0.0`:

1. Run `npm test` and `npm run lint`, update `package.json` and `package-lock.json`, date `### 1.0.0 (Next)`, and commit `Prepare release 1.0.0` on `main`.
2. Build, then create the build commit `Build release 1.0.0`, whose only parent is the release commit and which adds every `output` file.
3. Zip the action metadata and output as `example-action-v1.0.0.zip`, check it against the build commit, and pass its extracted files to `validateArtifact` as `consumer`.
4. Tag `v1.0.0` at the build commit and push `main` and the tag atomically. `main` never contains the build commit.
5. Create the `v1.0.0` GitHub Release with the zip, move [floating tags](#floating-tags) `v1` and `v1.0`, then commit and push `Prepare next development iteration, 1.0.1` with a new `### 1.0.1 (Next)` section.

Workflows use the action as `owner/example@v1`, `@v1.0`, or `@v1.0.0`.

| Option | Default | Behavior |
| --- | --- | --- |
| `build` | `["npm", "run", "build"]` | Command run without a shell from the repository root, with `SOURCE_DATE_EPOCH` set. |
| `output` | `["dist"]` | Non-overlapping relative paths added to the build commit. They must be ignored and untracked, exist after the build, and contain only regular files. |
| `actions` | `["."]` | Directories holding one action's metadata each; list several to release several actions. |
| `name` | Package name without `@`, `/` replaced by `-` | Archive is `NAME-vVERSION.zip`. |

- Each `actions` directory needs exactly one `action.yml` or `action.yaml` with `runs.using: nodeNN` and `runs.main`. `runs.main`, `runs.pre`, and `runs.post` must name files in the build output, or the release fails before tagging. Composite and Docker actions are not supported.
- `package.json` may be `"private": true`; workspaces are rejected.
- Make the build deterministic (locked dependencies, same Node.js version) so reruns recreate the same build commit and zip. A different build conflicts with the existing tag and fails. See [DESIGN](../DESIGN.md#verification-and-recovery).
- `SemanticReleaseWorkflow` rejects `GitHubAction`, since its tags are not on the default branch.

To ship several actions from subdirectories, referenced as `owner/example/coordinator@v1` and `owner/example/worker@v1`, list them in `actions` and their output in `output`; one build commit, tag, and zip ship them all:

```js
import { GitHubAction, IntrideaChangelog, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  changelog: new IntrideaChangelog(),
  project: new GitHubAction({ actions: ["coordinator", "worker"], output: ["coordinator/dist", "worker/dist"] }),
  publisher: null,
  floatingTags: ["major"],
});
```

Here each `action.yml` declares `runs.main: dist/index.js`, and `coordinator/dist/` and `worker/dist/` are in `.gitignore`.

## Several Projects

List projects that share a version in `projects`, such as GitHub Actions plus an npm package with a CLI that users run with `npx`:

```js
import { GitHubAction, IntrideaChangelog, NpmPackage, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  changelog: new IntrideaChangelog(),
  projects: [
    new GitHubAction({ actions: ["coordinator", "worker"], output: ["coordinator/dist", "worker/dist", "cli/dist"] }),
    new NpmPackage(),
  ],
  floatingTags: ["major"],
});
```

- All projects share `package.json`, version, changelog section, and `vVERSION` tag; the first updates the version and lockfile.
- Each builds its own archive in order, checked in its own consumer (`validateArtifact` runs once per archive). `release.json` lists them as `artifacts`.
- npm tarballs are published; every archive is attached to the GitHub Release. A zip project requires a host, and a publisher requires at least one tarball.
- Put `GitHubAction` first: later projects are packed from its build commit with lifecycle scripts off, so list the build output in the package's `files` (otherwise npm applies `.gitignore` and leaves it out). Only one project can build the tagged commit, and later projects must implement `bind`, as built-in ones do.
- `NpmPackage` requires a public package: [reserve its name](#3-reserve-the-package-name) and [configure Trusted Publishing](#5-configure-trusted-publishing) as usual.

## Release Assets

Attach files that your project builds, such as binaries, installers, or checksums, to the GitHub Release next to the npm tarball or zip:

```js
import { ReleaseAssets, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  assets: new ReleaseAssets({
    packageCommand: ["npm", "run", "package"],
    artifactCheckCommand: ["node", "scripts/check-assets.js", "{artifact-directory}", "{release-version}"],
    files: ["release/*.tar.gz", "release/SHA256SUMS"],
  }),
});
```

| Option | Default | Behavior |
| --- | --- | --- |
| `files` | Required | Repository-relative globs with `/` separators. Each must match at least one regular file. `node_modules` is searched only when a glob names it. |
| `packageCommand` | Required without `download` | Command run without a shell from the repository root on the release commit, before tagging or publication, with `SOURCE_DATE_EPOCH`, `NPR_RELEASE_VERSION`, and `NPR_RELEASE_COMMIT` set. |
| `artifactCheckCommand` | Required | Command run without a shell from the repository root against the retained copies, before tagging. |

1. After the release commit and any [downloads](#download-files-built-elsewhere), the package command builds the files. Write them to an ignored directory: a command that changes tracked or unignored files fails.
2. The globs select the files. Symbolic links, two files with the same name, and names that collide with a project archive or the inventory fail. Names may use only letters, digits, `.`, `_`, `+`, and `-`, and may not start or end with a period, because GitHub renames other names.
3. The files are copied unchanged into `assets/` of the artifacts directory, with an inventory `NAME-VERSION.assets.json` (`@` removed, `/` replaced by `-`) that lists the package name, version, release commit, and each file's name, size, and SHA-256.
4. The artifact check command checks those copies. In its arguments, `{artifact-directory}` is the absolute path of the copies, `{release-version}` the released version, and `{release-commit}` the release commit; `NPR_ASSET_DIRECTORY`, `NPR_RELEASE_VERSION`, and `NPR_RELEASE_COMMIT` hold the same values. The copies must still match the inventory afterwards.
5. The GitHub Release gets every file and the inventory, after the project archives. A hosted asset with the same name and SHA-256 is reused; a different one fails without being replaced.

Assets need a release host. The prepared Actions artifact includes them, and `npr verify` checks the copies against `release.json` and the inventory. `npr release` after `npr prepare`, or a retry from the same artifacts directory, reuses assets retained for the same release commit without running the package command again; the check runs again. Assets retained for another version are rebuilt, and assets of the same version from another commit fail until you remove `assets/`. A retry with a new artifacts directory runs the package command again; if its output differs, for example because it signs files, assets that were already attached fail as conflicts. To recover, retry with the `assets/` directory from the preserved artifacts.

## Container Images

Publish the images that your build saved as release assets to one or more container registries:

```js
import { ContainerImage, ReleaseAssets, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  assets: new ReleaseAssets({
    packageCommand: ["sh", "scripts/save-images.sh"],
    artifactCheckCommand: ["node", "scripts/check-images.js", "{artifact-directory}"],
    files: ["release/*.tar"],
  }),
  containers: [
    new ContainerImage({ registry: "ghcr.io", repository: "owner/widget", images: ["widget-*.tar"] }),
  ],
});
```

Here `scripts/save-images.sh` builds one image per platform and writes each with `docker save`, such as `release/widget-amd64.tar`. npr itself needs no container runtime. It reads the retained release assets, never a rebuild, and pushes them over the [OCI distribution API](https://github.com/opencontainers/distribution-spec).

| Option | Default | Behavior |
| --- | --- | --- |
| `registry` | Required | The registry host, such as `ghcr.io`, with an optional port. Requests use HTTPS. |
| `repository` | Required | The repository path in lowercase, such as `owner/widget`. |
| `images` | Required | Globs over release asset names, without directories. Each matching asset is one image. |
| `auth` | `github-token` | `github-token` logs in with `GITHUB_ACTOR` and `GH_TOKEN` or `GITHUB_TOKEN`, and only to `ghcr.io`. `variables`, required for every other registry, reads the two environment variables named below. |
| `usernameVariable`, `tokenVariable` | None | Variable names for `auth: "variables"`, such as `CONTAINER_USERNAME` and `CONTAINER_TOKEN`. |

Containers are published only when `containers` lists them. They need `assets` and a release host, and a registry and repository may be listed only once. A release that publishes needs both login values: preflight and the check before the tag fail when either is missing, naming the variables. `npr verify` reads anonymously without them. The `github-token` login is sent to `ghcr.io` only (and the HTTPS token realm it names): any other `registry`, including one with a port or a GitHub Enterprise Server's, with `auth` omitted or `github-token` fails when the configuration loads.

- **Archives.** An asset is a `docker save` or OCI layout tar archive, optionally gzip compressed, that holds exactly one image, of at most 2 GiB. Layers stored with gzip are pushed as they are, uncompressed layers are compressed, and zstd is refused. Symbolic links in an archive are not followed.
- **Platforms.** All images of one entry form one multi-architecture index with one entry per platform. Two images for the same platform fail.
- **Tags.** A stable release is tagged `X.Y.Z`, `X.Y`, and `latest`. `X.Y` and `latest` never move to an older version. A published `X.Y.Z` is never replaced: a different digest under it fails, and the same digest is reused.
- **Prereleases and channel builds.** They take no tags and publish no image. Their assets must still be readable images.
- **Order.** Before the release tag exists, npr builds the index and fails on a conflicting version tag. After the GitHub Release is created, it publishes each registry in turn, then reads every tag back. A failed registry does not stop the others, and the error names each one that failed. A retry with the same release assets uploads only what a registry lacks. `npr verify` fails for a registry that does not hold the image the release meant to publish.

`npr preflight` only reads each repository's tags. It builds no assets, so it cannot compare digests. A [dry run](#dry-run) builds them, and for a stable version also compares them with any published image. `npr verify` reads no configuration: it sends the GitHub token to `ghcr.io` only, and records another registry that requires a login as `unverified`.

The digest of a layer that npr compresses depends on the zlib in Node.js, so retry a failed release with the same Node.js version. A new build of an image usually has another digest, which a registry that already holds the version refuses. So a retry that builds the images again, such as a new Actions attempt, completes only if the build is reproducible. Otherwise, retry from the same checkout with the retained [`assets/`](recovery.md) in the artifacts directory.

### Publish Containers From Actions

Grant `packages: write` in the caller. Nothing else is needed for `ghcr.io` with the default `auth`, because both Actions interfaces pass the workflow's token:

```yaml
permissions:
  actions: read
  contents: write
  id-token: write
  packages: write
```

The package must accept that token: a new package is created by the first push, and an existing one must [grant the repository write access](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility).

With `auth: "variables"` and the [composite action](#composite-action), set the variables in the job's `env`, which the action's steps inherit. A reusable workflow does not inherit the caller's `env`, so pass `release.yml` the `container-username` and `container-token` secrets. It sets them as `CONTAINER_USERNAME` and `CONTAINER_TOKEN` for its release steps only:

```yaml
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.8.0
    secrets:
      container-username: ${{ secrets.REGISTRY_USERNAME }}
      container-token: ${{ secrets.REGISTRY_TOKEN }}
```

## Download Files Built Elsewhere

A release can include files that it does not build: binaries that other jobs built on Windows or macOS runners, assets of an earlier release, or a pinned file from the web. List them in `download`. They are downloaded after the release commit, before the package command and the npm tarball:

```js
import { ArtifactDownload, ReleaseAssetDownload, ReleaseAssets, ReleaseWorkflow, UrlDownload } from "npm-package-release";

export default new ReleaseWorkflow({
  download: [
    // Every artifact of this workflow run whose name matches, each ZIP extracted.
    new ArtifactDownload({ name: "binary-*", into: "release" }),
    // Every asset of this repository's published release v1.2.0 whose name matches.
    new ReleaseAssetDownload({ tag: "v1.2.0", name: "widget-1.2.0-*.tar.gz", into: "previous" }),
    // One file, which must have this SHA-256.
    new UrlDownload({ url: "https://example.com/tools/signer-2.1.tar.gz", sha256: "<64 hexadecimal digits>", into: "vendor" }),
  ],
  assets: new ReleaseAssets({
    artifactCheckCommand: ["node", "scripts/check-assets.js", "{artifact-directory}"],
    files: ["release/*"],
  }),
});
```

Each download is one of three `Download` classes, and each takes `into`:

| Class | Downloads |
| --- | --- |
| `ArtifactDownload({ name, into })` | Every artifact of the current GitHub Actions run whose name matches `name`, a name or a glob, in which `*`, `?`, `[`, and `{` are glob characters. Each ZIP is extracted into `into`. The `npm-release-*` artifacts of the release workflow never match. The run must have at least one match, none expired, and no two with the same name. |
| `ReleaseAssetDownload({ tag, name, into })` | Every uploaded asset of this repository's published release `tag` whose name matches `name`, a name or a glob. There must be at least one match. |
| `UrlDownload({ url, sha256, name, into })` | One HTTPS file, saved as `name`, which defaults to the last path segment of the URL. The download fails unless its SHA-256 equals `sha256`. |

Downloaded files can go into three places:

- **The npm tarball.** `npm pack` includes them when `package.json` `files` lists the directory, such as `"files": ["index.js", "vendor/"]`, even though Git ignores it. Do not put a `.gitignore` or `.npmignore` inside the directory, since npm applies those. Projects packed from a `GitHubAction` build commit do not see downloads.
- **Release assets.** `assets` selects them like any other file. With `download`, `packageCommand` is optional: without one, `assets` selects the downloaded files as they are; with one, it runs after the downloads, so it can repackage them into another directory or add files it builds.
- **A `ZipArchive` build directory**, if its build command copies them there from `into`.

Commands must write outside every `into` directory and leave downloaded files unchanged. `npr release` after `npr prepare` checks that the directories still hold exactly what was downloaded, and fails if a command added, changed, or removed a file there.

Before downloading anything, every `into` must be a repository-relative directory that Git ignores, such as `vendor/` listed in `.gitignore`, that does not pass through a file or symbolic link, and that is empty or does not exist yet. Files land under it unchanged. Two downloads that produce the same path fail rather than replace each other, and a ZIP entry that is not a regular file or that leaves its directory is rejected. Path names must be valid on every platform, so `:`, Windows device names such as `CON`, and names that end in a period or space fail. Each artifact, asset, file, and extracted artifact is limited to 1 GiB, all downloaded files together to 4 GiB, and files download one at a time. Artifact ZIPs drop executable permissions, so a package command that repackages binaries sets them again.

GitHub downloads use `GH_TOKEN`, then `GITHUB_TOKEN`, then `gh auth token`; both Actions interfaces pass `GH_TOKEN`. They check GitHub's size and SHA-256 digest when GitHub provides one. Neither the token nor any other credential reaches signed storage or a `url` download, and redirects must stay on HTTPS. Artifact downloads work only in GitHub Actions and need the `actions: read` permission. Release downloads read the repository from `GITHUB_REPOSITORY` or the `repository` URL in `package.json`.

`npr release` after `npr prepare`, or a retry in the same job, finds the files it downloaded for the same release commit and downloads nothing again. A new attempt downloads again. A failed download leaves files that you remove before retrying in the same checkout.

After a release fails part of the way, re-run only the failed jobs. The new attempt downloads the same artifacts of the run. Re-running all jobs rebuilds them, and rebuilt files that differ from those already published or attached fail as conflicts.

### Release Files Built by Other Jobs

Build each file in a job that the release job `needs`, upload it with `actions/upload-artifact`, and list the artifacts in `download`:

```yaml
name: Release

on:
  workflow_dispatch:

permissions:
  actions: read
  contents: write
  id-token: write

jobs:
  binaries:
    name: Build Binary
    runs-on: ${{ matrix.entry.os }}
    permissions:
      contents: read
    strategy:
      matrix:
        entry:
          - { os: windows-latest, name: widget-windows.exe }
          - { os: macos-latest, name: widget-macos }
    steps:
      - name: Check Out Source
        uses: actions/checkout@v7.0.1
        with:
          persist-credentials: false
      - name: Set Up Node.js
        uses: actions/setup-node@v7.2.0
        with:
          node-version: '26'
      - name: Build Binary
        shell: bash
        env:
          NAME: ${{ matrix.entry.name }}
        run: |
          npm ci
          npm run build:binary -- --output "release/$NAME"
      - name: Upload Binary
        uses: actions/upload-artifact@v7.0.2
        with:
          name: binary-${{ matrix.entry.os }}
          path: release/*
          if-no-files-found: error
          overwrite: true
  release:
    needs: binaries
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.7.0
```

The earlier jobs build the dispatched commit, before the release commit, so release the version already in `package.json`, and do not let their files depend on what the release edits, such as the changelog. The release retains and checks the downloaded files, but cannot prove which source an earlier job built them from. Give the files of different artifacts different names. A release fails when two artifacts of the run share a name, so upload with `overwrite: true`: re-running all jobs then replaces each artifact instead of adding another.

## Floating Tags

Set `floatingTags` to move `vX` and `vX.Y` tags to each release, so users can reference `owner/example@v1`. It is off by default; `SemanticReleaseWorkflow` also accepts it.

```js
import { GitHubAction, IntrideaChangelog, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  changelog: new IntrideaChangelog("CHANGELOG.md", { placeholder: "* Your contribution here." }),
  project: new GitHubAction({ name: "example-action" }),
  publisher: null,
  floatingTags: ["major", "minor"],
});
```

- `["major", "minor"]` moves `vX` and `vX.Y`; `["major"]` moves only `vX`. Releasing `1.2.3` with both moves `v1` and `v1.2` to the `v1.2.3` commit (the build commit for `GitHubAction`). `v1.2.3` itself never moves.
- Tags move after the GitHub Release is created, with a leased push that fails on concurrent changes.
- Tags never move backwards: releasing `1.0.4` after `1.1.0` moves `v1.0` and leaves `v1` at `1.1.0`. If an existing tag's commit has no release tag in its line, the step fails without changes so you can inspect it.
- [Prereleases](#prerelease-versions) never move them.
- `release.json` records the moved tags as `floatingTags`.
- No tag ruleset may block updates to `vX` and `vX.Y`.
- Switching from `["major", "minor"]` to `["major"]` leaves `vX.Y` tags at their last release; tell your users.

## Patch Branches

Set `branches` to release patches from a maintenance branch, such as `1-stable` for the `1.x` line while the default branch moves on to `2.x`. It is off by default: releases run only from the default branch.

```js
import { ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  branches: ["master", "1-stable"],
});
```

- Names are exact, not patterns. The list replaces the default, so list the default branch to keep releasing from it.
- The release runs from the checked-out branch, which must be listed. Any other branch fails before files change.
- On a listed branch other than the default, the release commit, tag, and next-version commit are pushed to that branch. The default branch is not touched.
- The checkout is compared with that branch on the remote, and Actions must be dispatched from it.
- npm moves `latest` to whatever is published last, so a patch to an older line would become what `npm install example` installs. A release from a listed branch other than the default is published with the dist-tag `release-BRANCH` instead, such as `release-1-stable`. Characters npm does not accept in a tag become `-`.
- Set `distTag` to choose another tag, such as `distTag: "latest-1"`. Use `distTag: "latest"` only when the maintenance branch is the newest released line.
- The default `GitHubReleaseHost` creates the GitHub Release with `--latest=false`. An explicit `host` is used as given.
- The default branch publishes stable versions with `latest`.
- [Floating tags](#floating-tags) still never move backwards: releasing `1.0.4` after `1.1.0` moves `v1.0` only.
- `SemanticReleaseWorkflow` rejects `branches` and `distTag`; it releases only from the default branch.
- A [prerelease](#prerelease-versions) from a maintenance branch uses `prereleaseDistTag`, not `release-BRANCH` or `distTag`.

Create the branch from the last release tag of the line and push it. Commit the next patch version and its changelog section there, then dispatch from it:

```sh
git switch -c 1-stable v1.4.2
git push -u origin 1-stable
gh workflow run release.yml --ref 1-stable
```

The workflow file and `npr.config.js` are read from the dispatched branch, so both must exist there with `branches` listing it. The branch needs the same [rules](#4-configure-github) as the default branch, and a [restricted release environment](#restrict-the-release-environment) must allow it. Install a version from its tag with `npm install example@release-1-stable`.

## Prerelease Versions

To publish a release candidate, set the version to a SemVer prerelease, such as `1.2.0-rc.1`, in `package.json` or with the `version` input. Build metadata, such as `+build.1`, is rejected.

- npm publishes it with the dist-tag `next`, never `latest`, so `npm install example` keeps installing the last stable release. Install the prerelease with `npm install example@next`. Set `prereleaseDistTag` to use another tag, such as `prereleaseDistTag: "rc"`.
- The default `GitHubReleaseHost` creates the `v1.2.0-rc.1` GitHub Release with `--prerelease` and `--latest=false`.
- [Floating tags](#floating-tags) and [`releaseReferences`](#version-references) don't move, and a prerelease from a [maintenance branch](#patch-branches) leaves `release-BRANCH` alone. `versionReferences` follow the prerelease, so their patterns must [capture the suffix](#version-references).
- An explicit `publisher: new NpmPackage(cwd, run, { tag })` is used as given, but it refuses to publish a prerelease with `latest`.
- The changelog gets its own `## 1.2.0-rc.1 (YYYY/MM/DD)` or `## [1.2.0-rc.1] - YYYY-MM-DD` section. With `IntrideaChangelog`, write the notes under `## 1.2.0-rc.1 (Next)`.
- The next development version is the next prerelease, `1.2.0-rc.2`, with a new `## 1.2.0-rc.2 (Next)` or `## [Unreleased]` section.

For the final release, dispatch with `version: 1.2.0`, or set `package.json` to `1.2.0` first. It publishes `latest`, moves floating tags, and continues with `1.2.1`. With `IntrideaChangelog`, the `1.2.0-rc.2 (Next)` section becomes `1.2.0 (YYYY/MM/DD)`.

`SemanticReleaseWorkflow` rejects prerelease versions and `prereleaseDistTag`.

## Pre-Release Channels

A pre-release channel, such as `next`, releases a build after each passing CI run on the default branch, through the same release workflow. Each build is a new prerelease of the next stable version. With `0.2.0` in `package.json`, the builds are `0.2.0-next.1`, `0.2.0-next.2`, and so on, tagged `v0.2.0-next.1`.

Declare each channel in `channels`, then select it with its name as the version: the `version` input or `--version next`.

```js
import { Channel, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  channels: {
    next: new Channel(),
    beta: new Channel({ destinations: ["github", "npm"], keep: 10 }),
  },
});
```

| `Channel` Option | Default | Description |
| --- | --- | --- |
| `destinations` | `["github"]` | Where builds go. `github` creates a GitHub Release with the configured host. `npm` publishes with the configured publisher and the channel name as the dist-tag. |
| `keep` | All | How many GitHub Releases of the channel to keep. After each build, older ones are deleted with their tags. Needs `github` in `destinations`. |

- Channel names are lowercase letters, digits, and hyphens, starting with a letter. `latest`, the bump keywords `major`, `minor`, `patch`, `premajor`, `preminor`, `prepatch`, and `prerelease`, `release-*` maintenance tags, and names npm reads as a version range are rejected.
- A version that starts with a letter, other than a `v` and a digit, must name a declared channel. Any other name fails and lists the declared channels. An empty version or one such as `1.2.0` releases as before.
- The build number is one more than the highest `vBASE-CHANNEL.N` tag on the remote or in the checkout, starting at 1. Other channels, manual prereleases such as `v0.2.0-rc.1`, and stable tags don't count. A channel named like a manual prerelease identifier, such as `rc`, shares its tags, so pick a name you don't use for manual prereleases. `BASE` is the `MAJOR.MINOR.PATCH` of the checked-in version, so `0.2.0-rc.2` builds `0.2.0-next.N`.
- Nothing is committed back. The release commit holds the version in `package.json`, the lockfile, and `versionReferences`, plus `prepare` hook edits, which still run with the channel version. It is created on a detached HEAD, tagged, and only the tag is pushed. Branches don't move, locally or on the remote, and the checkout is left detached at the build.
- The changelog is neither released nor reopened, and no next development version is prepared. [Floating tags](#floating-tags) and `releaseReferences` don't move.
- The notes list the commits since the last stable `vX.Y.Z` tag. With [`GitHubReleaseNotes`](changelogs.md#github-release-notes), GitHub generates them from the last stable tag instead. The annotated tag keeps them for reruns.
- With `github`, the GitHub Release is marked as a prerelease and not latest. It gets the same [release assets](#release-assets), [downloads](#download-files-built-elsewhere), and [attestations](#build-provenance-attestations) as a release. `ArtifactDownload` reads artifacts of the release run itself, not of the CI run that triggered it.
- Builds go only to GitHub by default. Add `npm` to `destinations` to also publish them to npm with the channel name as the dist-tag, so `npm install example@next` installs the newest build. They never publish with `latest`, and maintenance dist-tags don't move. A custom `publisher` is used as given. Manual [prereleases](#prerelease-versions) also publish with `next` by default, so a channel named `next` moves that tag back to the newest build; set `prereleaseDistTag` to another tag, such as `rc`, to keep them apart.
- Channel builds come from the default branch. The checkout may be the branch or a detached commit that the remote default branch contains, such as the one CI tested. Other branches, including listed [patch branches](#patch-branches), are rejected.
- A rerun for the same source reuses its build: preparation and publication in one job, a rerun attempt, or a new run for the same commit finds the tag built from it. Matching hosted assets are reused, and differing ones fail.
- The tag is pushed before npm publication, so it claims the build number. If another run pushes the same tag first, the release fails before publishing or creating the GitHub Release. Run it again for the next build number.
- With `keep`, each build then deletes the GitHub prereleases of its channel beyond the newest `keep`, ordered by version, together with their tags. Only tags on detached commits count as builds. The build just released is never deleted. Other channels, manual prereleases whose tags are on the branch (even ones named like the channel), stable releases, and drafts stay. Retention needs the `contents: write` that creating releases already needs.
- A deleted build loses its tag and release commit, so it can't be checked out or reconciled against its tag. Its npm version, if any, stays installable: npm never lets a version be reused, so nothing is unpublished.
- If a deletion fails, the run fails after the build is released. Running it again reuses the build and prunes again.
- A destination needs its target: `github` fails with `host: null`, and `npm` with `publisher: null`. A channel without `github`, such as `destinations: ["npm"]`, creates no GitHub Release.
- `SemanticReleaseWorkflow` rejects `channels` and channel versions.

### Release After CI

Call the reusable workflow from the same workflow file that makes releases, so npm [Trusted Publishing](#5-configure-trusted-publishing) accepts both. This caller releases on a manual dispatch and makes a `next` build after each successful `Test` run for a push to `main`:

```yaml
name: Release

on:
  workflow_dispatch:
  workflow_run:
    workflows: [Test]
    types: [completed]
    branches: [main]

permissions:
  actions: read
  contents: write
  id-token: write

# Builds and releases queue separately, so a channel build never cancels a pending release.
concurrency:
  group: release-${{ github.event_name == 'workflow_run' && 'next' || 'release' }}
  cancel-in-progress: false

jobs:
  release:
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.7.0
    with:
      version: ${{ github.event_name == 'workflow_run' && 'next' || inputs.version }}
```

Add a `version` input to `workflow_dispatch` to pass versions on manual runs.

- With a nonempty `version`, the reusable workflow also runs for a push, or for a `workflow_run` that succeeded for a push. It runs only for the default branch of the repository itself, and skips failed runs and runs for pull requests, other branches, or forks. It checks out the commit the `workflow_run` tested, or the pushed commit. Only a channel version releases for these events; others still need a manual dispatch.
- Builds after CI serialize. The reusable workflow queues builds that don't come from a manual dispatch in their own concurrency group, `npm-package-release-OWNER/REPO-CHANNEL`, and the caller's group above does the same. GitHub keeps only the newest pending run of a group, so a burst of pushes builds the newest commit. A manually dispatched channel build shares the release group, so it can race a build after CI. The tag push catches that: the later run fails before publishing, and running it again picks the next number.
- Each run builds the commit it was given. Rerunning an old CI run, or one from before a stable release, makes a new build of that older commit, such as `0.2.0-next.5` after `0.2.0` shipped. With `npm` in `destinations`, its dist-tag then points at that build until the next one.
- The job runs in the `release` environment, whose branch restriction allows the default branch. Required reviewers on it would have to approve every build.
- `contents: write` creates the tags. Add `attestations: write` with `attestations: build-provenance`.

### Using Pre-Release Builds

With `npm` in `destinations`, install the newest build by its channel. The dist-tag always points at the newest build:

```sh
npm install example@next
```

Without it, builds are only on GitHub. `/releases/latest` skips prereleases, so find the newest build of the channel with `gh`, then install its tarball:

```sh
tag=$(gh release list --repo owner/example --json tagName,isPrerelease --jq '[.[] | select(.isPrerelease and (.tagName | test("-next\\.[0-9]+$")))][0].tagName')
gh release download "$tag" --repo owner/example --pattern '*.tgz'
npm install ./example-*.tgz
```

npm never lets a version be reused, so publishing every commit adds a version to the registry each time.

## JavaScript API

```js
import { release, verify } from "npm-package-release";
import workflow from "./npr.config.js";

await release(workflow, { version: "1.2.3" });
await verify();
```

`notifyFailure(workflow, { artifacts })` does what `npr notify-failure` does. `release` requires a workflow instance; `release` and `verify` return the retained state (a custom workflow returns its final step's output). Options include `cwd`, `artifacts`, `log`, scoped `env`, and an argument-based async `run` executor, which is trusted code. `releaseChangelog(source, { format, version, date })` returns `{ source, notes }`, and `nextChangelog(source, { format, version, releasedVersion })` returns the next source text. TypeScript declarations are included.

## GitHub Actions

The [step 2](#2-add-the-release-workflow) caller runs the reusable `release.yml` at a tag matching your installed `npm-package-release@0.7.0`. Inputs:

| Input | Default |
| --- | --- |
| `node-version` | `26` |
| `npm-version` | `12` |
| `config` | `npr.config.js` |
| `version` | Checked-in version; a declared channel name, such as `next`, releases a [channel build](#pre-release-channels) |
| `timezone` | `UTC` |
| `git-user-name` | `github-actions[bot]`; author and committer name of release commits and tags |
| `git-user-email` | `41898282+github-actions[bot]@users.noreply.github.com` |
| `build-command` | None; a shell command, such as `npm run build`, that builds the checkout after `npm ci` and before the CLI, as this repository's [self-release](../.github/workflows/self-release.yml) does. It runs in the default shell of the runner, `sh` in a container without bash, without `pipefail`, and with the job environment, like any other step |
| `runs-on` | `ubuntu-latest`; see [Run on a Pinned Runner or Container](#run-on-a-pinned-runner-or-container) |
| `container` | None |
| `system-setup-command` | None |
| `dry-run` | `false`; `true` builds and uploads the release without pushing or publishing it; see [Dry Run](#dry-run) |
| `attestations` | None; `build-provenance` creates [build provenance attestations](#build-provenance-attestations) before publication |

Both interfaces pass the workflow's GitHub token as `GH_TOKEN` to preparation as well as publication, in every configuration, so preparation commands and hooks can read it. [GitHub Release Notes](changelogs.md#github-release-notes) use it to generate notes; no additional permission is needed.

Node.js and npm versions must be compatible with your package. The workflow runs only on manual dispatch from a branch, in the `release` environment, and checks out that branch. With a nonempty `version`, it also runs [after CI](#release-after-ci), and releases only a [channel build](#pre-release-channels) there. The CLI then refuses any branch but the default, or one not listed in [`branches`](#patch-branches). It releases only after the prepared artifacts [upload](recovery.md) successfully.

Both interfaces need the [new project setup](#new-project-setup); existing packages skip only name reservation. [RELEASING](../RELEASING.md) covers maintaining this tool itself, not your project.

### Release Prerequisites

Both interfaces run `npr preflight` before preparation, so missing permissions fail before any edit, push, or publication. It checks:

- **Checkout:** the checkout is clean and on the release branch, and the run was dispatched from it. Both interfaces check after setup: the reusable workflow's `npm ci` and optional build, or the caller's steps before the composite action. So a missing `.gitignore` entry, such as for `node_modules/` or a build directory, fails here. The error lists the changed paths and the `.gitignore` lines that would ignore untracked ones.
- **Trusted Publishing:** with the default npm publisher on GitHub Actions, it exchanges the job's OIDC token at npm as `npm publish` does. Success means the caller granted `id-token: write` and a trusted publisher matches the repository, workflow, and environment. It prints the token's repository, workflow, and environment, which also appear in the error when npm rejects them. The short-lived npm credential is masked and never used. Releases with `publisher: null` or a custom publisher skip this check.
- **Containers:** with [`containers`](#container-images), it reads each repository's tags with the configured login. Read access does not prove that the login can push.
- **Attestations:** the `attestations` kinds are valid; an unknown kind, such as a typo, fails before anything is built.
- **Push access:** `git push --dry-run` to the release branch fails without `contents: write`. It sends nothing. A [channel build](#pre-release-channels) checks pushing its tag instead, and skips the branch rules below.
- **Repository rules:** on GitHub Actions it reads the [rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets) for the release branch and the `vVERSION` tag. Branch rules that require pull requests, status checks, signed commits, deployments, or a merge queue, or that restrict updates, fail the check. So do tag rules that restrict creation or require signatures. With [`floatingTags`](#floating-tags), tag rules that restrict creation, updates, or force pushes of `vX` or `vX.Y`, or that require signatures, fail too. Rules the token can bypass are fine. Preflight reads them with `gh` and `GH_TOKEN`, which both Actions interfaces pass.

The check cannot confirm that npm will accept the package. It does not check rules on commit messages or author and committer emails, which can still reject the release commits. Classic branch protection needs admin access to read, so it only produces a warning. [Semantic releases](semantic.md) choose the version during preparation, so their preflight skips the release tag rules. Run `npr preflight` locally to check the checkout and your own push access.

### Dry Run

Set `dry-run: true` to rehearse a release. The job runs the [prerequisite checks](#release-prerequisites), prepares the release with `npr prepare`, and uploads the prepared artifacts. It runs validation, hooks, and asset builds, and writes the version, changelog, commit, and tag in the job's checkout only, which the runner discards. It never pushes, publishes, attests, or creates a GitHub Release, and `success` hooks don't run. A preparation that fails runs `failure` hooks, as a local `npr prepare` does. Your own validators, hooks, and asset commands run with the job's permissions, including `GH_TOKEN`, so they must not push or publish. It still runs in the `release` environment, so its required reviewers still approve it. It also catches setup output, such as `node_modules/`, that `.gitignore` is missing. To dispatch dry runs, add a boolean input to your caller:

```yaml
on:
  workflow_dispatch:
    inputs:
      dry-run:
        description: Build the release without publishing it.
        type: boolean
        default: false

jobs:
  release:
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.7.0
    with:
      dry-run: ${{ inputs.dry-run }}
```

Then run `gh workflow run release.yml -f dry-run=true`.

### Run on a Pinned Runner or Container

By default the release job runs on `ubuntu-latest`. To release on the same environment as your CI, pin the runner label with `runs-on` and run the job in a container image with `container`. npm Trusted Publishing needs a GitHub-hosted runner, such as `ubuntu-24.04` or a larger runner. Pin the image by digest. An empty `container` runs the job on the runner itself.

A minimal image may lack the tools the release needs. Checkout needs Git 2.18 or later for full history, setting up Node.js needs `tar` and `gzip`, and the prerequisite check and GitHub Releases need `gh`. Install them with `system-setup-command`, JSON argv that runs first in the job, as the container's user, before checkout. It can't call a file from your repository, which isn't checked out yet. It gets no action inputs, no `GH_TOKEN`, and no `ACTIONS_*` runner credentials for the cache, artifacts, or OIDC. Shell syntax needs an explicit shell in argv. For example, on Azure Linux:

```yaml
    with:
      runs-on: ubuntu-24.04
      container: mcr.microsoft.com/azurelinux/core:4-2026120601@sha256:a240a9f782f535099cbf4d60d0e5876914c225d17d5953928cd0b32e826644d5
      system-setup-command: '["tdnf", "install", "-y", "ca-certificates", "git", "gzip", "tar"]'
```

The image must use glibc, because GitHub runs JavaScript actions such as checkout, Node.js setup, and the artifact upload with its own Node.js inside the container. When an image defines no `PATH`, the job keeps the search path the container starts with. Steps run as the image's user, usually root, so project commands and hooks run as that user too.

### Build Provenance Attestations

npm Trusted Publishing already adds [npm provenance](https://docs.npmjs.com/generating-provenance-statements) to every package the workflow publishes. To also attest the files with GitHub, set `attestations: build-provenance` and grant `attestations: write`:

```yaml
permissions:
  actions: read
  attestations: write
  contents: write
  id-token: write

jobs:
  release:
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.7.0
    with:
      attestations: build-provenance
```

The reusable workflow doesn't declare permissions of its own, so the job gets the ones your caller grants. `attestations` is a space- or comma-separated list of kinds; `build-provenance` is the only kind now, and preflight rejects unknown ones. Without it, callers need not grant `attestations: write`. Always declare `permissions` in the caller: without them, the job gets the repository's default token permissions.

After the prepared files upload, [`actions/attest`](https://github.com/actions/attest) signs one [SLSA build provenance](https://slsa.dev/spec/v1.0/provenance) attestation for every file the release publishes or attaches: the npm tarball, zip archives, release assets, and the asset inventory. Release notes and Git bundles are not attested. Preparation lists the files and their SHA-256 digests in `attestation-subjects.txt` in the artifacts directory. If the attestation fails, nothing is published, pushed, or hosted. Publication keeps the list that was attested, and it checks the list against the prepublication upload and the files it rebuilt. Files that differ from the attested digests, or a missing attestation ID with `build-provenance` requested, stop the release before publication. The attestation kind, ID, URL, repository, and files go into `release.json` and the job summary. GitHub supports attestations in public repositories, and in private ones on GitHub Enterprise Cloud.

To check a release later, run `npr verify --attestations build-provenance` with the downloaded artifacts. It runs `gh attestation verify FILE --repo OWNER/REPO` for each attested file, with the repository from `release.json` or `--repo`:

```sh
npm exec --offline -- npr verify --artifacts ./npm-release-123-1 --attestations build-provenance --repo owner/example
```

Anyone can also check a downloaded file with `gh attestation verify example-1.0.0.tgz --repo owner/example`. `--repo` accepts an attestation from any workflow in that repository; add `--signer-workflow` to `gh attestation verify` to require a specific one.

### Composite Action

For step-based integration, adapt the [composite action example](../examples/action-release.yml) using `dblock/npm-package-release@v0.7.0` with inputs `config`, `version`, `timezone`, and `attestations`. With `attestations: build-provenance`, grant `attestations: write` as well. Your workflow must check out the dispatched branch with full history, set up Node.js and npm, install dependencies, configure Git identity, and provide the manual-dispatch guard, `release` environment, `actions: read` (only for [artifact downloads](#download-files-built-elsewhere)), `contents: write`, and `id-token: write` permissions, and non-canceling concurrency. For a [channel build](#pre-release-channels) after CI, check out `github.event.workflow_run.head_sha` instead, run only when `github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'push' && github.event.workflow_run.head_branch == github.event.repository.default_branch && github.event.workflow_run.head_repository.full_name == github.repository`, and use a concurrency group per channel. Check the branch before any step runs code from the checkout, because `github.ref` is the default branch for every `workflow_run`.

## Recovery

Never blindly rerun publication. A failed `publishing` phase may still have been accepted by npm, and a published archive cannot be replaced. First inspect:

- `release.json`, the retained archive, notes, `release.bundle`, and `next.bundle` if present.
- Registry metadata, remote refs, and GitHub Releases.

With explicit authorization, rerun from the intended checkout with the same inputs; each operation reuses matching outputs and fails on conflicts. Never move release tags, overwrite evidence, or change a build to hide a checksum mismatch. `npr verify --artifacts PATH` rechecks without changes.

If npm visibility times out, the release still completes and records `verification: "unverified"`; run `npr verify` later. Authentication, network, metadata, identity, and integrity failures are errors. A visible package does not prove that OIDC trusted publishing is configured. Preserve Actions artifacts before they expire after 30 days.

See [Recovery and Reconciliation](recovery.md) for how each output is reconciled and the limits of recovery.
