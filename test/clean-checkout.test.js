import assert from "node:assert/strict";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { command } from "../dist/command.js";
import { Git, ReleaseWorkflow, prepare } from "../dist/index.js";
import { releaseFixture } from "./helpers/release-fixture.js";

test("a dirty checkout names its paths and the .gitignore lines for untracked setup output", async (t) => {
  const fixture = await releaseFixture(t);
  await mkdir(join(fixture.cwd, "node_modules", "dependency"), { recursive: true });
  await writeFile(join(fixture.cwd, "node_modules", "dependency", "index.js"), "export {};\n");
  await writeFile(join(fixture.cwd, "node_modules", ".package-lock.json"), "{}\n");
  await mkdir(join(fixture.cwd, "dist"));
  await writeFile(join(fixture.cwd, "dist", "index.js"), "export {};\n");
  await writeFile(join(fixture.cwd, "setup output.log"), "log\n");
  // Windows file names cannot hold `*` or end with a space.
  const [globbed, escaped] = process.platform === "win32" ? ["build[1].log", "build\\[1].log"] : ["build[1]*.log ", "build\\[1]\\*.log\\ "];
  await writeFile(join(fixture.cwd, globbed), "log\n");
  await writeFile(join(fixture.cwd, "index.js"), "export const changed = true;\n");
  await assert.rejects(prepare(new ReleaseWorkflow(fixture.config), fixture), {
    message: [
      "Expected a clean checkout, including the index and untracked files (5 paths):",
      '   M "index.js"', `  ?? ${JSON.stringify(globbed)}`, '  ?? "dist/"', '  ?? "node_modules/"', '  ?? "setup output.log"',
      "If setup, a build, or a hook wrote the untracked files, add these lines to .gitignore:",
      `  /${escaped}`, "  /dist/", "  /node_modules/", "  /setup output.log",
    ].join("\n"),
  });
  assert.equal(fixture.published.length, 0);
});

test("tracked, staged, and renamed changes fail with their sources and without .gitignore advice", async (t) => {
  const fixture = await releaseFixture(t);
  const git = new Git((program, args) => command(program, args, { cwd: fixture.cwd }));
  await fixture.git("mv", "test.js", "renamed.js");
  await writeFile(join(fixture.cwd, "index.js"), "export const changed = true;\n");
  // A rename in the worktree only: an intent-to-add copy of a moved file.
  await fixture.git("mv", "CHANGELOG.md", "HISTORY.md");
  await fixture.git("commit", "-q", "-m", "Move changelog", "--", "CHANGELOG.md", "HISTORY.md");
  await rename(join(fixture.cwd, "HISTORY.md"), join(fixture.cwd, "NEWS.md"));
  await fixture.git("add", "-N", "NEWS.md");
  await assert.rejects(git.clean(), {
    message: "Expected a clean checkout, including the index and untracked files (3 paths):\n" +
      '   R "NEWS.md" (from "HISTORY.md")\n   M "index.js"\n  R  "renamed.js" (from "test.js")',
  });
});

test("long lists of paths are cut after 20", async (t) => {
  const fixture = await releaseFixture(t);
  const git = new Git((program, args) => command(program, args, { cwd: fixture.cwd }));
  await git.clean();
  for (let index = 0; index < 22; index++) await writeFile(join(fixture.cwd, `file-${String(index).padStart(2, "0")}.txt`), "x\n");
  const error = await git.clean().catch((caught) => caught);
  const lines = error.message.split("\n");
  assert.equal(lines[0], "Expected a clean checkout, including the index and untracked files (22 paths):");
  assert.equal(lines[20], '  ?? "file-19.txt"');
  assert.equal(lines[21], "  ... 2 more paths");
  assert.equal(lines[22], "If setup, a build, or a hook wrote the untracked files, add these lines to .gitignore:");
  assert.equal(lines.length, 23 + 22);
});
