import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import process from "node:process";
import test from "node:test";
import {
  Channel, GitHubExecutionProvider, GitHubReleaseNotes, preflight, release, ReleaseWorkflow, SemanticReleaseWorkflow,
} from "../dist/index.js";
import { ChannelNotes, channelBase, channelBuild, channelName, channelOptions, selectedChannel } from "../dist/channel.js";
import { command } from "../dist/command.js";
import { Git } from "../dist/git.js";
import { releaseFixture } from "./helpers/release-fixture.js";

// A release fixture that records publication and hosts a GitHub Release per tag, with a commit since the v0.0.9 release.
async function channelFixture(t, settings = {}) {
  const calls = { publish: [], create: [] };
  const releases = new Map();
  const digest = async (path) => "sha256:" + createHash("sha256").update(await readFile(path)).digest("hex");
  const fixture = await releaseFixture(t, {
    ...settings,
    intercept: async (program, args, options, context) => {
      if (program === "npm" && args[0] === "publish") calls.publish.push(args);
      const intercepted = await settings.intercept?.(program, args, options, context);
      if (intercepted !== undefined) return intercepted;
      if (program === "gh" && args[0] === "api" && args.at(-1).startsWith("repos/npr-test/example/releases/tags/")) {
        const hosted = releases.get(args.at(-1).split("/").at(-1));
        if (!hosted) throw Object.assign(new Error("Hosted release not found"), { stdout: "HTTP/2.0 404 Not Found\n\n{}", code: 1 });
        return "HTTP/2.0 200 OK\n\n" + JSON.stringify(hosted);
      }
      if (program === "gh" && args[0] === "release") {
        const asset = { name: basename(args[3]), digest: await digest(args[3]) };
        if (args[1] === "create") {
          calls.create.push(args);
          releases.set(args[2], {
            tag_name: args[2], name: args[args.indexOf("--title") + 1], body: await readFile(args[args.indexOf("--notes-file") + 1], "utf8"),
            draft: false, prerelease: args.includes("--prerelease"), assets: [asset],
          });
        } else releases.get(args[2]).assets.push(asset);
        return "";
      }
      return undefined;
    },
  });
  await fixture.git("tag", "v0.0.9");
  await fixture.git("push", "--quiet", "origin", "v0.0.9");
  await addCommit(fixture, "Add a feature");
  // Runs release the declared next channel unless they pass another version.
  return { ...fixture, config: { ...fixture.config, channels: { next: new Channel() } }, version: "next", calls };
}

async function addCommit(fixture, subject) {
  await writeFile(join(fixture.cwd, "index.js"), `export const message = "A real packed consumer"; // ${subject}\n`);
  await fixture.git("commit", "--quiet", "-am", subject);
  await fixture.git("push", "--quiet", "origin", "master");
  return fixture.commit();
}

const remoteTags = async (fixture) => (await fixture.git("ls-remote", "--tags", "origin")).trim().split("\n")
  .map((line) => line.split(/\s/u)[1]).filter((ref) => !ref.endsWith("^{}"));

test("channel names are lowercase identifiers that are no dist-tag, bump keyword, or maintenance tag", () => {
  for (const name of ["next", "beta-2", "canary"]) assert.equal(channelName(name), name);
  for (const name of ["Next", "1next", "next_1", "next.1", "", " next", "-next", 1, undefined]) {
    assert.throws(() => channelName(name), /^Error: Channel name .* must be lowercase letters, digits, and hyphens, starting with a letter\.$/u);
  }
  for (const name of ["latest", "major", "minor", "patch", "premajor", "preminor", "prepatch", "prerelease", "release-main"]) {
    assert.throws(() => channelName(name), new RegExp(`^Error: Channel name ${name} is reserved`, "u"));
  }
  // npm rejects dist-tags that are also version ranges, such as x, which means any version.
  assert.throws(() => channelName("x"), /^Error: Channel name x is not a valid npm dist-tag\.$/u);
  const config = { channels: { next: new Channel(), beta: new Channel() } };
  assert.equal(selectedChannel(config, " next ").name, "next");
  assert.equal(selectedChannel(config, "next").channel, config.channels.next);
  for (const version of [undefined, "", " ", "1.2.0", "1.2.0-rc.1", "1.2.0-next", "1.2.0-next.1.2", "1.2.0-next.01", "1.2.0-next-1.2", "v1.2.0-next.1"]) {
    assert.equal(selectedChannel(config, version), undefined);
  }
  // An exact version that a build of a declared channel can have selects that channel.
  assert.deepEqual(selectedChannel(config, " 1.2.0-next.14 "), { name: "next", channel: config.channels.next, version: "1.2.0-next.14" });
  assert.equal(selectedChannel({}, "1.2.0-next.14"), undefined);
  assert.throws(() => selectedChannel(config, "canary"),
    /^Error: Unknown version or channel "canary": expected MAJOR\.MINOR\.PATCH, a prerelease, or a declared channel: next, beta\.$/u);
  assert.throws(() => selectedChannel({}, "next"), /or a channel declared in channels\.$/u);
  assert.equal(selectedChannel(config, "v1.2.0"), undefined);
  assert.throws(() => selectedChannel(config, "vnext"), /^Error: Unknown version or channel "vnext"/u);
  assert.equal(channelBase("1.2.0-rc.2"), "1.2.0");
  assert.deepEqual(channelBuild("v1.2.0-next.14", "next"), { base: "1.2.0", build: 14 });
  for (const tag of ["v1.2.0-next.014", "v1.2.0-next.", "v1.2.0-next.1.2", "v1.2.0-nextx.1", "v1.2.0-beta.1", "1.2.0-next.1"]) {
    assert.equal(channelBuild(tag, "next"), undefined, tag);
  }
});

