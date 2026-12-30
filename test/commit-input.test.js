import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { parse } from "yaml";
import { Channel, preflight, ReleaseWorkflow, SemanticReleaseWorkflow } from "../dist/index.js";
import { releaseFixture } from "./helpers/release-fixture.js";
import { change, dated, release, remoteTags, tagOnlyFixture, tip } from "./helpers/tag-only.js";

const { Response } = globalThis;
const definition = async (path) => parse(await readFile(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8"));
const workflow = await definition(".github/workflows/release.yml");
const action = await definition("action.yml");
const interfaces = { workflow: workflow.jobs.release.steps, action: action.runs.steps };
const named = (steps, name) => steps.find((step) => step.name === name);
const { run: script } = named(interfaces.workflow, "Check Commit Input");
const refusal = /^Error: The commit input needs a channel or branchUpdates: "none"; any other release starts at the head of its branch\.$/u;

// In a UTF-8 locale, the bash of macOS matches uppercase letters with a range such as a-f.
function check(fixture, commit, env = {}, cwd = fixture.cwd) {
  const { status, stderr } = spawnSync("sh", ["-e", "-c", script], { cwd, encoding: "utf8", env: {
    ...process.env, LC_ALL: "en_US.UTF-8", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF_NAME: "master", NPR_COMMIT: commit, ...env,
  } });
  return { status, stderr };
}

test("both interfaces take an optional commit and check it before anything from the project runs", () => {
  const input = workflow.on.workflow_call.inputs.commit;
  assert.deepEqual([input.type, input.default, action.inputs.commit.default], ["string", "", ""]);
  for (const steps of Object.values(interfaces)) {
    const step = named(steps, "Check Commit Input");
    assert.equal(step.if, "${{ inputs.commit != '' }}");
    assert.equal(step.run, script);
    assert.equal(step["continue-on-error"], undefined);
  }
  assert.doesNotMatch(script, /\$\{\{/u);
  assert.equal(workflow.jobs.release.env.NPR_COMMIT, "${{ inputs.commit }}");
  for (const name of ["Check Commit Input", "Check Release Prerequisites", "Prepare Release", "Publish Release"]) {
    assert.equal(named(interfaces.action, name).env.NPR_COMMIT, "${{ inputs.commit }}");
  }
  // System setup runs before the checkout, so it cannot run code of the commit.
  assert.deepEqual(interfaces.workflow.slice(0, 5).map(({ name }) => name),
    ["Keep Container Search Path", "Set Up System", "Check Out Release Branch", "Check Commit Input", "Set Up Node"]);
  assert.equal(interfaces.action[0].name, "Check Commit Input");
});

test("a failed commit check runs no code of the project afterwards", () => {
  for (const steps of Object.values(interfaces)) {
    const later = steps.slice(steps.indexOf(named(steps, "Check Commit Input")) + 1);
    // Only a step with a status function runs after a failed step.
    const surviving = later.filter((step) => /\b(?:always|failure|cancelled)\(\)/u.test(step.if));
    assert.deepEqual(surviving.map(({ name }) => name), ["Run Failure Command", "Preserve Release Artifacts"]);
    const [notify, upload] = surviving;
    // The failure command needs a step that ran, and the check skips all of these when it fails.
    assert.match(notify.if.replaceAll(/\s+/gu, " "), /failure\(\) && .*\(steps\.preflight\.outcome == 'failure' \|\| steps\.prepare\.outcome == 'failure' \|\| \(steps\.prepare\.outcome == 'success' && steps\.publish\.outcome == 'skipped'\)\) \}\}$/u);
    for (const name of ["Check Release Prerequisites", "Prepare Release"]) assert.equal(named(later, name).if, undefined);
    assert.match(upload.uses, /^actions\/upload-artifact@/u);
  }
});

test("the commit check accepts only a checked-out commit in the history of a dispatched branch", {
  skip: process.platform === "win32",
}, async (t) => {
  const fixture = await tagOnlyFixture(t);
  const source = await fixture.commit();
  const head = await change(fixture, "Move the branch");
  await fixture.git("switch", "--quiet", "--detach", source);
  assert.deepEqual(check(fixture, source, { GITHUB_SHA: head }), { status: 0, stderr: "" });
  assert.equal(check(fixture, source, { GITHUB_SHA: source }).status, 0);
  const refused = (commit, message, env, cwd) => {
    const result = check(fixture, commit, { GITHUB_SHA: head, ...env }, cwd);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
  };
  for (const event of ["push", "workflow_run", "pull_request", ""]) {
    refused(source, /^The commit input needs a manual dispatch\.$/mu, { GITHUB_EVENT_NAME: event });
  }
  for (const commit of [source.slice(0, 12), `${source}0`, source.slice(1) + "G", "A".repeat(40), "master", "v1.2.0", "$(touch injected)", `${source}\n`]) {
    refused(commit, /^The commit input must be a full 40-character commit SHA in lowercase\.$/mu);
  }
  refused(head, new RegExp(`^The checkout is at ${source}, not at commit ${head}\\. Check out the commit first\\.$`, "mu"));

  const missing = (commit) => new RegExp(`^Commit ${commit} is not in the history of master at `, "mu");
  refused(source, missing(source), { GITHUB_SHA: "" });
  await fixture.git("commit", "--quiet", "--allow-empty", "-m", "A commit off the branch");
  const fork = await fixture.commit();
  refused(fork, missing(fork));

  // A shallow clone does not have the head of the branch, so the check cannot confirm the history.
  const shallow = join(fixture.directory, "shallow");
  await fixture.git("push", "--quiet", "origin", `${source}:refs/heads/source`);
  const remote = pathToFileURL((await fixture.git("remote", "get-url", "origin")).trim()).href;
  await fixture.git("clone", "--quiet", "--depth", "1", "--branch", "source", remote, shallow);
  refused(source, missing(source), {}, shallow);
});

test("a release that brings its commits to the branch refuses the commit input before it edits anything", async (t) => {
  const fixture = await releaseFixture(t);
  const source = await change(fixture, "feat: Add a feature");
  const options = { ...fixture, version: "0.2.0", env: { ...fixture.env, NPR_COMMIT: source } };
  const pullRequests = { find: async () => undefined, open: async () => assert.fail("No pull request is opened.") };
  for (const settings of [{}, { branchUpdates: "push" }, { branchUpdates: "pull-request", pullRequests }]) {
    const release = new ReleaseWorkflow({ ...fixture.config, host: null, ...settings });
    for (const run of [() => preflight(release, options), () => release.prepare(options), () => release.run(options)]) await assert.rejects(run, refusal);
    const semantic = new SemanticReleaseWorkflow({ host: null, ...settings });
    for (const run of [() => preflight(semantic, options), () => semantic.prepare({ ...options, version: undefined })]) await assert.rejects(run, refusal);
  }
  assert.equal(await fixture.commit(), source);
  assert.equal(await fixture.git("status", "--porcelain"), "");
  assert.deepEqual(await remoteTags(fixture), []);
  assert.equal(fixture.published.length, 0);
  // An empty input is no input.
  assert.equal((await new ReleaseWorkflow({ ...fixture.config, host: null }).run({ ...options, env: { ...fixture.env, NPR_COMMIT: "" } })).version, "0.2.0");
});

/** Moves the branch after the commit to release, and checks that commit out as the reusable workflow does. */
async function earlierCommit(fixture, branch = "master") {
  const source = await fixture.commit();
  const head = await change(fixture, "Move the branch", dated("9.9.9"));
  await fixture.git("switch", "--quiet", "--detach", source);
  const env = {
    ...fixture.env, NPR_COMMIT: source, NPR_DEFAULT_BRANCH: "master", GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: `refs/heads/${branch}`, GITHUB_REF_NAME: branch, GITHUB_SHA: head,
  };
  if (process.platform !== "win32") assert.deepEqual(check(fixture, source, env), { status: 0, stderr: "" });
  // The prerequisite check also exchanges an OIDC token at npm and reads the rules of the repository.
  const checks = {
    ...fixture,
    env: { ...env, GITHUB_REPOSITORY: "npr-test/example", ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/token", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token" },
    fetch: async (url) => String(url).startsWith("https://token.actions.example/") ? Response.json({ value: "a.b.c" }) : Response.json({ token: "npm_secret" }, { status: 201 }),
    run: async (program, args, options) => program === "gh" && args[0] === "api" ? "[]" : fixture.run(program, args, options),
  };
  return { source, head, env, checks };
}

test("a tag-only release of an earlier commit tags a commit on top of it and leaves the branch alone", async (t) => {
  const fixture = await tagOnlyFixture(t);
  const { source, head, env, checks } = await earlierCommit(fixture);
  const config = { ...fixture.config, host: null };
  const options = { ...fixture, version: "1.2.0", env };
  assert.equal((await preflight(new ReleaseWorkflow(config), { ...checks, version: "1.2.0" })).branch, "master");
  await new ReleaseWorkflow(config).prepare(options);
  assert.deepEqual(await remoteTags(fixture), []);
  const result = await new ReleaseWorkflow(config).run(options);
  assert.equal(result.branch, "master");
  assert.deepEqual(await remoteTags(fixture), ["refs/tags/v1.2.0"]);
  assert.equal((await fixture.git("rev-parse", "v1.2.0^")).trim(), source);
  assert.equal(await tip(fixture), head);
});

test("a tag-only release refuses a version that is released from another commit, and changes nothing", async (t) => {
  const fixture = await tagOnlyFixture(t);
  await release(fixture, "1.2.0");
  await change(fixture, "Another change");
  const { source, env, checks } = await earlierCommit(fixture);
  const state = async () => ({
    remote: await fixture.git("ls-remote", "origin"), refs: await fixture.git("show-ref"), head: await fixture.commit(),
    status: await fixture.git("status", "--porcelain"), published: fixture.published.length,
  });
  const before = await state();
  assert.deepEqual([before.head, before.status, before.published], [source, "", 1]);
  const again = new ReleaseWorkflow({ ...fixture.config, host: null });
  const options = { ...fixture, version: "1.2.0", env };
  for (const run of [() => preflight(again, { ...checks, version: "1.2.0" }), () => again.prepare(options), () => again.run(options)]) {
    await assert.rejects(run, /^Error: Version 1\.2\.0 is already released from another commit; choose a higher version\.$/u);
    assert.deepEqual(await state(), before);
  }
});

test("a tag-only release that changes nothing tags the earlier commit itself, for the dispatched maintenance branch", async (t) => {
  const fixture = await tagOnlyFixture(t, ["0.1.0"]);
  await fixture.git("push", "--quiet", "origin", "master:refs/heads/0-1-stable");
  await fixture.git("fetch", "--quiet", "origin");
  const { source, head, env } = await earlierCommit(fixture, "0-1-stable");
  const config = { ...fixture.config, host: null, branches: ["master", "0-1-stable"] };
  const result = await new ReleaseWorkflow(config).run({ ...fixture, version: "0.1.0", env });
  assert.equal(result.branch, "0-1-stable");
  assert.equal((await fixture.git("rev-parse", "v0.1.0")).trim(), source);
  assert.equal(await tip(fixture), head);
});

test("a channel build of an earlier commit tags a commit on top of it and leaves the branch alone", async (t) => {
  const fixture = await releaseFixture(t);
  const { source, head, env, checks } = await earlierCommit(fixture);
  const config = { ...fixture.config, changelog: null, host: null, channels: { next: new Channel({ destinations: ["npm"] }) } };
  const options = { ...fixture, version: "next", env };
  assert.equal((await preflight(new ReleaseWorkflow(config), { ...checks, version: "next" })).branch, "master");
  const result = await new ReleaseWorkflow(config).run(options);
  assert.equal(result.branch, "master");
  assert.equal(result.initialCommit, source);
  assert.deepEqual(await remoteTags(fixture), [`refs/tags/v${result.version}`, `refs/tags/v${result.version}^{}`]);
  assert.equal((await fixture.git("rev-parse", `v${result.version}^`)).trim(), source);
  assert.equal(await tip(fixture), head);
});

test("a channel build of a commit older than the newest build gets the next build number", async (t) => {
  const fixture = await releaseFixture(t);
  const config = { ...fixture.config, changelog: null, host: null, channels: { next: new Channel({ destinations: ["npm"] }) } };
  const { source, head, env } = await earlierCommit(fixture);
  await fixture.git("switch", "--quiet", "master");
  assert.equal((await new ReleaseWorkflow(config).run({ ...fixture, version: "next" })).version, "0.1.0-next.1");
  await fixture.git("switch", "--quiet", "--detach", source);
  const result = await new ReleaseWorkflow(config).run({ ...fixture, version: "next", env });
  assert.equal(result.version, "0.1.0-next.2");
  assert.equal((await fixture.git("rev-parse", "v0.1.0-next.1^")).trim(), head);
  assert.equal((await fixture.git("rev-parse", "v0.1.0-next.2^")).trim(), source);
  assert.equal(fixture.published.length, 2);
  assert.equal(await tip(fixture), head);
});
