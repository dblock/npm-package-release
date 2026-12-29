import assert from "node:assert/strict";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import {
  prepare, release, verify, actionEntryPoints, buildCommitMessage, GitHubAction, GitHubReleaseHost, NpmPackage, ReleaseWorkflow,
  SemanticReleaseWorkflow, Git, ZipArchive,
} from "../dist/index.js";
import { command } from "../dist/command.js";
import { readZip } from "../dist/zip.js";
import { actionProject, actionWorkflow, build, metadata, remoteRef } from "./helpers/action.js";

const unix = { skip: process.platform === "win32" };

test("a GitHub Action releases a reproducible build commit tagged on top of the release commit on main", async (t) => {
  const project = await actionProject(t);
  const { workflow, hosted, checked } = actionWorkflow(project);
  const built = await prepare(workflow, project.options);
  const { commit } = built.state.artifacts[0];
  assert.match(commit, /^[a-f0-9]{40}$/u);
  assert.equal(built.state.branch, "main");
  assert.equal(built.state.registry, false);
  assert.equal((await project.git("rev-parse", "v1.0.0")).trim(), commit);
  assert.equal(await remoteRef(project, "refs/tags/v1.0.0"), null);

  const result = await release(workflow, { ...project.options, env: built.runtime.env });
  assert.equal(result.verification, "verified");
  assert.equal(result.artifacts[0].commit, commit, "prepare and release create the same build commit");
  assert.deepEqual(checked, ["example output", "example output"]);

  const releaseCommit = result.releaseCommit;
  assert.equal(await remoteRef(project, "refs/tags/v1.0.0"), commit);
  assert.equal((await project.git("rev-list", "--parents", "-n", "1", commit)).trim(), `${commit} ${releaseCommit}`);
  assert.equal((await project.git("show", "-s", "--format=%s", commit)).trim(), buildCommitMessage("1.0.0"));
  assert.equal((await project.git("show", "-s", "--format=%an <%ae> %at|%cn <%ce> %ct", commit)).trim(),
    (await project.git("show", "-s", "--format=%an <%ae> %ct|%cn <%ce> %ct", releaseCommit)).trim());
  const remoteMain = await remoteRef(project, "refs/heads/main");
  assert.equal(remoteMain, result.nextCommit);
  assert.equal((await project.git("rev-parse", `${remoteMain}~1`)).trim(), releaseCommit);
  await assert.rejects(project.git("merge-base", "--is-ancestor", commit, remoteMain), "the branch never contains the build commit");

  const added = (await project.git("diff", "--name-status", releaseCommit, commit)).trim().split("\n");
  assert.deepEqual(added, ["A\tdist/chunks/1.js", "A\tdist/cleanup.js", "A\tdist/index.js"]);
  assert.equal(await project.remoteFile("v1.0.0", "action.yml"), metadata);
  assert.match(await project.remoteFile("v1.0.0", "dist/index.js"), /example output/u);
  assert.match(await project.remoteFile("v1.0.0", "CHANGELOG.md"), /^### 1\.0\.0 \(\d{4}\/\d{2}\/\d{2}\)$/mu);
  assert.doesNotMatch(await project.remoteFile("v1.0.0", "CHANGELOG.md"), /Your contribution here/u);
  assert.equal(JSON.parse(await project.remoteFile("v1.0.0", "package.json")).version, "1.0.0");
  assert.equal(JSON.parse(await project.remoteFile("main", "package.json")).version, "1.0.1");
  assert.match(await project.remoteFile("main", "CHANGELOG.md"), /^### 1\.0\.1 \(Next\)\n\n\* Your contribution here\.\n\n### 1\.0\.0 \(/u);
  await assert.rejects(project.remoteFile("main", "dist/index.js"));

  assert.equal(hosted.release.tag_name, "v1.0.0");
  assert.match(hosted.release.body, /Add an output/u);
  const asset = hosted.assets.get("example-action-v1.0.0.zip");
  assert.deepEqual(readZip(asset).map(({ path }) => path), ["action.yml", "dist/chunks/1.js", "dist/cleanup.js", "dist/index.js"]);
  assert.deepEqual(asset, await readFile(join(project.artifactDirectory, "example-action-v1.0.0.zip")));
  assert.equal(await project.git("status", "--porcelain", "--untracked-files=all"), "");

  // A fresh clone with another Git identity rebuilds the same build commit.
  const clone = join(project.directory, "clone");
  await project.git("clone", "--quiet", "--branch", "main", project.remote, clone);
  await project.run("git", ["-C", clone, "checkout", "--quiet", releaseCommit]);
  await project.run("git", ["-C", clone, "config", "user.name", "Someone Else"]);
  await project.run("npm", ["run", "build"], { cwd: clone });
  const rebuilt = await new GitHubAction().bind({ cwd: clone, run: project.run, env: project.environment }).commit("1.0.0");
  assert.equal(rebuilt.commit, commit);

  const verified = await verify(project.options);
  assert.equal(verified.verification, "verified");
  const state = JSON.parse(await readFile(join(project.artifactDirectory, "release.json"), "utf8"));
  // Releases before projects retained a single archive.
  await writeFile(join(project.artifactDirectory, "release.json"), JSON.stringify({ ...state, artifacts: undefined, artifact: state.artifacts[0] }));
  assert.deepEqual((await verify(project.options)).artifacts, state.artifacts);
  await writeFile(join(project.artifactDirectory, "release.json"), JSON.stringify({ ...state, artifacts: "archive.zip" }));
  await assert.rejects(verify(project.options), /Invalid retained archives/u);
  await writeFile(join(project.artifactDirectory, "release.json"), JSON.stringify({ ...state, artifacts: [] }));
  await assert.rejects(verify(project.options), /Missing retained archive/u);
  await writeFile(join(project.artifactDirectory, "release.json"), JSON.stringify({ ...state, artifacts: [{ ...state.artifacts[0], commit: releaseCommit }] }));
  await assert.rejects(verify(project.options), /Remote ref mismatch: refs\/tags\/v1\.0\.0/u);
  await writeFile(join(project.artifactDirectory, "release.json"), JSON.stringify({ ...state, artifacts: [{ ...state.artifacts[0], commit: "main" }] }));
  await assert.rejects(verify(project.options), /Invalid retained build commit identity/u);
  const zip = new ZipArchive({ cwd: project.cwd, run: project.run, env: project.environment });
  await assert.rejects(verify({ ...project.options, services: { project: zip } }), /Invalid retained build commit identity/u);
  await writeFile(join(project.cwd, "package.json"), JSON.stringify({ name: "example-action", version: "1.0.1", workspaces: ["a"] }));
  await assert.rejects(new GitHubAction({ cwd: project.cwd }).read(), /without workspaces/u);
});

// Two actions in subdirectories, each bundled into its own dist/, as one repository can publish owner/example/coordinator@v1.
const directories = {
  ".gitignore": "node_modules\ncoordinator/dist\nworker/dist\n",
  "action.yml": undefined,
  "coordinator/action.yml": "name: Coordinator\nruns:\n  using: node24\n  main: dist/index.js\n",
  "worker/action.yaml": "name: Worker\nruns:\n  using: node24\n  main: ./dist/index.js\n  post: dist/post.js\n",
  "build.mjs": `import { mkdirSync, writeFileSync } from "node:fs";
for (const name of ["coordinator", "worker"]) {
  mkdirSync(name + "/dist", { recursive: true });
  writeFileSync(name + "/dist/index.js", "console.log('" + name + "');\\n");
}
writeFileSync("worker/dist/post.js", "console.log('post');\\n");
`,
};

async function directoriesProject(t, files = {}) {
  const project = await actionProject(t, { files: { ...directories, "action.yml": "unused\n", ...files } });
  await project.git("rm", "--quiet", "action.yml");
  await project.commit("Remove root action");
  return project;
}

test("a GitHub Action released through a pull request brings back the release commit, not the build commit", async (t) => {
  const project = await actionProject(t);
  const requests = [];
  const pullRequests = {
    find: async (branch) => requests.filter((request) => request.branch === branch),
    open: async (request) => { requests.push({ ...request, state: "open", url: "https://github.com/owner/example/pull/1" }); return requests.at(-1).url; },
  };
  const { workflow } = actionWorkflow(project, { config: { branchUpdates: "pull-request", pullRequests } });
  const source = (await project.git("rev-parse", "HEAD")).trim();
  const result = await workflow.run(project.options);
  const built = result.artifacts[0].commit;
  assert.equal(await remoteRef(project, "refs/tags/v1.0.0"), built);
  assert.equal(await remoteRef(project, "refs/heads/main"), source);
  assert.equal(await remoteRef(project, "refs/heads/release/v1.0.0"), result.nextCommit);
  assert.equal((await project.git("rev-parse", `${result.nextCommit}^`)).trim(), result.releaseCommit);
  assert.ok(requests[0].body.includes(`- ${result.releaseCommit} is the release commit`));

  // The build commit never reaches the branch, so the release commit says that the release did.
  await project.git("switch", "--quiet", "main");
  const next = () => workflow.run({ ...project.options, version: "1.1.0" });
  requests[0].state = "closed";
  await assert.rejects(next(), (error) => { assert.ok(error.message.includes(`or merge the release commit ${result.releaseCommit} into main`), error.message); return true; });
  await project.git("merge", "--quiet", "--ff-only", result.nextCommit);
  await project.git("push", "--quiet", "origin", "main");
  requests.length = 0;
  await assert.rejects(next(), (error) => { assert.doesNotMatch(error.message, /pull request/u); return true; });
});

test("a GitHub Action release can generate its SBOM", unix, async (t) => {
  const project = await actionProject(t);
  const { workflow, hosted } = actionWorkflow(project, { config: { sbom: { generate: "cyclonedx" } } });
  assert.equal((await release(workflow, project.options)).verification, "verified");
  const { name, version, purl } = JSON.parse(hosted.assets.get("sbom.cdx.json")).metadata.component;
  assert.deepEqual({ name, version, purl }, { name: "example-action", version: "1.0.0", purl: undefined });
});

test("a GitHub Action release ships several actions in subdirectories from one build commit", async (t) => {
  const project = await directoriesProject(t);
  const { workflow, hosted, checked } = actionWorkflow(project, {
    project: { actions: ["coordinator", "worker"], output: ["coordinator/dist", "worker/dist"] },
    entries: ["coordinator/dist/index.js", "worker/dist/index.js"],
  });
  const built = await prepare(workflow, project.options);
  const result = await release(workflow, { ...project.options, env: built.runtime.env });
  assert.equal(result.verification, "verified");
  assert.deepEqual(checked, ["coordinator", "worker", "coordinator", "worker"]);
  const { commit } = result.artifacts[0];
  assert.equal(await remoteRef(project, "refs/tags/v1.0.0"), commit);
  assert.deepEqual((await project.git("diff", "--name-status", result.releaseCommit, commit)).trim().split("\n"),
    ["A\tcoordinator/dist/index.js", "A\tworker/dist/index.js", "A\tworker/dist/post.js"]);
  assert.deepEqual(readZip(hosted.assets.get("example-action-v1.0.0.zip")).map(({ path }) => path), [
    "coordinator/action.yml", "coordinator/dist/index.js", "worker/action.yaml", "worker/dist/index.js", "worker/dist/post.js",
  ]);
  await assert.rejects(project.remoteFile("main", "coordinator/dist/index.js"));
});

// A public package that ships the action and its build output; its prepack script would fail if it ran.
const publicPackage = JSON.stringify({
  name: "example-action", version: "1.0.0", type: "module", license: "MIT", files: ["action.yml", "dist"],
  repository: { type: "git", url: "git+https://github.com/owner/example.git" },
  scripts: { build: "node build.mjs", test: "node --test test.mjs", lint: "node --check build.mjs", prepack: "exit 1" },
}, null, 2) + "\n";

test("a GitHub Action and an npm package release together, the package packed from the build commit", async (t) => {
  const project = await actionProject(t, { files: { "package.json": publicPackage } });
  const projects = [new GitHubAction({ name: "example-action" }), new NpmPackage()];
  const { workflow, hosted, checked } = actionWorkflow(project, { config: { project: undefined, projects, publisher: project.publisher } });
  const built = await prepare(workflow, project.options);
  const [zip, tarball] = built.state.artifacts;
  assert.deepEqual([zip.filename, tarball.filename], ["example-action-v1.0.0.zip", "example-action-1.0.0.tgz"]);
  assert.equal(tarball.commit, undefined);
  assert.equal(built.state.registry, undefined);
  assert.equal(await project.publisher.view("example-action", "1.0.0"), null, "prepare publishes nothing");

  const result = await release(workflow, { ...project.options, env: built.runtime.env });
  assert.equal(result.verification, "verified");
  assert.deepEqual(result.artifacts, built.state.artifacts, "prepare and release build the same archives");
  assert.deepEqual(checked, Array(4).fill("example output"), "each archive is checked in a consumer");
  const retained = await readFile(join(project.artifactDirectory, tarball.filename));
  assert.deepEqual(await readFile(project.publisher.archive("example-action", "1.0.0")), retained);
  const files = (await project.run("tar", ["-tzf", join(project.artifactDirectory, tarball.filename)])).trim().split(/\r?\n/u).sort();
  assert.deepEqual(files, ["package/README.md", "package/action.yml", "package/dist/chunks/1.js", "package/dist/cleanup.js",
    "package/dist/index.js", "package/package.json"]);
  assert.match(await project.run("tar", ["-xOzf", join(project.artifactDirectory, tarball.filename), "package/dist/index.js"]), /example output/u);
  assert.deepEqual([...hosted.assets.keys()], ["example-action-v1.0.0.zip", "example-action-1.0.0.tgz"]);
  assert.equal(await remoteRef(project, "refs/tags/v1.0.0"), zip.commit);

  const services = { publisher: project.publisher };
  assert.equal((await verify({ ...project.options, services })).verification, "verified");
  const path = join(project.artifactDirectory, "release.json");
  const state = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...state, artifacts: [zip, { ...tarball, shasum: "0".repeat(40) }] }));
  await assert.rejects(verify({ ...project.options, services }), /Retained archive integrity mismatch/u);
  const action = new GitHubAction({ cwd: project.cwd, run: project.run, env: project.environment });
  const bound = [action, new NpmPackage(project.cwd, project.run)];
  await writeFile(path, JSON.stringify({ ...state, artifacts: [zip, { ...tarball, commit: zip.commit }] }));
  await assert.rejects(verify({ ...project.options, services: { ...services, projects: bound } }), /Only one project can build the tagged commit/u);
  await writeFile(path, JSON.stringify({ ...state, artifacts: [zip] }));
  await assert.rejects(verify({ ...project.options, services }), /Missing retained npm package/u);
  await writeFile(path, JSON.stringify(state));
  await assert.rejects(verify({ ...project.options, services: { ...services, projects: [action] } }),
    /Retained archives differ from the configured projects/u);
});

