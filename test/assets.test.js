import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { prepare, release, verify, GitHubReleaseHost, IntrideaChangelog, ReleaseAssets, ReleaseWorkflow, SemanticReleaseWorkflow } from "../dist/index.js";
import { ReleaseTestProject } from "../dist/testing.js";
import { inventoryName, selectAssets } from "../dist/assets.js";
import { simulatedGitHub } from "./helpers/hosting.js";

const unix = { skip: process.platform === "win32" };
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Writes the release assets, recording each invocation outside the checkout.
const packageScript = `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import process from "node:process";
const [log, ...extra] = process.argv.slice(2);
appendFileSync(log, JSON.stringify({ version: process.env.NPR_RELEASE_VERSION, commit: process.env.NPR_RELEASE_COMMIT,
  epoch: process.env.SOURCE_DATE_EPOCH, extra }) + "\\n");
mkdirSync("dist/linux", { recursive: true });
writeFileSync("dist/linux/widget-linux.tar.gz", "linux " + process.env.NPR_RELEASE_VERSION);
writeFileSync("dist/SHA256SUMS", "sums");
if (process.env.LEAVE_CHANGES) writeFileSync("stray.txt", "stray");
`;

// Checks the retained copies, recording each invocation outside the checkout.
const checkScript = `import assert from "node:assert/strict";
import { appendFileSync, readdirSync, writeFileSync } from "node:fs";
import process from "node:process";
const [log, directory, version, commit] = process.argv.slice(2);
assert.equal(process.env.NPR_ASSET_DIRECTORY, directory);
assert.equal(process.env.NPR_RELEASE_VERSION, version);
assert.equal(process.env.NPR_RELEASE_COMMIT, commit);
appendFileSync(log, JSON.stringify({ directory, version, commit, files: readdirSync(directory).sort() }) + "\\n");
if (process.env.MUTATE_ASSET) writeFileSync(directory + "/SHA256SUMS", "changed");
`;

