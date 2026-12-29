import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  Channel, ContainerTarget, GitHubAction, GitHubReleaseHost, IntrideaChangelog, LocalExecutionProvider, NpmPackage, ReleaseAssets, ReleaseWorkflow,
  SBOM_FORMATS, SemanticReleaseWorkflow, ZipArchive, preflight, prepare, release, verify,
} from "../dist/index.js";
import { command } from "../dist/command.js";
import { readContainerArchive } from "../dist/container-archive.js";
import { sbomImages } from "../dist/container-images.js";
import { checkSbomGenerator, generateSbom } from "../dist/sbom-generator.js";
import { ReleaseTestProject } from "../dist/testing.js";
import { simulatedGitHub } from "./helpers/hosting.js";
import { digest, savedImage, tar } from "./helpers/registry.js";

const unix = { skip: process.platform === "win32" };
const NAME = "sbom.cdx.json";
const sbom = { generate: "cyclonedx" };
const lines = (value) => JSON.stringify(value, null, 2) + "\n";
const without = (object, ...fields) => Object.fromEntries(Object.entries(object).filter(([field]) => !fields.includes(field)));
const repository = { type: "git", url: "git+https://github.com/npr-test/widget.git" };
const scripts = { test: "node --check index.js", lint: "node --check index.js" };
const integrity = `sha512-${Buffer.alloc(64, 1).toString("base64")}`;
const locked = (name, version, more = {}) => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, integrity, ...more });
const lockfile = (packages) => ({ name: packages[""].name, version: packages[""].version, lockfileVersion: 3, requires: true, packages });

/** The files of a package with every kind of dependency. */
function widget(more = {}) {
  const manifest = {
    name: "@npr-test/widget", version: "1.2.0", type: "module", repository, scripts, files: ["index.js"],
    dependencies: { runtime: "^1.0.0", nick: "npm:real@^2.0.0" },
    devDependencies: { tool: "^1.0.0", host: "^3.0.0", shared: "^2.0.0" },
    peerDependencies: { host: ">=3", peer: "^1.0.0", maybe: "^1.0.0" },
    peerDependenciesMeta: { maybe: { optional: true } },
    optionalDependencies: { extra: "^1.0.0" },
    ...more,
  };
  return {
    "package.json": manifest,
    "package-lock.json": lockfile({
      "": manifest,
      "node_modules/runtime": locked("runtime", "1.0.0", { dependencies: { shared: "^1.0.0" } }),
      "node_modules/runtime/node_modules/shared": locked("shared", "1.0.0"),
      "node_modules/nick": locked("real", "2.0.0", { name: "real" }),
      "node_modules/tool": locked("tool", "1.0.0", { dev: true, dependencies: { "tool-helper": "^1.0.0" } }),
      "node_modules/tool-helper": locked("tool-helper", "1.0.0", { dev: true }),
      "node_modules/shared": locked("shared", "2.0.0", { dev: true }),
      "node_modules/host": locked("host", "3.1.0", { dev: true, dependencies: { "host-helper": "^1.0.0" }, peerDependencies: { shared: "^2.0.0", unlisted: "*" }, peerDependenciesMeta: { unlisted: { optional: true } } }),
      "node_modules/host-helper": locked("host-helper", "1.0.0", { dev: true }),
      "node_modules/peer": locked("peer", "1.0.0", { peer: true }),
      "node_modules/extra": locked("extra", "1.0.0", { devOptional: true, optionalDependencies: { "extra-other": "1.0.0" } }),
    }),
  };
}
const LISTED = ["extra@1.0.0", "host-helper@1.0.0", "host@3.1.0", "peer@1.0.0", "real@2.0.0", "runtime@1.0.0", "shared@1.0.0", "shared@2.0.0"];

/**
 * The files of a repository with two packages to release. The root, a private tool, and the development dependencies
 * need packages of their own, and the tool turns on an optional peer of a runtime dependency.
 */
function workspaces() {
  const shared = { version: "1.2.0", repository, files: ["index.js"] };
  const root = { name: "@npr-test/widget", version: "1.2.0", private: true, scripts, workspaces: ["packages/*"], dependencies: { "root-only": "^1.0.0" }, devDependencies: { tool: "^1.0.0" } };
  const packages = {
    "packages/one": { name: "@npr-test/one", ...shared, dependencies: { "@npr-test/two": "^1.2.0", runtime: "^1.0.0" }, devDependencies: { tool: "^1.0.0" } },
    "packages/two": { name: "@npr-test/two", ...shared, dependencies: { deep: "^1.0.0" }, devDependencies: { "@npr-test/three": "1.2.0" } },
    "packages/three": { name: "@npr-test/three", version: "1.2.0", private: true, dependencies: { "three-only": "^1.0.0", plugin: "^1.0.0" } },
  };
  return {
    "package.json": root,
    ...Object.fromEntries(Object.entries(packages).map(([path, manifest]) => [`${path}/package.json`, manifest])),
    "package-lock.json": lockfile({
      "": root, ...packages,
      ...Object.fromEntries(Object.entries(packages).map(([path, { name }]) => [`node_modules/${name}`, { resolved: path, link: true }])),
      ...Object.fromEntries(["deep", "root-only", "three-only", "plugin"].map((name) => [`node_modules/${name}`, locked(name, "1.0.0")])),
      "node_modules/runtime": locked("runtime", "1.0.0", { peerDependencies: { plugin: "^1.0.0" }, peerDependenciesMeta: { plugin: { optional: true } } }),
      "node_modules/tool": locked("tool", "1.0.0", { dev: true, dependencies: { "tool-helper": "^1.0.0" } }),
      "node_modules/tool-helper": locked("tool-helper", "1.0.0", { dev: true }),
    }),
  };
}