test("projects share one version, and projects after the build commit pack its files", async (t) => {
  const project = await actionProject(t, { files: { "package.json": publicPackage } });
  const npm = new NpmPackage(project.cwd, project.run);
  const unbound = {
    read: () => npm.read(), setVersion: (version) => npm.setVersion(version), lockfile: (manifest) => npm.lockfile(manifest),
    pack: (directory, identity) => npm.pack(directory, identity), consumer: (archive, check) => npm.consumer(archive, check),
    intact: (directory, state) => npm.intact(directory, state),
  };
  const config = (projects) => ({ project: undefined, projects, publisher: project.publisher });
  let { workflow } = actionWorkflow(project, { config: config([new GitHubAction(), unbound]) });
  await assert.rejects(prepare(workflow, project.options), /after the one that builds the tagged commit must implement bind/u);
  ({ workflow } = actionWorkflow(project, { config: config([new GitHubAction(), { ...unbound, read: async () => ({ name: "other", version: "1.0.0" }) }]) }));
  await assert.rejects(prepare(workflow, project.options), /Projects must share the package name and version/u);
});

test("projects are a nonempty list with a destination for every archive", () => {
  const host = new GitHubReleaseHost(async () => "", "owner/example");
  const action = new GitHubAction();
  for (const [config, error] of [
    [{ project: new NpmPackage(), projects: [new NpmPackage()] }, /Configure project or projects, not both/u],
    [{ projects: [] }, /nonempty array of projects/u],
    [{ projects: new NpmPackage() }, /nonempty array of projects/u],
    [{ projects: [null] }, /nonempty array of projects/u],
    [{ projects: [action, new GitHubAction(), new NpmPackage()], host }, /Only one GitHubAction/u],
    [{ projects: [action], host }, /No project builds an npm package to publish; set publisher: null/u],
    [{ project: new ZipArchive(), host }, /No project builds an npm package to publish/u],
    [{ projects: [action, new NpmPackage()], host: null }, /ZIP archive needs a release host/u],
  ]) assert.throws(() => new ReleaseWorkflow(config), error);
  assert.ok(new ReleaseWorkflow({ projects: [action, new NpmPackage()], host }));
  assert.ok(new ReleaseWorkflow({ projects: [action], publisher: null, host }));
  assert.ok(new ReleaseWorkflow({ projects: [new NpmPackage()] }));
  assert.throws(() => new SemanticReleaseWorkflow({ projects: [action, new NpmPackage()], host }), /does not support GitHubAction/u);
  const run = async () => "";
  const npm = new NpmPackage();
  assert.deepEqual([npm.cwd, npm.run], [process.cwd(), command]);
  const bound = npm.bind({ cwd: "/project", run, env: {} });
  assert.deepEqual([bound.cwd, bound.run], ["/project", run]);
});

