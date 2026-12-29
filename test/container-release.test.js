import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
  await writeImage(\`dist/widget-\${architecture}.tar\`, { architecture, content: process.env.NPR_RELEASE_VERSION, layers: undefined });
}
`;
// The same, on Alpine.
const alpineScript = packageScript.replace("layers: undefined", `layers: [
    [["usr/lib/os-release", "ID=alpine\\nVERSION_ID=3.25.1\\n"], ["lib/apk/db/installed", "P:musl\\nV:1.2.6-r2\\nA:" + architecture + "\\nL:MIT\\n\\n"]],
  ]`);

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

/** The container project, with images on Alpine, a dependency, and a generated SBOM. */
async function describedProject(t) {
  const fixture = await containerProject(t);
  const { project, workflow } = fixture;
  const manifest = { ...JSON.parse(await readFile(join(project.cwd, "package.json"), "utf8")), dependencies: { runtime: "^1.0.0" } };
  await project.write("package.json", JSON.stringify(manifest, null, 2) + "\n");
  await project.write("package-lock.json", JSON.stringify({
    name: manifest.name, version: manifest.version, lockfileVersion: 3, requires: true,
    packages: { "": manifest, "node_modules/runtime": { version: "1.0.0", resolved: "https://registry.npmjs.org/runtime/-/runtime-1.0.0.tgz", integrity: `sha512-${"A".repeat(86)}==` } },
  }, null, 2) + "\n");
  await project.write("package.mjs", alpineScript);
  await project.commit("Describe the images");
  // The dependency is in no registry, so the archive check installs the package alone.
  const run = async (program, args, more = {}) => {
    if (program !== "npm" || args[0] !== "install") return project.run(program, args, more);
    const target = join(more.cwd, "node_modules", manifest.name);
    await mkdir(target, { recursive: true });
    return project.run("tar", ["-xf", args.find((arg) => arg.endsWith(".tgz")), "-C", target, "--strip-components", "1"]);
  };
  return { ...fixture, options: { ...fixture.options, run }, workflow: (options) => workflow({ development: null, sbom: { generate: "cyclonedx" }, ...options }) };
}
const image = (repository, images) => new ContainerTarget({ registry: "ghcr.io", repository, images });

test("a generated SBOM lists the images, and is an asset that no image glob selects", unix, async (t) => {
  const { project, options, hosted, store, workflow } = await describedProject(t);
  const released = workflow({ containers: [image("npr-test/widget", ["*"]), image("npr-test/mirror", ["widget-amd64.tar"])] });
  await prepare(released, options);
  const retained = join(project.artifactDirectory, "assets", "sbom.cdx.json");
  const bytes = await readFile(retained);
  const inventory = JSON.parse(await readFile(join(project.artifactDirectory, "assets", "npr-test-widget-1.2.0.assets.json"), "utf8"));
  assert.deepEqual(inventory.files.map(({ name }) => name), ["sbom.cdx.json", "widget-amd64.tar", "widget-arm64.tar"]);
  assert.equal(await project.git("status", "--porcelain"), "");

  const state = await release(released, options);
  assert.equal(state.verification, "verified");
  assert.equal(state.sbom.name, "sbom.cdx.json");
  assert.deepEqual(hosted.assets.get("sbom.cdx.json"), bytes);
  const document = JSON.parse(bytes);
  const { name, version, purl } = document.metadata.component;
  assert.deepEqual({ name, version, purl }, { name: "@npr-test/widget", version: "1.2.0", purl: undefined });
  assert.deepEqual(document.components.map((component) => [component.type, component.name, component.version]).sort(), [
    ["container", "ghcr.io/npr-test/mirror", "1.2.0"], ["container", "ghcr.io/npr-test/widget", "1.2.0"], ["container", "ghcr.io/npr-test/widget", "1.2.0"],
    ["library", "musl", "1.2.6-r2"], ["library", "musl", "1.2.6-r2"], ["library", "runtime", "1.0.0"], ["operating-system", "alpine", "3.25.1"],
  ]);
  // The digests are those in the registry.
  const digests = JSON.parse(store.manifests.get(store.tags.get("1.2.0")).bytes).manifests.map(({ digest }) => digest);
  for (const digest of digests) assert.ok(document.components.some((component) => component["bom-ref"].startsWith(`pkg:oci/widget@${digest}?`)), digest);
});

test("an image that npr cannot describe, and an asset with the name of the SBOM, stop the release before the tag", unix, async (t) => {
  const { project, options, hosted, registry, workflow } = await describedProject(t);
  const head = (await project.git("rev-parse", "HEAD")).trim();
  const stopped = async (configured, message) => {
    await assert.rejects(release(configured, options), message);
    assert.equal((await project.git("ls-remote", "--tags", "origin")).trim(), "");
    assert.deepEqual([hosted.release, registry.requests.filter(({ method }) => method !== "GET" && method !== "HEAD")], [null, []]);
  };
  const assets = (files, packageCommand) => new ReleaseAssets({ files, packageCommand, artifactCheckCommand: [process.execPath, "--version"] });
  await stopped(workflow({ containers: undefined, assets: assets(["dist/sbom.cdx.json"], [process.execPath, "-e", 'require("fs").mkdirSync("dist", { recursive: true }); require("fs").writeFileSync("dist/sbom.cdx.json", "{}")']) }),
    { message: "Release asset dist/sbom.cdx.json has the name of the generated SBOM; rename it or leave it out of the ReleaseAssets files." });
  await project.git("reset", "--hard", head);
  await project.write("package.mjs", alpineScript.replace("ID=alpine", "ID=fedora").replace("lib/apk/db/installed", "var/lib/rpm/Packages"));
  await project.commit("Use Fedora");
  await stopped(workflow(), /^Error: Cannot describe the container image widget-amd64\.tar in the SBOM\. npr cannot list .*, because npr cannot read var\/lib\/rpm\/Packages\./u);
});

/** Runs `gh attestation verify` against the digests that were signed, and records the names it was asked about. */
function attestationVerifier(run, signed) {
  const files = [];
  const verifier = async (program, args, options) => {
    if (program !== "gh" || args[0] !== "attestation") return run(program, args, options);
    const digest = createHash("sha256").update(await readFile(args[2])).digest("hex");
    files.push(digest);
    if (!signed.has(digest)) throw new Error("no attestation");
    return "";
  };
  return Object.assign(verifier, { files });
}

test("images are attested by their registry digest before any push, and verified by it", unix, async (t) => {
  const { project, options, hosted, registry, store, workflow } = await containerProject(t);
  const released = workflow({ development: null });
  // As in the reusable workflow, which sets the kinds for the whole job.
  const requested = { ...options, env: { ...options.env, NPR_ATTESTATIONS: "build-provenance" } };
  await prepare(released, requested);
  const lines = (await readFile(join(project.artifactDirectory, "attestation-subjects.txt"), "utf8")).trim().split("\n").map((line) => line.split("  "));
  assert.deepEqual(lines.map(([, name]) => name), [
    "npr-test-widget-1.2.0.tgz", "widget-amd64.tar", "widget-arm64.tar", "npr-test-widget-1.2.0.assets.json", "ghcr.io/npr-test/widget",
  ]);
  const [image] = lines.at(-1);
  assert.ok(registry.requests.every(({ method }) => method === "GET" || method === "HEAD"));
  await assert.rejects(release(released, requested), /the attest step produced no attestation ID\./u);
  assert.deepEqual([store.tags.size, hosted.release], [0, null]);
  const log = [];
  const state = await release(released, { ...requested, log: (line) => log.push(line), env: { ...requested.env, NPR_ATTESTATION_ID: "77", GITHUB_REPOSITORY: "npr-test/widget" } });
  assert.equal(`sha256:${image}`, store.tags.get("1.2.0"));
  assert.deepEqual(state.attestation.subjects, lines.map(([sha256, name]) => ({ name, sha256 })));
  assert.ok(log.includes("[npr] attested 4 files and 1 image (build-provenance): 77"), log.join("\n"));

  const services = { containerPublisher: new OciContainerPublisher({ fetch: registry.fetch }) };
  const signed = new Set(lines.map(([sha256]) => sha256));
  const run = attestationVerifier(options.run, signed);
  const check = (more = {}) => verify({ ...options, run, services, attestations: ["build-provenance"], ...more });
  assert.equal((await check({ log: (line) => log.push(line) })).verification, "verified");
  assert.deepEqual(run.files, lines.map(([sha256]) => sha256));
  assert.ok(log.includes("[npr] verified build-provenance attestations of 4 files and 1 image from npr-test/widget"));
  // A release made before images were attested has attestations of its files only.
  signed.delete(image);
  await assert.rejects(check(), /^Error: ghcr\.io\/npr-test\/widget has no valid build-provenance attestation from npr-test\/widget\.$/u);
  signed.add(image);
  await assert.rejects(check({ services: { containerPublisher: { verify() {} } } }), /The container publisher cannot read images/u);
  // An image that cannot be read is not reported as verified.
  registry.fail = () => 403;
  await assert.rejects(check(), /^Error: Cannot check the image ghcr\.io\/npr-test\/widget\. .*HTTP 403\.$/u);
  registry.fail = undefined;
  const digest = store.tags.get("1.2.0");
  const manifest = store.manifests.get(digest);
  store.manifests.set(digest, { ...manifest, bytes: "other" });
  await assert.rejects(check(), /The registry returned other bytes for sha256:/u);
  store.manifests.set(digest, manifest).set("sha256:moved", manifest);
  store.tags.set("1.2.0", "sha256:moved");
  await assert.rejects(check(), /Cannot check the image ghcr\.io\/npr-test\/widget\. 1\.2\.0 holds sha256:moved, not the image sha256:[0-9a-f]{64} of this release\./u);
  store.tags.delete("1.2.0");
  await assert.rejects(check(), /Cannot check the image ghcr\.io\/npr-test\/widget\. The registry has no tag 1\.2\.0\./u);
});

test("a publisher that pushes another image than it checked fails the release", unix, async (t) => {
  const { options, hosted, registry, workflow } = await containerProject(t);
  const other = `sha256:${"b".repeat(64)}`;
  const publisher = new OciContainerPublisher({ fetch: registry.fetch });
  const releasing = (publish) => release(workflow({
    development: null,
    containerPublisher: { check: (value) => publisher.check(value), publish, verify: () => "verified", access: async () => [] },
  }), options);
  await assert.rejects(releasing(async (value) => (await publisher.publish(value)).map((image) => ({ ...image, digest: other }))),
    /^Error: The container publisher published sha256:b{64} to ghcr\.io\/npr-test\/widget, but checked sha256:[0-9a-f]{64} before publication\.$/u);
  assert.ok(hosted.release);
  await assert.rejects(releasing(async () => []), /published no image to ghcr\.io\/npr-test\/widget, but checked sha256:/u);
  await assert.rejects(releasing(async (value) => [...await publisher.publish(value), { registry: "docker.io", repository: "npr-test/widget", digest: other }]),
    /published sha256:b{64} to docker\.io\/npr-test\/widget, but checked none before publication\./u);
  assert.equal((await releasing((value) => publisher.publish(value))).verification, "verified");
});

test("an image attestation needs a registry client that reads manifests", async () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const publisher = new OciContainerPublisher({ client: () => ({ manifestDigest: async () => digest }) });
  await assert.rejects(publisher.index({ registry: "ghcr.io", repository: "npr-test/widget", digest }, { version: "1.2.0", env: {} }),
    /The registry client cannot read a manifest\./u);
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
    assert.doesNotMatch(await readFile(join(project.artifactDirectory, "attestation-subjects.txt"), "utf8"), /ghcr\.io/u);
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
