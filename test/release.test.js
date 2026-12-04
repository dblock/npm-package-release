import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  release, verify, InitializeRelease, PatchDevelopment, PrepareNextVersion, ReleaseWorkflow, SemanticReleaseWorkflow,
} from "../dist/index.js";
import { releaseFixture } from "./helpers/release-fixture.js";

test("release uses actual Git pushes, npm tests/lint, and exact archive consumers", async (t) => {
  const fixture = await releaseFixture(t, { viewArray: true, missingLookups: 1 });
  fixture.env.GITHUB_ACTIONS = "true";
  fixture.env.GITHUB_EVENT_NAME = "workflow_dispatch";
  fixture.env.GITHUB_REF = "refs/heads/master";
  const result = await release(new ReleaseWorkflow(fixture.config), { ...fixture, version: "0.2.0" });
  await fixture.assertReleased(result);
  assert.equal(result.version, "0.2.0");
  assert.equal(result.nextVersion, "0.2.1");
  assert.ok((await fixture.git("bundle", "list-heads", join(fixture.artifacts, "next.bundle"))).includes(result.nextCommit));
  assert.equal(fixture.lookups.every((lookup) => lookup.endsWith("@0.2.0")), true);
  assert.ok(fixture.events.lastIndexOf("npm view") > fixture.events.indexOf("next"));
  const again = await verify(fixture);
  assert.equal(again.version, "0.2.0");
  assert.equal(fixture.published.length, 1);
  await writeFile(join(fixture.artifacts, "release.json"), JSON.stringify({
    ...again, name: "--registry=invalid",
  }));
  await assert.rejects(verify(fixture), /Invalid retained package name/u);
  await writeFile(join(fixture.artifacts, "release.json"), JSON.stringify({
    ...again, artifacts: [{ ...again.artifacts[0], integrity: "corrupted metadata" }],
  }));
  await assert.rejects(verify(fixture), /Retained archive integrity mismatch/u);
});

test("missing registry visibility times out after hosting and next preparation without republishing", async (t) => {
  const fixture = await releaseFixture(t, { missingLookups: 100 });
  const result = await release(new ReleaseWorkflow(fixture.config), fixture);
  assert.equal(result.verification, "unverified");
  assert.equal(fixture.published.length, 1);
  assert.equal(result.phase, "next");
  assert.ok(fixture.events.some((event) => event.includes("release could not be verified")));
  assert.equal(JSON.parse(await readFile(join(fixture.cwd, "package.json"), "utf8")).version, "0.1.1");
});

test("null changelog and disabled GitHub hosting preserve package publication and version increments", async (t) => {
  const fixture = await releaseFixture(t);
  const original = await readFile(join(fixture.cwd, "CHANGELOG.md"), "utf8");
  const result = await release(new ReleaseWorkflow({ ...fixture.config, changelog: null, host: null }), fixture);
  assert.equal(result.verification, "verified");
  assert.equal(fixture.events.includes("gh release"), false);
  assert.equal(await readFile(join(fixture.cwd, "CHANGELOG.md"), "utf8"), original);
});

test("development: null releases without a next-development commit", async (t) => {
  const fixture = await releaseFixture(t);
  const { next, ...config } = fixture.config;
  assert.equal(typeof next, "function");
  const result = await release(new ReleaseWorkflow({ ...config, development: null }), { ...fixture, version: "0.2.0" });
  assert.equal(result.verification, "verified");
  assert.equal(result.phase, "hosted");
  assert.equal(result.nextVersion, undefined);
  assert.equal(result.nextCommit, undefined);
  assert.equal(fixture.events.includes("next"), false);
  assert.equal(JSON.parse(await readFile(join(fixture.cwd, "package.json"), "utf8")).version, "0.2.0");
  assert.equal((await fixture.git("rev-parse", "HEAD")).trim(), result.releaseCommit);
  assert.equal((await verify(fixture)).nextVersion, undefined);

  await assert.rejects(new InitializeRelease({
    ...config, versions: { select: (version) => ({ version, nextVersion: "9.9.9" }) },
  }).run(fixture), /VersionPolicy selects only the release version; choose the next version with development\./u);
  for (const next of [() => "0.1.0", () => "0.2.0", () => "later", () => 1]) {
    await assert.rejects(new InitializeRelease({ ...config, development: { next } }).run(fixture),
      /The next development version must be a version after the release\./u);
  }
  await assert.rejects(new PrepareNextVersion().run({ runtime: { services: {} }, state: { version: "0.2.0" }, release: {} }),
    /No next development version; configure development\./u);
});

test("development is a policy with next, or null without a next hook", () => {
  assert.equal(new PatchDevelopment().next("1.2.3"), "1.2.4");
  assert.throws(() => new PatchDevelopment().next("latest"), /Cannot increment the selected version\./u);
  for (const Workflow of [ReleaseWorkflow, SemanticReleaseWorkflow]) {
    for (const nextDevelopment of [true, false]) {
      assert.throws(() => new Workflow({ nextDevelopment }), /nextDevelopment was replaced by development/u);
    }
    for (const development of [true, {}, { next: "1.0.0" }]) {
      assert.throws(() => new Workflow({ development }), /development must implement next, or be null\./u);
    }
    assert.throws(() => new Workflow({ development: null, next: async () => {} }), /The next hook needs a development policy/u);
    assert.ok(new Workflow({ development: new PatchDevelopment(), next: async () => {} }));
  }
  assert.throws(() => new SemanticReleaseWorkflow({ next: async () => {} }), /The next hook needs a development policy/u);
  assert.equal(new SemanticReleaseWorkflow().config.development, null);
});

test("GitHub summaries are isolated from the real environment", async (t) => {
  const fixture = await releaseFixture(t);
  fixture.env.GITHUB_ACTIONS = "true";
  fixture.env.GITHUB_EVENT_NAME = "workflow_dispatch";
  fixture.env.GITHUB_REF = "refs/heads/master";
  await release(new ReleaseWorkflow(fixture.config), fixture);
  assert.match(await readFile(fixture.env.GITHUB_STEP_SUMMARY, "utf8"), /@npr-test\/example@0.1.0: verified/u);
});
