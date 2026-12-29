import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { Channel, Git, GitHubReleaseNotes, KeepAChangelog, preflight, ReleaseWorkflow, SemanticReleaseWorkflow } from "../dist/index.js";
import { releaseCommitMessage } from "../dist/branch-updates.js";
import { releaseFixture } from "./helpers/release-fixture.js";
import { change, channelVersions, dated, release, remoteTags, tagOnlyFixture, tip } from "./helpers/tag-only.js";

test("a tag-only release pushes only its tag, and a rerun finishes it", async (t) => {
  const fixture = await tagOnlyFixture(t);
  const source = await fixture.commit();
  const result = await release(fixture, "1.2.0", { host: undefined });
  assert.equal(result.verification, "verified");
  assert.equal(result.branchUpdates, "none");
  assert.equal(result.nextVersion, undefined);
  assert.equal(await tip(fixture), source);
  assert.equal((await fixture.git("rev-parse", "v1.2.0^")).trim(), source);
  assert.equal((await fixture.git("show", "-s", "--format=%B", "v1.2.0")).trim(), releaseCommitMessage("1.2.0", "none"));
  assert.equal(releaseCommitMessage("1.2.0", "none"), "Prepare release 1.2.0\n\nBranch-Updates: none");
  assert.equal(releaseCommitMessage("1.2.0"), "Prepare release 1.2.0");
  assert.equal(JSON.parse(await fixture.git("show", "v1.2.0:package.json")).version, "1.2.0");
  assert.equal(JSON.parse(await fixture.git("show", "master:package.json")).version, "0.1.0");
  assert.equal((await fixture.git("rev-parse", "master")).trim(), source);
  assert.deepEqual(await remoteTags(fixture), ["refs/tags/v1.2.0"]);
  assert.equal(await fixture.git("status", "--porcelain"), "");

  // The branch moves on, and a clean checkout of the source commit runs the same release again.
  const tag = await fixture.git("rev-parse", "v1.2.0");
  await change(fixture, "Fix a bug");
  await fixture.git("switch", "--quiet", "--detach", source);
  await fixture.git("tag", "-d", "v1.2.0");
  assert.equal((await release(fixture, "1.2.0", { host: undefined })).verification, "verified");
  assert.equal(await fixture.git("rev-parse", "v1.2.0"), tag);
  assert.equal(fixture.published.length, 1);
});

test("a tag-only release that changes nothing tags its source commit", async (t) => {
  const fixture = await tagOnlyFixture(t, ["0.1.0"]);
  const source = await fixture.commit();
  assert.equal((await release(fixture, "0.1.0")).releaseCommit, source);
  assert.equal((await fixture.git("rev-parse", "v0.1.0")).trim(), source);
  assert.equal((await release(fixture, "0.1.0")).releaseCommit, source);
});

test("a tag-only release needs an exact version and a dated changelog section before it edits anything", async (t) => {
  const fixture = await tagOnlyFixture(t);
  for (const version of [undefined, " "]) {
    await assert.rejects(release(fixture, version),
      /^Error: A release with branchUpdates: "none" needs an exact version, such as 1\.2\.0, because the branch does not keep the released version\.$/u);
  }
  for (const version of ["minor", "patch"]) await assert.rejects(release(fixture, version), /Unknown version or channel/u);
  const undated = "CHANGELOG.md has no dated section for 1.3.0, and a tag-only release does not date it on the branch. Date it in a pull request first.";
  await assert.rejects(release(fixture, "1.3.0"), (error) => error.message.endsWith(undated));
  await assert.rejects(release(fixture, "1.3.0", { changelog: new KeepAChangelog() }), (error) => error.message.endsWith(undated));
  await assert.rejects(release(fixture, "1.3.0", { changelog: { release: async () => "", next: async () => {} } }),
    /^Error: branchUpdates: "none" requires a changelog that implements checkDated or generates its notes, or null\.$/u);
  assert.equal(fixture.events.includes("prepare"), false);
  assert.equal(await fixture.git("status", "--porcelain"), "");
  // Nothing is left behind as unreleased without a changelog.
  assert.equal((await release(fixture, "1.3.0", { changelog: null })).version, "1.3.0");
});

