import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { posix } from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

export const INDEX_TYPE = "application/vnd.oci.image.index.v1+json";
export const MANIFEST_TYPE = "application/vnd.oci.image.manifest.v1+json";
const CONFIG_TYPE = "application/vnd.oci.image.config.v1+json";
const LAYER_TYPE = "application/vnd.oci.image.layer.v1.tar+gzip";
/** The largest image archive, compressed or expanded, and the largest expanded layer. */
export const ARCHIVE_LIMIT = 2 * 1024 ** 3;

export interface Descriptor {
  readonly mediaType: string;
  readonly digest: string;
  readonly size: number;
}

export interface Platform {
  readonly architecture: string;
  readonly os: string;
  readonly variant?: string;
}

/** One image of an archive, ready to push: its config and layer blobs, and its OCI manifest. */
export interface ContainerArchive {
  readonly platform: Platform;
  readonly blobs: ReadonlyMap<string, Buffer>;
  readonly manifest: Buffer;
  readonly descriptor: Descriptor;
}

/** A multi-architecture OCI image index over the images of several archives. */
export interface ContainerIndex {
  readonly blobs: ReadonlyMap<string, Buffer>;
  readonly manifests: readonly { readonly digest: string; readonly bytes: Buffer }[];
  readonly bytes: Buffer;
  readonly digest: string;
}

export const digestOf = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const gzipped = (bytes: Buffer) => bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
const zstd = (bytes: Buffer) => bytes.length > 3 && bytes.readUInt32LE(0) === 0xfd2fb528;

async function expand(bytes: Buffer, limit: number): Promise<Buffer> {
  try {
    return await promisify(gunzip)(bytes, { maxOutputLength: limit });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
      throw new Error("The container archive expands beyond the 2 GiB limit.", { cause: error });
    }
    throw new Error("The container archive holds an invalid gzip stream.", { cause: error });
  }
}

/** Deterministic gzip: no modification time, and no platform-dependent operating system byte. */
async function compress(bytes: Buffer): Promise<Buffer> {
  const compressed = await promisify(gzip)(bytes);
  compressed.fill(0, 4, 8);
  compressed[9] = 0xff;
  return compressed;
}

const text = (field: Buffer) => {
  const end = field.indexOf(0);
  return field.toString("utf8", 0, end < 0 ? field.length : end);
};

function number(field: Buffer): number {
  // GNU tar stores sizes of 8 GiB and more in base 256, which is far beyond the limit.
  if (field[0]! & 0x80) throw new Error("The container archive has an entry beyond the 2 GiB limit.");
  const digits = text(field).trim();
  if (!/^[0-7]*$/u.test(digits)) throw new Error("The container archive is not a valid tar file.");
  return digits ? Number.parseInt(digits, 8) : 0;
}

function paxRecords(body: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  for (let offset = 0; offset < body.length;) {
    const space = body.indexOf(32, offset);
    const length = space < 0 ? NaN : Number(body.toString("utf8", offset, space));
    if (!Number.isInteger(length) || length <= space - offset || offset + length > body.length) {
      throw new Error("The container archive is not a valid tar file.");
    }
    const record = body.toString("utf8", space + 1, offset + length - 1);
    const equals = record.indexOf("=");
    if (equals > 0) records.set(record.slice(0, equals), record.slice(equals + 1));
    offset += length;
  }
  return records;
}

export interface TarEntry {
  /** The path as the archive has it, which can start with `./` or end with `/`. */
  readonly path: string;
  /** `other` is a link or a special file. */
  readonly type: "file" | "directory" | "other";
  readonly body: Buffer;
}

