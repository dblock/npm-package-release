# Updating Markdown Sections

Use `MarkdownSection` in a [lifecycle hook](hooks.md) to replace one section of a Markdown file without rewriting the rest:

```js
import { LifecycleHooks, MarkdownSection, ReleaseWorkflow } from "npm-package-release";

class UpdateReadme {
  id = "update-readme";
  async run({ context }) {
    const section = new MarkdownSection("README.md", "## Release Status");
    await section.replace(`Documentation for version ${context.version}.`, { cwd: context.cwd });
  }
}

export default new ReleaseWorkflow({
  hooks: new LifecycleHooks()
    .after("prepare", new UpdateReadme())
    .after("next", new UpdateReadme()),
});
```

Edit files only in `prepare` and `next` hooks, which run in trusted staging. The helper does not choose wording, bump versions, or register hooks.

## Selecting a Section

- The heading is a complete, exact ATX heading line (`#` to `######`).
- Exactly one heading must match, ignoring headings in code, quotes, and HTML examples; a missing or duplicate heading fails before writing.
- The section runs to the next heading of the same or higher level, including nested subsections.
- Paths resolve against `cwd`, or the invocation directory when omitted; absolute paths also work.
- `await section.validate({ cwd })` runs the same checks without changing the file.

## Replacing the Body

`replace(body, { cwd })` replaces the whole section body. Surrounding text is preserved, and line endings follow the file's LF or CRLF style; mixed or unsupported line endings are rejected. Repeating the same replacement changes nothing. At the end of a file, a nonempty body keeps the file's final newline (or lack of one); an empty body leaves a blank section.

## Replacing Text in the Body

Pass a search and a replacement to edit text inside the body instead:

```js
import { MarkdownSection } from "npm-package-release";

export async function updateVersion(cwd, version) {
  const section = new MarkdownSection("README.md", "## Release Status");
  await section.replace("Old wording", "New wording", { cwd });
  await section.replace(/version \d+\.\d+\.\d+/g, `version ${version}`, { cwd });
}
```

This follows JavaScript `String.replace` rules within the body and its subsections: a string replaces its first literal match, a regular expression with `g` replaces all matches, and references such as `$1` work. An empty replacement removes the match, and no match leaves the file untouched. The heading and other sections are never changed, and body spacing is kept.
