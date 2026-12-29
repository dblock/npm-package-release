import { mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, sep, win32 } from "node:path";
import { filePattern } from "./globs.js";
import { assetName, regularFile, sha256 } from "./files.js";
import type { ReleaseAssetFile } from "./files.js";
import type { Log, ReleaseIdentity } from "./contracts.js";

/** The software bill of materials (SBOM) of a release, as retained and published. */
export interface ReleaseSbom extends ReleaseAssetFile {
  /** The predicate type of its attestation, which GitHub derives from its format and version. */
  readonly predicateType: string;
}

/** The formats of the SBOMs that npr generates. */
export const SBOM_FORMATS = Object.freeze(["cyclonedx"] as const);
export type SbomFormat = typeof SBOM_FORMATS[number];

/** Generates an SBOM of the released packages and container images, instead of publishing one that the project builds. */
export interface GeneratedSbom {
  readonly generate: SbomFormat;
  /**
   * Repository-relative CycloneDX files or globs of them, whose components and dependencies are added, for what npr does
   * not find itself, such as npm packages that a `Dockerfile` copies into an image. Each must match at least one file.
   */
  readonly include?: readonly string[];
}

/** The name of every generated SBOM. */
export const GENERATED_SBOM = "sbom.cdx.json";
/** The directory inside the artifacts directory that holds the SBOM of a release without `assets`. */
export const SBOM_DIRECTORY = "sbom";
/** Names the release that the SBOM in `sbom/` belongs to. */
const SBOM_RECORD = "sbom.json";
/** The largest predicate that GitHub attests. */
export const SBOM_LIMIT = 16 * 1024 * 1024;

function generated(sbom: unknown): sbom is GeneratedSbom {
  return typeof sbom === "object" && sbom !== null && Object.keys(sbom).every((key) => key === "generate" || key === "include") &&
    (SBOM_FORMATS as readonly unknown[]).includes((sbom as GeneratedSbom).generate);
}

/** The checked `include` list of a generated SBOM. */
function includedFiles({ include }: GeneratedSbom): readonly string[] | undefined {
  if (include === undefined) return undefined;
  if (!Array.isArray(include) || !include.length) throw new Error("sbom include must be a nonempty list of files or globs.");
  const files = include.map((pattern: unknown) => filePattern(pattern, "sbom include").pattern);
  if (new Set(files).size !== files.length) throw new Error("sbom include must be a list of distinct files or globs.");
  return Object.freeze(files);
}

/** The `sbom` key, which `validateSbom` checked, as a frozen copy. */
export function sbomOptions(config: { readonly sbom?: string | GeneratedSbom }): { readonly sbom?: GeneratedSbom } {
  const { sbom } = config;
  if (!generated(sbom)) return {};
  const include = includedFiles(sbom);
  return { sbom: Object.freeze({ generate: sbom.generate, ...(include ? { include } : {}) }) };
}

/** Check the `sbom` key; `config` must have a release host to attach the file to. */
export function validateSbom(config: { readonly sbom?: unknown; readonly host?: unknown }): void {
  const { sbom } = config;
  if (sbom === undefined) return;
  if (!generated(sbom) && (typeof sbom !== "string" || !sbom || /[\0\r\n\\]/u.test(sbom) || isAbsolute(sbom) || win32.isAbsolute(sbom) ||
    sbom.split("/").some((part) => ["", ".", ".."].includes(part) || part.toLowerCase() === ".git"))) {
    throw new Error("sbom must be the path of a file inside the repository, with / separators, such as build/release.spdx.json, or { generate: \"cyclonedx\" }.");
  }
  if (generated(sbom)) includedFiles(sbom);
  assetName(sbomName(sbom as string | GeneratedSbom));
  if (config.host === null) throw new Error("An SBOM needs a release host to attach it to; omit host: null.");
}