test("GitHubAction rejects action directories without metadata or with entry points outside the build", async (t) => {
  const project = { actions: ["coordinator", "worker"], output: ["coordinator/dist", "worker/dist"] };
  for (const [files, error] of [
    [{ "worker/action.yaml": undefined }, /exactly one action\.yml or action\.yaml in worker\./u],
    [{ "worker/action.yml": "runs:\n  using: node24\n  main: dist/index.js\n" }, /exactly one action\.yml or action\.yaml in worker\./u],
    [{ "worker/action.yaml": "runs:\n  using: node24\n  main: dist/missing.js\n" }, /entry point is not in the build output: worker\/dist\/missing\.js/u],
  ]) {
    const removed = Object.keys(files).filter((path) => files[path] === undefined);
    const fixture = await directoriesProject(t, Object.fromEntries(Object.entries(files).filter(([, content]) => content !== undefined)));
    for (const path of removed) await fixture.git("rm", "--quiet", path);
    if (removed.length) await fixture.commit("Remove action metadata");
    const { workflow } = actionWorkflow(fixture, { project });
    await assert.rejects(prepare(workflow, fixture.options), error);
    assert.equal((await fixture.git("tag", "--list")).trim(), "");
  }
});

test("GitHub Action reruns reuse matching outputs and refuse conflicting builds", async (t) => {
  const project = await actionProject(t, { defaultBranch: "master" });
  const hosted = { release: null, assets: new Map(), failure: "GitHub is unavailable" };
  const { workflow } = actionWorkflow(project, { hosted });
  const built = await prepare(workflow, project.options);
  const options = { ...project.options, env: built.runtime.env };
  await assert.rejects(release(workflow, options), /GitHub is unavailable/u);
  const tag = await remoteRef(project, "refs/tags/v1.0.0");
  assert.equal(tag, built.state.artifacts[0].commit);
  assert.equal(await remoteRef(project, "refs/heads/master"), built.state.releaseCommit);

  delete hosted.failure;
  const completed = await release(workflow, options);
  assert.equal(completed.artifacts[0].commit, tag);
  assert.equal(hosted.creates, 1);
  assert.equal(await remoteRef(project, "refs/tags/v1.0.0"), tag);

  // A different build of the same release commit conflicts with the existing tag and archive.
  await project.git("reset", "--hard", "--quiet", built.state.releaseCommit);
  const conflicting = { ...options, env: { ...options.env, ACTION_BUILD_VARIANT: " changed" } };
  await assert.rejects(release(workflow, conflicting), /Existing archive differs from the reproducible build/u);
  await assert.rejects(release(workflow, { ...conflicting, artifactDirectory: join(project.directory, "fresh") }),
    /Release tag points at another commit/u);
  assert.equal(await remoteRef(project, "refs/tags/v1.0.0"), tag);
  assert.equal((await project.git("rev-parse", "v1.0.0")).trim(), tag);
});

