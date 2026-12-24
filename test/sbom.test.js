import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import {
  Channel, GitHubReleaseHost, IntrideaChangelog, LocalExecutionProvider, ReleaseAssets, ReleaseWorkflow, SemanticReleaseWorkflow,
  preflight, prepare, release, verify,
} from "../dist/index.js";
import { ReleaseTestProject } from "../dist/testing.js";
import { readSbom } from "../dist/sbom.js";
import { simulatedGitHub } from "./helpers/hosting.js";

const unix = { skip: process.platform === "win32" };
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const NAME = "release.spdx.json";
const SPDX = "https://spdx.dev/Document/v2.3";
const IDS = { "build-provenance": { NPR_ATTESTATION_ID: "77" }, sbom: { NPR_SBOM_ATTESTATION_ID: "78", NPR_SBOM_ATTESTATION_URL: "https://example.test/78" } };

// Every run builds other bytes, as a tool that generates a document namespace does, unless the test asks for fixed ones.
const buildScript = `import { mkdirSync, writeFileSync } from "node:fs";
import process from "node:process";
if (!process.env.NO_SBOM) {
  mkdirSync("build", { recursive: true });
  writeFileSync("build/${NAME}", process.env.SBOM_CONTENT ?? JSON.stringify({ spdxVersion: "SPDX-2.3", SPDXID: "SPDXRef-DOCUMENT",
    documentNamespace: process.env.FIXED_SBOM ? "fixed-" + process.env.SOURCE_DATE_EPOCH : "random-" + process.hrtime.bigint() }));
}
`;

async function sbomProject(t, { workspaces = false } = {}) {
  const project = await ReleaseTestProject.create();
  t.after(() => project.dispose());
  const repository = { type: "git", url: "git+https://github.com/npr-test/widget.git" };
  const scripts = { test: "node sbom.mjs", lint: "node --check sbom.mjs" };
  await project.write("package.json", JSON.stringify({
    name: "@npr-test/widget", version: "1.2.0", type: "module", repository, scripts,
    ...(workspaces ? { private: true, workspaces: ["packages/*"] } : { files: ["index.js"] }),
  }, null, 2) + "\n");
  if (workspaces) {
    for (const name of ["one", "two"]) {
      await project.write(`packages/${name}/package.json`, JSON.stringify({
        name: `@npr-test/${name}`, version: "1.2.0", repository, files: ["index.js"],
      }, null, 2) + "\n");
      await project.write(`packages/${name}/index.js`, "export const widget = true;\n");
    }
  }
  await project.write("index.js", "export const widget = true;\n");
  await project.write("sbom.mjs", buildScript);
  await project.write(".gitignore", "/build\n/node_modules\n");
  await project.write("CHANGELOG.md", "# Changelog\n\n## 1.2.0 (Next)\n\n- Ship an SBOM.\n- Your contribution here.\n");
  if (workspaces) await project.run("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"]);
  await project.commit("feat: ship an SBOM");
  const hosted = { release: null, assets: new Map() };
  const run = simulatedGitHub(project.run, hosted);
  const config = { publisher: project.publisher, host: new GitHubReleaseHost(run, "npr-test/widget"), sbom: `build/${NAME}` };
  const workflow = (options = {}) => new ReleaseWorkflow({ ...config, changelog: new IntrideaChangelog(), ...options });
  const options = (env = {}, more = {}) => ({ ...project.options, ...more, env: { ...project.environment, GITHUB_REPOSITORY: "npr-test/widget", ...env } });
  // The environment of the prepare and publish steps of one job: preparation exports values that publication reads.
  const job = {
    GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: `refs/heads/${project.defaultBranch}`,
    NPR_DEFAULT_BRANCH: project.defaultBranch, RUNNER_TEMP: project.directory,
    GITHUB_ENV: join(project.directory, "env"), GITHUB_OUTPUT: join(project.directory, "output"),
  };
  const exported = async () => ({ ...job, ...Object.fromEntries((await readFile(job.GITHUB_ENV, "utf8")).trim().split("\n")
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])) });
  const reset = async () => {
    await project.git("reset", "--hard", `origin/${project.defaultBranch}`);
    for (const tag of (await project.git("tag", "--list")).split("\n").filter(Boolean)) await project.git("tag", "-d", tag);
  };
  const retained = (...path) => readFile(join(project.artifactDirectory, ...path));
  const subjects = async () => (await retained("attestation-subjects.txt")).toString().trim().split("\n").map((line) => line.split("  ")[1]);
  const unchanged = async () => {
    assert.equal(hosted.release, null);
    assert.equal((await project.git("ls-remote", "--tags", "origin")).trim(), "");
  };
  return { project, hosted, config, workflow, options, job, exported, reset, retained, subjects, unchanged };
}

