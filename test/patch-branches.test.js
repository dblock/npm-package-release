import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  release, ReleaseWorkflow, SemanticReleaseWorkflow, InitializeSemanticRelease, GitHubReleaseHost, NpmPackage,
} from "../dist/index.js";
import { branchDistTag } from "../dist/package.js";
import { releaseFixture } from "./helpers/release-fixture.js";

const branches = ["master", "0-1-stable"];

// A release fixture that records the publication and hosted-release commands.
async function branchFixture(t, branch) {
  const calls = { publish: [], create: [] };
  const fixture = await releaseFixture(t, {
    intercept: async (program, args) => {
      if (program === "npm" && args[0] === "publish") calls.publish.push(args);
      if (program === "gh" && args[0] === "release" && args[1] === "create") calls.create.push(args);
    },
  });
  if (branch) {
    await fixture.git("switch", "-c", branch);
    await fixture.git("push", "-u", "origin", branch);
  }
  const remoteHead = async (name) => (await fixture.git("ls-remote", "origin", `refs/heads/${name}`)).split(/\s/u)[0];
  return { ...fixture, calls, remoteHead };
}

test("a listed maintenance branch releases to itself without moving latest", async (t) => {
  const fixture = await branchFixture(t, "0-1-stable");
  const master = await fixture.remoteHead("master");
  const result = await release(new ReleaseWorkflow({ ...fixture.config, branches }), { ...fixture, env: {
    ...fixture.env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/0-1-stable", NPR_DEFAULT_BRANCH: "master",
  } });
  await fixture.assertReleased(result);
  assert.equal(result.branch, "0-1-stable");
  assert.equal(fixture.calls.publish.length, 1);
  assert.ok(fixture.calls.publish[0].includes("--tag=release-0-1-stable"));
  assert.ok(!fixture.calls.publish[0].includes("--tag=latest"));
  assert.ok(fixture.calls.create[0].includes("--latest=false"));
  assert.equal(await fixture.remoteHead("master"), master);
  assert.equal(await fixture.remoteHead("0-1-stable"), await fixture.commit());
  assert.equal((await fixture.git("ls-remote", "origin", "refs/tags/v0.1.0")).split(/\s/u)[0],
    (await fixture.git("rev-parse", "HEAD~1")).trim());
  assert.equal((await fixture.git("rev-parse", "origin/master")).trim(), master);
});

test("the listed default branch still releases as latest", async (t) => {
  const fixture = await branchFixture(t);
  const result = await release(new ReleaseWorkflow({ ...fixture.config, branches }), fixture);
  await fixture.assertReleased(result);
  assert.equal(result.branch, "master");
  assert.ok(fixture.calls.publish[0].includes("--tag=latest"));
  assert.ok(!fixture.calls.create[0].some((arg) => arg.startsWith("--latest")));
  assert.equal(await fixture.remoteHead("master"), await fixture.commit());
});

test("distTag and an explicit host override the maintenance defaults", async (t) => {
  const fixture = await branchFixture(t, "0-1-stable");
  const host = new GitHubReleaseHost((program, args, options) => fixture.run(program, args, { cwd: fixture.cwd, ...options }),
    "npr-test/example");
  const result = await release(new ReleaseWorkflow({ ...fixture.config, branches, distTag: "latest-0", host }), fixture);
  await fixture.assertReleased(result);
  assert.ok(fixture.calls.publish[0].includes("--tag=latest-0"));
  assert.ok(!fixture.calls.create[0].some((arg) => arg.startsWith("--latest")));
});

