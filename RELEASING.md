# Releasing

This guide covers releasing `npm-package-release` itself. To release your own package, follow [README](README.md#usage) and [Detailed Usage](docs/usage.md#new-project-setup).

Publishing requires explicit authorization, and so do staging or rejecting packages, registry tag changes, credentials, tags and GitHub Releases, publisher setup, protection changes, and release dispatch; this guide grants none of them. Never overwrite a published version, never move a release tag, and never put tokens, passwords, recovery codes, or authentication links in a PR or chat.

## Version and Validation

1. Check actual registry status before choosing the version; an authentication or network failure is not proof that a version is available. Never republish an existing version.
2. Keep `package.json`, `package-lock.json`, and `CHANGELOG.md` synchronized using the version policy in [AGENTS.md](AGENTS.md).
3. Run `npm ci`, `npm run test:coverage`, and `npm run lint`.
4. Build the archive with `npm pack --json`, which compiles TypeScript, and inspect the compiled JavaScript, declarations, file list, and package metadata.
5. Install and exercise that exact artifact with strict engines: `PACKAGE_ARCHIVE=/absolute/path/package.tgz npm run test:package`.

Keep the archive and its checksums through publication and verification; never rebuild between validation and publication.

## Repository Release Configuration

The root [release configuration](https://github.com/dblock/npm-package-release/blob/master/npr.config.js) is repository maintenance code, not a consumer default. It exports a numeric `ReleaseWorkflow` with `IntrideaChangelog` for this repository's existing notes, and a `HookValidator` that runs tests and lint before publication and for the next development iteration. Its artifact check runs a class-based workflow through the installed SDK and checks `npr --version`; both must report the archive's version, not the checkout's original or next version.

During next-development preparation it updates this package's installation, action, and reusable-workflow pins in README and `docs/**/*.md` to the version just released. Other packages, prerelease references, examples, and non-Markdown files are untouched, and line endings are preserved.

Build before invoking the checkout's CLI with `node bin/npr.js`. `release` and `prepare` are not previews: both edit files and create local commits and tags, and `release` also publishes and pushes.

## Automated Self-release

1. Confirm that the [Trusted Publishing setup](#trusted-publishing-setup) is in place and that the version in `package.json` is unpublished. Never dispatch an already published version.
2. Obtain explicit release authorization.
3. Dispatch **Release This Library** from `master`. The optional `version` and `timezone` (UTC) inputs are forwarded to the release.

   ```sh
   gh workflow run self-release.yml --ref master --repo dblock/npm-package-release
   ```

4. Check the run summary, the registry version and checksums, the `vVERSION` tag, the GitHub Release, and the next-development commit on `master`.

`self-release.yml` calls the local `./.github/workflows/release.yml` with `build-command: npm run build` and grants its permissions. `release.yml` owns the manual-dispatch guard, the `release` environment, concurrency, Git identity, artifact uploads, and publication. It installs Node.js 26, npm 12, and dependencies, builds the checkout, and runs its own CLI through `npm exec --offline -- npr` with the root `npr.config.js`, never a previously published copy. The CLI refuses any branch but `master`, because the root configuration lists no `branches`. Consumers leave `build-command` empty.

The run then:

1. Prepares: validates tests, lint, and the installed archive, then uploads recovery artifacts, including hidden files. Publication requires a successful upload.
2. Releases: repeats preparation from the captured source, date, and version, requires an identical archive, and publishes it.
3. Atomically pushes the release commit and tag and verifies the remote refs.
4. Creates the GitHub Release.
5. Validates and pushes the next development iteration.
6. Verifies the explicit published version against the retained archive.

A final artifact upload runs even after failure. Both uploads are kept for 30 days; copy them elsewhere before then when investigating an incomplete release. Local tests run the same install, build, prepare, release, and verify commands against an isolated SDK checkout and Git remote with simulated registry and hosting; they do not prove live OIDC, provenance, or Actions uploads.

## Trusted Publishing Setup

Setup was authorized on November 11, 2026. The GitHub environment and default-branch rules were read back through the API, and a maintainer CLI read-back matched the npm fields below. The first OIDC publication, [`0.1.1`](https://www.npmjs.com/package/npm-package-release/v/0.1.1) in [run 43103743175](https://github.com/dblock/npm-package-release/actions/runs/43103743175), validated the publisher: registry metadata identifies it and includes provenance.

| Setting | Configured Value |
| --- | --- |
| npm package | `npm-package-release` |
| GitHub owner/repository | `dblock/npm-package-release` |
| Calling workflow filename | `self-release.yml` |
| Environment | `release` |
| Direct `npm publish` | Enabled |
| Deployment branch policy | Only branch `master`, no tag policies |
| Default-branch ruleset | `Protect Default Branch` (`26827237`), active force-push/deletion protections, no bypass actors, no PR requirement |

- npm checks the caller filename `self-release.yml`, not the called `release.yml`.
- No npm publishing secrets are stored. Do not use `NODE_AUTH_TOKEN` or long-lived npm tokens; Trusted Publishing supplies provenance automatically.
- `self-release.yml` requests `actions: read`, `contents: write`, and `id-token: write`, and `release.yml` uses them; repository-default workflow permissions stay read-only. It does not set `attestations`. The release runs on a GitHub-hosted runner.
- The PR requirement was removed from the ruleset so the release can push to `master`. Any writer can therefore fast-forward `master`, but ordinary development still requires PRs. Setup does not authorize dispatch, publication, or tags.

To inspect the npm settings, use npm 11.15 or later (Node.js 26 and npm 12) and complete the browser 2FA prompt yourself:

```sh
npm trust list npm-package-release --json --registry=https://registry.npmjs.org
```

If `trust` is unknown, your npm is too old: activate the development tooling or use the package settings on the npm website. Do not add npm to this package's dependencies.

A recreated publisher must complete a successful publication within two days under the [current npm policy](https://docs.npmjs.com/trusted-publishers/), or it expires and needs new setup authorization. Saved settings do not prove OIDC works; only a successful Actions publication does.

## Verification and Recovery

Registry visibility can lag publication. The release retries only missing-version responses, with bounded waits, after creating the GitHub Release and preparing the next version. On timeout it reports that the release could not be verified, without republishing. Authentication, network, malformed metadata, version, and integrity errors fail. The advanced manifest or HEAD is never the released identity.

To recover a failed self-release:

1. Download `npm-release-prepared-<run-id>-<run-attempt>` and keep the separate `npm-release-<run-id>-<run-attempt>` diagnostics.
2. Inspect registry state, remote commits and tags, GitHub Releases, and the retained archives, checksums, and recovery metadata. A fresh dispatch is not an automatic resumption.
3. Verify without publishing or changing Git with `node bin/npr.js verify --artifacts /absolute/path/to/downloaded-artifacts`.
4. With explicit recovery authorization, reconstruct the intended checkout and inputs, run `npm ci` and `npm run build`, and rerun only the affected operations.

A matching existing publication is reused; conflicting trees, archives, or refs fail. Nothing imports a downloaded bundle or rewinds development history. See [Recovery and Reconciliation](docs/recovery.md).

## Manual Publication Alternative

Use this only if automation is unavailable, and only with the authorizations named in each step.

1. With release authorization, open a release-metadata PR: select an unpublished version, synchronize the manifest and lockfile, date the changelog heading, and remove the placeholder. After merging, record the clean `master` commit and save the reviewed notes with the archive.
2. Build and validate the exact archive as in [Version and Validation](#version-and-validation).
3. With publication approval, authenticate interactively on a maintainer machine and run `npm publish /absolute/path/package.tgz --access public --ignore-scripts`. Verify the explicit name and version, SHA-512 integrity, and SHA-1 against the retained pack metadata.
4. With tag and release approval, create the tag at the recorded commit and a GitHub Release with the same notes and archive. Inspect existing outputs rather than moving tags, replacing assets, or republishing.
5. After registry confirmation, open a follow-up PR for the next development version, changelog, and documentation pins.

## First Release

[`0.1.0`](https://www.npmjs.com/package/npm-package-release/v/0.1.0) was published once, by manual approval of an npm stage on November 11, 2026; do not repeat this process. The [`v0.1.0` tag and GitHub Release](https://github.com/dblock/npm-package-release/releases/tag/v0.1.0) point to source commit `86e51cb4a5f1177caa0e9630a335cbe52b5add9f`. Stage `5f66f54b-f3dd-485b-af59-8dace067b438` (tag `bootstrap`) had SHA-1 `02712fde2ef814f7410596cf86d9772176586723` and integrity `sha512-2C8QBLeCCAlOPV/6PjbIfFZBXl0K5baxfu0Swuxo1e0MOH0dAqwOAOZXBwcCjVpK4260cALwl+LZR6Vp8tvXWA==`; the registry and GitHub Release archives match it byte for byte. Its bundled undated changelog and bootstrap documentation were accepted unchanged.

For reference, the process authenticated with npm 2FA, staged the retained archive, reviewed and approved the stage, then promoted `latest` from the placeholder:

```sh
node --version
npm --version
npm login --registry=https://registry.npmjs.org
npm whoami --registry=https://registry.npmjs.org
bootstrap_dir="$(mktemp -d "${TMPDIR:-/tmp}/npr-bootstrap.XXXXXX")"
npm pack --json --pack-destination "$bootstrap_dir" > "$bootstrap_dir/pack.json"
PACKAGE_ARCHIVE="$bootstrap_dir/npm-package-release-0.1.0.tgz" npm run test:package
npm stage publish /absolute/path/npm-package-release-0.1.0.tgz --tag bootstrap --access public --ignore-scripts --registry=https://registry.npmjs.org
npm stage list npm-package-release --json --registry=https://registry.npmjs.org
npm stage view 5f66f54b-f3dd-485b-af59-8dace067b438 --json --registry=https://registry.npmjs.org
review_dir="$(mktemp -d "${TMPDIR:-/tmp}/npr-stage-review.XXXXXX")"
(cd "$review_dir" && npm stage download 5f66f54b-f3dd-485b-af59-8dace067b438 --registry=https://registry.npmjs.org)
npm stage approve 5f66f54b-f3dd-485b-af59-8dace067b438 --registry=https://registry.npmjs.org
npm view npm-package-release@0.1.0 --json --registry=https://registry.npmjs.org
npm dist-tag add npm-package-release@0.1.0 latest --registry=https://registry.npmjs.org
npm view npm-package-release dist-tags --json --registry=https://registry.npmjs.org
```

Lessons that still apply: a stage's tag is immutable, so approval publishes under that tag and `latest` needs a separate update; a pending stage blocks direct publication of the same version; never stage or approve again after an ambiguous result without inspecting registry state; and do not unpublish placeholders, since [removing all published versions](https://docs.npmjs.com/policies/unpublish/) triggers a 24-hour publication block.
