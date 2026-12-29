# Semantic Releases

A semantic release picks the next version from Conventional Commits since the last release tag and generates the release notes.

## Opt In

Export a `SemanticReleaseWorkflow` from `npr.config.js`:

```js
import { SemanticReleaseWorkflow } from "npm-package-release";

export default new SemanticReleaseWorkflow();
```

The CLI and Actions workflow use it with no new commands or flags; set up publishing as in [Detailed Usage](usage.md#new-project-setup). It analyzes commits before editing files, writes the notes to `CHANGELOG.md`, then runs the usual release steps. Other `ReleaseWorkflow` options remain available, except `branches` and `distTag`: semantic releases run only from the default branch.

## Version Selection

The baseline is the highest `vX.Y.Z` tag, annotated or not, that [belongs to the branch](usage.md#tag-only-releases); prerelease tags are ignored. The checkout must not be shallow. Tags that only the remote has count too, and a tag is not taken as proof of publication.

| Commits Since the Baseline | Release |
| --- | --- |
| Header `!`, `BREAKING CHANGE:`, or `BREAKING-CHANGE:` | Major, including `0.x` to `1.0.0`. |
| `feat` | Minor. |
| `fix`, `perf`, or an uncancelled revert | Patch. |
| Anything else | None on its own. |

| Situation | Behavior |
| --- | --- |
| No prior release tag | The first release is `1.0.0`; [replace the selector](#replace-services) to change it. |
| No eligible commits | Fails before editing files or publishing. |
| `--release-version X.Y.Z` | Overrides selection, even for ineligible history, but must exceed the baseline. |
| Next-development commit | Off by default; enable with `development: new PatchDevelopment()`. |

Headers use `type(scope): subject` or `type(scope)!: subject`; the scope is optional. Breaking-change footers may span several lines and are included in the notes.

A revert with `This reverts commit SHA.` cancels its original when both are in the analyzed range, and reverting that revert restores the original. Reverting a commit from before the baseline is a patch. Ambiguous abbreviated SHAs fail.

## Tag-Only Releases

With `branchUpdates: "none"`, a semantic release pushes only its [tag](usage.md#tag-only-releases). It still chooses its version from the commits since the last release, and the branch does not get the generated changelog section. Running it again from the same commit without a version finishes the release already made from that commit.

With [`tagUpdates: "none"`](usage.md#tag-the-source-commit) too, set `changelog: null`, because the release cannot write its notes to a file.

## Releases Through Pull Requests

With `branchUpdates: "pull-request"`, a semantic release brings its version and changelog to the branch with a [pull request](usage.md#releases-through-pull-requests). The commits of these pull requests are left out of the notes and the next version. npr knows them by their subjects, so keep the title `Release X.Y.Z` when you squash. To finish a release after the branch moved, give its version.

## Release Notes

Generated notes group changes under Breaking Changes, Features, Bug Fixes, Performance Improvements, and Other Changes, with escaped Markdown and short commit SHAs. Cancelled revert pairs are omitted. An explicit `--release-version` with no remaining changes gets a short fallback note. Replacing the analyzer does not change how notes are grouped.

## Generated Changelog Files

`GeneratedChangelog` inserts a dated `## X.Y.Z (YYYY/MM/DD)` section before the first level-two heading and creates `# Changelog` when the file is missing. The title, preamble, older sections, and LF/CRLF line endings are preserved; headings in fenced or quoted examples are ignored.

- Notes must have meaningful content, not only headings, comments, definitions, or separators. Invalid notes never change the file.
- An existing section for the same version is reused unchanged if its notes match (ignoring surrounding whitespace and CRLF). Different notes or duplicate headings fail before writing.
- No Next placeholder is added, even with a development policy, and older sections are left as they are.

Use `new GeneratedChangelog(decision, path = "CHANGELOG.md")` in custom compositions; relative paths resolve against the invocation directory. To keep notes only in the GitHub Release, supply a custom `Changelog` class that returns the decision's notes without writing a file. With `changelog: null`, the release notes are the single line `Release X.Y.Z.`. Any custom `Changelog` must return the generated notes or preparation fails.

## Replace Services

```js
import {
  PatchDevelopment, SemanticReleaseWorkflow, ConventionalCommits, SemanticVersionSelector,
} from "npm-package-release";

class ProjectAnalyzer extends ConventionalCommits {
  constructor() {
    super([
      { type: "docs", scope: "public*", release: "patch" },
      { scope: "internal", breaking: true, release: false },
    ]);
  }
}

export default new SemanticReleaseWorkflow({
  development: new PatchDevelopment(),
  analyzer: new ProjectAnalyzer(),
  selector: new SemanticVersionSelector("0.1.0"),
});
```

`ConventionalCommits` rules:

- Match optional `type`, `scope`, and `subject` patterns, where only `*` and `?` are wildcards, and optional `breaking` and `revert` booleans. Every field given must match.
- Matching rules replace the default classification for that commit, and the highest matching `release` wins; `false` contributes none. Commits that match no rule use the defaults.
- Rules cannot restore changes cancelled by a revert.

| Option | Interface | Default |
| --- | --- | --- |
| `history` | `SemanticHistory` | `GitHistory` |
| `analyzer` | `CommitAnalyzer` | `ConventionalCommits` |
| `selector` | `SemanticVersionPolicy` | `SemanticVersionSelector` |
| `notes` | `SemanticNotes` | `GeneratedReleaseNotes` |

Any structurally compatible class works; inheritance is optional. History returns `SemanticHistoryData` (an optional baseline and readonly `SemanticCommit` records), the analyzer returns a `ReleaseType` or `null`, the selector receives a `SemanticSelection`, and the notes generator receives commits. A custom history handles its own per-invocation scoping. The ordinary `VersionPolicy` cannot change the selected version.

To analyze without releasing, `new SemanticRelease(services).analyze(head, explicitVersion?)` returns an immutable `SemanticDecision`, even when nothing is releasable.

For custom step composition, run `AnalyzeSemanticRelease`, `InitializeSemanticRelease`, `PrepareRelease`, and `ValidateSemanticDecision`, then the usual validation, commit, and build steps. `AnalyzedReleaseOptions` carries the decision into initialization, which the type declarations require. Custom steps and services are responsible for any guarantees they bypass; see [Composable Workflows](workflows.md).

## Analysis in Actions

In Actions, publication reuses the analysis made during preparation. It is kept in a private runner-temporary file for that run only, since it contains full commit messages. A new dispatch analyzes its current checkout, and downloaded artifacts never restore an analysis.

## Next Development

With the default `development: null`, the manifest stays at the released version, verification follows hosting, `nextVersion` and `nextCommit` are absent, and the final diagnostic phase is `hosted`. A `next` hook is rejected because it would never run. With a policy such as `new PatchDevelopment()`, the usual next-version edits, validation, commit, push, and reconciliation run, and the generated changelog is not changed.

See [Recovery and Reconciliation](recovery.md) for artifacts and recovery limits. [Workspaces](usage.md#several-packages), prerelease versions, and alternate registries or hosts are not supported; `prereleaseDistTag` and an explicit prerelease version fail.