test("a build commit tag does not satisfy a release of another project type", async (t) => {
  const project = await actionProject(t);
  const { workflow } = actionWorkflow(project);
  const built = await prepare(workflow, project.options);
  const repository = new Git(project.run, { defaultBranch: "main" });
  await repository.initialize();
  // The build commit tag identifies its parent as the release commit.
  assert.equal(await repository.commitRelease("1.0.0", (await project.git("rev-parse", "HEAD^{tree}")).trim()),
    built.state.releaseCommit);
  await assert.rejects(repository.tag("1.0.0"), /Release tag points at another commit/u);
  await assert.rejects(repository.push(built.state.releaseCommit, "1.0.0"), /Release tag points at another commit/u);
  assert.equal(await remoteRef(project, "refs/tags/v1.0.0"), null);
});

test("action metadata declares JavaScript entry points", () => {
  assert.deepEqual(actionEntryPoints(metadata), ["dist/index.js", "dist/cleanup.js"]);
  assert.deepEqual(actionEntryPoints("runs:\n  using: node20\n  pre: dist/setup.js\n  main: dist/main.js\n"),
    ["dist/setup.js", "dist/main.js"]);
  for (const [source, error] of [
    ["runs: [", /Invalid action metadata/u],
    ["name: x\n", /must declare runs/u],
    ["", /must declare runs/u],
    ["runs: [node24]\n", /must declare runs/u],
    ["runs:\n  using: composite\n  steps: []\n", /runs\.using must be a nodeNN runtime/u],
    ["runs:\n  using: node24\n", /must declare runs\.main/u],
    ["runs:\n  using: node24\n  main: 1\n", /runs\.main must be a file path/u],
    ["runs:\n  using: node24\n  main: ' '\n", /runs\.main must be a file path/u],
    ["runs:\n  using: node24\n  main: ../index.js\n", /relative path/u],
    ["runs:\n  using: node24\n  main: dist/index.js\n  post: /cleanup.js\n", /relative path/u],
  ]) assert.throws(() => actionEntryPoints(source), error);
});

