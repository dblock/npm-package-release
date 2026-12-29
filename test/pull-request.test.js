import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { Channel, GitHubPullRequests, GitHubReleaseNotes, preflight, ReleaseWorkflow, SemanticReleaseWorkflow } from "../dist/index.js";
import { releaseMessage } from "../dist/branch-updates.js";
import { releaseFixture } from "./helpers/release-fixture.js";

const remoteRefs = async (fixture) => (await fixture.git("ls-remote", "origin")).split("\n").filter(Boolean).map((line) => line.split("\t"));
const remoteHead = async (fixture, branch) => (await remoteRefs(fixture)).find(([, ref]) => ref === `refs/heads/${branch}`)?.[0];
const versionOf = async (fixture, ref) => JSON.parse(await fixture.git("show", `${ref}:package.json`)).version;

/** A pull request host in memory that merges in the isolated remote, as GitHub does. */
function pullRequestHost() {
  const requests = [];
  return {
    requests,
    find: async (branch) => requests.filter((request) => request.branch === branch).toReversed(),
    open: async ({ branch, base, title, body }) => {
      const url = `https://github.com/npr-test/example/pull/${requests.length + 1}`;
      requests.push({ url, branch, base, title, body, state: "open" });
      return url;
    },
  };
}

async function pullRequestFixture(t, settings = {}) {
  const fixture = await releaseFixture(t, settings);
  delete fixture.config.next;
  const pullRequests = pullRequestHost();
  Object.assign(fixture.config, { branchUpdates: "pull-request", pullRequests, host: null });
  const release = (version, config = {}, options = {}) => new ReleaseWorkflow({ ...fixture.config, ...config }).run({ ...fixture, version, ...options });
  const merge = async (how, request = pullRequests.requests.at(-1)) => {
    await fixture.git("switch", "--quiet", "master");
    await fixture.git("pull", "--quiet", "--ff-only", "origin", "master");
    await fixture.git("fetch", "--quiet", "origin", request.branch);
    if (how === "merge") await fixture.git("merge", "--quiet", "--no-ff", "-m", `Merge pull request #1 from npr-test/${request.branch}`, "FETCH_HEAD");
    else if (how === "squash") {
      await fixture.git("merge", "--quiet", "--squash", "FETCH_HEAD");
      await fixture.git("commit", "--quiet", "-m", `${request.title} (#1)`);
    } else {
      // GitHub always writes new commits when it rebases.
      await fixture.git("-c", "user.name=Merger", "cherry-pick", "master..FETCH_HEAD");
    }
    await fixture.git("push", "--quiet", "origin", "master");
    Object.assign(request, { state: "merged", mergeCommit: await fixture.commit() });
  };
  return { ...fixture, pullRequests, release, merge };
}

async function change(fixture, message, edit = {}) {
  await fixture.git("switch", "--quiet", "master");
  await fixture.git("pull", "--quiet", "--ff-only", "origin", "master");
  for (const [path, text] of Object.entries(edit)) await writeFile(join(fixture.cwd, path), text);
  await fixture.git("add", ".");
  await fixture.git("commit", "--quiet", "--allow-empty", "-m", message);
  await fixture.git("push", "--quiet", "origin", "master");
  return fixture.commit();
}

const entry = async (fixture, text) => {
  await fixture.git("switch", "--quiet", "master");
  const changelog = await readFile(join(fixture.cwd, "CHANGELOG.md"), "utf8");
  return change(fixture, text, { "CHANGELOG.md": changelog.replace("- Your contribution here.", `- ${text}\n- Your contribution here.`) });
};

