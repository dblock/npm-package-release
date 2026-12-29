# Changelog Templates

Pass a changelog class instance to `ReleaseWorkflow`. The path defaults to `CHANGELOG.md`, relative to the release invocation directory. To publish [GitHub Release Notes](#github-release-notes) instead of maintaining a file, use `GitHubReleaseNotes`.

Both classes preserve heading depth, surrounding text, history, Unicode, and LF/CRLF line endings. Headings inside code, quotes, and HTML examples are ignored. Empty notes fail before writing.

## Keep a Changelog

`new KeepAChangelog()` keeps existing categories and adds an empty `## [Unreleased]` section for the next version. A release becomes `## [0.1.0] - YYYY-MM-DD`. If there is an `[Unreleased]:` comparison link, such as `https://github.com/owner/repo/compare/v0.0.1...master`, it is updated; it must be a `VERSION...BRANCH` comparison URL. Optionally add a contribution prompt and categories to restore:

```js
import { KeepAChangelog, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  changelog: new KeepAChangelog("CHANGELOG.md", {
    placeholder: "* Your contribution here.",
    sections: ["Added", "Changed", "Deprecated", "Removed", "Fixed", "Security"],
  }),
});
```

| Option | Default | Rules |
| --- | --- | --- |
| `placeholder` | None. | A single nonempty line. |
| `sections` | `[]` | Unique nonempty lines; headings one level below the release heading, at most level six. Copied at construction. |

When either option is set:

- Releasing removes the prompts and empty category headings, keeping real notes, code examples, history, and comparison links. Notes with only prompts fail.
- Preparing the next version restores the categories in order, each with the prompt when configured. An existing matching next section is reused unchanged.

## Intridea

```js
import { IntrideaChangelog } from "npm-package-release";

export const changelog = new IntrideaChangelog("CHANGELOG.md", {
  placeholder: "* Your contribution here.",
});
```

The default prompt is `- Your contribution here.`. A release must contain at least one prompt outside code, quotes, and HTML examples; all prompts are removed, and a section with only prompts or structural content fails.

The next version's section gets the headings exactly one level below the released heading, each with the prompt, without old notes or deeper subsections. Changelogs without categories get a single prompt.

## GitHub Release Notes

Numeric releases can publish GitHub's generated release notes, which summarize merged pull requests and their authors, instead of a changelog file:

```js
import { GitHubReleaseNotes, ReleaseWorkflow } from "npm-package-release";

export default new ReleaseWorkflow({
  changelog: new GitHubReleaseNotes(),
});
```

[GitHub's generator](https://docs.github.com/en/repositories/releasing-projects-on-github/automatically-generated-release-notes) follows the repository's release-note configuration. The request names the new `vX.Y.Z` tag, the captured source commit, and the highest stable `vX.Y.Z` tag of its branch as the previous release. Without one, GitHub picks its own baseline. Versions are selected as usual, and next-development preparation is unchanged. Prerelease tags are never the baseline, so the notes of `1.2.0-rc.2` repeat those of `1.2.0-rc.1`.

- Notes are generated once, before any edits, with `gh` and `GH_TOKEN`. This needs a GitHub repository, from the HTTPS `repository` URL or `new GitHubReleaseNotes({ repository: "owner/repository" })`, and full history with tags. Generating creates no tag or release.
- A `gh` error or empty notes stop preparation. Notes with only GitHub's `**Full Changelog**` link count as empty.
- In Actions, preparation saves the notes with the invocation's captured inputs. Publication and later commands in the same job reuse them without calling GitHub again, even if pull requests, tags, or configuration change. Saved inputs without notes fail rather than generating new ones, and saved notes fail with any other changelog.
- The release tag is annotated, and its message carries the notes after a `Release X.Y.Z.` subject and an empty line. Git keeps the message verbatim, so the notes survive exactly. 
- Once the tag exists, locally or on the remote, a re-run, a new dispatch, or a separate local `npr prepare` and `npr release` reads the notes from it instead of calling GitHub.
- A tag must match the configuration. With a changelog that generates notes, a tag without them is refused. Without one, a tag with notes is refused. Any other tag message counts as no notes.
- Before the tag exists, a new invocation generates notes again. If they differ from an existing GitHub Release, the release refuses to overwrite it.
- `GitHubAction` release tags point at build commits outside the branch history, so they are never the previous tag, and GitHub picks its own baseline.
- [Release pull requests](usage.md#releases-through-pull-requests) are left out, and do not count when the notes are empty otherwise.
- Any existing changelog file is left untouched. `GitHubReleaseNotes` takes no path and rejects `placeholder` and `sections`. `SemanticReleaseWorkflow` rejects it, because it generates notes from commits.

A custom `Changelog` implements `release` and `next`, which receive `cwd` with the version (and the date for `release`, the released version for `next`). It can generate notes the same way: implement `generate({ cwd, commit, version, run })`, and `release` receives the retained text as `notes`.

## Pure Transformations

`releaseChangelog` and `nextChangelog` accept the same optional `placeholder` and `sections` and return the transformed text without writing files. Use class instances in workflow configuration.
