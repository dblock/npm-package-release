import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import process from "node:process";
import test from "node:test";
import { Channel, Git, GitHubAction, preflight, ReleaseWorkflow, SemanticReleaseWorkflow, ZipArchive } from "../dist/index.js";
import { releaseCommitMessage } from "../dist/branch-updates.js";
import { readZip } from "../dist/zip.js";
import { change, dated, release, remoteTags, tagOnlyFixture, tip } from "./helpers/tag-only.js";

const source = { tagUpdates: "none" };
const placeholder = (version = "0.0.0", scripts = {}) => ({ "package.json": JSON.stringify({
  name: "@npr-test/example", version, private: true, repository: { type: "git", url: "git+https://github.com/npr-test/example.git" }, scripts,
}, null, 2) + "\n", "package-lock.json": JSON.stringify({
  name: "@npr-test/example", version, lockfileVersion: 3, packages: { "": { name: "@npr-test/example", version } },
}, null, 2) + "\n" });

/** A project that attaches a zip to its GitHub Release, whose build takes the version from `NPR_RELEASE_VERSION`. */
async function archiveFixture(t, versions, settings) {
  const fixture = await tagOnlyFixture(t, versions, settings);
  const hosted = [];
  const checked = [];
  const pruned = [];
  await change(fixture, "Build an archive", {
    ...placeholder(), ".gitignore": "/build\n",
    "build.mjs": 'import { mkdirSync, writeFileSync } from "node:fs";\nmkdirSync("build", { recursive: true });\nwriteFileSync("build/version.txt", process.env.NPR_RELEASE_VERSION || "placeholder");\n',
  });
  Object.assign(fixture.config, {
    ...source, changelog: null, publisher: null, verifier: undefined, prereleaseDistTag: undefined,
    project: new ZipArchive({ build: [process.execPath, "build.mjs"], directory: "build", name: "example" }),
    host: {
      async create({ version }, { archive }) {
        const [entry] = readZip(await readFile(archive));
        hosted.push({ version, archive: basename(archive), content: entry.content.toString() });
      },
      async prune({ builds, keep, current }) {
        pruned.push({ builds: [...builds].sort(), keep, current });
        return [];
      },
    },
    validator: {
      async validate({ phase, version, run }) {
        await run(process.execPath, ["-e", `if (process.env.NPR_RELEASE_VERSION !== ${JSON.stringify(version)}) throw new Error("Wrong version")`]);
        checked.push(`${phase} ${version}`);
      },
      async artifact({ run, version }) {
        await run(process.execPath, ["-e", `if (process.env.NPR_RELEASE_VERSION !== ${JSON.stringify(version)}) throw new Error("Wrong version")`]);
        checked.push(`artifact ${version}`);
      },
    },
  });
  for (const name of ["verifier", "prereleaseDistTag"]) delete fixture.config[name];
  return { ...fixture, hosted, checked, pruned };
}

const run = (fixture, version, config = {}) => release(fixture, version, { host: fixture.config.host, ...config });
const manifestVersion = async (fixture, ref) => JSON.parse(await fixture.git("show", `${ref}:package.json`)).version;

test("tagUpdates is checked when a workflow is constructed", async (t) => {
  const { config } = await tagOnlyFixture(t);
  assert.throws(() => new ReleaseWorkflow({ ...config, tagUpdates: "source" }), /^Error: tagUpdates must be "commit" or "none"\.$/u);
  for (const branchUpdates of [undefined, "push", "pull-request"]) {
    assert.throws(() => new ReleaseWorkflow({ ...config, ...source, branchUpdates }),
      /^Error: tagUpdates: "none" releases the source commit as it is, so branchUpdates must be "none"\.$/u);
  }
  assert.throws(() => new ReleaseWorkflow({ ...config, ...source, verifier: undefined, publisher: null, project: new GitHubAction() }),
    /^Error: tagUpdates: "none" releases the source commit as it is, so it cannot tag the build commit of a GitHubAction; use tagUpdates: "commit"\.$/u);
  for (const destinations of [["github"], ["npm"]]) {
    assert.throws(() => new ReleaseWorkflow({ ...config, ...source, channels: { next: new Channel({ destinations }) } }),
      /^Error: Channel next builds an npm package, which needs the version of each build in package\.json, so tagUpdates must be "commit"\.$/u);
  }
  assert.throws(() => new SemanticReleaseWorkflow({ ...config, ...source, changelog: undefined }), /cannot write its notes to the changelog; set changelog: null\.$/u);
  assert.equal(new ReleaseWorkflow({ ...config, ...source }).config.tagUpdates, "none");
  assert.equal(new SemanticReleaseWorkflow({ ...config, ...source, changelog: null }).config.tagUpdates, "none");
  const repository = { initialize: async () => {}, pushTag: async () => {}, branchUpdates: "none" };
  const fixture = await tagOnlyFixture(t);
  await assert.rejects(release(fixture, "1.2.0", { ...source, repository }), /^Error: tagUpdates: "none" requires a repository with the same tagUpdates\.$/u);
});