test("a release through a pull request pushes only its tag, and opens the pull request after verification", async (t) => {
  const fixture = await pullRequestFixture(t);
  const source = await fixture.commit();
  const order = [];
  const { open } = fixture.pullRequests;
  fixture.pullRequests.open = async (request) => { order.push("open", (await fixture.state()).verification); return open(request); };
  const result = await fixture.release("1.2.0");
  assert.deepEqual(order, ["open", "verified"]);
  assert.equal(result.verification, "verified");
  assert.equal(result.branchUpdates, "pull-request");
  assert.equal(result.pullRequest, "https://github.com/npr-test/example/pull/1");
  assert.equal((await fixture.state()).pullRequest, result.pullRequest);
  // The release branch does not move, and the pull request holds both commits.
  assert.equal(await remoteHead(fixture, "master"), source);
  assert.deepEqual((await remoteRefs(fixture)).map(([, ref]) => ref).filter((ref) => ref !== "HEAD"),
    ["refs/heads/master", "refs/heads/release/v1.2.0", "refs/tags/v1.2.0"]);
  const head = await remoteHead(fixture, "release/v1.2.0");
  assert.equal(head, result.nextCommit);
  assert.equal((await fixture.git("rev-parse", `${head}^`)).trim(), result.releaseCommit);
  assert.equal((await fixture.git("rev-parse", `${head}~2`)).trim(), source);
  assert.equal((await fixture.git("show", "-s", "--format=%B", "v1.2.0")).trim(), "Prepare release 1.2.0\n\nBranch-Updates: pull-request");
  assert.equal(await versionOf(fixture, "v1.2.0"), "1.2.0");
  assert.equal(await versionOf(fixture, head), "1.2.1");
  const [request] = fixture.pullRequests.requests;
  assert.equal(request.title, "Release 1.2.0");
  assert.equal(request.base, "master");
  assert.equal(request.body, [
    "This pull request brings release 1.2.0 to `master`. The release is already published.", "",
    `- ${result.releaseCommit} is the release commit, tagged \`v1.2.0\`.`,
    `- ${head} prepares 1.2.1 development.`, "",
    "Merge it before the next release. Any merge method works.", "",
  ].join("\n"));
  assert.equal(await fixture.git("status", "--porcelain"), "");
});

test("the next release waits until the pull request of the last one is merged", async (t) => {
  const fixture = await pullRequestFixture(t);
  await fixture.release("1.2.0");
  const [request] = fixture.pullRequests.requests;
  const url = "https://github.com/npr-test/example/pull/1";
  const later = await change(fixture, "Fix a bug");
  const stopped = async (message, version = "1.3.0") => {
    await assert.rejects(fixture.release(version), (error) => { assert.equal(error.message, message); return true; });
    assert.equal(await fixture.commit(), later);
    assert.equal(await fixture.git("status", "--porcelain"), "");
  };
  await stopped(`The pull request of the last release 1.2.0 is still open: ${url}. Merge it before the next release.`);
  // Without a version, the branch still names the one before the release.
  await stopped(`The pull request of the last release 1.2.0 is still open: ${url}. Merge it before the next release.`, undefined);
  request.state = "closed";
  await stopped(`The pull request of the last release 1.2.0 was closed without merging: ${url}. Reopen and merge it, or merge the tag v1.2.0 into master, before the next release.`);
  Object.assign(request, { state: "open", base: "other" });
  await stopped(`The pull request of the last release 1.2.0 does not go to master: ${url}. Change its base to master and merge it, or merge the tag v1.2.0 into master, before the next release.`);
  request.state = "merged";
  await stopped(`The pull request of the last release 1.2.0 does not go to master: ${url}. Merge the tag v1.2.0 into master, before the next release.`);
  fixture.pullRequests.requests.length = 0;
  await stopped("The last release 1.2.0 has no pull request from release/v1.2.0 into master. Release 1.2.0 again to open it, and merge it before the next release.");
  // A merge of the tag needs no pull request.
  await fixture.git("merge", "--quiet", "--no-ff", "-m", "Bring the release back", "v1.2.0");
  await fixture.git("push", "--quiet", "origin", "master");
  assert.equal((await fixture.release("1.3.0", { changelog: null })).version, "1.3.0");
});

for (const how of ["merge", "squash", "rebase"]) {
  test(`a release follows one whose pull request was merged with ${how}`, async (t) => {
    const fixture = await pullRequestFixture(t);
    await fixture.release("1.2.0");
    await fixture.merge(how);
    await entry(fixture, "Fix a bug");
    await assert.rejects(fixture.release("1.1.0"), /^Error: Version 1\.1\.0 is not higher than 1\.2\.0, which is released on this branch\.$/u);
    const next = await fixture.release();
    assert.equal(next.version, "1.2.1");
    const notes = await readFile(join(fixture.artifactDirectory, "release-notes.md"), "utf8");
    assert.match(notes, /Fix a bug/u);
    assert.doesNotMatch(notes, /Ship release tooling/u);
    assert.equal(fixture.pullRequests.requests.length, 2);
    // The setting may change once the pull request is merged.
    await fixture.merge(how);
    await entry(fixture, "Fix another");
    assert.equal((await fixture.release(undefined, { branchUpdates: "push" })).version, "1.2.2");
    assert.equal(await versionOf(fixture, await remoteHead(fixture, "master")), "1.2.3");
  });
}