test("channel notes list the commits since the last stable tag, at most 100, without one or without changes", async (t) => {
  const fixture = await channelFixture(t);
  const notes = new ChannelNotes();
  const run = (program, args, options) => command(program, args, options);
  const source = (commit, version = "0.1.0-next.1") => ({ cwd: fixture.cwd, commit, version, run });
  const tagged = (await fixture.git("rev-parse", "v0.0.9^{commit}")).trim();
  assert.equal(await notes.generate(source(tagged)), `Pre-release 0.1.0-next.1 built from ${tagged}.\n\nNo changes since v0.0.9.`);
  // A stable tag that isn't older than the build doesn't count, so all commits are listed.
  assert.equal(await notes.generate(source(tagged, "0.0.9-next.1")),
    `Pre-release 0.0.9-next.1 built from ${tagged}.\n\nChanges:\n\n- Initial fixture`);
  for (let index = 1; index <= 101; index++) await fixture.git("commit", "--quiet", "--allow-empty", "-m", `Change ${index}`);
  const listed = (await notes.generate(source(await fixture.commit()))).split("\n");
  assert.equal(listed.length, 4 + 101);
  assert.deepEqual(listed.slice(4, 6), ["- Change 101", "- Change 100"]);
  assert.equal(listed.at(-1), "- And 2 more.");
  assert.equal(await notes.release({ notes: "- Notes." }), "- Notes.");
  await assert.rejects(notes.release({}), /^Error: Channel release notes were not generated\.$/u);
  await assert.rejects(notes.generate(source(tagged, "next")), /Expected a numeric/u);
  assert.equal(await notes.next(), undefined);
});

test("channels are declared with destinations, and semantic releases reject them", () => {
  assert.deepEqual(channelOptions(undefined), {});
  assert.deepEqual(channelOptions({}), {});
  assert.deepEqual(new Channel().destinations, ["github"]);
  const published = new Channel({ destinations: ["github", "npm"] });
  assert.ok(Object.isFrozen(published) && Object.isFrozen(published.destinations));
  const workflow = new ReleaseWorkflow({ channels: { next: published } });
  assert.equal(workflow.config.channels.next, published);
  assert.ok(Object.isFrozen(workflow.config.channels));
  for (const destinations of [[], ["github", "github"], ["pypi"], "npm"]) {
    assert.throws(() => new Channel({ destinations }), /^Error: Channel destinations must be a nonempty list of distinct github and npm entries\.$/u);
  }
  assert.throws(() => new ReleaseWorkflow({ channels: { Next: new Channel() } }), /^Error: Channel name "Next" must be lowercase/u);
  assert.throws(() => new ReleaseWorkflow({ channels: { next: {} } }), /^Error: Channel next must be a Channel instance\.$/u);
  assert.throws(() => new ReleaseWorkflow({ channels: [new Channel()] }), /^Error: channels must map channel names to Channel instances\.$/u);
  assert.throws(() => new ReleaseWorkflow({ channels: { next: new Channel() }, host: null }),
    /^Error: Channel next sends builds to github, which needs a release host; omit host: null\.$/u);
  assert.throws(() => new ReleaseWorkflow({ channels: { next: new Channel({ destinations: ["npm"] }) }, publisher: null }),
    /^Error: Channel next sends builds to npm, which needs a publisher; omit publisher: null\.$/u);
  assert.equal(new ReleaseWorkflow({ channels: { next: new Channel({ destinations: ["npm"] }) }, host: null }).config.channels.next.destinations[0], "npm");
  assert.throws(() => new SemanticReleaseWorkflow({ channels: { next: new Channel() } }),
    /^Error: SemanticReleaseWorkflow does not support prerelease channels; use ReleaseWorkflow\.$/u);
});