test("GitHubAction options are validated and bound to each invocation", () => {
  for (const [options, error] of [
    [{ build: [] }, /nonempty array of program/u], [{ build: "npm run build" }, /nonempty array of program/u],
    [{ output: [] }, /nonempty array of paths/u], [{ output: "dist" }, /nonempty array of paths/u],
    [{ output: ["../dist"] }, /relative path/u], [{ output: ["dist", "dist"] }, /repeat or overlap/u],
    [{ output: ["dist", "dist/chunks"] }, /repeat or overlap/u], [{ output: ["action.yml"] }, /action metadata/u],
    [{ actions: [] }, /nonempty array of directories/u], [{ actions: "." }, /nonempty array of directories/u],
    [{ actions: ["../a"] }, /relative path/u], [{ actions: ["./a"] }, /relative path/u], [{ actions: ["a", "a"] }, /must not repeat/u],
    [{ actions: ["a"], output: ["a"] }, /action metadata/u], [{ actions: ["a"], output: ["a/action.yaml"] }, /action metadata/u],
    [{ name: "../x" }, /filename-safe/u], [{ run: "git" }, /command function/u],
  ]) assert.throws(() => new GitHubAction(options), error);
  const defaults = new GitHubAction();
  assert.deepEqual([defaults.build, defaults.output, defaults.actions, defaults.cwd, defaults.run],
    [["npm", "run", "build"], ["dist"], ["."], process.cwd(), command]);
  assert.ok(Object.isFrozen(defaults) && Object.isFrozen(defaults.output) && Object.isFrozen(defaults.build) && Object.isFrozen(defaults.actions));
  const run = async () => "";
  const bound = new GitHubAction({ build: ["make"], output: ["dist", "lib"], actions: ["a", "b"], name: "action" })
    .bind({ cwd: "/project", run, env: { A: "1" } });
  assert.deepEqual([bound.build, bound.output, bound.actions, bound.name, bound.cwd, bound.run, bound.env.A],
    [["make"], ["dist", "lib"], ["a", "b"], "action", "/project", run, "1"]);
  assert.equal(defaults.filename({ name: "@owner/example", version: "1.0.0" }), "owner-example-v1.0.0.zip");
  assert.throws(() => defaults.filename({ name: "example", version: "1.0" }), /numeric/u);
  assert.throws(() => new SemanticReleaseWorkflow({ project: defaults, publisher: null }), /does not support GitHubAction/u);
});