const assets = (...files) => new ReleaseAssets({ files, packageCommand: [process.execPath, "sbom.mjs"], artifactCheckCommand: [process.execPath, "--version"] });

for (const kinds of [["sbom"], ["build-provenance", "sbom"]]) {
  test(`the retained SBOM is signed and published with ${kinds.join(" and ")}`, unix, async (t) => {
    const { project, hosted, workflow, options, job, exported, retained, subjects, unchanged } = await sbomProject(t);
    await prepare(workflow(), options({ ...job, NPR_ATTESTATIONS: kinds.join(" ") }));
    const requested = { ...await exported(), NPR_ATTESTATIONS: kinds.join(" ") };
    const bytes = await retained("sbom", NAME);
    assert.equal(await readFile(job.GITHUB_OUTPUT, "utf8"), `sbom=${join(project.artifactDirectory, "sbom", NAME)}\n`);
    assert.deepEqual(await subjects(), ["npr-test-widget-1.2.0.tgz", NAME]);
    await unchanged();
    // Each requested kind needs its own attestation, whatever the other one has.
    for (const missing of kinds) {
      const others = Object.assign({}, ...kinds.filter((kind) => kind !== missing).map((kind) => IDS[kind]));
      await assert.rejects(release(workflow(), options({ ...requested, ...others })),
        { message: `${missing} attestations were requested, but the attest step produced no attestation ID.` });
      await unchanged();
    }
    // Publication builds the project again, and still publishes the bytes that were signed.
    const log = [];
    const ids = Object.assign({}, ...kinds.map((kind) => IDS[kind]));
    const state = await release(workflow(), options({ ...requested, ...ids }, { log: (line) => log.push(line) }));
    assert.notDeepEqual(await readFile(join(project.cwd, "build", NAME)), bytes);
    assert.deepEqual(hosted.assets.get(NAME), bytes);
    assert.deepEqual(state.sbom, { name: NAME, size: bytes.length, sha256: sha256(bytes), predicateType: SPDX });
    const { subjects: signed, ...attestation } = state.attestation;
    const reference = { id: "78", url: "https://example.test/78" };
    assert.deepEqual(attestation, kinds.length === 1 ? { kind: "sbom", ...reference, repository: "npr-test/widget" }
      : { kind: "build-provenance", id: "77", repository: "npr-test/widget", sbom: reference });
    assert.equal(signed.at(-1).sha256, sha256(bytes));
    assert.ok(log.includes("[npr] attested 2 files (sbom): https://example.test/78"), log.join("\n"));
    assert.equal(log.includes("[npr] attested 2 files (build-provenance): 77"), kinds.length === 2);

    const calls = [];
    const run = async (program, args, more) => {
      if (program !== "gh" || args[0] !== "attestation") return project.run(program, args, more);
      calls.push([args[2].split("/").at(-1), args.includes("--predicate-type") ? args[args.indexOf("--predicate-type") + 1] : "provenance"]);
      if (args[2].endsWith(".tgz") && args.includes(SPDX) && hosted.unsigned) throw new Error("no attestation");
      if (!args.includes(SPDX)) return "";
      assert.deepEqual(args.slice(-4), ["--format", "json", "--limit", "1000"]);
      const predicate = { ...JSON.parse(bytes), ...(args[2].endsWith(".tgz") ? hosted.other : {}) };
      return JSON.stringify([{ verificationResult: { statement: { predicate } } }]);
    };
    const verified = [];
    const check = () => verify(options({}, { run, services: project.services, attestations: kinds, log: (line) => verified.push(line) }));
    const expected = ["npr-test-widget-1.2.0.tgz", NAME].flatMap((name) => kinds.map((kind) => [name, kind === "sbom" ? SPDX : "provenance"]));
    await check();
    assert.deepEqual(calls, expected);
    const signatures = `${kinds.join(" and ")} attestation${kinds.length === 1 ? "" : "s"}`;
    assert.ok(verified.includes(`[npr] verified the ${signatures} of ${NAME} at sha256:${sha256(bytes)}`), verified.join("\n"));
    assert.ok(verified.includes(`[npr] verified ${kinds.join(" and ")} attestations of 2 files from npr-test/widget`), verified.join("\n"));
    hosted.unsigned = true;
    await assert.rejects(check(), { message: "npr-test-widget-1.2.0.tgz has no valid sbom attestation from npr-test/widget." });
    hosted.unsigned = false;
    hosted.other = { documentNamespace: "another" };
    await assert.rejects(check(), { message: `No SBOM signed for npr-test-widget-1.2.0.tgz matches ${NAME}, the SBOM of this release.` });
    hosted.other = {};
    // A release.json that lost its SBOM does not pass as a release without one.
    const record = await retained("release.json");
    const { sbom: lost, ...rest } = JSON.parse(record);
    assert.equal(lost.name, NAME);
    await writeFile(join(project.artifactDirectory, "release.json"), JSON.stringify(rest));
    await assert.rejects(check(), { message: `${NAME} was attested, but release.json no longer lists it as a file or image of the release.` });
    await writeFile(join(project.artifactDirectory, "release.json"), record);
    // Another valid SBOM is not the retained one.
    await writeFile(join(project.artifactDirectory, "sbom", NAME), JSON.stringify({ ...JSON.parse(bytes), documentNamespace: "another" }));
    await assert.rejects(verify(options({}, { services: project.services })), { message: `The retained SBOM ${NAME} changed.` });
    // Nor is it compared with the signed ones.
    calls.length = 0;
    await assert.rejects(check(), { message: `The retained SBOM ${NAME} changed.` });
    assert.deepEqual(calls, []);
  });
}