test("a channel build number is one more than the highest of its base and channel", async (t) => {
  const fixture = await channelFixture(t);
  const git = new Git((program, args) => command(program, args, { cwd: fixture.cwd }), { channel: "next" });
  await git.initialize();
  assert.equal(await git.channelVersion("0.1.0", "next"), "0.1.0-next.1");
  // Gaps, other channels, manual prereleases, stable tags, other bases, and malformed numbers don't count.
  const tags = ["v0.1.0-next.3", "v0.1.0-next.7", "v0.1.0-beta.20", "v0.1.0-rc.1", "v0.1.0", "v0.0.9-next.30", "v0.1.0-next.08", "v0.1.0-next.7.1"];
  for (const tag of tags) await fixture.git("tag", tag, "HEAD~1");
  await fixture.git("push", "--quiet", "origin", ...tags);
  assert.equal(await git.channelVersion("0.1.0", "next"), "0.1.0-next.8");
  // A tag only on the remote counts too, and the base drops any prerelease of the checked-in version.
  await fixture.git("tag", "-d", "v0.1.0-next.7");
  await fixture.git("push", "--quiet", "origin", "HEAD~1:refs/tags/v0.1.0-next.9");
  assert.equal(await git.channelVersion("0.1.0-rc.2", "next"), "0.1.0-next.10");
  await assert.rejects(git.channelVersion("0.1.0", "Next"), /must be lowercase/u);
  // A local tag that disagrees with the remote one fails instead of picking a number.
  await fixture.git("tag", "-f", "v0.1.0-next.9", "HEAD");
  await assert.rejects(git.channelVersion("0.1.0", "next"), /^Error: Release tag v0\.1\.0-next\.9 points at another commit on the remote\.$/u);
  assert.throws(() => new Git(() => "", { channel: "latest" }), /^Error: Channel name latest is reserved/u);
});

test("a channel release tags a detached build, hosts a GitHub prerelease, and commits nothing back", async (t) => {
  const fixture = await channelFixture(t);
  const source = await fixture.commit();
  const changelog = await readFile(join(fixture.cwd, "CHANGELOG.md"), "utf8");
  const result = await release(new ReleaseWorkflow({ ...fixture.config, floatingTags: ["major"] }), fixture);
  assert.equal(result.version, "0.1.0-next.1");
  assert.equal(result.channel, "next");
  assert.equal(result.registry, false);
  assert.equal(result.nextVersion, undefined);
  assert.equal(result.verification, "verified");
  // GitHub-only by default: nothing reaches npm.
  assert.deepEqual(fixture.calls.publish, []);
  assert.ok(!fixture.events.includes("npm view"));
  assert.deepEqual(fixture.calls.create[0].filter((arg) => arg.startsWith("--")).slice(-2), ["--prerelease", "--latest=false"]);
  // The branch stays at the source on the remote and locally; the tag's build commit has the source as its only parent.
  assert.equal((await fixture.git("ls-remote", "origin", "refs/heads/master")).split(/\s/u)[0], source);
  assert.equal((await fixture.git("rev-parse", "master")).trim(), source);
  assert.equal((await fixture.git("rev-list", "--parents", "-n", "1", "v0.1.0-next.1")).trim().split(" ").slice(1).join(), source);
  assert.deepEqual(await remoteTags(fixture), ["refs/tags/v0.0.9", "refs/tags/v0.1.0-next.1"]);
  assert.match(await fixture.git("show", "v0.1.0-next.1:package.json"), /"version": "0\.1\.0-next\.1"/u);
  assert.match(await fixture.git("show", "v0.1.0-next.1:package-lock.json"), /"version": "0\.1\.0-next\.1"/u);
  // The changelog is neither released nor reopened, and no next version or floating tag is prepared.
  assert.equal(await fixture.git("show", "v0.1.0-next.1:CHANGELOG.md"), changelog);
  assert.equal(await readFile(join(fixture.cwd, "CHANGELOG.md"), "utf8"), changelog);
  assert.ok(fixture.events.includes("prepare"));
  assert.ok(!fixture.events.includes("next"));
  assert.ok(fixture.events.includes("[npr] no next development version for channel release v0.1.0-next.1"));
  assert.ok(fixture.events.includes("[npr] floating tags not moved for prerelease v0.1.0-next.1"));
  // Notes list the commits since the last stable release, and the annotated tag keeps them for reruns.
  const notes = `Pre-release 0.1.0-next.1 built from ${source}.\n\nChanges since v0.0.9:\n\n- Add a feature`;
  assert.equal(await readFile(join(fixture.artifactDirectory, "release-notes.md"), "utf8"), `${notes}\n`);
  assert.equal(await fixture.git("cat-file", "-t", "v0.1.0-next.1"), "tag\n");
  assert.match(await fixture.git("cat-file", "tag", "v0.1.0-next.1"), new RegExp(`\\n\\nRelease 0\\.1\\.0-next\\.1\\.\\n\\n${notes.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\n$`, "u"));
});

