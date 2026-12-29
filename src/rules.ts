import { minimatch } from "minimatch";
import { PULL_REQUEST_ADVICE } from "./pull-request.js";
import type { BranchUpdates, Command } from "./contracts.js";

// Rule types that reject a direct push of a release or development commit to the branch.
const BRANCH_BLOCKERS = ["pull_request", "required_status_checks", "required_signatures", "update", "required_deployments", "merge_queue"];
// Rule types that reject creating an unsigned release tag, or creating or moving a floating tag.
const TAG_BLOCKERS = ["creation", "required_signatures"];
const FLOATING_TAG_BLOCKERS = ["creation", "update", "non_fast_forward", "required_signatures"];
// Rule types that reject creating the branch of the release pull request.
const CREATED_BRANCH_BLOCKERS = ["creation", "required_signatures", "required_status_checks", "required_deployments"];
const BYPASS = ["always", "exempt"];

interface Rule { readonly type?: unknown; readonly ruleset_id?: unknown; readonly parameters?: { readonly do_not_enforce_on_create?: unknown } }
interface Ruleset {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly enforcement?: unknown;
  readonly current_user_can_bypass?: unknown;
  readonly conditions?: { readonly ref_name?: { readonly include?: unknown; readonly exclude?: unknown } };
  readonly rules?: readonly Rule[];
}

// Blockers that only ask for a pull request, or for what one goes through before it merges.
const PULL_REQUEST_SATISFIES = ["pull_request", "required_status_checks", "required_deployments", "merge_queue"];
/** Everything that releases through pull requests need. */
const PULL_REQUEST_SETUP = 'set branchUpdates: "pull-request", grant pull-requests: write to the release job, ' +
  "and allow GitHub Actions to create pull requests in the Actions settings of the repository";
/** The setting that fits any rules of the branch. */
const TAG_ONLY_ADVICE = 'A release with branchUpdates: "none" pushes only its tag and needs no push to the branch';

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

function bypassed(ruleset: Ruleset | null): boolean {
  return BYPASS.includes(String(ruleset?.current_user_can_bypass));
}