test("unlisted branches and mismatched dispatches are rejected before publication", async (t) => {
  const fixture = await branchFixture(t, "feature");
  const initial = await fixture.commit();
  await assert.rejects(release(new ReleaseWorkflow({ ...fixture.config, branches }), fixture),
    /Release checkout must be on a listed release branch: master, 0-1-stable\./u);
  await assert.rejects(release(new ReleaseWorkflow({ ...fixture.config, branches: ["0-1-stable"] }), fixture),
    /listed release branch: 0-1-stable\./u);
  await assert.rejects(release(new ReleaseWorkflow(fixture.config), fixture), /configured default branch/u);
  // The list replaces the default: the default branch is refused unless it is listed.
  await fixture.git("switch", "master");
  await assert.rejects(release(new ReleaseWorkflow({ ...fixture.config, branches: ["0-1-stable"] }), fixture),
    /listed release branch: 0-1-stable\./u);
  // Actions must be dispatched from the branch that is checked out.
  await fixture.git("switch", "-c", "0-1-stable");
  await fixture.git("push", "-u", "origin", "0-1-stable");
  await assert.rejects(release(new ReleaseWorkflow({ ...fixture.config, branches }), { ...fixture, env: {
    ...fixture.env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/master", NPR_DEFAULT_BRANCH: "master",
  } }), /manual dispatch from the release branch/u);
  assert.equal(await fixture.commit(), initial);
  assert.equal(fixture.published.length, 0);
  assert.equal(await fixture.git("tag", "--list"), "");
});

test("a maintenance branch that advanced on the remote stops the release", async (t) => {
  const fixture = await branchFixture(t, "0-1-stable");
  await writeFile(join(fixture.cwd, "later.txt"), "Pushed by someone else.\n");
  await fixture.git("add", "later.txt");
  await fixture.git("commit", "-m", "Later work");
  await fixture.git("push", "origin", "0-1-stable");
  await fixture.git("reset", "--hard", "HEAD~1");
  await assert.rejects(release(new ReleaseWorkflow({ ...fixture.config, branches }), fixture), /Remote branch advanced/u);
  assert.equal(fixture.published.length, 0);
});

test("branch options are validated when the workflow is constructed", () => {
  for (const invalid of [[], "master", ["master", "master"], [""], [" "], [1]]) {
    assert.throws(() => new ReleaseWorkflow({ branches: invalid }), /branches must be a nonempty list of distinct branch names/u);
  }
  assert.throws(() => new ReleaseWorkflow({ defaultBranch: "master", branches }), /defaultBranch or branches, not both/u);
  assert.throws(() => new ReleaseWorkflow({ distTag: "latest-0" }), /configure branches/u);
  for (const distTag of ["1.x", "v1", "1.2.3", ">=1", "", "release/1", 1]) {
    assert.throws(() => new ReleaseWorkflow({ branches, distTag }), /npm dist-tag/u);
  }
  const listed = ["master"];
  const workflow = new ReleaseWorkflow({ branches: listed, distTag: "latest" });
  listed.push("feature");
  assert.deepEqual(workflow.config.branches, ["master"]);
  assert.ok(Object.isFrozen(workflow.config.branches));
});

test("semantic releases reject branch options", async () => {
  for (const config of [{ branches }, { distTag: "latest-0" }]) {
    assert.throws(() => new SemanticReleaseWorkflow(config), /does not support branches: it releases only from the default branch/u);
    await assert.rejects(new InitializeSemanticRelease(config).run({ analysis: { releasable: true } }), /does not support branches/u);
  }
});

test("dist-tags and the latest flag are validated and passed through", async () => {
  assert.equal(branchDistTag("0-1-stable"), "release-0-1-stable");
  assert.equal(branchDistTag("stable/1.x"), "release-stable-1.x");
  assert.equal(new NpmPackage().tag, "latest");
  const bound = new NpmPackage("/somewhere", undefined, { tag: "latest-1" }).bind({ cwd: "/elsewhere", run: async () => "", env: {} });
  assert.equal(bound.tag, "latest-1");
  assert.equal(bound.cwd, "/elsewhere");
  assert.throws(() => new NpmPackage(undefined, undefined, { tag: "1.x" }), /npm dist-tag/u);
  assert.throws(() => new GitHubReleaseHost(async () => "", "owner/repository", { latest: "no" }), /latest must be true or false/u);
  assert.equal(new GitHubReleaseHost(async () => "", "owner/repository").latest, undefined);
  assert.equal(new GitHubReleaseHost(async () => "", "owner/repository", { latest: true }).latest, true);
});