for (const how of ["merge", "squash", "rebase"]) {
  test(`a pull request merged with ${how} still counts after the branch is renamed`, async (t) => {
    const fixture = await pullRequestFixture(t);
    await fixture.release("1.2.0");
    await fixture.merge(how);
    await entry(fixture, "Fix a bug");
    await fixture.git("switch", "--quiet", "-c", "main");
    await fixture.git("push", "--quiet", "origin", "main");
    await fixture.git("--git-dir", (await fixture.git("remote", "get-url", "origin")).trim(), "symbolic-ref", "HEAD", "refs/heads/main");
    await fixture.git("push", "--quiet", "origin", ":refs/heads/master");
    await fixture.git("remote", "set-head", "origin", "main");
    assert.equal(fixture.pullRequests.requests[0].base, "master");
    assert.equal((await fixture.release()).version, "1.2.1");
    assert.equal(fixture.pullRequests.requests[1].base, "main");
  });
}

test("a pull request merged into another branch does not count", async (t) => {
  const fixture = await pullRequestFixture(t);
  await fixture.release("1.2.0");
  const [request] = fixture.pullRequests.requests;
  await fixture.git("switch", "--quiet", "-c", "other", "master");
  await fixture.git("fetch", "--quiet", "origin", request.branch);
  await fixture.git("merge", "--quiet", "--squash", "FETCH_HEAD");
  await fixture.git("commit", "--quiet", "-m", "Release 1.2.0 (#1)");
  Object.assign(request, { base: "other", state: "merged", mergeCommit: await fixture.commit() });
  await fixture.git("switch", "--quiet", "master");
  await assert.rejects(fixture.release("1.3.0"), /^Error: The pull request of the last release 1\.2\.0 does not go to master: /u);
  // A commit that this checkout has never seen is not an error either.
  request.mergeCommit = "a".repeat(40);
  await assert.rejects(fixture.release("1.3.0"), /^Error: The pull request of the last release 1\.2\.0 does not go to master: /u);
});

test("a rerun opens the pull request that is missing, and leaves an existing one alone", async (t) => {
  const fixture = await pullRequestFixture(t);
  const { open } = fixture.pullRequests;
  fixture.pullRequests.open = async () => { throw new Error("GitHub refused the pull request."); };
  const statuses = [];
  await assert.rejects(fixture.release("1.2.0", { hooks: { onFailure: ({ status }) => { statuses.push(status); } } }).catch((error) => {
    if (/hooks|onFailure/u.test(error.message)) return fixture.release("1.2.0");
    throw error;
  }), /^Error: Release 1\.2\.0 is published, but its pull request could not be opened: GitHub refused the pull request\. Run the release of this version again to open it\.$/u);
  const head = await remoteHead(fixture, "release/v1.2.0");
  assert.equal(fixture.published.length, 1);
  // The branch moves on, and the rerun of the version starts from a later commit.
  const later = await entry(fixture, "Fix a bug");
  fixture.pullRequests.open = open;
  fixture.events.length = 0;
  const result = await fixture.release("1.2.0");
  assert.equal(result.pullRequest, "https://github.com/npr-test/example/pull/1");
  assert.equal(result.nextCommit, head);
  assert.equal(await remoteHead(fixture, "release/v1.2.0"), head);
  assert.equal(await remoteHead(fixture, "master"), later);
  assert.equal(fixture.published.length, 1);
  // The entry can merge into the released section without a conflict.
  const [request] = fixture.pullRequests.requests;
  assert.ok(request.body.endsWith("\n\n> [!WARNING]\n> `CHANGELOG.md` changed on `master` after the source commit of this release. " +
    "An entry that was added since then can merge into the 1.2.0 section without a conflict. Move such an entry to the unreleased section before merging.\n"));
  assert.ok(fixture.events.some((event) => event.startsWith("[npr] warning: CHANGELOG.md changed on master")));
  for (const state of ["open", "closed", "merged"]) {
    request.state = state;
    await fixture.git("switch", "--quiet", "master");
    assert.equal((await fixture.release("1.2.0")).pullRequest, request.url);
  }
  assert.equal(fixture.pullRequests.requests.length, 1);
});