/** The entries of a tar archive, in order. Like other readers, `lenient` accepts one that ends after an entry, without the empty blocks. */
function* tarEntries(archive: Buffer, end: "strict" | "lenient" = "strict"): Generator<TarEntry> {
  let longName: string | undefined;
  let records = new Map<string, string>();
  for (let offset = 0; ;) {
    if (end === "lenient" && offset === archive.length) return;
    const header = archive.subarray(offset, offset + 512);
    if (header.length < 512) throw new Error("The container archive is a truncated tar file.");
    if (header.every((byte) => byte === 0)) return;
    const sum = header.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (number(header.subarray(148, 156)) !== sum) throw new Error("The container archive is not a valid tar file.");
    const type = String.fromCharCode(header[156]!);
    const extension = type === "x" || type === "g" || type === "L" || type === "K";
    const override = extension ? undefined : records.get("size");
    const size = override === undefined ? number(header.subarray(124, 136)) : Number(override);
    offset += 512;
    if (!Number.isInteger(size) || size < 0 || offset + size > archive.length) {
      throw new Error("The container archive is a truncated tar file.");
    }
    const body = archive.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (type === "x") records = paxRecords(body);
    else if (type === "L") longName = text(body);
    else if (!extension) {
      const prefix = header.toString("ascii", 257, 263) === "ustar\0" ? text(header.subarray(345, 500)) : "";
      const path = records.get("path") ?? longName ?? posix.join(prefix, text(header.subarray(0, 100)));
      yield { path, type: type === "0" || type === "\0" ? "file" : type === "5" ? "directory" : "other", body };
      longName = undefined;
      records = new Map();
    }
  }
}

/** The regular files of a tar archive, by path. Links and other entry types are ignored. */
export function tarFiles(archive: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const { path: name, type, body } of tarEntries(archive)) {
    if (type !== "file") continue;
    const path = name.replace(/^(?:\.\/)+/u, "");
    if (files.has(path)) throw new Error(`The container archive holds ${path} twice.`);
    files.set(path, body);
  }
  return files;
}

/** The entries of each layer of an image, from the first layer to the last. */
export async function* layerEntries(image: ContainerArchive): AsyncGenerator<Iterable<TarEntry>> {
  const { layers } = JSON.parse(image.manifest.toString("utf8")) as { readonly layers: readonly Descriptor[] };
  for (const { digest } of layers) yield tarEntries(await expand(image.blobs.get(digest)!, ARCHIVE_LIMIT), "lenient");
}

type Json = Record<string, unknown>;

function object(value: unknown, what: string): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`The container archive has an invalid ${what}.`);
  return value as Json;
}

function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`The container archive has an invalid ${what}.`);
  return value;
}

function json(bytes: Buffer, what: string): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`The container archive has an invalid ${what}.`, { cause: error });
  }
}

function file(files: ReadonlyMap<string, Buffer>, path: unknown): Buffer {
  const found = typeof path === "string" ? files.get(path) : undefined;
  if (!found) throw new Error(`The container archive is missing ${typeof path === "string" ? path : "a referenced file"}.`);
  return found;
}

/** A blob of an OCI layout, checked against its digest. */
function blob(files: ReadonlyMap<string, Buffer>, descriptor: Json): { readonly path: string; readonly bytes: Buffer } {
  const digest = descriptor.digest;
  if (typeof digest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(digest)) {
    throw new Error("The container archive has a descriptor without a SHA-256 digest.");
  }
  const path = `blobs/sha256/${digest.slice(7)}`;
  const bytes = file(files, path);
  if (digestOf(bytes) !== digest) throw new Error(`The container archive's ${path} doesn't match its digest.`);
  return { path, bytes };
}

interface Source {
  readonly config: string;
  readonly layers: readonly string[];
}

/** The image manifests of an OCI layout index, skipping build attestations. */
function layoutImages(files: ReadonlyMap<string, Buffer>, index: unknown, depth = 0): Source[] {
  return list(object(index, "index").manifests, "index").flatMap((entry) => {
    const descriptor = object(entry, "index");
    if (object(descriptor.annotations ?? {}, "index")["vnd.docker.reference.type"] === "attestation-manifest") return [];
    const document = object(json(blob(files, descriptor).bytes, "manifest"), "manifest");
    if (Array.isArray(document.manifests)) {
      if (depth > 4) throw new Error("The container archive nests its indexes too deeply.");
      return layoutImages(files, document, depth + 1);
    }
    return [{
      config: blob(files, object(document.config, "manifest")).path,
      layers: list(document.layers, "manifest").map((layer) => blob(files, object(layer, "manifest")).path),
    }];
  });
}

/** `docker save` writes `manifest.json`; a plain OCI layout has only `index.json`. */
function source(files: ReadonlyMap<string, Buffer>): Source {
  let images: Source[];
  const saved = files.get("manifest.json");
  if (saved) {
    images = list(json(saved, "manifest.json"), "manifest.json").map((entry) => {
      const image = object(entry, "manifest.json");
      return { config: image.Config as string, layers: list(image.Layers, "manifest.json") as string[] };
    });
  } else if (files.has("index.json") && files.has("oci-layout")) {
    images = layoutImages(files, json(files.get("index.json")!, "index"));
  } else {
    throw new Error("The container archive is neither a docker save nor an OCI layout archive.");
  }
  if (images.length !== 1) throw new Error(`The container archive must hold exactly one image, not ${images.length}.`);
  return images[0]!;
}