async function assetProject(t) {
  const project = await ReleaseTestProject.create();
  t.after(() => project.dispose());
  await project.write("package.json", JSON.stringify({
    name: "@npr-test/widget", version: "1.2.0", files: ["index.js"],
    repository: { type: "git", url: "git+https://github.com/npr-test/widget.git" },
    scripts: { test: "node index.js", lint: "node --check index.js" },
  }, null, 2) + "\n");
  await project.write("index.js", "export const widget = true;\n");
  await project.write(".gitignore", "/dist\n");
  await project.write("CHANGELOG.md", "# Changelog\n\n## 1.2.0 (Next)\n\n- Ship binaries.\n- Your contribution here.\n");
  await project.write("package.mjs", packageScript);
  await project.write("check.mjs", checkScript);
  await project.commit("Asset fixture");
  const packages = join(project.directory, "package.log");
  const checks = join(project.directory, "check.log");
  const hosted = { release: null, assets: new Map() };
  const run = simulatedGitHub(project.run, hosted);
  const workflow = (options = {}) => new ReleaseWorkflow({
    changelog: new IntrideaChangelog(), publisher: project.publisher, host: new GitHubReleaseHost(run, "npr-test/widget"),
    assets: new ReleaseAssets({
      files: ["dist/**/*.tar.gz", "dist/SHA256SUMS"],
      packageCommand: [process.execPath, "package.mjs", packages, "{release-version}"],
      artifactCheckCommand: [process.execPath, "check.mjs", checks, "{artifact-directory}", "{release-version}", "{release-commit}"],
    }),
    ...options,
  });
  // Return the checkout to the source commit after a failed preparation.
  const reset = async () => {
    await project.git("reset", "--hard", `origin/${project.defaultBranch}`);
    await project.git("clean", "-fdq");
    for (const tag of (await project.git("tag", "--list")).split("\n").filter(Boolean)) await project.git("tag", "-d", tag);
  };
  const lines = async (path) => (await readFile(path, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { project, hosted, workflow, reset, packages: () => lines(packages), checks: () => lines(checks) };
}

test("release assets are packaged on the release commit, checked when retained, hosted, and verified", unix, async (t) => {
  const { project, hosted, workflow, packages, checks } = await assetProject(t);
  // Without a next-development commit, the same checkout can retry the whole release.
  const released = workflow({ development: null });
  const built = await prepare(released, project.options);
  const directory = join(project.artifactDirectory, "assets");
  const inventory = "npr-test-widget-1.2.0.assets.json";
  assert.deepEqual((await readdir(directory)).sort(), ["SHA256SUMS", inventory, "widget-linux.tar.gz"]);
  const commit = built.state.releaseCommit;
  assert.equal((await project.git("rev-parse", "v1.2.0")).trim(), commit);
  const [packaged] = await packages();
  assert.deepEqual(packaged, {
    version: "1.2.0", commit, extra: ["1.2.0"],
    epoch: (await project.git("show", "-s", "--format=%ct", built.state.initialCommit)).trim(),
  });
  assert.deepEqual(await checks(), [{ directory, version: "1.2.0", commit, files: ["SHA256SUMS", inventory, "widget-linux.tar.gz"] }]);
  const inventoryBytes = await readFile(join(directory, inventory));
  assert.deepEqual(JSON.parse(inventoryBytes), {
    name: "@npr-test/widget", version: "1.2.0", commit,
    files: [
      { name: "SHA256SUMS", size: 4, sha256: sha256("sums") },
      { name: "widget-linux.tar.gz", size: 11, sha256: sha256("linux 1.2.0") },
    ],
  });
  assert.deepEqual(built.state.assets.map(({ name }) => name), ["SHA256SUMS", "widget-linux.tar.gz", inventory]);
  assert.equal(built.state.assets.at(-1).sha256, sha256(inventoryBytes));
  assert.ok(Object.isFrozen(built.state.assets[0]));

  // The release reuses the retained assets without packaging again, checks them again, and attaches them.
  const result = await release(released, { ...project.options, env: built.runtime.env });
  assert.equal(result.verification, "verified");
  assert.equal((await packages()).length, 1);
  assert.equal((await checks()).length, 2);
  assert.deepEqual([...hosted.assets.keys()], ["npr-test-widget-1.2.0.tgz", "SHA256SUMS", "widget-linux.tar.gz", inventory]);
  assert.deepEqual(hosted.assets.get(inventory), inventoryBytes);
  assert.equal(hosted.assets.get("widget-linux.tar.gz").toString(), "linux 1.2.0");
  assert.equal(JSON.parse(await readFile(join(project.artifactDirectory, "release.json"), "utf8")).assets.length, 3);

  // A retry reuses the hosted assets whose SHA-256 matches.
  const uploads = hosted.release.assets.length;
  assert.equal((await release(released, { ...project.options, env: built.runtime.env })).verification, "verified");
  assert.equal(hosted.release.assets.length, uploads);
  assert.equal((await packages()).length, 1);

  const services = { publisher: project.publisher };
  assert.equal((await verify({ ...project.options, provider: project.provider, services })).verification, "verified");
  const state = JSON.parse(await readFile(join(project.artifactDirectory, "release.json"), "utf8"));
  const saveState = (assets) => writeFile(join(project.artifactDirectory, "release.json"), JSON.stringify({ ...state, assets }));
  const other = Buffer.from(JSON.stringify({ ...JSON.parse(inventoryBytes), commit: "1".repeat(40) }));
  await writeFile(join(directory, inventory), other);
  await saveState([...state.assets.slice(0, -1), { name: inventory, size: other.length, sha256: sha256(other) }]);
  await assert.rejects(verify({ ...project.options, services }), /inventory differs from the release/u);
  await saveState([{ ...state.assets[0], name: "../SHA256SUMS" }, ...state.assets.slice(1)]);
  await assert.rejects(verify({ ...project.options, services }), /which GitHub would rename/u);
  await writeFile(join(directory, inventory), inventoryBytes);
  await saveState([...state.assets.slice(1)]);
  await assert.rejects(verify({ ...project.options, services }), /assets in .* differ from the release/u);
  await saveState([state.assets[0]]);
  await assert.rejects(verify({ ...project.options, services }), /Invalid retained release assets/u);
  await saveState(state.assets.slice(0, 2));
  await assert.rejects(verify({ ...project.options, services }), /must end with their inventory/u);
  await writeFile(join(directory, inventory), inventoryBytes);
  await saveState(state.assets);
  await writeFile(join(directory, "extra.txt"), "left by the check");
  await assert.rejects(verify({ ...project.options, services }), /differ from the release: SHA256SUMS, extra\.txt/u);
  await rm(join(directory, "extra.txt"));
  await writeFile(join(directory, "SHA256SUMS"), "tampered");
  await assert.rejects(verify({ ...project.options, services }), /Retained release asset SHA256SUMS changed/u);
});

test("release assets never replace a differing hosted asset", unix, async (t) => {
  const { project, hosted, workflow } = await assetProject(t);
  const released = workflow();
  const built = await prepare(released, project.options);
  hosted.release = {
    tag_name: "v1.2.0", name: "1.2.0", body: await readFile(join(project.artifactDirectory, "release-notes.md"), "utf8"),
    draft: false, prerelease: false, assets: [{ name: "SHA256SUMS", digest: `sha256:${sha256("other")}` }],
  };
  hosted.releases.set("v1.2.0", hosted.release);
  await assert.rejects(release(released, { ...project.options, env: built.runtime.env }),
    /Hosted release asset checksum differs or is unavailable/u);
  assert.equal(hosted.assets.has("SHA256SUMS"), false);
});

test("release asset commands must leave the source unchanged and the retained copies intact", unix, async (t) => {
  const { project, workflow, reset, checks } = await assetProject(t);
  await assert.rejects(prepare(workflow(), { ...project.options, env: { ...project.environment, LEAVE_CHANGES: "1" } }),
    /Expected a clean checkout/u);
  await reset();
  await rm(join(project.artifactDirectory, "assets"), { recursive: true, force: true });
  await assert.rejects(prepare(workflow(), { ...project.options, env: { ...project.environment, MUTATE_ASSET: "1" } }),
    /Retained release asset SHA256SUMS changed/u);
  assert.equal((await checks()).length, 1);
  assert.deepEqual(await project.git("tag", "--list"), "");
});

test("retained release assets are reused only for the same release", unix, async (t) => {
  const { project, workflow, reset, packages } = await assetProject(t);
  const directory = join(project.artifactDirectory, "assets");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "leftover"), "partial");
  await assert.rejects(prepare(workflow(), project.options), /are incomplete; remove the directory/u);
  await reset();
  // Assets of another version are stale and rebuilt.
  await rm(directory, { recursive: true });
  await mkdir(directory);
  await writeFile(join(directory, "npr-test-widget-1.1.0.assets.json"), JSON.stringify({ name: "@npr-test/widget", version: "1.1.0", commit: "0".repeat(40), files: [] }));
  await prepare(workflow(), project.options);
  await reset();
  assert.equal((await packages()).length, 1);
  assert.equal((await readdir(directory)).includes("npr-test-widget-1.1.0.assets.json"), false);
  // Assets of this version from another release commit conflict.
  const inventory = join(directory, "npr-test-widget-1.2.0.assets.json");
  await writeFile(inventory, JSON.stringify({ ...JSON.parse(await readFile(inventory, "utf8")), commit: "1".repeat(40) }));
  await assert.rejects(prepare(workflow(), project.options), /built from another release commit/u);
  await reset();
  await writeFile(inventory, "[]");
  await assert.rejects(prepare(workflow(), project.options), /Invalid release asset inventory/u);
});