test("a rerun reuses the branch of its pull request, creates a missing one, and never moves another", async (t) => {
  const fixture = await pullRequestFixture(t);
  const source = await fixture.commit();
  const first = await fixture.release("1.2.0");
  const fresh = async () => {
    fixture.pullRequests.requests.length = 0;
    await fixture.git("switch", "--quiet", "--detach", source);
  };
  await fresh();
  await fixture.git("push", "--quiet", "origin", "--delete", "release/v1.2.0");
  const again = await fixture.release("1.2.0");
  const head = await remoteHead(fixture, "release/v1.2.0");
  assert.equal(head, again.nextCommit);
  assert.equal(again.releaseCommit, first.releaseCommit);
  await fresh();
  assert.equal((await fixture.release("1.2.0")).nextCommit, head);
  // A branch with only the release commit gets the next version commit.
  await fixture.git("push", "--quiet", "origin", "--delete", "release/v1.2.0");
  await fixture.git("push", "--quiet", "origin", `${first.releaseCommit}:refs/heads/release/v1.2.0`);
  await fresh();
  const extended = await fixture.release("1.2.0");
  assert.equal(await remoteHead(fixture, "release/v1.2.0"), extended.nextCommit);
  assert.equal((await fixture.git("rev-parse", `${extended.nextCommit}^`)).trim(), first.releaseCommit);
  // A rerun from the tag describes the release from its source.
  fixture.pullRequests.requests.length = 0;
  await fixture.git("switch", "--quiet", "--detach", "v1.2.0");
  await fixture.release("1.2.0");
  assert.ok(fixture.pullRequests.requests[0].body.includes(`- ${first.releaseCommit} is the release commit, tagged`));
  // Somebody else's commit on the branch is not replaced.
  await fixture.git("switch", "--quiet", "--detach", extended.nextCommit);
  await fixture.git("commit", "--quiet", "--allow-empty", "-m", "Resolve a conflict");
  const foreign = await fixture.commit();
  await fixture.git("push", "--quiet", "origin", "HEAD:refs/heads/release/v1.2.0");
  await fresh();
  await assert.rejects(fixture.release("1.2.0"), /The branch release\/v1\.2\.0 has commits that this release did not make; delete it, and run the release again to open its pull request\./u);
  assert.equal(await remoteHead(fixture, "release/v1.2.0"), foreign);
});

test("a release without a commit to bring back opens no pull request", async (t) => {
  const fixture = await pullRequestFixture(t);
  await change(fixture, "Date the changelog", { "CHANGELOG.md": "# Changelog\n\n## 0.1.0 (2026/01/02)\n\n- Ship release tooling.\n" });
  const source = await fixture.commit();
  const result = await fixture.release("0.1.0", { development: null, changelog: null });
  assert.equal(result.releaseCommit, source);
  assert.equal(result.pullRequest, undefined);
  assert.equal(fixture.pullRequests.requests.length, 0);
  assert.equal(await remoteHead(fixture, "release/v0.1.0"), undefined);
  // Without a next development version, the release commit alone comes back.
  await change(fixture, "Fix a bug");
  const second = await fixture.release("0.2.0", { development: null, changelog: null });
  assert.equal(await remoteHead(fixture, "release/v0.2.0"), second.releaseCommit);
  assert.doesNotMatch(fixture.pullRequests.requests[0].body, /development/u);
});

test("the branch may move after the source is captured, and a new release starts from its latest commit", async (t) => {
  let moved = false;
  const fixture = await pullRequestFixture(t, { intercept: async (program, args, options, { cwd, git }) => {
    if (program !== "npm" || args[0] !== "pack" || moved) return undefined;
    moved = true;
    const tree = (await git("rev-parse", "origin/master^{tree}")).trim();
    const commit = (await git("commit-tree", tree, "-p", "origin/master", "-m", "Meanwhile")).trim();
    await git("-C", cwd, "push", "--quiet", "origin", `${commit}:refs/heads/master`);
    return undefined;
  } });
  const source = await fixture.commit();
  assert.equal((await fixture.release("1.2.0")).initialCommit, source);
  assert.ok(moved);
  await fixture.merge("squash");
  const behind = await entry(fixture, "Fix a bug");
  await change(fixture, "Fix another");
  await fixture.git("switch", "--quiet", "--detach", behind);
  await assert.rejects(fixture.release("1.3.0"), /^Error: Release 1\.3\.0 must start from the latest commit of master; update the checkout, or start a new run\.$/u);
  // A later attempt of the same run started from the latest commit then.
  assert.equal((await fixture.release("1.3.0", {}, { env: { ...fixture.env, GITHUB_RUN_ATTEMPT: "2" } })).initialCommit, behind);
});