function encodedBranch(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

async function readRuleset(run: Command, github: string, id: unknown): Promise<Ruleset | null> {
  return await api(run, `repos/${github}/rulesets/${String(id)}?includes_parents=true`) as Ruleset | null;
}

/** The rules of a branch among the blockers, by the ID of their ruleset. */
async function blockingRules(run: Command, github: string, branch: string, blockers: readonly string[]): Promise<Map<unknown, string[]>> {
  const rules = await api(run, `repos/${github}/rules/branches/${encodedBranch(branch)}?per_page=100`);
  if (!Array.isArray(rules)) throw new Error("Invalid GitHub branch rules.");
  const byRuleset = new Map<unknown, string[]>();
  for (const { type, ruleset_id: id, parameters } of rules as Rule[]) {
    if (typeof type !== "string" || !blockers.includes(type)) continue;
    if (blockers === CREATED_BRANCH_BLOCKERS && parameters?.do_not_enforce_on_create === true) continue;
    byRuleset.set(id, [...new Set([...byRuleset.get(id) ?? [], type])]);
  }
  return byRuleset;
}

/** The rulesets of a branch with rules of the given types that the token cannot bypass, and those types. */
async function branchFailures(run: Command, github: string, branch: string,
  blockers: readonly string[]): Promise<{ readonly failures: string[]; readonly types: readonly string[] }> {
  const failures: string[] = [];
  const found = new Set<string>();
  for (const [id, types] of await blockingRules(run, github, branch, blockers)) {
    const value = await readRuleset(run, github, id);
    if (bypassed(value)) continue;
    failures.push(blocked(value, id, `branch ${branch}`, types));
    for (const type of types) found.add(type);
  }
  return { failures, types: [...found] };
}

/** The rule types that a release does not satisfy through a pull request either. */
function refusedTypes(types: readonly string[]): string[] {
  return types.filter((type) => !PULL_REQUEST_SATISFIES.includes(type));
}

/** Whether a release through a pull request gets past the rules that refuse a push to the branch. */
async function pullRequestAdvice(run: Command, github: string, branch: string, types: readonly string[], tag: string | undefined): Promise<string> {
  const setting = 'A release with branchUpdates: "pull-request"';
  const refused = refusedTypes(types);
  if (refused.length) return `${setting} does not satisfy ${refused.join(", ")} either`;
  let failures: readonly string[] = [];
  // This only words the advice, so a failed lookup must not hide the refusal.
  try { ({ failures } = await branchFailures(run, github, `release/${tag ?? "v0.0.0-preflight"}`, CREATED_BRANCH_BLOCKERS)); } catch { /* Unknown. */ }
  if (failures.length) return `${setting} would not help, because GitHub rules would also reject the branch of its pull request: ${failures.join("; ")}`;
  return `A pull request satisfies the rules of ${branch}: ${PULL_REQUEST_SETUP}`;
}

/**
 * Checks the rules that would reject the release push; those the token can bypass do not. A release that pushes only its
 * tag has no `branch`. Returns report lines.
 */
export async function repositoryRules(run: Command, github: string, branch: string | undefined, tag: string | undefined,
  floating: readonly string[]): Promise<string[]> {
  const repository = `repos/${github}`;
  const { failures, types: refused } = branch === undefined ? { failures: [], types: [] } : await branchFailures(run, github, branch, BRANCH_BLOCKERS);
  const advice = branch === undefined || !refused.length ? ""
    : ` ${await pullRequestAdvice(run, github, branch, refused, tag)}. ${TAG_ONLY_ADVICE}.`;
  const tags = [...(tag ? [[tag, TAG_BLOCKERS] as const] : []), ...floating.map((name) => [name, FLOATING_TAG_BLOCKERS] as const)];
  if (tags.length) {
    const summaries = await api(run, `${repository}/rulesets?includes_parents=true&targets=tag&per_page=100`);
    if (!Array.isArray(summaries)) throw new Error("Invalid GitHub tag rulesets.");
    for (const { id } of summaries as Ruleset[]) {
      const value = await readRuleset(run, github, id);
      if (!value || value.enforcement !== "active" || bypassed(value)) continue;
      const types = (value.rules ?? []).map((rule) => rule.type).filter((type): type is string => typeof type === "string");
      for (const [name, blockers] of tags) {
        const matched = blockers.filter((type) => types.includes(type));
        if (matched.length && matches(value, `refs/tags/${name}`)) failures.push(blocked(value, id, `tag ${name}`, matched));
      }
    }
  }
  if (failures.length) throw new Error(`GitHub rules would reject the release push: ${failures.join("; ")}.${advice}`);
  const lines = [`Verified GitHub rules allow pushing ${[...(branch === undefined ? [] : [`branch ${branch}`]),
    ...tags.map(([name]) => `tag ${name}`)].join(" and ")}`];
  if (branch === undefined) return lines;
  const details = await api(run, `${repository}/branches/${encodedBranch(branch)}`) as { protected?: unknown } | null;
  if (details?.protected === true) {
    lines.push(`Warning: ${branch} has branch protection, which needs admin access to read; confirm the release token may push to it, ` +
      `since a dry run cannot and a refused push fails after publication. If it requires pull requests or status checks, ${PULL_REQUEST_SETUP}. ${TAG_ONLY_ADVICE}`);
  }
  return lines;
}

/** Checks that GitHub lets the release create the branch of its pull request, and GitHub Actions the pull request. */
export async function pullRequestRules(run: Command, github: string, branch: string): Promise<string[]> {
  const { failures } = await branchFailures(run, github, branch, CREATED_BRANCH_BLOCKERS);
  if (failures.length) throw new Error(`GitHub rules would reject the branch of the release pull request: ${failures.join("; ")}. ${PULL_REQUEST_ADVICE}`);
  const allow = "Allow it in the Actions settings of the repository";
  let allowed: unknown;
  // The workflow token usually cannot read this setting, which needs admin access.
  try {
    allowed = (await api(run, `repos/${github}/actions/permissions/workflow`) as { readonly can_approve_pull_request_reviews?: unknown } | null)?.can_approve_pull_request_reviews;
  } catch { /* Reported as a warning. */ }
  if (allowed === false) {
    throw new Error(`GitHub Actions may not create pull requests in this repository. ${allow}. ${PULL_REQUEST_ADVICE}`);
  }
  return [`Verified GitHub rules allow creating branch ${branch}`, allowed === true
    ? "Verified GitHub Actions may create pull requests"
    : `Warning: the token cannot read whether GitHub Actions may create pull requests. ${allow}, or the pull request fails after publication. ${PULL_REQUEST_ADVICE.replace(/\.$/u, "")}`];
}

/**
 * What classic protection requires of a push to the branch, named as the rules of rulesets where there is one, or
 * undefined when the token may not read it.
 */
async function classicProtection(run: Command, github: string, branch: string): Promise<string[] | undefined> {
  let value: unknown;
  try { value = await api(run, `repos/${github}/branches/${encodedBranch(branch)}/protection`); } catch (error) {
    const { message, stdout } = error as { readonly message?: unknown; readonly stdout?: unknown };
    const text = `${String(message)}\n${String(stdout)}`;
    // Only an administrator learns that rulesets alone protect the branch.
    if (text.includes("Branch not protected")) return [];
    if (/\(HTTP 40[34]\)/u.test(text)) return undefined;
    throw error;
  }
  const protection = (value ?? {}) as Readonly<Record<string, { readonly enabled?: unknown } | null | undefined>>;
  const required = (key: string) => typeof protection[key] === "object" && protection[key] !== null;
  const enabled = (key: string) => protection[key]?.enabled === true;
  return [
    ...(required("required_pull_request_reviews") ? ["pull_request"] : []),
    ...(required("required_status_checks") ? ["required_status_checks"] : []),
    ...(enabled("required_signatures") ? ["required_signatures"] : []),
    ...(required("restrictions") ? ["push restrictions"] : []),
    ...(enabled("lock_branch") ? ["a locked branch"] : []),
  ];
}

async function adviceFor(run: Command, github: string, updates: BranchUpdates, branch: string): Promise<string | undefined> {
  const typesOf = async (name: string, blockers: readonly string[]) =>
    [...new Set([...(await blockingRules(run, github, name, blockers)).values()].flat())];
  const details = await api(run, `repos/${github}/branches/${encodedBranch(branch)}`) as { readonly protected?: unknown } | null;
  const rules = await typesOf(branch, BRANCH_BLOCKERS);
  const classic = details?.protected === true ? await classicProtection(run, github, branch) : [];
  const types = [...new Set([...rules, ...classic ?? []])];
  const refused = refusedTypes(types);
  const createdRules = () => typesOf("release/v0.0.0-preflight", CREATED_BRANCH_BLOCKERS);
  if (updates === "pull-request") {
    const created = await createdRules();
    const advice = [
      ...(refused.length ? [`${branch} requires ${refused.join(", ")}, which a release pull request does not satisfy.`] : []),
      ...(created.length ? [`The rules of release/ branches require ${created.join(", ")}. Unless the release token bypasses that, they refuse the branch of the release pull request.`] : []),
    ];
    return advice.length ? `${advice.join(" ")} ${TAG_ONLY_ADVICE}.` : undefined;
  }
  if (!types.length) {
    return classic ? undefined : `${branch} has branch protection, which needs admin access to read. ` +
      `If it requires pull requests or status checks, ${PULL_REQUEST_SETUP}. ${TAG_ONLY_ADVICE}.`;
  }
  const confirmed = classic && !classic.length ? "The first dry run confirms it."
    : rules.length ? "The first dry run confirms it for rulesets, but not for classic branch protection."
      : "A dry run cannot confirm it, because the release token cannot read classic branch protection.";
  const created = refused.length ? [] : await createdRules();
  const advice = refused.length ? `neither a push nor a pull request of a release satisfies ${refused.join(", ")}`
    : created.length ? `${PULL_REQUEST_SETUP}. The rules of release/ branches must allow the branch of the pull request too, and they require ${created.join(", ")}`
      : PULL_REQUEST_SETUP;
  return `${branch} requires ${types.join(", ")}. Unless the release token bypasses that, ${advice}. ${confirmed} ${TAG_ONLY_ADVICE}.`;
}

/** The message of whatever was thrown, on one line that ends with a period. */
export function errorSentence(error: unknown): string {
  const text = String((error as Error | undefined | null)?.message ?? error).trim().replace(/\s*\r?\n\s*/gu, " ");
  return /[.!?]$/u.test(text) ? text : `${text}.`;
}

/**
 * Recommends how releases update the given branches, or the default branch when there are none, to the person who sets
 * them up. Says nothing about a branch whose rules fit the setting. What the token of that person bypasses says nothing
 * about the release token, so bypasses are not read. Rules that cannot be read are one more line, never an error.
 */
export async function branchUpdatesAdvice(run: Command, github: string, updates: BranchUpdates, branches: readonly string[]): Promise<string[]> {
  // A release that never changes a branch fits any rule of it.
  if (updates === "none") return [];
  const unread = (what: string, error: unknown) =>
    `could not read whether the rules of ${what} let a release update ${what === github ? "its branch" : "it"}, so check them yourself: ${errorSentence(error)} ${TAG_ONLY_ADVICE}.`;
  let names = branches;
  try {
    if (!names.length) {
      const name = (await api(run, `repos/${github}`) as { readonly default_branch?: unknown } | null)?.default_branch;
      if (typeof name !== "string" || !name) throw new Error("The GitHub repository has no default branch.");
      names = [name];
    }
  } catch (error) { return [unread(github, error)]; }
  const advice: string[] = [];
  for (const branch of names) {
    try {
      const line = await adviceFor(run, github, updates, branch);
      if (line !== undefined) advice.push(line);
    } catch (error) { advice.push(unread(`${branch} in ${github}`, error)); }
  }
  return advice;
}
