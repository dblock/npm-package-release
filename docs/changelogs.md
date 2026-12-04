# Changelog Templates

Pass a changelog class instance to `ReleaseWorkflow`. The path defaults to `CHANGELOG.md`, relative to the release invocation directory.

Both classes preserve heading depth, surrounding text, history, Unicode, and LF/CRLF line endings. Headings inside code, quotes, and HTML examples are ignored. Empty notes fail before writing.

## Keep a Changelog

`new KeepAChangelog()` keeps existing categories and adds an empty `## [Unreleased]` section for the next version. Optionally add a contribution prompt and categories to restore:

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

## Pure Transformations

`releaseChangelog` and `nextChangelog` accept the same optional `placeholder` and `sections` and return the transformed text without writing files. Use class instances in workflow configuration.