async function failure(t, files, error, settings = {}) {
  const project = await actionProject(t, { files });
  for (const path of settings.remove || []) await project.git("rm", "--quiet", path);
  if (settings.remove) await project.commit("Remove files");
  const { workflow } = actionWorkflow(project, settings);
  await assert.rejects(prepare(workflow, project.options), error);
  assert.equal((await project.git("tag", "--list")).trim(), "");
}

test("GitHubAction rejects missing metadata, tracked or missing output, and entry points outside the build", async (t) => {
  await failure(t, {}, /exactly one action\.yml or action\.yaml/u, { remove: ["action.yml"] });
  await failure(t, { "action.yaml": metadata }, /exactly one action\.yml or action\.yaml/u);
  await failure(t, { "action.yml": "runs:\n  using: node24\n  main: src/index.js\n" }, /entry point is not in the build output: src\/index\.js/u);
  await failure(t, { "action.yml": "runs:\n  using: node24\n  main: dist/missing.js\n" }, /entry point is not in the build output: dist\/missing\.js/u);
  await failure(t, { "lib/tracked.js": "x\n" }, /must be ignored and untracked; the release commit contains lib/u, { project: { output: ["dist", "lib"] } });
  await failure(t, {}, /build output is missing: out/u, { project: { output: ["dist", "out"] } });
  await failure(t, { "build.mjs": 'import { mkdirSync } from "node:fs"; mkdirSync("dist", { recursive: true });\n' },
    /build produced no files in dist/u);
  await failure(t, {}, /Command failed|exit/iu, { project: { build: [process.execPath, "-e", "process.exit(4)"] } });
});