test("a channel release rerun reuses its build, and the next commit gets the next build number", async (t) => {
  const fixture = await channelFixture(t);
  const workflow = new ReleaseWorkflow(fixture.config);
  const first = await release(workflow, fixture);
  const tag = await fixture.git("rev-parse", "v0.1.0-next.1");
  // A rerun from the detached build reconciles the pushed tag and hosted release instead of numbering another build.
  const again = await release(workflow, fixture);
  assert.equal(again.version, first.version);
  assert.equal(await fixture.git("rev-parse", "v0.1.0-next.1"), tag);
  assert.equal(fixture.calls.create.length, 1);
  // A fresh checkout of the same source finds the build on the remote.
  await fixture.git("switch", "--quiet", "master");
  await fixture.git("tag", "-d", "v0.1.0-next.1");
  assert.equal((await release(workflow, fixture)).version, "0.1.0-next.1");
  assert.equal(await fixture.git("rev-parse", "v0.1.0-next.1"), tag);
  await fixture.git("switch", "--quiet", "master");
  await addCommit(fixture, "Fix a bug");
  const next = await release(workflow, fixture);
  assert.equal(next.version, "0.1.0-next.2");
  assert.match(await readFile(join(fixture.artifactDirectory, "release-notes.md"), "utf8"), /Changes since v0\.0\.9:\n\n- Fix a bug\n- Add a feature\n$/u);
  assert.deepEqual(await remoteTags(fixture), ["refs/tags/v0.0.9", "refs/tags/v0.1.0-next.1", "refs/tags/v0.1.0-next.2"]);
});

test("a channel release fails clearly when its tag appears on the remote meanwhile", async (t) => {
  const fixture = await channelFixture(t, {
    intercept: async (program, args, options, { remote }) => {
      // Another run pushes the same build number first.
      if (program === "git" && args[0] === "push" && args.at(-1) === "refs/tags/v0.1.0-next.1") {
        await command("git", ["--git-dir", remote, "tag", "v0.1.0-next.1", "master~1"]);
      }
    },
  });
  await assert.rejects(release(new ReleaseWorkflow(fixture.config), fixture),
    /^Error: Release tag v0\.1\.0-next\.1 appeared on the remote meanwhile; another run released it\. Serialize channel releases with a concurrency group, then run again\.$/u);
  assert.deepEqual(fixture.calls.create, []);
});

test("a channel that sends builds to npm publishes with the channel dist-tag, never latest", async (t) => {
  const fixture = await channelFixture(t);
  const result = await release(new ReleaseWorkflow({ ...fixture.config, channels: { beta: new Channel({ destinations: ["github", "npm"] }) } }), { ...fixture, version: "beta" });
  assert.equal(result.version, "0.1.0-beta.1");
  assert.equal(result.registry, undefined);
  assert.equal(result.verification, "verified");
  assert.equal(fixture.published.length, 1);
  assert.equal(fixture.published[0].version, "0.1.0-beta.1");
  assert.ok(fixture.calls.publish[0].includes("--tag=beta"));
  assert.ok(!fixture.calls.publish[0].includes("--tag=latest"));
});

test("a channel that sends builds only to npm creates no GitHub Release", async (t) => {
  const fixture = await channelFixture(t);
  const channels = { next: new Channel({ destinations: ["npm"] }) };
  const result = await release(new ReleaseWorkflow({ ...fixture.config, host: null, channels }), fixture);
  assert.equal(result.version, "0.1.0-next.1");
  assert.equal(result.verification, "verified");
  assert.deepEqual(fixture.published.map(({ version }) => version), ["0.1.0-next.1"]);
  assert.ok(fixture.calls.publish[0].includes("--tag=next"));
  assert.deepEqual(fixture.calls.create, []);
  assert.deepEqual(await remoteTags(fixture), ["refs/tags/v0.0.9", "refs/tags/v0.1.0-next.1"]);
});

test("a version names the channel, an explicit version still releases, and GitHub Release notes describe builds", async (t) => {
  const fixture = await channelFixture(t);
  const workflow = new ReleaseWorkflow({ ...fixture.config, channels: { next: new Channel(), canary: new Channel() } });
  assert.equal((await release(workflow, { ...fixture, version: "canary" })).version, "0.1.0-canary.1");
  await assert.rejects(release(workflow, { ...fixture, version: "nightly" }), /a declared channel: next, canary\.$/u);
  await fixture.git("switch", "--quiet", "master");
  // The GitHub Release notes generator also writes channel notes, without touching the changelog.
  const requests = [];
  const notes = await channelFixture(t, {
    intercept: async (program, args) => {
      if (program === "gh" && args.includes("repos/npr-test/example/releases/generate-notes")) {
        requests.push(args);
        return `HTTP/2.0 200 OK\n\n${JSON.stringify({ body: "## What's Changed\n\n* Add a feature" })}`;
      }
    },
  });
  const generated = await release(new ReleaseWorkflow({ ...notes.config, changelog: new GitHubReleaseNotes() }), notes);
  assert.equal(generated.version, "0.1.0-next.1");
  assert.deepEqual(requests[0].filter((arg, index) => requests[0][index - 1] === "-f"), [
    "tag_name=v0.1.0-next.1", `target_commitish=${generated.initialCommit}`, "previous_tag_name=v0.0.9",
  ]);
  assert.equal(await readFile(join(notes.artifactDirectory, "release-notes.md"), "utf8"), "## What's Changed\n\n* Add a feature\n");
});