test("several versions release from one commit, and no version below a release of the branch", async (t) => {
  const fixture = await tagOnlyFixture(t, ["1.2.0", "1.2.0-rc.1", "1.1.0", "1.3.0"]);
  const source = await fixture.commit();
  const config = { prereleaseDistTag: "next" };
  for (const version of ["1.2.0-rc.1", "1.2.0"]) {
    await fixture.git("switch", "--quiet", "master");
    assert.equal((await release(fixture, version, config)).initialCommit, source);
  }
  await fixture.git("switch", "--quiet", "master");
  await assert.rejects(release(fixture, "1.1.0"), /^Error: Version 1\.1\.0 is not higher than 1\.2\.0(-rc\.1)?, which is released on this branch\.$/u);
  const later = await change(fixture, "Fix a bug");
  await assert.rejects(release(fixture, "1.2.0"), /^Error: Version 1\.2\.0 is already released from another commit; choose a higher version\.$/u);
  assert.equal((await release(fixture, "1.3.0")).initialCommit, later);
  // An older commit is compared with the releases up to the tip of the branch, also when only the remote has their tags.
  await fixture.git("tag", "-d", "v1.2.0", "v1.3.0");
  await fixture.git("switch", "--quiet", "--detach", source);
  await assert.rejects(release(fixture, "1.1.0"), /^Error: Version 1\.1\.0 is not higher than 1\.[23]\.0(-rc\.1)?, which is released on this branch\.$/u);
  assert.deepEqual(await remoteTags(fixture), ["refs/tags/v1.2.0", "refs/tags/v1.2.0-rc.1", "refs/tags/v1.3.0"]);
});

test("a tag-only release stops on a tag that only its checkout has, and on a source the remote branch lacks", async (t) => {
  const fixture = await tagOnlyFixture(t);
  await fixture.git("tag", "v1.2.0", "HEAD~1");
  await assert.rejects(release(fixture, "1.2.0"), /^Error: Release tag v1\.2\.0 is only in this checkout, at a commit that is not this release\. Check that the version is not published, then delete the tag with git tag --delete v1\.2\.0\.$/u);
  await fixture.git("tag", "-d", "v1.2.0");
  await fixture.git("switch", "--quiet", "--detach");
  await fixture.git("commit", "--quiet", "--allow-empty", "-m", "Unpushed");
  await assert.rejects(release(fixture, "1.2.0"), new RegExp(`^Error: Tag-only release source ${await fixture.commit()} is not on the remote master branch\\.$`, "u"));
  await fixture.git("switch", "--quiet", "-c", "feature", "master");
  await assert.rejects(release(fixture, "1.2.0"), /^Error: Tag-only releases run from the default branch or a detached commit on it\.$/u);
});

test("a tag-only release stops on a tagged commit off the branch that no release made, and still finishes its own", async (t) => {
  for (const pushed of [false, true]) {
    const fixture = await tagOnlyFixture(t, ["0.1.0"]);
    await fixture.git("switch", "--quiet", "--detach");
    await writeFile(join(fixture.cwd, "off-branch.txt"), "Not reviewed.\n");
    await fixture.git("add", ".");
    // The version needs no file change, so the release would not make a commit of its own.
    for (const message of ["Unreviewed change", "Prepare release 0.1.0", "Prepare release 0.2.0\n\nBranch-Updates: none"]) {
      await fixture.git("commit", "--quiet", "--allow-empty", ...(message === "Unreviewed change" ? [] : ["--amend"]), "-m", message);
      await fixture.git("tag", "--force", "v0.1.0");
      if (pushed) await fixture.git("push", "--quiet", "--force", "origin", "v0.1.0");
      await assert.rejects(release(fixture, "0.1.0"), new RegExp(`^Error: Tag-only release source ${await fixture.commit()} is not on the remote master branch\\.$`, "u"));
      assert.equal(fixture.published.length, 0);
    }
  }
  const fixture = await tagOnlyFixture(t);
  const { releaseCommit } = await release(fixture, "1.2.0");
  await change(fixture, "Fix a bug");
  await fixture.git("switch", "--quiet", "--detach", "v1.2.0");
  assert.equal((await release(fixture, "1.2.0")).releaseCommit, releaseCommit);
  assert.equal(fixture.published.length, 1);
});