test("an npm package is released from its source commit when package.json already has the version", async (t) => {
  const fixture = await tagOnlyFixture(t, ["0.1.0", "0.2.0"]);
  const commit = await fixture.commit();
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await release(fixture, "0.1.0", source);
    assert.equal(result.releaseCommit, commit);
    assert.equal(result.tagUpdates, "none");
    assert.equal(result.verification, "verified");
    assert.equal(await fixture.git("status", "--porcelain"), "");
    // The rerun starts in a checkout without the tag.
    await fixture.git("tag", "-d", "v0.1.0");
  }
  assert.equal(fixture.published.length, 1);
  assert.equal((await fixture.git("ls-remote", "origin", "refs/tags/v0.1.0")).split("\t")[0], commit);
  assert.equal(await tip(fixture), commit);

  // Any other version stops before the tag and the package.
  await fixture.git("switch", "--quiet", "master");
  const message = /^Error: An npm package takes its version from package\.json, which has 0\.1\.0, and tagUpdates: "none" does not write 0\.2\.0 into it\. Set the version on the branch first\.$/u;
  await assert.rejects(release(fixture, "0.2.0", source), message);
  await assert.rejects(preflight(new ReleaseWorkflow({ ...fixture.config, host: null, ...source }),
    { cwd: fixture.cwd, run: fixture.run, env: fixture.env, version: "0.2.0", log() {} }), message);
  assert.deepEqual(await remoteTags(fixture), ["refs/tags/v0.1.0"]);
  assert.equal(fixture.published.length, 1);
});

test("an archive has the released version, and package.json keeps its placeholder", async (t) => {
  const fixture = await archiveFixture(t);
  const commit = await fixture.commit();
  // One commit can have several releases, but none of a lower version.
  for (const version of ["1.2.0-rc.1", "1.2.0"]) {
    const result = await run(fixture, version);
    assert.equal(result.releaseCommit, commit);
    assert.equal(result.version, version);
    assert.equal(await fixture.commit(), commit);
  }
  assert.deepEqual(fixture.hosted, ["1.2.0-rc.1", "1.2.0"].map((version) =>
    ({ version, archive: `example-v${version}.zip`, content: version })));
  assert.deepEqual([...new Set(fixture.checked)], ["1.2.0-rc.1", "1.2.0"].flatMap((version) => [`validate ${version}`, `artifact ${version}`]));
  assert.equal(await manifestVersion(fixture, "v1.2.0"), "0.0.0");
  await assert.rejects(run(fixture, "1.1.0"), /^Error: Version 1\.1\.0 is not higher than 1\.2\.0(-rc\.1)?, which is released on this branch\.$/u);
  const later = await change(fixture, "Fix a bug");
  await assert.rejects(run(fixture, "1.2.0"), /^Error: Version 1\.2\.0 is already released from another commit; choose a higher version\.$/u);
  assert.equal((await run(fixture, "1.3.0")).releaseCommit, later);
  assert.equal(await tip(fixture), later);
});

