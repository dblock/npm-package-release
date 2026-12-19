import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, win32 } from "node:path";
import { Minimatch } from "minimatch";
import { numericVersion } from "./command.js";
import type { Command, ReleaseIdentity } from "./contracts.js";

/** A file attached to the GitHub Release next to the project archives, as retained and recorded in the inventory. */
export interface ReleaseAssetFile {
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
}

/** The inventory attached with the release assets: the release identity and every asset but itself. */
export interface ReleaseAssetInventory extends ReleaseIdentity {
  /** The release commit the package command ran on. */
  readonly commit: string;
  readonly files: readonly ReleaseAssetFile[];
}

export interface ReleaseAssetsOptions {
  /** Repository-relative globs; each must match at least one regular file. */
  readonly files: readonly string[];
  /**
   * Runs without a shell from the repository root on the release commit, after any downloads and before the files are
   * selected. Optional when the release has downloads, whose files are then selected as they are.
   */
  readonly packageCommand?: readonly string[];
  /** Runs without a shell from the repository root against the retained copies. */
  readonly artifactCheckCommand: readonly string[];
}

/** The directory inside the artifacts directory that holds retained release assets and their inventory. */
export const ASSET_DIRECTORY = "assets";
const MATCH_OPTIONS = { dot: true, nonegate: true, nocomment: true, platform: "linux" } as const;
const PLACEHOLDERS = ["{artifact-directory}", "{release-version}", "{release-commit}"] as const;

function argv(value: unknown, option: string): readonly string[] {
  if (!Array.isArray(value) || !value.length || !value.every((part) => typeof part === "string") || !value[0]) {
    throw new Error(`ReleaseAssets ${option} must be a nonempty array of program and argument strings.`);
  }
  return Object.freeze([...value]);
}

function relativeGlob(pattern: string): boolean {
  return !pattern.includes("\0") && !pattern.includes("\\") && !isAbsolute(pattern) && !win32.isAbsolute(pattern) &&
    !pattern.startsWith("!") &&
    !pattern.split("/").some((part) => part === ".." || part === "." || part === "" || part.toLowerCase() === ".git");
}

function assetPattern(pattern: unknown): string {
  // Check every brace expansion, so that `{..,dist}/a` cannot name a parent directory.
  if (typeof pattern !== "string" || !pattern || !relativeGlob(pattern) ||
    !new Minimatch(pattern, MATCH_OPTIONS).globSet.every(relativeGlob)) {
    throw new Error("ReleaseAssets files must be repository-relative globs with / separators, outside .git and without ..");
  }
  return pattern;
}

/** Project-built files attached to the GitHub Release, selected after an optional package command. */
export class ReleaseAssets {
  readonly #files: readonly string[];
  readonly packageCommand?: readonly string[];
  readonly artifactCheckCommand: readonly string[];

