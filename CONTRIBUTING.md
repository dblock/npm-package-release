# Contributing

Read [DESIGN.md](DESIGN.md) for scope and release invariants and [Detailed Usage](docs/usage.md) for the CLI, API, and recovery.

## Setup and Validation

Develop with Node.js 26 and npm 12. Consumers support Node.js 22.14+, 24, and 26+; lint tools and the latest npm need more than the package runtime. Verify current stable versions and compatibility when updating tools. Install with `npm ci` and commit `package-lock.json`.

| Command | Purpose |
| --- | --- |
| `npm run build` | Compile strict TypeScript from `src/` into ignored `dist/`. Run it before invoking individual test files or `node bin/npr.js`; `npm test`, `npm pack`, and package validation build automatically. |
| `npm test` | Run unit and release tests against the compiled code. |
| `npm run lint` | Check runtime types, contract fixtures, TypeScript, JavaScript, YAML, Markdown and its embedded JavaScript, spelling, one-line paragraphs, and title-case headings and workflow/job/step names. |
| `npm run test:coverage` | Write text and LCOV coverage to `coverage/`. |
| `npm run test:package` | Run `npm pack`, inspect the archive, and install that exact artifact into an isolated strict-engine consumer. |
| `actionlint .github/workflows/*.yml examples/*.yml` | Validate workflow syntax when changing workflow interfaces. |

Run `npm test` and `npm run lint` before every push, including PR updates. Also run `npm run test:package` before committing or pushing packaging or public-entry changes. Final checks run just before committing cover the push if the tested revision does not change.

To test a retained artifact without repacking, use `PACKAGE_ARCHIVE=/absolute/path/package.tgz npm run test:package`. Unset and empty `PACKAGE_ARCHIVE` both build once in an owned temporary directory, and tests never remove a caller-provided archive. Check both cases with `npm run test:package` and `PACKAGE_ARCHIVE='' npm run test:package`.

TypeScript stays at 6.0.3, the newest release the typescript-eslint peer range (`<6.1.0`) supports; TypeScript 7 waits for parser support. Node type definitions target the Node.js 22 consumer floor. Keep reviewed vocabulary in `.spellcheck.txt` and fix real spelling mistakes.

## Local Check Claims

