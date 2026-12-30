import console from "node:console";
import process from "node:process";
import { valid } from "semver";
import { requestedAttestations } from "./attestation.js";
import { channelBuildVersion, selectedChannel } from "./channel.js";
import { command, isPrerelease } from "./command.js";
import { OciContainerPublisher, containerOptions } from "./container.js";
import { currentExecutionProvider } from "./execution.js";
import { earlierSource, pullRequestBranch, releasedAt, releasedFrom } from "./branch-updates.js";
import { checkChannel } from "./pull-request.js";
import { pullRequestRules, repositoryRules } from "./rules.js";
import { buildCommitMessage, floatingTagNames } from "./git.js";
import { NpmPackage } from "./package.js";
import { checkSbomGenerator } from "./sbom-generator.js";
import { NumericPatchVersions } from "./services.js";
import { checkCommitInput, checkDatedChangelog, checkNewRelease, checkRequestedVersion, checkSourceVersion, configuredReleaseProjects, continuesRelease, pullRequestHost, releaseRepository, scopedCommand, sharedManifest } from "./steps.js";
import type { Command, Environment, Configuration, PullRequestHost, ReleaseOptions, ReleaseRepository } from "./contracts.js";

/** Options for {@link preflight}; `fetch` replaces the HTTP client for the npm Trusted Publishing exchange in tests. */
export interface PreflightOptions extends Pick<ReleaseOptions, "provider" | "cwd" | "version" | "run" | "log" | "env"> {
  readonly fetch?: typeof fetch;
}

/** What preflight checked: the release branch, the release tag when the version is known, and one line per check. */
export interface PreflightReport {
  readonly branch: string;
  readonly tag?: string;
  readonly checks: readonly string[];
}

const REGISTRY = "https://registry.npmjs.org";
const TIMEOUT = 30_000;
/**
 * Checks release prerequisites without editing, committing, tagging, pushing, building, or publishing: the checkout, npm
 * Trusted Publishing through the same OIDC exchange as publication, push access with `git push --dry-run`, and GitHub
 * repository rules that would reject the release push.
 */
