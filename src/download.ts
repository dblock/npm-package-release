import { knownOptions } from "./command.js";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep, win32 } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { Minimatch } from "minimatch";
import { githubRepository } from "./services.js";
import type { Command, Environment } from "./contracts.js";

/** The largest single download: an artifact ZIP, a release asset, a URL's file, or a ZIP's extracted files. */
export const DOWNLOAD_LIMIT = 1024 ** 3;
const JSON_LIMIT = 16 * 1024 * 1024;
const REDIRECTS = 5;
const PAGES = 100;
const TIMEOUT = 30 * 60 * 1000;
/** This library's own recovery and diagnostic artifacts, which a download never matches. */
const RESERVED_ARTIFACTS = "npm-release-";
const RECORD = "downloads.json";
/** The largest total of all downloaded files and extracted artifacts. */
export const TOTAL_DOWNLOAD_LIMIT = 4 * DOWNLOAD_LIMIT;

export interface DownloadedFile {
  readonly name: string;
  readonly bytes: Uint8Array;
}

export interface DownloaderContext {
  readonly cwd: string;
  readonly run: Command;
  readonly env: Environment;
}

/** Fetches files for downloads, checking the sizes and digests that each source publishes. */
export interface Downloader {
  bind?(context: DownloaderContext): Downloader;
  /**
   * Every artifact of the current run whose name matches, as ZIP bytes, one at a time. Implementations check the whole
   * selection before yielding the first file.
   */
  artifacts(matches: (name: string) => boolean): AsyncIterable<DownloadedFile>;
  /** Every uploaded asset of this repository's published release `tag` whose name matches, one at a time. */
  releaseAssets(tag: string, matches: (name: string) => boolean): AsyncIterable<DownloadedFile>;
  /** The file at an HTTPS URL, without credentials. */
  url(url: string): Promise<Uint8Array>;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * A path part that every platform writes as named: no separators, `:`, control characters, trailing dot or space,
 * Windows device names, `.`, `..`, or `.git`.
 */
function portable(part: string): boolean {
  return part !== "" && part !== "." && part !== ".." && !/[/\\:\0-\x1f\x7f]/u.test(part) && !/[. ]$/u.test(part) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/iu.test(part) && part.toLowerCase() !== ".git";
}

/** A file name without directories that every platform writes as named. */
export function filename(value: unknown): value is string {
  return typeof value === "string" && portable(value);
}

function directoryOption(into: unknown): string {
  const path = typeof into === "string" ? into.replace(/\/$/u, "") : into;
  if (typeof path !== "string" || !path || isAbsolute(path) || win32.isAbsolute(path) || !path.split("/").every(portable)) {
    throw new Error("Download into must be a repository-relative directory with / separators, outside .git.");
  }
  return path;
}

function patternOption(value: unknown, option: string): string {
  if (typeof value !== "string" || !value || /[\0-\x1f]/u.test(value)) throw new Error(`${option} must be a name or glob.`);
  return value;
}

/** The options of a download class, rejecting anything else for JavaScript callers. */
function downloadOptions<T extends object>(type: string, options: T, allowed: readonly string[]): T {
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error(`Expected ${type} options.`);
  for (const option of Object.keys(options)) {
    if (!allowed.includes(option)) throw new Error(`Unsupported ${type} option: ${option}.`);
  }
  return options;
}

/** Matches a name exactly, or as a glob when it contains `*`, `?`, `[`, or `{`. */
export function nameMatcher(pattern: string): (name: string) => boolean {
  if (!/[*?[{]/u.test(pattern)) return (name) => name === pattern;
  const matcher = new Minimatch(pattern, { dot: true, nonegate: true, nocomment: true, platform: "linux" });
  return (name) => matcher.match(name);
}

/** A downloaded file under the repository root, as recorded for reuse. */
export interface DownloadRecordFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

/** Writes downloaded files under the repository root: files never overwrite each other, and their total size is bounded. */
export class DownloadWriter {
  readonly #root: string;
  readonly #directories: ReadonlySet<string>;
  readonly #limit: number;
  readonly #files: DownloadRecordFile[] = [];
  #total = 0;

  /** Writes only under `directories`, the checked `into` directories. */
  constructor(root: string, directories: readonly string[], limit = TOTAL_DOWNLOAD_LIMIT) {
    this.#root = root;
    this.#directories = new Set(directories);
    this.#limit = limit;
  }

  #path(into: string, parts: readonly string[]): string {
    if (!this.#directories.has(into) || !parts.length || !parts.every(portable)) {
      throw new Error(`Downloads cannot write ${JSON.stringify([into, ...parts].join("/"))}.`);
    }
    return join(this.#root, ...into.split("/"), ...parts);
  }

  /** The files written so far, with their sizes and SHA-256 digests. */
  get files(): readonly DownloadRecordFile[] { return [...this.#files]; }

  /** Write a new file at `into/...parts` and return its repository-relative path. */
  async write(into: string, parts: readonly string[], bytes: Uint8Array): Promise<string> {
    const path = this.#path(into, parts);
    const shown = [into, ...parts].join("/");
    this.#total += bytes.length;
    if (this.#total > this.#limit) throw new Error("Downloads exceed the total download limit.");
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes, { flag: "wx" });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOTDIR" || code === "EISDIR") throw new Error(`Downloads collide at ${shown}.`);
      throw error;
    }
    this.#files.push(Object.freeze({ path: shown, size: bytes.length, sha256: sha256(bytes) }));
    return shown;
  }

  /** Create the directory `into/...parts`. */
  async directory(into: string, parts: readonly string[]): Promise<void> {
    const path = this.#path(into, parts);
    try { await mkdir(path, { recursive: true }); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOTDIR") throw new Error(`Downloads collide at ${[into, ...parts].join("/")}.`);
      throw error;
    }
  }
}

/**
 * One file source and the directory that receives its files. Use `ArtifactDownload`, `ReleaseAssetDownload`, or
 * `UrlDownload`.
 */
export abstract class Download {
  /** Repository-relative directory ignored by Git, empty or absent, that receives the files. */
  readonly into: string;

  constructor({ into }: { readonly into: string }) {
    if (new.target === Download) throw new Error("Download is abstract; use ArtifactDownload, ReleaseAssetDownload, or UrlDownload.");
    this.into = directoryOption(into);
  }

  /** Fetch the files with `downloader` and write them into `into` with `writer`. */
  abstract download(downloader: Downloader, writer: DownloadWriter, log: (message: string) => void): Promise<void>;
}

/**
 * Every artifact of the current GitHub Actions run whose name matches `name`, a name or a glob, each ZIP extracted into
 * `into`. The release workflow's own `npm-release-*` artifacts never match.
 */
export class ArtifactDownload extends Download {
  readonly name: string;

  constructor(options: { readonly name: string; readonly into: string }) {
    const { name, into } = downloadOptions("ArtifactDownload", options, ["name", "into"]);
    super({ into });
    this.name = patternOption(name, "ArtifactDownload name");
    Object.freeze(this);
  }

  async download(downloader: Downloader, writer: DownloadWriter, log: (message: string) => void): Promise<void> {
    const matches = nameMatcher(this.name);
    let count = 0;
    for await (const artifact of downloader.artifacts((name) => !name.startsWith(RESERVED_ARTIFACTS) && matches(name))) {
      count++;
      await extractArtifact(writer, this.into, artifact);
      log(`[npr] downloaded artifact ${artifact.name} into ${this.into}`);
    }
    if (!count) throw new Error(`No artifact of this run matches ${this.name}.`);
  }
}

/** Every uploaded asset of this repository's published release `tag` whose name matches `name`, a name or a glob. */
export class ReleaseAssetDownload extends Download {
  readonly tag: string;
  readonly name: string;

  constructor(options: { readonly tag: string; readonly name: string; readonly into: string }) {
    const { tag, name, into } = downloadOptions("ReleaseAssetDownload", options, ["tag", "name", "into"]);
    super({ into });
    if (typeof tag !== "string" || !tag.trim() || /[\0-\x1f\x7f]/u.test(tag)) throw new Error("ReleaseAssetDownload tag must be a tag.");
    this.tag = tag;
    this.name = patternOption(name, "ReleaseAssetDownload name");
    Object.freeze(this);
  }

  async download(downloader: Downloader, writer: DownloadWriter, log: (message: string) => void): Promise<void> {
    let count = 0;
    for await (const asset of downloader.releaseAssets(this.tag, nameMatcher(this.name))) {
      count++;
      if (!filename(asset.name)) throw new Error(`Release ${this.tag} has an asset with an unsafe name.`);
      await writer.write(this.into, [asset.name], asset.bytes);
      log(`[npr] downloaded asset ${asset.name} of release ${this.tag} into ${this.into}`);
    }
    if (!count) throw new Error(`No asset of release ${this.tag} matches ${this.name}.`);
  }
}

/**
 * One HTTPS file, saved as `name`, which defaults to the last path segment of the URL. The download fails unless its
 * SHA-256 equals `sha256`.
 */
export class UrlDownload extends Download {
  readonly url: string;
  readonly sha256: string;
  readonly name: string;

  constructor(options: { readonly url: string; readonly sha256: string; readonly name?: string; readonly into: string }) {
    const { url, sha256: digest, name, into } = downloadOptions("UrlDownload", options, ["url", "sha256", "name", "into"]);
    super({ into });
    let parsed: URL | undefined;
    try { parsed = typeof url === "string" ? new URL(url) : undefined; } catch { /* Reported below. */ }
    if (!parsed || parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password || url.includes("#")) {
      throw new Error("UrlDownload url must be an HTTPS URL without credentials or a fragment.");
    }
    if (typeof digest !== "string" || !/^[0-9a-fA-F]{64}$/u.test(digest)) {
      throw new Error("UrlDownload requires a 64-digit hexadecimal sha256.");
    }
    let file = name;
    if (file === undefined) {
      try { file = decodeURIComponent(parsed.pathname.split("/").at(-1)!); } catch { file = ""; }
    }
    if (!filename(file)) throw new Error("UrlDownload needs a file name: set name when the URL path does not end in one.");
    this.url = parsed.href;
    this.sha256 = digest.toLowerCase();
    this.name = file;
    Object.freeze(this);
  }

  async download(downloader: Downloader, writer: DownloadWriter, log: (message: string) => void): Promise<void> {
    const bytes = await downloader.url(this.url);
    if (sha256(bytes) !== this.sha256) throw new Error(`Download ${this.name} has a different SHA-256 than its sha256.`);
    await writer.write(this.into, [this.name], bytes);
    log(`[npr] downloaded ${this.name} into ${this.into}`);
  }
}

interface ZipFile {
  readonly path: string;
  readonly directory: boolean;
  readonly method: number;
  readonly crc: number;
  readonly size: number;
  readonly data: Uint8Array;
}

function zipPath(artifact: string, path: string): string[] {
  const parts = path.split("/");
  if (!path || path.startsWith("/") || win32.isAbsolute(path) || !parts.every(portable)) {
    throw new Error(`Artifact ${artifact} has an unsafe file path: ${JSON.stringify(path)}.`);
  }
  return parts;
}

/** The entries of a ZIP archive without ZIP64 or encryption, rejecting anything that is not a regular file or directory. */
export function zipFiles(artifact: string, data: Uint8Array): ZipFile[] {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const invalid = () => new Error(`Artifact ${artifact} is not a valid ZIP.`);
  let end = -1;
  for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 22 - 0xffff); index--) {
    if (bytes.readUInt32LE(index) === 0x06054b50) { end = index; break; }
  }
  if (end < 0) throw invalid();
  const count = bytes.readUInt16LE(end + 10);
  const size = bytes.readUInt32LE(end + 12);
  let cursor = bytes.readUInt32LE(end + 16);
  if (count === 0xffff || size === 0xffffffff || cursor === 0xffffffff) throw new Error(`Artifact ${artifact} needs ZIP64, which is not supported.`);
  if (cursor + size > end) throw invalid();
  const files: ZipFile[] = [];
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || bytes.readUInt32LE(cursor) !== 0x02014b50) throw invalid();
    const madeBy = bytes.readUInt16LE(cursor + 4);
    const flags = bytes.readUInt16LE(cursor + 8);
    const method = bytes.readUInt16LE(cursor + 10);
    const crc = bytes.readUInt32LE(cursor + 16);
    const compressed = bytes.readUInt32LE(cursor + 20);
    const uncompressed = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const external = bytes.readUInt32LE(cursor + 38);
    const offset = bytes.readUInt32LE(cursor + 42);
    const path = bytes.toString("utf8", cursor + 46, cursor + 46 + nameLength);
    cursor += 46 + nameLength + bytes.readUInt16LE(cursor + 30) + bytes.readUInt16LE(cursor + 32);
    if (cursor > end) throw invalid();
    if (flags & 0x1) throw new Error(`Artifact ${artifact} is encrypted.`);
    if (compressed === 0xffffffff || uncompressed === 0xffffffff || offset === 0xffffffff) {
      throw new Error(`Artifact ${artifact} needs ZIP64, which is not supported.`);
    }
    const directory = path.endsWith("/");
    zipPath(artifact, directory ? path.slice(0, -1) : path);
    const type = (madeBy >> 8) === 3 ? (external >>> 16) & 0o170000 : 0;
    if (type !== 0 && type !== (directory ? 0o040000 : 0o100000)) {
      throw new Error(`Artifact ${artifact} contains ${path}, which is not a regular file.`);
    }
    if (method !== 0 && method !== 8) throw new Error(`Artifact ${artifact} uses an unsupported compression method for ${path}.`);
    if (offset + 30 > bytes.length || bytes.readUInt32LE(offset) !== 0x04034b50) throw invalid();
    const start = offset + 30 + bytes.readUInt16LE(offset + 26) + bytes.readUInt16LE(offset + 28);
    if (start + compressed > bytes.length || (method === 0 && compressed !== uncompressed)) throw invalid();
    files.push({ path, directory, method, crc, size: uncompressed, data: bytes.subarray(start, start + compressed) });
  }
  return files;
}