test("a rerun of a release that a higher one followed is not marked as the latest", async (t) => {
  const created = [];
  let fail = true;
  const fixture = await tagOnlyFixture(t, ["1.2.0", "1.3.0"], { intercept: async (program, args) => {
    if (program !== "gh" || args[0] !== "release" || args[1] !== "create") return undefined;
    if (fail) throw new Error("Simulated outage");
    created.push(args);
  } });
  const source = await fixture.commit();
  await assert.rejects(release(fixture, "1.2.0", { host: undefined }), /Simulated outage/u);
  await change(fixture, "Fix a bug");
  await release(fixture, "1.3.0");
  await fixture.git("switch", "--quiet", "--detach", source);
  fail = false;
  await release(fixture, "1.2.0", { host: undefined });
  assert.equal(created.length, 1);
  assert.ok(created[0].includes("--latest=false"));
});

test("a semantic tag-only release chooses its version from the releases of the branch, and finishes its own", async (t) => {
  const fixture = await tagOnlyFixture(t, ["0.1.0"]);
  delete fixture.config.changelog;
  const run = (version) => new SemanticReleaseWorkflow({ ...fixture.config, host: null }).run({ ...fixture, version });
  await change(fixture, "feat: add a feature");
  assert.equal((await run()).version, "1.0.0");
  const source = await change(fixture, "fix: a bug");
  // A given version is finished without naming it again.
  assert.equal((await run("1.5.0")).version, "1.5.0");
  await fixture.git("switch", "--quiet", "--detach", source);
  assert.equal((await run()).version, "1.5.0");
  assert.match(await readFile(join(fixture.artifactDirectory, "release-notes.md"), "utf8"), /a bug/u);
  await change(fixture, "feat: add another");
  assert.equal((await run()).version, "1.6.0");
  assert.doesNotMatch(await readFile(join(fixture.artifactDirectory, "release-notes.md"), "utf8"), /a bug|add a feature/u);
  await change(fixture, "docs: explain");
  await assert.rejects(run(), /Nothing to release/u);
  assert.deepEqual(await remoteTags(fixture), ["refs/tags/v1.0.0", "refs/tags/v1.5.0", "refs/tags/v1.6.0"]);
});

test("generated notes start at the last tag-only release of the branch", async (t) => {
  const requests = [];
  const fixture = await tagOnlyFixture(t, ["1.2.0"], { intercept: async (program, args) => {
    if (program !== "gh" || !args.includes("repos/npr-test/example/releases/generate-notes")) return undefined;
    requests.push(args.filter((arg) => arg.startsWith("previous_tag_name=")));
    return `HTTP/2.0 200 OK\n\n${JSON.stringify({ body: "* Add a feature" })}`;
  } });
  const changelog = new GitHubReleaseNotes();
  assert.equal((await release(fixture, "1.2.0", { changelog })).version, "1.2.0");
  // Only the remote has the tag, as in a checkout that fetches the branch alone.
  await fixture.git("tag", "-d", "v1.2.0");
  await change(fixture, "Fix a bug");
  assert.equal((await release(fixture, "1.3.0", { changelog })).version, "1.3.0");
  assert.deepEqual(requests, [[], ["previous_tag_name=v1.2.0"]]);
});

