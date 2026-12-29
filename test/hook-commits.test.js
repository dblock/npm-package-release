import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { Channel, HookValidator, LifecycleHooks, ReleaseAssets, ReleaseWorkflow, ZipArchive } from "../dist/index.js";
import { releaseFixture } from "./helpers/release-fixture.js";
import { change, release, remoteTags, tagOnlyFixture, tip } from "./helpers/tag-only.js";

const script = `
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
appendFileSync("index.js", "// A commit made during the release.\\n");
execFileSync("git", ["commit", "--quiet", "--all", "-m", "Stray commit"]);
mkdirSync("build", { recursive: true });
writeFileSync("build/file.txt", "built");
`;
const files = { "stray.mjs": script, ".gitignore": "/build\n" };
const stray = [process.execPath, "stray.mjs"];
const moved = /^Error: The release expects commit [0-9a-f]{40} to be checked out, but a hook or command moved the checkout to [0-9a-f]{40}\. Hooks and commands must not commit or check out another commit during a release\.$/u;

/** The release is refused with nothing tagged, pushed or published, and works from the same source without the commit. */
async function refused(fixture, broken, fixed, version) {
  const source = await fixture.commit();
  await assert.rejects(new ReleaseWorkflow(broken).run({ ...fixture, version }), moved);
  assert.equal(await fixture.git("tag", "--list"), "");
  assert.deepEqual(await remoteTags(fixture), []);
  assert.equal(await tip(fixture), source);
  assert.equal(fixture.published.length, 0);
  if (!fixed) return;
  await fixture.git("switch", "--quiet", "master");
  await fixture.git("reset", "--quiet", "--hard", source);
  const result = await new ReleaseWorkflow(fixed).run({ ...fixture, version, artifactDirectory: `${fixture.artifactDirectory}-again` });
  assert.equal(result.verification, "verified");
  assert.equal((await fixture.git("ls-remote", "origin", `refs/tags/v${result.version}`)).split("\t")[0], result.releaseCommit);
}

const project = async (t, settings) => {
  const fixture = await releaseFixture(t, settings);
  await change(fixture, "Add a script that commits", files);
  return fixture;
};
const assets = (packageCommand) => new ReleaseAssets({
  files: ["build/file.txt"], packageCommand, artifactCheckCommand: [process.execPath, "--version"],
});
const build = [process.execPath, "-e", 'fs.mkdirSync("build", { recursive: true }); fs.writeFileSync("build/file.txt", "built")'];

test("a package command that commits stops the release before the tag", async (t) => {
  const fixture = await project(t);
  await refused(fixture, { ...fixture.config, assets: assets(stray) }, { ...fixture.config, assets: assets(build) });
});

test("an artifact check command that commits stops the release before the tag", async (t) => {
  const fixture = await project(t);
  const check = new ReleaseAssets({ files: ["build/file.txt"], packageCommand: build, artifactCheckCommand: stray });
  await refused(fixture, { ...fixture.config, assets: check }, { ...fixture.config, assets: assets(build) });
});

test("an npm pack script that commits stops the release before the tag", async (t) => {
  const fixture = await project(t, { manifest: { scripts: { test: "node --test test.js", lint: "node --check index.js", prepack: "node stray.mjs" } } });
  await refused(fixture, fixture.config);
});

test("an artifact hook that commits stops the release before the tag", async (t) => {
  const fixture = await project(t);
  const validator = new HookValidator({ validateArtifact: async ({ run }) => { await run(stray[0], stray.slice(1), { cwd: fixture.cwd }); } });
  await refused(fixture, { ...fixture.config, validator }, fixture.config);
});

test("a lifecycle hook that commits stops the release before publication", async (t) => {
  for (const [stage, timing] of [["commit", "after"], ["build", "before"], ["build", "after"], ["publish", "before"]]) {
    const fixture = await project(t);
    const hooks = new LifecycleHooks()[timing](stage, { id: "stray", run: async () => { await fixture.run(stray[0], stray.slice(1), { cwd: fixture.cwd }); } });
    await assert.rejects(new ReleaseWorkflow({ ...fixture.config, hooks }).run(fixture), moved, `${timing} ${stage}`);
    assert.deepEqual(await remoteTags(fixture), []);
    assert.equal(fixture.published.length, 0);
    const state = await fixture.state();
    assert.equal(state.failedHook.hook, "stray");
    // A tag that already existed is at the release commit, not at the commit of the hook.
    if (await fixture.git("tag", "--list")) assert.equal((await fixture.git("rev-parse", "v0.1.0^{commit}")).trim(), state.releaseCommit);
  }
});

