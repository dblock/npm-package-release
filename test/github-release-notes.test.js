import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  prepare, release, Git, GitHubReleaseNotes, InitializeRelease, InitializeSemanticRelease, IntrideaChangelog, ReleaseWorkflow, SemanticReleaseWorkflow,
} from "../dist/index.js";
import { command } from "../dist/command.js";
import { releaseFixture } from "./helpers/release-fixture.js";

const notes = "## What's Changed\n\n* Support isolated sessions by @dev in https://github.com/npr-test/example/pull/42\n\n" +
  "**Full Changelog**: https://github.com/npr-test/example/compare/v0.1.0...v0.2.0\n";
const generateNotes = "repos/npr-test/example/releases/generate-notes";
const notesRequest = (args) => args.some((arg) => arg.endsWith("/releases/generate-notes"));

// Answer GitHub's generate-notes API with `api.body`, recording each request's fields.
function notesApi(api = { body: notes, requests: [] }) {
  return Object.assign(api, {
    intercept: async (program, args) => {
      if (program !== "gh" || !notesRequest(args)) {
        if (program === "gh" && args[0] === "release" && args[1] === "create") {
          if (api.hostFailure) {
            api.hostFailure = false;
            throw new Error("Simulated hosting outage");
          }
          api.hosted = await readFile(args[args.indexOf("--notes-file") + 1], "utf8");
        }
        return undefined;
      }
      const fields = Object.fromEntries(args.flatMap((arg, index) => args[index - 1] === "-f" ? [arg.split("=")] : []));
      api.requests.push({ args, fields });
      if (api.failure) throw Object.assign(new Error("gh: Forbidden (HTTP 403)"), { code: 1 });
      return api.response ?? `HTTP/2.0 200 OK\nContent-Type: application/json\n\n${JSON.stringify({ body: api.body })}`;
    },
  });
}