export async function preflight(config: Configuration, options: PreflightOptions = {}, { semantic = false } = {}): Promise<PreflightReport> {
  const { cwd = process.cwd(), run = command, log = console.log } = options;
  const env: Environment = Object.freeze({ ...(options.env || process.env) });
  const provider = options.provider || config.provider || currentExecutionProvider(env);
  const execute = scopedCommand(cwd, run, "UTC", "preflight", env);
  const checks: string[] = [];
  const report = (line: string) => { checks.push(line); log(`[npr] ${line}`); };
  const selection = semantic ? undefined : selectedChannel(config, options.version);
  const channel = selection?.name;
  if (!semantic) checkRequestedVersion(config, options.version, channel);
  checkCommitInput(config, env, channel);
  const repository = await releaseRepository(config, cwd, execute, provider, { channel });
  const { branch, remote } = repository;
  // A channel build, or a release that leaves its branch alone, pushes only its tag.
  const tagOnly = channel !== undefined || (config.branchUpdates !== undefined && config.branchUpdates !== "push");
  const git = (...args: string[]) => execute("git", args);
  report(channel !== undefined ? `Verified checkout: clean for a ${channel} channel release from ${branch}`
    : config.branchUpdates === "none" ? `Verified checkout: clean for a tag-only release from ${branch}` : `Verified checkout: clean on release branch ${branch}`);
  // An unknown attestation kind, such as a typo in the attestations input, or an sbom attestation that cannot be made fails before anything is built.
  const attestations = requestedAttestations(env, config, provider);
  if (attestations.length) report(`Verified attestation kinds: ${attestations.join(", ")}`);
  const projects = await configuredReleaseProjects(config, { cwd, run: execute, env }, new NpmPackage(cwd, execute));
  const manifest = await sharedManifest(projects);
  const pullRequests = pullRequestHost(config, execute, manifest);
  if (typeof config.sbom === "object") {
    report(`Verified SBOM generation: ${await checkSbomGenerator({ cwd, run: execute, project: projects[0]!, workspaces: config.workspaces, published: config.publisher !== null })}`);
  }
  const selected = semantic ? undefined : (config.versions || new NumericPatchVersions()).select(manifest.version, channel === undefined ? options.version : undefined).version;
  const version = selected === undefined || selection === undefined ? selected : await channelBuildVersion(repository, selection, selected);
  const tag = version === undefined ? undefined : `v${version}`;
  // The analysis chooses the version of a semantic release, but a given version may name one to finish.
  const requested = options.version?.trim();
  const released = version ?? (semantic && requested && valid(requested) ? requested : undefined);
  // A rerun of a given version finishes its release from the commit it was made from, which the branch may have moved past.
  const earlier = pullRequests && released !== undefined && channel === undefined ? await earlierSource(git, released, remote) : undefined;
  if (pullRequests) {
    const line = await waitingPullRequest(pullRequests, execute, repository, { version: released, channel, rerun: earlier !== undefined || continuesRelease(env), finished: earlier !== undefined });
    if (line) report(line);
  }
  if (earlier !== undefined) report(`Skipped version: finishing the release ${released} made from ${earlier}`);
  else if (tagOnly && version !== undefined && channel === undefined) {
    await repository.current(repository.initialCommit, version);
    await repository.checkVersion?.(version);
    report(`Verified version: ${version} can be released from this commit of ${branch}`);
  }
  if (version !== undefined) checkSourceVersion(config, manifest, version);
  if (config.tagUpdates === "none") report("Verified tag: it goes to the source commit, which the release does not change");
  if (version !== undefined && channel === undefined && await checkDatedChangelog(config, version, cwd)) {
    report(`Verified changelog: a dated section for ${version}`);
  }
  const publisher = selection && !selection.channel.destinations.includes("npm") ? "channel"
    : config.publisher === undefined ? "npm" : config.publisher instanceof NpmPackage ? "npm" : config.publisher;
  if (publisher === "channel") report(`Skipped npm Trusted Publishing: channel ${channel} doesn't send builds to npm`);
  else if (publisher === null) report("Skipped npm Trusted Publishing: the release has no registry");
  else if (publisher !== "npm") report("Skipped npm Trusted Publishing: a custom publisher owns its authentication");
  else if (provider.name !== "github") report("Skipped npm Trusted Publishing: not running on GitHub Actions");
  else {
    for (const name of config.workspaces ?? [manifest.name]) report(await trustedPublishing(name, env, options.fetch ?? fetch, log));
  }
  // The version of a semantic release is not known yet, so another release tag stands for its own in the dry run.
  const target = !tagOnly ? branch : tag ? `tag ${tag}` : "release tags";
  // A rerun reuses the tag already pushed for its source.
  if (tagOnly && tag && (await execute("git", ["ls-remote", "--tags", remote, `refs/tags/${tag}`])).trim()) {
    report(`Skipped push access: reusing the pushed tag ${tag}${channel === undefined ? " of this release" : " built from this source"}`);
  } else {
    const dryRun = (refspec: string) => execute("git", ["push", "--dry-run", "--porcelain", remote, refspec]);
    const denied = (error: unknown) =>
      new Error(`Git cannot push to ${target}; grant contents: write. ${(error as Error).message}`, { cause: error });
    try {
      await dryRun(tagOnly ? `HEAD:refs/tags/${tag ?? "v0.0.0-preflight"}` : `HEAD:refs/heads/${branch}`);
    } catch (error) {
      // Porcelain output, which names why a ref was rejected, is on the failed command's standard output.
      const rejected = /\((?:non-fast-forward|fetch first)\)/u.test(`${(error as Error).message}${(error as { stdout?: unknown }).stdout ?? ""}`);
      const newer = !tagOnly && rejected ? await newerCommits(execute, remote, branch) : [];
      if (!newer.length) throw denied(error);
      // Reading tags fetches other refs, so the head of the branch is kept by its ID.
      const head = newer[0]![0]!;
      if (!await releasedFromHead(execute, remote, newer, tag)) {
        throw new Error(`${branch} has moved past the checked-out commit, and no pushed release tag shows that this is a rerun. ` +
          `If the release is already published, recover it by hand; otherwise start a new run from the latest commit. ${(error as Error).message}`,
        { cause: error });
      }
      // A rerun has nothing new to push from HEAD, so pushing the branch's own head checks access.
      try { await dryRun(`${head}:refs/heads/${branch}`); } catch (refused) { throw denied(refused); }
    }
    report(`Verified push access to ${target} with git push --dry-run`);
  }
  const proposed = pullRequests && channel === undefined ? pullRequestBranch(version ?? "0.0.0-preflight") : undefined;
  if (proposed !== undefined) {
    report(`Skipped push access to ${branch}: the release updates it through a pull request`);
    await pullRequests!.find(proposed);
    await createdBranch(execute, remote, proposed);
    report(`Verified push access to ${version === undefined ? "release branches" : proposed} with git push --dry-run`);
  }
  const containers = containerOptions(config).containers;
  if (containers) {
    if (channel !== undefined) report(`Skipped containers: channel ${channel} publishes no image`);
    else {
      const registries = config.containerPublisher ?? new OciContainerPublisher({ fetch: options.fetch });
      for (const line of await registries.access(containers, version, env)) report(line);
    }
  }
  const github = env.GITHUB_REPOSITORY;
  if (provider.name !== "github" || !github) report("Skipped GitHub repository rules: not running on GitHub Actions");
  else if (!tagOnly || tag) {
    // Prereleases never move floating tags.
    const floating = version !== undefined && !isPrerelease(version) && config.floatingTags?.length
      ? floatingTagNames(version, config.floatingTags) : [];
    for (const line of await repositoryRules(execute, github, tagOnly ? undefined : branch, tag, floating)) report(line);
  }
  if (provider.name === "github" && github && proposed !== undefined) {
    for (const line of await pullRequestRules(execute, github, proposed)) report(line);
  }
  if (!tag) report("Skipped release tag rules: semantic releases choose the version during preparation");
  await provider.summary(`\n## npm Release Preflight\n\n${checks.map((line) => `- ${line}.`).join("\n")}\n`);
  return Object.freeze({ branch, ...(tag ? { tag } : {}), checks: Object.freeze(checks) });
}