test("a build that commits stops a release that tags its source commit", async (t) => {
  const fixture = await tagOnlyFixture(t);
  await change(fixture, "Add a script that commits", files);
  const config = (command) => {
    const rest = { ...fixture.config };
    delete rest.verifier;
    return { ...rest, tagUpdates: "none", changelog: null, publisher: null, host: { create: async () => {} },
      validator: new HookValidator({}), project: new ZipArchive({ build: command, directory: "build", name: "example" }) };
  };
  await refused(fixture, config(stray), config(build), "1.2.0");
});

test("a package command that commits stops a channel build", async (t) => {
  const fixture = await tagOnlyFixture(t);
  await change(fixture, "Add a script that commits", files);
  const config = (command) => ({ ...fixture.config, host: { create: async () => {} }, changelog: null, assets: assets(command), channels: { next: new Channel({ destinations: ["npm"] }) } });
  await assert.rejects(release(fixture, "next", config(stray)), moved);
  assert.deepEqual(await remoteTags(fixture), []);
  assert.equal(fixture.published.length, 0);
});

test("a commit made while preparing the next version is not pushed", async (t) => {
  for (const step of ["next", "validator"]) {
    const fixture = await project(t);
    const commit = async ({ phase, run }) => { if (phase === "next") await run(stray[0], stray.slice(1), { cwd: fixture.cwd }); };
    const config = { ...fixture.config, host: null, ...(step === "next" ? { next: commit } :
      { validator: { validate: async (context) => {
        if (context.phase !== "next") return;
        await writeFile(join(fixture.cwd, "index.js"), 'export const message = "A real packed consumer";\n');
        await fixture.git("commit", "--quiet", "--allow-empty", "--only", "-m", "Stray commit");
      }, artifact: async () => {} } }) };
    await assert.rejects(new ReleaseWorkflow(config).run(fixture), moved, step);
    const { releaseCommit } = await fixture.state();
    assert.equal(await tip(fixture), releaseCommit);
    assert.equal((await fixture.git("ls-remote", "origin", "refs/tags/v0.1.0")).split("\t")[0], releaseCommit);
  }
});

test("an SBOM of a refused commit is not retained for the rerun", async (t) => {
  const fixture = await tagOnlyFixture(t);
  const document = (name) => JSON.stringify({ spdxVersion: "SPDX-2.3", SPDXID: "SPDXRef-DOCUMENT", name, dataLicense: "CC0-1.0",
    documentNamespace: `https://example.test/${name}`, creationInfo: { created: "2026-01-01T00:00:00Z", creators: ["Tool: test"] }, packages: [] }) + "\n";
  await change(fixture, "Add an SBOM", { "release.spdx.json": document("tagged"), ".gitignore": "/build\n" });
  const rest = { ...fixture.config };
  delete rest.verifier;
  const config = (options) => ({ ...rest, tagUpdates: "none", changelog: null, publisher: null, host: { create: async () => {} }, sbom: "release.spdx.json",
    validator: new HookValidator(options), project: new ZipArchive({ build, directory: "build", name: "example" }) });
  const source = await fixture.commit();
  for (const commit of [true, false]) {
    const validateArtifact = async () => {
      await writeFile(join(fixture.cwd, "release.spdx.json"), document("stray"));
      if (commit) await fixture.git("commit", "--quiet", "--all", "-m", "Stray commit");
    };
    await assert.rejects(new ReleaseWorkflow(config({ validateArtifact })).run({ ...fixture, version: "1.2.0" }), commit ? moved : /Expected a clean checkout/u);
    await fixture.git("reset", "--quiet", "--hard", source);
    await fixture.git("switch", "--quiet", "master");
  }
  // The rerun uses the same artifacts directory.
  const result = await new ReleaseWorkflow(config({})).run({ ...fixture, version: "1.2.0" });
  assert.equal(result.verification, "verified");
  assert.equal(JSON.parse(await readFile(join(fixture.artifactDirectory, "sbom", "release.spdx.json"), "utf8")).name, "tagged");
});
