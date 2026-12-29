import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, win32 } from "node:path";
import { Minimatch } from "minimatch";

export const MATCH_OPTIONS = { dot: true, nonegate: true, nocomment: true, platform: "linux" } as const;

/** Whether a glob names only paths inside the repository and outside `.git`, with `/` separators. */
export function relativeGlob(pattern: string): boolean {
  return !pattern.includes("\0") && !pattern.includes("\\") && !isAbsolute(pattern) && !win32.isAbsolute(pattern) &&
    !pattern.split("/").some((part) => part === ".." || part === "." || part === "" || part.toLowerCase() === ".git");
}

/** The leading directory of a glob that holds every file it can match. */
function staticBase(pattern: string): string {
  const parts = pattern.split("/");
  const fixed: string[] = [];
  for (const part of parts.slice(0, -1)) {
    if (/[*?[\]{}()!+@]/u.test(part)) break;
    fixed.push(part);
  }
  return fixed.join("/");
}

/** A glob and what it matches. */
export interface FilePattern { readonly pattern: string; readonly matches: (path: string) => boolean }

/**
 * Repository-relative paths of the files that the globs select, sorted. A symbolic link that matches and a glob without
 * a file are errors. `label` names a file in errors, and `unmatched` is the error for a glob. `exclude` is searched only if a glob starts with it.
 */
export async function findFiles(cwd: string, patterns: readonly FilePattern[], { label, unmatched, exclude }: {
  readonly label: string; readonly unmatched: (pattern: string) => string; readonly exclude?: string;
}): Promise<string[]> {
  const root = await realpath(cwd);
  const excluded = exclude ? await realpath(exclude).catch(() => null) : null;
  // Dependencies are searched only when a glob names node_modules.
  const dependencies = patterns.some(({ pattern }) => pattern.split("/").includes("node_modules"));
  const found = new Set<string>();
  const visited = new Set<string>();
  async function visit(directory: string): Promise<void> {
    if (visited.has(directory)) return;
    visited.add(directory);
    let entries;
    try { entries = await readdir(join(root, ...directory.split("/").filter(Boolean)), { withFileTypes: true }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return;
      throw error;
    }
    for (const entry of entries) {
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      const matched = patterns.some(({ matches }) => matches(path));
      if (entry.isSymbolicLink()) {
        if (matched) throw new Error(`${label} ${path} must be a regular file, not a symbolic link.`);
      } else if (entry.isDirectory()) {
        if (entry.name.toLowerCase() !== ".git" && (dependencies || entry.name !== "node_modules") &&
          join(root, ...path.split("/")) !== excluded) await visit(path);
      } else if (matched) {
        if (!entry.isFile()) throw new Error(`${label} ${path} must be a regular file.`);
        found.add(path);
      }
    }
  }
  for (const { pattern } of patterns) {
    const base = staticBase(pattern);
    if (base) {
      const parts = base.split("/");
      for (let index = 1; index <= parts.length; index++) {
        const prefix = parts.slice(0, index).join("/");
        const info = await lstat(join(root, ...parts.slice(0, index))).catch(() => null);
        if (info?.isSymbolicLink()) throw new Error(`${label} directory ${prefix} must not be a symbolic link.`);
      }
    }
    await visit(base);
  }
  const selected = [...found].sort();
  for (const { pattern, matches } of patterns) {
    if (!selected.some(matches)) throw new Error(unmatched(pattern));
  }
  return selected;
}

/** What is wrong with the syntax of a glob, which `minimatch` would take for a name. */
function malformed(pattern: string): string | undefined {
  let braces = 0;
  for (let index = 0; index < pattern.length; index++) {
    if (pattern[index] === "[") {
      const end = pattern.indexOf("]", index + (pattern[index + 1] === "!" ? 3 : 2));
      if (end < 0 || pattern.slice(index, end).includes("/")) return "has a [ that is not closed";
      index = end;
    } else if (pattern[index] === "{") braces++;
    else if (pattern[index] === "}" && braces) braces--;
  }
  return braces ? "has a { that is not closed" : undefined;
}

/**
 * Check a glob of the configuration, which `label` names in errors. It also matches a file whose name is the glob itself,
 * such as `[id].json`.
 */
export function filePattern(pattern: unknown, label: string): FilePattern {
  if (typeof pattern !== "string" || !pattern) throw new Error(`${label} must be a file or glob, not ${JSON.stringify(pattern)}.`);
  const syntax = malformed(pattern);
  if (syntax) throw new Error(`${label} ${pattern} ${syntax}.`);
  const matcher = new Minimatch(pattern, { ...MATCH_OPTIONS, noext: true });
  // Check every brace expansion, so that `{..,build}/a` cannot name a parent directory.
  if (!relativeGlob(pattern) || !matcher.globSet.every(relativeGlob)) {
    throw new Error(`${label} ${pattern} must be a file or glob inside the repository, with / separators, outside .git and without . or .. segments.`);
  }
  if (matcher.globSet.some((glob) => glob.split("/").some((part) => part.includes("**") && part !== "**"))) {
    throw new Error(`${label} ${pattern} has a ** that is not a whole path segment.`);
  }
  return Object.freeze({ pattern, matches: (path: string) => path === pattern || matcher.match(path) });
}
