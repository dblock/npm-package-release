import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { preflight, ReleaseWorkflow, SemanticReleaseWorkflow } from "../dist/index.js";
import { releaseFixture } from "./helpers/release-fixture.js";

const repository = "repos/npr-test/example";
const claims = { repository: "npr-test/example", workflow_ref: "npr-test/example/.github/workflows/release.yml@refs/heads/master", environment: "release" };
const { Response } = globalThis;
const jwt = `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;

// A GitHub Actions job with an OIDC token request, and a GitHub API that answers `gh api` paths from `responses`.
async function githubFixture(t, { responses = {}, exchange = { status: 201, body: { token: "npm_secret" } }, settings = {} } = {}) {
  const requests = [];
  const api = [];
  const fixture = await releaseFixture(t, {
    ...settings,
    intercept: async (program, args, options, context) => {
      if (program === "gh" && args[0] === "api") {
        const path = args.at(-1);
        api.push(path);
        if (!Object.hasOwn(responses, path)) throw new Error(`Unexpected GitHub API request: ${path}`);
        return JSON.stringify(responses[path]);
      }
      return settings.intercept?.(program, args, options, context);
    },
  });
  const env = {
    ...fixture.env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/master",
    GITHUB_REPOSITORY: "npr-test/example", NPR_DEFAULT_BRANCH: "master",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/token?api-version=2.0", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
  };
  const fetch = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method ?? "GET", authorization: init.headers?.Authorization });
    if (String(url).startsWith("https://token.actions.example/")) return Response.json({ value: jwt });
    return Response.json(exchange.body, { status: exchange.status });
  };
  const log = [];
  const options = { cwd: fixture.cwd, run: fixture.run, env, fetch, log: (line) => log.push(line) };
  return { ...fixture, env, options, requests, api, log };
}

const unblocked = {
  [`${repository}/rules/branches/master?per_page=100`]: [],
  [`${repository}/rulesets?includes_parents=true&targets=tag&per_page=100`]: [],
  [`${repository}/branches/master`]: { name: "master", protected: false },
};

async function unchanged(fixture, check) {
  const refs = async () => [await fixture.git("status", "--porcelain"), await fixture.git("show-ref"), await fixture.git("ls-remote", "origin")];
  const before = await refs();
  const result = await check();
  assert.deepEqual(await refs(), before);
  await assert.rejects(stat(fixture.artifactDirectory), { code: "ENOENT" });
  return result;
}

test("preflight checks a local checkout and push access without changing anything", async (t) => {
  const fixture = await releaseFixture(t);
  const log = [];
  const report = await unchanged(fixture, () =>
    preflight(new ReleaseWorkflow(fixture.config), { cwd: fixture.cwd, run: fixture.run, env: fixture.env, log: (line) => log.push(line) }));
  assert.deepEqual(report, {
    branch: "master", tag: "v0.1.0",
    checks: [
      "Verified checkout: clean on release branch master",
      "Skipped npm Trusted Publishing: not running on GitHub Actions",
      "Verified push access to master with git push --dry-run",
      "Skipped GitHub repository rules: not running on GitHub Actions",
    ],
  });
  assert.ok(Object.isFrozen(report) && Object.isFrozen(report.checks));
  assert.deepEqual(log, report.checks.map((line) => `[npr] ${line}`));
  assert.ok(fixture.events.includes("git push"));
  assert.ok(!fixture.events.some((event) => event.startsWith("npm ")));
});

test("preflight exchanges the OIDC token at npm and reads repository rules on GitHub Actions", async (t) => {
  const fixture = await githubFixture(t, { responses: unblocked });
  const report = await unchanged(fixture, () => new ReleaseWorkflow(fixture.config).preflight({ ...fixture.options, version: "0.2.0" }));
  assert.equal(report.tag, "v0.2.0");
  assert.deepEqual(report.checks.slice(1), [
    `Verified npm Trusted Publishing for @npr-test/example: repository ${claims.repository}; workflow_ref ${claims.workflow_ref}; environment release`,
    "Verified push access to master with git push --dry-run",
    "Verified GitHub rules allow pushing branch master and tag v0.2.0",
  ]);
  assert.deepEqual(fixture.requests, [
    { url: "https://token.actions.example/token?api-version=2.0&audience=npm%3Aregistry.npmjs.org", method: "GET", authorization: "Bearer request-token" },
    { url: "https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/@npr-test%2fexample", method: "POST", authorization: `Bearer ${jwt}` },
  ]);
  // The short-lived npm credential is masked in the job log and never used.
  assert.ok(fixture.log.includes("::add-mask::npm_secret"));
  assert.ok(!fixture.events.some((event) => event.startsWith("npm ")));
  const summary = await readFile(fixture.env.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(summary, /## npm Release Preflight\n\n- Verified checkout: clean on release branch master\.\n/u);
});

test("preflight reports why npm Trusted Publishing rejected the workflow", async (t) => {
  const fixture = await githubFixture(t, {
    responses: unblocked, exchange: { status: 404, body: { message: "No trusted publisher found" } },
  });
  await assert.rejects(new ReleaseWorkflow(fixture.config).preflight(fixture.options), new RegExp(
    "^Error: npm Trusted Publishing rejected this workflow for @npr-test/example with HTTP 404: No trusted publisher found\\. " +
    "Check that the trusted publisher names this repository, the calling workflow file, and the release environment " +
    "\\(repository npr-test/example; .*; environment release\\)\\.$", "u"));
  const missing = await githubFixture(t, { responses: unblocked });
  await assert.rejects(new ReleaseWorkflow(missing.config).preflight({
    ...missing.options, env: { ...missing.env, ACTIONS_ID_TOKEN_REQUEST_URL: undefined },
  }), /npm Trusted Publishing needs an OIDC token; grant id-token: write\./u);
  await assert.rejects(new ReleaseWorkflow(missing.config).preflight({
    ...missing.options, fetch: async () => Response.json({}, { status: 403 }),
  }), /GitHub did not issue an OIDC token: HTTP 403\./u);
});

test("preflight skips npm authentication without the npm publisher", async (t) => {
  const fixture = await githubFixture(t, { responses: unblocked });
  const custom = { view: async () => null, publish: async () => {} };
  const none = await new ReleaseWorkflow({ ...fixture.config, publisher: null, verifier: null }).preflight(fixture.options);
  assert.equal(none.checks[1], "Skipped npm Trusted Publishing: the release has no registry");
  const owned = await new ReleaseWorkflow({ ...fixture.config, publisher: custom }).preflight(fixture.options);
  assert.equal(owned.checks[1], "Skipped npm Trusted Publishing: a custom publisher owns its authentication");
  assert.deepEqual(fixture.requests, []);
});

test("preflight fails on rules the token cannot bypass and warns about classic branch protection", async (t) => {
  const tagRulesets = `${repository}/rulesets?includes_parents=true&targets=tag&per_page=100`;
  const responses = {
    ...unblocked,
    [`${repository}/rules/branches/master?per_page=100`]: [
      { type: "pull_request", ruleset_id: 7 }, { type: "required_status_checks", ruleset_id: 7 },
      { type: "deletion", ruleset_id: 8 }, { type: "required_signatures", ruleset_id: 9 },
    ],
    [`${repository}/rulesets/7?includes_parents=true`]: { id: 7, name: "Protect master", current_user_can_bypass: "never" },
    [`${repository}/rulesets/9?includes_parents=true`]: { id: 9, name: "Signed", current_user_can_bypass: "always" },
    [tagRulesets]: [{ id: 10 }, { id: 11 }, { id: 12 }, { id: 13 }],
    [`${repository}/rulesets/10?includes_parents=true`]: {
      id: 10, name: "Release tags", enforcement: "active", current_user_can_bypass: "never",
      conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } }, rules: [{ type: "creation" }, { type: "deletion" }],
    },
    [`${repository}/rulesets/11?includes_parents=true`]: {
      id: 11, name: "Excluded", enforcement: "active", conditions: { ref_name: { include: ["~ALL"], exclude: ["refs/tags/v0.*"] } },
      rules: [{ type: "creation" }],
    },
    [`${repository}/rulesets/12?includes_parents=true`]: {
      id: 12, name: "Evaluating", enforcement: "evaluate", conditions: { ref_name: { include: ["~ALL"] } }, rules: [{ type: "creation" }],
    },
    [`${repository}/rulesets/13?includes_parents=true`]: {
      id: 13, name: "Floating", enforcement: "active", conditions: { ref_name: { include: ["refs/tags/v0"] } },
      rules: [{ type: "non_fast_forward" }, { type: "creation" }, { type: "deletion" }],
    },
  };
  const fixture = await githubFixture(t, { responses });
  await assert.rejects(new ReleaseWorkflow({ ...fixture.config, floatingTags: ["major"] }).preflight(fixture.options), {
    message: 'GitHub rules would reject the release push: branch master: ruleset "Protect master" requires pull_request, ' +
      'required_status_checks; tag v0.1.0: ruleset "Release tags" requires creation; tag v0: ruleset "Release tags" requires creation; tag v0: ruleset "Excluded" requires creation; ' +
      'tag v0: ruleset "Floating" requires creation, non_fast_forward.',
  });
  // A prerelease never moves floating tags, so only its release tag's rules apply.
  await assert.rejects(new ReleaseWorkflow({ ...fixture.config, floatingTags: ["major"] }).preflight({ ...fixture.options, version: "0.1.0-rc.1" }), {
    message: 'GitHub rules would reject the release push: branch master: ruleset "Protect master" requires pull_request, ' +
      'required_status_checks; tag v0.1.0-rc.1: ruleset "Release tags" requires creation.',
  });
  const allowed = await githubFixture(t, { responses: {
    ...responses,
    [`${repository}/rules/branches/master?per_page=100`]: [{ type: "required_signatures", ruleset_id: 9 }],
    [tagRulesets]: [{ id: 11 }, { id: 12 }, { id: 14 }],
    // GitHub's patterns are not shell globs: `*` stops at `/`, and braces are literal.
    [`${repository}/rulesets/14?includes_parents=true`]: {
      id: 14, name: "Literal", enforcement: "active",
      conditions: { ref_name: { include: ["refs/*", "refs/tags/{v0.1.0,v1}"] } }, rules: [{ type: "creation" }],
    },
    [`${repository}/branches/master`]: { name: "master", protected: true },
  } });
  const report = await new ReleaseWorkflow(allowed.config).preflight(allowed.options);
  assert.deepEqual(report.checks.slice(-2), [
    "Verified GitHub rules allow pushing branch master and tag v0.1.0",
    "Warning: master has branch protection, whose push restrictions need admin access to read; confirm the release token may push to it",
  ]);
});

test("semantic preflight skips release tag rules, whose version is unknown before analysis", async (t) => {
  const fixture = await githubFixture(t, { responses: unblocked });
  const report = await new SemanticReleaseWorkflow({ ...fixture.config, changelog: undefined, next: undefined }).preflight(fixture.options);
  assert.equal(report.tag, undefined);
  assert.deepEqual(report.checks.slice(-2), [
    "Verified GitHub rules allow pushing branch master",
    "Skipped release tag rules: semantic releases choose the version during preparation",
  ]);
  assert.ok(!fixture.api.some((path) => path.includes("targets=tag")));
});

test("preflight fails before contacting npm when the checkout or push access is not ready", async (t) => {
  const fixture = await githubFixture(t, { responses: unblocked });
  await writeFile(join(fixture.cwd, "untracked.txt"), "setup output\n");
  await assert.rejects(new ReleaseWorkflow(fixture.config).preflight(fixture.options), /Expected a clean checkout/u);
  assert.deepEqual(fixture.requests, []);
  const denied = await githubFixture(t, { responses: unblocked, settings: {
    intercept: async (program, args) => {
      if (program === "git" && args[0] === "push") throw new Error("remote: Permission denied");
    },
  } });
  await assert.rejects(new ReleaseWorkflow(denied.config).preflight(denied.options),
    /^Error: Git cannot push to master; grant contents: write\. remote: Permission denied$/u);
  await assert.rejects(new ReleaseWorkflow(denied.config).preflight({
    ...denied.options, env: { ...denied.env, GITHUB_REF: "refs/heads/other" },
  }), /Actions publication requires manual dispatch from the release branch\./u);
  await assert.rejects(preflight({}, denied.options), /Export a workflow instance implementing preflight\./u);
});

test("preflight reports the requested attestation kinds and rejects unknown ones before anything is built", async (t) => {
  const fixture = await releaseFixture(t);
  const options = (kinds) => ({ cwd: fixture.cwd, run: fixture.run, env: { ...fixture.env, NPR_ATTESTATIONS: kinds }, log: () => {} });
  const report = await preflight(new ReleaseWorkflow(fixture.config), options("build-provenance"));
  assert.equal(report.checks[1], "Verified attestation kinds: build-provenance");
  await assert.rejects(preflight(new ReleaseWorkflow(fixture.config), options("build-provenance, true")),
    /^Error: Unknown attestation kind "true"; expected build-provenance\.$/u);
});
