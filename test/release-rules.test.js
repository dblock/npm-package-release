import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  Channel, Git, prepare, release, ReleaseWorkflow, SemanticReleaseWorkflow,
} from "../dist/index.js";
import { command } from "../dist/command.js";
import { releaseFixture } from "./helpers/release-fixture.js";

const tags = async (fixture) => (await fixture.git("ls-remote", "--tags", "origin")).trim();

async function commit(fixture, subject) {
  await writeFile(join(fixture.cwd, "notes.txt"), `${subject}\n`);
  await fixture.git("add", "notes.txt");
  await fixture.git("commit", "--quiet", "-m", subject);
  return fixture.commit();
}

async function untouched(fixture, head) {
  assert.equal(await fixture.commit(), head);
  assert.equal(await fixture.git("status", "--porcelain"), "");
  assert.deepEqual(fixture.published, []);
}

test("unknown and renamed settings fail by name", async (t) => {
  const fixture = await releaseFixture(t);
  for (const [config, message] of [
    [{ chnagelog: null }, /^Error: Unsupported release option: chnagelog\.$/u],
    [{ branch: "main" }, /^Error: Unsupported release option: branch; use defaultBranch\.$/u],
    [{ generated: ["dist/**"] }, /use generatedFiles\.$/u],
    [{ nextDevelopment: false }, /use development\.$/u],
  ]) {
    assert.throws(() => new ReleaseWorkflow(config), message);
    assert.throws(() => new SemanticReleaseWorkflow(config), message);
  }
  assert.throws(() => new Channel({ destination: ["npm"] }), /^Error: Unsupported Channel option: destination\.$/u);
  assert.throws(() => new Git(() => "", { branch: "main" }), /^Error: Unsupported Git option: branch\.$/u);
  await assert.rejects(release(new ReleaseWorkflow(fixture.config), { ...fixture, artifacts: "elsewhere" }),
    /^Error: Unsupported run option: artifacts; use artifactDirectory\.$/u);
});

test("a floating tag conflict stops the release before anything changes", async (t) => {
  const fixture = await releaseFixture(t);
  await fixture.git("tag", "v0");
  await fixture.git("push", "--quiet", "origin", "v0");
  const head = await commit(fixture, "Fix a bug");
  await fixture.git("push", "--quiet", "origin", "master");
  const before = await tags(fixture);
  await assert.rejects(release(new ReleaseWorkflow({ ...fixture.config, floatingTags: ["major"] }), fixture),
    /^Error: Floating tag v0 points at a commit without a v0 release tag/u);
  await untouched(fixture, head);
  assert.equal(await tags(fixture), before);
});

test("a version must be higher than the releases on the branch's history", async (t) => {
  const fixture = await releaseFixture(t);
  await fixture.git("tag", "v1.0.0");
  await fixture.git("push", "--quiet", "origin", "v1.0.0");
  const head = await commit(fixture, "Add a feature");
  await fixture.git("push", "--quiet", "origin", "master");
  const workflow = new ReleaseWorkflow(fixture.config);
  for (const version of ["0.9.0", "1.0.0-rc.1"]) {
    await assert.rejects(release(workflow, { ...fixture, version }), /is not higher than 1\.0\.0, which is released on this branch/u);
  }
  await assert.rejects(release(workflow, { ...fixture, version: "1.0.0" }), /Version 1\.0\.0 is already released on this branch/u);
  await untouched(fixture, head);
});

test("a maintenance branch releases a line older than the default branch's", async (t) => {
  const fixture = await releaseFixture(t);
  await fixture.git("switch", "--quiet", "-c", "0.x");
  await fixture.git("push", "--quiet", "-u", "origin", "0.x");
  await fixture.git("switch", "--quiet", "master");
  await commit(fixture, "Start 2.x");
  await fixture.git("tag", "v2.0.0");
  await fixture.git("push", "--quiet", "origin", "master", "v2.0.0");
  await fixture.git("switch", "--quiet", "0.x");
  const result = await release(new ReleaseWorkflow({ ...fixture.config, branches: ["master", "0.x"] }), fixture);
  assert.equal(result.version, "0.1.0");
});