test("a rerun from a detached commit goes to the maintenance branch it came from", async (t) => {
  const fixture = await pullRequestFixture(t);
  Object.assign(fixture.config, { branches: ["master", "1-stable", "missing"], changelog: null });
  const shared = await fixture.commit();
  await fixture.git("switch", "--quiet", "-c", "1-stable");
  await fixture.git("commit", "--quiet", "--allow-empty", "-m", "Fix the old line");
  await fixture.git("push", "--quiet", "origin", "1-stable");
  const first = await fixture.release("1.2.0");
  assert.equal(fixture.pullRequests.requests[0].base, "1-stable");
  // The release left the checkout detached, at a commit that is on no branch.
  for (const commit of ["HEAD", first.initialCommit, "v1.2.0"]) {
    fixture.pullRequests.requests.length = 0;
    await fixture.git("switch", "--quiet", "--detach", commit);
    const again = await fixture.release("1.2.0");
    assert.equal(again.branch, "1-stable");
    assert.equal(fixture.pullRequests.requests[0].base, "1-stable");
  }
  await fixture.git("switch", "--quiet", "--detach", shared);
  await assert.rejects(fixture.release("1.3.0"), (error) => {
    assert.equal(error.message, `The detached commit ${shared} is on more than one release branch (master, 1-stable); check out the branch to release.`);
    return true;
  });
});

test("a channel build stops only while the pull request is open", async (t) => {
  const fixture = await pullRequestFixture(t);
  fixture.config.channels = { next: new Channel({ destinations: ["npm"] }) };
  const build = await fixture.release("next");
  assert.equal(build.pullRequest, undefined);
  assert.equal(await remoteHead(fixture, `release/v${build.version}`), undefined);
  await fixture.git("switch", "--quiet", "master");
  await fixture.release("1.2.0");
  await fixture.git("switch", "--quiet", "master");
  // The build of this commit exists, so its rerun waits for nothing.
  assert.equal((await fixture.release("next")).version, build.version);
  await change(fixture, "Fix a bug");
  await assert.rejects(fixture.release("next"), /^Error: The pull request of the last release 1\.2\.0 is still open: https:\/\/github\.com\/npr-test\/example\/pull\/1\. Merge it before the next prerelease channel build\.$/u);
  await fixture.merge("squash");
  assert.equal((await fixture.release("next")).version, "1.2.1-next.1");
});

test("a semantic release leaves out the commits of release pull requests, and finishes its own release", async (t) => {
  const fixture = await pullRequestFixture(t);
  delete fixture.config.changelog;
  const run = (version) => new SemanticReleaseWorkflow(fixture.config).run({ ...fixture, version });
  await change(fixture, "feat: add a feature");
  const source = await fixture.commit();
  const first = await run();
  assert.equal(first.version, "1.0.0");
  await fixture.git("switch", "--quiet", "--detach", source);
  assert.equal((await run()).releaseCommit, first.releaseCommit);
  await change(fixture, "docs: explain");
  // A given version is finished from its own source.
  assert.equal((await run("1.0.0")).releaseCommit, first.releaseCommit);
  // The checkout is checked before it moves.
  await fixture.git("switch", "--quiet", "-c", "topic", "master");
  await assert.rejects(run("1.0.0"), /Pull request releases run from the default branch/u);
  assert.equal((await fixture.git("branch", "--show-current")).trim(), "topic");
  await fixture.merge("squash");
  await assert.rejects(run(), /Nothing to release/u);
  await change(fixture, "fix: a bug");
  assert.equal((await run()).version, "1.0.1");
  assert.doesNotMatch(await readFile(join(fixture.artifactDirectory, "release-notes.md"), "utf8"), /Release 1\.0\.0|add a feature/u);
});

