<img src="https://raw.githubusercontent.com/dblock/npm-package-release/master/assets/logo.png" alt="A package box with an upward release arrow" width="160">

# npm Package Release

[![npm](https://img.shields.io/npm/v/npm-package-release.svg)](https://www.npmjs.com/package/npm-package-release) [![Test](https://github.com/dblock/npm-package-release/actions/workflows/test.yml/badge.svg)](https://github.com/dblock/npm-package-release/actions/workflows/test.yml) [![Lint](https://github.com/dblock/npm-package-release/actions/workflows/lint.yml/badge.svg)](https://github.com/dblock/npm-package-release/actions/workflows/lint.yml) [![Package](https://github.com/dblock/npm-package-release/actions/workflows/package.yml/badge.svg)](https://github.com/dblock/npm-package-release/actions/workflows/package.yml) [![Coverage Status](https://coveralls.io/repos/github/dblock/npm-package-release/badge.svg?branch=master)](https://coveralls.io/github/dblock/npm-package-release?branch=master)

**Release your npm package from GitHub Actions without maintaining custom release scripts or storing an npm publish token.**

Implements [Releases as Code](https://code.dblock.org/2026/11/12/releases-as-code.html) for JavaScript packages: a GitHub Actions workflow tests and lints your package, publishes it to npm, optionally updates the changelog, creates a Git tag and GitHub Release, and prepares the next version. Workflows are composed from strongly typed classes. See also [ruby-gem-release](https://github.com/dblock/ruby-gem-release), [rust-crate-release](https://github.com/dblock/rust-crate-release), [nuget-package-release](https://github.com/dblock/nuget-package-release), [swift-package-release](https://github.com/dblock/swift-package-release), and the [shared conventions and feature map](https://github.com/dblock/releases-as-code).

## Installation

Requires Node.js 22.14+ and npm 11.5.1+; the release workflow defaults to Node.js 26 and npm 12.

```sh
npm install --save-dev --save-exact npm-package-release@0.8.0
```

The CLI is `npr`; do not install the unrelated npm package named `npr`.

## Usage

### 1. Configure Your Package

Create `npr.config.js`:

```js
import { KeepAChangelog, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  changelog: new KeepAChangelog(),
});
```

Your package needs a numeric version, a GitHub `repository` URL, and a `CHANGELOG.md` with notes under `## [Unreleased]`. A release runs `npm test` and `npm run lint` first. CommonJS projects use `npr.config.mjs` and set the workflow's `config` input to match. To use GitHub's pull request notes instead of a changelog file, see [GitHub Release Notes](docs/changelogs.md#github-release-notes).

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
    uses: dblock/npm-package-release/.github/workflows/release.yml@v0.8.0
    with:
      version: ${{ inputs.version }}
```

Merge it and the locked development dependency into your default branch. Always upgrade the package and the pinned workflow together. Branch rules must let the workflow push release commits and tags, unless you release [through a pull request](docs/usage.md#releases-through-pull-requests) or with [only a tag](docs/usage.md#tag-only-releases); see [Configure GitHub](docs/usage.md#4-configure-github).

### 3. Enable Trusted Publishing

The workflow publishes with an npm trusted publisher, so you need no npm token or `NODE_AUTH_TOKEN`. A new publisher expires unless it publishes within [two days](https://docs.npmjs.com/trusted-publishers/), so do this when you are ready to release. npm prompts for 2FA.

For a **new npm package**, this reserves the name with an empty [`0.0.0` placeholder](docs/usage.md#3-reserve-the-package-name) and configures the publisher. Keep your first real version, such as `0.1.0`, unpublished in `package.json`; the workflow publishes it.

```sh
npm exec --offline -- npr bootstrap --dry-run
npm login --registry=https://registry.npmjs.org
npm exec --offline -- npr bootstrap
```

For an **existing npm package**, configure the publisher:

```sh
npm exec --offline -- npr trust --dry-run
npm login --registry=https://registry.npmjs.org
npm exec --offline -- npr trust
```

To check the saved publisher, change its defaults, or add it on the npm website, see [Configure Trusted Publishing](docs/usage.md#5-configure-trusted-publishing). The npm publisher does not check branches, so consider [restricting the release environment](docs/usage.md#restrict-the-release-environment) to your default branch.

### 4. Make a Release

Merge your release notes and dispatch from your default branch:

```sh
gh workflow run release.yml
```

This publishes the checked-in version and prepares the next patch version; pass `-f version=0.2.0` to choose another version. Check the run summary, the registry version and checksums, and the GitHub Release. Read [Recovery](docs/recovery.md) before retrying a failed run.

For a new package, [deprecate the `0.0.0` placeholder](docs/usage.md#deprecate-the-placeholder) after the first release if `npr reserve` could not.

## Features

- [Trusted Publishing](docs/usage.md#5-configure-trusted-publishing) publishes to npm without a stored token, and [`npr bootstrap`](docs/usage.md#new-project-setup) sets up a new package.
- [Changelogs](docs/changelogs.md) in Keep a Changelog or Intridea format become the notes of the release. You can use [GitHub's generated notes](docs/changelogs.md#github-release-notes) instead.
- [Dry Runs](docs/usage.md#dry-run) build and check a release without publishing it. From 0.9.0, a tag-only release or a channel build can [release the commit](docs/usage.md#release-an-earlier-commit) that a dry run checked.
- [Release Approval](docs/usage.md#require-approval-for-a-release) waits for a reviewer. From 0.9.0, it can hold releases but not dry runs.
- [Recovery](docs/recovery.md) continues a failed release without publishing twice.
- [Several Packages per Release](docs/usage.md#several-packages) share one version. A release can also [combine projects](docs/usage.md#several-projects), such as a GitHub Action and an npm package.
- [Version and Release References](docs/usage.md#version-references) keep the version in other files current.
- [Markdown Section Editing](docs/markdown.md) changes one section of a file from a hook.
- [Next Development Version](docs/workflows.md#replace-services) is set after a release, or turned off.
- [Releases Through Tags and Pull Requests](docs/usage.md#releases-through-pull-requests) do not push to the release branch. From 0.9.0, a release can open a pull request with its version and changelog, or push [only its tag](docs/usage.md#tag-only-releases), also on [the source commit itself](docs/usage.md#tag-the-source-commit).
- [Floating Tags](docs/usage.md#floating-tags), such as `v1` and `v1.2`, follow the latest release.
- [Semantic Releases](docs/semantic.md) choose versions from commit messages.
- [Maintenance Branches](docs/usage.md#patch-branches) release patches of older versions.
- [Prerelease Versions](docs/usage.md#prerelease-versions), such as `1.2.0-rc.1`, are marked as prereleases.
- [Prerelease Channels](docs/usage.md#pre-release-channels) release a build after each passing CI run.
- [GitHub-Only Releases](docs/usage.md#releases-without-a-registry) skip npm. They can ship [zip archives](docs/usage.md#zip-archives), such as browser extensions, and [JavaScript GitHub Actions](docs/usage.md#github-actions-releases).
- [Release Assets](docs/usage.md#release-assets), such as binaries or installers, are attached to the GitHub Release.
- [Files Built Elsewhere](docs/usage.md#download-files-built-elsewhere), in other jobs, in earlier releases or on the web, become part of a release.
- [Archive Checks](docs/usage.md#package-contents) compare the files in the npm package with Git before it is published.
- [Container Images](docs/usage.md#container-images) publish to registries with a stable release.
- [Build Provenance](docs/usage.md#build-provenance-attestations) can be signed for packages and release files and, from 0.9.0, container images.
- [SBOMs](docs/usage.md#sbom) list what is in a release. From 0.9.0, npr attaches one to the GitHub Release. It [generates one](docs/usage.md#generate-an-sbom) for npm packages, release assets and [container images](docs/usage.md#images-in-a-generated-sbom), also with [lists of your own](docs/usage.md#include-your-own-files), or [uses yours](docs/usage.md#publish-your-own-sbom). npr can [sign the SBOM](docs/usage.md#sbom-attestations) for every published file and image.
- [Verification](docs/recovery.md#verify) checks a published release. From 0.9.0, it can also check the signatures of its [build provenance](docs/usage.md#build-provenance-attestations) and [SBOM](docs/usage.md#sbom-attestations), including those made by the reusable workflow.
- [Hooks](docs/hooks.md) and [Project Commands](docs/usage.md#success-and-failure-commands) run your code between release stages, or after a release succeeds or fails. [Custom classes and services](docs/workflows.md) replace or reorder the stages.
- [Testing a Release](docs/testing.md) runs your release configuration against a temporary repository, with local publication. Use it before you release with a custom workflow.
- [Pinned Runners and Containers](docs/usage.md#run-on-a-pinned-runner-or-container) replace the default runner.
- [Custom Jobs](docs/usage.md#composite-action) use the composite action in your own workflow.

## Documentation

- [Detailed Usage](docs/usage.md): setup, CLI, API, configuration, and defaults, including [Version References](docs/usage.md#version-references), [Releases Without a Registry](docs/usage.md#releases-without-a-registry), [Zip Archives](docs/usage.md#zip-archives), [GitHub Actions Releases](docs/usage.md#github-actions-releases), [Floating Tags](docs/usage.md#floating-tags), [Patch Branches](docs/usage.md#patch-branches), and [Container Images](docs/usage.md#container-images).
- SBOMs: [configure or generate one](docs/usage.md#sbom), [sign it](docs/usage.md#sbom-attestations), and [verify it](docs/usage.md#sbom-attestations).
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
