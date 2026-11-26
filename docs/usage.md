# Detailed Usage

## Requirements

- One public root npm package on `registry.npmjs.org`, with a numeric version, no workspaces, and an optional matching `package-lock.json`.
- Node.js 22.14+, 24, or 26+, Git, and npm 11.5.1+ for Trusted Publishing. The workflow defaults to Node.js 26 and npm 12.
- `gh` and `GH_TOKEN` for GitHub Releases.

Built-in services do not support alternate registries, prerelease versions or channels, or workspace publication; [custom workflows](workflows.md) can supply their own classes. Projects not published to a registry can [release only as a GitHub Release](#releases-without-a-registry), including [JavaScript GitHub Actions](#github-actions-releases), and a browser extension zip can also be submitted to the [Chrome Web Store](#chrome-web-store).

The CLI is `npr`, installed with this package (not the unrelated npm package named `npr`). Always upgrade the dependency and the pinned workflow or action together.

## New Project Setup

Run these steps from a checkout of **your package's repository** with Node.js 26 and npm 12. The commands read the package name and version from `package.json`, and `gh` infers the GitHub repository and default branch from the checkout.

### 1. Install and Configure

Install the tool as an exact development dependency and commit the lockfile:

```sh
npm install --save-dev --save-exact npm-package-release@0.6.0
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
        description: Optional numeric release version.
        type: string
        required: false

permissions:
  contents: write
  id-token: write

jobs:
  release:
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.6.0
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

Expect `{"custom_branch_policies":true,"protected_branches":false}` and `branch master` (or your default branch). Updating the environment is idempotent; adding an existing branch policy fails without changes. To require approval before each release, add reviewers in **Settings → Environments → release**.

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
npm exec --offline -- npr verify --artifacts /path/to/retained-artifacts
```

| Command | What It Does |
| --- | --- |
| `reserve`, `trust`, `bootstrap` | Set up a [new package](#new-project-setup). They change npm and prompt for authentication; `--dry-run` prints the placeholder and npm commands without contacting the registry. Also exported from `npm-package-release`. |
| `release` | Releases the checked-in version (or `--version`), publishes, pushes, then prepares the next patch version. Get authorization and configure authentication first. |
| `prepare` | Validates, builds the archive, tags locally, and writes the bundle, without publishing or pushing. |
| `verify` | Checks the retained `release.json` and archive against the remote release tag and registry, without changing anything. |

`prepare` and `release` accept `--config` (default `npr.config.js`, ESM, so `.mjs` in CommonJS projects), `--version` (numeric), and `--artifacts` (default under Git metadata; keep it outside the source tree or ignored). `verify` accepts only `--artifacts`. Empty values count as unset.

To split a release, run `prepare`, preserve the artifacts directory durably, then run `release` with the same checkout and inputs; it repeats preparation and reuses matching outputs. Give `verify` the complete retained directory, never a rebuilt archive. With the [Chrome Web Store](#chrome-web-store) publisher, `verify` reads the store's review state instead of registry checksums.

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
| `changelog` | `new KeepAChangelog()` | `KeepAChangelog(path)`, `IntrideaChangelog(path)`, a custom `Changelog`, or `null` to handle notes in your own steps. Paths default to `CHANGELOG.md`, relative to `cwd`. |
| `branch` | Actions default branch or remote HEAD | Must match the checked-out branch. |
| `remote` | `origin` | Git remote for concurrency checks and atomic pushes. |
| `repository` | `Git` | A `ReleaseRepository`. |
| `host` | `GitHubReleaseHost` | A `ReleaseHost`, or `null` for no hosted release. Owner/repository come from the HTTPS `repository` URL. |
| `timezone` | `NPR_TIMEZONE` or `UTC` | Named timezone for dates and timestamps. |
| `versionReferences` | None | Files kept at the package version; see [Version References](#version-references). |
| `releaseReferences` | None | Files kept at the released version; see [Version References](#version-references). |
| `floatingTags` | None | `["major", "minor"]` or `["major"]`; see [Floating Tags](#floating-tags). |
| `prepare` | None | Extra release edits after version and changelog updates. |
| `validator` | `new HookValidator()` | A `ReleaseValidator`. `HookValidator({ validate, validateArtifact })` adds checks; the default runs `npm test` and `npm run lint` on release and next-version files. |
| `next` | None | Extra next-version edits. Requires `development`. |
| `verifier` | `RegistryVisibility` | A `RegistryVerifier`. `new RegistryVisibility(publisher, { attempts: 6, delay: 10000 })` sets lookups (at most 60 attempts, delay at most 60000 ms). Omit or `null` when `publisher` is `null`. |
| `versions` | `NumericPatchVersions` | A `VersionPolicy` selecting the release version. |
| `development` | `new PatchDevelopment()` | A `DevelopmentPolicy` for the next version; `null` skips the next-version commit (the `SemanticReleaseWorkflow` default). |
| `project`, `publisher`, `store` | npm project, npm publisher, directory store | [Service instances](workflows.md#replace-services). `publisher: null` releases [without a registry](#releases-without-a-registry). |
| `projects` | `[project]` | Projects released together, in build order; see [Several Projects](#several-projects). Use `project` or `projects`, not both. |
| `provider` | Local/GitHub detection | An `ExecutionProvider`; per-run selection wins. |

Hooks receive a frozen context with `cwd`, `version`, `releasedVersion`, `previousVersion`, `date` (`YYYY-MM-DD`), `phase`, `execution`, and `run(program, argumentArray, options)`, plus `archive` and `consumer` for artifact hooks. In next-version hooks, `version` is the development version and `PACKAGE_ARCHIVE` is empty. `run` returns standard output, rejects nonzero exits, and accepts `cwd`, `env`, and `timeout` (default 120 seconds). See [Execution Providers and Contexts](execution.md) for `execution` and `observer` notifications.

Changelog formats:

- `KeepAChangelog` (default): write notes under `## [Unreleased]`; releases become `## [0.1.0] - YYYY-MM-DD`, and `[Unreleased]: https://github.com/owner/repo/compare/v0.0.1...master` links are updated.
- `IntrideaChangelog`: write notes under `## 0.1.0 (Next)` with at least one `- Your contribution here.` placeholder; releases become `## 0.1.0 (YYYY/MM/DD)`.

Empty sections fail before publication. See [Changelog Templates](changelogs.md) for prompts and categories. Custom `Changelog.release`/`next` methods receive `cwd` with the version and date data.

## Version References

`versionReferences` and `releaseReferences` keep other files in step with the package version. Map a path or glob to regular expressions that capture the version in a named `version` group:

```js
import { ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  versionReferences: {
    "public/manifest.json": [/"version": "(?<version>\d+\.\d+\.\d+)"/u],
  },
  releaseReferences: {
    "README.md": [/npm install example@(?<version>\d+\.\d+\.\d+)/u],
    "docs/**/*.md": [/example@(?<version>\d+\.\d+\.\d+)(?![\w.+-])/u],
  },
});
```

- `versionReferences` follow the package version: released version in the release commit, next version in the next-development commit (for example a browser extension's `manifest.json`).
- `releaseReferences` hold the released version in both commits (for example install snippets).

Rules:

- Paths are relative to the repository root with `/` separators. Absolute paths, `..`, backslashes, and `.git` paths are rejected.
- A literal path must be an existing file. A glob (`*`, `?`, `[...]`, `{a,b}`) matches tracked files, including hidden ones, and may match nothing.
- Every pattern must match at least once in every selected UTF-8 file. Only the `version` captures change; all other bytes are kept.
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
- Keep `contents: write` and `id-token: write` in the caller; GitHub rejects a caller that grants less than the reusable workflow requests. No OIDC token is requested.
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

- `package.json` needs a valid name and numeric version; `"private": true` is allowed and workspaces are not.
- The build directory must contain at least one file and no empty directories, Git metadata, or special files. Symbolic links to files inside it are stored as files; other links fail.
- Zips are [byte-reproducible](../DESIGN.md#verification-and-recovery) with the same Node.js version.
- `validateArtifact` receives the extracted zip as `consumer`.
- Projects and publishers can implement the optional `bind({ cwd, run, env })` method, as `ZipArchive` and `ChromeWebStore` do, to receive each invocation's directory, command runner, and environment.

To also submit the zip to the Chrome Web Store, use the [`ChromeWebStore`](#chrome-web-store) publisher instead of `publisher: null`.

## Chrome Web Store

`ChromeWebStore` is a publisher that uploads the exact [`ZipArchive`](#zip-archives) of a browser extension to an existing [Chrome Web Store](https://developer.chrome.com/docs/webstore/) item and submits it for review, using the [Chrome Web Store API v2](https://developer.chrome.com/docs/webstore/using-api). The GitHub Release still receives the same zip. For example, `npr.config.js` for an extension built into `build/` with a `public/manifest.json` version:

```js
import { ChromeWebStore, IntrideaChangelog, ReleaseWorkflow, ZipArchive } from "npm-package-release";

export default new ReleaseWorkflow({
  changelog: new IntrideaChangelog("CHANGELOG.md", { placeholder: "* Your contribution here." }),
  project: new ZipArchive({ build: ["npm", "run", "build"], directory: "build", name: "example-extension" }),
  publisher: new ChromeWebStore({
    publisherId: "YOUR_PUBLISHER_ID",
    itemId: "abcdefghijklmnopabcdefghijklmnop",
  }),
  versionReferences: {
    "public/manifest.json": [/"version": "(?<version>\d+\.\d+\.\d+)"/u],
  },
});
```

Its caller `.github/workflows/release.yml`, using keyless [Workload Identity Federation](#keyless-workload-identity-federation):

```yaml
name: Release

on:
  workflow_dispatch:
    inputs:
      version:
        description: Optional numeric release version.
        type: string
        required: false

permissions:
  contents: write
  id-token: write

jobs:
  release:
    name: Release Extension
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.6.0
    with:
      version: ${{ inputs.version }}
      google-workload-identity-provider: projects/123456789/locations/global/workloadIdentityPools/github/providers/example-extension
      google-service-account: chrome-web-store@example-project.iam.gserviceaccount.com
```

To use a [service account key](#service-account-key) instead, omit both `google-*` inputs and pass the `release` environment secret:

```yaml
jobs:
  release:
    name: Release Extension
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.6.0
    with:
      version: ${{ inputs.version }}
    secrets:
      CHROME_WEB_STORE_SERVICE_ACCOUNT_KEY: ${{ secrets.CHROME_WEB_STORE_SERVICE_ACCOUNT_KEY }}
```

A release then validates, builds, and zips the extension like any `ZipArchive` release, uploads that zip to the store, submits it for review (the `publishing` and `published` phases), tags and pushes, attaches the zip to the GitHub Release, prepares the next development version, and reports the store's review state. Review usually takes [a few days and can take a few weeks](https://developer.chrome.com/docs/webstore/review-process), so a successful release normally ends `not yet published (PENDING_REVIEW)` with `verification: "unverified"`; a pending review is not a failure. The approved revision is published automatically unless `publishType` is `"STAGED_PUBLISH"`.

| Option | Default | Behavior |
| --- | --- | --- |
| `publisherId` | Required | Publisher ID shown in the Developer Dashboard's **Account** section. |
| `itemId` | Required | The existing item's 32-character extension ID. The API cannot create items; publish the first version and complete the **Store listing** and **Privacy** tabs in the Developer Dashboard. |
| `token` | `new ChromeWebStoreCredentials()` | An access token source: `CHROME_WEB_STORE_ACCESS_TOKEN` when set, otherwise a `CHROME_WEB_STORE_SERVICE_ACCOUNT_KEY` JSON key. `new EnvironmentAccessToken(name)` and `new ServiceAccountKey(name)` read other variables, and any object with an asynchronous `token({ env, fetch })` method can supply one. |
| `publishType` | Store default (`DEFAULT_PUBLISH`) | `"STAGED_PUBLISH"` holds the approved revision until you publish it in the Developer Dashboard. |
| `deployPercentage` | Store setting | Initial rollout percentage from 0 to 100; the store allows partial rollout only for items with more than 10,000 seven-day active users. |
| `polling` | `{ attempts: 6, delay: 10000 }` | Bounded polling while an upload is still processing and while verification cannot yet see the submission, as for `RegistryVisibility`. |

Tokens are read from the environment of each invocation and never written to configuration, `release.json`, logs, or error messages. Release commands such as `npm test` run in the same environment, as with any job secret. The publisher uses Node.js `fetch` and `node:crypto`, with no additional dependencies.

### Store Reconciliation

The store reports versions, not package checksums, so the publisher reconciles by the `version` in the zip's `manifest.json`, which must match the release version (use `versionReferences`, as above). Before any upload, and again during initialization so that problems fail before tagging, it reads the item's status with `fetchStatus`:

| Store State | Result |
| --- | --- |
| This version is published, or submitted and pending review, staged, or published | Reused: no upload or submission. |
| A lower version is published, or a lower submission was rejected or cancelled | Upload the exact retained zip, then submit it for review. |
| A later version is published or submitted | Fail: the store requires an increasing version. |
| A different version is pending review or staged | Fail: wait for its review or cancel it in the Developer Dashboard. |
| This version was rejected or its submission cancelled | Fail: inspect the Developer Dashboard; release a new version. |
| An upload is still processing, or the item was taken down | Fail: inspect the Developer Dashboard. |

An upload whose processing continues is polled within `polling` bounds; a failed upload, a different uploaded version, or an upload rejected by the store fails before submission. A network error or server error during upload leaves its result unknown: the publisher never retries it or submits, and tells you to inspect the Developer Dashboard first. A submission whose response is lost is accepted only when the store then reports the version; it is never submitted again. The store does not report drafts that were never submitted, so a rerun after an upload whose submission failed uploads the same zip again.

`release.json` records the store as `registry: { "kind": "chrome-web-store", "name": "Chrome Web Store", "publisherId": "…", "itemId": "…" }` (identifiers only, never credentials) and the last store state as `registryStatus`. `npr verify` reads them, needs the same credential variables, and never uploads or submits:

| Store State for the Version | `verification` | `registryStatus` |
| --- | --- | --- |
| Published publicly or to trusted testers | `verified` | `PUBLISHED` or `PUBLISHED_TO_TESTERS` |
| Pending review or staged | `unverified` | `PENDING_REVIEW` or `STAGED` |
| Replaced by a later version | `unverified` | `SUPERSEDED` |
| Not visible after `polling` attempts | `unverified` | `NOT_FOUND` |
| Rejected, cancelled, or taken down | `failed`, with exit status 1 | Unchanged |

Run `npr verify --artifacts PATH` with the retained artifacts after review to record the outcome, or check the Developer Dashboard.

### Store Setup

Complete these steps once, with a Google Account that has [2-step verification](https://developer.chrome.com/docs/webstore/using-api) and owns the publisher account:

1. In the [Google Cloud Console](https://console.cloud.google.com/), create or select a project, search for **Chrome Web Store API**, and enable it.
2. In **IAM & Admin → Service Accounts**, create a service account, for example `chrome-web-store@YOUR_PROJECT.iam.gserviceaccount.com`. It needs no project roles.
3. In the [Developer Dashboard](https://chrome.google.com/webstore/devconsole), open the **Account** section, add the service account email, and note the publisher ID. A publisher can have only [one service account](https://developer.chrome.com/docs/webstore/service-accounts).
4. Copy the item's extension ID from the Developer Dashboard into `itemId`.
5. Configure one of the authentication methods below, and create the `release` environment and direct-push branch rules from [New Project Setup](#4-configure-github). No npm setup is needed.

#### Keyless Workload Identity Federation

The reusable workflow's `google-workload-identity-provider` and `google-service-account` inputs run [`google-github-actions/auth`](https://github.com/google-github-actions/auth) before preparation, exchanging the job's GitHub OIDC token for a one-hour access token of the service account with the `https://www.googleapis.com/auth/chromewebstore` scope, and pass it to the CLI as `CHROME_WEB_STORE_ACCESS_TOKEN`. It writes no credentials file into the checkout. With the [gcloud CLI](https://cloud.google.com/sdk/docs/install), replacing the project, numbers, and repository:

```sh
gcloud iam workload-identity-pools create github --project=YOUR_PROJECT --location=global --display-name="GitHub Actions"
gcloud iam workload-identity-pools providers create-oidc example-extension --project=YOUR_PROJECT --location=global \
  --workload-identity-pool=github --issuer-uri=https://token.actions.githubusercontent.com \
  --attribute-mapping=google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.environment=assertion.environment \
  --attribute-condition="assertion.repository == 'YOUR_OWNER/YOUR_REPO' && assertion.environment == 'release'"
gcloud iam service-accounts add-iam-policy-binding chrome-web-store@YOUR_PROJECT.iam.gserviceaccount.com --project=YOUR_PROJECT \
  --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/YOUR_PROJECT_NUMBER/locations/global/workloadIdentityPools/github/attribute.repository/YOUR_OWNER/YOUR_REPO"
gcloud iam workload-identity-pools providers describe example-extension --project=YOUR_PROJECT --location=global \
  --workload-identity-pool=github --format="value(name)"
```

Pass the printed provider name as `google-workload-identity-provider` and the service account email as `google-service-account`. The token is generated by impersonating the linked service account, the same mechanism as the documented `gcloud auth print-access-token --impersonate-service-account`; federated identities without a service account cannot be linked in the Developer Dashboard. A run that takes longer than an hour between authentication and verification needs a longer `access_token_lifetime`, which this workflow does not configure.

#### Service Account Key

Alternatively, create a JSON key for the service account in **IAM & Admin → Service Accounts → Keys**, store its entire contents as the `CHROME_WEB_STORE_SERVICE_ACCOUNT_KEY` secret of the `release` environment, and pass it from the caller as shown above. The publisher signs a JWT with `node:crypto` and exchanges it at `https://oauth2.googleapis.com/token` for an access token. Keys are long-lived credentials: prefer Workload Identity Federation, restrict the secret to the `release` environment, and rotate or delete keys you no longer use.

For the [composite action](#github-actions), set `CHROME_WEB_STORE_ACCESS_TOKEN` from your own `google-github-actions/auth` step output, or `CHROME_WEB_STORE_SERVICE_ACCOUNT_KEY` from a secret, in the `env` of the step that uses the action. Locally, export either variable, for example `CHROME_WEB_STORE_ACCESS_TOKEN="$(gcloud auth print-access-token --impersonate-service-account=SERVICE_ACCOUNT_EMAIL --scopes=https://www.googleapis.com/auth/chromewebstore)"`.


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
- `release.json` records the moved tags as `floatingTags`.
- No tag ruleset may block updates to `vX` and `vX.Y`.
- Switching from `["major", "minor"]` to `["major"]` leaves `vX.Y` tags at their last release; tell your users.

## JavaScript API

```js
import { release, verify } from "npm-package-release";
import workflow from "./npr.config.js";

await release(workflow, { version: "1.2.3" });
await verify();
```

`release` requires a workflow instance; `release` and `verify` return the retained state (a custom workflow returns its final step's output). Options include `cwd`, `artifacts`, `log`, scoped `env`, and an argument-based async `run` executor, which is trusted code. `releaseChangelog(source, { format, version, date })` returns `{ source, notes }`, and `nextChangelog(source, { format, version, releasedVersion })` returns the next source text. TypeScript declarations are included.

## GitHub Actions

The [step 2](#2-add-the-release-workflow) caller runs the reusable `release.yml` at a tag matching your installed `npm-package-release@0.6.0`. Inputs:

| Input | Default |
| --- | --- |
| `node-version` | `26` |
| `npm-version` | `12` |
| `config` | `npr.config.js` |
| `version` | Checked-in version |
| `timezone` | `UTC` |
| `build` | `false`; `true` runs `npm run build` before the CLI, as this repository's [self-release](../.github/workflows/self-release.yml) does |
| `google-workload-identity-provider` | None; with `google-service-account`, authenticates to the [Chrome Web Store](#chrome-web-store) with [Workload Identity Federation](#keyless-workload-identity-federation) |
| `google-service-account` | None; the service account to impersonate with `google-workload-identity-provider` |

The optional `CHROME_WEB_STORE_SERVICE_ACCOUNT_KEY` secret authenticates to the Chrome Web Store with a [service account key](#service-account-key) instead.

Node.js and npm versions must be compatible with your package. The workflow runs only on manual dispatch from the default branch, in the `release` environment, and releases only after the prepared artifacts [upload](recovery.md) successfully.

For step-based integration, adapt the [composite action example](../examples/action-release.yml) using `dblock/npm-package-release@v0.6.0` with inputs `config`, `version`, and `timezone`. Your workflow must check out the default branch with full history, set up Node.js and npm, install dependencies, configure Git identity, and provide the manual-dispatch and default-branch guards, `release` environment, `contents: write` and `id-token: write` permissions, and non-canceling concurrency.

Both interfaces need the [new project setup](#new-project-setup); existing packages skip only name reservation. [RELEASING](../RELEASING.md) covers maintaining this tool itself, not your project.

## Recovery

Never blindly rerun publication. A failed `publishing` phase may still have been accepted by npm, and a published archive cannot be replaced. First inspect:

- `release.json`, the retained archive, notes, `release.bundle`, and `next.bundle` if present.
- Registry metadata, remote refs, and GitHub Releases.

With explicit authorization, rerun from the intended checkout with the same inputs; each operation reuses matching outputs and fails on conflicts. Never move release tags, overwrite evidence, or change a build to hide a checksum mismatch. `npr verify --artifacts PATH` rechecks without changes.

If npm visibility times out, the release still completes and records `verification: "unverified"`; run `npr verify` later. Authentication, network, metadata, identity, and integrity failures are errors. A visible package does not prove that OIDC trusted publishing is configured. Preserve Actions artifacts before they expire after 30 days.

See [Recovery and Reconciliation](recovery.md) for how each output is reconciled and the limits of recovery.