test("the SBOM is one of the release assets, once, also when a glob selects it", unix, async (t) => {
  for (const files of [["build/*.json"], ["sbom.mjs"]]) {
    const { hosted, workflow, options, job, retained, subjects, project } = await sbomProject(t);
    const configured = workflow({ assets: assets(...files) });
    await prepare(configured, options({ ...job, NPR_ATTESTATIONS: "sbom" }));
    const names = [...(files[0] === "sbom.mjs" ? ["sbom.mjs"] : []), NAME].sort();
    const bytes = await retained("assets", NAME);
    assert.deepEqual((await subjects()).slice(1), [...names, "npr-test-widget-1.2.0.assets.json"]);
    const state = await release(configured, options({ NPR_ATTESTATIONS: "sbom", ...IDS.sbom }));
    assert.equal(state.sbom.sha256, sha256(bytes));
    assert.deepEqual(hosted.assets.get(NAME), bytes);
    assert.equal(hosted.release.assets.filter(({ name }) => name === NAME).length, 1);
    const inventory = JSON.parse(hosted.assets.get("npr-test-widget-1.2.0.assets.json"));
    assert.deepEqual(inventory.files.map(({ name }) => name).sort(), names);
    assert.equal((await readdir(project.artifactDirectory)).includes("sbom"), false);
  }
});

test("retained assets without the configured SBOM are refused", unix, async (t) => {
  const { workflow, options } = await sbomProject(t);
  await prepare(workflow({ assets: assets("sbom.mjs"), sbom: undefined }), options());
  await assert.rejects(prepare(workflow({ assets: assets("sbom.mjs") }), options()), /have no SBOM release\.spdx\.json; remove the directory/u);
});

test("an SBOM is published without an attestation, and by several packages under one version", unix, async (t) => {
  const { hosted, workflow, options, subjects, project } = await sbomProject(t, { workspaces: true });
  const state = await release(workflow({ workspaces: ["@npr-test/one", "@npr-test/two"] }), options());
  assert.equal(state.attestation, undefined);
  assert.equal(hosted.release.assets.filter(({ name }) => name === NAME).length, 1);
  assert.equal((await subjects()).length, 3);
  assert.equal(sha256(hosted.assets.get(NAME)), state.sbom.sha256);
  // The hosted release already has the SBOM, and a fresh runner that builds another one does not replace it.
  await project.git("reset", "--hard", `${state.releaseCommit}^`);
  await rm(project.artifactDirectory, { recursive: true });
  await assert.rejects(release(workflow({ workspaces: ["@npr-test/one", "@npr-test/two"] }), options()), /already has another release\.spdx\.json, which is not replaced\. .*SOURCE_DATE_EPOCH/u);
  assert.equal(sha256(hosted.assets.get(NAME)), state.sbom.sha256);
});

test("a fresh runner rebuilds the same SBOM from SOURCE_DATE_EPOCH, also after the branch advanced", unix, async (t) => {
  const { hosted, workflow, options, project } = await sbomProject(t);
  const first = await release(workflow(), options({ FIXED_SBOM: "1" }));
  assert.match(hosted.assets.get(NAME).toString(), /fixed-\d+/u);
  await project.write("later.js", "export {};\n");
  await project.commit("Later change");
  await project.git("reset", "--hard", `${first.releaseCommit}^`);
  await rm(project.artifactDirectory, { recursive: true });
  const again = await release(workflow(), options({ FIXED_SBOM: "1" }));
  assert.deepEqual(again.sbom, first.sbom);
});