[already-tested](https://github.com/dblock/already-tested) lets the Lint and Package PR checks skip work that already ran locally. A verified claim in the PR description skips the job's setup, install, and check steps; missing or stale claims run them normally, and editing the description reruns verification. `master` pushes, the Test workflow, and release workflows never use claims.

1. Install the same CLI version as the Actions gate. On Windows, use the [Windows installer](https://github.com/dblock/already-tested/releases/download/v0.5.0/install.ps1) with `-Version v0.5.0`. Update the CLI and Action versions together.

   ```sh
   curl -fsSL https://github.com/dblock/already-tested/releases/download/v0.5.0/install.sh | sh -s -- --version v0.5.0
   export PATH="$HOME/.local/bin:$PATH"
   already-tested --version
   ```

2. Run the complete check for one CI environment, matching its OS version, CPU architecture, Node/npm versions, and setup. IDs include the actual `runner.arch`; update the example architecture if the runner changes.

   | Workflow | Check ID | Complete Local Check |
   | --- | --- | --- |
   | `.github/workflows/lint.yml` | `lint-ubuntu-latest-X64-node-26` | `npm run lint` with the workflow's Node 26 setup. |
   | `.github/workflows/package.yml` | `package-ubuntu-latest-X64-node-22.14.0-npm-11` or `package-ubuntu-latest-X64-node-26-npm-12` | The entire Package job: dependency setup, selected Node/npm, unset and empty `PACKAGE_ARCHIVE` runs, and `npm pack` with validation of that retained archive. |

3. Commit all tested inputs, leaving the tracked tree clean, and generate the claim. For example, after reproducing the Lint job on Ubuntu X64 with Node 26:

   ```sh
   already-tested claim \
     --workflow .github/workflows/lint.yml \
     --check lint-ubuntu-latest-X64-node-26 \
     --command 'npm run lint' \
     --environment '<actual matching Ubuntu, X64, Node and npm versions>'
   ```

4. Paste the entire expandable output into the PR description without changing its hidden claim. After tracked source or workflow edits, retest, commit, and replace it.

A macOS run cannot justify Linux or Windows claims, and a single `npm run test:package` does not justify the whole Package job. Never use blanket claims or file filters, or claim an environment you did not test. Claims bind all tracked files and the executing workflow but do not prove execution: anyone who can edit the PR description can forge one.

## Tests

| Path | Contents |
| --- | --- |
| `test/` | Focused unit and release tests. |
| `test/types/` | Compile-time contract checks with `@ts-expect-error` assertions. |
| `test/integration/` | Packed-consumer tests that install the real archive. |
| `test/helpers/` | Shared CLI assertions and real release fixtures. |
| `examples/lifecycle-hooks/` | The shared lifecycle example, run with `node --test examples/lifecycle-hooks/release.test.js`. |

Release fixtures run real Git remotes, npm test and lint, archive construction, and strict-engine consumer installs, intercepting only registry lookup and publication and GitHub Release creation. On Unix, the packed consumer also runs the actual release command from each YAML interface with isolated npm and GitHub shims; Windows runs the unit and API consumers only. Simulations do not prove live OIDC or artifact uploads, so never dispatch a publishing workflow to test.

When adding tests:

- Keep `@ts-expect-error` assertions meaningful: they must fail when the expected type error disappears. The installed tarball compiles a consumer against published declarations without development-only ambient types.
- Reuse the installed composed-release fixture for provider checks instead of adding full-release runs.
- Never capture credentials or entire event payloads in execution metadata, and keep failure observers from masking the original exception.
- A failure before the release commit restores only the files that preparation edited, never deleting new files; do not add publication retries.
- Recovery tests reconcile current-checkout operations without reading saved workflow state. Test matching and conflicting reruns, fresh checkouts of the intended release, ambiguous acceptance, and failed pushes.
- Test hook order and retries, semantic tags (reachable and annotated), reverts, overrides and source binding, and provider initialization failures.
- Isolate GitHub environments and job summaries in simulations.
- Self-release fixtures copy the root `npr.config.js` unchanged and release a version different from the source manifest. Compare release documentation with its captured source, not a hardcoded pin, so tests still pass after next-development hooks update pins. A broken SDK archive must fail before publication or tagging.
- On Unix, the self-release workflow fixture starts without `dist/`, follows `self-release.yml` into the local reusable workflow, and runs its real install, build, prepare, and release commands with a fresh npm cache, catching offline lookup flags leaking into nested installs. Preserve its prepublication upload boundary and identical-archive checks. Real dispatch needs separately authorized setup; see [RELEASING.md](RELEASING.md#trusted-publishing-setup).
- The `npm-package-release/testing` entry point is public package code, not an import of private fixtures; see [Testing Custom Workflows](docs/testing.md).

Aim for near-full line and branch coverage of runtime code through meaningful behavior tests, including subprocesses and error paths, and report gaps rather than hiding code. Coverage includes the root release configuration and maps compiled code back to TypeScript. It excludes only `dist/contracts.js`, which has no executable code.

The `Test`, `Lint`, and `Package` workflows stay separate. Test runs through [testlanes](https://github.com/dblock/testlanes): Node 22.14.0, 24, and 26 on Ubuntu and Node 26 on Windows and macOS, in one shard on each Ubuntu environment and four on Windows and macOS. Shards install with Node 26 and test with the environment's Node. The Ubuntu Node 26 shard collects c8 coverage, which the Upload Coverage job sends to Coveralls. A new push to a pull request cancels its earlier Test, Lint, and Package runs, and editing its description does the same for Lint and Package; `master` pushes and release workflows are never cancelled. The Package job runs its three validations at once, each in a copy of the checkout. Update the testlanes development dependency and reusable workflow tag together. Use explicit `matrix.entry` lists of compact inline objects, not `include`/`exclude` or Cartesian axes. JavaScript Danger checks are not configured.

## Pull Requests

- Branch from `master` as `<login>/<topic>`, for example `git switch -c dblock/<topic> master`, and open a PR. Ordinary development never commits or pushes directly to `master`.
- Prefer one coherent commit per PR; independently reviewable changes may use several. Merge with a rebase merge, never a squash or merge commit.
- You may amend or squash your own PR commits: record the remote tip, reconcile remote changes, validate, then push with `git push --force-with-lease=refs/heads/<branch>:<recorded-sha> origin HEAD:<branch>`. Never rewrite another contributor's work or force-push `master`.
- Update affected documentation. Add changelog entries for features, improvements, and fixes, but not minor typos, at the end of the Next section above the `- Your contribution here.` placeholder: `- [#123](https://github.com/dblock/npm-package-release/pull/123): Description - [@author](https://github.com/author).` Predict the PR number before opening and correct it immediately if needed.
- Include the co-author trailer that your tool specifies in AI-assisted commits, and disclose AI authorship on behalf of `@dblock` in AI-authored PRs and comments.
- Use closing issue references instead of closing issues manually.

See [RELEASING.md](RELEASING.md) for publication, including the release automation that pushes to `master`, and [AGENTS.md](AGENTS.md#documentation-and-versions) for the version policy. Merging, publishing, tags, releases, and credentials each require explicit authorization.
