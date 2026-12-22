import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers";
import test from "node:test";
import {
  release, releaseChangelog, nextChangelog, GitHubReleaseHost, NumericPatchVersions, PatchDevelopment, ReleaseWorkflow,
  SemanticReleaseWorkflow, SemanticVersionSelector,
} from "../dist/index.js";
import { command, isPrerelease, releaseVersion } from "../dist/command.js";
import { updateReferences } from "../dist/references.js";
import { NpmPackage } from "../dist/package.js";
import { releaseFixture } from "./helpers/release-fixture.js";

test("release versions are numeric or SemVer prereleases without build metadata", () => {
  for (const version of ["1.2.0", "1.2.0-rc.1", "1.0.0-alpha", "1.0.0-0.3.7", "1.0.0-x-y.7z.92", "0.1.0-beta-2"]) {
    assert.equal(releaseVersion(version), version);
  }
  for (const version of ["1.2.0+build.1", "1.2.0-rc.1+build", "1.2.0-01", "1.2.0-", "1.2.0-rc..1", "1.2", "v1.2.0", "01.2.0", "1.2.0-rc_1", 1]) {
    assert.throws(() => releaseVersion(version), /^Error: Expected a numeric MAJOR\.MINOR\.PATCH version, or a MAJOR\.MINOR\.PATCH-PRERELEASE prerelease\.$/u);
  }
  assert.equal(isPrerelease("1.2.0-rc.1"), true);
  assert.equal(isPrerelease("1.2.0"), false);
  assert.deepEqual(new NumericPatchVersions().select("1.2.0-rc.1"), { version: "1.2.0-rc.1" });
  assert.deepEqual(new NumericPatchVersions().select("1.2.0-rc.2", "1.2.0"), { version: "1.2.0" });
});

test("the next development version after a prerelease is the next prerelease", () => {
  const development = new PatchDevelopment();
  assert.equal(development.next("1.2.0-rc.1"), "1.2.0-rc.2");
  assert.equal(development.next("1.2.0-beta"), "1.2.0-beta.0");
  assert.equal(development.next("2.0.0-9"), "2.0.0-10");
  assert.equal(development.next("1.2.0"), "1.2.1");
});