test("a retained SBOM belongs to one release commit", unix, async (t) => {
  const { workflow, options, project, reset, retained } = await sbomProject(t);
  await prepare(workflow(), options());
  const record = JSON.parse(await retained("sbom.json"));
  assert.deepEqual([record.name, record.version, record.file], ["@npr-test/widget", "1.2.0", NAME]);
  await reset();
  await writeFile(join(project.artifactDirectory, "sbom.json"), JSON.stringify({ ...record, commit: "0".repeat(40) }));
  await assert.rejects(prepare(workflow(), options()), /was built from another release commit; remove the directory/u);
  // The SBOM of another release is replaced.
  await reset();
  await writeFile(join(project.artifactDirectory, "sbom.json"), JSON.stringify({ ...record, version: "1.1.0" }));
  const before = await retained("sbom", NAME);
  await prepare(workflow(), options());
  assert.notDeepEqual(await retained("sbom", NAME), before);
  // Changed bytes are not reused.
  await writeFile(join(project.artifactDirectory, "sbom", NAME), await readFile(join(project.cwd, "build", NAME), "utf8") + "\n");
  await assert.rejects(prepare(workflow(), options()), /^Error: The retained SBOM release\.spdx\.json changed\.$/u);
});

test("a missing or invalid SBOM stops the release and its dry run", unix, async (t) => {
  const { workflow, options, reset, unchanged } = await sbomProject(t);
  for (const configured of [workflow(), workflow({ assets: assets("sbom.mjs") })]) {
    for (const [env, message] of [
      [{ NO_SBOM: "1" }, /^Error: The SBOM build\/release\.spdx\.json does not exist\./u],
      [{ SBOM_CONTENT: "{}" }, /^Error: The SBOM build\/release\.spdx\.json must be SPDX 2 JSON, or CycloneDX JSON/u],
    ]) {
      for (const run of [prepare, release]) {
        await assert.rejects(run(configured, options(env)), message);
        await unchanged();
        await reset();
        await rm(join(options().cwd, "build"), { recursive: true, force: true });
      }
    }
  }
});

test("sbom attestations need a configured SBOM, before anything changes", unix, async (t) => {
  const { config, workflow, options, project, unchanged } = await sbomProject(t);
  const message = /^Error: The sbom attestation kind needs an SBOM; set sbom in the configuration to \{ generate: "cyclonedx" \} or to the path of the file\.$/u;
  const head = await project.git("rev-parse", "HEAD");
  const semantic = new SemanticReleaseWorkflow({ ...config, sbom: undefined });
  for (const configured of [workflow({ sbom: undefined }), semantic]) {
    for (const run of [prepare, release, preflight]) {
      await assert.rejects(run(configured, options({ NPR_ATTESTATIONS: "build-provenance sbom" })), message);
      assert.equal(await project.git("rev-parse", "HEAD"), head);
      await unchanged();
    }
  }
});

test("sbom attestations need an execution provider that can set an output, before anything changes", unix, async (t) => {
  const { config, workflow, options, project, unchanged } = await sbomProject(t);
  const message = "The sbom attestation kind needs an execution provider with an output method, which passes the path of the SBOM to the attest step; the custom provider has none.";
  class CustomProvider extends LocalExecutionProvider { name = "custom"; }
  const head = await project.git("rev-parse", "HEAD");
  const provider = new CustomProvider(project.environment);
  for (const configured of [workflow(), new SemanticReleaseWorkflow(config)]) {
    for (const run of [prepare, release, preflight]) {
      await assert.rejects(run(configured, options({ NPR_ATTESTATIONS: "sbom" }, { provider })), { message });
      assert.equal(await project.git("rev-parse", "HEAD"), head);
      await unchanged();
    }
  }
  const outputs = [];
  provider.output = async (...output) => { outputs.push(output); };
  await prepare(workflow(), options({ NPR_ATTESTATIONS: "sbom" }, { provider }));
  assert.deepEqual(outputs, [["sbom", join(project.artifactDirectory, "sbom", NAME)]]);
});

test("a semantic release publishes and attests its SBOM", unix, async (t) => {
  const { config, hosted, options, job, exported, project } = await sbomProject(t);
  const workflow = new SemanticReleaseWorkflow(config);
  await project.write("CHANGELOG.md", "# Changelog\n");
  await project.write("package.json", (await readFile(join(project.cwd, "package.json"), "utf8")).replace("1.2.0", "1.1.0"));
  await project.commit("chore: release 1.1.0");
  await project.git("tag", "v1.1.0", "HEAD");
  await project.git("push", "origin", "v1.1.0");
  await project.write("index.js", "export const widget = 2;\n");
  await project.commit("feat: another widget");
  await prepare(workflow, options({ ...job, NPR_ATTESTATIONS: "sbom" }));
  const bytes = await readFile(join(project.artifactDirectory, "sbom", NAME));
  const state = await release(workflow, options({ ...await exported(), NPR_ATTESTATIONS: "sbom", ...IDS.sbom }));
  assert.equal(state.attestation.kind, "sbom");
  assert.deepEqual(hosted.assets.get(NAME), bytes);
});

