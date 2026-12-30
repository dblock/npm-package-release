# Detailed Usage

Start with [New Project Setup](#new-project-setup). The [releases-as-code design](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md) describes the release order and rules shared with its other libraries.

## Requirements

- One public root npm package on `registry.npmjs.org`, or several [workspaces](#several-packages) with one version, with a numeric version or a [prerelease](#prerelease-versions), and an optional matching `package-lock.json`.
- Node.js 22.14+, 24, or 26+, Git, and npm 11.5.1+ for Trusted Publishing. The workflow defaults to Node.js 26 and npm 12.
- `gh` and `GH_TOKEN` for GitHub Releases, and for the repository rules check on GitHub Actions.

Alternate registries and independent workspace versions need [custom workflows](workflows.md). Projects not published to a registry can [release only as a GitHub Release](#releases-without-a-registry), including [JavaScript GitHub Actions](#github-actions-releases).

The CLI is `npr`, installed with this package (not the unrelated npm package named `npr`). Always upgrade the dependency and the pinned workflow or action together.

## New Project Setup

Run these steps in a checkout of **your package's repository** with Node.js 26 and npm 12. The commands read the package name and version from `package.json`, and `gh` infers the GitHub repository and default branch from the checkout.

### 1. Install and Configure

Install the tool as an exact development dependency and commit the lockfile:

```sh
npm install --save-dev --save-exact npm-package-release@0.8.0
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
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.8.0
    with:
      version: ${{ inputs.version }}
```

Merge the workflow and the locked dependency into your default branch.

### 3. Reserve the Package Name

Skip this step if your package is already published. npm accepts a trusted publisher only for an existing package, so reserve a new name with an empty `0.0.0` placeholder. Keep your checked-in version at an unpublished `0.1.0`; the workflow publishes it.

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

If the rules must stay, release [through a pull request](#release-through-a-pull-request), or use a [tag-only release](#tag-only-releases), which pushes only its tag.

#### Release Through a Pull Request

With [`branchUpdates: "pull-request"`](#releases-through-pull-requests), the workflow pushes only the tag, and opens a pull request for the version and changelog:

1. Grant `pull-requests: write` in your release workflow, beside the other permissions.
2. In **Settings > Actions > General**, turn on **Allow GitHub Actions to create and approve pull requests**. An organization can forbid it.
3. Run the workflow as usual, then review and merge the pull request `Release X.Y.Z`.

Your rules must still allow the workflow to create the tag and `release/` branches. When a rule requires status checks on `release/` branches, turn on **Do not require status checks on creation** in it.

**GitHub holds the CI of this pull request**, because the job's token opens it, until someone approves its runs.

If your organization does not let Actions create pull requests, use a [tag-only release](#tag-only-releases), which needs neither the permission nor the setting.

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
| Release configuration | `npr.config.js`, if there is one | `--config` |

`npr trust` and `npr bootstrap` also read the rules of your release branch on GitHub, with `GH_TOKEN`, `GITHUB_TOKEN` or your `gh` login. If [`branchUpdates`](#releases-through-pull-requests) does not fit them, they print whether `"pull-request"` helps, and offer `"none"`. With a token of an administrator, they also read classic branch protection. This is only advice: it never changes the setting or fails the command, and `--dry-run` skips it. The command runs as you and not as the workflow, so it cannot tell whether the release token bypasses a rule. The first [dry run](#dry-run) of the workflow confirms it for rulesets, but not for classic branch protection.

Use the filename of **your calling workflow**, not the reusable one, and check the saved owner, repository, filename, environment, and direct-publish permission. Do not add an npm token or `NODE_AUTH_TOKEN` to GitHub secrets. A new publisher must publish within [two days](https://docs.npmjs.com/trusted-publishers/), so configure it when you are ready; `npr bootstrap` reserves and trusts in one step.

You can instead use the [npm website](https://www.npmjs.com). Open your package's **Settings → Trusted publishing** and add a **GitHub Actions** publisher:

| Field | Value |
| --- | --- |
| Organization or user | Your GitHub owner. |
| Repository | Your package's repository, not this tool's repository. |
| Workflow filename | `release.yml`, the caller filename only. |
| Environment name | `release`. |
| Allowed actions | Direct `npm publish`, not stage-only. |

#### Restrict the Release Environment

GitHub creates the `release` environment unprotected on the first run, and npm does not check the branch, so a dispatch from any branch can publish. Restrict it if some writers can push branches but not the default branch. To restrict it and read both settings back:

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

Expect `{"custom_branch_policies":true,"protected_branches":false}` and `branch master` (or your default branch). Repeat the `POST` with `name` set to each [patch branch](#patch-branches) you release from. Updating the environment is idempotent; adding an existing branch policy fails without changes. To require approval before every run, add reviewers in **Settings → Environments → release**. To require it for releases but not dry runs, [use another environment](#require-approval-for-a-release).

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
npm exec --offline -- npr trust [--name NAME] [--repo OWNER/REPO] [--file release.yml] [--env release] [--config npr.config.js] [--dry-run]
npm exec --offline -- npr bootstrap [--name NAME] [--license SPDX] [--repo OWNER/REPO] [--file release.yml] [--env release] [--config npr.config.js] [--dry-run]
npm exec --offline -- npr release
npm exec --offline -- npr release --release-version 1.2.3 --config npr.config.js
npm exec --offline -- npr prepare --artifact-directory /path/to/artifacts
npm exec --offline -- npr preflight --release-version 1.2.3
npm exec --offline -- npr notify-failure --artifact-directory /path/to/artifacts
npm exec --offline -- npr release --release-version next
npm exec --offline -- npr verify --artifact-directory /path/to/retained-artifacts
npm exec --offline -- npr verify --artifact-directory /path/to/retained-artifacts --attestations build-provenance --repo owner/example
```

| Command | What It Does |
| --- | --- |
| `reserve`, `trust`, `bootstrap` | Set up a [new package](#new-project-setup). They change npm and prompt for authentication; `--dry-run` prints the placeholder and npm commands without contacting the registry. Also exported from `npm-package-release`. |
| `release` | Releases the checked-in version (or `--release-version`), publishes, pushes, then prepares the next patch version. A `--release-version` that names a declared channel, such as `next`, or is a build of one, such as `1.2.0-next.14`, releases a [channel build](#pre-release-channels) instead. Get authorization and configure authentication first. |
| `prepare` | Validates, builds the archive, tags locally, and writes the bundle, without publishing or pushing. |
| `preflight` | Checks [release prerequisites](#release-prerequisites) without editing, committing, tagging, pushing, building, or publishing. |
| `notify-failure` | Runs [`failureCommand`](#success-and-failure-commands) for a release that failed outside `release`. The Actions interfaces run it for you. |
| `verify` | Checks the retained `release.json` and archive against the remote release tag and registry, without changing anything. With `--attestations`, it first checks the [build provenance](#build-provenance-attestations) or [SBOM](#sbom-attestations) attestation of each released file and container image, or both. |

`prepare` and `release` accept `--config` (default `npr.config.js`, ESM, so `.mjs` in CommonJS projects), `--release-version` (such as `1.2.0` or a [prerelease](#prerelease-versions) like `1.2.0-rc.1`), and `--artifact-directory` (default under Git metadata; keep it outside the source tree or ignored). `preflight` accepts `--config` and `--release-version`. `notify-failure` accepts `--config`, `--release-version`, and `--artifact-directory`. `verify` accepts `--artifact-directory`, `--attestations` with a list of kinds (`build-provenance` and `sbom`), and `--repo OWNER/REPO` with `--attestations`. Empty values count as unset.

To split a release, run `prepare`, preserve the artifacts directory durably, then run `release` with the same checkout and inputs; it repeats preparation and reuses matching outputs. Give `verify` the complete retained directory, never a rebuilt archive.

`--offline` only stops npm from downloading missing tooling, so install the package first. Validation and consumer installs still reach the registry.

[`SemanticReleaseWorkflow`](semantic.md) uses the same commands and Actions inputs, but picks versions from Conventional Commits and skips next-version preparation unless configured.

Progress goes to standard output. Errors, including a failed command's output, go to standard error with exit status 1. Success, even a [`not-visible`](#recovery) one, exits 0. Read state from `release.json`, not the log:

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
| `changelog` | `new KeepAChangelog()` | `KeepAChangelog(path)`, `IntrideaChangelog(path)`, [`GitHubReleaseNotes()`](changelogs.md#github-release-notes) for GitHub's generated notes without a file, a custom `Changelog`, or `null` to handle notes in your own steps. Paths default to `CHANGELOG.md`, relative to `cwd`. With `null`, the release notes are the single line `Release X.Y.Z.`. |
| `defaultBranch` | Actions default branch or remote HEAD | Must match the checked-out branch. |
| `branches` | None | Exact names of the branches a release may run from; see [Patch Branches](#patch-branches). Use `defaultBranch` or `branches`, not both. |
| `branchUpdates` | `"push"` | `"push"` pushes the release and next-version commits to the branch. `"pull-request"` brings them there with a [pull request](#releases-through-pull-requests). `"none"` pushes only the release tag; see [Tag-Only Releases](#tag-only-releases). |
| `tagUpdates` | `"commit"` | `"commit"` puts the release tag on a commit with the version, references, changelog and other prepared files. `"none"` [tags the source commit as it is](#tag-the-source-commit). |
| `distTag` | `release-BRANCH` | The npm dist-tag for a release from a listed branch other than the default. Requires `branches`. |
| `prereleaseDistTag` | `next` | The npm dist-tag for a [prerelease](#prerelease-versions), from any branch. Never `latest`. |
| `channels` | None | [Pre-release channels](#pre-release-channels) by name, such as `{ next: new Channel() }`. A `version` that names one, or is a build of one, releases a build of it. |
| `remote` | `origin` | Git remote for concurrency checks and atomic pushes. |
| `repository` | `Git` | A `ReleaseRepository`. |
| `host` | `GitHubReleaseHost` | A `ReleaseHost`, or `null` for no hosted release. Owner/repository come from the HTTPS `repository` URL. `new GitHubReleaseHost(run, "owner/repository", { latest: false })` keeps the current latest release. |
| `timezone` | `NPR_TIMEZONE` or `UTC` | Named timezone for dates and timestamps. |
| `gitUserName`, `gitUserEmail` | Git configuration | Author and committer of release commits and annotated tags. They override Git configuration, including the Actions inputs `git-user-name` and `git-user-email`, but not Git's `GIT_AUTHOR_*` and `GIT_COMMITTER_*` variables or `author.*` and `committer.*` settings. A custom `repository` ignores them. |
| `versionReferences` | None | Files kept at the package version; see [Version References](#version-references). |
| `releaseReferences` | None | Files kept at the released version; see [Version References](#version-references). |
| `floatingTags` | None | `["major", "minor"]` or `["major"]`; see [Floating Tags](#floating-tags). |
| `prepare` | None | Extra release edits after version and changelog updates. |
| `validator` | `new HookValidator()` | A `ReleaseValidator`. `HookValidator({ validate, validateArtifact })` adds checks; the default runs `npm test` and `npm run lint` on release and next-version files. Its programs get `NPR_RELEASE_VERSION`, except for the next version. |
| `next` | None | Extra next-version edits. Requires `development`. |
| `successCommand`, `failureCommand` | None | A program and its arguments, such as `["node", "scripts/notify.js"]`, run after a release succeeds or fails; see [Success and Failure Commands](#success-and-failure-commands). |
| `verifier` | `RegistryVisibility` | A `RegistryVerifier`. `new RegistryVisibility(publisher, { attempts: 30, delay: 10000 })` sets lookups (at most 60 attempts, delay at most 60000 ms). The default is 60 lookups, 10 seconds apart, because npm can take minutes to list a new version. Omit or `null` when `publisher` is `null`. |
| `versions` | `NumericPatchVersions` | A `VersionPolicy` selecting the release version. |
| `development` | `new PatchDevelopment()` | A `DevelopmentPolicy` for the next version; `null` skips the next-version commit (the default of `SemanticReleaseWorkflow` and of [tag-only releases](#tag-only-releases)). |
| `project`, `publisher`, `store` | npm project, npm publisher, directory store | [Service instances](workflows.md#replace-services). `publisher: null` releases [without a registry](#releases-without-a-registry). |
| `projects` | `[project]` | Projects released together, in build order; see [Several Projects](#several-projects). Use `project` or `projects`, not both. |
| `assets` | None | A `ReleaseAssets` instance attaching project-built files to the GitHub Release; see [Release Assets](#release-assets). |
| `sbom` | None | The software bill of materials attached to the GitHub Release: `{ generate: "cyclonedx" }` to generate one, also with [your own files](#include-your-own-files) in `include`, or the path of one that your project builds; see [SBOM](#sbom). |
| `containers` | None | A list of `ContainerTarget` instances that publish the images among the release assets; see [Container Images](#container-images). |
| `download` | None | A list of `ArtifactDownload`, `ReleaseAssetDownload`, and `UrlDownload` instances for files built elsewhere; see [Download Files Built Elsewhere](#download-files-built-elsewhere). |
| `generatedFiles` | None | Globs of npm package files that the build writes instead of Git, such as `["dist/**"]`; see [Package Contents](#package-contents). |
| `provider` | Local/GitHub detection | An `ExecutionProvider`; per-run selection wins. |

Hooks receive a frozen context with `cwd`, `version`, `releasedVersion`, `previousVersion`, `date` (`YYYY-MM-DD`), `phase`, `execution`, and `run(program, argumentArray, options)`, plus `archive` and `consumer` for artifact hooks. In next-version hooks, `version` is the development version and `PACKAGE_ARCHIVE` is empty. Programs that other hooks run get the released version in `NPR_RELEASE_VERSION`. `run` returns standard output, rejects nonzero exits, and accepts `cwd`, `env`, and `timeout` (default 120 seconds, `0` for no limit). The default `npm test` and `npm run lint` validation has no limit. See [Execution Providers and Contexts](execution.md) for `execution` and `observer` notifications.

The changelog class selects the format; it is not detected from the file. `KeepAChangelog` (default) reads notes under `## [Unreleased]`. `IntrideaChangelog` reads them under `## 0.1.0 (Next)`, with a `- Your contribution here.` placeholder. See [Changelog Templates](changelogs.md) for headings, prompts, categories and custom classes.

## Success and Failure Commands

Run a program after a release, for example to notify a team, without writing a [hook](hooks.md):

```js
import { ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  successCommand: ["node", "scripts/notify.js"],
  failureCommand: ["node", "scripts/notify.js"],
});
```

Each is a program and its arguments, run in the repository root without a shell, with a 120-second limit. Its standard output is logged.

- `successCommand` runs once after `npr release` completes.
- `failureCommand` runs once when `npr release` fails, even if only a late step, such as pruning old channel builds, failed after publication.
- On Actions, `failureCommand` also runs, with `npr notify-failure`, when the prerequisite check or preparation fails, or the upload or attestation before publication fails.
- `npr prepare`, `npr preflight` and a [dry run](#dry-run) run neither. A failed setup step, such as installing dependencies, a refused [`commit` input](#release-an-earlier-commit), or a canceled job runs nothing.

| Variable | Success | Failure |
| --- | --- | --- |
| `NPR_STATUS` | `success` | `failure` |
| `NPR_RELEASE_VERSION` | The released version | The version, or empty when the release failed before it retained one |
| `NPR_NEXT_VERSION` | The next development version, or empty | The same |
| `NPR_CHANNEL` | The [channel](#pre-release-channels) of a channel build, or empty | The same |
| `NPR_TAG` | The release tag | Not set |
| `NPR_RELEASE_COMMIT` | The release commit | Not set |
| `NPR_VERIFICATION` | The [verification result](recovery.md), such as `verified` | Not set |
| `NPR_ERROR` | Not set | The error of the release, cut to 4000 characters. `notify-failure` has only a general message for a failed prerequisite check, upload or attestation |

The commands get the environment of `npr`, including `GH_TOKEN` in Actions. The reusable workflow accepts no other secrets for them. When `successCommand` fails, the release is complete, `npr` says so and exits with 1, and a rerun reconciles the release and runs it again. When `failureCommand` fails, `npr` reports it and keeps the error of the release. Both run again on reruns, so make their effects idempotent.

## Several Packages

Release npm workspaces with one version, one tag and one GitHub Release by listing their package names:

```js
import { ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  workspaces: ["@example/core", "@example/cli"],
});
```

Requirements, all checked before anything changes:

- The root `package.json` is `"private": true`, declares `workspaces`, and has the release's `name`, `version` and `repository`. It is never published.
- Every listed package is public and has the root `version` and `repository`, which Trusted Publishing checks in each package.
- A listed package that depends on another workspace, other than in `devDependencies`, needs that one listed too. Listed packages cannot depend on each other in a cycle.
- A dependency on a listed package is its version, alone or after `^` or `~`. `devDependencies` and unlisted packages may also use `*`. A published package may not, since it would install `latest` instead of the released version.
- Run `npm ci` first, because `npr` finds workspaces with `npm query`, which lists only installed ones.

What a release does:

- Updates the version of the root and listed packages, every dependency on a listed package, and `package-lock.json`, also for the next version. Other workspaces keep their version. There is one root changelog.
- Packs, [checks](#package-contents) and installs each package with the listed packages it needs before publishing anything. Every archive is retained, attested and attached to the GitHub Release.
- Publishes in dependency order. This is not atomic: a rerun reuses packages the registry has with the same bytes and publishes the rest. A package whose published bytes differ stops the release before anything else is published.

Each package needs its own [trusted publisher](#5-configure-trusted-publishing), and `preflight` checks each one. Reserve a new name with `npr bootstrap` in its directory. `workspaces` cannot be combined with `project` or `projects`, and `SemanticReleaseWorkflow` does not support it.

## Package Contents

Every file in the npm tarball must match Git at the release commit, byte for byte, or the release fails before tagging. List build output that is not in Git, such as an ignored `dist/`, in `generatedFiles`:

```js
import { ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({ generatedFiles: ["dist/**"] });
```

Patterns use `/` separators and match paths inside the package, such as `dist/**` or `types/*.d.ts`. A leading `!` or `#` is an ordinary character, so `!foo.js` does not exclude `foo.js`. Files under a [`download`](#download-files-built-elsewhere) directory are always allowed. Line endings that Git converts on checkout, such as with `core.autocrlf`, still match.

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
- A literal path must be an existing file. A glob (`*`, `?`, `[...]`, `{a,b}`) matches tracked files, including hidden ones, and may match nothing. It does not match a file that a [hook](hooks.md) deleted, or one that a hook added or renamed without staging it. If that file holds a version, the hook must set it.
- Every pattern must match at least once in every selected UTF-8 file. Only the `version` captures change; all other bytes are kept.
- A capture followed by `-` or `+` and a letter or digit fails, because it would leave a prerelease suffix such as `-rc.1` behind. If your versions can be prereleases, capture the suffix with `(?<version>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)`.
- Files selected by several entries get all their patterns, `versionReferences` first.
- Never select files under `.github/workflows/`: a workflow's `GITHUB_TOKEN` cannot push them, so the push would fail after publication. Such paths and globs (including `.github/**`, `**/*.yml`, and `**`) are rejected. Read versions at run time instead. Composite `action.yml` files are fine.

A bad option or a pattern that matches nothing changes nothing. `SemanticReleaseWorkflow` accepts both options. Without next-version preparation only the release commit changes.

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

1. After the release commit and any [downloads](#download-files-built-elsewhere), the package command builds the files. Write them to an ignored directory, because a command that changes tracked or unignored files fails.
2. The globs select the files. Symbolic links, two files with the same name, and names that collide with a project archive or the inventory fail. Names use only letters, digits, `.`, `_`, `+` and `-`, and do not start or end with a period.
3. The files are copied unchanged into `assets/` of the artifacts directory, with an inventory `NAME-VERSION.assets.json` (`@` removed, `/` replaced by `-`) that lists the package name, version, release commit, and each file's name, size and SHA-256.
4. The check command checks those copies. In its arguments, `{artifact-directory}` is their absolute path, `{release-version}` the version and `{release-commit}` the commit. `NPR_ASSET_DIRECTORY`, `NPR_RELEASE_VERSION` and `NPR_RELEASE_COMMIT` hold the same values. The copies must still match the inventory afterwards.
5. The GitHub Release gets every file and the inventory, after the project archives. A hosted asset with the same name and SHA-256 is reused. A different one fails without being replaced.

Assets need a release host. The prepared Actions artifact includes them, and `npr verify` checks the copies against `release.json` and the inventory.

On a retry:

- With the same artifacts directory, assets retained for the same release commit are reused without running the package command. The check runs again.
- Assets retained for another version are rebuilt. Assets of the same version from another commit fail until you remove `assets/`.
- With a new artifacts directory, the package command runs again. If its output differs, for example because it signs files, assets already attached fail as conflicts. Retry with the `assets/` directory from the preserved artifacts.

## SBOM

Publish a software bill of materials (SBOM) of the release. npr can generate it, or your project builds it.

A release has one SBOM, which describes everything it publishes, also with several packages. It is attached to the GitHub Release under its file name, so it needs a release host. A [channel build](#pre-release-channels) without `github` in `destinations` needs the SBOM too, but does not attach it.

The retained copy is the one that is signed and published. A retry with the same artifacts directory reuses it. An attached SBOM is never replaced, so a retry with a new artifacts directory fails if it makes other bytes.

To sign it for each published file and image, see [SBOM Attestations](#sbom-attestations).

### Generate an SBOM

One line is enough:

```js
import { ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({ sbom: { generate: "cyclonedx" } });
```

npr runs `npm sbom`, and publishes the result as `sbom.cdx.json`. Another release asset cannot have that name. The only format is `cyclonedx`, which is CycloneDX JSON. It needs npm 10.2.0 or later, which every supported Node.js version has, and a `package-lock.json` that is up to date. npm 11 and earlier read `npm-shrinkwrap.json` instead if there is one, so npr does too. npm 12 ignores that file. `npr preflight` checks all this. If something is missing, the release stops before it changes anything.

The SBOM describes the released package, with its name, release version and package URL. A package that is never published has no package URL, because the registry can have another package with that name. That is a package of your repository with `"private": true`, or a released package with `publisher: null` or in a [channel build](#pre-release-channels) without `npm` in `destinations`. So set `"private": true` in packages that you do not publish. With [`workspaces`](#several-packages), it describes the first package of the list, and the others are components. It lists the direct and indirect dependencies that a user of the packages gets:

- **Listed:** `dependencies`, `optionalDependencies`, and `peerDependencies`, also those that are in `devDependencies` too. A package that is needed only through `optionalDependencies` has the scope `optional`.
- **Not listed:** other `devDependencies`, optional peer dependencies, and packages that only the root or an unreleased workspace needs.

The versions come from the lockfile. Someone who installs the package can get other versions that its ranges allow. URLs in the SBOM have no user name, password or query, because these can hold credentials. The path of a dependency in a local file or repository is left out too.

The lockfile must have every required peer dependency, also of indirect dependencies. One made with `legacy-peer-deps` can lack some. Add those to `devDependencies`. A dependency in a directory needs a version in its `package.json`. It cannot have dependencies of its own if it is outside the directory of the lockfile.

The same commit, lockfile and npm version give the same bytes. With container images, the image files must be the same too, because the SBOM has their digests. Commit `package-lock.json`, because without it a rerun can find newer dependencies. Another npm version can also write other bytes. A rerun that generates other bytes than the attached ones stops, so retry it with the retained artifacts, or with the same npm version and the same [included files](#include-your-own-files).

For [zip archives](#zip-archives), a GitHub Action or [release assets](#release-assets), the SBOM lists the package of your project and its dependencies. It does not list code that you bundle and declare only in `devDependencies`, or anything else that your files hold. If they hold more, [include files of your own](#include-your-own-files).

#### Images in a Generated SBOM

For [container images](#container-images), the SBOM also lists each image and the packages of its operating system. npr reads them from the image files, without Docker, a scanner or a network connection.

| Image | Listed |
| --- | --- |
| Alpine, Wolfi, Debian, Ubuntu, distroless, and others with apk or dpkg | The image in each repository, its operating system and every installed package. |
| `FROM scratch` | The image in each repository. |
| Fedora, Red Hat and other systems without apk or dpkg, and Windows | The release stops, because npr cannot read their packages. Publish an SBOM that your project builds. |

npr does not find programs, libraries or npm packages that a `Dockerfile` copies or downloads into the image. An image with neither an `os-release` file nor a package database, such as `busybox`, counts as `FROM scratch`. An `os-release` file or package database larger than 64 MiB stops the release, and so do more than 256 MiB of them in one image. If your images hold such files, [include a list of them](#include-your-own-files).

A prerelease or channel build attaches the image files to the GitHub Release but pushes no image. Its SBOM lists them in the same way, so the package URL of such an image names one that the registry does not have.

#### Include Your Own Files

npr does not find everything that a release can hold, such as the npm packages of a web application in an image, or a C library that is linked into a program. List them in CycloneDX files, and npr adds them to the SBOM that it generates:

```js
import { ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  sbom: { generate: "cyclonedx", include: ["build/*.cdx.json", "linked.cdx.json"] },
});
```

A tool can write such a file, for example npm, here for the application in `portal/`:

```sh
mkdir -p build/portal && cp portal/package.json portal/package-lock.json build/portal && cd build/portal
npm pkg delete devDependencies && npm install --package-lock-only --ignore-scripts
npm sbom --sbom-format cyclonedx --package-lock-only > ../portal.cdx.json
```

The copy has no development dependencies. Do not use `--omit dev` instead: npm then also leaves out every package that a development dependency needs too, without an error.

You can also write one yourself and commit it:

```json
{
  "bomFormat": "CycloneDX",
  "specVersion": "1.6",
  "components": [{ "type": "library", "name": "musl", "version": "1.2.5" }]
}
```

- **Files:** `include` has paths or globs relative to the repository root, with `/` separators. Each must match at least one file. A symbolic link that matches is an error, and so are two files with the same name in different directories, or a `#` in the name of a file. The globs can have `*`, `?`, `**`, `[abc]`, `[a-z]`, `[!a]` and `{a,b}`. They search `node_modules` only if they name it.
- **Time:** npr reads the files when it generates the SBOM. With [`assets`](#release-assets), that is after `packageCommand`, and without them, after packing. Write the files to an ignored path, from the same commands as [an SBOM of your own](#publish-your-own-sbom). A missing or invalid file stops the release before anything is published, also in a dry run.
- **Format:** each file is CycloneDX JSON of a version from 1.4 to 1.6, of at most 16 MiB. Many tools write another version unless you ask for 1.6, for example with `syft scan dir:. -o cyclonedx-json@1.6` or `cdxgen --spec-version 1.6`. The generated SBOM then has version 1.6 too.
- **Added:** npr takes the components and their dependencies, with the component that the file describes. Each `bom-ref` gets the name of its file in front, such as `portal.cdx.json#ms@2.1.3`, so files cannot conflict. A component that npr also finds itself is then listed twice.
- **Left out:** the annotations and the other metadata, such as the serial number, time and tools, so a tool that changes them with each run still gives the same SBOM. npr also leaves out the `evidence` and `signature` of a component, and user names and passwords in URLs. The user `git` of an SSH URL stays. Everything else is published, so check the file for tokens in URL queries and for paths of your machine.
- **Passwords:** percent-encode special characters in the password of a URL, because npr stops at some malformed URLs, such as `https://user:pa/ss@host`, and does not recognize every other one.
- **Private packages:** a package that npm marks as private keeps its name and version but not its package URL, because the registry can have another package with that name. With `--package-lock-only`, npm does not mark a private package that you install from a tarball. A file that lists one package with the same `bom-ref`, name and version both as private and as public is an error. Rename the private one.
- **Refused:** a file with anything else, such as `services`, `vulnerabilities`, `compositions` or cryptographic assets, is an error, because npr would have to leave it out.

### Publish Your Own SBOM

To publish an SBOM that your project builds, set its path:

```js
import { ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({ sbom: "build/release.spdx.json" });
```

The path is relative to the repository root, with `/` separators. The file is SPDX 2 JSON, or CycloneDX JSON with a `serialNumber`, of at most 16 MiB. A missing, larger or invalid file stops the release before anything is published, also in a dry run.

Write the file to an ignored path, from a command or hook that runs before npr reads it. With [`assets`](#release-assets), npr reads it when it retains the assets, so build it in `packageCommand` or [download](#download-files-built-elsewhere) it. Without `assets`, npr reads it after it packed the archives, so your build, a check such as `npm test`, or a `prepare` hook can write it. Build the file again for each release, because npr accepts an old one that a previous build left behind.

If you publish [container images](#container-images), include the packages of their operating system in your own SBOM. npr cannot tell when they are missing.

With `assets`, the SBOM is one of them and is listed in the inventory. If a glob selects it too, it is attached once.

Make the build reproducible: use a fixed serial number or document namespace, and the time in `SOURCE_DATE_EPOCH` instead of the current time.

## Container Images

Publish the images that your build saved as release assets to one or more container registries:

```js
import { ContainerTarget, ReleaseAssets, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  assets: new ReleaseAssets({
    packageCommand: ["sh", "scripts/save-images.sh"],
    artifactCheckCommand: ["node", "scripts/check-images.js", "{artifact-directory}"],
    files: ["release/*.tar"],
  }),
  containers: [
    new ContainerTarget({ registry: "ghcr.io", repository: "owner/widget", images: ["widget-*.tar"] }),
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

Containers need `assets` and a release host, and a registry and repository may be listed only once. Preflight and the check before the tag fail when a login value is missing, naming the variables. The `github-token` login is sent only to `ghcr.io` (and the HTTPS token realm it names). Any other `registry`, including one with a port or a GitHub Enterprise Server's, fails when the configuration loads unless it uses `auth: "variables"`.

The [shared container rules](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#container-images) apply. In particular:

- **Archives.** Each asset is a `docker save` or OCI layout tar archive, optionally gzip compressed, with exactly one image of at most 2 GiB. zstd layers are refused. Symbolic links in an archive are not followed.
- **Platforms.** The images of one entry form one multi-platform index. Two images for one platform fail.
- **Tags.** A stable release is tagged `X.Y.Z`, `X.Y` and `latest`. A published `X.Y.Z` is never replaced. Prereleases and channel builds publish no image, but their assets must still be readable images.
- **Failures.** A failed registry does not stop the others, and the error names each one that failed. A retry uploads only what a registry lacks. `npr verify` fails for a registry that does not hold the image the release meant to publish.

`npr preflight` only reads each repository's tags. It builds no assets, so it cannot compare images. A [dry run](#dry-run) builds them, and for a stable version compares them with any published image. `npr verify` reads no configuration: it sends the GitHub token to `ghcr.io` only, and records another registry that requires a login as `not-visible`.

A retry must upload the same image bytes. The digest of a layer that `npr` compresses depends on the zlib in Node.js, so retry with the same Node.js version. A new build usually has another digest, which a registry that already holds the version refuses. So unless your build is reproducible, retry from the same checkout with the retained [`assets/`](recovery.md) in the artifacts directory.

To attest the images before they are pushed, set [`attestations`](#build-provenance-attestations). A [generated SBOM](#images-in-a-generated-sbom) describes the images too, and one that [your project builds](#publish-your-own-sbom) must do so.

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

Commands must write outside every `into` directory and leave downloaded files unchanged, or `npr release` after `npr prepare` fails.

Rules:

- Every `into` is a repository-relative directory that Git ignores, such as `vendor/` in `.gitignore`. It does not pass through a file or symbolic link, and is empty or does not exist yet.
- Two downloads that produce the same path fail. A ZIP entry that is not a regular file or that leaves its directory is rejected.
- Path names must be valid on every platform: no `:`, no Windows device names such as `CON`, and no names that end in a period or space.
- Each artifact, asset, file and extracted artifact is limited to 1 GiB, and all downloads together to 4 GiB. Files download one at a time.
- Artifact ZIPs drop executable permissions, so a package command that repackages binaries sets them again.

GitHub downloads use `GH_TOKEN`, then `GITHUB_TOKEN`, then `gh auth token`; both Actions interfaces pass `GH_TOKEN`. Size and SHA-256 are checked when GitHub provides them. No credential reaches signed storage or a `url` download, and redirects stay on HTTPS. Artifact downloads work only in GitHub Actions and need `actions: read`. Release downloads read the repository from `GITHUB_REPOSITORY` or the `repository` URL in `package.json`.

On retries:

- `npr release` after `npr prepare`, or a retry in the same job, reuses the files downloaded for the same release commit. A new attempt downloads again. After a failed download, remove the leftover files before retrying in the same checkout.
- After a release fails part of the way, re-run only the failed jobs, so the new attempt downloads the same artifacts. Re-running all jobs rebuilds them, and files that differ from those already published or attached fail as conflicts.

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
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.8.0
```

The earlier jobs build the dispatched commit, or the one in the [`commit` input](#release-an-earlier-commit), before the release commit, so release the version already in `package.json`, and do not let their files depend on what the release edits, such as the changelog. The release retains and checks the downloaded files, but cannot prove which source an earlier job built them from. Give the files of different artifacts different names. A release fails when two artifacts of the run share a name, so upload with `overwrite: true`: re-running all jobs then replaces each artifact instead of adding another.

## Releases Through Pull Requests

A release can bring its commits to the branch with a pull request. Use this when the rules of the branch refuse a direct push, for example because they require pull requests. The [shared rules](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#releases-through-tags-and-pull-requests) apply.

```js
import { KeepAChangelog, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  changelog: new KeepAChangelog(),
  branchUpdates: "pull-request",
});
```

npr makes the release commit and the tag as usual, but pushes only the tag, and publishes from the tagged commit. After verification, it opens one pull request, `Release X.Y.Z`, with the release commit and the next-version commit. Review it like any other, and merge it with a merge commit, a squash or a rebase. [Actions needs permission to open it](#release-through-a-pull-request).

- The pull request comes from the branch `release/vX.Y.Z`. npr never forces it, and no release runs from it. A branch named exactly `release` blocks it, because Git cannot have both.
- **The branch has the old version and changelog until you merge.** The next release from the branch stops until then, also when the pull request is missing or was closed. The error names the pull request, or says how to open it. If you closed it, reopen and merge it, or merge the release tag into the branch. For a GitHub Action, merge the release commit that the error names, because the tag has built files.
- A new [channel build](#pre-release-channels) stops while the pull request is open. A rerun still finishes an existing build.
- The branch may move during the release. If its changelog changed after the released commit, npr warns in the log and in the pull request, because a new entry can end up in the released section. Move the entry before you merge.
- If the pull request conflicts with later changes, resolve the conflict in it.
- If the pull request cannot be opened, the run fails after publication and says what to change. [Run the release again](recovery.md#finish-a-release-through-a-pull-request) to open it.
- Without a release commit and a next version, no pull request is opened.

The message of the release commit ends with `Branch-Updates: pull-request`. A squash or rebase merge leaves that commit out of the history of the branch, so this line tells npr that the release belongs there, also after you change the setting.

Cut a [maintenance branch](#patch-branches) from a release tag, or before the commit that the next line was released from. Otherwise it also counts that release as its own, and waits for its pull request unless the branch already has the merge.

[Semantic releases](semantic.md) leave the commits of release pull requests out of the notes and the next version. [GitHub Release Notes](changelogs.md#github-release-notes) leave out the pull requests.

The reusable workflow and the composite action have the output `pull-request`, the URL of the release pull request if there is one.

[Preflight](#release-prerequisites) and the [setup commands](#5-configure-trusted-publishing) say when your rules need this, but npr never changes the setting by itself. A pull request does not help with rules that refuse it too, such as signed commits. A [tag-only release](#tag-only-releases) does.

`npr release` on your own machine opens the pull request with your GitHub login. `npr prepare` pushes and opens nothing.

`GitHubPullRequests` finds and opens the pull requests on GitHub. For another host, set `pullRequests` to a class with the `find` and `open` methods of `PullRequestHost`. A custom `repository` must have the same `branchUpdates` value and implement `pushTag` and `pushReleaseBranch`.

## Tag-Only Releases

Set `branchUpdates` to `"none"` to push only the release tag. The release needs no permission to push to the branch, so rules that require pull requests can stay. The [shared rules](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#tag-only-releases) apply.

```js
import { KeepAChangelog, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  changelog: new KeepAChangelog(),
  branchUpdates: "none",
});
```

Date the changelog section in an ordinary pull request, such as `## [1.2.0] - 2026-12-29`, then dispatch the release with `version: 1.2.0`.

- **Version:** a release needs an exact version, whatever `package.json` says. It never takes one from `package.json` or the changelog. A [semantic release](semantic.md) and a [channel build](#pre-release-channels) choose their own.
- **Commit:** the version, references and other prepared files are committed on top of the source commit, and only the tag points to that commit. If nothing changes, the tag points to the source commit. The commit message ends with `Branch-Updates: none`.
- **Changelog:** the release stops before it edits anything when the changelog has no dated section for the version, because the branch would keep the entries as unreleased. This does not apply to [GitHub Release Notes](changelogs.md#github-release-notes), to `changelog: null`, or to a semantic release. A custom `Changelog` that reads a file must implement `checkDated`.
- **Channel builds:** a [channel build](#pre-release-channels) uses the version in `package.json` while it is higher than the highest stable release of the branch, and otherwise the next patch after that release. So `package.json` can keep a placeholder, such as `0.0.0`, but it needs a version. Before the first stable release, builds use the version in `package.json`. The build stops when another branch has already released the version, or when its commit is older than the one that the highest release was made from. A rerun of an existing build still finishes, and so does a build with an [exact version](#pre-release-channels) that an earlier job chose before the last stable release. It needs the full history, so check out with `fetch-depth: 0`.
- **Next version:** the branch keeps its version until a pull request changes it. `development` is `null`, and a `development` policy or `next` hook is refused.
- **Branch:** it may move before or during the release. The checkout may be the branch or a commit in its history, which the [`commit` input](#release-an-earlier-commit) selects on Actions. The version must be higher than the releases made from the branch up to its tip.
- **Several versions:** one commit can be released as `1.2.0-rc.1` and then as `1.2.0`. Only the same version is a rerun.
- **Workflow files:** [`versionReferences`](#version-references) may select files in `.github/workflows/`, but the release stops before publication if one does not have the version already.

A custom `repository` must have the same `branchUpdates` value and implement `pushTag`.

### Tag the Source Commit

A tag-only release can also leave every file alone, so its tag is on the commit of the branch that you release. Set `tagUpdates` to `"none"`:

```js
import { ReleaseWorkflow, ZipArchive } from "npm-package-release";

export default new ReleaseWorkflow({
  branchUpdates: "none",
  tagUpdates: "none",
  project: new ZipArchive({ build: ["npm", "run", "build"], directory: "build" }),
  publisher: null,
});
```

- **Archives:** `package.json` can keep a placeholder, such as `0.0.0`, when every project is a [`ZipArchive`](#zip-archives). The file names, the GitHub Release and the tag have the released version. Your build gets it in `NPR_RELEASE_VERSION`, for example as `process.env.NPR_RELEASE_VERSION || manifest.version`. A build from the tag without the variable shows the version in `package.json`.
- **Commands:** validation, artifact checks, `packageCommand` and hooks get `NPR_RELEASE_VERSION` too, also without this setting. Validation of the next development version does not.
- **npm packages:** an npm package takes its version from `package.json`. So a release with one stops before it pushes or publishes, unless `package.json` already has the released version. This includes packages that are only attached to the GitHub Release.
- **Prepared files:** the release stops before it builds if a [reference](#version-references), a `prepare` hook or anything else changes a tracked file, or adds one that Git does not ignore.
- **Channel builds:** a [channel](#pre-release-channels) needs a project whose packages are all `ZipArchive`s. The tag is on the tested commit.
- **Date:** `NPR_RELEASE_DATE` and the `date` of hooks are the day of the source commit, so a rerun on a later day builds the same files.
- **Semantic releases:** they need `changelog: null`, because the notes have no commit to go to.
- **GitHub Actions:** a [`GitHubAction`](#github-actions-releases) is refused, because its tag needs a commit with the build output.

A custom `repository` must have the same `tagUpdates` value, and stop when preparation changes a file.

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

`["major", "minor"]` moves `vX` and `vX.Y`, and `["major"]` only `vX`. Releasing `1.2.3` with both moves `v1` and `v1.2` to the `v1.2.3` commit (the build commit for `GitHubAction`). Rules:

- Tags only move forward. Releasing `1.0.4` after `1.1.0` moves `v1.0` and leaves `v1` at `1.1.0`. [Prereleases](#prerelease-versions) never move them.
- If a floating tag is on a commit without a release tag of its line, the release fails before anything changes, so you can inspect it. Publication checks again, in case the tag moved after preparation.
- No tag ruleset may block updates to `vX` and `vX.Y`.
- `release.json` records the moved tags as `floatingTags`.
- After switching from `["major", "minor"]` to `["major"]`, `vX.Y` tags stay at their last release. Tell your users.

## Patch Branches

Set `branches` to release patches from a maintenance branch, such as `1-stable` for the `1.x` line while the default branch moves on to `2.x`. It is off by default: releases run only from the default branch.

```js
import { ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  branches: ["master", "1-stable"],
});
```

- Names are exact, not patterns. The list replaces the default, so include the default branch to keep releasing from it.
- The release runs from the checked-out branch, which must be listed. Actions must be dispatched from it. Any other branch fails before files change.
- The release commit, tag and next-version commit go to that branch. The default branch is not touched.
- A branch other than the default publishes with the npm dist-tag `release-BRANCH`, such as `release-1-stable`, instead of `latest`. Characters npm does not accept in a tag become `-`. Its GitHub Release is not marked latest, unless you pass your own `host`.
- Set `distTag` to use another tag, such as `distTag: "latest-1"`. Use `distTag: "latest"` only when this is the newest released line.
- A [prerelease](#prerelease-versions) uses `prereleaseDistTag`, not `release-BRANCH` or `distTag`.
- [Floating tags](#floating-tags) never move backwards.
- `SemanticReleaseWorkflow` rejects `branches` and `distTag`.

Create the branch from the last release tag of the line, or from a commit before the source commit of the next line's first release, and push it. A branch that contains the source commit of a [tag-only release](#tag-only-releases) or a release [through a pull request](#releases-through-pull-requests) also has that release, so it cannot release a lower version. Commit the next patch version and its changelog section there, then dispatch from it:

```sh
git switch -c 1-stable v1.4.2
git push -u origin 1-stable
gh workflow run release.yml --ref 1-stable
```

The workflow file and `npr.config.js` are read from the dispatched branch, so both must exist there with `branches` listing it. The branch needs the same [rules](#4-configure-github) as the default branch, and a [restricted release environment](#restrict-the-release-environment) must allow it, as must [another one](#require-approval-for-a-release) that you release in. Install a version from its tag with `npm install example@release-1-stable`.

## Failures Before the Release Commit

When preparation, validation or the release commit fails, `npr` restores the files that the release edited, including those `prepare` hooks changed. New files stay, as do other changes, including a release file that changed after preparation, and `npr` lists them. Remove or commit them before running again. A failure after the release commit keeps it; see [Recovery](recovery.md).

## Release Versions

A new version must be higher than every release tagged on the current branch's history, so a [maintenance branch](#patch-branches) can still release an older line. This covers explicit versions and [prereleases](#prerelease-versions), and fails before anything changes. A rerun of the same release is allowed. A [channel build](#pre-release-channels) keeps its numbering and is compared with stable releases only. A [tag-only release](#tag-only-releases) belongs to the branch that has its source commit, and is compared with the releases up to the tip of the branch. The check needs the full history, so check out with `fetch-depth: 0`.

Unknown or misspelled settings, such as a configuration key or a service option, fail by name.

## Prerelease Versions

To publish a release candidate, set the version to a SemVer prerelease, such as `1.2.0-rc.1`, in `package.json` or with the `version` input. A `version` input named like a build of a declared [channel](#pre-release-channels) releases that build instead. Build metadata, such as `+build.1`, is rejected.

The [shared prerelease rules](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#prereleases) apply. For npm:

- It publishes with the dist-tag `next`, so `npm install example` keeps installing the last stable release, and `npm install example@next` installs the prerelease. Set `prereleaseDistTag` to use another tag, such as `"rc"`. An explicit `publisher: new NpmPackage(cwd, run, { tag })` is used as given, but refuses `latest`.
- The default `GitHubReleaseHost` creates the GitHub Release with `--prerelease` and `--latest=false`.
- [Floating tags](#floating-tags) and [`releaseReferences`](#version-references) don't move. `versionReferences` follow the prerelease, so their patterns must [capture the suffix](#version-references).
- The changelog gets its own `## 1.2.0-rc.1 (YYYY/MM/DD)` or `## [1.2.0-rc.1] - YYYY-MM-DD` section. With `IntrideaChangelog`, write the notes under `## 1.2.0-rc.1 (Next)`.
- The next development version is `1.2.0-rc.2`, with a new section.

For the final release, dispatch with `version: 1.2.0`, or set `package.json` to `1.2.0` first. It publishes `latest`, moves floating tags and continues with `1.2.1`. With `IntrideaChangelog`, the `1.2.0-rc.2 (Next)` section becomes `1.2.0 (YYYY/MM/DD)`.

`SemanticReleaseWorkflow` rejects prerelease versions and `prereleaseDistTag`.

## Pre-Release Channels

A pre-release channel, such as `next`, releases a build after each passing CI run on a release branch, through the same release workflow. Each build is a new prerelease of the next stable version. With `0.2.0` in `package.json`, the builds are `0.2.0-next.1`, `0.2.0-next.2`, and so on, tagged `v0.2.0-next.1`.

Declare each channel in `channels`, then select it with its name as the version: the `version` input or `--release-version next`.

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
| `destinations` | `["github"]` | Where builds go. `github` creates a GitHub Release with the configured host. `npm` publishes with the configured publisher and the channel name as the dist-tag, or `CHANNEL-BRANCH` from a patch branch. |
| `keep` | All | How many GitHub Releases of the channel to keep. After each build, older ones are deleted with their tags. Needs `github` in `destinations`. |

The [shared channel rules](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#prerelease-channels) apply.

Names and versions:

- Channel names are lowercase letters, digits and hyphens, starting with a letter. `latest`, the bump keywords `major`, `minor`, `patch`, `premajor`, `preminor`, `prepatch` and `prerelease`, `release-*` tags and names npm reads as a version range are rejected.
- A version that starts with a letter, other than `v` and a digit, must name a declared channel, or the release fails and lists them. An empty version or one such as `1.2.0` or `1.2.0-rc.1` releases as usual.
- An earlier job may choose the build's version and pass it on as an exact version, such as `1.2.0-next.14`. It is still a build of the declared channel, with the same destinations and settings. It must be the next build of the commit, or the one that the commit already has. With `branchUpdates: "none"`, it stays accepted when a stable release is published in between.
- The build number is one more than the highest `vBASE-CHANNEL.N` tag on the remote or in the checkout. `BASE` is the `MAJOR.MINOR.PATCH` of the checked-in version, so `0.2.0-rc.2` builds `0.2.0-next.N`. With [`branchUpdates: "none"`](#tag-only-releases), it can come from the last stable release instead. A channel named like a manual prerelease, such as `rc`, shares its tags, so pick a name you don't use for those.

What a build changes:

- The release commit holds the version in `package.json`, the lockfile and `versionReferences`, plus `prepare` hook edits. Only its tag is pushed, and the checkout is left detached there. With [`tagUpdates: "none"`](#tag-the-source-commit), there is no such commit, and the tag is on the tested one. Branches, the changelog, `releaseReferences` and [floating tags](#floating-tags) don't change.
- The notes list the commits since the last stable `vX.Y.Z` tag, or come from [`GitHubReleaseNotes`](changelogs.md#github-release-notes).
- With `github`, the GitHub Release is a prerelease with the same [release assets](#release-assets), [downloads](#download-files-built-elsewhere) and [attestations](#build-provenance-attestations) as a release. `ArtifactDownload` reads artifacts of the release run, not of the CI run that triggered it.
- Add `npm` to `destinations` to publish to npm with the channel as the dist-tag, never `latest`. A build from a patch branch uses `CHANNEL-BRANCH`, such as `next-1-stable`, so it never moves the channel's dist-tag back to an older line. A custom `publisher` is used as given. Manual [prereleases](#prerelease-versions) also use `next` by default, so with a channel named `next`, set `prereleaseDistTag` to another tag, such as `rc`.
- A destination needs its target: `github` fails with `host: null`, and `npm` with `publisher: null`. `destinations: ["npm"]` creates no GitHub Release.

Where and how builds run:

- Builds come from the default branch or, with [`branches`](#patch-branches), only from the branches it lists, so include the default branch to keep building from it. A detached commit that the remote branch contains also works, such as the one CI tested. Outside Actions, a detached commit builds only as the default branch, so the list must include it. Other branches are rejected.
- With `keep`, builds of every branch count together by version, so builds of an older line are deleted first. The highest build of each base version always stays, because it numbers the next one. Prereleases tagged on any release branch are manual and stay.
- A new build of an older commit fails once a stable release on its branch is not lower than the build. With `branchUpdates: "none"`, it fails when the commit does not have the changes of that release.
- Builds of a declared channel never stop a release with a lower version. Keep the channel in `channels` while its tags exist, because builds of a removed channel count as ordinary prereleases. A manual prerelease named like a build counts as a build when its version is passed as an input, and always with `tagUpdates: "none"`, so give those another name.
- A rerun for the same commit finds the tag built from it and finishes that build. It keeps the version, even after a newer stable release. After a change of `tagUpdates`, the commit gets a new build. After a change back to `"commit"`, `keep` does not delete the builds tagged on source commits, so delete those yourself. Matching hosted assets are reused, and differing ones fail.
- The tag is pushed before npm publication and claims the number. If another run pushes it first, the release fails before publishing. Run it again for the next number.
- `SemanticReleaseWorkflow` rejects `channels` and channel versions.

Retention with `keep`:

- Each build deletes the GitHub prereleases of its channel beyond the newest `keep`, by version, with their tags. Only tags on detached commits count as builds. The new build, other channels, manual prereleases, stable releases and drafts stay.
- A deleted build can't be checked out or reconciled. Its npm version stays installable, because npm never lets a version be reused.
- If a deletion fails, the run fails after the build is released. Running it again reuses the build and prunes again.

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
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.8.0
    with:
      version: ${{ github.event_name == 'workflow_run' && 'next' || inputs.version }}
```

Add a `version` input to `workflow_dispatch` to pass versions on manual runs.

- With a nonempty `version`, the reusable workflow also runs for a push, or a successful `workflow_run` for a push, on the default branch or a branch in the `branches` input, of the repository itself. It skips failed runs, pull requests, other branches and forks. It checks out the tested or pushed commit. Only channel versions release this way.
- Builds after CI queue in their own concurrency group, `npm-package-release-OWNER/REPO-CHANNEL`, like the caller's group above. The group ends with the version that you pass, so builds with exact versions do not wait for each other unless your workflow queues them. GitHub keeps only the newest pending run, so a burst of pushes builds the newest commit, and a push to another branch can replace a pending build. A manually dispatched channel build shares the release group, so it can race a build after CI. The later tag push fails before publishing; run it again.
- Rerunning an old CI run finishes the build of that older commit, or makes a new one if it has none. With `npm` in `destinations`, a new build moves the dist-tag to it until the next build.
- For [patch branches](#patch-branches), pass them space-separated on one line in the `branches` input, such as `branches: 1-stable`, list them in the configuration's `branches` too, and add them to the `workflow_run` `branches` filter. Also list the default branch in the configuration if it should still make builds. Otherwise remove it from the filter and from any `push` trigger, since its runs would fail. The input is read before any code from the checkout runs, and the configuration is checked again afterwards. A patch branch needs the same files and `branches` settings.
- Required reviewers on the `release` environment would have to approve every build. To hold only releases, [use another environment](#require-approval-for-a-release) for them. The environment's branch restriction must allow the default branch, and patch branches that push builds directly.
- Add `attestations: write` with `attestations`.

### Using Pre-Release Builds

With `npm` in `destinations`, install a build by its channel. The dist-tag points at the build that was published last. That build can be of [an earlier commit](#release-an-earlier-commit), so it is not always the newest code:

```sh
npm install example@next
```

Without it, builds are only on GitHub. `/releases/latest` skips prereleases, so find the newest build of the channel with `gh`, then install its tarball:

```sh
tag=$(gh release list --repo owner/example --json tagName,isPrerelease --jq '[.[] | select(.isPrerelease and (.tagName | test("-next\\.[0-9]+$")))][0].tagName')
gh release download "$tag" --repo owner/example --pattern '*.tgz'
npm install ./example-*.tgz
```

Publishing every commit to npm adds a permanent version to the registry each time.

## JavaScript API

```js
import { release, verify } from "npm-package-release";
import workflow from "./npr.config.js";

await release(workflow, { version: "1.2.3" });
await verify();
```

`notifyFailure(workflow, { artifactDirectory })` does what `npr notify-failure` does. `release` requires a workflow instance; `release` and `verify` return the retained state (a custom workflow returns its final step's output). Options include `cwd`, `artifactDirectory`, `log`, scoped `env`, and an argument-based async `run` executor, which is trusted code. `releaseChangelog(source, { format, version, date })` returns `{ source, notes }`, and `nextChangelog(source, { format, version, releasedVersion })` returns the next source text. TypeScript declarations are included.

## GitHub Actions

The [step 2](#2-add-the-release-workflow) caller runs the reusable `release.yml` at a tag matching your installed `npm-package-release@0.8.0`. Inputs:

| Input | Default |
| --- | --- |
| `node-version` | `26` |
| `npm-version` | `12` |
| `config` | `npr.config.js` |
| `version` | Checked-in version; a declared channel name, such as `next`, or a build of one, such as `1.2.0-next.14`, releases a [channel build](#pre-release-channels) |
| `commit` | None; the full SHA of an [earlier commit to release](#release-an-earlier-commit), from 0.9.0 |
| `timezone` | `UTC` |
| `branches` | None; space-separated [patch branches](#patch-branches) whose pushes and successful runs also make [channel builds](#pre-release-channels) |
| `git-user-name` | `github-actions[bot]`; author and committer name of release commits and tags |
| `git-user-email` | `41898282+github-actions[bot]@users.noreply.github.com` |
| `build-command` | None; a shell command, such as `npm run build`, that builds the checkout after `npm ci` and before the CLI, as this repository's [self-release](../.github/workflows/self-release.yml) does. It runs in the default shell of the runner, `sh` in a container without bash, without `pipefail`, and with the job environment, like any other step |
| `runs-on` | `ubuntu-latest`; see [Run on a Pinned Runner or Container](#run-on-a-pinned-runner-or-container) |
| `container` | None |
| `system-setup-command` | None |
| `environment` | `release`; the [GitHub environment](#require-approval-for-a-release) of the job, from 0.9.0. Empty is `release` too |
| `dry-run` | `false`; `true` builds and uploads the release without pushing or publishing it; see [Dry Run](#dry-run) |
| `attestations` | None; [`build-provenance`](#build-provenance-attestations), [`sbom`](#sbom-attestations) or both, separated by spaces or commas, are created before publication |

Both interfaces pass the workflow's GitHub token as `GH_TOKEN` to preparation as well as publication, in every configuration, so preparation commands and hooks can read it. [GitHub Release Notes](changelogs.md#github-release-notes) use it to generate notes; no additional permission is needed.

Node.js and npm versions must be compatible with your package. The workflow runs on manual dispatch from a branch, in the `release` environment or [the one you choose](#require-approval-for-a-release), and checks out that branch, or the [commit you give](#release-an-earlier-commit). It also runs [after CI](#release-after-ci) for channel builds. The CLI refuses any branch but the default or, with [`branches`](#patch-branches), any branch it does not list. It publishes only after the prepared artifacts [upload](recovery.md) successfully.

Both interfaces need the [new project setup](#new-project-setup); existing packages skip only name reservation. [RELEASING](../RELEASING.md) covers maintaining this tool itself, not your project.

### Release Prerequisites

Both interfaces run `npr preflight` before preparation, so missing permissions fail before any edit, push or publication. It checks:

- **Checkout:** clean, on a release branch, and the run was dispatched from it. The check runs after setup, such as `npm ci`, so a `node_modules/` or build directory missing from `.gitignore` fails here. The error lists the changed paths and the `.gitignore` lines to add.
- **Trusted Publishing:** with the default npm publisher on Actions, it exchanges the job's OIDC token at npm. Success means the caller granted `id-token: write` and a trusted publisher matches the repository, workflow and environment, which it prints. The credential is masked and never used. Releases with `publisher: null` or a custom publisher skip this.
- **Containers:** with [`containers`](#container-images), it reads each repository's tags with the configured login. This does not prove the login can push.
- **SBOM:** with [`sbom: { generate: "cyclonedx" }`](#generate-an-sbom), npm can generate it, and the lockfile has the dependencies of the packages.
- **Attestations:** the kinds are valid, and `sbom` has an [SBOM](#sbom) configured.
- **Push access:** `git push --dry-run` to the release branch fails without `contents: write`. On a [rerun](recovery.md#rerun-the-release) from the source commit of a tagged release on the branch, the dry run pushes the branch's own head instead. A [channel build](#pre-release-channels), a [tag-only release](#tag-only-releases) or a release [through a pull request](#releases-through-pull-requests) checks its tag instead and skips the branch rules.
- **Releases through pull requests:** the pull request of the last release is merged, `release/vX.Y.Z` can be pushed, the rules allow creating it, and Actions may create pull requests. The job's token usually cannot read that setting, and then npr warns, so check it yourself.
- **Tag-only releases:** the version is given, and the changelog has a dated section for it.
- **Repository rules:** on Actions, it reads [rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets) with `gh` and `GH_TOKEN`. These fail the check unless the token can bypass them, and a bypass for pull requests only does not count: branch rules that require pull requests, status checks, signed commits, deployments or a merge queue, or restrict updates; tag rules that restrict creation or require signatures; and, with [`floatingTags`](#floating-tags), rules that restrict creation, updates or force pushes of `vX` or `vX.Y`, or require signatures. The error says whether a release [through a pull request](#release-through-a-pull-request) satisfies the branch rules, and also offers a [tag-only release](#tag-only-releases).

It cannot confirm that npm will accept the package. It does not check rules on commit messages or author and committer emails, which can still reject the release commits. Classic branch protection only produces a warning, because reading it needs admin access. A dry run cannot confirm that the token may push, and a refused push fails after publication. If the protection requires pull requests or status checks, release [through a pull request](#release-through-a-pull-request) or with [only a tag](#tag-only-releases). [Semantic releases](semantic.md) skip the release tag rules, because the version is chosen later. Run `npr preflight` locally to check your checkout and push access.

### Dry Run

Set `dry-run: true` to rehearse a release. It runs the [prerequisite checks](#release-prerequisites), validation, hooks and asset builds, and uploads the prepared artifacts. It never pushes, publishes, attests or creates a GitHub Release, and `success` hooks don't run (a failed preparation runs `failure` hooks). Your hooks and commands run with the job's permissions, including `GH_TOKEN`, so they must not push or publish. Required reviewers of the `release` environment still approve it, unless releases [use another environment](#require-approval-for-a-release). To dispatch dry runs, add a boolean input to your caller:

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
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.8.0
    with:
      dry-run: ${{ inputs.dry-run }}
```

Then run `gh workflow run release.yml -f dry-run=true`.

### Release an Earlier Commit

From 0.9.0, the `commit` input releases an earlier commit of the branch, such as the one of your last [dry run](#dry-run), after the branch moved. Pass it from your caller:

```yaml
on:
  workflow_dispatch:
    inputs:
      version:
        description: Version or channel to release.
        type: string
        required: true
      commit:
        description: Full SHA of an earlier commit to release instead of the head of the branch.
        type: string
        default: ''

jobs:
  release:
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.9.0
    with:
      version: ${{ inputs.version }}
      commit: ${{ inputs.commit }}
```

Then dispatch the workflow on the branch, for example with `gh workflow run release.yml --ref main -f version=1.2.0 -f commit=FULL_SHA`.

- **Commit:** give the full 40-character SHA of a commit in the history of the dispatched branch. With any other value, the release stops before it runs anything from your project, and `failureCommand` does not run either.
- **Releases:** the release must be [tag-only](#tag-only-releases) or a [channel build](#pre-release-channels). Any other release brings its commits to the branch, so it starts at the head of the branch and refuses the input. A [dry run](#dry-run) makes the same checks.
- **Channels:** a channel accepts a commit that is older than its newest build. The build gets the next build number. If the commit already has a build, the release finishes that one instead. With `npm` in `destinations`, a new build moves the channel's dist-tag to the older code until the next build.
- **Version:** the release is made for the dispatched branch, so its version is checked against the releases of the branch up to its head, as in any other release from it.
- **Files:** the configuration and the project come from the commit. The workflow files come from the head of the branch.
- **Installed version:** the release runs the `npm-package-release` version that is installed in the commit. A tag-only release and an exact channel version, such as `1.2.0-next.14`, need a commit that has 0.9.0 or later installed.
- **Your own jobs and steps:** jobs that [build release files](#release-files-built-by-other-jobs) must check out the same commit. The jobs and steps that you add run before this check. Before they run code from the commit, check that it is in the history of the branch, for example with `git merge-base --is-ancestor "$COMMIT" "$GITHUB_SHA"` at the root of a checkout with `fetch-depth: 0`. In a subdirectory, files of the commit could pose as the repository.
- **Attestations:** `GITHUB_SHA` stays the head of the branch, so [attestations](#build-provenance-attestations) and npm provenance name that commit, not the released one. The tag is on the released commit, or on the release commit on top of it.
- **After CI:** only a manual dispatch accepts the input. A build [after CI](#release-after-ci) already releases the commit that CI tested.

### Require Approval for a Release

Required reviewers on `release` hold every run, including dry runs and [channel builds](#release-after-ci). From 0.9.0, the `environment` input chooses the environment. In this caller workflow, every run waits except a dry run. The example leaves out `permissions`, so keep the ones that your workflow already grants.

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
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.9.0
    with:
      dry-run: ${{ inputs.dry-run }}
      environment: ${{ inputs.dry-run && 'release' || 'versioned-release' }}
```

**Create the environment before you name it.** GitHub creates a missing environment without any protection, and npr does not check it, so a release would run without approval. On the Free, Pro and Team plans, GitHub offers required reviewers only for public repositories.

1. In **Settings > Environments**, which needs admin access, create `versioned-release`.
2. Add the required reviewers, and turn on **Prevent self-review**.
3. Turn off **Allow administrators to bypass configured protection rules**.
4. Allow deployments from your release branches only, here and in `release`.
5. Leave `release` without required reviewers.
6. If you publish to npm, add a [trusted publisher](#5-configure-trusted-publishing) with the environment `versioned-release`: `npm exec --offline -- npr trust --env versioned-release`. A new publisher must publish within two days, so add it when you are ready to release. The npm documentation disagrees on whether a package can have [several publishers](https://docs.npmjs.com/trusted-publishers/) or [only one](https://docs.npmjs.com/cli/v11/commands/npm-trust/). If npm refuses the second one, find the ID of the first with `npm trust list` and remove it with `npm trust revoke --id`. Then dry runs in `release` fail.
7. Decide whether to keep the npm publisher for `release`. While it exists, a run in `release` can publish without approval. Without it, dry runs and npm channel builds in `release` fail, because they check or use it.

Check the settings, and check them again before a release if others can change them:

```sh
gh api repos/acme/widget/environments/versioned-release \
  --jq '{can_admins_bypass, deployment_branch_policy, protection_rules}'
```

`can_admins_bypass` must be `false`, and `protection_rules` must have a `required_reviewers` rule with your reviewers and `prevent_self_review` set to `true`.

A publisher that names no environment does not enforce the approval.

The job waits before its first step, so nothing is built or checked before the approval. Do a [dry run](#dry-run) first. It does not check the publisher for `versioned-release`.

While a release waits:

- Do not merge to its branch. The job checks out the branch after the approval, so it would release what you merged. You can also name the commit with the [`commit` input](#release-an-earlier-commit), where the release accepts it.
- Other releases and dry runs of the repository wait too, but not channel builds [after CI](#release-after-ci).

GitHub compares accounts, not people. The approval also guards only this job. Someone with write access can still push a tag, or run an edited workflow that names another environment. Only npm checks the environment, through its publisher.

### Run on a Pinned Runner or Container

To release in the same environment as your CI, set `runs-on` and `container`. npm Trusted Publishing needs a GitHub-hosted runner, such as `ubuntu-24.04`. Pin the image by digest.

A minimal image may lack tools: Git 2.18 or later, `tar`, `gzip` and `gh`. Install them with [`system-setup-command`](https://github.com/dblock/releases-as-code/blob/master/DESIGN.md#setup-commands), a JSON list that runs first, as the container's user, before checkout. It gets no action inputs, `GH_TOKEN` or `ACTIONS_*` credentials, and can't call a file from your repository. Shell syntax needs an explicit shell in the list. For example, on Azure Linux:

```yaml
    with:
      runs-on: ubuntu-24.04
      container: mcr.microsoft.com/azurelinux/core:4-2026120601@sha256:a240a9f782f535099cbf4d60d0e5876914c225d17d5953928cd0b32e826644d5
      system-setup-command: '["tdnf", "install", "-y", "ca-certificates", "git", "gzip", "tar"]'
```

The image must use glibc, because GitHub runs JavaScript actions such as checkout with its own Node.js inside the container. When an image defines no `PATH`, the job keeps the container's starting search path. Project commands and hooks run as the image's user, usually root.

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
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.8.0
    with:
      attestations: build-provenance
```

The job gets the permissions your caller grants, so always declare them. Without them, it gets the repository's default token permissions. `attestations` is a space- or comma-separated list of kinds. The other kind is [`sbom`](#sbom-attestations).

[`actions/attest`](https://github.com/actions/attest) signs one [SLSA build provenance](https://slsa.dev/spec/v1.0/provenance) attestation for every file the release publishes or attaches: the npm tarball, zip archives, release assets, the asset inventory and the [SBOM](#sbom). It also covers each [container image](#container-images) that a stable release publishes, by the digest the image has in the registry. Prereleases and channel builds publish no image, so they attest none. Release notes and Git bundles are not attested. A failed attestation, or files or images that differ from the attested ones, stop the release before anything is published or pushed. The names and digests are listed in `attestation-subjects.txt` in the artifacts directory, and `release.json` and the job summary record the attestation. GitHub supports attestations in public repositories, and in private ones on GitHub Enterprise Cloud.

To check a release later, run `npr verify --attestations build-provenance` with the downloaded artifacts. It runs `gh attestation verify` for each attested file and image, with the repository from `release.json` or `--repo`. It accepts an attestation of a release that ran in that repository, signed by one of its workflows or by the reusable workflow of `npm-package-release`:

```sh
npm exec --offline -- npr verify --artifact-directory ./npm-release-123-1 --attestations build-provenance --repo owner/example
```

For a container image, the version tag in the registry must hold the image of the release, and that image needs an attestation. npr can read public images, and private images on `ghcr.io` with `GITHUB_ACTOR` and `GH_TOKEN` set. The check fails for an image that it cannot read, so check a private image in another registry with `gh`, as below. A file or image without an attestation always fails and is named.

The log names each verified file and image with its digest. `release.json` is trusted input: it says which files and images the release has, and npr does not read your configuration to check that. If it records the attestation, its files and images must be exactly the attested ones. Take it from the artifacts of the release run, and pass `--repo`, because otherwise the repository comes from the same file.

Anyone can also check a downloaded file. The reusable workflow signs as itself, so name it:

```sh
gh attestation verify example-1.0.0.tgz --repo owner/example --signer-workflow dblock/npm-package-release/.github/workflows/release.yml
```

For a container image, use `oci://REGISTRY/REPOSITORY:TAG` in place of the file. For a private image, `gh` needs a registry login, such as `docker login`. The attestation is stored on GitHub, not in the registry.

An attestation of a file that another job built says that the release published it. It does not say how that job built it.

An attestation names the commit at the head of the dispatched branch. When you release [an earlier commit](#release-an-earlier-commit), that is not the released commit.

Leave out `--signer-workflow` if your own workflow runs the composite action, because then that workflow signs. If a shared workflow in another repository runs the action, that one signs. Name it with `--signer-workflow` instead, because `npr verify` does not accept it.

### SBOM Attestations

`attestations: sbom` signs the [SBOM](#sbom) of the release for every file and container image that a build provenance attestation covers, so that anyone can check which SBOM belongs to a file. It needs npr 0.9.0 or later. Set `sbom` in the configuration first. Without it, the release stops before it changes anything. The permissions are the same as for build provenance. The kinds are independent, so name both to get both:

```yaml
    with:
      attestations: build-provenance sbom
```

If any attestation that you asked for fails, nothing is published.

To check a release later, run `npr verify --attestations "build-provenance sbom"` with the downloaded artifacts. It checks the kinds you name. For `sbom`, it also checks that the SBOM signed for each file and image has the same contents as the one in the artifacts.

`gh` alone does not compare the contents. To check one file with it, name the type of the SBOM, because `gh` looks for build provenance by default. The type is `https://spdx.dev/Document/v2.3` for SPDX 2.3 and `https://cyclonedx.org/bom` for CycloneDX:

```sh
gh attestation verify example-1.0.0.tgz --repo owner/example --predicate-type https://spdx.dev/Document/v2.3 \
  --signer-workflow dblock/npm-package-release/.github/workflows/release.yml
```

### Composite Action

For step-based integration, adapt the [composite action example](../examples/action-release.yml) using `dblock/npm-package-release@v0.8.0` with inputs `config`, `version`, `timezone`, `attestations` and, from 0.9.0, `commit`. With `attestations`, grant `attestations: write` as well, and `pull-requests: write` to release [through a pull request](#releases-through-pull-requests). Your workflow must check out the dispatched branch with full history, set up Node.js and npm, install dependencies, configure Git identity, and provide the manual-dispatch guard, `release` environment, `actions: read` (only for [artifact downloads](#download-files-built-elsewhere)), `contents: write`, and `id-token: write` permissions, and non-canceling concurrency. For a [channel build](#pre-release-channels) after CI, check out `github.event.workflow_run.head_sha` instead, run only when `github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'push' && (github.event.workflow_run.head_branch == github.event.repository.default_branch || github.event.workflow_run.head_branch == '1-stable') && github.event.workflow_run.head_repository.full_name == github.repository`, where `1-stable` stands for each patch branch in your configuration's `branches`. Drop the default branch comparison if `branches` leaves that branch out. Also use a concurrency group per channel. To release [an earlier commit](#release-an-earlier-commit), check out that commit with full history and pass the same value as `commit`. Your steps run before the action checks it, so check that it is in the history of the branch before a step such as `npm ci` runs. Check the branch before any step runs code from the checkout, because `github.ref` is the default branch for every `workflow_run`.

## Recovery

Never blindly rerun publication. A failed `publishing` phase may still have been accepted by npm, and a published version cannot be replaced. Check the run summary, `release.json`, npm, the Git tag and the GitHub Release first, and keep the Actions artifacts, which expire after 30 days.

See [Recovery and Reconciliation](recovery.md) for how to rerun safely, `npr verify`, and the limits of recovery.