test("a prerelease gets its own changelog heading and development continues after it", () => {
  const date = "2026-12-19";
  const intridea = "# Changelog\n\n## 1.2.0-rc.1 (Next)\n\n- Try the new API.\n- Your contribution here.\n\n## 1.1.0 (2026/11/01)\n\n- Old.\n";
  const released = releaseChangelog(intridea, { format: "intridea", version: "1.2.0-rc.1", date });
  assert.equal(released.notes, "- Try the new API.");
  assert.match(released.source, /^## 1\.2\.0-rc\.1 \(2026\/12\/19\)$/mu);
  const next = nextChangelog(released.source, { format: "intridea", version: "1.2.0-rc.2", releasedVersion: "1.2.0-rc.1" });
  assert.match(next, /## 1\.2\.0-rc\.2 \(Next\)\n\n- Your contribution here\.\n\n## 1\.2\.0-rc\.1 \(2026\/12\/19\)/u);
  // Releasing 1.2.0 from the prerelease's development section finishes the prerelease line.
  const withNotes = next.replace("## 1.2.0-rc.2 (Next)\n\n", "## 1.2.0-rc.2 (Next)\n\n- Finish the new API.\n");
  const final = releaseChangelog(withNotes, { format: "intridea", version: "1.2.0", date });
  assert.match(final.source, /^## 1\.2\.0 \(2026\/12\/19\)\n\n- Finish the new API\.\n\n## 1\.2\.0-rc\.1 \(2026\/12\/19\)/mu);

  const keep = "# Changelog\n\n## [Unreleased]\n\n### Added\n\n- New API.\n\n## [1.1.0] - 2026-11-01\n\n- Old.\n\n" +
    "[Unreleased]: https://github.com/owner/example/compare/v1.1.0...HEAD\n[1.1.0]: https://github.com/owner/example/compare/v1.0.0...v1.1.0\n";
  const candidate = releaseChangelog(keep, { format: "keep-a-changelog", version: "1.2.0-rc.1", date });
  assert.match(candidate.source, /^## \[1\.2\.0-rc\.1\] - 2026-12-19$/mu);
  assert.match(candidate.source, /^\[Unreleased\]: https:\/\/github\.com\/owner\/example\/compare\/v1\.2\.0-rc\.1\.\.\.HEAD$/mu);
  assert.match(candidate.source, /^\[1\.2\.0-rc\.1\]: https:\/\/github\.com\/owner\/example\/compare\/v1\.1\.0\.\.\.v1\.2\.0-rc\.1$/mu);
  const reopened = nextChangelog(candidate.source, { format: "keep-a-changelog", version: "1.2.0-rc.2", releasedVersion: "1.2.0-rc.1" })
    .replace("## [Unreleased]\n\n", "## [Unreleased]\n\n- Finish the new API.\n\n");
  const stable = releaseChangelog(reopened, { format: "keep-a-changelog", version: "1.2.0", date });
  assert.match(stable.source, /^\[1\.2\.0\]: https:\/\/github\.com\/owner\/example\/compare\/v1\.2\.0-rc\.1\.\.\.v1\.2\.0$/mu);
  // Markdown reference labels are case-insensitive, so an existing [1.2.0-rc.1] reference blocks 1.2.0-RC.1.
  assert.throws(() => releaseChangelog(keep + "[1.2.0-rc.1]: https://github.com/owner/example/compare/v1.1.0...v1.2.0-rc.1\n",
    { format: "keep-a-changelog", version: "1.2.0-RC.1", date }), /^Error: Release reference already exists\.$/u);
});

// A release fixture with a prerelease version that records the publication and hosted-release commands.
async function prereleaseFixture(t, version, files = {}) {
  const calls = { publish: [], create: [] };
  const fixture = await releaseFixture(t, {
    manifest: { version },
    intercept: async (program, args) => {
      if (program === "npm" && args[0] === "publish") calls.publish.push(args);
      if (program === "gh" && args[0] === "release" && args[1] === "create") calls.create.push(args);
    },
  });
  await writeFile(join(fixture.cwd, "CHANGELOG.md"), `# Changelog\n\n## ${version} (Next)\n\n- Try the new API.\n- Your contribution here.\n`);
  for (const [name, content] of Object.entries(files)) await writeFile(join(fixture.cwd, name), content);
  await fixture.git("add", ".");
  await fixture.git("commit", "--quiet", "-m", `Start ${version}`);
  await fixture.git("push", "--quiet", "origin", "master");
  return { ...fixture, calls };
}

test("a prerelease publishes to next and a GitHub prerelease without moving latest or floating tags", async (t) => {
  const fixture = await prereleaseFixture(t, "1.0.0-rc.1", {
    "README.md": "npm install @npr-test/example@0.9.0\n", "VERSION": "1.0.0-rc.1\n",
  });
  const result = await release(new ReleaseWorkflow({
    ...fixture.config, floatingTags: ["major", "minor"],
    versionReferences: { VERSION: [/^(?<version>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/mu] },
    releaseReferences: { "README.md": [/example@(?<version>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/u] },
  }), fixture);
  await fixture.assertReleased(result);
  assert.equal(result.version, "1.0.0-rc.1");
  assert.equal(result.nextVersion, "1.0.0-rc.2");
  assert.ok(fixture.calls.publish[0].includes("--tag=next"));
  assert.ok(!fixture.calls.publish[0].includes("--tag=latest"));
  assert.ok(fixture.calls.create[0].includes("--prerelease"));
  assert.ok(fixture.calls.create[0].includes("--latest=false"));
  assert.equal(result.floatingTags, undefined);
  assert.ok(fixture.events.includes("[npr] floating tags not moved for prerelease v1.0.0-rc.1"));
  assert.equal((await fixture.git("ls-remote", "--tags", "origin")).trim().split("\n").map((line) => line.split(/\s/u)[1]).join(),
    "refs/tags/v1.0.0-rc.1");
  const changelog = await readFile(join(fixture.cwd, "CHANGELOG.md"), "utf8");
  assert.match(changelog, /^## 1\.0\.0-rc\.2 \(Next\)\n\n- Your contribution here\.\n\n## 1\.0\.0-rc\.1 \(\d{4}\/\d{2}\/\d{2}\)\n\n- Try the new API\.$/mu);
  assert.equal((await fixture.git("log", "-1", "--format=%s")).trim(), "Prepare next development iteration, 1.0.0-rc.2");
  // Version references follow the prerelease; release references keep the last stable release.
  assert.equal(await fixture.git("show", "v1.0.0-rc.1:VERSION"), "1.0.0-rc.1\n");
  assert.equal(await readFile(join(fixture.cwd, "VERSION"), "utf8"), "1.0.0-rc.2\n");
  assert.equal(await readFile(join(fixture.cwd, "README.md"), "utf8"), "npm install @npr-test/example@0.9.0\n");
});

test("version references must capture a prerelease suffix instead of leaving it behind", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "npr-prerelease-references-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "README.md"), "npm install example@1.2.0-rc.1\n");
  const run = (program, args) => command(program, args, { cwd: directory });
  await assert.rejects(updateReferences([{ references: { "README.md": [/example@(?<version>\d+\.\d+\.\d+)/u] }, version: "1.2.0-rc.2",
    option: "versionReferences" }], directory, run), /captures only part of a version in README\.md; capture any prerelease suffix too/u);
  assert.equal(await readFile(join(directory, "README.md"), "utf8"), "npm install example@1.2.0-rc.1\n");
  await updateReferences([{ references: { "README.md": [/example@(?<version>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/u] },
    version: "1.2.0", option: "versionReferences" }], directory, run);
  assert.equal(await readFile(join(directory, "README.md"), "utf8"), "npm install example@1.2.0\n");
});

test("the final release after a prerelease publishes as latest and moves floating tags", async (t) => {
  const fixture = await prereleaseFixture(t, "1.0.0-rc.2");
  // An earlier prerelease tag doesn't count as a release in the v1 line.
  await fixture.git("tag", "v1.0.0-rc.1", "HEAD~1");
  await fixture.git("push", "--quiet", "origin", "v1.0.0-rc.1");
  const result = await release(new ReleaseWorkflow({ ...fixture.config, floatingTags: ["major"] }), { ...fixture, version: "1.0.0" });
  await fixture.assertReleased(result);
  assert.equal(result.nextVersion, "1.0.1");
  assert.ok(fixture.calls.publish[0].includes("--tag=latest"));
  assert.ok(!fixture.calls.create[0].includes("--prerelease"));
  assert.deepEqual(result.floatingTags, ["v1"]);
  assert.match(await readFile(join(fixture.cwd, "CHANGELOG.md"), "utf8"), /^## 1\.0\.0 \(\d{4}\/\d{2}\/\d{2}\)\n\n- Try the new API\.$/mu);
});

test("prereleases from a maintenance branch leave its dist-tag alone, and prereleaseDistTag selects another", async (t) => {
  const fixture = await prereleaseFixture(t, "0.2.0-beta.1");
  await fixture.git("switch", "--quiet", "-c", "0-1-stable");
  await fixture.git("push", "--quiet", "-u", "origin", "0-1-stable");
  const result = await release(new ReleaseWorkflow({ ...fixture.config, branches: ["master", "0-1-stable"], prereleaseDistTag: "beta" }), {
    ...fixture, env: {
      ...fixture.env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/0-1-stable", NPR_DEFAULT_BRANCH: "master",
    },
  });
  await fixture.assertReleased(result);
  assert.ok(fixture.calls.publish[0].includes("--tag=beta"));
  assert.ok(!fixture.calls.publish[0].some((arg) => arg.startsWith("--tag=release-")));
  assert.deepEqual(fixture.calls.create[0].filter((arg) => arg.startsWith("--")).slice(-2), ["--prerelease", "--latest=false"]);
});

test("prerelease options are validated, and semantic releases reject prereleases", () => {
  assert.equal(new ReleaseWorkflow({ prereleaseDistTag: "rc" }).config.prereleaseDistTag, "rc");
  assert.throws(() => new ReleaseWorkflow({ prereleaseDistTag: "latest" }), /^Error: prereleaseDistTag must not be latest\.$/u);
  assert.throws(() => new ReleaseWorkflow({ prereleaseDistTag: "1.0.0" }), /dist-tag/u);
  assert.throws(() => new SemanticReleaseWorkflow({ prereleaseDistTag: "next" }),
    /^Error: SemanticReleaseWorkflow does not support prereleases; use ReleaseWorkflow\.$/u);
  assert.throws(() => new SemanticVersionSelector().select({ lastRelease: null, releaseType: null, explicitVersion: "1.0.0-rc.1" }),
    /^Error: Semantic releases do not support prerelease versions; use ReleaseWorkflow\.$/u);
  assert.throws(() => new SemanticVersionSelector().select({ lastRelease: null, releaseType: null, explicitVersion: "1.0.0+build" }),
    /numeric/u);
});

test("semantic releases reject a prerelease package version before any edits", async (t) => {
  const fixture = await releaseFixture(t, { manifest: { version: "1.0.0-rc.1" } });
  await writeFile(join(fixture.cwd, "index.js"), 'export const message = "A real packed consumer"; export const added = true;\n');
  await fixture.git("commit", "--quiet", "-am", "feat: add a feature");
  await fixture.git("push", "--quiet", "origin", "master");
  const head = await fixture.commit();
  await assert.rejects(release(new SemanticReleaseWorkflow({ ...fixture.config, changelog: undefined, next: undefined }), fixture),
    /^Error: Semantic releases do not support prerelease versions; set a numeric package version, or use ReleaseWorkflow\.$/u);
  assert.equal(await fixture.commit(), head);
  assert.equal(await fixture.git("status", "--porcelain"), "");
  assert.equal(fixture.published.length, 0);
});

test("an explicit npm publisher refuses to publish a prerelease with the latest dist-tag", async () => {
  const calls = [];
  const run = async (program, args) => {
    calls.push([program, ...args]);
    return JSON.stringify({ name: "example", version: "1.0.0-rc.1" });
  };
  await assert.rejects(new NpmPackage(".", run).publish("example-1.0.0-rc.1.tgz"),
    /^Error: Refusing to publish prerelease 1\.0\.0-rc\.1 with the latest dist-tag; configure another tag\.$/u);
  assert.deepEqual(calls.map(([program]) => program), ["tar"]);
});

test("the GitHub release host marks prereleases and refuses an existing release that is not one", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "npr-prerelease-host-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const archive = join(directory, "example-1.0.0-rc.1.tgz");
  const notes = join(directory, "release-notes.md");
  await writeFile(archive, "archive");
  await writeFile(notes, "- Notes.\n");
  const identity = { name: "example", version: "1.0.0-rc.1" };
  const existing = { tag_name: "v1.0.0-rc.1", name: "1.0.0-rc.1", body: "- Notes.", draft: false, prerelease: false, assets: [] };
  const calls = [];
  const host = new GitHubReleaseHost(async (program, args) => {
    calls.push(args);
    return `HTTP/2.0 200 OK\n\n${JSON.stringify(existing)}`;
  }, "owner/example", { latest: true });
  await assert.rejects(host.create(identity, { archive, notes }), /^Error: Hosted release metadata differs; refusing to overwrite it\.$/u);
  existing.prerelease = true;
  calls.length = 0;
  let created = false;
  const fresh = new GitHubReleaseHost(async (program, args) => {
    calls.push(args);
    if (args[0] === "release") { created = true; return ""; }
    if (!created) throw Object.assign(new Error("Not Found"), { stdout: "HTTP/2.0 404 Not Found\n\n{}" });
    return `HTTP/2.0 200 OK\n\n${JSON.stringify({ ...existing, assets: [{ name: "example-1.0.0-rc.1.tgz",
      digest: `sha256:${createHash("sha256").update("archive").digest("hex")}` }] })}`;
  }, "owner/example", { latest: true });
  await fresh.create(identity, { archive, notes });
  // An explicit latest: true never makes a prerelease the latest release.
  const create = calls.find((args) => args[0] === "release");
  assert.deepEqual(create.slice(-2), ["--prerelease", "--latest=false"]);
});

test("the GitHub release host creates the release again while GitHub does not see the pushed tag", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "npr-unseen-tag-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const archive = join(directory, "example-1.0.0.tgz");
  const notes = join(directory, "release-notes.md");
  await writeFile(archive, "archive");
  await writeFile(notes, "- Notes.\n");
  const identity = { name: "example", version: "1.0.0" };
  const metadata = { tag_name: "v1.0.0", name: "1.0.0", body: "- Notes.", draft: false, prerelease: false,
    assets: [{ name: "example-1.0.0.tgz", digest: `sha256:${createHash("sha256").update("archive").digest("hex")}` }] };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // Each case runs the fake clock until the host settles.
  async function create(failures, message) {
    let attempts = 0, done = false;
    const host = new GitHubReleaseHost(async (program, args) => {
      if (args[0] === "release") {
        if (++attempts <= failures) throw new Error(`Command failed: gh release create\n${message}`);
        return "";
      }
      if (attempts <= failures) throw Object.assign(new Error("Not Found"), { stdout: "HTTP/2.0 404 Not Found\n\n{}" });
      return `HTTP/2.0 200 OK\n\n${JSON.stringify(metadata)}`;
    }, "owner/example");
    const result = host.create(identity, { archive, notes }).then(() => undefined, (error) => error).finally(() => { done = true; });
    let waited = 0;
    while (!done) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(100);
      waited += 100;
      assert.ok(waited < 10_000_000, "the host never settled");
    }
    return { attempts, error: await result };
  }
  const unseen = "tag v1.0.0 doesn't exist in the repo owner/example, aborting due to --verify-tag flag";
  assert.deepEqual(await create(5, unseen), { attempts: 6, error: undefined });
  const exhausted = await create(6, unseen);
  assert.equal(exhausted.attempts, 6);
  assert.match(exhausted.error.message, /aborting due to --verify-tag flag/u);
  const other = await create(1, "HTTP 403: Resource not accessible by integration");
  assert.equal(other.attempts, 1);
  assert.match(other.error.message, /HTTP 403/u);
});