test("a channel build signs an SBOM, and attaches it only with a GitHub prerelease", unix, async (t) => {
  for (const github of [false, true]) {
    const { workflow, hosted, options, job, project } = await sbomProject(t);
    const channels = { next: new Channel({ destinations: github ? ["github", "npm"] : ["npm"] }) };
    const env = { NPR_ATTESTATIONS: "sbom", ...IDS.sbom };
    await prepare(workflow({ channels }), options({ ...job, NPR_ATTESTATIONS: "sbom" }, { version: "next" }));
    const bytes = await readFile(join(project.artifactDirectory, "sbom", NAME));
    const state = await release(workflow({ channels }), options(env, { version: "next" }));
    assert.equal(state.attestation.subjects.length, 2);
    assert.deepEqual(hosted.assets.get(NAME), github ? bytes : undefined);
  }
});

test("the sbom key is a path inside the repository and needs a release host", () => {
  for (const sbom of [true, "", "/etc/sbom.json", "../sbom.json", "build/../sbom.json", "./sbom.json", "build\\sbom.json", "C:/sbom.json", ".git/sbom.json", "a\nb"]) {
    assert.throws(() => new ReleaseWorkflow({ sbom }), /^Error: sbom must be the path of a file inside the repository/u, String(sbom));
    assert.throws(() => new SemanticReleaseWorkflow({ sbom }), /^Error: sbom must be the path/u, String(sbom));
  }
  assert.throws(() => new ReleaseWorkflow({ sbom: "build/my sbom.json" }), /which GitHub would rename\.$/u);
  assert.throws(() => new ReleaseWorkflow({ sbom: "sbom.json", host: null }), /^Error: An SBOM needs a release host to attach it to; omit host: null\.$/u);
});

test("an SBOM is a regular file of a supported format and size", unix, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "npr-sbom-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "checkout");
  await mkdir(join(cwd, "folder.json"), { recursive: true });
  const spdx = { spdxVersion: "SPDX-2.3", SPDXID: "SPDXRef-DOCUMENT" };
  const cyclone = { bomFormat: "CycloneDX", serialNumber: "urn:uuid:1", specVersion: "1.6" };
  const read = async (content) => {
    await writeFile(join(cwd, "sbom.json"), typeof content === "string" ? content : JSON.stringify(content));
    return (await readSbom(cwd, "sbom.json")).sbom.predicateType;
  };
  assert.equal(await read(spdx), SPDX);
  assert.equal(await read({ ...spdx, spdxVersion: "SPDX-2.2" }), "https://spdx.dev/Document/v2.2");
  assert.equal(await read(cyclone), "https://cyclonedx.org/bom");
  for (const invalid of [
    "", "null", "[]", "text", "<bom/>", { ...spdx, spdxVersion: "SPDX-3.0" }, { ...spdx, SPDXID: undefined },
    { ...cyclone, serialNumber: undefined }, { ...cyclone, specVersion: "" }, { ...cyclone, bomFormat: "Other" },
  ]) await assert.rejects(read(invalid), /must be SPDX 2 JSON, or CycloneDX JSON with a serialNumber and a specVersion\.$/u, JSON.stringify(invalid));
  const limit = 16 * 1024 * 1024;
  assert.equal(await read(JSON.stringify(spdx).padEnd(limit)), SPDX);
  await assert.rejects(read(JSON.stringify(spdx).padEnd(limit + 1)), /^Error: The SBOM sbom\.json is larger than 16 MiB, the most that GitHub attests\.$/u);
  await assert.rejects(readSbom(cwd, "folder.json"), /^Error: The SBOM folder\.json must be a regular file\.$/u);
  await writeFile(join(root, "outside.json"), JSON.stringify(spdx));
  await symlink(join(root, "outside.json"), join(cwd, "link.json"));
  await assert.rejects(readSbom(cwd, "link.json"), /^Error: The SBOM link\.json must be a regular file\.$/u);
  await symlink(root, join(cwd, "up"));
  await assert.rejects(readSbom(cwd, "up/outside.json"), /^Error: The SBOM up\/outside\.json must be inside the repository\.$/u);
});