test("GitHubAction rejects symbolic links in build output and mismatched archives", unix, async (t) => {
  await failure(t, { "build.mjs": build + 'import { symlinkSync } from "node:fs";\nsymlinkSync("index.js", "dist/alias.js");\n' },
    /only regular files: dist\/alias\.js/u);
  const project = await actionProject(t);
  await project.run("npm", ["run", "build"]);
  const action = new GitHubAction({ name: "example-action" }).bind({ cwd: project.cwd, run: project.run, env: project.environment });
  await mkdir(project.artifactDirectory, { recursive: true });
  const identity = { name: "example-action", version: "1.0.0" };
  const artifact = await action.pack(project.artifactDirectory, identity);
  await action.intact(project.artifactDirectory, { ...identity, artifact });
  await assert.rejects(action.intact(project.artifactDirectory, { ...identity, artifact: { ...artifact, commit: undefined } }),
    /Invalid retained build commit identity/u);
  await assert.rejects(action.intact(project.artifactDirectory, { ...identity, artifact: { ...artifact, shasum: "0" } }),
    /Retained archive integrity mismatch/u);
  await writeFile(join(project.cwd, "dist", "index.js"), "changed();\n");
  await assert.rejects(action.consumer(join(project.artifactDirectory, artifact.filename), async () => assert.fail("Mismatched")),
    /entries differ from the build commit/u);
  await rm(join(project.cwd, "dist"), { recursive: true });
  await symlink(project.cwd, join(project.cwd, "dist"));
  await assert.rejects(action.commit("1.0.0"), /only regular files: dist/u);
});