test("an exact build version that an earlier job chose releases that build of its channel", async (t) => {
  const fixture = await channelFixture(t);
  const print = [process.execPath, "-e", "console.log(process.env.NPR_CHANNEL, process.env.NPR_RELEASE_VERSION)"];
  const lines = [];
  const workflow = new ReleaseWorkflow({ ...fixture.config, successCommand: print, failureCommand: print });
  const run = (version) => release(workflow, { ...fixture, version, log: (line) => lines.push(line) });
  const head = (await fixture.git("ls-remote", "origin", "refs/heads/master")).split("\t")[0];
  const other = "Version 0.1.0-next.2 is not the next build of the next channel from this commit, which is 0.1.0-next.1. Pass that version, or next to choose it.";
  await assert.rejects(run("0.1.0-next.2"), (error) => error.message === other);
  assert.match(lines.at(-1), /^next\b/u);
  await assert.rejects(preflight(workflow, { ...fixture, version: "0.1.0-next.2", log() {} }), (error) => error.message === other);
  const report = await preflight(workflow, { ...fixture, version: "0.1.0-next.1", log() {} });
  assert.ok(report.checks.includes("Verified checkout: clean for a next channel release from master"));
  assert.equal(report.tag, "v0.1.0-next.1");
  const result = await run("0.1.0-next.1");
  assert.equal(result.version, "0.1.0-next.1");
  assert.equal(result.channel, "next");
  assert.equal(lines.at(-1), "next 0.1.0-next.1");
  // The channel sends its builds to GitHub only, and a build pushes only its tag.
  assert.deepEqual(fixture.published, []);
  assert.equal(fixture.calls.create.length, 1);
  assert.equal((await fixture.git("ls-remote", "origin", "refs/heads/master")).split("\t")[0], head);
  assert.deepEqual(await remoteTags(fixture), ["refs/tags/v0.0.9", "refs/tags/v0.1.0-next.1"]);
  // A rerun finishes it, and a commit has one build.
  await fixture.git("switch", "--quiet", "master");
  assert.equal((await run("0.1.0-next.1")).releaseCommit, result.releaseCommit);
  await fixture.git("switch", "--quiet", "master");
  await assert.rejects(run("0.1.0-next.2"), (error) => error.message === other);
  // A repository that ignores the requested version is held to it.
  const custom = await channelFixture(t);
  const repository = new Git((program, args) => command(program, args, { cwd: custom.cwd }), { channel: "next", channels: ["next"] });
  const channelVersion = repository.channelVersion.bind(repository);
  repository.channelVersion = (base, channel) => channelVersion(base, channel);
  await assert.rejects(release(new ReleaseWorkflow({ ...custom.config, repository }), { ...custom, version: "0.1.0-next.2" }), (error) => error.message === other);
});

test("a channel release refuses a source the remote branch doesn't have, an unlisted branch, and runs other than pushes", async (t) => {
  const fixture = await channelFixture(t);
  const workflow = new ReleaseWorkflow(fixture.config);
  await fixture.git("switch", "--quiet", "--detach");
  await writeFile(join(fixture.cwd, "index.js"), 'export const message = "A real packed consumer"; // unpushed\n');
  await fixture.git("commit", "--quiet", "-am", "Unpushed");
  const unpushed = await fixture.commit();
  await assert.rejects(release(workflow, fixture), new RegExp(`^Error: Channel release source ${unpushed} is not on the remote master branch\\.$`, "u"));
  await fixture.git("switch", "--quiet", "-c", "feature");
  await assert.rejects(release(workflow, fixture), /^Error: Channel releases run from the default branch or a detached commit on it\.$/u);
  await fixture.git("switch", "--quiet", "master");
  assert.deepEqual(await remoteTags(fixture), ["refs/tags/v0.0.9"]);
  const provider = (event, ref = "refs/heads/master") => new GitHubExecutionProvider({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: event, GITHUB_REF: ref });
  for (const event of ["workflow_dispatch", "push", "workflow_run"]) provider(event).validateReleaseBranch("master", { channel: "next" });
  for (const [event, ref] of [["pull_request", "refs/heads/master"], ["push", "refs/heads/feature"], ["schedule", "refs/heads/master"]]) {
    assert.throws(() => provider(event, ref).validateReleaseBranch("master", { channel: "next" }),
      /^Error: Actions channel releases require a manual dispatch, push, or workflow_run on the release branch\.$/u);
  }
  // A release that isn't a channel release still needs a manual dispatch.
  assert.throws(() => provider("workflow_run").validateReleaseBranch("master"), /requires manual dispatch/u);
  assert.throws(() => provider("workflow_run").validateReleaseBranch("master", { channel: undefined }), /requires manual dispatch/u);
});

