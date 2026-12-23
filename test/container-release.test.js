import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import process from "node:process";
import test from "node:test";
import { pathToFileURL, fileURLToPath } from "node:url";
import {
  Channel, ContainerTarget, GitHubReleaseHost, IntrideaChangelog, OciContainerPublisher, ReleaseAssets, ReleaseWorkflow,
  preflight, prepare, release, verify,
} from "../dist/index.js";
import { ReleaseTestProject } from "../dist/testing.js";
import { simulatedGitHub } from "./helpers/hosting.js";
import { fakeRegistry } from "./helpers/registry.js";

const { URL } = globalThis;
const unix = { skip: process.platform === "win32" };
const url = (path) => new URL(path, import.meta.url).href;

// Builds one image per architecture, with content that can differ between builds.
const packageScript = `import { mkdirSync } from "node:fs";
import process from "node:process";
import { writeImage } from ${JSON.stringify(url("./helpers/registry.js"))};
mkdirSync("dist", { recursive: true });
for (const architecture of ["amd64", "arm64"]) {
  await writeImage(\`dist/widget-\${architecture}.tar\`, { architecture, content: process.env.NPR_RELEASE_VERSION });
}
`;

// Source-only releases: no npm package is published, and the images are the only assets.
async function containerProject(t) {
  const project = await ReleaseTestProject.create();
  t.after(() => project.dispose());
  await project.write("package.json", JSON.stringify({
    name: "@npr-test/widget", version: "1.2.0", type: "module",
    repository: { type: "git", url: "git+https://github.com/npr-test/widget.git" },
    scripts: { test: "node --check package.mjs", lint: "node --check package.mjs" },
  }, null, 2) + "\n");
  await project.write(".gitignore", "/dist\n");
  await project.write("CHANGELOG.md", "# Changelog\n\n## 1.2.0 (Next)\n\n- Ship images.\n- Your contribution here.\n");
  await project.write("package.mjs", packageScript);
  await project.commit("Container fixture");
  const hosted = { release: null, assets: new Map() };
  const run = simulatedGitHub(project.run, hosted);
  const registry = fakeRegistry();
  const workflow = (options = {}) => new ReleaseWorkflow({
    changelog: new IntrideaChangelog(), publisher: null, host: new GitHubReleaseHost(run, "npr-test/widget"),
    assets: new ReleaseAssets({ files: ["dist/*.tar"], packageCommand: [process.execPath, "package.mjs"], artifactCheckCommand: [process.execPath, "--version"] }),
    containers: [new ContainerTarget({ registry: "ghcr.io", repository: "npr-test/widget", images: ["*.tar"] })],
    containerPublisher: new OciContainerPublisher({ fetch: registry.fetch }),
    ...options,
  });
  const store = registry.repository("npr-test/widget");
  const env = { ...project.environment, GITHUB_ACTOR: "bot", GH_TOKEN: "test-token" };
  const options = { ...project.options, env };
  return { project, options, hosted, registry, store, workflow };
}