test("release assets fail before tagging when globs match nothing or names collide", unix, async (t) => {
  const { project, workflow, reset } = await assetProject(t);
  const assets = (files) => new ReleaseAssets({ files, packageCommand: [process.execPath, "package.mjs", join(project.directory, "p.log")],
    artifactCheckCommand: [process.execPath, "-e", ""] });
  const rejects = async (files, error) => {
    await rm(join(project.artifactDirectory, "assets"), { recursive: true, force: true });
    await assert.rejects(prepare(workflow({ assets: assets(files) }), project.options), error);
    assert.equal(await project.git("tag", "--list"), "");
    await reset();
  };
  await rejects(["dist/*.zip"], /ReleaseAssets files dist\/\*\.zip matches no file/u);
  await rejects(["dist/**/*", "missing/*"], /missing\/\* matches no file/u);
  await writeFile(join(project.cwd, "dist", "widget-linux.tar.gz"), "duplicate");
  await rejects(["dist/**/*.tar.gz"], /Release assets dist\/linux\/widget-linux\.tar\.gz and dist\/widget-linux\.tar\.gz share the filename/u);
  await rm(join(project.cwd, "dist", "widget-linux.tar.gz"));
  await writeFile(join(project.cwd, "dist", "npr-test-widget-1.2.0.tgz"), "not the package");
  await rejects(["dist/*.tgz"], /Release asset npr-test-widget-1\.2\.0\.tgz collides with a project archive/u);
  await rm(join(project.cwd, "dist", "npr-test-widget-1.2.0.tgz"));
  await writeFile(join(project.cwd, "dist", "npr-test-widget-1.2.0.assets.json"), "{}");
  await rejects(["dist/*.json"], /collides with the asset inventory/u);
  for (const name of ["notes v1.txt", ".hidden.txt", "trailing.", "caf\u00e9.txt"]) {
    await writeFile(join(project.cwd, "dist", name), "renamed by GitHub");
    await rejects([`dist/${name}`], /which GitHub would rename/u);
  }
});