test("a channel build follows a manual prerelease, but not a stable release of its base version", async (t) => {
  const fixture = await releaseFixture(t);
  const config = { ...fixture.config, channels: { next: new Channel() } };
  await fixture.git("tag", "v0.1.0-rc.1");
  await commit(fixture, "Add a feature");
  await fixture.git("push", "--quiet", "origin", "master", "v0.1.0-rc.1");
  const git = () => new Git((program, args) => command(program, args, { cwd: fixture.cwd }), { channel: "next" });
  const first = git();
  await first.initialize();
  await first.checkVersion("0.1.0-next.1");
  await fixture.git("tag", "v0.1.0");
  await commit(fixture, "Add another feature");
  await fixture.git("push", "--quiet", "origin", "master", "v0.1.0");
  await assert.rejects(release(new ReleaseWorkflow(config), { ...fixture, version: "next" }),
    /Version 0\.1\.0-next\.1 is not higher than 0\.1\.0, which is released on this branch/u);
});

test("SOURCE_DATE_EPOCH is the source commit's time, also on a rerun from the release commit", async (t) => {
  const fixture = await releaseFixture(t);
  const source = await fixture.commit();
  const time = async (ref) => (await fixture.git("show", "-s", "--format=%ct", ref)).trim();
  const expected = await time(source);
  const workflow = new ReleaseWorkflow(fixture.config);
  const built = await prepare(workflow, { ...fixture, env: { ...fixture.env, SOURCE_DATE_EPOCH: "1" } });
  assert.equal(built.runtime.env.SOURCE_DATE_EPOCH, expected);

  const rerun = await releaseFixture(t);
  const rerunSource = await rerun.commit();
  await writeFile(join(rerun.cwd, "notes.txt"), "Released.\n");
  await rerun.git("add", "notes.txt");
  await command("git", ["commit", "--quiet", "-m", "Prepare release 0.1.0"],
    { cwd: rerun.cwd, env: { GIT_COMMITTER_DATE: "2000000000 +0000" } });
  await rerun.git("tag", "v0.1.0");
  await rerun.git("push", "--quiet", "origin", "master", "v0.1.0");
  const repository = new Git((program, args) => command(program, args, { cwd: rerun.cwd }));
  await repository.initialize();
  assert.equal(await repository.sourceOf("0.1.0"), rerunSource);
  assert.equal(await repository.sourceOf("0.2.0"), await rerun.commit());
});

test("without a changelog the notes are a single release line", async (t) => {
  const fixture = await releaseFixture(t);
  await prepare(new ReleaseWorkflow({ ...fixture.config, changelog: null }), fixture);
  assert.match(await readFile(join(fixture.artifactDirectory, "release-notes.md"), "utf8"), /^Release 0\.1\.0\.\n?$/u);
  const semantic = await releaseFixture(t);
  const workflow = new SemanticReleaseWorkflow({ verifier: semantic.config.verifier, validator: semantic.config.validator, changelog: null });
  const result = await release(workflow, { ...semantic, version: "1.0.0" });
  assert.equal(result.verification, "verified");
  assert.match(await readFile(join(semantic.artifactDirectory, "release-notes.md"), "utf8"), /^Release 1\.0\.0\.\n?$/u);
});

test("channel pruning keeps manual prereleases of other release branches", async (t) => {
  const fixture = await releaseFixture(t);
  await fixture.git("switch", "--quiet", "-c", "0.x");
  await fixture.git("push", "--quiet", "-u", "origin", "0.x");
  await fixture.git("switch", "--quiet", "master");
  await commit(fixture, "Start 2.x");
  await fixture.git("tag", "v2.0.0-next.1");
  await fixture.git("push", "--quiet", "origin", "master", "v2.0.0-next.1");
  await fixture.git("switch", "--quiet", "0.x");
  const run = (program, args) => command(program, args, { cwd: fixture.cwd });
  const git = new Git(run, { channel: "next", branches: ["master", "0.x", "gone"] });
  await git.initialize();
  assert.equal(git.branch, "0.x");
  assert.deepEqual(await git.channelBuilds("next"), []);
});

test("a channel build of an older commit fails after a later stable release on its branch", async (t) => {
  const fixture = await releaseFixture(t);
  const old = await fixture.commit();
  await commit(fixture, "Add a feature");
  await fixture.git("tag", "v0.1.0");
  await fixture.git("push", "--quiet", "origin", "master", "v0.1.0");
  await fixture.git("switch", "--quiet", "--detach", old);
  const git = new Git((program, args) => command(program, args, { cwd: fixture.cwd }), { channel: "next" });
  await git.initialize();
  await assert.rejects(git.checkVersion("0.1.0-next.1"), /is not higher than 0\.1\.0/u);
});