  constructor(options: ReleaseAssetsOptions) {
    if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("Expected ReleaseAssets options.");
    for (const option of Object.keys(options)) {
      if (!["files", "packageCommand", "artifactCheckCommand"].includes(option)) {
        throw new Error(`Unsupported ReleaseAssets option: ${option}.`);
      }
    }
    const { files, packageCommand, artifactCheckCommand } = options;
    if (!Array.isArray(files) || !files.length) throw new Error("ReleaseAssets files must be a nonempty list of globs.");
    this.#files = Object.freeze(files.map(assetPattern));
    if (new Set(this.#files).size !== this.#files.length) throw new Error("ReleaseAssets files must be distinct.");
    if (packageCommand !== undefined) {
      this.packageCommand = argv(packageCommand, "packageCommand");
      if (this.packageCommand.some((part) => part.includes("{artifact-directory}"))) {
        throw new Error("ReleaseAssets packageCommand runs before files are retained; {artifact-directory} is for artifactCheckCommand.");
      }
    }
    this.artifactCheckCommand = argv(artifactCheckCommand, "artifactCheckCommand");
    Object.freeze(this);
  }

  /** Repository-relative globs selecting the files to attach. */
  get files(): readonly string[] { return this.#files; }
}

/** The inventory filename of a release: `NAME-VERSION.assets.json`, with `@` removed and `/` replaced by `-`. */
export function inventoryName(identity: ReleaseIdentity): string {
  numericVersion(identity.version);
  return `${identity.name.replace(/^@/u, "").replace("/", "-")}-${identity.version}.assets.json`;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Read a regular file through one handle that never follows a symbolic link, so that a swapped path cannot change what is read. */
async function regularFile(path: string, name: string): Promise<Buffer> {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new Error(`Release asset ${name} must be a regular file.`);
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile() || (await lstat(path)).isSymbolicLink()) throw new Error(`Release asset ${name} must be a regular file.`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** Whether GitHub keeps an asset name as given: it renames names with other characters or a leading or trailing period. */
function assetName(name: unknown): string {
  if (typeof name !== "string" || !/^[A-Za-z0-9_+-](?:[A-Za-z0-9._+-]*[A-Za-z0-9_+-])?$/u.test(name)) {
    throw new Error(`Release asset name ${JSON.stringify(name)} must use letters, digits, ".", "_", "+", and "-", ` +
      "without a leading or trailing period, which GitHub would rename.");
  }
  return name;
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

/** Repository-relative paths of the files the globs select; symbolic links that match are rejected. */
export async function selectAssets(cwd: string, patterns: readonly string[], exclude?: string): Promise<string[]> {
  const root = await realpath(cwd);
  const excluded = exclude ? await realpath(exclude).catch(() => null) : null;
  const matchers = patterns.map((pattern) => new Minimatch(pattern, MATCH_OPTIONS));
  // Dependencies are searched only when a glob names node_modules.
  const dependencies = patterns.some((pattern) => pattern.split("/").includes("node_modules"));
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
      const matches = matchers.some((matcher) => matcher.match(path));
      if (entry.isSymbolicLink()) {
        if (matches) throw new Error(`Release asset ${path} must be a regular file, not a symbolic link.`);
      } else if (entry.isDirectory()) {
        if (entry.name.toLowerCase() !== ".git" && (dependencies || entry.name !== "node_modules") &&
          join(root, ...path.split("/")) !== excluded) await visit(path);
      } else if (matches) {
        if (!entry.isFile()) throw new Error(`Release asset ${path} must be a regular file.`);
        found.add(path);
      }
    }
  }
  for (const pattern of patterns) {
    const base = staticBase(pattern);
    if (base) {
      const parts = base.split("/");
      for (let index = 1; index <= parts.length; index++) {
        const prefix = parts.slice(0, index).join("/");
        const info = await lstat(join(root, ...parts.slice(0, index))).catch(() => null);
        if (info?.isSymbolicLink()) throw new Error(`Release asset directory ${prefix} must not be a symbolic link.`);
      }
    }
    await visit(base);
  }
  const selected = [...found].sort();
  for (const [index, matcher] of matchers.entries()) {
    if (!selected.some((path) => matcher.match(path))) throw new Error(`ReleaseAssets files ${patterns[index]} matches no file.`);
  }
  return selected;
}

/** Expand the placeholders of a command argument. */
function expand(arg: string, values: Readonly<Record<(typeof PLACEHOLDERS)[number], string>>): string {
  return PLACEHOLDERS.reduce((result, placeholder) => result.replaceAll(placeholder, values[placeholder]), arg);
}

export interface AssetContext extends ReleaseIdentity {
  readonly cwd: string;
  /** Runs commands from the repository root with the release environment. */
  readonly run: Command;
  /** The artifacts directory, which holds the retained assets in `assets/`. */
  readonly directory: string;
  readonly commit: string;
  /** Checks that commands left no source changes. */
  readonly clean: () => Promise<void>;
  readonly log: (message: string) => void;
}

async function readInventory(path: string): Promise<{ readonly bytes: Buffer; readonly inventory: ReleaseAssetInventory }> {
  const bytes = await regularFile(path, "inventory");
  const inventory: unknown = JSON.parse(bytes.toString("utf8"));
  if (!inventory || typeof inventory !== "object" || Array.isArray(inventory) ||
    typeof (inventory as ReleaseAssetInventory).name !== "string" || typeof (inventory as ReleaseAssetInventory).version !== "string" ||
    typeof (inventory as ReleaseAssetInventory).commit !== "string" || !Array.isArray((inventory as ReleaseAssetInventory).files)) {
    throw new Error("Invalid release asset inventory.");
  }
  return { bytes, inventory: inventory as ReleaseAssetInventory };
}

function inventorySource(inventory: ReleaseAssetInventory): string {
  return JSON.stringify({
    name: inventory.name, version: inventory.version, commit: inventory.commit,
    files: inventory.files.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
  }, null, 2) + "\n";
}

/**
 * Check retained release assets against the records in the release state, whose last entry is the inventory, and
 * the inventory against the release identity and commit.
 */
export async function retainedAssets(directory: string, state: ReleaseIdentity & {
  readonly releaseCommit?: string; readonly assets?: readonly ReleaseAssetFile[];
}): Promise<void> {
  const { assets } = state;
  if (assets === undefined) return;
  if (!Array.isArray(assets) || assets.length < 2) throw new Error("Invalid retained release assets.");
  const root = join(directory, ASSET_DIRECTORY);
  const inventoryFile = inventoryName(state);
  if (assets.at(-1)!.name !== inventoryFile) throw new Error("Retained release assets must end with their inventory.");
  const present = (await readdir(root)).sort();
  const expected = assets.map((asset) => assetName(asset?.name)).sort();
  if (present.length !== expected.length || present.some((name, index) => name !== expected[index])) {
    throw new Error(`Retained release assets in ${root} differ from the release: ${present.join(", ")}.`);
  }
  for (const asset of assets) {
    const name = assetName(asset?.name);
    const bytes = await regularFile(join(root, name), name);
    if (bytes.length !== asset.size || sha256(bytes) !== asset.sha256) throw new Error(`Retained release asset ${name} changed.`);
  }
  const { inventory } = await readInventory(join(root, inventoryFile));
  if (inventory.name !== state.name || inventory.version !== state.version || inventory.commit !== state.releaseCommit ||
    JSON.stringify(inventory.files) !== JSON.stringify(assets.slice(0, -1))) {
    throw new Error("Retained release asset inventory differs from the release.");
  }
}

/**
 * Build or reuse the release assets: run the package command, select the files, copy them unchanged with an inventory
 * into `assets/` of the artifacts directory, run the artifact check command against the copies, and check them again.
 * Assets retained for the same release commit are reused without packaging again; the check still runs.
 */
export async function buildAssets(assets: ReleaseAssets, context: AssetContext): Promise<readonly ReleaseAssetFile[]> {
  const { cwd, run, directory, commit, name, version } = context;
  const root = join(directory, ASSET_DIRECTORY);
  const inventoryFile = inventoryName({ name, version });
  const env = { NPR_RELEASE_VERSION: version, NPR_RELEASE_COMMIT: commit };
  const values = { "{artifact-directory}": root, "{release-version}": version, "{release-commit}": commit };
  let records = await reusableAssets(root, inventoryFile, context);
  if (records) context.log(`[npr] reusing release assets retained for ${commit}`);
  else {
    if (assets.packageCommand) {
      const [program, ...args] = assets.packageCommand;
      await run(program, args.map((arg) => expand(arg, values)), { cwd, env });
      await context.clean();
    }
    records = await retain(cwd, assets.files, directory, root, inventoryFile, { name, version, commit });
  }
  const [program, ...args] = assets.artifactCheckCommand;
  await run(program, args.map((arg) => expand(arg, values)), { cwd, env: { ...env, NPR_ASSET_DIRECTORY: root } });
  await context.clean();
  await retainedAssets(directory, { name, version, releaseCommit: commit, assets: records });
  return records;
}

/** The records of assets retained for this release commit, or null when none are retained. */
async function reusableAssets(root: string, inventoryFile: string, context: AssetContext): Promise<readonly ReleaseAssetFile[] | null> {
  if (!await stat(root).catch(() => null)) return null;
  const existing = await readdir(root);
  const inventories = existing.filter((file) => file.endsWith(".assets.json"));
  const retained = inventories.length === 1 ? await readInventory(join(root, inventories[0])) : null;
  if (!retained) throw new Error(`Retained release assets in ${root} are incomplete; remove the directory to build them again.`);
  // Assets of another release in a reused artifacts directory are stale.
  if (inventories[0] !== inventoryFile || retained.inventory.name !== context.name || retained.inventory.version !== context.version) {
    await rm(root, { recursive: true, force: true });
    return null;
  }
  if (retained.inventory.commit !== context.commit) {
    throw new Error(`Retained release assets in ${root} were built from another release commit; remove the directory to build them again.`);
  }
  const records = Object.freeze([
    ...retained.inventory.files.map((file) => Object.freeze({ ...file })),
    Object.freeze({ name: inventoryFile, size: retained.bytes.length, sha256: sha256(retained.bytes) }),
  ]);
  await retainedAssets(context.directory, { ...context, releaseCommit: context.commit, assets: records });
  return records;
}

async function retain(cwd: string, patterns: readonly string[], directory: string, root: string, inventoryFile: string,
  identity: ReleaseIdentity & { readonly commit: string }): Promise<readonly ReleaseAssetFile[]> {
  const selected = await selectAssets(cwd, patterns, directory);
  const names = new Map<string, string>();
  for (const path of selected) {
    const name = assetName(path.split("/").at(-1));
    if (name === inventoryFile) throw new Error(`Release asset ${path} collides with the asset inventory.`);
    if (names.has(name)) throw new Error(`Release assets ${names.get(name)} and ${path} share the filename ${name}.`);
    names.set(name, path);
  }
  const staging = await mkdtemp(join(directory, ".npr-assets-"));
  try {
    const files: ReleaseAssetFile[] = [];
    for (const path of selected) {
      const name = path.split("/").at(-1)!;
      const source = join(cwd, ...path.split("/"));
      const bytes = await regularFile(source, path);
      await writeFile(join(staging, name), bytes, { flag: "wx" });
      files.push(Object.freeze({ name, size: bytes.length, sha256: sha256(bytes) }));
    }
    files.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    const inventory = Buffer.from(inventorySource({ ...identity, files }));
    await writeFile(join(staging, inventoryFile), inventory, { flag: "wx" });
    await rename(staging, root);
    return Object.freeze([...files, Object.freeze({ name: inventoryFile, size: inventory.length, sha256: sha256(inventory) })]);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