test("channel releases need a capable repository and the numeric workflow", async (t) => {
  const fixture = await channelFixture(t);
  const custom = Object.create(new Git((program, args) => command(program, args, { cwd: fixture.cwd })));
  custom.channelVersion = undefined;
  await assert.rejects(release(new ReleaseWorkflow({ ...fixture.config, repository: custom }), fixture),
    /^Error: Prerelease channels require a repository that implements channelVersion and pushTag\.$/u);
  await assert.rejects(new SemanticReleaseWorkflow({ ...fixture.config, channels: undefined, changelog: undefined, next: undefined }).preflight(fixture),
    /^Error: SemanticReleaseWorkflow does not support prerelease channels; use ReleaseWorkflow\.$/u);
  await assert.rejects(release(new SemanticReleaseWorkflow({ ...fixture.config, channels: undefined, changelog: undefined, next: undefined }), fixture),
    /^Error: SemanticReleaseWorkflow does not support prerelease channels; use ReleaseWorkflow\.$/u);
  assert.equal(await fixture.git("status", "--porcelain"), "");
  assert.deepEqual(await remoteTags(fixture), ["refs/tags/v0.0.9"]);
});

test("a channel release fails with the push error when the tag push fails for another reason", async (t) => {
  const fixture = await channelFixture(t, {
    intercept: async (program, args) => {
      if (program === "git" && args[0] === "push" && args.at(-1) === "refs/tags/v0.1.0-next.1") throw new Error("Simulated push failure");
    },
  });
  await assert.rejects(release(new ReleaseWorkflow(fixture.config), fixture), /^Error: Simulated push failure$/u);
  assert.deepEqual(await remoteTags(fixture), ["refs/tags/v0.0.9"]);
  const custom = Object.create(new Git((program, args) => command(program, args, { cwd: fixture.cwd })));
  custom.channelVersion = undefined;
  await assert.rejects(preflight(new ReleaseWorkflow({ ...fixture.config, repository: custom }), fixture),
    /^Error: Prerelease channels require a repository that implements channelVersion and pushTag\.$/u);
});

test("channel preflight checks pushing the next build tag, not the branch, without changing anything", async (t) => {
  const fixture = await channelFixture(t);
  await fixture.git("tag", "v0.1.0-next.4", "HEAD~1");
  await fixture.git("push", "--quiet", "origin", "v0.1.0-next.4");
  const refs = async () => [await fixture.git("status", "--porcelain"), await fixture.git("show-ref"), await fixture.git("ls-remote", "origin")];
  const before = await refs();
  const report = await preflight(new ReleaseWorkflow(fixture.config),
    { cwd: fixture.cwd, run: fixture.run, env: fixture.env, log: () => {}, version: "next" });
  assert.deepEqual(await refs(), before);
  assert.deepEqual(report, {
    branch: "master", tag: "v0.1.0-next.5",
    checks: [
      "Verified checkout: clean for a next channel release from master",
      "Skipped npm Trusted Publishing: channel next doesn't send builds to npm",
      "Verified push access to tag v0.1.0-next.5 with git push --dry-run",
      "Skipped GitHub repository rules: not running on GitHub Actions",
    ],
  });
});

test("after a failed GitHub Release, preflight and a rerun reuse the pushed build tag", async (t) => {
  let outage = true;
  const fixture = await channelFixture(t, {
    intercept: async (program, args) => {
      if (program === "gh" && args[0] === "release" && outage) throw new Error("Simulated hosting outage");
    },
  });
  const workflow = new ReleaseWorkflow(fixture.config);
  await assert.rejects(release(workflow, fixture), /Simulated hosting outage/u);
  assert.deepEqual(await remoteTags(fixture), ["refs/tags/v0.0.9", "refs/tags/v0.1.0-next.1"]);
  const report = await preflight(workflow, { cwd: fixture.cwd, run: fixture.run, env: fixture.env, log: () => {}, version: "next" });
  assert.equal(report.tag, "v0.1.0-next.1");
  assert.ok(report.checks.includes("Skipped push access: reusing the pushed tag v0.1.0-next.1 built from this source"));
  outage = false;
  assert.equal((await release(workflow, fixture)).version, "0.1.0-next.1");
  assert.equal(fixture.calls.create.length, 1);
});