test("a tag never makes a commit outside the release branch releasable", async (t) => {
  const fixture = await archiveFixture(t);
  const released = await fixture.commit();
  await fixture.git("switch", "--quiet", "--detach");
  await fixture.git("commit", "--quiet", "--allow-empty", "-m", "Unreviewed work");
  const commit = await fixture.commit();
  await fixture.git("push", "--quiet", "origin", `${commit}:refs/tags/v1.2.0`);
  await assert.rejects(run(fixture, "1.2.0"), new RegExp(`^Error: Tag-only release source ${commit} is not on the remote master branch\\.$`, "u"));
  assert.deepEqual(fixture.hosted, []);
  assert.equal(await tip(fixture), released);
});

test("a rerun on a later day builds the same archive, dated like the source commit", async (t) => {
  const fixture = await archiveFixture(t);
  await change(fixture, "Date the build", { "build.mjs":
    'import { mkdirSync, writeFileSync } from "node:fs";\nmkdirSync("build", { recursive: true });\nwriteFileSync("build/date.txt", process.env.NPR_RELEASE_DATE);\n' });
  const day = (await fixture.git("show", "-s", "--format=%cd", "--date=format-local:%Y-%m-%d", "HEAD")).trim();
  for (const date of ["2099-01-02", "2099-01-05"]) await run({ ...fixture, date }, "1.2.0");
  assert.deepEqual(fixture.hosted.map(({ content }) => content), [day, day]);
});

test("a release that changes a file stops before it builds", async (t) => {
  const fixture = await archiveFixture(t);
  await change(fixture, "Add a reference", { "README.md": "Install 0.0.0.\n" });
  const prepare = (edit) => ({ prepare: async ({ cwd }) => { for (const [path, text] of Object.entries(edit)) await writeFile(join(cwd, path), text); } });
  const stopped = (...paths) => (error) => error.message ===
    `tagUpdates: "none" releases the source commit as it is, but preparing the release changed these files:\n${paths.map((path) => `  "${path}"`).join("\n")}`;
  const versionReferences = { "README.md": [/Install (?<version>\d+\.\d+\.\d+)/u] };
  await assert.rejects(run(fixture, "1.2.0", { versionReferences }), stopped("README.md"));
  await assert.rejects(run(fixture, "1.2.0", prepare(placeholder("1.2.0"))), stopped("package-lock.json", "package.json"));
  await assert.rejects(run(fixture, "1.2.0", prepare({ "index.js": "", "new.txt": "new" })), stopped("index.js", "new.txt"));
  // New files stay, as after any failure.
  assert.equal(await fixture.git("status", "--porcelain"), "?? new.txt\n");
  await fixture.git("clean", "--quiet", "--force");
  const many = Array.from({ length: 21 }, (_, index) => `many-${String(index).padStart(2, "0")}.txt`);
  await assert.rejects(run(fixture, "1.2.0", prepare(Object.fromEntries(many.map((path) => [path, "new"])))), /"many-19\.txt"\n {2}\.\.\. 1 more paths$/u);
  await fixture.git("clean", "--quiet", "--force");
  assert.deepEqual([fixture.hosted, fixture.checked, await remoteTags(fixture)], [[], [], []]);
  // A file that Git ignores is not in the release.
  assert.equal((await run(fixture, "1.2.0", prepare({ ".git/info/exclude": "/new.txt\n", "new.txt": "new" }))).version, "1.2.0");
});