/** Reads one image from a `docker save` or OCI layout archive, optionally gzip-compressed. */
export async function readContainerArchive(path: string, expected?: { readonly sha256: string }): Promise<ContainerArchive> {
  if ((await stat(path)).size >= ARCHIVE_LIMIT) throw new Error("The container archive exceeds the 2 GiB limit.");
  let bytes: Buffer = await readFile(path);
  if (expected && digestOf(bytes) !== `sha256:${expected.sha256}`) {
    throw new Error("The retained container archive changed after it was verified.");
  }
  if (zstd(bytes)) throw new Error("zstd compression is not supported; save the image as an uncompressed or gzip archive.");
  if (gzipped(bytes)) bytes = await expand(bytes, ARCHIVE_LIMIT);
  const files = tarFiles(bytes);
  const image = source(files);

  const config = file(files, image.config);
  const configDigest = digestOf(config);
  const named = /^(?:blobs\/sha256\/([a-f0-9]{64})|([a-f0-9]{64})\.json)$/u.exec(image.config);
  if (named && configDigest !== `sha256:${named[1] ?? named[2]}`) {
    throw new Error("The container archive's image config doesn't match its digest.");
  }
  const settings = object(json(config, "image config"), "image config");
  const { os, architecture, variant } = settings;
  if (typeof os !== "string" || !os || typeof architecture !== "string" || !architecture ||
      (variant !== undefined && typeof variant !== "string")) {
    throw new Error("The container archive's image config names no platform.");
  }
  const diffs = list(object(settings.rootfs, "image config").diff_ids, "image config");
  if (diffs.length !== image.layers.length) throw new Error("The container archive's layers differ from its image config.");

  const blobs = new Map<string, Buffer>([[configDigest, config]]);
  const layers: Descriptor[] = [];
  for (const [index, name] of image.layers.entries()) {
    const stored = file(files, name);
    if (zstd(stored)) throw new Error("zstd layers are not supported; build the image with gzip or uncompressed layers.");
    const compressed = gzipped(stored);
    if (digestOf(compressed ? await expand(stored, ARCHIVE_LIMIT) : stored) !== diffs[index]) {
      throw new Error("The container archive has a layer that doesn't match its image config.");
    }
    const layer = compressed ? stored : await compress(stored);
    const digest = digestOf(layer);
    blobs.set(digest, layer);
    layers.push({ mediaType: LAYER_TYPE, digest, size: layer.length });
  }
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: 2, mediaType: MANIFEST_TYPE, config: { mediaType: CONFIG_TYPE, digest: configDigest, size: config.length }, layers,
  }));
  const platform = { architecture, os, ...(variant ? { variant } : {}) };
  return { platform, blobs, manifest, descriptor: { mediaType: MANIFEST_TYPE, digest: digestOf(manifest), size: manifest.length } };
}

const platformName = ({ os, architecture, variant }: Platform) => [os, architecture, ...(variant ? [variant] : [])].join("/");

/** Combines single-platform images into one index, ordered by platform so that the same images give the same digest. */
export function containerIndex(images: readonly ContainerArchive[]): ContainerIndex {
  const platforms = new Map<string, ContainerArchive>();
  for (const image of images) {
    const name = platformName(image.platform);
    if (platforms.has(name)) throw new Error(`Two container images are for the platform ${name}.`);
    platforms.set(name, image);
  }
  const ordered = [...platforms].sort(([left], [right]) => left < right ? -1 : 1).map(([, image]) => image);
  const bytes = Buffer.from(JSON.stringify({
    schemaVersion: 2, mediaType: INDEX_TYPE, manifests: ordered.map(({ descriptor, platform }) => ({ ...descriptor, platform })),
  }));
  return {
    blobs: new Map(ordered.flatMap(({ blobs }) => [...blobs])),
    manifests: ordered.map(({ descriptor, manifest }) => ({ digest: descriptor.digest, bytes: manifest })),
    bytes, digest: digestOf(bytes),
  };
}
