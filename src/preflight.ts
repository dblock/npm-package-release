import console from "node:console";
import process from "node:process";
import { minimatch } from "minimatch";
import { requestedAttestations } from "./attestation.js";
import { channelBase, selectedChannel } from "./channel.js";
import { command, isPrerelease } from "./command.js";
import { OciContainerPublisher, containerOptions } from "./container.js";
import { currentExecutionProvider } from "./execution.js";
import { buildCommitMessage, floatingTagNames } from "./git.js";
import { NpmPackage } from "./package.js";
import { checkSbomGenerator } from "./sbom-generator.js";
import { NumericPatchVersions } from "./services.js";
import { checkDatedChangelog, checkRequestedVersion, configuredReleaseProjects, releaseRepository, scopedCommand, sharedManifest } from "./steps.js";
import type { Command, Environment, Configuration, ReleaseOptions } from "./contracts.js";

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
// Rule types that reject a direct push of a release or development commit to the branch.
const BRANCH_BLOCKERS = ["pull_request", "required_status_checks", "required_signatures", "update", "required_deployments", "merge_queue"];
// Rule types that reject creating an unsigned release tag, or creating or moving a floating tag.
const TAG_BLOCKERS = ["creation", "required_signatures"];
const FLOATING_TAG_BLOCKERS = ["creation", "update", "non_fast_forward", "required_signatures"];
const BYPASS = ["always", "exempt"];

interface Rule { readonly type?: unknown; readonly ruleset_id?: unknown }
interface Ruleset {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly enforcement?: unknown;
  readonly current_user_can_bypass?: unknown;
  readonly conditions?: { readonly ref_name?: { readonly include?: unknown; readonly exclude?: unknown } };
  readonly rules?: readonly Rule[];
}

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
  const repository = await releaseRepository(config, cwd, execute, provider, { channel });
  const { branch, remote } = repository;
  // A channel or tag-only release pushes only its tag.
  const tagOnly = channel !== undefined || config.branchUpdates === "none";
  report(channel !== undefined ? `Verified checkout: clean for a ${channel} channel release from ${branch}`
    : tagOnly ? `Verified checkout: clean for a tag-only release from ${branch}` : `Verified checkout: clean on release branch ${branch}`);
  // An unknown attestation kind, such as a typo in the attestations input, or an sbom attestation that cannot be made fails before anything is built.
  const attestations = requestedAttestations(env, config, provider);
  if (attestations.length) report(`Verified attestation kinds: ${attestations.join(", ")}`);
  const projects = await configuredReleaseProjects(config, { cwd, run: execute, env }, new NpmPackage(cwd, execute));
  const manifest = await sharedManifest(projects);
  if (typeof config.sbom === "object") {
    report(`Verified SBOM generation: ${await checkSbomGenerator({ cwd, run: execute, project: projects[0]!, workspaces: config.workspaces })}`);
  }
  const selected = semantic ? undefined : (config.versions || new NumericPatchVersions()).select(manifest.version, channel === undefined ? options.version : undefined).version;
  const version = selected === undefined || channel === undefined ? selected : await repository.channelVersion!(channelBase(selected), channel);
  const tag = version === undefined ? undefined : `v${version}`;
  if (tagOnly && version !== undefined && channel === undefined) {
    await repository.current(repository.initialCommit, version);
    await repository.checkVersion?.(version);
    report(`Verified version: ${version} can be released from this commit of ${branch}`);
  }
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
  if (!tag) report("Skipped release tag rules: semantic releases choose the version during preparation");
  await provider.summary(`\n## npm Release Preflight\n\n${checks.map((line) => `- ${line}.`).join("\n")}\n`);
  return Object.freeze({ branch, ...(tag ? { tag } : {}), checks: Object.freeze(checks) });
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

async function api(run: Command, path: string): Promise<unknown> {
  const output = await run("gh", ["api", "-H", "X-GitHub-Api-Version: 2022-11-28", path]);
  try { return JSON.parse(output); } catch { throw new Error(`Invalid GitHub API response for ${path}.`); }
}

