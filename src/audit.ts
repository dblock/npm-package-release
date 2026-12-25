import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { minimatch } from "minimatch";
import type { Command } from "./contracts.js";

/** Validate `generatedFiles` globs: relative, `/`-separated patterns of packed files that the build writes instead of Git. */
export function generatedPatterns(generated: unknown): readonly string[] | undefined {
  if (generated === undefined) return undefined;
  if (!Array.isArray(generated) || generated.some((pattern) => typeof pattern !== "string" || pattern.includes("\\") ||
    pattern.split("/").some((part) => ["", ".", ".."].includes(part.trim())))) {
    throw new Error("generatedFiles must be a list of relative glob patterns with / separators, such as dist/**.");
  }
  return Object.freeze([...generated]);
}

/** A leading `!` or `#` is an ordinary character: a negated glob would exempt nearly every file from the check. */
const MATCH_OPTIONS = { dot: true, nonegate: true, nocomment: true } as const;

async function packedFiles(root: string, prefix = ""): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await packedFiles(root, path));
    else if (entry.isFile()) files.push(path);
    else throw new Error(`npm package entry ${path} must be a regular file.`);
  }
  return files;
}

/**
 * Checks that every file in an npm tarball is a regular file whose bytes match its blob in Git at `commit`, like
 * ruby-gem-release's `Package::ContentAudit`. Files that match `generatedFiles`, or lie under a download directory, are
 * build output and need not be in Git. `prefix` is the package directory inside the repository, if not its root.
 * A file whose raw bytes differ is hashed again by Git with its attributes, so line endings that Git converts on
 * checkout, as with `core.autocrlf`, still match.
 */
export async function auditPackage(archive: string, { run, commit, generated = [], downloads = [], prefix = "" }: {
  readonly run: Command;
  readonly commit: string;
  readonly generated?: readonly string[];
  readonly downloads?: readonly string[];
  readonly prefix?: string;
}): Promise<void> {
  const tree = new Map<string, string>();
  for (const entry of (await run("git", ["ls-tree", "-r", "-z", "--full-tree", commit])).split("\0").filter(Boolean)) {
    const [info, path] = [entry.slice(0, entry.indexOf("\t")), entry.slice(entry.indexOf("\t") + 1)];
    const [mode, type, object] = info.split(" ");
    if (type === "blob" && mode !== "120000") tree.set(path, object);
  }
  const allowed = (path: string, repository: string) => generated.some((pattern) => minimatch(path, pattern, MATCH_OPTIONS)) ||
    downloads.some((directory) => repository.startsWith(`${directory.replace(/\/+$/u, "")}/`));
  const temporary = await mkdtemp(join(tmpdir(), "npr-audit-"));
  try {
    await run("tar", ["-xf", archive, "-C", temporary]);
    const root = join(temporary, "package");
    if (!(await stat(root).catch(() => null))?.isDirectory()) throw new Error("npm tarball has no package directory.");
    const missing: string[] = [];
    const differing: string[] = [];
    for (const path of (await packedFiles(root)).sort()) {
      const repository = prefix ? `${prefix}/${path}` : path;
      if (allowed(path, repository)) continue;
      const object = tree.get(repository);
      if (object === undefined) { missing.push(path); continue; }
      const file = join(root, ...path.split("/"));
      const bytes = await readFile(file);
      const blob = createHash(object.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      if (blob !== object && (await run("git", ["hash-object", `--path=${repository}`, "--", file])).trim() !== object) differing.push(path);
    }
    const at = commit.slice(0, 12);
    const problems = [
      ...(missing.length ? [`npm package files are not in Git at ${at}: ${missing.join(", ")}. ` +
        "Commit source files, or list build output in generatedFiles, such as generatedFiles: [\"dist/**\"]."] : []),
      ...(differing.length ? [`npm package files differ from Git at ${at}: ${differing.join(", ")}. ` +
        "Commit them before the release, or list build output in generatedFiles."] : []),
    ];
    if (problems.length) throw new Error(problems.join(" "));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
