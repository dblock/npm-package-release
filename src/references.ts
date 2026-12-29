import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { Minimatch } from "minimatch";
import type { Command } from "./contracts.js";

export type VersionReferenceMap = Readonly<Record<string, readonly RegExp[]>>;

const MATCH_OPTIONS = { dot: true, nonegate: true, nocomment: true, platform: "linux" } as const;
const WORKFLOWS = ".github/workflows/";
const WORKFLOW_SAMPLES = [".github/workflows/release.yml", ".github/workflows/release.yaml"];

function normalizedSelector(path: string): string {
  return path.replace(/^(?:\.\/)+/u, "");
}

function workflowFile(path: string): boolean {
  return path.toLowerCase().startsWith(WORKFLOWS);
}

function workflowError(subject: string): Error {
  return new Error(`${subject}: GitHub does not let a workflow's GITHUB_TOKEN create or update files under ` +
    `${WORKFLOWS}, so the release push would be rejected. Keep versions out of workflow files and read them at run time.`);
}

/** A tag-only release accepts workflow files that already have the version, because its commit then leaves them alone. */
function rejectWorkflowSelector(path: string, option: string): void {
  const selector = normalizedSelector(path);
  const matcher = new Minimatch(selector, MATCH_OPTIONS);
  if (workflowFile(selector) || (matcher.hasMagic() && WORKFLOW_SAMPLES.some((sample) => matcher.match(sample)))) {
    throw workflowError(`${option} must not update ${path}`);
  }
}

function selectorPath(path: string, option: string): void {
  if (!path || path.includes("\0") || path.includes("\\") || isAbsolute(path) || win32.isAbsolute(path) ||
    path.split("/").some((part) => part === ".." || part.toLowerCase() === ".git")) {
    throw new Error(`${option} paths must be relative files or globs inside the repository, using / separators.`);
  }
}

function hasVersionGroup(pattern: RegExp): boolean {
  const groups = new RegExp(`(?:${pattern.source})|`, pattern.flags.replace(/[gyd]/gu, "")).exec("")?.groups;
  return !!groups && Object.hasOwn(groups, "version");
}

export function versionReferences(value: unknown, option: string, { tagOnly = false } = {}): VersionReferenceMap | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${option} must map file paths or globs to arrays of regular expressions.`);
  }
  const references: Record<string, readonly RegExp[]> = Object.create(null);
  for (const [path, patterns] of Object.entries(value)) {
    selectorPath(path, option);
    if (!tagOnly) rejectWorkflowSelector(path, option);
    if (!Array.isArray(patterns) || !patterns.length || !patterns.every((pattern) => pattern instanceof RegExp)) {
      throw new Error(`${option} for ${path} must be a nonempty array of regular expressions.`);
    }
    references[path] = Object.freeze(patterns.map((pattern: RegExp) => {
      if (!hasVersionGroup(pattern)) throw new Error(`${option} pattern ${pattern} must capture a named group "version".`);
      return new RegExp(pattern.source, pattern.flags.replace(/[gyd]/gu, ""));
    }));
  }
  return Object.freeze(references);
}

function inside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path !== "" && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

interface Selection { readonly selector: string; readonly patterns: readonly RegExp[]; readonly version: string }

export async function updateReferences(
  selections: readonly { readonly references?: VersionReferenceMap; readonly version: string; readonly option: string }[],
  cwd: string, run: Command, { tagOnly = false } = {},
): Promise<void> {
  const plan: Selection[] = [];
  for (const { references, version, option } of selections) {
    for (const [selector, patterns] of Object.entries(versionReferences(references, option, { tagOnly }) || {})) {
      plan.push({ selector, patterns, version });
    }
  }
  if (!plan.length) return;
  const root = await realpath(cwd);
  const matchers = plan.map(({ selector }) => {
    const matcher = new Minimatch(normalizedSelector(selector), MATCH_OPTIONS);
    return matcher.hasMagic() ? matcher : null;
  });
  const list = async (kind: string) => (await run("git", ["ls-files", "-z", kind])).split("\0").filter(Boolean);
  let tracked: readonly string[] = [];
  if (matchers.some(Boolean)) {
    // Git lists a file that a hook deleted without staging. One outside a sparse checkout is not listed as deleted.
    const deleted = new Set(await list("--deleted"));
    tracked = (await list("--cached")).filter((path) => !deleted.has(path));
  }
  const files = new Map<string, { path: string; selections: Selection[] }>();
  for (const [index, selection] of plan.entries()) {
    const matcher = matchers[index];
    const paths = matcher ? tracked.filter((path) => matcher.match(path)) : [normalizedSelector(selection.selector)];
    for (const path of paths) {
      if (workflowFile(path) && !tagOnly) throw workflowError(`Version reference ${selection.selector} must not update ${path}`);
      const file = files.get(path) || { path, selections: [] };
      file.selections.push(selection);
      files.set(path, file);
    }
  }
  const updates: { readonly path: string; readonly source: string; readonly updated: string }[] = [];
  for (const { path, selections: fileSelections } of files.values()) {
    const absolute = resolve(root, path);
    let canonical: string;
    try { canonical = await realpath(absolute); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Version reference file is missing: ${path}`);
      throw error;
    }
    if (!inside(root, canonical) || !(await stat(canonical)).isFile()) {
      throw new Error(`Version reference must be a regular file inside the repository: ${path}`);
    }
    const bytes = await readFile(canonical);
    const source = bytes.toString("utf8");
    if (!Buffer.from(source, "utf8").equals(bytes)) throw new Error(`Version reference file must be UTF-8 text: ${path}`);
    let updated = source;
    for (const { patterns, version } of fileSelections) {
      for (const pattern of patterns) {
        const matches = [...updated.matchAll(new RegExp(pattern.source, pattern.flags + "dg"))];
        if (!matches.length) throw new Error(`Version reference pattern ${pattern} does not match ${path}.`);
        for (const match of matches.reverse()) {
          const span = match.indices?.groups?.version;
          if (!span) throw new Error(`Version reference pattern ${pattern} did not capture a version in ${path}.`);
          // Replacing only `1.2.0` of `1.2.0-rc.1` would leave the prerelease suffix behind.
          if (/^[-+][0-9A-Za-z]/u.test(updated.slice(span[1]))) {
            throw new Error(`Version reference pattern ${pattern} captures only part of a version in ${path}; ` +
              "capture any prerelease suffix too, such as (?<version>\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?).");
          }
          updated = updated.slice(0, span[0]) + version + updated.slice(span[1]);
        }
      }
    }
    if (updated !== source && workflowFile(path)) throw workflowError(`Version references must not update ${path}`);
    updates.push({ path: canonical, source, updated });
  }
  for (const { path, source, updated } of updates) if (updated !== source) await writeFile(path, updated);
}