test("messages of release commits are recognized in every way a pull request merges", () => {
  for (const message of [
    "Prepare release 1.2.0\n\nBranch-Updates: pull-request", "Prepare release 1.2.0 (#4)", "Prepare next development iteration, 1.2.1",
    "Release 1.2.0", "Release 1.2.0-rc.1 (#12)\n\n* Prepare release 1.2.0-rc.1", "Merge pull request #7 from npr-test/release/v1.2.0\n\nRelease 1.2.0",
  ]) assert.equal(releaseMessage(message), true, message);
  for (const message of ["Release 1.2.0 of the parser", "fix: Release 1.2.0", "Prepare release", "Merge pull request #7 from npr-test/release/next", 'Revert "Release 1.2.0"']) {
    assert.equal(releaseMessage(message), false, message);
  }
});

test("generated notes leave out release pull requests", async () => {
  const sha = "a".repeat(40);
  const notes = async (body) => new GitHubReleaseNotes({ repository: "npr-test/example" }).generate({
    cwd: ".", commit: sha, version: "1.3.0", remote: "origin",
    run: async (program, args) => program === "gh" ? `HTTP/2.0 200 OK\n\n${JSON.stringify({ body })}` : args.includes("--is-shallow-repository") ? "false" : "",
  });
  const url = "https://github.com/npr-test/example";
  assert.equal(await notes([
    "## What's Changed", "### Other Changes", `* Release 1.2.0 by @github-actions[bot] in ${url}/pull/4`, "### Fixes", `* Fix a bug by @dblock in ${url}/pull/5`, "",
    "## New Contributors", `* @github-actions[bot] made their first contribution in ${url}/pull/4`, "", `**Full Changelog**: ${url}/compare/v1.2.0...v1.3.0`,
  ].join("\n")), [
    "## What's Changed", "### Fixes", `* Fix a bug by @dblock in ${url}/pull/5`, "", `**Full Changelog**: ${url}/compare/v1.2.0...v1.3.0`,
  ].join("\n"));
  const kept = `## What's Changed\n* Release 1.2.0 of the parser by @dblock in ${url}/pull/6`;
  assert.equal(await notes(kept), kept);
  await assert.rejects(notes(`## What's Changed\n* Release 1.2.0 by @github-actions[bot] in ${url}/pull/4`), /GitHub generated empty release notes\./u);
});

test("GitHub pull requests count only from the same repository, and a refusal names the setting", async () => {
  const calls = [];
  let answer = [];
  const host = new GitHubPullRequests(async (program, args) => {
    calls.push([program, ...args]);
    if (answer instanceof Error) throw answer;
    return JSON.stringify(answer);
  }, "npr-test/example");
  const request = (number, more) => ({
    html_url: `https://github.com/npr-test/example/pull/${number}`, state: "closed", merged_at: null, base: { ref: "master" },
    head: { ref: "release/v1.2.0", repo: { full_name: "NPR-Test/Example" } }, ...more,
  });
  answer = [
    request(5, { state: "open", merge_commit_sha: "a".repeat(40) }), request(4, { merged_at: "2026-01-02T00:00:00Z", merge_commit_sha: "b".repeat(40) }), request(3),
    request(2, { head: { ref: "release/v1.2.0", repo: { full_name: "npr-test/fork" } } }), request(1, { head: { ref: "release/v1.2.0", repo: null } }),
  ];
  assert.deepEqual((await host.find("release/v1.2.0")).map(({ url, state, base, mergeCommit }) => [url.split("/").at(-1), state, base, mergeCommit]),
    [["5", "open", "master", undefined], ["4", "merged", "master", "b".repeat(40)], ["3", "closed", "master", undefined]]);
  assert.equal(calls[0].at(-1), "repos/npr-test/example/pulls?state=all&head=npr-test%3Arelease%2Fv1.2.0&sort=created&direction=desc&per_page=100");
  answer = request(6);
  assert.equal(await host.open({ branch: "release/v1.2.0", base: "master", title: "Release 1.2.0", body: "Text." }), "https://github.com/npr-test/example/pull/6");
  assert.deepEqual(calls.at(-1).slice(-11), ["--method", "POST", "repos/npr-test/example/pulls", "-f", "title=Release 1.2.0", "-f", "head=release/v1.2.0", "-f", "base=master", "-f", "body=Text."]);
  const refused = host.open.bind(host, { branch: "release/v1.2.0", base: "master", title: "", body: "" });
  answer = new Error("GitHub Actions is not permitted to create or approve pull requests.");
  await assert.rejects(refused(), /^Error: GitHub refused the pull request\. Allow GitHub Actions to create pull requests in the Actions settings of the repository\.$/u);
  answer = Object.assign(new Error("HTTP 403"), { stdout: '{"message":"Resource not accessible by integration"}' });
  await assert.rejects(refused(), /^Error: GitHub refused the pull request\. Grant pull-requests: write to the release job\.$/u);
  answer = new Error("HTTP 500");
  await assert.rejects(refused(), /^Error: HTTP 500$/u);
  answer = {};
  await assert.rejects(host.find("release/v1.2.0"), /Invalid GitHub pull request response\./u);
  await assert.rejects(refused(), /Invalid GitHub pull request response\./u);
  assert.throws(() => new GitHubPullRequests(async () => "", "example"), /Configure a GitHub owner\/repository\./u);
});