/** Checks that no pull request of an earlier release waits; a rerun of an existing release has nothing to wait for. */
async function waitingPullRequest(host: PullRequestHost, execute: Command, repository: ReleaseRepository,
  { version, channel, rerun, finished }: { readonly version?: string; readonly channel?: string; readonly rerun: boolean; readonly finished: boolean },
): Promise<string | undefined> {
  const git = (...args: string[]) => execute("git", args);
  const { remote, initialCommit } = repository;
  const verified = "Verified no pull request of an earlier release waits for its merge";
  if (finished) return undefined;
  if (channel !== undefined) {
    if (await releasedAt(git, version!, initialCommit, remote)) return undefined;
    await checkChannel(host, git, repository);
    return verified;
  }
  // A semantic release from a commit that was already released finishes that release.
  const known = version ?? await releasedFrom(git, initialCommit, remote);
  return await checkNewRelease(host, execute, repository, { version: known, rerun }) ? verified : undefined;
}

/** Checks that the branch of the release pull request can be created. */
async function createdBranch(execute: Command, remote: string, branch: string): Promise<void> {
  const [parent] = branch.split("/");
  const heads = (await execute("git", ["ls-remote", "--heads", remote, `refs/heads/${parent}`, `refs/heads/${branch}`]))
    .split(/\r?\n/u).map((line) => line.trim().split(/\s+/u)[1]);
  if (heads.includes(`refs/heads/${parent}`)) {
    throw new Error(`The branch ${parent} leaves no room for the branch ${branch} of the release pull request; rename or delete it.`);
  }
  // A rerun reuses the branch that is there.
  if (heads.includes(`refs/heads/${branch}`)) return;
  try { await execute("git", ["push", "--dry-run", "--porcelain", remote, `HEAD:refs/heads/${branch}`]); } catch (error) {
    throw new Error(`Git cannot push the branch ${branch} of the release pull request; grant contents: write. ${(error as Error).message}`, { cause: error });
  }
}