test("channel builds tag the tested commit, and each setting finds its own build again", async (t) => {
  const fixture = await archiveFixture(t);
  const channels = { next: new Channel({ keep: 2 }) };
  const build = async (commit, config = {}) => {
    await fixture.git("switch", "--quiet", "--detach", commit);
    const { version, releaseCommit } = await run(fixture, "next", { channels, ...config });
    return [version, releaseCommit];
  };
  const untagged = await fixture.commit();
  const first = await change(fixture, "First");
  assert.deepEqual(await build(first), ["0.0.0-next.1", first]);
  // A rerun finds the build, also in a checkout without its tag, and after the branch moved.
  await fixture.git("tag", "-d", "v0.0.0-next.1");
  const second = await change(fixture, "Second");
  assert.deepEqual(await build(first), ["0.0.0-next.1", first]);
  // A build belongs to its own commit, not to the parent or the child of it.
  assert.deepEqual(await build(second), ["0.0.0-next.2", second]);
  assert.deepEqual(await build(untagged), ["0.0.0-next.3", untagged]);
  assert.deepEqual(fixture.pruned.at(-1), { builds: ["0.0.0-next.1", "0.0.0-next.2", "0.0.0-next.3"], keep: 2, current: "0.0.0-next.3" });

  // Builds with a commit for the version share the numbers.
  const [version, committed] = await build(second, { tagUpdates: "commit" });
  assert.equal(version, "0.0.0-next.4");
  assert.equal((await fixture.git("rev-parse", `${committed}^`)).trim(), second);
  assert.deepEqual(await build(second, { tagUpdates: "commit" }), [version, committed]);
  assert.deepEqual(await build(second), ["0.0.0-next.2", second]);
  assert.equal(await tip(fixture), second);
  assert.deepEqual(fixture.hosted.at(-1), { version: "0.0.0-next.2", archive: "example-v0.0.0-next.2.zip", content: "0.0.0-next.2" });

  // A stable release of a tested commit starts the next line, and leaves the builds alone.
  await fixture.git("switch", "--quiet", "master");
  assert.equal((await run(fixture, "1.2.0", { channels })).releaseCommit, second);
  assert.deepEqual(await build(await change(fixture, "Third")), ["1.2.1-next.1", await fixture.commit()]);

  // A build that an earlier job chose is still that build after the next stable release.
  const fourth = await change(fixture, "Fourth");
  assert.equal((await run(fixture, "1.2.1", { channels })).releaseCommit, fourth);
  const chosen = await run(fixture, "1.2.1-next.2", { channels });
  assert.deepEqual([chosen.version, chosen.channel, chosen.releaseCommit], ["1.2.1-next.2", "next", fourth]);
});

for (const [version, next] of [["0.0.0", "1.4.1-next.1"], ["2.0.0", "2.0.0-next.2"]]) {
  test(`a late channel run on a commit before the last release is refused with version ${version} on the branch`, async (t) => {
    const fixture = await archiveFixture(t, ["1.4.0"]);
    const channels = { next: new Channel() };
    const manifests = await Promise.all(["package.json", "package-lock.json"].map(async (name) =>
      [name, (await readFile(join(fixture.cwd, name), "utf8")).replaceAll('"0.0.0"', JSON.stringify(version))]));
    const built = await change(fixture, "Build this commit in time", Object.fromEntries(manifests));
    assert.equal((await run(fixture, "next", { channels })).version, `${version}-next.1`);
    const late = await change(fixture, "Build this commit late");
    const released = await change(fixture, "Release this commit");
    assert.equal((await run(fixture, "1.4.0", { channels })).releaseCommit, released);
    const [tags, hosted] = [await remoteTags(fixture), fixture.hosted.length];
    await fixture.git("switch", "--quiet", "--detach", late);
    await assert.rejects(run(fixture, "next", { channels }),
      new RegExp(`^Error: Commit ${late} does not have the changes of 1\\.4\\.0, which was released from ${released};`, "u"));
    assert.deepEqual([await remoteTags(fixture), fixture.hosted.length], [tags, hosted]);
    await fixture.git("switch", "--quiet", "--detach", built);
    assert.equal((await run(fixture, "next", { channels })).version, `${version}-next.1`);
    await fixture.git("switch", "--quiet", "--detach", released);
    assert.equal((await run(fixture, "next", { channels })).version, next);
  });
}