function patterns(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((pattern): pattern is string => typeof pattern === "string") : [];
}

function matches(ruleset: Ruleset, ref: string): boolean {
  const names = ruleset.conditions?.ref_name ?? {};
  // GitHub matches ref names like fnmatch: no braces, extended globs, negation, or comments.
  const match = (pattern: string) => pattern === "~ALL" ||
    minimatch(ref, pattern, { dot: true, nobrace: true, noext: true, nonegate: true, nocomment: true });
  return patterns(names.include).some(match) && !patterns(names.exclude).some(match);
}

function blocked(ruleset: Ruleset | null, id: unknown, ref: string, types: readonly string[]): string {
  const name = typeof ruleset?.name === "string" ? `ruleset ${JSON.stringify(ruleset.name)}` : `ruleset ${String(id)}`;
  return `${ref}: ${name} requires ${types.join(", ")}`;
}

/** Reads the rulesets for the branch and tags; rules the token can bypass do not block. Returns report lines. */
/** Checks the rules that would reject the release push; a channel or tag-only release pushes no `branch`, only its tag. */
async function repositoryRules(run: Command, github: string, branch: string | undefined, tag: string | undefined,
  floating: readonly string[]): Promise<string[]> {
  const repository = `repos/${github}`;
  const name = branch?.split("/").map(encodeURIComponent).join("/");
  const ruleset = async (id: unknown) => await api(run, `${repository}/rulesets/${String(id)}?includes_parents=true`) as Ruleset | null;
  const bypass = (value: Ruleset | null) => BYPASS.includes(String(value?.current_user_can_bypass));
  const failures: string[] = [];
  if (name !== undefined) {
    const rules = await api(run, `${repository}/rules/branches/${name}?per_page=100`);
    if (!Array.isArray(rules)) throw new Error("Invalid GitHub branch rules.");
    const byRuleset = new Map<unknown, string[]>();
    for (const { type, ruleset_id: id } of rules as Rule[]) {
      if (typeof type === "string" && BRANCH_BLOCKERS.includes(type)) byRuleset.set(id, [...new Set([...byRuleset.get(id) ?? [], type])]);
    }
    for (const [id, types] of byRuleset) {
      const value = await ruleset(id);
      if (!bypass(value)) failures.push(blocked(value, id, `branch ${branch}`, types));
    }
  }
  const tags = [...(tag ? [[tag, TAG_BLOCKERS] as const] : []), ...floating.map((name) => [name, FLOATING_TAG_BLOCKERS] as const)];
  if (tags.length) {
    const summaries = await api(run, `${repository}/rulesets?includes_parents=true&targets=tag&per_page=100`);
    if (!Array.isArray(summaries)) throw new Error("Invalid GitHub tag rulesets.");
    for (const { id } of summaries as Ruleset[]) {
      const value = await ruleset(id);
      if (!value || value.enforcement !== "active" || bypass(value)) continue;
      const types = (value.rules ?? []).map((rule) => rule.type).filter((type): type is string => typeof type === "string");
      for (const [name, blockers] of tags) {
        const matched = blockers.filter((type) => types.includes(type));
        if (matched.length && matches(value, `refs/tags/${name}`)) failures.push(blocked(value, id, `tag ${name}`, matched));
      }
    }
  }
  if (failures.length) throw new Error(`GitHub rules would reject the release push: ${failures.join("; ")}.`);
  const lines = [`Verified GitHub rules allow pushing ${[...(branch === undefined ? [] : [`branch ${branch}`]),
    ...tags.map(([name]) => `tag ${name}`)].join(" and ")}`];
  if (name === undefined) return lines;
  const details = await api(run, `${repository}/branches/${name}`) as { protected?: unknown } | null;
  if (details?.protected === true) {
    lines.push(`Warning: ${branch} has branch protection, whose push restrictions need admin access to read; confirm the release token may push to it`);
  }
  return lines;
}