test("branchUpdates pull-request needs a GitHub repository and a repository that pushes the branch", async (t) => {
  const fixture = await pullRequestFixture(t, { manifest: { repository: undefined } });
  await assert.rejects(fixture.release("1.2.0", { pullRequests: undefined }), /^Error: branchUpdates: "pull-request" needs a GitHub repository; set an HTTPS GitHub repository URL in package\.json, or configure pullRequests\.$/u);
  await assert.rejects(fixture.release("1.2.0", { repository: { branchUpdates: "pull-request", pushTag: async () => {}, initialize: async () => {} } }),
    /^Error: branchUpdates: "pull-request" requires a repository with the same branchUpdates that implements pushTag and pushReleaseBranch\.$/u);
  assert.throws(() => new ReleaseWorkflow({ branchUpdates: "merge" }), /^Error: branchUpdates must be "push", "pull-request", or "none"\.$/u);
});

const api = "repos/npr-test/example";
/** Preflight on GitHub Actions, with a GitHub API that answers from `responses`. */
async function preflightFixture(t, responses = {}) {
  const answers = {
    [`${api}/rules/branches/release/v1.2.0?per_page=100`]: [], [`${api}/rulesets?includes_parents=true&targets=tag&per_page=100`]: [],
    [`${api}/actions/permissions/workflow`]: { can_approve_pull_request_reviews: true }, ...responses,
  };
  const fixture = await pullRequestFixture(t, { intercept: async (program, args) => {
    if (program !== "gh" || args[0] !== "api") return undefined;
    if (!answers[args.at(-1)]) throw new Error(`Unexpected GitHub API request: ${args.at(-1)}`);
    return JSON.stringify(answers[args.at(-1)]);
  } });
  Object.assign(fixture.config, { publisher: null, verifier: null, host: { create: async () => ({ url: "https://example.test/release" }) } });
  const env = { ...fixture.env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/master", GITHUB_REPOSITORY: "npr-test/example", NPR_DEFAULT_BRANCH: "master" };
  const options = (version, more = {}) => ({ ...fixture, version, env: { ...env, ...more } });
  const check = async (version = "1.2.0", more = {}) => {
    const before = await remoteRefs(fixture);
    const { checks } = await preflight(new ReleaseWorkflow(fixture.config), options(version, more));
    assert.deepEqual(await remoteRefs(fixture), before);
    return checks;
  };
  return { ...fixture, answers, check, options };
}

test("preflight checks everything that a release through a pull request needs", async (t) => {
  const fixture = await preflightFixture(t);
  assert.deepEqual(await fixture.check(), [
    "Verified checkout: clean on release branch master",
    "Verified no pull request of an earlier release waits for its merge",
    "Verified version: 1.2.0 can be released from this commit of master",
    "Skipped npm Trusted Publishing: the release has no registry",
    "Verified push access to tag v1.2.0 with git push --dry-run",
    "Skipped push access to master: the release updates it through a pull request",
    "Verified push access to release/v1.2.0 with git push --dry-run",
    "Verified GitHub rules allow pushing tag v1.2.0",
    "Verified GitHub rules allow creating branch release/v1.2.0",
    "Verified GitHub Actions may create pull requests",
  ]);
  delete fixture.answers[`${api}/actions/permissions/workflow`];
  assert.equal((await fixture.check()).at(-1), "Warning: the token cannot read whether GitHub Actions may create pull requests. Allow it in the Actions settings of the repository, " +
    'or the pull request fails after publication. Or set branchUpdates: "none" to release without a pull request');
  fixture.answers[`${api}/actions/permissions/workflow`] = { can_approve_pull_request_reviews: false };
  await assert.rejects(fixture.check(), /^Error: GitHub Actions may not create pull requests in this repository\. Allow it in the Actions settings of the repository\. Or set branchUpdates: "none" to release without a pull request\.$/u);
});

test("preflight names the rules and the branch that leave no room for the release pull request", async (t) => {
  const fixture = await preflightFixture(t, {
    [`${api}/rules/branches/release/v1.2.0?per_page=100`]: [
      { type: "pull_request", ruleset_id: 7 }, { type: "creation", ruleset_id: 7 }, { type: "required_status_checks", ruleset_id: 8, parameters: { do_not_enforce_on_create: true } },
    ],
    [`${api}/rulesets/7?includes_parents=true`]: { id: 7, name: "All branches", current_user_can_bypass: "never" },
  });
  await assert.rejects(fixture.check(), /^Error: GitHub rules would reject the branch of the release pull request: branch release\/v1\.2\.0: ruleset "All branches" requires creation\. Or set branchUpdates: "none" to release without a pull request\.$/u);
  await fixture.git("push", "--quiet", "origin", "HEAD:refs/heads/release");
  await assert.rejects(fixture.check(), /^Error: The branch release leaves no room for the branch release\/v1\.2\.0 of the release pull request; rename or delete it\.$/u);
});

test("preflight stops for a waiting pull request, and passes a rerun of the release that opened it", async (t) => {
  const fixture = await preflightFixture(t);
  const source = await fixture.commit();
  await fixture.release("1.2.0");
  await fixture.git("switch", "--quiet", "--detach", source);
  const rerun = await fixture.check();
  assert.ok(rerun.includes("Verified version: 1.2.0 can be released from this commit of master"));
  assert.ok(rerun.includes("Skipped push access: reusing the pushed tag v1.2.0 of this release"));
  assert.ok(!rerun.some((line) => line.includes("waits for its merge")));
  await change(fixture, "Fix a bug");
  assert.ok((await fixture.check()).includes(`Skipped version: finishing the release 1.2.0 made from ${source}`));
  await assert.rejects(fixture.check("1.3.0"), /is still open: .* Merge it before the next release\./u);
});

test("preflight passes a semantic release that a given version finishes", async (t) => {
  const fixture = await preflightFixture(t, { [`${api}/rules/branches/release/v0.0.0-preflight?per_page=100`]: [] });
  delete fixture.config.changelog;
  const semantic = new SemanticReleaseWorkflow(fixture.config);
  const source = await change(fixture, "feat: add a feature");
  await semantic.run({ ...fixture });
  await change(fixture, "docs: explain");
  const report = await semantic.preflight(fixture.options("1.0.0"));
  assert.ok(report.checks.includes(`Skipped version: finishing the release 1.0.0 made from ${source}`));
  await assert.rejects(semantic.preflight(fixture.options()), /The pull request of the last release 1\.0\.0 is still open/u);
});

test("Actions gets the URL of the pull request as an output and in the summary", async (t) => {
  const fixture = await pullRequestFixture(t);
  const env = { ...fixture.env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/master", GITHUB_REPOSITORY: "npr-test/example",
    NPR_DEFAULT_BRANCH: "master", GITHUB_SHA: await fixture.commit(), GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1", RUNNER_TEMP: fixture.directory,
    GITHUB_ENV: join(fixture.directory, "env"), GITHUB_OUTPUT: join(fixture.directory, "output"), GITHUB_STEP_SUMMARY: join(fixture.directory, "summary") };
  await fixture.release("1.2.0", {}, { env });
  assert.equal(await readFile(env.GITHUB_OUTPUT, "utf8"), "pull-request=https://github.com/npr-test/example/pull/1\n");
  assert.match(await readFile(env.GITHUB_STEP_SUMMARY, "utf8"), /https:\/\/github\.com\/npr-test\/example\/pull\/1/u);
});