test("images are checked before the tag, published after the GitHub Release, and verified", unix, async (t) => {
  const { project, options, hosted, registry, store, workflow } = await containerProject(t);
  const seen = [];
  registry.onRequest = async (method) => {
    seen.push({ method, tag: (await project.git("tag", "--list")).trim(), assets: hosted.assets.size });
  };
  const released = await release(workflow(), options);
  assert.equal(released.verification, "verified");
  assert.equal(seen[0].tag, "");
  for (const { method, tag, assets } of seen) if (method !== "GET" && method !== "HEAD") assert.deepEqual([tag, assets], ["v1.2.0", hosted.assets.size]);
  const published = store.tags.get("1.2.0");
  assert.deepEqual(released.containers, [{ registry: "ghcr.io", repository: "npr-test/widget", digest: published }]);
  assert.deepEqual([...store.tags.keys()].sort(), ["1.2", "1.2.0", "latest"]);
  assert.equal(JSON.parse(store.manifests.get(published).bytes).manifests.length, 2);
  const services = { containerPublisher: new OciContainerPublisher({ fetch: registry.fetch }) };
  assert.equal((await verify({ ...options, services })).verification, "verified");
  store.tags.delete("1.2.0");
  await assert.rejects(verify({ ...options, services }), /doesn't hold the index/u);
  store.tags.set("1.2.0", "sha256:moved");
  await assert.rejects(verify({ ...options, services }), /doesn't hold the index/u);
});

test("a conflicting version tag stops the release before the tag exists", unix, async (t) => {
  const { project, options, hosted, store, workflow } = await containerProject(t);
  store.tags.set("1.2.0", "sha256:other");
  store.manifests.set("sha256:other", {});
  await assert.rejects(prepare(workflow(), options), /a published version is never replaced\./u);
  assert.equal(await project.git("tag", "--list"), "");
  assert.equal(hosted.release, null);
});

test("a rerun publishes only what a failed registry lacks", unix, async (t) => {
  const { options, registry, store, workflow } = await containerProject(t);
  const released = workflow({ development: null });
  registry.fail = (method) => method === "PUT" ? 500 : undefined;
  await assert.rejects(release(released, options), /Container publication failed for 1 of 1 registries/u);
  assert.equal(store.tags.size, 0);
  // The retained record names what the release meant to publish, so verification fails too.
  const services = { containerPublisher: new OciContainerPublisher({ fetch: registry.fetch }) };
  await assert.rejects(verify({ ...options, services }), /doesn't hold the index/u);
  registry.fail = undefined;
  assert.equal((await release(released, options)).verification, "verified");
  assert.equal(store.tags.size, 3);
});

test("channel and prerelease builds check the images and publish none", unix, async (t) => {
  for (const version of ["next", "1.2.0-rc.1"]) {
    const { project, options, hosted, registry, workflow } = await containerProject(t);
    await project.git("tag", "v1.1.0");
    await project.git("push", "--quiet", "origin", "v1.1.0");
    const released = await release(workflow({ channels: { next: new Channel() } }), { ...options, version });
    assert.equal(released.containers, undefined);
    assert.ok(hosted.assets.has("widget-amd64.tar"), version);
    assert.deepEqual(registry.requests, []);
  }
});

test("preflight checks registry access", unix, async (t) => {
  const { project, options, registry, workflow } = await containerProject(t);
  const report = await preflight(workflow(), options);
  assert.ok(report.checks.includes("Verified container read access to ghcr.io/npr-test/widget"), report.checks.join("\n"));
  assert.ok(registry.requests.every(({ method }) => method === "GET"));
  const channel = await preflight(workflow({ channels: { next: new Channel() } }), { ...options, version: "next" });
  assert.ok(channel.checks.includes("Skipped containers: channel next publishes no image"));
  await assert.rejects(preflight(workflow(), project.options), /Set GITHUB_ACTOR and GH_TOKEN to log in to ghcr\.io\./u);
});

// A `gh` and a registry for the real command line, keeping their state in files.
const fakeGh = `#!/usr/bin/env node
const { createHash } = require("node:crypto");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { basename } = require("node:path");
const file = process.env.FAKE_HOSTED;
const releases = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const args = process.argv.slice(2);
if (args[0] === "api") {
  const found = releases[args.at(-1).split("/").at(-1)];
  process.stdout.write(found ? "HTTP/2.0 200 OK\\n\\n" + JSON.stringify(found) : "HTTP/2.0 404 Not Found\\n\\n{}");
  process.exit(found ? 0 : 1);
}
const asset = { name: basename(args[3]), digest: "sha256:" + createHash("sha256").update(readFileSync(args[3])).digest("hex") };
if (args[1] === "create") releases[args[2]] = { tag_name: args[2], name: args[args.indexOf("--title") + 1],
  body: readFileSync(args[args.indexOf("--notes-file") + 1], "utf8"), draft: false, prerelease: args.includes("--prerelease"), assets: [asset] };
else releases[args[2]].assets.push(asset);
writeFileSync(file, JSON.stringify(releases));
`;

const registryShim = `import { appendFileSync } from "node:fs";
import process from "node:process";
import { fakeRegistry } from ${JSON.stringify(url("./helpers/registry.js"))};
const registry = fakeRegistry();
registry.onRequest = (method, url) => appendFileSync(process.env.FAKE_REGISTRY, method + " " + url.pathname + "\\n");
globalThis.fetch = registry.fetch;
`;

test("the command line publishes the images of a configured source-only release", unix, async (t) => {
  const { project, options } = await containerProject(t);
  const outside = join(project.directory, "cli");
  await mkdir(outside);
  await writeFile(join(outside, "gh"), fakeGh);
  await chmod(join(outside, "gh"), 0o755);
  await writeFile(join(outside, "registry.mjs"), registryShim);
  await project.write("npr.config.js", `import { command } from ${JSON.stringify(url("../dist/command.js"))};
import { ContainerTarget, GitHubReleaseHost, IntrideaChangelog, ReleaseAssets, ReleaseWorkflow } from ${JSON.stringify(url("../dist/index.js"))};

export default new ReleaseWorkflow({
  changelog: new IntrideaChangelog(), publisher: null, host: new GitHubReleaseHost(command, "npr-test/widget"),
  assets: new ReleaseAssets({ files: ["dist/*.tar"], packageCommand: [process.execPath, "package.mjs"], artifactCheckCommand: [process.execPath, "--version"] }),
  containers: [new ContainerTarget({ registry: "ghcr.io", repository: "npr-test/widget", images: ["*.tar"] })],
});
`);
  await project.commit("Configure containers");
  const log = join(outside, "registry.log");
  const npr = (...args) => spawnSync(process.execPath,
    ["--import", pathToFileURL(join(outside, "registry.mjs")).href, fileURLToPath(url("../bin/npr.js")), ...args, "--artifact-directory", project.artifactDirectory], {
      cwd: project.cwd, encoding: "utf8",
      env: { ...options.env, PATH: `${outside}${delimiter}${process.env.PATH}`, FAKE_HOSTED: join(outside, "hosted.json"), FAKE_REGISTRY: log },
    });
  const result = npr("release");
  assert.equal(result.status, 0, `signal: ${result.signal}\n${result.stderr}`);
  assert.match(result.stdout, /published container ghcr\.io\/npr-test\/widget:1\.2\.0, 1\.2, latest/u);
  const requests = (await readFile(log, "utf8")).trim().split("\n");
  assert.deepEqual(requests.filter((line) => line.startsWith("PUT /v2/npr-test/widget/manifests/")).map((line) => line.split("/").at(-1)).slice(-3),
    ["1.2.0", "1.2", "latest"]);
});