test("release asset selection matches globs inside the checkout and skips dependencies and the artifacts directory", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "npr-assets-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const path of ["dist/a.bin", "dist/.hidden.bin", "dist/nested/b.bin", "node_modules/c.bin", "artifacts/assets/d.bin", ".git/e.bin"]) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), path);
  }
  assert.deepEqual(await selectAssets(root, ["dist/*.bin"]), ["dist/.hidden.bin", "dist/a.bin"]);
  assert.deepEqual(await selectAssets(root, ["dist/**/*.bin", "dist/a.bin"]), ["dist/.hidden.bin", "dist/a.bin", "dist/nested/b.bin"]);
  assert.deepEqual(await selectAssets(root, ["**/b.bin"]), ["dist/nested/b.bin"]);
  assert.deepEqual(await selectAssets(root, ["dist/nested/*"]), ["dist/nested/b.bin"]);
  assert.deepEqual(await selectAssets(root, ["**/{c,d}.bin", "node_modules/*"]), ["artifacts/assets/d.bin", "node_modules/c.bin"]);
  await assert.rejects(selectAssets(root, ["**/{c,d}.bin"], join(root, "artifacts")), /ReleaseAssets files \*\*\/\{c,d\}\.bin matches no file/u);
  await assert.rejects(selectAssets(root, ["**/e.bin"]), /matches no file/u);
  await assert.rejects(selectAssets(root, ["dist/a.bin/x"]), /matches no file/u);
  assert.equal(inventoryName({ name: "widget", version: "1.0.0" }), "widget-1.0.0.assets.json");
  assert.throws(() => inventoryName({ name: "widget", version: "next" }), /numeric/u);
});

test("release asset selection rejects symbolic links", unix, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "npr-assets-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "dist"));
  await writeFile(join(root, "dist", "a.bin"), "a");
  await symlink(join(root, "dist", "a.bin"), join(root, "dist", "link.bin"));
  await assert.rejects(selectAssets(root, ["dist/*.bin"]), /dist\/link\.bin must be a regular file, not a symbolic link/u);
  assert.deepEqual(await selectAssets(root, ["dist/a.*"]), ["dist/a.bin"]);
  await symlink(join(root, "dist"), join(root, "linked"));
  await assert.rejects(selectAssets(root, ["linked/a.bin"]), /directory linked must not be a symbolic link/u);
});

