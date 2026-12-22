# Testing Custom Workflows

Import `npm-package-release/testing` to run your real workflow builder against a disposable checkout, a local bare Git remote, and local publication. It works with `node:test` or any other framework:

```js
import assert from "node:assert/strict";
import test from "node:test";
import { ReleaseTestProject } from "npm-package-release/testing";
import { createReleaseWorkflow } from "./workflow.js";

test("release documentation", async (t) => {
  const project = await ReleaseTestProject.create();
  t.after(() => project.dispose());
  await project.copyFiles(import.meta.dirname, [
    "README.md", "CHANGELOG.md", "index.js", "check.js",
  ]);
  // Write a fixture manifest with real test/lint commands before committing.
  await project.write("package.json", JSON.stringify({
    name: "@example/fixture", version: "0.1.0", type: "module", exports: "./index.js",
    files: ["index.js", "README.md"],
    scripts: { test: "node --test check.js", lint: "node --check index.js" },
  }));
  await project.commit();
  const workflow = createReleaseWorkflow(project.services);
  await workflow.run({ ...project.options, version: "0.2.0" });
  assert.ok((await project.remoteFile("v0.2.0", "README.md")).includes("0.2.0"));
});
```

The [complete lifecycle example](../examples/lifecycle-hooks/README.md) and its [executable tests](../examples/lifecycle-hooks/release.test.js) share the production builder and assert exact release and development content. The fixture's own tests run during the release, so give it a focused test command rather than one that reruns the release spec.

## Project API

`ReleaseTestProject.create({ defaultBranch })` creates a temporary directory with `cwd`, bare `remote`, and `artifactDirectory` paths. Call `dispose()` from your framework's cleanup hook so it runs when a test fails.

| Member | Behavior |
| --- | --- |
| `write(path, content)` | Write a relative text file inside the fixture, creating parent directories. |
| `copyFiles(root, selection?)` | Copy all files recursively, a glob's matches, or an exact list of relative files, preserving nested paths, bytes, and permission bits. |
| `commit(message?)` | Commit fixture changes and push them to the local default branch, `master` unless `create({ defaultBranch })` selects another, such as `main`. |
| `git(...args)` | Run real Git commands in the fixture. |
| `remoteFile(ref, path)` | Read a file from a tag or branch in the bare remote. |
| `run(program, args, options?)` | Run an argument-based command with the fixture's isolated environment. |
| `options` | Release invocation options with fixture paths, environment, runner, and silent logging. |
| `services` | Explicit local publisher, host, and execution-provider overrides for your real builder. |

### Copying Files

```js
export async function copyProject(project, sourceRoot) {
  await project.copyFiles(sourceRoot);
  await project.copyFiles(sourceRoot, "**/*.{js,md}");
  await project.copyFiles(sourceRoot, ["README.md", "scripts/release.js"]);
  await project.copyFiles(sourceRoot, []);
}
```

- No selection copies everything, including hidden files and ignored files such as dependencies, but skips `.git` at every level.
- A glob string supports `*`, `**`, character classes, and braces, uses `/` on every platform, and matches hidden files.
- An array is a literal file list, even if a name contains glob characters; `[]` copies nothing.

All paths are validated before anything is copied (not atomically). Absolute paths, `..` traversal, missing or directory entries in a list, Git metadata or aliases to it, and escaping or dangling symbolic links fail. File links inside their root are allowed; directory links are not followed.

### Environment

Child commands drop inherited credentials, Actions state, npm settings, Git overrides, and release state. HOME, npm configuration, npm cache, and global Git configuration are private and start empty; system Git configuration is disabled.

## Local Publication Adapters

`project.publisher` (`SimulatedRegistry`) and `project.host` (`SimulatedReleaseHost`) copy the exact archive into a local directory instead of calling npm or GitHub, with real SHA-512/SHA-1 checksums. Identical repeats are accepted; conflicts fail without overwriting.

- Inspect retained bytes with `publisher.archive(name, version)` or `host.archive(name, version)`. The host keeps other files, such as zips and [release assets](usage.md#release-assets), at `host.asset(name, version, filename)`.
- The host checks archive identity and the notes file only, not other GitHub Release metadata.
- Both read the manifest inside the npm tarball. The host stores every other file, such as a zip, unchanged and without identity checks. To check GitHub Release behavior, pass a `GitHubReleaseHost` with a command runner that simulates `gh`, as in this repository's zip and action tests.

`SimulatedGitHubDownloader` is the GitHub downloader that releases use, but it also allows plain HTTP to loopback addresses, so [downloads](usage.md#download-files-built-elsewhere) can run against a local server that simulates the GitHub API and signed storage. Give it `apiUrl: "http://127.0.0.1:PORT"` and attach it with `withDownloader(config, downloader)`, which returns a copy of the configuration for `ReleaseWorkflow` or `SemanticReleaseWorkflow`. Downloads and the prepublication check then use it instead of GitHub. Releases have no `downloader` option; they always download from GitHub.

To test a failure, pass a failing instance to the same builder:

```js
import { SimulatedRegistry } from "npm-package-release/testing";

export function rejectedPublisher(directory) {
  return new SimulatedRegistry(directory, { failure: "Publication rejected" });
}
```

`SimulatedReleaseHost(directory, { failure })` works the same way; identical existing outputs are still reused.

These adapters are not a sandbox: custom callbacks and command or environment overrides can still reach external systems. Keep remotes local, replace every publication and hosting service through your builder, and never dispatch a publishing Actions workflow from tests.
