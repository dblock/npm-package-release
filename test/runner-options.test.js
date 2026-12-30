import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import { parse } from "yaml";

const workflow = parse(await readFile(fileURLToPath(new URL("../.github/workflows/release.yml", import.meta.url)), "utf8"));
const job = workflow.jobs.release;
const step = (name) => job.steps.find((candidate) => candidate.name === name);

// actions/github-script runs the script as the body of an async function with `require` in scope.
async function systemSetup(command, env = {}) {
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const script = new AsyncFunction("require", "process", step("Set Up System").with.script);
  await script(createRequire(import.meta.url), { env: { ...process.env, ...env, NPR_SYSTEM_SETUP_COMMAND: command } });
}

test("the reusable workflow keeps its runner unless a caller selects another runner or container", () => {
  const { inputs } = workflow.on.workflow_call;
  assert.deepEqual(
    Object.fromEntries(["runs-on", "container", "system-setup-command"].map((name) => [name, [inputs[name].type, inputs[name].default]])),
    { "runs-on": ["string", "ubuntu-latest"], container: ["string", ""], "system-setup-command": ["string", ""] },
  );
  assert.equal(job["runs-on"], "${{ inputs.runs-on }}");
  assert.equal(job.container, "${{ inputs.container }}");
  assert.equal(step("Keep Container Search Path").if, "${{ inputs.container != '' }}");
  assert.equal(step("Set Up System").if, "${{ inputs.system-setup-command != '' }}");
  assert.equal(step("Set Up System").env.NPR_SYSTEM_SETUP_COMMAND, "${{ inputs.system-setup-command }}");
  // System setup runs first, before anything is checked out or installed.
  assert.deepEqual(job.steps.slice(0, 3).map(({ name }) => name), [
    "Keep Container Search Path", "Set Up System", "Check Out Release Branch",
  ]);
});

test("the release job runs in the release environment unless a caller chooses another", () => {
  const { environment } = workflow.on.workflow_call.inputs;
  assert.deepEqual([environment.type, environment.default], ["string", "release"]);
  // Without the fallback, an empty input would skip the environment and its reviewers.
  assert.equal(job.environment, "${{ inputs.environment || 'release' }}");
});

test("the build command is a shell command from the environment, run where npm run build ran", async (t) => {
  const { inputs } = workflow.on.workflow_call;
  assert.deepEqual([inputs["build-command"].type, inputs["build-command"].default], ["string", ""]);
  assert.equal(inputs.build, undefined);
  const build = step("Build Release Tooling");
  assert.equal(build.if, "${{ inputs.build-command != '' }}");
  assert.equal(build.env.NPR_BUILD_COMMAND, "${{ inputs.build-command }}");
  assert.equal(job.steps.indexOf(build), job.steps.indexOf(step("Install Project Dependencies")) + 1);
  // Linux containers without bash run steps with sh -e; quoting and && work there, and a failing command fails the step.
  if (process.platform === "win32") return;
  const directory = await mkdtemp(join(tmpdir(), "npr-build-command-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const run = (command) => spawnSync("sh", ["-e", "-c", build.run], { cwd: directory, env: { ...process.env, NPR_BUILD_COMMAND: command } });
  assert.equal(run(`printf '%s' "a b" > out && printf ' c' >> out`).status, 0);
  assert.equal(await readFile(join(directory, "out"), "utf8"), "a b c");
  assert.notEqual(run("printf x > failed && false").status, 0);
});

test("system setup runs JSON argv without the repository token or runner credentials", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "npr-system-setup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, "env.json");
  await systemSetup(JSON.stringify([process.execPath, "-e",
    "require('fs').writeFileSync(process.argv[1], JSON.stringify(process.env))", output]), {
    GH_TOKEN: "secret", INPUT_SCRIPT: "script", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc", ACTIONS_RUNTIME_TOKEN: "runtime",
    NPR_KEPT: "kept",
  });
  const env = JSON.parse(await readFile(output, "utf8"));
  assert.equal(env.NPR_KEPT, "kept");
  for (const name of ["GH_TOKEN", "INPUT_SCRIPT", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_RUNTIME_TOKEN"]) {
    assert.equal(env[name], undefined, name);
  }
});

test("system setup rejects anything but nonempty JSON argv and fails with the command", async () => {
  for (const command of ["apt-get install git", "[]", '[""]', '["apt-get", 1]', '"apt-get"', "{}"]) {
    await assert.rejects(systemSetup(command), /^Error: system-setup-command must be JSON argv\.$/u, command);
  }
  await assert.rejects(systemSetup(JSON.stringify([process.execPath, "-e", "process.exit(3)"])),
    /system-setup-command exited with 3\./u);
  if (process.platform !== "win32") {
    await assert.rejects(systemSetup(JSON.stringify([process.execPath, "-e", "process.kill(process.pid, 'SIGTERM')"])),
      /system-setup-command exited with SIGTERM\./u);
  }
  await assert.rejects(systemSetup('["npr-missing-system-setup-command"]'), { code: "ENOENT" });
});