/** The name of the SBOM as a release asset. */
export function sbomName(sbom: string | GeneratedSbom): string {
  return typeof sbom !== "string" ? GENERATED_SBOM : sbom.split("/").at(-1)!;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** The predicate type that `actions/attest` signs for an SBOM, which must have the fields that it needs to know the format. */
function predicateType(bytes: Uint8Array, path: string): string {
  let document: Record<string, unknown> | null = null;
  try { document = JSON.parse(Buffer.from(bytes).toString("utf8")) as Record<string, unknown> | null; } catch { /* Reported below. */ }
  if (document && typeof document === "object") {
    const version = text(document.spdxVersion) ? /^SPDX-(2\.\d+)$/u.exec(document.spdxVersion)?.[1] : undefined;
    if (version && text(document.SPDXID)) return `https://spdx.dev/Document/v${version}`;
    if (document.bomFormat === "CycloneDX" && text(document.serialNumber) && text(document.specVersion)) return "https://cyclonedx.org/bom";
  }
  throw new Error(`The SBOM ${path} must be SPDX 2 JSON, or CycloneDX JSON with a serialNumber and a specVersion.`);
}

/** Read and check an SBOM at a path inside `root`; no part of the path may lead outside. */
export async function readSbom(root: string, path: string): Promise<{ readonly bytes: Uint8Array; readonly sbom: ReleaseSbom }> {
  const source = join(root, ...path.split("/"));
  let bytes: Uint8Array;
  try {
    bytes = await regularFile(source, `The SBOM ${path}`, {
      limit: SBOM_LIMIT, oversized: `The SBOM ${path} is larger than 16 MiB, the most that GitHub attests.`,
    });
    if (!(await realpath(source)).startsWith((await realpath(root)) + sep)) throw new Error(`The SBOM ${path} must be inside the repository.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new Error(`The SBOM ${path} does not exist. The project must build it before the release files are retained.`, { cause: error });
  }
  const name = sbomName(path);
  return { bytes, sbom: Object.freeze({ name, size: bytes.length, sha256: sha256(bytes), predicateType: predicateType(bytes, path) }) };
}

/** The path of the retained SBOM inside the artifacts directory, with `/` separators: among the assets, if there are any. */
export function retainedSbomPath(state: { readonly sbom?: ReleaseSbom; readonly assets?: readonly ReleaseAssetFile[] }): string | undefined {
  const { sbom, assets } = state;
  return sbom && `${assets?.some(({ name }) => name === sbom.name) ? "assets" : SBOM_DIRECTORY}/${sbom.name}`;
}

/**
 * Check the retained SBOM against its record in the release state. Returns the document as signing writes it, if the
 * release has one.
 */
export async function retainedSbom(directory: string, state: Parameters<typeof retainedSbomPath>[0]): Promise<unknown> {
  const path = retainedSbomPath(state);
  if (!path) return undefined;
  assetName(state.sbom!.name);
  const { bytes, sbom } = await readSbom(directory, path).catch((error: Error) => {
    if ((error.cause as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
    throw new Error(`The retained SBOM ${state.sbom!.name} is missing.`, { cause: error });
  });
  if (sbom.sha256 !== state.sbom!.sha256 || sbom.predicateType !== state.sbom!.predicateType) {
    throw new Error(`The retained SBOM ${sbom.name} changed.`);
  }
  // JSON.stringify writes `-0` as `0`, and a number that is too large, such as `1e400`, as `null`.
  return JSON.parse(JSON.stringify(JSON.parse(Buffer.from(bytes).toString("utf8"))));
}

/**
 * Copy the SBOM of a release without `assets` into `sbom/` of the artifacts directory. An SBOM that is already retained
 * for the same release commit is reused, because `read` may return other bytes now, and those were not attested.
 */
export async function retainSbom(file: string, { read, directory, name, version, commit, log }: ReleaseIdentity & {
  readonly read: () => Promise<{ readonly bytes: Uint8Array; readonly sbom: ReleaseSbom }>; readonly directory: string; readonly commit: string; readonly log: Log;
}): Promise<ReleaseSbom> {
  const root = join(directory, SBOM_DIRECTORY);
  let record: Record<string, unknown> | null = null;
  try { record = JSON.parse(await readFile(join(directory, SBOM_RECORD), "utf8")); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (record?.name === name && record.version === version && record.file === file) {
    if (record.commit !== commit) {
      throw new Error(`The SBOM retained in ${root} was built from another release commit; remove the directory and ${SBOM_RECORD} to build it again.`);
    }
    const { sbom } = await readSbom(root, file);
    if (sbom.sha256 !== record.sha256) throw new Error(`The retained SBOM ${file} changed.`);
    log(`[npr] reusing the SBOM retained for ${commit}`);
    return sbom;
  }
  const { bytes, sbom } = await read();
  const staging = await mkdtemp(join(directory, ".npr-sbom-"));
  try {
    await writeFile(join(staging, file), bytes, { flag: "wx" });
    // The SBOM of another release, or one whose copy was interrupted, has no record of this release.
    await rm(root, { recursive: true, force: true });
    await rename(staging, root);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  await writeFile(join(directory, SBOM_RECORD), JSON.stringify({ name, version, commit, file, sha256: sbom.sha256 }, null, 2) + "\n");
  return sbom;
}