/** The commits on the remote branch that HEAD lacks, each followed by its parents; none when the branch can't be read. */
async function newerCommits(execute: Command, remote: string, branch: string): Promise<string[][]> {
  try {
    await execute("git", ["fetch", "--no-tags", remote, `refs/heads/${branch}`]);
    const commits = (await execute("git", ["rev-list", "--parents", "HEAD..FETCH_HEAD"])).trim();
    return commits ? commits.split(/\r?\n/u).map((line) => line.trim().split(" ")) : [];
  } catch { return []; }
}

/**
 * Whether a pushed tag shows that HEAD was already released: a release commit on the branch that was made from HEAD, or
 * the tag of this version on HEAD itself, when the release needed no commit. A GitHub Action tags a build commit made
 * from the release commit.
 */
async function releasedFromHead(execute: Command, remote: string, newer: string[][], tag: string | undefined): Promise<boolean> {
  const head = (await execute("git", ["rev-parse", "HEAD"])).trim();
  // A branch that was rewritten without HEAD holds no release made from it.
  if (!newer.some(([, ...parents]) => parents.includes(head))) return false;
  const releases: [commit: string, tag: string][] = tag ? [[head, tag]] : [];
  for (const [commit, ...parents] of newer) {
    if (!parents.includes(head)) continue;
    const subject = (await execute("git", ["log", "-1", "--format=%s", commit!])).trim();
    if (subject.startsWith("Prepare release ")) releases.push([commit!, `v${subject.slice("Prepare release ".length)}`]);
  }
  for (const [commit, name] of releases) {
    // The peeled line of an annotated tag, which names its commit, sorts last.
    const tagged = (await execute("git", ["ls-remote", "--tags", remote, `refs/tags/${name}`, `refs/tags/${name}^{}`]))
      .trim().split(/\r?\n/u).at(-1)!.split("\t")[0];
    if (!tagged) continue;
    if (tagged === commit) return true;
    await execute("git", ["fetch", "--no-tags", remote, `refs/tags/${name}`]);
    const [parents, subject] = (await execute("git", ["show", "-s", "--format=%P%n%s", "FETCH_HEAD^{commit}"])).split("\n");
    if (parents!.trim() === commit && subject!.trim() === buildCommitMessage(name.slice(1))) return true;
  }
  return false;
}

async function response(result: Response): Promise<Record<string, unknown>> {
  const text = await result.text();
  try { return JSON.parse(text); } catch { return { message: text.trim().slice(0, 200) }; }
}

function claims(token: string): string {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return ["repository", "workflow_ref", "environment", "ref"]
      .filter((name) => typeof payload[name] === "string").map((name) => `${name} ${payload[name]}`).join("; ");
  } catch { return ""; }
}

/** Exchanges the job's OIDC token at npm exactly as `npm publish` does; the short-lived credential is masked and never used. */
async function trustedPublishing(name: string, env: Environment, request: typeof fetch, log: (message: string) => void): Promise<string> {
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) throw new Error("npm Trusted Publishing needs an OIDC token; grant id-token: write.");
  const identity = new URL(url);
  identity.searchParams.append("audience", `npm:${new URL(REGISTRY).hostname}`);
  const issued = await request(identity, { headers: { Authorization: `Bearer ${bearer}`, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT) });
  const { value } = await response(issued);
  if (!issued.ok || typeof value !== "string" || !value) throw new Error(`GitHub did not issue an OIDC token: HTTP ${issued.status}.`);
  const claimed = claims(value);
  const exchanged = await request(`${REGISTRY}/-/npm/v1/oidc/token/exchange/package/${name.replace("/", "%2f")}`, {
    method: "POST", headers: { Authorization: `Bearer ${value}`, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT),
  });
  const body = await response(exchanged);
  if (!exchanged.ok || typeof body.token !== "string") {
    const reason = typeof body.message === "string" && body.message ? `: ${body.message}` : "";
    throw new Error(`npm Trusted Publishing rejected this workflow for ${name} with HTTP ${exchanged.status}${reason}. ` +
      `Check that the trusted publisher names this repository, the calling workflow file, and the release environment${claimed ? ` (${claimed})` : ""}.`);
  }
  if (env.GITHUB_ACTIONS === "true") log(`::add-mask::${body.token}`);
  return `Verified npm Trusted Publishing for ${name}${claimed ? `: ${claimed}` : ""}`;
}