test("channel builds push the tag before npm publication, and a lost race publishes nothing", async (t) => {
  const fixture = await channelFixture(t);
  await release(new ReleaseWorkflow({ ...fixture.config, channels: { next: new Channel({ destinations: ["github", "npm"] }) } }), fixture);
  assert.ok(fixture.events.indexOf("git push") < fixture.events.indexOf("npm publish"));
  const raced = await channelFixture(t, {
    intercept: async (program, args, options, { remote }) => {
      if (program === "git" && args[0] === "push" && args.at(-1) === "refs/tags/v0.1.0-next.1") {
        await command("git", ["--git-dir", remote, "tag", "v0.1.0-next.1", "master~1"]);
      }
    },
  });
  await assert.rejects(release(new ReleaseWorkflow({ ...raced.config, channels: { next: new Channel({ destinations: ["github", "npm"] }) } }), raced),
    /appeared on the remote meanwhile/u);
  assert.deepEqual(raced.calls.publish, []);
});

test("channel builds come from each listed branch, each with its own dist-tag", async (t) => {
  const fixture = await channelFixture(t);
  const config = { ...fixture.config, branches: ["master", "1.x"], channels: { next: new Channel({ destinations: ["github", "npm"] }) } };
  await fixture.git("switch", "--quiet", "-c", "1.x");
  await writeFile(join(fixture.cwd, "index.js"), 'export const message = "A real packed consumer"; // patch\n');
  await fixture.git("commit", "--quiet", "-am", "Fix a bug");
  await fixture.git("push", "--quiet", "-u", "origin", "1.x");
  const patched = await fixture.commit();
  // A workflow run checks out the tested commit, and names its branch only in the event payload.
  await fixture.git("switch", "--quiet", "--detach");
  const event = join(fixture.directory, "event.json");
  await writeFile(event, JSON.stringify({ workflow_run: { head_branch: "1.x" } }));
  const provider = new GitHubExecutionProvider({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_run",
    GITHUB_EVENT_PATH: event, GITHUB_REF: "refs/heads/master" });
  assert.equal(provider.sourceBranch, "1.x");
  assert.throws(() => provider.validateReleaseBranch("master", { channel: "next" }), /Actions channel releases require/u);
  const result = await release(new ReleaseWorkflow(config), { ...fixture, provider });
  assert.equal(result.branch, "1.x");
  assert.equal(result.initialCommit, patched);
  assert.ok(fixture.calls.publish[0].includes("--tag=next-1.x"));
  await fixture.git("switch", "--quiet", "master");
  const main = await release(new ReleaseWorkflow(config), fixture);
  assert.equal(main.branch, "master");
  assert.ok(fixture.calls.publish[1].includes("--tag=next"));
});

test("channel builds refuse an unlisted branch when branches are listed", async (t) => {
  const fixture = await channelFixture(t);
  await fixture.git("switch", "--quiet", "-c", "feature");
  await assert.rejects(release(new ReleaseWorkflow({ ...fixture.config, branches: ["master", "1.x"] }), fixture),
    /^Error: Channel releases run from a listed release branch \(master, 1\.x\), or a detached commit on one\.$/u);
  assert.deepEqual(await remoteTags(fixture), ["refs/tags/v0.0.9"]);
});