/** Extract an artifact's regular files into `into`, bounding the total size and never overwriting a file. */
export async function extractArtifact(writer: DownloadWriter, into: string, artifact: DownloadedFile, limit = DOWNLOAD_LIMIT): Promise<void> {
  const files = zipFiles(artifact.name, artifact.bytes);
  const total = files.reduce((sum, file) => sum + (file.directory ? 0 : file.size), 0);
  if (total > limit) throw new Error(`Artifact ${artifact.name} expands beyond the download limit.`);
  for (const file of files) {
    const parts = zipPath(artifact.name, file.directory ? file.path.slice(0, -1) : file.path);
    if (file.directory) {
      await writer.directory(into, parts);
      continue;
    }
    let content: Uint8Array;
    try { content = file.method === 0 ? file.data : inflateRawSync(file.data, { maxOutputLength: Math.max(file.size, 1) }); } catch {
      throw new Error(`Artifact ${artifact.name} is not a valid ZIP.`);
    }
    if (content.length !== file.size || crc32(content) !== file.crc) throw new Error(`Artifact ${artifact.name} is not a valid ZIP.`);
    await writer.write(into, parts, content);
  }
}

/** Whether Git ignores files under `into`, which may not exist yet. */
async function ignored(run: Command, cwd: string, into: string): Promise<boolean> {
  // A file inside the directory matches directory-only patterns, such as `/dist/`, before it exists.
  try {
    await run("git", ["check-ignore", "--quiet", "--no-index", "--", `${into}/npr-download`], { cwd });
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

/** Check a directory before anything downloads: ignored by Git, inside the repository, not through a file or link. */
async function inspectDirectory(cwd: string, into: string, run: Command): Promise<boolean> {
  let path = cwd;
  let exists = true;
  for (const part of into.split("/")) {
    path = join(path, part);
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info) { exists = false; break; }
    if (!info.isDirectory()) throw new Error(`Download directory ${into} must not pass through a file or symbolic link.`);
  }
  if (!await ignored(run, cwd, into)) throw new Error(`Download directory ${into} must be ignored by Git.`);
  return exists && (await readdir(path)).length > 0;
}

interface DownloadRecord {
  readonly commit: string;
  readonly downloads: readonly unknown[];
  readonly files: readonly DownloadRecordFile[];
}

/** The configured downloads, so that a record made for other downloads on the same commit is not reused. */
function describe(downloads: readonly Download[]): unknown[] {
  return downloads.map((entry) => ({ type: entry.constructor.name, ...entry }));
}

async function directoryFiles(cwd: string, into: string): Promise<string[] | null> {
  const files: string[] = [];
  async function visit(directory: string): Promise<boolean> {
    for (const entry of await readdir(join(cwd, ...directory.split("/")), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) { if (!await visit(path)) return false; } else if (entry.isFile()) files.push(path);
      else return false;
    }
    return true;
  }
  return await visit(into) ? files : null;
}

/**
 * Whether the directories hold exactly the files that an earlier download for this release commit recorded: `null`
 * without such a record, otherwise whether they are unchanged.
 */
async function reusable(cwd: string, record: string, commit: string, downloads: readonly Download[],
  directories: readonly string[]): Promise<boolean | null> {
  let saved: DownloadRecord;
  try { saved = JSON.parse(await readFile(record, "utf8")); } catch { return null; }
  if (!saved || saved.commit !== commit || JSON.stringify(saved.downloads) !== JSON.stringify(describe(downloads)) ||
    !Array.isArray(saved.files)) return null;
  const found = new Set<string>();
  for (const into of directories) {
    const files = await directoryFiles(cwd, into).catch(() => null);
    if (!files) return false;
    for (const file of files) found.add(file);
  }
  const present = [...found];
  if (present.length !== saved.files.length) return false;
  const recorded = new Map(saved.files.map((file) => [file.path, file]));
  for (const path of present) {
    const file = recorded.get(path);
    if (!file) return false;
    const bytes = await readFile(join(cwd, ...path.split("/")));
    if (bytes.length !== file.size || sha256(bytes) !== file.sha256) return false;
  }
  return true;
}

export interface DownloadContext {
  readonly cwd: string;
  readonly run: Command;
  /** The artifacts directory, which records what was downloaded for the release commit. */
  readonly directory: string;
  readonly commit: string;
  readonly downloader: Downloader;
  readonly log: (message: string) => void;
}

function inside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

/**
 * Download every entry into its directory, checking every directory before anything downloads. Files downloaded for
 * the same release commit by an earlier command, such as `npr prepare`, are reused when they are still unchanged.
 */
export async function downloadFiles(downloads: readonly Download[], context: DownloadContext): Promise<void> {
  const { cwd, run, directory, commit, downloader, log } = context;
  const record = join(directory, RECORD);
  const directories = [...new Set(downloads.map(({ into }) => into))];
  const occupied: string[] = [];
  for (const into of directories) if (await inspectDirectory(cwd, into, run)) occupied.push(into);
  const reuse = occupied.length ? await reusable(cwd, record, commit, downloads, directories) : null;
  if (reuse) {
    log(`[npr] reusing files downloaded for ${commit}`);
    return;
  }
  if (reuse === false) {
    throw new Error(`Files in ${occupied.join(", ")} changed after they were downloaded for this release commit. ` +
      "Commands must not write into download directories; remove them to download again.");
  }
  if (occupied.length) {
    throw new Error(`Download directory ${occupied[0]} must be empty or absent; remove it to retry a failed download.`);
  }
  await rm(record, { force: true });
  const root = await realpath(cwd);
  const writer = new DownloadWriter(root, directories);
  for (const entry of downloads) {
    const target = join(root, ...entry.into.split("/"));
    await mkdir(target, { recursive: true });
    if (!inside(root, await realpath(target))) throw new Error(`Download directory ${entry.into} must stay inside the repository.`);
    await entry.download(downloader, writer, log);
  }
  const files = [...writer.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const saved: DownloadRecord = { commit, downloads: describe(downloads), files };
  await writeFile(record, JSON.stringify(saved, null, 2) + "\n");
}

export interface GitHubDownloaderOptions {
  /** The GitHub API; `GITHUB_API_URL` or `https://api.github.com` by default. */
  readonly apiUrl?: string;
  /** The owner/repository; `GITHUB_REPOSITORY` or the package `repository` URL by default. */
  readonly repository?: string;
  readonly cwd?: string;
  readonly run?: Command;
  readonly env?: Environment;
}

interface ResponseError extends Error { readonly status?: number }

/**
 * Where the testing subpath's `withDownloader` keeps a downloader on a configuration. It is a symbol, so it never
 * appears as a configuration key, and it is not exported from the package.
 */
export const TEST_DOWNLOADER = Symbol("npr-test-downloader");

/** The downloader for a release: the one `withDownloader` set for a test, or `GitHubDownloader`, bound to the release. */
export function releaseDownloader(config: object, context: DownloaderContext): Downloader {
  const configured = (config as { readonly [TEST_DOWNLOADER]?: Downloader })[TEST_DOWNLOADER] ?? new GitHubDownloader();
  return configured.bind ? configured.bind(Object.freeze({ ...context })) : configured;
}

/** Lets the testing subpath allow plain HTTP to loopback addresses; not exported from the package. */
export const LOOPBACK = Symbol("npr-loopback-http");

/**
 * Downloads from GitHub and HTTPS URLs. GitHub requests send `GH_TOKEN`, then `GITHUB_TOKEN`, then `gh auth token`, only
 * to the API; redirects, such as to signed storage, and URL downloads never receive credentials.
 */
export class GitHubDownloader implements Downloader {
  readonly apiUrl?: string;
  readonly repository?: string;
  readonly #loopback: boolean;
  readonly #context?: DownloaderContext;
  #token?: Promise<string>;

  constructor(options: GitHubDownloaderOptions = {}, loopback?: typeof LOOPBACK) {
    knownOptions("GitHubDownloader", options, ["apiUrl", "repository", "cwd", "run", "env"]);
    const { apiUrl, repository, cwd, run, env } = options;
    if (repository !== undefined && (typeof repository !== "string" || !/^[\w.-]+\/[\w.-]+$/u.test(repository))) {
      throw new Error("Configure a GitHub owner/repository.");
    }
    this.apiUrl = apiUrl;
    this.repository = repository;
    this.#loopback = loopback === LOOPBACK;
    if (apiUrl !== undefined) this.allowed(this.base(apiUrl), "GitHub API URL");
    if (cwd !== undefined && run !== undefined && env !== undefined) this.#context = Object.freeze({ cwd, run, env });
  }

  bind({ cwd, run, env }: DownloaderContext): GitHubDownloader {
    return new GitHubDownloader({ apiUrl: this.apiUrl, repository: this.repository, cwd, run, env },
      this.#loopback ? LOOPBACK : undefined);
  }

  private get context(): DownloaderContext {
    if (!this.#context) throw new Error("GitHubDownloader needs a release context.");
    return this.#context;
  }

  private base(url: string): URL {
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error("Invalid GitHub API URL."); }
    return new URL(parsed.href.endsWith("/") ? parsed.href : `${parsed.href}/`);
  }

  /** The host that `gh auth token` selects: github.com for its API, otherwise the API host. */
  private host(): string {
    const { host } = this.api("");
    return host === "api.github.com" ? "github.com" : host;
  }

  private api(path: string): URL {
    return new URL(path, this.base(this.apiUrl ?? this.context.env.GITHUB_API_URL ?? "https://api.github.com"));
  }

  private allowed(url: URL, what = "Download location"): void {
    const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    if (url.username || url.password || !(url.protocol === "https:" || (this.#loopback && url.protocol === "http:" && loopback))) {
      throw new Error(`${what} is not an allowed HTTPS URL.`);
    }
  }

  private token(): Promise<string> {
    const { env, run, cwd } = this.context;
    this.#token ??= (async () => {
      const token = env.GH_TOKEN || env.GITHUB_TOKEN ||
        (await run("gh", ["auth", "token", "--hostname", this.host()], { cwd }).catch(() => "")).trim();
      if (!token) throw new Error("GitHub downloads require GH_TOKEN, GITHUB_TOKEN, or gh auth.");
      return token;
    })();
    return this.#token;
  }

  private async owner(): Promise<string> {
    const { env, cwd } = this.context;
    const repository = this.repository ?? env.GITHUB_REPOSITORY ??
      githubRepository(JSON.parse(await readFile(join(cwd, "package.json"), "utf8")));
    if (!repository || !/^[\w.-]+\/[\w.-]+$/u.test(repository)) {
      throw new Error("GitHub downloads require a GitHub repository; set an HTTPS GitHub repository URL.");
    }
    return repository;
  }

  /** GET a URL, sending the token only with the first request and following at most five redirects. */
  private async get(url: URL, { accept, limit, authorized }: { accept: string; limit: number; authorized: boolean }): Promise<Buffer> {
    let location = url;
    let token = authorized ? await this.token() : undefined;
    for (let redirect = 0; redirect <= REDIRECTS; redirect++) {
      this.allowed(location);
      const response = await fetch(location, {
        redirect: "manual", signal: AbortSignal.timeout(TIMEOUT),
        headers: {
          Accept: accept, "User-Agent": "npm-package-release",
          ...(token ? { Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" } : {}),
        },
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const next = response.headers.get("location");
        if (!next) throw new Error("Download redirect has no location.");
        location = new URL(next, location);
        // Credentials never follow a redirect, such as to signed storage.
        token = undefined;
        continue;
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        throw Object.assign(new Error(`Download from ${location.host} failed with HTTP ${response.status}.`), { status: response.status });
      }
      const length = Number(response.headers.get("content-length"));
      if (length > limit) {
        await response.body?.cancel();
        throw new Error(`Download from ${location.host} exceeds the size limit.`);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (size > limit) throw new Error(`Download from ${location.host} exceeds the size limit.`);
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    }
    throw new Error("Download exceeded the redirect limit.");
  }

  private async json(path: string): Promise<unknown> {
    const body = await this.get(this.api(path), { accept: "application/vnd.github+json", limit: JSON_LIMIT, authorized: true });
    try { return JSON.parse(body.toString("utf8")); } catch { throw new Error("Invalid GitHub API response."); }
  }

  private async pages(path: string, key: string | null): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    for (let page = 1; page <= PAGES; page++) {
      const listed = await this.json(`${path}?per_page=100&page=${page}`) as Record<string, unknown>;
      const values = key ? listed?.[key] : listed;
      if (!Array.isArray(values) || values.some((value) => !value || typeof value !== "object")) throw new Error("Invalid GitHub API listing.");
      items.push(...values);
      if (values.length < 100) return items;
    }
    throw new Error("GitHub listing exceeded the page limit.");
  }

  async *artifacts(matches: (name: string) => boolean): AsyncIterable<DownloadedFile> {
    const { env } = this.context;
    const runId = env.GITHUB_RUN_ID;
    if (!runId || !/^[1-9]\d*$/u.test(runId)) throw new Error("Artifact downloads require a GitHub Actions run: GITHUB_RUN_ID is not set.");
    const repository = this.repository ?? env.GITHUB_REPOSITORY;
    if (!repository) throw new Error("Artifact downloads require a GitHub Actions run: GITHUB_REPOSITORY is not set.");
    const selected: { id: number; name: string; size: number; digest?: unknown }[] = [];
    for (const artifact of await this.pages(`repos/${repository}/actions/runs/${runId}/artifacts`, "artifacts")) {
      const { id, name, expired, size_in_bytes: size, digest } = artifact;
      const run = (artifact.workflow_run as { id?: unknown } | undefined)?.id;
      if (!Number.isSafeInteger(id) || (id as number) <= 0 || typeof name !== "string" || String(run) !== runId) {
        throw new Error("GitHub listed an artifact of another run.");
      }
      if (!matches(name)) continue;
      if (expired !== false) throw new Error(`Artifact ${name} has expired.`);
      if (!Number.isSafeInteger(size) || (size as number) <= 0 || (size as number) > DOWNLOAD_LIMIT) {
        throw new Error(`Artifact ${name} is empty or too large.`);
      }
      if (selected.some((other) => other.name === name)) throw new Error(`This run has more than one artifact named ${name}.`);
      selected.push({ id: id as number, name, size: size as number, digest });
    }
    for (const { id, name, size, digest } of selected) {
      let bytes: Buffer;
      try {
        bytes = await this.get(this.api(`repos/${repository}/actions/artifacts/${id}/zip`), { accept: "application/vnd.github+json", limit: size, authorized: true });
      } catch (error) {
        // GitHub can list an artifact before it serves the ZIP, which the prepublication check waits for.
        if ((error as ResponseError).status === 404) throw Object.assign(error as Error, { unseenArtifact: true });
        throw error;
      }
      if (bytes.length !== size) throw new Error(`Artifact ${name} differs from its listed size.`);
      if (digest !== undefined && digest !== null && digest !== `sha256:${sha256(bytes)}`) throw new Error(`Artifact ${name} differs from its digest.`);
      yield Object.freeze({ name, bytes });
    }
  }

  async *releaseAssets(tag: string, matches: (name: string) => boolean): AsyncIterable<DownloadedFile> {
    const repository = await this.owner();
    let release: Record<string, unknown>;
    try { release = await this.json(`repos/${repository}/releases/tags/${encodeURIComponent(tag)}`) as Record<string, unknown>; } catch (error) {
      if ((error as ResponseError).status === 404) throw new Error(`This repository has no published release ${tag}.`);
      throw error;
    }
    if (!release || typeof release !== "object" || release.tag_name !== tag || release.draft !== false ||
      !Number.isSafeInteger(release.id) || (release.id as number) <= 0) {
      throw new Error(`GitHub returned a release other than the published ${tag}.`);
    }
    const selected: { id: unknown; name: string; size: unknown; digest: unknown }[] = [];
    for (const { id, name, size, state, digest } of await this.pages(`repos/${repository}/releases/${release.id}/assets`, null)) {
      if (typeof name !== "string") throw new Error("Invalid GitHub release asset.");
      if (!matches(name)) continue;
      if (state !== "uploaded" || !Number.isSafeInteger(id) || !Number.isSafeInteger(size) || (size as number) < 0 ||
        (size as number) > DOWNLOAD_LIMIT) {
        throw new Error(`Asset ${name} of release ${tag} is incomplete or too large.`);
      }
      selected.push({ id, name, size, digest });
    }
    for (const { id, name, size, digest } of selected) {
      const bytes = await this.get(this.api(`repos/${repository}/releases/assets/${id}`), {
        accept: "application/octet-stream", limit: size as number, authorized: true,
      });
      if (bytes.length !== size || (digest !== undefined && digest !== null && digest !== `sha256:${sha256(bytes)}`)) {
        throw new Error(`Asset ${name} of release ${tag} differs from its size or digest.`);
      }
      yield Object.freeze({ name, bytes });
    }
  }

  async url(url: string): Promise<Uint8Array> {
    return this.get(new URL(url), { accept: "*/*", limit: DOWNLOAD_LIMIT, authorized: false });
  }
}