test("tag-only options are checked when a workflow is constructed", async (t) => {
  const { config } = await tagOnlyFixture(t);
  assert.throws(() => new ReleaseWorkflow({ ...config, branchUpdates: "never" }), /^Error: branchUpdates must be "push", "pull-request", or "none"\.$/u);
  for (const extra of [{ next: async () => {} }, { development: { next: () => "2.0.0-dev" } }]) {
    assert.throws(() => new ReleaseWorkflow({ ...config, ...extra }),
      /^Error: branchUpdates: "none" leaves the branch alone, so it prepares no next development version; omit development and next\.$/u);
  }
  const versionReferences = { ".github/workflows/release.yml": [/version: (?<version>\S+)/u] };
  assert.throws(() => new ReleaseWorkflow({ ...config, branchUpdates: "push", versionReferences }), /\.github\/workflows/u);
  assert.ok(new ReleaseWorkflow({ ...config, versionReferences }));
});

test("a tag-only release accepts a workflow file that already has its version, and never edits one", async (t) => {
  const fixture = await tagOnlyFixture(t, ["1.2.0", "1.3.0"]);
  const path = ".github/workflows/test.yml";
  await fixture.git("switch", "--quiet", "master");
  await mkdir(join(fixture.cwd, ".github/workflows"), { recursive: true });
  await change(fixture, "Pin the version", { [path]: "env:\n  VERSION: 1.2.0\n" });
  const versionReferences = { [path]: [/VERSION: (?<version>\S+)/u] };
  assert.equal((await release(fixture, "1.2.0", { versionReferences })).version, "1.2.0");
  await change(fixture, "Fix a bug");
  await assert.rejects(release(fixture, "1.3.0", { versionReferences }), /must not update \.github\/workflows\/test\.yml/u);
  assert.equal(await readFile(join(fixture.cwd, path), "utf8"), "env:\n  VERSION: 1.2.0\n");
});

test("tag-only preflight checks the version, the changelog and pushing the tag, and changes nothing", async (t) => {
  const fixture = await tagOnlyFixture(t);
  const refs = async () => [await fixture.git("status", "--porcelain"), await fixture.git("show-ref"), await fixture.git("ls-remote", "origin")];
  const before = await refs();
  const check = (options, Workflow = ReleaseWorkflow, config = {}) =>
    preflight(new Workflow({ ...fixture.config, host: null, ...config }), { cwd: fixture.cwd, run: fixture.run, env: fixture.env, log() {}, ...options });
  const lines = (await check({ version: "1.2.0" })).checks.join("\n");
  assert.match(lines, /Verified checkout: clean for a tag-only release from master/u);
  assert.match(lines, /Verified changelog: a dated section for 1\.2\.0/u);
  assert.match(lines, /Verified push access to tag v1\.2\.0/u);
  await assert.rejects(check({}), /needs an exact version/u);
  await assert.rejects(check({ version: "1.3.0" }), /has no dated section for 1\.3\.0/u);
  const semantic = (await check({}, SemanticReleaseWorkflow, { changelog: undefined })).checks.join("\n");
  assert.match(semantic, /Verified push access to release tags/u);
  assert.deepEqual(await refs(), before);

  await release(fixture, "1.2.0");
  await fixture.git("switch", "--quiet", "master");
  assert.match((await check({ version: "1.2.0" })).checks.join("\n"), /Skipped push access: reusing the pushed tag v1\.2\.0 of this release/u);
  await change(fixture, "Fix a bug", dated("1.2.0", "1.1.0"));
  await assert.rejects(check({ version: "1.2.0" }), /^Error: Version 1\.2\.0 is already released from another commit; choose a higher version\.$/u);
  await assert.rejects(check({ version: "1.1.0" }), /^Error: Version 1\.1\.0 is not higher than 1\.2\.0, which is released on this branch\.$/u);
});

