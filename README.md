<img src="https://raw.githubusercontent.com/dblock/npm-package-release/master/assets/logo.png" alt="A package box with an upward release arrow" width="160">

# npm Package Release

[![npm](https://img.shields.io/npm/v/npm-package-release.svg)](https://www.npmjs.com/package/npm-package-release) [![Test](https://github.com/dblock/npm-package-release/actions/workflows/test.yml/badge.svg)](https://github.com/dblock/npm-package-release/actions/workflows/test.yml) [![Lint](https://github.com/dblock/npm-package-release/actions/workflows/lint.yml/badge.svg)](https://github.com/dblock/npm-package-release/actions/workflows/lint.yml) [![Package](https://github.com/dblock/npm-package-release/actions/workflows/package.yml/badge.svg)](https://github.com/dblock/npm-package-release/actions/workflows/package.yml) [![Coverage Status](https://coveralls.io/repos/github/dblock/npm-package-release/badge.svg?branch=master)](https://coveralls.io/github/dblock/npm-package-release?branch=master)

**Release your npm package from GitHub Actions without maintaining custom release scripts or storing an npm publish token.**

Implements [Releases as Code](https://code.dblock.org/2026/11/12/releases-as-code.html) for JavaScript packages: a GitHub Actions workflow tests and lints your package, publishes it to npm, optionally updates the changelog, creates a Git tag and GitHub Release, and prepares the next version. Workflows are composed from strongly typed classes. See also [ruby-gem-release](https://github.com/dblock/ruby-gem-release), [rust-crate-release](https://github.com/dblock/rust-crate-release), [nuget-package-release](https://github.com/dblock/nuget-package-release), [swift-package-release](https://github.com/dblock/swift-package-release), and the [shared conventions and feature map](https://github.com/dblock/releases-as-code).

## Installation

Requires Node.js 22.14+ and npm 11.5.1+; the release workflow defaults to Node.js 26 and npm 12.

```sh
npm install --save-dev --save-exact npm-package-release@0.7.0
```

The CLI is `npr`; do not install the unrelated npm package named `npr`.

## Usage

### 1. Configure Your Package

Create `npr.config.js` (`npr.config.mjs` in CommonJS projects, and set the workflow's `config` input to match):

```js
import { KeepAChangelog, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  changelog: new KeepAChangelog(),
});
```

Your package needs a numeric version, a GitHub `repository` URL, and a `CHANGELOG.md` with real notes under `## [Unreleased]`. `KeepAChangelog` is the default when omitted. To publish GitHub's generated pull request notes without a changelog file, use `changelog: new GitHubReleaseNotes()`; see [GitHub Release Notes](docs/changelogs.md#github-release-notes). By default, validation runs `npm test` and `npm run lint`.

### 2. Add the Release Workflow

Add `.github/workflows/release.yml` (see the [caller example](examples/release.yml)):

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

Merge it and the locked development dependency into your default branch. Always upgrade the package and the pinned workflow together. Branch rules must let the workflow push release commits and tags; see [Configure GitHub](docs/usage.md#4-configure-github).

### 3. Enable Trusted Publishing

The workflow publishes with an npm trusted publisher, so you need no npm token or `NODE_AUTH_TOKEN`. GitHub creates the `release` environment on the first run. A new publisher expires unless it publishes within [two days](https://docs.npmjs.com/trusted-publishers/), so do this when you are ready to release. npm prompts for 2FA in your terminal or browser.

For a **new npm package**, npm needs the name to exist first. `npr bootstrap` reserves it with an empty [`0.0.0` placeholder](docs/usage.md#3-reserve-the-package-name) and configures the publisher (`npr reserve` and `npr trust` run the steps separately):

```sh
npm exec --offline -- npr bootstrap --dry-run
npm login --registry=https://registry.npmjs.org
npm exec --offline -- npr bootstrap
```

Keep your first real version, such as `0.1.0`, unpublished in `package.json`; the workflow publishes it.

For an **existing npm package**, configure the publisher:

```sh
npm exec --offline -- npr trust --dry-run
npm login --registry=https://registry.npmjs.org
npm exec --offline -- npr trust
```

Check that `npm trust list` shows your repository, `release.yml`, environment `release`, and direct publishing. Alternatively, on the [npm website](https://www.npmjs.com) open your package's **Settings → Trusted publishing** and add a **GitHub Actions** publisher:

| Field | Value |
| --- | --- |
| Organization or user | Your GitHub owner. |
| Repository | Your package's repository, not this tool's repository. |
| Workflow filename | `release.yml`, the caller filename only. |
| Environment name | `release`. |
| Allowed actions | Direct `npm publish`, not stage-only. |

The npm publisher does not check branches. Optionally [restrict the release environment](docs/usage.md#restrict-the-release-environment) to your default branch.

### 4. Make a Release

Review your changes, run tests, and dispatch from your default branch:

```sh
gh workflow run release.yml
```

This publishes the checked-in version and prepares the next patch version; pass `-f version=0.2.0` to choose another version. Verify the run summary, the registry version and checksums, and the GitHub Release. Inspect [recovery artifacts](docs/recovery.md) before retrying a failed run.

For a new package, [deprecate the `0.0.0` placeholder](docs/usage.md#deprecate-the-placeholder) after the first release if `npr reserve` could not.

## Extending the Workflow

Add [lifecycle hooks](docs/hooks.md) to run your own steps between release stages, or compose [custom classes and services](docs/workflows.md). [Test a custom workflow](docs/testing.md) locally before releasing with it.

## Documentation

- [Detailed Usage](docs/usage.md): CLI, API, configuration, and defaults, including [Version References](docs/usage.md#version-references), [Releases Without a Registry](docs/usage.md#releases-without-a-registry) such as [Zip Archives](docs/usage.md#zip-archives), [GitHub Actions Releases](docs/usage.md#github-actions-releases) with optional [Floating Tags](docs/usage.md#floating-tags), and [Patch Branches](docs/usage.md#patch-branches).
- [Container Images](docs/usage.md#container-images): publish `docker save` or OCI layout release assets to `ghcr.io` and other registries.
- [Changelog Templates](docs/changelogs.md): contribution prompts and categories.
- [Semantic Releases](docs/semantic.md): opt-in Conventional Commits versioning and generated notes.
- [Lifecycle Hooks](docs/hooks.md) and the [Lifecycle Hook Example](examples/lifecycle-hooks/README.md): ordered stage extensions.
- [Updating Markdown Sections](docs/markdown.md): edit README sections during a release.
- [Composable Workflows](docs/workflows.md): custom classes and services.
- [Execution Providers and Contexts](docs/execution.md): lifecycle reporting.
- [Testing Custom Workflows](docs/testing.md): test a release configuration locally.
- [Recovery and Reconciliation](docs/recovery.md): retrying failed releases.
- [Upgrading](UPGRADING.md): migration steps between versions.

## Contributing

See [Contributing](CONTRIBUTING.md), [Design](DESIGN.md), [Releasing](RELEASING.md), [Upgrading](UPGRADING.md), [Agent Instructions](AGENTS.md), and the [Changelog](CHANGELOG.md).

## License

Distributed under the [MIT License](LICENSE).