test("a release is not compared with builds of a declared channel", async (t) => {
  const fixture = await archiveFixture(t);
  const commit = await fixture.commit();
  const push = (version) => fixture.git("push", "--quiet", "origin", `${commit}:refs/tags/v${version}`);
  await push("1.4.0-next.1");
  // Without the channel, the tag is an ordinary prerelease of the branch.
  await assert.rejects(run(fixture, "1.3.0"), /^Error: Version 1\.3\.0 is not higher than 1\.4\.0-next\.1, which is released on this branch\.$/u);
  const channels = { next: new Channel() };
  assert.equal((await run(fixture, "1.3.0", { channels })).releaseCommit, commit);
  await push("1.4.0-next.2");
  assert.equal((await run(fixture, "1.3.0", { channels })).releaseCommit, commit);
  await push("1.4.0-rc.1");
  await change(fixture, "Fix a bug");
  await assert.rejects(run(fixture, "1.3.1", { channels }), /^Error: Version 1\.3\.1 is not higher than 1\.4\.0-rc\.1, which is released on this branch\.$/u);

  // The same holds for a release that commits its version, and a manual prerelease named like a build still counts there.
  const git = new Git((program, args) => fixture.run(program, args, { cwd: fixture.cwd }), { defaultBranch: "master", channels: ["next", "rc"], branchUpdates: "none" });
  await git.initialize();
  await git.checkVersion("1.3.1");
  const manual = (await fixture.git("commit-tree", "HEAD^{tree}", "-p", commit, "-m", releaseCommitMessage("1.5.0-next.1", "none"))).trim();
  await fixture.git("push", "--quiet", "origin", `${manual}:refs/tags/v1.5.0-next.1`);
  await assert.rejects(git.checkVersion("1.3.1"), /not higher than 1\.5\.0-next\.1/u);
});

test("a semantic release without a changelog tags the source commit, and a rerun repeats the analysis", async (t) => {
  const fixture = await archiveFixture(t);
  const semantic = () => new SemanticReleaseWorkflow(fixture.config).run({ ...fixture, version: undefined });
  for (const [message, version] of [["feat: add a feature", "1.0.0"], ["fix: a bug", "1.0.1"]]) {
    const commit = await change(fixture, message);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await semantic();
      assert.deepEqual([result.version, result.releaseCommit], [version, commit]);
    }
    assert.equal(await tip(fixture), commit);
  }
  await change(fixture, "docs: explain");
  await assert.rejects(semantic(), /Nothing to release/u);
  assert.deepEqual(await remoteTags(fixture), ["refs/tags/v1.0.0", "refs/tags/v1.0.1"]);
});

test("preflight says that the release leaves its source commit alone", async (t) => {
  const fixture = await archiveFixture(t);
  const report = await preflight(new ReleaseWorkflow(fixture.config), { cwd: fixture.cwd, run: fixture.run, env: fixture.env, version: "1.2.0", log() {} });
  assert.ok(report.checks.includes("Verified tag: it goes to the source commit, which the release does not change"));
  assert.equal(await fixture.git("status", "--porcelain"), "");
});

test("validation gets the released version, except for the next development version", async (t) => {
  const fixture = await tagOnlyFixture(t, ["0.1.0"]);
  const versions = [];
  const validate = async ({ phase, run: exec }) => {
    versions.push([phase, (await exec(process.execPath, ["-p", 'process.env.NPR_RELEASE_VERSION ?? "none"'])).trim()]);
  };
  await release(fixture, "0.1.0", { branchUpdates: "push", changelog: null, validator: { validate, artifact: validate } });
  assert.deepEqual(new Map(versions), new Map([["validate", "0.1.0"], ["artifact", "0.1.0"], ["next", "none"]]));
});

test("the dated changelog of a release from the source commit becomes its notes", async (t) => {
  const fixture = await tagOnlyFixture(t, ["0.1.0"]);
  await change(fixture, "Date it", dated("0.1.0"));
  await release(fixture, "0.1.0", source);
  assert.match(await readFile(join(fixture.artifactDirectory, "release-notes.md"), "utf8"), /Changes of 0\.1\.0/u);
});

test("a generated SBOM of an archive has the released version instead of the placeholder", async (t) => {
  const fixture = await archiveFixture(t);
  let document;
  const create = async (identity, { archive }) => { if (basename(archive) === "sbom.cdx.json") document = JSON.parse(await readFile(archive)); };
  await run(fixture, "0.3.0", { host: { ...fixture.config.host, create }, sbom: { generate: "cyclonedx" } });
  const { name, version, purl } = document.metadata.component;
  assert.deepEqual({ name, version, purl }, { name: "@npr-test/example", version: "0.3.0", purl: undefined });
  assert.equal(await manifestVersion(fixture, "v0.3.0"), "0.0.0");
});