test("channel builds refuse the default branch when the listed branches leave it out", async (t) => {
  const fixture = await channelFixture(t);
  const workflow = new ReleaseWorkflow({ ...fixture.config, branches: ["1.x"] });
  const refused = /^Error: Channel releases run from a listed release branch \(1\.x\), or a detached commit on one\.$/u;
  await assert.rejects(release(workflow, fixture), refused);
  await fixture.git("switch", "--quiet", "--detach");
  await assert.rejects(release(workflow, fixture), refused);
  assert.deepEqual(await remoteTags(fixture), ["refs/tags/v0.0.9"]);
  assert.deepEqual(fixture.calls.publish, []);

  await fixture.git("switch", "--quiet", "-c", "1.x");
  await writeFile(join(fixture.cwd, "index.js"), 'export const message = "A real packed consumer"; // patch\n');
  await fixture.git("commit", "--quiet", "-am", "Fix a bug");
  await fixture.git("push", "--quiet", "-u", "origin", "1.x");
  await fixture.git("switch", "--quiet", "--detach");
  const provider = new GitHubExecutionProvider({ GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/1.x" });
  const config = { ...workflow.config, channels: { next: new Channel({ destinations: ["github", "npm"] }) } };
  const result = await release(new ReleaseWorkflow(config), { ...fixture, provider });
  assert.equal(result.branch, "1.x");
  assert.ok(fixture.calls.publish[0].includes("--tag=next-1.x"));
});

test("a channel with keep deletes its oldest GitHub prereleases with their tags, never the new build or manual ones", async (t) => {
  assert.equal(new Channel({ keep: 2 }).keep, 2);
  assert.equal(new Channel().keep, undefined);
  for (const keep of [0, -1, 1.5, "2", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => new Channel({ keep }), /^Error: Channel keep must be a positive integer\.$/u);
  }
  assert.throws(() => new Channel({ destinations: ["npm"], keep: 2 }),
    /^Error: Channel keep applies to GitHub Releases; add github to destinations or omit keep\.$/u);
  const hosted = new Set();
  const deleted = [];
  const fixture = await channelFixture(t, {
    intercept: async (program, args) => {
      if (program === "gh" && args[0] === "api" && args[1] === "--paginate") {
        assert.deepEqual(args.slice(2), ["repos/npr-test/example/releases?per_page=100", "--jq", ".[] | select(.prerelease and (.draft | not)) | .tag_name"]);
        // gh prints one tag per line across pages; the jq filter already dropped drafts and stable releases.
        return [...hosted].join("\n") + "\n";
      }
      if (program === "gh" && args[0] === "release" && args[1] === "delete") {
        assert.deepEqual(args.slice(3), ["--repo", "npr-test/example", "--cleanup-tag", "--yes"]);
        deleted.push(args[2]);
        hosted.delete(args[2]);
        return "";
      }
      if (program === "gh" && args[0] === "release" && args[1] === "create") hosted.add(args[2]);
    },
  });
  // Builds are tagged on detached commits; v0.1.0-next.5 is a manual prerelease on the branch, which pruning keeps.
  const builds = ["v0.1.0-next.2", "v0.1.0-next.3", "v0.1.0-next.10", "v0.1.0-next.11", "v0.0.9-next.30", "v0.1.0-next-lts.1", "v0.1.0-beta.1"];
  for (const tag of builds) {
    const detached = (await fixture.git("commit-tree", "HEAD~1^{tree}", "-p", "HEAD~1", "-m", `Prepare release ${tag.slice(1)}`)).trim();
    await fixture.git("tag", tag, detached);
  }
  await fixture.git("tag", "v0.1.0-next.5", "HEAD~1");
  await fixture.git("push", "--quiet", "origin", ...builds, "v0.1.0-next.5");
  for (const tag of [...builds, "v0.1.0-next.5"]) hosted.add(tag);
  const git = new Git((program, args) => command(program, args, { cwd: fixture.cwd }), { channel: "next" });
  await git.initialize();
  assert.deepEqual((await git.channelBuilds("next")).sort(),
    ["0.0.9-next.30", "0.1.0-next.10", "0.1.0-next.11", "0.1.0-next.2", "0.1.0-next.3"]);
  const channels = { next: new Channel({ keep: 2 }), beta: new Channel() };
  const workflow = new ReleaseWorkflow({ ...fixture.config, channels });
  assert.ok(workflow.workflow.steps.includes("prune"));
  assert.equal(new ReleaseWorkflow({ ...fixture.config, channels: { next: new Channel() } }).workflow.steps.includes("prune"), false);
  const result = await release(workflow, fixture);
  // The new build sorts below next.11 and next.10, which are kept, and is never deleted itself.
  assert.equal(result.version, "0.1.0-next.12");
  assert.deepEqual(deleted, ["v0.1.0-next.10", "v0.1.0-next.3", "v0.1.0-next.2"]);
  assert.ok(hosted.has("v0.1.0-next.5") && hosted.has("v0.1.0-next-lts.1") && hosted.has("v0.1.0-beta.1"));
  // A rerun of the same build deletes nothing more, and neither does a build of another channel.
  deleted.length = 0;
  assert.equal((await release(workflow, fixture)).version, "0.1.0-next.12");
  await fixture.git("switch", "--quiet", "master");
  await release(workflow, { ...fixture, version: "beta" });
  assert.deepEqual(deleted, []);
});

test("channel keep needs a host that can prune and a repository that finds builds", async (t) => {
  const fixture = await channelFixture(t);
  const keep = { next: new Channel({ keep: 1 }) };
  assert.throws(() => new ReleaseWorkflow({ ...fixture.config, host: { create: async () => {} }, channels: keep }),
    /^Error: Channel next sets keep, which needs a release host that implements prune\.$/u);
  assert.throws(() => new ReleaseWorkflow({ ...fixture.config, repository: { initialize: async () => {} }, channels: keep }),
    /^Error: Channel next sets keep, which needs a repository that implements channelBuilds\.$/u);
  const { GitHubReleaseHost } = await import("../dist/index.js");
  const github = new GitHubReleaseHost(async () => { throw new Error("unexpected"); }, "npr-test/example");
  await assert.rejects(github.prune({ builds: [], keep: 0, current: "0.1.0-next.1" }), /keep must be a positive integer/u);
  // A failed delete fails the run after the build is released; a rerun prunes again.
  const failing = new GitHubReleaseHost(async (program, args) => {
    if (args[0] === "api") return "v0.1.0-next.2\nv0.1.0-next.1\n";
    throw new Error("Simulated delete failure");
  }, "npr-test/example");
  await assert.rejects(failing.prune({ builds: ["0.1.0-next.1", "0.1.0-next.2"], keep: 1, current: "0.1.0-next.2" }), /Simulated delete failure/u);
});