// Run the commands as GitHub Actions does, exporting captured inputs from preparation to publication.
async function actionsInvocation(fixture) {
  Object.assign(fixture.env, { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/master" });
  return async () => {
    for (const line of (await readFile(fixture.env.GITHUB_ENV, "utf8")).trim().split("\n")) {
      const equals = line.indexOf("=");
      fixture.env[line.slice(0, equals)] = line.slice(equals + 1);
    }
  };
}

test("GitHubReleaseNotes rejects handwritten templates, files, and semantic releases", async () => {
  assert.throws(() => new GitHubReleaseNotes({ placeholder: "- Your contribution here." }), /handwritten changelog templates/u);
  assert.throws(() => new GitHubReleaseNotes({ sections: ["Added"] }), /handwritten changelog templates/u);
  assert.throws(() => new GitHubReleaseNotes("CHANGELOG.md"), /never reads or writes a changelog file/u);
  assert.throws(() => new GitHubReleaseNotes({ path: "CHANGELOG.md" }), /Unsupported GitHubReleaseNotes option: path/u);
  assert.throws(() => new GitHubReleaseNotes({ repository: "not a repository" }), /GitHub owner\/repository/u);
  for (const options of [null, ["owner/repository"]]) {
    assert.throws(() => new GitHubReleaseNotes(options), /Expected GitHubReleaseNotes options/u);
  }
  await assert.rejects(new GitHubReleaseNotes().release({ version: "0.2.0", date: "2026-12-17" }), /were not generated/u);
  await assert.rejects(new GitHubReleaseNotes().release({
    version: "0.2.0", date: "2026-12-17", notes: "**Full Changelog**: https://github.com/npr-test/example/commits/v0.2.0",
  }), /were not generated/u);
  assert.equal(await new GitHubReleaseNotes().release({ version: "0.2.0", date: "2026-12-17", notes }), notes);
  assert.equal(new GitHubReleaseNotes({ repository: "owner/repository" }).repository, "owner/repository");
  assert.ok(Object.isFrozen(new GitHubReleaseNotes()));
  assert.ok(new ReleaseWorkflow({ changelog: new GitHubReleaseNotes() }));
  assert.throws(() => new SemanticReleaseWorkflow({ changelog: new GitHubReleaseNotes() }),
    /SemanticReleaseWorkflow does not support changelogs that generate notes/u);
  await assert.rejects(new InitializeSemanticRelease({ changelog: new GitHubReleaseNotes() }).run({}),
    /SemanticReleaseWorkflow does not support changelogs that generate notes/u);
  await assert.rejects(new InitializeRelease({ changelog: { generate: "notes", release: async () => "", next: async () => {} } }).run({}),
    /Changelog generate must be a function/u);
});

test("GitHubReleaseNotes binds the request to the captured source and highest reachable stable tag", async (t) => {
  const fixture = await releaseFixture(t);
  const api = notesApi();
  // Only Git runs for real; any other GitHub request fails instead of reaching GitHub.
  const run = async (program, args, options) => {
    const intercepted = await api.intercept(program, args, options);
    if (intercepted !== undefined) return intercepted;
    assert.equal(program, "git");
    return command(program, args, { cwd: fixture.cwd, ...options });
  };
  const source = await fixture.commit();
  const generator = new GitHubReleaseNotes();
  const generate = () => generator.generate({ cwd: fixture.cwd, commit: source, version: "0.2.0", run });
  assert.equal(await generate(), notes);
  assert.deepEqual(api.requests[0].args.slice(0, 5), ["api", "--include", "--method", "POST", generateNotes]);
  assert.deepEqual(api.requests[0].fields, { tag_name: "v0.2.0", target_commitish: source });

  await fixture.git("tag", "v0.0.1");
  await fixture.git("tag", "v0.1.0", "HEAD");
  await fixture.git("tag", "v0.1.1-beta.1");
  await fixture.git("tag", "v0.2.0");
  await fixture.git("switch", "-c", "unreachable");
  await fixture.git("commit", "--allow-empty", "-m", "Unreachable release");
  await fixture.git("tag", "v0.1.5");
  await fixture.git("switch", "master");
  await generate();
  assert.deepEqual(api.requests[1].fields, { tag_name: "v0.2.0", target_commitish: source, previous_tag_name: "v0.1.0" });
  await new GitHubReleaseNotes({ repository: "owner/other" }).generate({ cwd: fixture.cwd, commit: source, version: "0.2.0", run });
  assert.ok(api.requests[2].args.includes("repos/owner/other/releases/generate-notes"));

  for (const body of [
    "",
    "## What's Changed\n\n<!-- Empty. -->\n",
    "\n\n**Full Changelog**: https://github.com/npr-test/example/compare/v0.1.0...v0.2.0",
    "## What's Changed\n\n\n**Full Changelog**: https://github.com/npr-test/example/commits/v0.2.0\r\n",
  ]) {
    api.body = body;
    await assert.rejects(generate(), /GitHub generated empty release notes/u);
  }
  api.response = "HTTP/2.0 200 OK\n\n{}";
  await assert.rejects(generate(), /Invalid GitHub release notes response/u);
  api.response = "HTTP/2.0 404 Not Found\n\n{}";
  await assert.rejects(generate(), /Invalid GitHub release notes response/u);
  api.response = undefined;
  api.failure = true;
  await assert.rejects(generate(), /Forbidden/u);
  await assert.rejects(generator.generate({ cwd: fixture.cwd, commit: "HEAD", version: "0.2.0", run }), /captured commit SHA/u);

  const requests = api.requests.length;
  const shallow = async (program, args, options) =>
    program === "git" && args[0] === "rev-parse" && args[1] === "--is-shallow-repository" ? "true\n" : run(program, args, options);
  await assert.rejects(generator.generate({ cwd: fixture.cwd, commit: source, version: "0.2.0", run: shallow }), /not a shallow checkout/u);
  const manifest = JSON.parse(await readFile(join(fixture.cwd, "package.json"), "utf8"));
  delete manifest.repository;
  await writeFile(join(fixture.cwd, "package.json"), JSON.stringify(manifest));
  await assert.rejects(generate(), /require a GitHub repository/u);
  assert.equal(api.requests.length, requests);
});

test("GitHub release notes are generated once and reused by publication and retries", async (t) => {
  const api = notesApi();
  const fixture = await releaseFixture(t, { intercept: api.intercept });
  const changelog = await readFile(join(fixture.cwd, "CHANGELOG.md"), "utf8");
  const source = await fixture.commit();
  await fixture.git("tag", "v0.1.0");
  await fixture.git("push", "origin", "v0.1.0");
  const workflow = new ReleaseWorkflow({ ...fixture.config, changelog: new GitHubReleaseNotes() });
  const exported = await actionsInvocation(fixture);
  const prepared = await prepare(workflow, { ...fixture, version: "0.2.0" });
  assert.equal(prepared.release.notes, notes);
  assert.equal(api.requests.length, 1);
  assert.deepEqual(api.requests[0].fields, { tag_name: "v0.2.0", target_commitish: source, previous_tag_name: "v0.1.0" });
  assert.equal(fixture.published.length, 0);
  await exported();
  assert.deepEqual(JSON.parse(await readFile(fixture.env.NPR_STATE_FILE, "utf8")), { notes });

  // Publication and its retry reuse the saved notes even after GitHub would generate different ones.
  api.body = "- Different notes after preparation.";
  api.hostFailure = true;
  await assert.rejects(release(workflow, { ...fixture, version: "0.2.0" }), /Simulated hosting outage/u);
  assert.equal(fixture.published.length, 1);
  const result = await release(workflow, { ...fixture, version: "0.2.0" });
  assert.equal(result.verification, "verified");
  assert.equal(result.nextVersion, "0.2.1");
  assert.equal(fixture.published.length, 1);
  assert.equal(api.hosted, notes + "\n");
  assert.equal(await readFile(join(fixture.artifactDirectory, "release-notes.md"), "utf8"), notes + "\n");
  assert.equal(await readFile(join(fixture.cwd, "CHANGELOG.md"), "utf8"), changelog);
  assert.equal((await fixture.git("diff", "--name-only", source, "HEAD")).trim().split("\n").sort().join(" "),
    "package-lock.json package.json");
  assert.equal(api.requests.length, 1);
  // The annotated release tag carries the notes verbatim after its subject, on the remote too.
  assert.ok((await fixture.git("cat-file", "tag", "v0.2.0")).endsWith(`\n\nRelease 0.2.0.\n\n${notes}\n`));
  assert.match(await fixture.git("ls-remote", "origin", "refs/tags/v0.2.0^{}"), /refs\/tags\/v0\.2\.0\^\{\}/u);

  // Saved state without notes is never regenerated, and saved notes need a changelog that generates them.
  await writeFile(fixture.env.NPR_STATE_FILE, "{}");
  await assert.rejects(release(workflow, { ...fixture, version: "0.2.0" }), /Saved invocation state is missing generated release notes/u);
  await writeFile(fixture.env.NPR_STATE_FILE, JSON.stringify({ notes }));
  await assert.rejects(release(new ReleaseWorkflow({ ...fixture.config, changelog: new IntrideaChangelog() }), { ...fixture, version: "0.2.0" }),
    /Saved release notes require a changelog that generates notes/u);
  await writeFile(fixture.env.NPR_STATE_FILE, "[]");
  await assert.rejects(release(workflow, { ...fixture, version: "0.2.0" }), /Invalid saved invocation state/u);
  assert.equal(api.requests.length, 1);
  assert.equal(fixture.published.length, 1);
});

test("GitHub release notes failures stop preparation before edits", async (t) => {
  const api = notesApi();
  const fixture = await releaseFixture(t, { intercept: api.intercept });
  const source = await fixture.commit();
  const workflow = new ReleaseWorkflow({ ...fixture.config, changelog: new GitHubReleaseNotes() });
  for (const [setup, error] of [
    [() => { api.failure = true; }, /Forbidden/u],
    [() => { api.failure = false; api.body = "**Full Changelog**: https://github.com/npr-test/example/commits/v0.1.0"; }, /empty release notes/u],
  ]) {
    setup();
    await assert.rejects(prepare(workflow, fixture), error);
    assert.equal(await fixture.commit(), source);
    assert.equal(await fixture.git("status", "--porcelain"), "");
  }
  assert.equal(api.requests.length, 2);
  assert.equal(fixture.events.includes("prepare"), false);
  assert.equal(fixture.published.length, 0);

  // A custom generator whose changelog returns different notes fails before committing.
  const custom = {
    generate: async () => "- Generated notes.",
    release: async () => "- Other notes.",
    next: async () => {},
  };
  await assert.rejects(prepare(new ReleaseWorkflow({ ...fixture.config, changelog: custom }), fixture),
    /Prepared notes differ from the generated release notes/u);
  assert.equal(await fixture.commit(), source);
  const empty = { ...custom, generate: async () => "<!-- nothing -->" };
  await assert.rejects(prepare(new ReleaseWorkflow({ ...fixture.config, changelog: empty }), fixture),
    /Generated release notes must not be empty/u);
});

test("a new invocation reuses the notes in the pushed release tag instead of generating them again", async (t) => {
  const api = notesApi();
  const fixture = await releaseFixture(t, { intercept: api.intercept });
  await fixture.git("tag", "v0.1.0");
  await fixture.git("push", "origin", "v0.1.0");
  const workflow = new ReleaseWorkflow({ ...fixture.config, changelog: new GitHubReleaseNotes() });
  // Each local invocation generates notes once; the first stops after pushing the tag.
  api.hostFailure = true;
  await assert.rejects(release(workflow, { ...fixture, version: "0.2.0" }), /Simulated hosting outage/u);
  assert.equal(api.requests.length, 1);
  api.body = "- Different notes in a later invocation.";
  // A new dispatch checks out the branch without the pushed tag, and fetches that very tag object.
  const pushed = (await fixture.git("ls-remote", "origin", "refs/tags/v0.2.0")).split(/\s/u)[0];
  await fixture.git("tag", "-d", "v0.2.0");
  const result = await release(workflow, { ...fixture, version: "0.2.0" });
  assert.equal((await fixture.git("rev-parse", "refs/tags/v0.2.0")).trim(), pushed);
  assert.equal(result.verification, "verified");
  assert.equal(api.requests.length, 1);
  assert.equal(api.hosted, notes + "\n");
  assert.equal(fixture.published.length, 1);
});

test("release tags must carry the notes of a generating changelog, and only then", async (t) => {
  const fixture = await releaseFixture(t);
  const git = new Git((program, args) => command(program, args, { cwd: fixture.cwd }));
  assert.equal(await git.releaseNotes("0.2.0"), undefined);
  await git.tag("0.2.0", undefined, "- Generated notes.\n\n- With a blank line.");
  assert.equal(await git.releaseNotes("0.2.0"), "- Generated notes.\n\n- With a blank line.");
  assert.equal((await fixture.git("cat-file", "-t", "v0.2.0")).trim(), "tag");
  // Retagging with the same notes is a no-op; other notes, or none, are refused.
  await git.tag("0.2.0", undefined, "- Generated notes.\n\n- With a blank line.");
  await assert.rejects(git.tag("0.2.0", undefined, "- Other notes."), /Release tag v0\.2\.0 has other release notes/u);
  await assert.rejects(git.tag("0.2.0"), /Release tag v0\.2\.0 carries generated release notes, but the changelog does not generate notes\./u);
  // A pushed tag is read from the remote in a checkout without it, and a different local copy is refused.
  await fixture.git("push", "origin", "v0.2.0");
  await fixture.git("tag", "-d", "v0.2.0");
  assert.equal(await git.releaseNotes("0.2.0"), "- Generated notes.\n\n- With a blank line.");
  await fixture.git("-c", "user.name=Someone Else", "tag", "-a", "--cleanup=verbatim", "-m", "Release 0.2.0.\n\n- Generated notes.\n\n- With a blank line.\n", "v0.2.0");
  await assert.rejects(git.tag("0.2.0", undefined, "- Generated notes.\n\n- With a blank line."),
    /Release tag v0\.2\.0 differs from the remote tag; inspect it before retrying\./u);
  await fixture.git("tag", "v0.3.0");
  assert.equal(await git.releaseNotes("0.3.0"), null);
  await assert.rejects(git.tag("0.3.0", undefined, "- Notes."), /Release tag v0\.3\.0 has no generated release notes/u);
  await git.tag("0.3.0");
  await fixture.git("tag", "-a", "-m", "Hand-written tag", "v0.4.0");
  assert.equal(await git.releaseNotes("0.4.0"), null);
  await git.tag("0.4.0");

  // A generating changelog refuses an existing tag without notes before it edits anything.
  const api = notesApi();
  const other = await releaseFixture(t, { intercept: api.intercept });
  await other.git("tag", "v0.2.0");
  await assert.rejects(prepare(new ReleaseWorkflow({ ...other.config, changelog: new GitHubReleaseNotes() }), { ...other, version: "0.2.0" }),
    /Release tag v0\.2\.0 has no generated release notes; inspect it before retrying\./u);
  assert.equal(api.requests.length, 0);
});