test("a manual prerelease that pushed only its tag is not a build of the channel it is named like", async (t) => {
  const fixture = await tagOnlyFixture(t, ["1.2.0-beta.1"]);
  await release(fixture, "1.2.0-beta.1");
  // A build is on no branch either, but its commit has no trailer.
  await fixture.git("switch", "--quiet", "--detach", "master");
  await fixture.git("commit", "--quiet", "--allow-empty", "-m", "Prepare release 1.2.0-beta.2");
  await fixture.git("push", "--quiet", "origin", "HEAD:refs/tags/v1.2.0-beta.2");
  await fixture.git("tag", "-d", "v1.2.0-beta.1");
  const repository = new Git((program, args) => fixture.run(program, args, { cwd: fixture.cwd }), { defaultBranch: "master", channel: "beta" });
  await repository.initialize();
  assert.deepEqual(await repository.channelBuilds("beta"), ["1.2.0-beta.2"]);
});

test("a branch that moves while a tag-only release starts does not stop it", async (t) => {
  const fixture = await tagOnlyFixture(t, ["1.2.0", "1.3.0"]);
  await release(fixture, "1.2.0");
  const source = await change(fixture, "Fix a bug");
  const { run } = fixture;
  let moved;
  // The version check is the last to read the remote tags before the branch is compared again.
  const moving = async (program, args, options) => {
    if (!moved && program === "git" && args.includes("for-each-ref")) {
      moved = (await run("git", ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Meanwhile"], options)).trim();
      await run("git", ["push", "--quiet", "origin", `${moved}:refs/heads/master`], options);
      await run("git", ["update-ref", "refs/remotes/origin/master", source], options);
    }
    return run(program, args, options);
  };
  const result = await new ReleaseWorkflow({ ...fixture.config, host: null }).run({ ...fixture, run: moving, version: "1.3.0" });
  assert.equal(result.initialCommit, source);
  assert.equal(await tip(fixture), moved);
});

test("a rerun on a later day keeps the date of the release", async (t) => {
  const fixture = await tagOnlyFixture(t, ["0.1.0"]);
  delete fixture.config.changelog;
  const run = (env) => new SemanticReleaseWorkflow({ ...fixture.config, host: null }).run({ ...fixture, env: { ...fixture.env, NPR_RELEASE_DATE: undefined, ...env } });
  const source = await change(fixture, "feat: add a feature");
  await run({ NPR_RELEASE_DATE: "2026-01-02", GIT_COMMITTER_DATE: "2026-01-02T12:00:00Z" });
  await fixture.git("switch", "--quiet", "--detach", source);
  const rerun = await run({});
  assert.equal(rerun.version, "1.0.0");
  assert.equal(rerun.date, "2026-01-02");
});

const packageVersion = (version) => ({ "package.json": JSON.stringify({ name: "example", version }) });

/** Pushes the tag of a tag-only release from a commit. */
async function tagOnlyRelease(fixture, source, version) {
  const commit = (await fixture.git("commit-tree", `${source}^{tree}`, "-p", source, "-m", releaseCommitMessage(version, "none"))).trim();
  await fixture.git("push", "--quiet", "origin", `${commit}:refs/tags/v${version}`);
}

test("channel builds with tag-only releases follow the stable releases of their branch", async (t) => {
  const fixture = await tagOnlyFixture(t);
  const next = channelVersions(fixture);
  const placeholder = await change(fixture, "Use a placeholder", packageVersion("0.0.0"));
  assert.equal(await next(placeholder), "0.0.0-next.1");
  // Prereleases and releases of another line do not count.
  const orphan = (await fixture.git("commit-tree", "HEAD^{tree}", "-m", "Another line")).trim();
  await fixture.git("push", "--quiet", "origin", `${placeholder}:refs/tags/v0.5.0-rc.1`);
  await tagOnlyRelease(fixture, orphan, "9.0.0");
  assert.equal(await next(placeholder), "0.0.0-next.1");
  await tagOnlyRelease(fixture, placeholder, "0.1.0");
  assert.equal(await next(placeholder), "0.1.1-next.1");
  // The version on the branch counts only while it is higher.
  const higher = await change(fixture, "Raise the version", packageVersion("0.2.0-rc.1"));
  assert.equal(await next(higher), "0.2.0-next.1");
  await tagOnlyRelease(fixture, higher, "0.2.0");
  assert.equal(await next(higher), "0.2.1-next.1");
  // A build of an older commit would sort after the release without its changes.
  await assert.rejects(next(placeholder), (error) => {
    assert.equal(error.message, `Commit ${placeholder} does not have the changes of 0.2.0, which was released from ${higher}; ` +
      "build the channel from that commit of master or a later one.");
    return true;
  });
  // A release that updates the branch still takes the version from it.
  await assert.rejects(channelVersions(fixture, { branchUpdates: "push" })(higher),
    /^Error: Version 0\.2\.0-next\.1 is not higher than 0\.2\.0, which is released on this branch\.$/u);
  await tagOnlyRelease(fixture, orphan, "0.2.1");
  await assert.rejects(next(higher),
    /^Error: v0\.2\.1 is already released from another branch; set a higher version in package\.json before building on the next channel\.$/u);
});

for (const version of ["0.0.0", "2.0.0"]) {
  test(`a late channel run on a commit before the last tag-only release is refused with version ${version} on the branch`, async (t) => {
    const fixture = await tagOnlyFixture(t);
    const config = { changelog: null, channels: { next: new Channel({ destinations: ["npm"] }) } };
    const files = await Promise.all(["package.json", "package-lock.json"].map(async (name) =>
      [name, (await readFile(join(fixture.cwd, name), "utf8")).replaceAll('"0.1.0"', JSON.stringify(version))]));
    const built = await change(fixture, "Build this commit in time", Object.fromEntries(files));
    const first = await release(fixture, "next", config);
    assert.equal(first.version, `${version}-next.1`);
    const late = await change(fixture, "Build this commit late");
    const source = await change(fixture, "Release this commit");
    await release(fixture, "1.4.0", config);
    const [tags, published] = [await remoteTags(fixture), fixture.published.length];
    await fixture.git("switch", "--quiet", "--detach", late);
    const refused = new RegExp(`^Error: Commit ${late} does not have the changes of 1\\.4\\.0, which was released from ${source};`, "u");
    await assert.rejects(release(fixture, "next", config), refused);
    await assert.rejects(preflight(new ReleaseWorkflow({ ...fixture.config, host: null, ...config }), { ...fixture, version: "next" }), refused);
    assert.deepEqual(await remoteTags(fixture), tags);
    assert.equal(fixture.published.length, published);
    // An existing build of an older commit finishes, and the source of the release can still be built.
    await fixture.git("switch", "--quiet", "--detach", built);
    assert.equal((await release(fixture, "next", config)).version, first.version);
    await fixture.git("switch", "--quiet", "--detach", source);
    assert.equal((await release(fixture, "next", config)).version, version === "2.0.0" ? "2.0.0-next.2" : "1.4.1-next.1");
  });
}

test("a channel build with tag-only releases is released, and a rerun after a newer stable release finishes it", async (t) => {
  const fixture = await tagOnlyFixture(t);
  const config = { changelog: null, channels: { next: new Channel({ destinations: ["npm"] }) } };
  await release(fixture, "1.2.0", config);
  const source = await change(fixture, "Fix a bug");
  const built = await release(fixture, "next", config);
  assert.equal(built.version, "1.2.1-next.1");
  // A build belongs to no branch, so its commit has no trailer.
  assert.equal((await fixture.git("show", "-s", "--format=%B", "v1.2.1-next.1^{commit}")).trim(), "Prepare release 1.2.1-next.1");
  await fixture.git("switch", "--quiet", "master");
  await release(fixture, "1.3.0", config);
  const published = fixture.published.length;
  // Another checkout has only the tags of a plain fetch.
  for (const tag of ["v1.2.1-next.1", "v1.3.0"]) await fixture.git("tag", "-d", tag);
  await fixture.git("switch", "--quiet", "--detach", source);
  const report = await preflight(new ReleaseWorkflow({ ...fixture.config, host: null, ...config }),
    { cwd: fixture.cwd, run: fixture.run, env: fixture.env, version: "next", log() {} });
  assert.ok(report.checks.includes("Skipped push access: reusing the pushed tag v1.2.1-next.1 built from this source"));
  const again = await release(fixture, "next", config);
  assert.equal(again.version, "1.2.1-next.1");
  assert.equal(again.releaseCommit, built.releaseCommit);
  assert.equal(fixture.published.length, published);
  // The setting may change between the two runs.
  await fixture.git("switch", "--quiet", "--detach", source);
  assert.equal((await release(fixture, "next", { ...config, branchUpdates: "push" })).version, "1.2.1-next.1");
  await change(fixture, "Fix another bug");
  assert.equal((await release(fixture, "next", config)).version, "1.3.1-next.1");
});

test("a build version chosen before a stable release stays accepted with tag-only releases", async (t) => {
  const fixture = await tagOnlyFixture(t);
  const next = channelVersions(fixture);
  const source = await change(fixture, "Use a placeholder", packageVersion("0.0.0"));
  for (const version of ["0.1.0", "0.1.1", "0.3.0"]) await tagOnlyRelease(fixture, source, version);
  // Each of these came next before one of the releases.
  for (const version of ["0.0.0-next.1", "0.1.1-next.1", "0.1.2-next.1", "0.3.1-next.1"]) assert.equal(await next(source, version), version);
  // These never did, by their number or their base version.
  for (const version of ["0.1.1-next.2", "0.2.0-next.1", "0.3.0-next.1", "0.4.0-next.1"]) assert.equal(await next(source, version), "0.3.1-next.1");
  // The version on the branch comes first while it is higher.
  const raised = await change(fixture, "Raise the version", packageVersion("0.4.0"));
  assert.equal(await next(raised, "0.3.1-next.1"), "0.4.0-next.1");
  await tagOnlyRelease(fixture, raised, "0.4.0");
  assert.equal(await next(raised, "0.4.0-next.1"), "0.4.0-next.1");
  // The commit needs the changes of the releases below the build, not those of the later ones.
  assert.equal(await next(source, "0.3.1-next.1"), "0.3.1-next.1");
  await assert.rejects(next(source), /does not have the changes of 0\.4\.0/u);
  const later = await change(fixture, "Use the placeholder again", packageVersion("0.0.0"));
  await tagOnlyRelease(fixture, later, "0.4.1");
  await assert.rejects(next(source, "0.4.1-next.1"), new RegExp(`^Error: Commit ${source} does not have the changes of 0\\.4\\.0, which was released from ${raised};`, "u"));
  // A release from another branch takes the version.
  const orphan = (await fixture.git("commit-tree", "HEAD^{tree}", "-m", "Another line")).trim();
  await tagOnlyRelease(fixture, orphan, "0.4.2");
  await tagOnlyRelease(fixture, later, "0.5.0");
  assert.equal(await next(later, "0.4.2-next.1"), "0.5.1-next.1");
});

test("a build version chosen before a stable release is published to its channel, and a rerun finishes it", async (t) => {
  const fixture = await tagOnlyFixture(t, ["0.1.0", "0.1.1"]);
  const config = { channels: { next: new Channel({ destinations: ["npm"] }) } };
  const source = await fixture.commit();
  await release(fixture, "0.1.0", config);
  const version = await channelVersions(fixture)(source);
  assert.equal(version, "0.1.1-next.1");
  await change(fixture, "Fix a bug");
  await release(fixture, "0.1.1", config);
  const head = await tip(fixture);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await fixture.git("switch", "--quiet", "--detach", source);
    const { tag } = await preflight(new ReleaseWorkflow({ ...fixture.config, host: null, ...config }), { ...fixture, version, log() {} });
    assert.equal(tag, `v${version}`);
    const result = await release(fixture, version, config);
    assert.deepEqual([result.version, result.channel], [version, "next"]);
  }
  assert.deepEqual(fixture.published.map((published) => published.version), ["0.1.0", "0.1.1", version]);
  assert.equal(await tip(fixture), head);
  // Without the channel, it is an ordinary prerelease, which is lower than the release.
  await fixture.git("switch", "--quiet", "master");
  await assert.rejects(release(fixture, "0.1.1-next.2"), /^Error: Version 0\.1\.1-next\.2 is not higher than 0\.1\.1, which is released on this branch\.$/u);
});

test("a manual prerelease of the same commit is not its channel build, whether it updated the branch or not", async (t) => {
  for (const branchUpdates of ["push", "none"]) {
    const fixture = await releaseFixture(t);
    const source = await fixture.commit();
    const commit = (await fixture.git("commit-tree", "HEAD^{tree}", "-p", source, "-m", releaseCommitMessage("0.3.0-next.1", branchUpdates))).trim();
    await fixture.git("push", "--quiet", "origin", `${commit}:refs/tags/v0.3.0-next.1`);
    if (branchUpdates === "push") await fixture.git("push", "--quiet", "origin", `${commit}:refs/heads/master`);
    assert.equal(await channelVersions(fixture, { branchUpdates })(source), "0.1.0-next.1");
  }
});

test("channel builds with tag-only releases follow the releases of their own patch branch", async (t) => {
  const fixture = await releaseFixture(t);
  const old = await fixture.commit();
  await tagOnlyRelease(fixture, old, "1.0.0");
  await fixture.git("push", "--quiet", "origin", "HEAD:refs/heads/1.x");
  const source = await change(fixture, "Break the API");
  await tagOnlyRelease(fixture, source, "2.0.0");
  const branches = ["master", "1.x"];
  assert.equal(await channelVersions(fixture, { branches, sourceBranch: "master" })(source), "2.0.1-next.1");
  assert.equal(await channelVersions(fixture, { branches, sourceBranch: "1.x" })(old), "1.0.1-next.1");
});

test("a rerun names the tag of its own build that is moved here, and ignores the moved tag of another version", async (t) => {
  const fixture = await tagOnlyFixture(t);
  const next = channelVersions(fixture);
  const source = await fixture.commit();
  const other = await change(fixture, "Fix a bug");
  const build = (await fixture.git("commit-tree", "HEAD^{tree}", "-p", source, "-m", "Prepare release 0.1.0-next.1")).trim();
  await fixture.git("push", "--quiet", "origin", `${build}:refs/tags/v0.1.0-next.1`);
  await fixture.git("tag", "v0.1.0-next.1", other);
  await assert.rejects(next(source), /^Error: Release tag v0\.1\.0-next\.1 points at another commit on the remote\.$/u);
  await tagOnlyRelease(fixture, source, "0.1.0");
  assert.equal(await next(other), "0.1.1-next.1");
});

test("a channel build with tag-only releases needs the full history", async (t) => {
  const fixture = await tagOnlyFixture(t);
  const git = (...args) => args[1] === "--is-shallow-repository" ? "true\n" : fixture.git(...args);
  const repository = new Git((_, args) => git(...args), { defaultBranch: "master", channel: "next", branchUpdates: "none" });
  await repository.initialize();
  await assert.rejects(repository.channelVersion("0.1.0", "next"), /requires full history, not a shallow checkout; with actions\/checkout, set fetch-depth: 0\.$/u);
});