async function fixture(t, files) {
  const cwd = await mkdtemp(join(tmpdir(), "npr-generated-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const write = async (path, value) => {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), lines(value));
  };
  for (const [path, value] of Object.entries(files)) await write(path, value);
  const packages = { cwd, project: new NpmPackage(cwd, command), run: (program, args, options) => command(program, args, { cwd, ...options }) };
  const generate = async (more = {}) => {
    const { bytes } = await generateSbom({ ...packages, env: {}, epoch: "1700000000", ...more });
    return { bytes, document: JSON.parse(bytes) };
  };
  return { cwd, write, packages, generate };
}

const refs = (document) => document.components.map((component) => component["bom-ref"]).sort();
const needs = (document, ref) => document.dependencies.find((dependency) => dependency.ref === ref).dependsOn.toSorted();

async function releaseProject(t, files = widget()) {
  const project = await ReleaseTestProject.create();
  t.after(() => project.dispose());
  for (const [path, value] of Object.entries(files)) {
    await project.write(path, lines(value));
    if (path.endsWith("package.json")) await project.write(join(dirname(path), "index.js"), "export const widget = true;\n");
  }
  await project.write(".gitignore", "/node_modules\n");
  await project.write("CHANGELOG.md", "# Changelog\n\n## 1.2.0 (Next)\n\n- Ship an SBOM.\n- Your contribution here.\n");
  await project.commit("feat: ship an SBOM");
  // The archive check installs the package. The dependencies are not in a registry, so only the archive is unpacked.
  const execute = async (program, args, more = {}) => {
    if (program !== "npm" || args[0] !== "install") return project.run(program, args, { ...more, env: { ...more.env, npm_config_offline: "true" } });
    for (const archive of args.filter((arg) => arg.endsWith(".tgz"))) {
      const { name } = JSON.parse(await project.run("tar", ["-xOf", archive, "package/package.json"]));
      const target = join(more.cwd, "node_modules", name);
      await mkdir(target, { recursive: true });
      await project.run("tar", ["-xf", archive, "-C", target, "--strip-components", "1"]);
    }
    return "";
  };
  const hosted = { release: null, assets: new Map() };
  const run = simulatedGitHub(execute, hosted);
  const config = { publisher: project.publisher, host: new GitHubReleaseHost(run, "npr-test/widget"), sbom };
  const workflow = (more = {}) => new ReleaseWorkflow({ ...config, changelog: new IntrideaChangelog(), ...more });
  const options = (more = {}, env = {}) => ({ ...project.options, run: execute, ...more, env: { ...project.environment, GITHUB_REPOSITORY: "npr-test/widget", ...env } });
  const status = () => project.git("status", "--porcelain", "--ignored");
  const unchanged = async (head) => {
    assert.equal(await project.git("rev-parse", "HEAD"), head);
    assert.equal(await status(), "");
    assert.equal(hosted.release, null);
    assert.equal((await project.git("ls-remote", "--tags", "origin")).trim(), "");
  };
  return { project, execute, hosted, config, workflow, options, status, unchanged };
}

test("a generated SBOM describes the released package and what its users get", unix, async (t) => {
  const { project, execute, hosted, workflow, options, status } = await releaseProject(t);
  const log = [];
  await preflight(workflow(), options({ log: (line) => log.push(line) }));
  assert.ok(log.some((line) => /Verified SBOM generation: npm \d+\.\d+\.\d+ and package-lock\.json/u.test(line)), log.join("\n"));
  const provider = new LocalExecutionProvider(project.environment);
  const outputs = [];
  provider.output = async (...output) => { outputs.push(output); };
  await prepare(workflow(), options({ provider }, { NPR_ATTESTATIONS: "sbom" }));
  assert.deepEqual(outputs, [["sbom", join(project.artifactDirectory, "sbom", NAME)]]);
  assert.equal(await status(), "");
  const prepared = await readFile(join(project.artifactDirectory, "sbom", NAME));
  assert.match(await readFile(join(project.artifactDirectory, "attestation-subjects.txt"), "utf8"), / {2}sbom\.cdx\.json\n/u);

  const state = await release(workflow(), options({ provider }, { NPR_ATTESTATIONS: "sbom", NPR_SBOM_ATTESTATION_ID: "78" }));
  assert.equal(state.sbom.name, NAME);
  assert.equal(state.sbom.predicateType, "https://cyclonedx.org/bom");
  const bytes = hosted.assets.get(NAME);
  assert.deepEqual(bytes, prepared);
  const document = JSON.parse(bytes);
  assert.equal(document.bomFormat, "CycloneDX");
  const { name, version, purl, type } = document.metadata.component;
  assert.deepEqual({ name, version, purl, type }, { name: "@npr-test/widget", version: "1.2.0", purl: "pkg:npm/%40npr-test/widget@1.2.0", type: "library" });
  const time = Number(await project.git("show", "-s", "--format=%ct", `${state.releaseCommit}^`));
  assert.equal(document.metadata.timestamp, new Date(time * 1000).toISOString().replace(".000Z", "Z"));
  assert.deepEqual(refs(document), LISTED);
  assert.equal(bytes.toString().includes(project.directory), false);
  await verify(options({ services: project.services }));

  // A fresh runner generates the same bytes, and finds them on the release.
  await project.git("reset", "--hard", `${state.releaseCommit}^`);
  await rm(project.artifactDirectory, { recursive: true });
  assert.deepEqual((await release(workflow(), options())).sbom, state.sbom);
  // Another npm can write other bytes, which do not replace the attached ones.
  await project.git("reset", "--hard", `${state.releaseCommit}^`);
  await rm(project.artifactDirectory, { recursive: true });
  const other = async (program, args, more) => {
    const result = await execute(program, args, more);
    if (args[0] === "sbom") await writeFile(more.output, (await readFile(more.output, "utf8")).replace('"vendor": "npm"', '"vendor": "other"'));
    return result;
  };
  await assert.rejects(release(workflow(), options({ run: other })),
    /already has another sbom\.cdx\.json, which is not replaced\. Retry with the retained artifacts, or with the npm version that generated it\.$/u);
});

test("the version in a generated SBOM is the released one, also of a prerelease or a channel", unix, async (t) => {
  for (const [version, expected, files] of [
    ["1.3.0", /^1\.3\.0$/u], ["1.2.0-beta.1", /^1\.2\.0-beta\.1$/u, widget({ version: "1.2.0-beta.1" })], ["next", /^1\.2\.0-next\.\d+$/u],
    ["preview", /^1\.2\.0-preview\.\d+$/u],
  ]) {
    const { hosted, workflow, options } = await releaseProject(t, files);
    const channels = { next: new Channel({ destinations: ["github", "npm"] }), preview: new Channel({ destinations: ["github"] }) };
    const state = await release(workflow({ channels }), options({ version }));
    assert.match(state.version, expected);
    const { component } = JSON.parse(hosted.assets.get(NAME)).metadata;
    // The registry has no build that is only attached to the GitHub Release.
    assert.deepEqual([component.version, component.purl], [state.version, version === "preview" ? undefined : `pkg:npm/%40npr-test/widget@${state.version}`]);
  }
});

test("a release adds the CycloneDX files that its build writes", unix, async (t) => {
  const file = { bomFormat: "CycloneDX", specVersion: "1.6", components: [{ type: "library", name: "musl", version: "1.2.5" }] };
  const script = `require("fs").mkdirSync("build", { recursive: true }); require("fs").writeFileSync("build/linked.cdx.json", ${JSON.stringify(JSON.stringify(file))});`;
  const include = ["build/*.cdx.json"];
  const added = "linked.cdx.json#/components/0";
  for (const assets of [undefined, new ReleaseAssets({ files: ["build/linked.cdx.json"], packageCommand: ["node", "-e", script], artifactCheckCommand: ["true"] })]) {
    const { project, hosted, workflow, options } = await releaseProject(t);
    await project.write(".gitignore", "/node_modules\n/build\n");
    await project.commit("chore: ignore the build");
    const head = await project.git("rev-parse", "HEAD");
    const more = { sbom: { ...sbom, include }, ...(assets ? { assets } : {}) };
    // The files need not exist yet.
    await preflight(workflow(more), options());
    const missing = workflow({ ...more, sbom: { ...sbom, include: ["build/none.cdx.json"] } });
    // A dry run stops after preparation.
    for (const run of [prepare, release]) {
      await assert.rejects(run(missing, options()), { message: "sbom include build/none.cdx.json matches no file. The project must build it before the SBOM is generated." });
      assert.equal(hosted.release, null);
      assert.equal((await project.git("ls-remote", "--tags", "origin")).trim(), "");
      await project.git("reset", "--hard", head.trim());
      await rm(project.artifactDirectory, { recursive: true, force: true });
    }
    if (!assets) await project.write("build/linked.cdx.json", lines(file));
    await release(workflow(more), options());
    const document = JSON.parse(hosted.assets.get(NAME));
    assert.ok(refs(document).includes(added));
    assert.ok(needs(document, "@npr-test/widget@1.2.0").includes(added));
  }
});

test("a semantic release generates an SBOM of the version that it selects", unix, async (t) => {
  const { project, hosted, config, options } = await releaseProject(t, widget({ version: "1.1.0" }));
  await project.write("CHANGELOG.md", "# Changelog\n");
  await project.commit("chore: release 1.1.0");
  await project.git("tag", "v1.1.0", "HEAD");
  await project.git("push", "origin", "v1.1.0");
  await project.write("index.js", "export const widget = 2;\n");
  await project.commit("feat: another widget");
  const state = await release(new SemanticReleaseWorkflow(config), options());
  assert.equal(state.version, "1.2.0");
  assert.equal(JSON.parse(hosted.assets.get(NAME)).metadata.component.version, "1.2.0");
});

test("several packages under one version share a generated SBOM", unix, async (t) => {
  const { project, hosted, workflow, options } = await releaseProject(t, workspaces());
  // npr finds the installed workspaces, which are links.
  await mkdir(join(project.cwd, "node_modules", "@npr-test"), { recursive: true });
  for (const name of ["one", "two", "three"]) await symlink(join("..", "..", "packages", name), join(project.cwd, "node_modules", "@npr-test", name));
  // npr publishes two before one, which needs it. The main component is still the first of the list.
  await release(workflow({ workspaces: ["@npr-test/one", "@npr-test/two"] }), options({ version: "1.3.0" }));
  const document = JSON.parse(hosted.assets.get(NAME));
  assert.equal(document.metadata.component.purl, "pkg:npm/%40npr-test/one@1.3.0");
  assert.deepEqual(refs(document), ["@npr-test/two@1.3.0", "deep@1.0.0", "runtime@1.0.0"]);
  const { name, version, purl, type } = document.components.find((component) => component["bom-ref"] === "@npr-test/two@1.3.0");
  assert.deepEqual({ name, version, purl, type }, { name: "@npr-test/two", version: "1.3.0", purl: "pkg:npm/%40npr-test/two@1.3.0", type: "library" });
  assert.deepEqual(needs(document, "@npr-test/one@1.3.0"), ["@npr-test/two@1.3.0", "runtime@1.0.0"]);
  assert.deepEqual(document.dependencies.map(({ ref }) => ref).sort(), [...refs(document), "@npr-test/one@1.3.0"].sort());
  assert.equal(hosted.release.assets.filter((asset) => asset.name === NAME).length, 1);
});

test("the first workspace of the list is the main component, and only released ones count", async (t) => {
  const { generate } = await fixture(t, workspaces());
  const { document } = await generate({ workspaces: ["@npr-test/two", "@npr-test/one"] });
  assert.equal(document.metadata.component["bom-ref"], "@npr-test/two@1.2.0");
  assert.deepEqual(refs(document), ["@npr-test/one@1.2.0", "deep@1.0.0", "runtime@1.0.0"]);
  assert.deepEqual(refs((await generate({ workspaces: ["@npr-test/two"] })).document), ["deep@1.0.0"]);
});

test("the same lockfile gives the same bytes in another directory, at another time, and with other npm settings", async (t) => {
  const [one, other] = [await fixture(t, widget()), await fixture(t, widget())];
  const first = await one.generate();
  await delay(1100);
  // Each of these makes npm fail, or changes what it lists, also in the npm configuration of the user.
  const env = {
    npm_config_workspace: "other", NPM_CONFIG_GLOBAL: "true", npm_config_location: "global", Npm_Config_Usage: "true", npm_config_omit: "optional",
    npm_config_sbom_type: "application",
  };
  const settings = "workspace=other\nglobal=true\nlocation=global\nusage=true\nomit[]=optional\n";
  const home = await fixture(t, {});
  await mkdir(join(home.cwd, "etc"));
  for (const path of ["hostile.npmrc", ".npmrc", "etc/npmrc"]) await writeFile(join(home.cwd, path), settings);
  for (const hostile of [
    env, { npm_config_userconfig: join(home.cwd, "hostile.npmrc") }, { npm_config_globalconfig: join(home.cwd, "hostile.npmrc") },
    // On Windows these are the same variables as those that npr sets.
    { NPM_CONFIG_USERCONFIG: join(home.cwd, "hostile.npmrc"), NPM_CONFIG_GLOBALCONFIG: join(home.cwd, "hostile.npmrc") },
    { HOME: home.cwd, USERPROFILE: home.cwd }, { PREFIX: home.cwd },
  ]) {
    const run = (program, args, options) => {
      if (args[0] !== "sbom") return other.packages.run(program, args, options);
      assert.ok(args.includes("--offline"));
      return other.packages.run(program, args, { ...options, env: { ...hostile, ...options.env } });
    };
    assert.deepEqual((await other.generate({ run, env: hostile })).bytes, first.bytes);
  }
  assert.equal(first.document.metadata.timestamp, "2023-11-14T22:13:20Z");
  assert.match(first.document.serialNumber, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  assert.equal(first.bytes.toString(), lines(first.document));
  for (const path of [one.cwd, other.cwd, tmpdir()]) assert.equal(first.bytes.toString().includes(path), false);
  const later = await one.generate({ epoch: "1700000001" });
  assert.notEqual(later.document.serialNumber, first.document.serialNumber);
  assert.deepEqual({ ...later.document, serialNumber: "", metadata: "" }, { ...first.document, serialNumber: "", metadata: "" });
});

test("a generated SBOM lists runtime, optional and peer dependencies, and the version that each one gets", async (t) => {
  const { cwd, packages, generate } = await fixture(t, widget());
  const directories = [];
  const { document } = await generate({ run: (program, args, options) => {
    if (args[0] === "sbom") directories.push(options.cwd);
    return packages.run(program, args, options);
  } });
  assert.deepEqual(refs(document), LISTED);
  assert.deepEqual(needs(document, "@npr-test/widget@1.2.0"), ["extra@1.0.0", "host@3.1.0", "peer@1.0.0", "real@2.0.0", "runtime@1.0.0"]);
  assert.deepEqual(needs(document, "runtime@1.0.0"), ["shared@1.0.0"]);
  const component = (ref) => document.components.find((candidate) => candidate["bom-ref"] === ref);
  assert.equal(component("extra@1.0.0").scope, "optional");
  assert.equal(component("host@3.1.0").scope, "required");
  assert.deepEqual([component("real@2.0.0").name, component("real@2.0.0").purl], ["real", "pkg:npm/real@2.0.0"]);
  // npm ran in a directory that is gone, and the project has no new file.
  assert.equal(directories.length, 1);
  await assert.rejects(readdir(directories[0]), { code: "ENOENT" });
  assert.deepEqual((await readdir(cwd)).sort(), ["package-lock.json", "package.json"]);
});

test("a generated SBOM lists dependencies from a file, a directory and Git, without the paths in the checkout", async (t) => {
  const manifest = { name: "widget", version: "1.0.0", dependencies: { packed: "file:vendor/packed-1.0.0.tgz", linked: "file:local/linked", fetched: "github:npr-test/fetched", cloned: "git+file:///checkouts/cloned" } };
  const { generate } = await fixture(t, {
    "package.json": manifest,
    "package-lock.json": lockfile({
      "": manifest, "node_modules/packed": locked("packed", "1.0.0", { resolved: "file:vendor/packed-1.0.0.tgz" }),
      "node_modules/fetched": { version: "2.0.0", resolved: `git+ssh://git@github.com/npr-test/fetched.git#${"0".repeat(40)}` },
      "node_modules/cloned": { version: "4.0.0", resolved: `git+file:///checkouts/cloned#${"0".repeat(40)}` },
      "node_modules/linked": { resolved: "local/linked", link: true }, "local/linked": { version: "3.0.0" },
    }),
  });
  const { bytes, document } = await generate();
  assert.deepEqual(refs(document), ["cloned@4.0.0", "fetched@2.0.0", "linked@3.0.0", "packed@1.0.0"]);
  assert.doesNotMatch(bytes.toString(), /vendor\/|checkouts/u);
});

test("a directory that npm cannot list fails before anything changes", async (t) => {
  const manifest = { name: "widget", version: "1.0.0", dependencies: { linked: "file:../linked" } };
  const { write, packages, generate } = await fixture(t, { "package.json": manifest });
  const lock = (more) => write("package-lock.json", lockfile({
    "": manifest, "node_modules/linked": { resolved: "../linked", link: true }, "../linked": more, "node_modules/deep": locked("deep", "1.0.0"),
  }));
  await lock({ version: "1.0.0" });
  assert.deepEqual(refs((await generate()).document), ["linked@1.0.0"]);
  await lock({ version: "1.0.0", dependencies: { deep: "^1.0.0" } });
  await assert.rejects(checkSbomGenerator(packages), {
    message: "linked is in ../linked, outside the directory of package-lock.json, so npm cannot list its dependencies in an SBOM. Move it into the repository, or publish it.",
  });
  await lock({});
  await assert.rejects(checkSbomGenerator(packages), {
    message: "Generating an SBOM needs a version in the package.json of linked. Add one, and commit package-lock.json after npm install.",
  });
});

test("a dependency is optional only if no released package requires it", async (t) => {
  const manifest = {
    name: "widget", version: "1.0.0", dependencies: { watcher: "^1.0.0" }, peerDependencies: { native: "^1.0.0" }, devDependencies: { native: "^1.0.0" },
  };
  const { packages, generate } = await fixture(t, {
    "package.json": manifest,
    "package-lock.json": lockfile({
      "": manifest,
      "node_modules/watcher": locked("watcher", "1.0.0", { optionalDependencies: { native: "^1.0.0", extra: "^1.0.0" }, dependencies: { nested: "^1.0.0" } }),
      // npm marks what is optional or for development, but not what an unreleased package requires.
      "node_modules/native": locked("native", "1.0.0", { devOptional: true }),
      "node_modules/extra": locked("extra", "1.0.0", { dependencies: { nested: "^2.0.0" } }),
      "node_modules/extra/node_modules/nested": locked("nested", "2.0.0", { optional: true }),
      "node_modules/nested": locked("nested", "1.0.0"),
    }),
  });
  const { document } = await generate();
  assert.deepEqual(Object.fromEntries(document.components.map((component) => [component["bom-ref"], component.scope])), {
    "extra@1.0.0": "optional", "native@1.0.0": "required", "nested@1.0.0": "required", "nested@2.0.0": "optional", "watcher@1.0.0": "required",
  });
  // npm 10 repeats a package that is in several directories.
  const run = async (program, args, options) => {
    if (args[0] !== "sbom") return packages.run(program, args, options);
    await packages.run(program, args, options);
    const repeated = JSON.parse(await readFile(options.output, "utf8"));
    repeated.components.push(...repeated.components);
    repeated.dependencies.push(...repeated.dependencies);
    for (const dependency of repeated.dependencies) dependency.dependsOn.push(...dependency.dependsOn);
    await writeFile(options.output, JSON.stringify(repeated));
  };
  assert.deepEqual((await generate({ run })).document, document);
});

test("npm-shrinkwrap.json has the versions only for an npm that reads it", async (t) => {
  const manifest = { name: "widget", version: "1.0.0", dependencies: { runtime: "^1.0.0" } };
  const versions = (version, packages = { "": manifest }) => lockfile({ ...packages, "node_modules/runtime": locked("runtime", version) });
  const { cwd, write, packages, generate } = await fixture(t, { "package.json": manifest, "npm-shrinkwrap.json": versions("1.0.1") });
  const using = (npm) => ({ run: async (program, args, options) => args[0] === "--version" ? `${npm}\n` : packages.run(program, args, options) });
  assert.equal(await checkSbomGenerator({ ...packages, ...using("11.0.0") }), "npm 11.0.0 and npm-shrinkwrap.json");
  assert.deepEqual(refs((await generate(using("11.0.0"))).document), ["runtime@1.0.1"]);
  await assert.rejects(checkSbomGenerator({ ...packages, ...using("12.0.0") }), {
    message: "npm 12.0.0 does not read npm-shrinkwrap.json. Rename it to package-lock.json and commit it.",
  });
  await write("package-lock.json", versions("1.0.2"));
  assert.deepEqual(refs((await generate(using("11.0.0"))).document), ["runtime@1.0.1"]);
  assert.deepEqual(refs((await generate(using("12.0.0"))).document), ["runtime@1.0.2"]);
  // A package in a directory uses its own before that of the repository.
  await write("nested/package.json", manifest);
  await write("nested/npm-shrinkwrap.json", versions("1.0.3"));
  const project = new NpmPackage(join(cwd, "nested"), command);
  assert.deepEqual(refs((await generate({ ...using("11.0.0"), project })).document), ["runtime@1.0.3"]);
  await write("npm-shrinkwrap.json", versions("1.0.1", { "": without(manifest, "dependencies") }));
  await assert.rejects(checkSbomGenerator({ ...packages, ...using("11.0.0") }), {
    message: "npm-shrinkwrap.json is out of date: it does not have the dependencies in the package.json of widget. Run npm install and commit npm-shrinkwrap.json.",
  });
});

test("a release changes the version that its workspaces need, but not in npm-shrinkwrap.json", async (t) => {
  const files = workspaces();
  const one = files["packages/one/package.json"];
  const { write, packages, generate } = await fixture(t, { ...without(files, "package-lock.json"), "npm-shrinkwrap.json": files["package-lock.json"] });
  await write("packages/one/package.json", { ...one, version: "1.3.0", dependencies: { ...one.dependencies, "@npr-test/two": "^1.3.0" } });
  const run = async (program, args, options) => args[0] === "--version" ? "11.0.0" : packages.run(program, args, options);
  const { document } = await generate({ run, workspaces: ["@npr-test/one", "@npr-test/two"] });
  assert.equal(document.metadata.component["bom-ref"], "@npr-test/one@1.3.0");
});

test("a generated SBOM and the errors of npm have no credentials from a URL", async (t) => {
  const manifest = {
    name: "widget", version: "1.0.0", homepage: "https://user:secret@example.test/widget?token=secret",
    repository: { type: "git", url: "git+https://secret@github.com/npr-test/widget.git" },
    author: "A (https://user:secret@example.test/a?token=secret)", description: "See https://user:secret@example.test/b?token=secret, and mail a@example.test.",
    dependencies: { one: "https://user:secret@example.test/one.tgz", two: "git+https://secret@example.test/two.git", three: "^1.0.0", four: "github:npr-test/four" },
  };
  const commit = "0".repeat(40);
  const { packages, generate } = await fixture(t, {
    "package.json": manifest,
    "package-lock.json": lockfile({
      "": manifest,
      "node_modules/one": locked("one", "1.0.0", { resolved: "https://user:secret@example.test/one.tgz?token=secret&other=secret" }),
      "node_modules/two": { version: "1.0.0", resolved: `git+https://secret:x-oauth-basic@example.test/two.git?access_token=secret#${commit}` },
      "node_modules/three": locked("three", "1.0.0", { resolved: "https://us%40er:sec@secret@example.test/three.tgz" }),
      "node_modules/four": { version: "1.0.0", resolved: `git+ssh://git@github.com/npr-test/four.git#${commit}` },
    }),
  });
  const { bytes, document } = await generate();
  assert.deepEqual(refs(document), ["four@1.0.0", "one@1.0.0", "three@1.0.0", "two@1.0.0"]);
  assert.doesNotMatch(decodeURIComponent(bytes.toString()), /secret|us@er|user|oauth|token/u);
  const url = (ref) => document.components.find((component) => component["bom-ref"] === ref).externalReferences.find(({ type }) => type === "distribution").url;
  assert.equal(url("one@1.0.0"), "https://example.test/one.tgz");
  assert.equal(url("two@1.0.0"), `git+https://example.test/two.git#${commit}`);
  assert.equal(url("three@1.0.0"), "https://example.test/three.tgz");
  assert.equal(url("four@1.0.0"), `git+ssh://git@github.com/npr-test/four.git#${commit}`);
  assert.equal(document.metadata.component.description, "See https://example.test/b and mail a@example.test.");
  // npm sees none, so its errors cannot repeat one.
  await generate({ run: async (program, args, options) => {
    if (args[0] === "sbom") for (const file of ["package.json", "package-lock.json"]) assert.doesNotMatch(await readFile(join(options.cwd, file), "utf8"), /secret/u);
    return packages.run(program, args, options);
  } });
});

test("a package in a directory uses its own lockfile, or that of the repository", async (t) => {
  const files = workspaces();
  const { cwd, write, packages, generate } = await fixture(t, files);
  const project = new NpmPackage(join(cwd, "packages/two"), command);
  assert.deepEqual(refs((await generate({ project })).document), ["deep@1.0.0"]);
  await write("packages/two/package-lock.json", lockfile({ "": files["packages/two/package.json"], "node_modules/deep": locked("deep", "1.0.5") }));
  assert.deepEqual(refs((await generate({ project })).document), ["deep@1.0.5"]);
  // A custom project without a directory is the repository.
  assert.match(await checkSbomGenerator({ ...packages, project: {} }), /^npm \d+\.\d+\.\d+ and package-lock\.json$/u);
});

test("a release that cannot generate its SBOM stops before anything changes", unix, async (t) => {
  const files = widget();
  const manifest = files["package.json"];
  for (const [changed, message, npm] of [
    [without(files, "package-lock.json"), "Generating an SBOM needs a package-lock.json, which has the versions of the dependencies. Run npm install and commit package-lock.json."],
    [{ ...files, "package-lock.json": without(files["package-lock.json"], "packages") }, "Generating an SBOM needs a package-lock.json of npm 7 or later. Run npm install and commit package-lock.json."],
    [{ ...files, "package.json": { ...manifest, dependencies: { ...manifest.dependencies, added: "^1.0.0" } } },
      "package-lock.json is out of date: it does not have the dependencies in the package.json of @npr-test/widget. Run npm install and commit package-lock.json."],
    [files, "Generating an SBOM needs npm 10.2.0 or later, which has npm sbom, not 10.1.0. Update npm.", "10.1.0\n"],
  ]) {
    const { project, execute, config, workflow, options, unchanged } = await releaseProject(t, changed);
    const head = await project.git("rev-parse", "HEAD");
    const run = async (program, args, more) => npm && program === "npm" && args[0] === "--version" ? npm : execute(program, args, more);
    for (const configured of [workflow(), new SemanticReleaseWorkflow(config)]) {
      for (const start of [preflight, prepare, release]) {
        await assert.rejects(start(configured, options({ run })), { message });
        await unchanged(head);
      }
    }
  }
});

test("an incomplete lockfile fails and says what to do", async (t) => {
  const files = widget();
  const entries = files["package-lock.json"].packages;
  const { cwd, write, packages } = await fixture(t, files);
  const check = (more = {}) => checkSbomGenerator({ ...packages, ...more });
  const advice = "Run npm install and commit package-lock.json.";
  for (const [missing, message] of [
    ["node_modules/runtime", `package-lock.json is out of date: it has no runtime, which @npr-test/widget needs. ${advice}`],
    ["node_modules/host-helper", `package-lock.json is out of date: it has no host-helper, which host needs. ${advice}`],
    ["", `package-lock.json is out of date: it does not have the dependencies in the package.json of @npr-test/widget. ${advice}`],
    ["node_modules/shared", "package-lock.json has no shared, a peer dependency of host. Add it to devDependencies, run npm install, and commit package-lock.json."],
    ["node_modules/peer", "package-lock.json has no peer, a peer dependency of @npr-test/widget. Add it to devDependencies, run npm install, and commit package-lock.json."],
  ]) {
    await write("package-lock.json", { ...files["package-lock.json"], packages: without(entries, missing) });
    await assert.rejects(check(), { message });
  }
  await write("package-lock.json", files["package-lock.json"]);
  await assert.rejects(check({ workspaces: ["@npr-test/one"] }), { message: `package-lock.json is out of date: it has no workspace @npr-test/one. ${advice}` });
  await write("package.json", { name: "@npr-test/widget" });
  await assert.rejects(check(), { message: "Generating an SBOM needs a package.json with a name and a version in the package directory." });
  await write("package.json", files["package.json"]);
  await write("package-lock.json", { ...files["package-lock.json"], packages: { ...entries, "node_modules/peer": { resolved: "gone", link: true } } });
  await assert.rejects(check(), { message: `package-lock.json is out of date: it has no package for node_modules/peer. ${advice}` });
  await writeFile(join(cwd, "package-lock.json"), "{");
  await assert.rejects(check(), { message: "Generating an SBOM needs a valid package-lock.json, which is not JSON." });
});

test("an SBOM without a released package is not published", async (t) => {
  const { packages, generate } = await fixture(t, widget());
  const run = async (program, args, options) => {
    if (args[0] !== "sbom") return packages.run(program, args, options);
    await packages.run(program, args, options);
    const document = JSON.parse(await readFile(options.output, "utf8"));
    document.metadata.component["bom-ref"] = "other@1.0.0";
    await writeFile(options.output, JSON.stringify(document));
  };
  await assert.rejects(generate({ run }), { message: "The SBOM does not describe @npr-test/widget." });
});

test("the sbom key generates only a known format, for every kind of release with a host", () => {
  assert.deepEqual(SBOM_FORMATS, ["cyclonedx"]);
  assert.doesNotThrow(() => new ReleaseWorkflow({ publisher: null, project: new GitHubAction(), sbom }));
  for (const Workflow of [ReleaseWorkflow, SemanticReleaseWorkflow]) {
    assert.doesNotThrow(() => new Workflow({ sbom }));
    for (const invalid of [
      null, [], {}, ["cyclonedx"], { generate: true }, { generate: "spdx" }, { generate: ["cyclonedx"] }, { generate: "cyclonedx", path: "sbom.json" }, { path: "sbom.json" },
    ]) {
      assert.throws(() => new Workflow({ sbom: invalid }), {
        message: 'sbom must be the path of a file inside the repository, with / separators, such as build/release.spdx.json, or { generate: "cyclonedx" }.',
      }, JSON.stringify(invalid));
    }
    const assets = new ReleaseAssets({ files: ["build/tool"], packageCommand: ["make"], artifactCheckCommand: ["true"] });
    const containers = [new ContainerTarget({ registry: "ghcr.io", repository: "npr-test/widget", images: ["*.tar"] })];
    for (const config of [
      { publisher: null }, { assets }, { assets, containers }, { projects: [new NpmPackage("."), new ZipArchive()] },
    ]) assert.doesNotThrow(() => new Workflow({ ...config, sbom }));
    assert.throws(() => new Workflow({ sbom, host: null }), { message: "An SBOM needs a release host to attach it to; omit host: null." });
  }
});

test("packages that are never published have no package URL", async (t) => {
  const files = workspaces();
  files["packages/two/package.json"].private = true;
  const { generate } = await fixture(t, files);
  const workspace = { workspaces: ["@npr-test/one"] };
  const purl = (document, ref) => [document.metadata.component, ...document.components].find((component) => component["bom-ref"] === ref).purl;
  const { document } = await generate(workspace);
  // The registry can have another package with that name.
  const two = document.components.find((component) => component["bom-ref"] === "@npr-test/two@1.2.0");
  assert.deepEqual([two.name, two.version, Object.hasOwn(two, "purl")], ["@npr-test/two", "1.2.0", false]);
  assert.equal(purl(document, "@npr-test/one@1.2.0"), "pkg:npm/%40npr-test/one@1.2.0");
  assert.equal(purl(document, "deep@1.0.0"), "pkg:npm/deep@1.0.0");
  const attached = (await generate({ ...workspace, published: false })).document;
  assert.equal(purl(attached, "@npr-test/one@1.2.0"), undefined);
  assert.equal(purl(attached, "deep@1.0.0"), "pkg:npm/deep@1.0.0");
  assert.deepEqual(needs(attached, "@npr-test/one@1.2.0"), needs(document, "@npr-test/one@1.2.0"));
});

test("the SBOM has the released version, which package.json need not have", async (t) => {
  const files = widget({ version: "0.0.0" });
  const { generate } = await fixture(t, files);
  const { document } = await generate({ version: "2.0.0", published: false });
  assert.deepEqual([document.metadata.component["bom-ref"], document.metadata.component.version], ["@npr-test/widget@2.0.0", "2.0.0"]);
  assert.deepEqual(refs(document), LISTED);
});

/** Saves the images in a directory, and returns the release assets. */
async function saveImages(directory, images) {
  return Promise.all(Object.entries(images).map(async ([name, options]) => {
    const bytes = tar(savedImage(options));
    await writeFile(join(directory, name), bytes);
    return { name, size: bytes.length, sha256: digest(bytes).slice(7) };
  }));
}
const target = (registry, repository, ...images) => new ContainerTarget({ registry, repository, images, auth: "variables", usernameVariable: "REGISTRY_USER", tokenVariable: "REGISTRY_TOKEN" });

test("images are described with the packages of their operating system", async (t) => {
  const { cwd, generate } = await fixture(t, widget());
  const debian = (architecture) => ({ architecture, layers: [[
    ["etc/os-release", "ID=debian\nVERSION_ID=\"13\"\n"],
    ["var/lib/dpkg/status", "Package: tzdata\nArchitecture: all\nVersion: 1:2026c-0+deb13u1\n\n" +
      `Package: libc6\nArchitecture: ${architecture}\nSource: glibc (2.41-12)\nVersion: 2.41-12+b1\n`],
  ]] });
  const assets = await saveImages(cwd, {
    "widget-amd64.tar": debian("amd64"), "widget-arm64.tar": { ...debian("arm64"), variant: "v8" }, "scratch.tar": {},
    "wolfi.tar": { layers: [[["etc/os-release", "ID=wolfi\n"], ["usr/lib/apk/db/installed", "P:PQC-musl\nV:1-r0\nA:x86_64\nL:MIT\n"]]] },
  });
  const images = await sbomImages([
    target("ghcr.io", "example/widget", "widget-*.tar"), target("docker.io", "example/scratch", "scratch.tar"),
    target("docker.io", "example/wolfi", "wolfi.tar"), target("quay.io", "example/widget", "widget-amd64.tar"),
  ], { assets, directory: cwd });
  const { bytes, document } = await generate({ images });
  assert.deepEqual((await generate({ images })).bytes, bytes);
  const plain = (await generate()).document;
  assert.notEqual(document.serialNumber, plain.serialNumber);

  const purl = async (file, architecture, registry, name) => {
    const { descriptor } = await readContainerArchive(join(cwd, file));
    return `pkg:oci/${name}@${descriptor.digest}?arch=${architecture}&repository_url=${registry}%2Fexample%2F${name}`;
  };
  const [amd64, arm64, scratch, wolfi, mirror] = await Promise.all([
    purl("widget-amd64.tar", "amd64", "ghcr.io", "widget"), purl("widget-arm64.tar", "arm64", "ghcr.io", "widget"),
    purl("scratch.tar", "amd64", "docker.io", "scratch"), purl("wolfi.tar", "amd64", "docker.io", "wolfi"), purl("widget-amd64.tar", "amd64", "quay.io", "widget"),
  ]);
  const zone = "pkg:deb/debian/tzdata@1:2026c-0%2Bdeb13u1?arch=all&distro=debian-13";
  const libc = (architecture) => `pkg:deb/debian/libc6@2.41-12%2Bb1?arch=${architecture}&distro=debian-13&upstream=glibc%402.41-12`;
  const musl = "pkg:apk/wolfi/pqc-musl@1-r0?arch=x86_64&distro=wolfi";
  assert.deepEqual(needs(document, amd64), ["os/debian-13", libc("amd64"), zone].sort());
  assert.deepEqual(needs(document, mirror), needs(document, amd64));
  assert.deepEqual(needs(document, arm64), ["os/debian-13", libc("arm64"), zone].sort());
  assert.deepEqual(needs(document, scratch), []);
  assert.deepEqual(needs(document, wolfi), ["os/wolfi", musl]);
  // The package keeps its own dependencies.
  const main = document.metadata.component["bom-ref"];
  assert.deepEqual(needs(document, main), [...needs(plain, main), amd64, arm64, scratch, wolfi, mirror].sort());

  // A package of two images is one component, and every reference has one.
  assert.deepEqual(refs(document), [...LISTED, amd64, arm64, scratch, wolfi, mirror, "os/debian-13", "os/wolfi", zone, libc("amd64"), libc("arm64"), musl].sort());
  const component = (ref) => document.components.find((candidate) => candidate["bom-ref"] === ref);
  assert.deepEqual(component(arm64), {
    type: "container", "bom-ref": arm64, name: "ghcr.io/example/widget", version: "1.2.0", description: "Container image for linux/arm64/v8", purl: arm64,
  });
  assert.deepEqual(component("os/wolfi"), { type: "operating-system", "bom-ref": "os/wolfi", name: "wolfi" });
  assert.deepEqual(component("os/debian-13"), { type: "operating-system", "bom-ref": "os/debian-13", name: "debian", version: "13" });
  assert.deepEqual(component(musl), { type: "library", "bom-ref": musl, name: "PQC-musl", version: "1-r0", purl: musl, licenses: [{ license: { name: "MIT" } }] });
});

test("an image that cannot be described is named in the error", async (t) => {
  const { cwd } = await fixture(t, {});
  const assets = await saveImages(cwd, { "fedora.tar": { layers: [[["etc/os-release", "ID=fedora\n"]]] } });
  await assert.rejects(sbomImages([target("ghcr.io", "example/widget", "fedora.tar")], { assets, directory: cwd }), {
    message: "Cannot describe the container image fedora.tar in the SBOM. npr cannot list the operating system packages of the image, because it is based on fedora " +
      "and has no apk or dpkg packages. Set sbom to the path of an SBOM that your project builds.",
  });
  await assert.rejects(sbomImages([target("ghcr.io", "example/widget", "other.tar")], { assets, directory: cwd }), {
    message: "No release asset is a container image for ghcr.io/example/widget.",
  });
});
