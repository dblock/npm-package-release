import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { command } from "../dist/command.js";
import { HookValidator, ReleaseWorkflow, SemanticReleaseWorkflow, verify } from "../dist/index.js";
import { releaseFixture } from "./helpers/release-fixture.js";

const json = (value) => JSON.stringify(value, null, 2) + "\n";
const repository = { type: "git", url: "git+https://github.com/npr-test/example.git" };

// A private root with a library, a CLI that depends on it, and a private workspace that is not released.
async function setup(t, { settings = {}, core = {}, cli = {} } = {}) {
  const fixture = await releaseFixture(t, { ...settings, manifest: { name: "@npr-test/root", private: true, workspaces: ["packages/*"] } });
  const manifests = {
    core: { name: "@npr-test/core", version: "0.1.0", type: "module", exports: "./index.js", ...core },
    cli: { name: "@npr-test/cli", version: "0.1.0", type: "module", exports: "./index.js", dependencies: { "@npr-test/core": "^0.1.0" }, ...cli },
    docs: { name: "docs", version: "0.0.0", private: true, devDependencies: { "@npr-test/core": "0.1.0" } },
  };
  for (const [directory, manifest] of Object.entries(manifests)) {
    await mkdir(join(fixture.cwd, "packages", directory), { recursive: true });
    await writeFile(join(fixture.cwd, "packages", directory, "package.json"), json({ repository, ...manifest }));
  }
  await writeFile(join(fixture.cwd, "packages/core/index.js"), 'export const message = "core";\n');
  await writeFile(join(fixture.cwd, "packages/cli/index.js"), 'export { message } from "@npr-test/core";\n');
  await writeFile(join(fixture.cwd, ".gitignore"), "node_modules/\n");
  await command("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: fixture.cwd });
  await fixture.git("add", ".");
  await fixture.git("commit", "-m", "Add workspaces");
  await fixture.git("push", "origin", "master");
  const consumed = [];
  const config = {
    ...fixture.config,
    // Listed with the dependent first, to publish in dependency order.
    workspaces: ["@npr-test/cli", "@npr-test/core"],
    validator: new HookValidator({ validateArtifact: async ({ consumer, run }) => {
      const installed = await run(process.execPath, ["--input-type=module", "--eval",
        'const { readdirSync } = await import("node:fs"); console.log(readdirSync("node_modules/@npr-test").sort().join(" "));'], { cwd: consumer });
      consumed.push(installed.trim());
    } }),
  };
  const read = async (path) => JSON.parse(await readFile(join(fixture.cwd, path), "utf8"));
  return { fixture, config, consumed, read };
}

test("workspaces release with one version, in dependency order", async (t) => {
  const { fixture, config, consumed, read } = await setup(t);
  const workflow = new ReleaseWorkflow(config);
  const state = await workflow.run(fixture);
  assert.equal(state.name, "@npr-test/root");
  assert.equal(state.verification, "verified");
  assert.deepEqual(state.artifacts.map(({ name }) => name), ["@npr-test/core", "@npr-test/cli"]);
  assert.deepEqual(fixture.published.map(({ name, version }) => `${name}@${version}`), ["@npr-test/core@0.1.0", "@npr-test/cli@0.1.0"]);
  // The CLI installs with the archive of the library, which was not published yet.
  assert.deepEqual(consumed, ["core", "cli core"]);
  const tagged = async (path) => JSON.parse(await fixture.git("show", `v0.1.0:${path}`));
  assert.equal((await tagged("packages/cli/package.json")).dependencies["@npr-test/core"], "^0.1.0");
  // The next version moves the root, the listed packages, the dependencies on them, and the lockfile.
  for (const path of ["package.json", "packages/core/package.json", "packages/cli/package.json"]) {
    assert.equal((await read(path)).version, "0.1.1");
  }
  assert.equal((await read("packages/cli/package.json")).dependencies["@npr-test/core"], "^0.1.1");
  const docs = await read("packages/docs/package.json");
  assert.deepEqual([docs.version, docs.devDependencies["@npr-test/core"]], ["0.0.0", "0.1.1"]);
  const lock = (await read("package-lock.json")).packages;
  assert.deepEqual([lock[""].version, lock["packages/cli"].version, lock["packages/cli"].dependencies["@npr-test/core"], lock["packages/docs"].version],
    ["0.1.1", "0.1.1", "^0.1.1", "0.0.0"]);
  await command("npm", ["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: fixture.cwd });
  assert.equal(await fixture.git("status", "--porcelain"), "");
  await verify(fixture);
});

test("a release that stopped after some workspaces publishes only the others", async (t) => {
  let fail = true;
  const { fixture, config } = await setup(t, { settings: { intercept: (program, args) => {
    if (fail && program === "npm" && args[0] === "publish" && args[1].endsWith("cli-0.1.0.tgz")) throw new Error("Registry is down");
  } } });
  await assert.rejects(new ReleaseWorkflow(config).run(fixture), /Registry is down/u);
  assert.deepEqual(fixture.published.map(({ name }) => name), ["@npr-test/core"]);
  fail = false;
  await fixture.git("switch", "--detach", "v0.1.0");
  await fixture.git("switch", "-C", "master");
  const state = await new ReleaseWorkflow(config).run(fixture);
  assert.equal(state.verification, "verified");
  assert.deepEqual(fixture.published.map(({ name }) => name), ["@npr-test/core", "@npr-test/cli"]);
});

test("another archive of one workspace in the registry stops the release before any publication", async (t) => {
  const { fixture, config } = await setup(t);
  // The registry gets different bytes of the CLI after the release starts, such as from a manual publication.
  const intercepted = new ReleaseWorkflow({
    ...config,
    prepare: async () => {
      fixture.published.push({ name: "@npr-test/cli", version: "0.1.0", dist: { integrity: "sha512-other", shasum: "other" } });
    },
  });
  await assert.rejects(intercepted.run(fixture), /integrity mismatch/u);
  assert.deepEqual(fixture.published.map(({ name }) => name), ["@npr-test/cli"]);
  assert.ok(!fixture.events.includes("npm publish"));
});

test("workspaces are validated before anything changes", async (t) => {
  for (const [options, config, message] of [
    [{ core: { private: true } }, {}, /core is private/u],
    [{ cli: { version: "2.0.0" } }, {}, /cli must have the root version 0\.1\.0, not 2\.0\.0/u],
    [{ core: { peerDependencies: { "@npr-test/cli": "0.1.0" } } }, {}, /depend on each other/u],
    [{ cli: { dependencies: { "@npr-test/core": ">=0.1.0" } } }, {}, /not >=0\.1\.0/u],
    [{}, { workspaces: ["@npr-test/cli"] }, /list it in `workspaces`/u],
    [{ cli: { dependencies: { "@npr-test/core": "*" } } }, {}, /not \*/u],
    [{ core: { repository: undefined } }, {}, /core needs the repository/u],
    [{}, { workspaces: ["@npr-test/missing"] }, /No installed workspace is named @npr-test\/missing/u],
  ]) {
    const { fixture, config: valid } = await setup(t, options);
    const head = await fixture.commit();
    await assert.rejects(new ReleaseWorkflow({ ...valid, ...config }).run(fixture), message);
    assert.equal(await fixture.commit(), head);
    assert.equal(fixture.published.length, 0);
  }
  for (const workspaces of [[], ["a", "a"], "a", ["../a"]]) {
    assert.throws(() => new ReleaseWorkflow({ workspaces }), /`workspaces` must be/u);
  }
  assert.throws(() => new ReleaseWorkflow({ workspaces: ["a"], projects: [{}] }), /not both/u);
});

test("preflight checks Trusted Publishing for each listed workspace", async (t) => {
  const { fixture, config } = await setup(t);
  const env = {
    ...fixture.env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/master",
    GITHUB_REPOSITORY: undefined, NPR_DEFAULT_BRANCH: "master",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/token", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
  };
  const exchanged = [];
  const fetch = async (url) => {
    if (String(url).startsWith("https://token.actions.example/")) return globalThis.Response.json({ value: "a.b.c" });
    exchanged.push(String(url).split("/package/")[1]);
    return globalThis.Response.json({ token: "secret" }, { status: 201 });
  };
  await new ReleaseWorkflow(config).preflight({ ...fixture, env, fetch, log: () => {} });
  assert.deepEqual(exchanged, ["@npr-test%2fcli", "@npr-test%2fcore"]);
});

test("semantic releases reject workspaces", () => {
  assert.throws(() => new SemanticReleaseWorkflow({ workspaces: ["a"] }), /does not support workspaces/u);
});
