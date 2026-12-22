import assert from "node:assert/strict";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { URL } from "node:url";
import { notifyFailure, ReleaseWorkflow, SemanticReleaseWorkflow } from "../dist/index.js";
import { releaseFixture } from "./helpers/release-fixture.js";

const names = [
  "NPR_STATUS", "NPR_RELEASE_VERSION", "NPR_NEXT_VERSION", "NPR_CHANNEL", "NPR_TAG", "NPR_RELEASE_COMMIT", "NPR_VERIFICATION", "NPR_ERROR",
];

// Each call appends its working directory and variables to a file outside the repository.
function recorder(path, exitCode = 0) {
  return [process.execPath, "--eval", `
    const { appendFileSync } = require("node:fs");
    const variables = Object.fromEntries(${JSON.stringify(names)}.filter((name) => name in process.env).map((name) => [name, process.env[name]]));
    appendFileSync(process.argv[1], JSON.stringify({ cwd: process.cwd(), variables }) + "\\n");
    process.exitCode = ${exitCode};
  `, path];
}

async function calls(path) {
  return (await readFile(path, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function setup(t, settings, exitCode) {
  const fixture = await releaseFixture(t, settings);
  const log = join(fixture.directory, "callbacks.jsonl");
  const commands = { successCommand: recorder(log, exitCode), failureCommand: recorder(log, exitCode) };
  return { fixture, log, config: { ...fixture.config, ...commands } };
}

test("successCommand runs once in the repository root after the whole release", async (t) => {
  const { fixture, log, config } = await setup(t);
  // Variables of an outer release never reach the command.
  const env = { ...fixture.env, NPR_ERROR: "inherited" };
  const state = await new ReleaseWorkflow(config).run({ ...fixture, env });
  const [call, ...others] = await calls(log);
  assert.equal(others.length, 0);
  // Git prints forward slashes on Windows.
  assert.equal(await realpath(call.cwd), await realpath((await fixture.git("rev-parse", "--show-toplevel")).trim()));
  assert.deepEqual(call.variables, {
    NPR_STATUS: "success", NPR_RELEASE_VERSION: "0.1.0", NPR_NEXT_VERSION: "0.1.1", NPR_CHANNEL: "", NPR_TAG: "v0.1.0",
    NPR_RELEASE_COMMIT: state.releaseCommit, NPR_VERIFICATION: "verified",
  });
});

test("preparation runs no command, and a failed release runs failureCommand once with the original error", async (t) => {
  let fail = true;
  const { fixture, log, config } = await setup(t, {
    intercept: (program, args) => {
      if (fail && program === "npm" && args[0] === "publish") throw new Error("Registry is down");
    },
  });
  const workflow = new ReleaseWorkflow(config);
  await workflow.prepare(fixture);
  assert.deepEqual(await calls(log), []);
  await assert.rejects(workflow.run(fixture), /^Error: Registry is down$/u);
  assert.deepEqual((await calls(log)).map(({ variables }) => variables), [{
    NPR_STATUS: "failure", NPR_RELEASE_VERSION: "0.1.0", NPR_NEXT_VERSION: "0.1.1", NPR_CHANNEL: "", NPR_ERROR: "Registry is down",
  }]);
  fail = false;
  await workflow.run(fixture);
  assert.deepEqual((await calls(log)).map(({ variables }) => variables.NPR_STATUS), ["failure", "success"]);
});

test("a failing successCommand fails a complete release without running failureCommand", async (t) => {
  const { fixture, log, config } = await setup(t, {}, 3);
  await assert.rejects(new ReleaseWorkflow(config).run(fixture),
    /^Error: The release of v0\.1\.0 succeeded, but the successCommand failed\. /u);
  assert.deepEqual((await calls(log)).map(({ variables }) => variables.NPR_STATUS), ["success"]);
  assert.equal(fixture.published.length, 1);
});

test("a failing failureCommand is logged and keeps the release error", async (t) => {
  const { fixture, config } = await setup(t, { registryError: new Error("Registry is down") }, 3);
  await assert.rejects(new ReleaseWorkflow(config).run(fixture), /^Error: Registry is down$/u);
  assert.equal(fixture.events.filter((event) => event.startsWith("[npr] The failureCommand failed. ")).length, 1);
});

test("failureCommand runs with a long error cut, and for a version that names no channel", async (t) => {
  const { fixture, log, config } = await setup(t, { registryError: new Error("\0" + "x".repeat(200_000)) });
  await assert.rejects(new ReleaseWorkflow(config).run(fixture));
  await assert.rejects(new ReleaseWorkflow(config).run({ ...fixture, version: "nxt" }), /version or channel/u);
  const [long, unknown] = (await calls(log)).map(({ variables }) => variables);
  assert.equal(long.NPR_ERROR, "x".repeat(4000));
  assert.equal(unknown.NPR_CHANNEL, "");
});

test("notifyFailure reports the retained preparation error, or that nothing was retained", async (t) => {
  const { fixture, log, config } = await setup(t);
  const workflow = new ReleaseWorkflow({ ...config, prepare: async () => { throw new Error("Docs are stale"); } });
  await notifyFailure(workflow, fixture);
  await assert.rejects(workflow.prepare(fixture), /Docs are stale/u);
  await notifyFailure(workflow, fixture);
  assert.deepEqual((await calls(log)).map(({ variables }) => [variables.NPR_RELEASE_VERSION, variables.NPR_ERROR]), [
    ["", "The release failed before publication; see the job log."],
    ["0.1.0", "Docs are stale"],
  ]);
});

test("notify-failure runs the configured command from the command line", async (t) => {
  const { fixture, log } = await setup(t);
  const cli = join(process.cwd(), "bin/npr.js");
  const index = new URL("../dist/index.js", import.meta.url).href;
  const path = join(fixture.directory, "npr.config.mjs");
  await writeFile(path, `import { ReleaseWorkflow } from ${JSON.stringify(index)};\n` +
    `export default new ReleaseWorkflow({ failureCommand: ${JSON.stringify(recorder(log))} });\n`);
  await fixture.run(process.execPath, [cli, "notify-failure", "--config", path, "--artifact-directory", fixture.artifactDirectory], {
    cwd: fixture.cwd, env: fixture.env,
  });
  assert.equal((await calls(log))[0].variables.NPR_STATUS, "failure");
});

test("commands must be program and argument lists, and a workflow without failureCommand notifies nothing", async () => {
  for (const Workflow of [ReleaseWorkflow, SemanticReleaseWorkflow]) {
    for (const option of ["successCommand", "failureCommand"]) {
      for (const value of ["notify", [], [""], ["notify", 1], null]) {
        assert.throws(() => new Workflow({ [option]: value }),
          new RegExp(`^Error: ${option} must be a nonempty array of program and argument strings\\.$`, "u"));
      }
    }
    await new Workflow().notifyFailure({ run: async () => { assert.fail("Nothing to run"); } });
  }
  await assert.rejects(notifyFailure({}), /^Error: Export a workflow instance implementing notifyFailure\.$/u);
});