test("release assets are validated when the workflow is constructed", () => {
  const check = ["node", "check.mjs"];
  for (const [options, error] of [
    [undefined, /Expected ReleaseAssets options/u],
    [[], /Expected ReleaseAssets options/u],
    [{ files: ["a"], artifactCheckCommand: check, packageCommand: check, assets: [] }, /Unsupported ReleaseAssets option: assets/u],
    [{ files: [], artifactCheckCommand: check, packageCommand: check }, /nonempty list of globs/u],
    [{ files: "dist/*", artifactCheckCommand: check, packageCommand: check }, /nonempty list of globs/u],
    [{ files: ["/dist/a"], artifactCheckCommand: check, packageCommand: check }, /repository-relative globs/u],
    [{ files: ["C:/dist/a"], artifactCheckCommand: check, packageCommand: check }, /repository-relative globs/u],
    [{ files: ["../a"], artifactCheckCommand: check, packageCommand: check }, /repository-relative globs/u],
    [{ files: ["dist\\a"], artifactCheckCommand: check, packageCommand: check }, /repository-relative globs/u],
    [{ files: ["!dist/a"], artifactCheckCommand: check, packageCommand: check }, /repository-relative globs/u],
    [{ files: [".git/config"], artifactCheckCommand: check, packageCommand: check }, /repository-relative globs/u],
    [{ files: ["dist//a"], artifactCheckCommand: check, packageCommand: check }, /repository-relative globs/u],
    [{ files: [7], artifactCheckCommand: check, packageCommand: check }, /repository-relative globs/u],
    [{ files: ["a", "a"], artifactCheckCommand: check, packageCommand: check }, /must be distinct/u],
    [{ files: ["a"], packageCommand: check }, /artifactCheckCommand must be a nonempty array/u],
    [{ files: ["{..,dist}/a"], artifactCheckCommand: check, packageCommand: check }, /repository-relative globs/u],
    [{ files: ["{.git,dist}/a"], artifactCheckCommand: check, packageCommand: check }, /repository-relative globs/u],
    [{ files: ["a"], packageCommand: check, artifactCheckCommand: "node check.mjs" }, /artifactCheckCommand must be a nonempty array/u],
    [{ files: ["a"], packageCommand: check, artifactCheckCommand: [""] }, /artifactCheckCommand must be a nonempty array/u],
    [{ files: ["a"], artifactCheckCommand: check, packageCommand: [] }, /packageCommand must be a nonempty array/u],
    [{ files: ["a"], artifactCheckCommand: check, packageCommand: ["node", 1] }, /packageCommand must be a nonempty array/u],
    [{ files: ["a"], artifactCheckCommand: check, packageCommand: ["cp", "a", "{artifact-directory}"] }, /\{artifact-directory\} is for artifactCheckCommand/u],
  ]) assert.throws(() => new ReleaseAssets(options), error);
  const assets = new ReleaseAssets({ files: ["dist/*", "dist/*.{tar.gz,zip}"], packageCommand: check, artifactCheckCommand: check });
  assert.ok(Object.isFrozen(assets) && Object.isFrozen(assets.files) && Object.isFrozen(assets.artifactCheckCommand));
  assert.ok(Object.isFrozen(assets.packageCommand));
  assert.throws(() => new ReleaseWorkflow({ assets: { files: ["dist/*"], packageCommand: check, artifactCheckCommand: check } }),
    /assets must be a ReleaseAssets instance/u);
  assert.throws(() => new ReleaseWorkflow({ assets, host: null }), /Release assets need a release host/u);
  assert.equal(new ReleaseAssets({ files: ["a"], artifactCheckCommand: check }).packageCommand, undefined);
  assert.throws(() => new SemanticReleaseWorkflow({ assets, host: null }), /Release assets need a release host/u);
  assert.ok(new ReleaseWorkflow({ assets }).preparation);
});
