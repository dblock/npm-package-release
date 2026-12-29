import { Buffer } from "node:buffer";
import { layerEntries } from "./container-archive.js";
import type { ContainerArchive } from "./container-archive.js";

/** Where an image names its operating system. The first often links to the second, and comes first if it is a file. */
const OS_RELEASE: readonly string[] = ["etc/os-release", "usr/lib/os-release"];
/** The second path is the one of systems whose `lib` links to `usr/lib`. */
const APK: readonly string[] = ["lib/apk/db/installed", "usr/lib/apk/db/installed"];
const DPKG = "var/lib/dpkg/status";
/** Distroless images have one file per package here. */
const DPKG_DIRECTORY = /^var\/lib\/dpkg\/status\.d\/(?!.*\.md5sums$)[^/]+$/u;
/** The databases of rpm and pacman, which npr cannot read. */
const UNREADABLE = /^(?:var\/lib\/rpm|usr\/lib\/sysimage\/rpm|var\/lib\/pacman\/local)\//u;

/** The most bytes to read from the layers of an image. The databases of large images have a few MiB. */
export const LIMITS = { file: 64 * 1024 ** 2, total: 256 * 1024 ** 2 } as const;

/** An installed package of an operating system. */
export interface SystemPackage {
  /** The package URL type. */
  readonly type: "apk" | "deb";
  readonly name: string;
  readonly version: string;
  readonly architecture: string;
  /** The source package, if its name or version differs. Vulnerability databases often list only that one. */
  readonly source?: string;
  readonly license?: string;
}

/** The operating system of an image, with its packages. */
export interface ImageSystem {
  /** The `ID` of `os-release`, such as `alpine`. */
  readonly id: string;
  /** The `VERSION_ID` of `os-release`, which rolling releases lack. */
  readonly version?: string;
  readonly packages: readonly SystemPackage[];
}

type Fields = ReadonlyMap<string, string>;

const unsupported = (reason: string) => new Error(`npr cannot list the operating system packages of the image, because ${reason}. ` +
  "Set sbom to the path of an SBOM that your project builds.");

const normalized = (path: string) => path.split("/").filter((part) => part !== "" && part !== ".").join("/");

const isRead = (path: string) => OS_RELEASE.includes(path) || APK.includes(path) || path === DPKG || DPKG_DIRECTORY.test(path);

function removeBelow(files: Map<string, unknown>, directory: string): void {
  for (const path of [...files.keys()]) if (!directory || path.startsWith(`${directory}/`)) files.delete(path);
}

/**
 * The files that say what is installed, as a container sees them: later layers replace and remove earlier ones. A link
 * has no contents, and an unreadable database is empty.
 */
async function systemFiles(image: ContainerArchive, limits: Readonly<Record<keyof typeof LIMITS, number>>): Promise<ReadonlyMap<string, string | null>> {
  const files = new Map<string, Buffer | null>();
  for await (const entries of layerEntries(image)) {
    const added = new Map<string, Buffer | null>();
    let large: string | undefined;
    try {
      for (const entry of entries) {
        const path = normalized(entry.path);
        const slash = path.lastIndexOf("/");
        const directory = path.slice(0, Math.max(slash, 0));
        const name = path.slice(slash + 1);
        // A marker file removes what earlier layers have, and nothing of its own layer.
        if (name === ".wh..wh..opq") {
          removeBelow(files, directory);
          continue;
        }
        if (name.startsWith(".wh.")) {
          const removed = normalized(`${directory}/${name.slice(4)}`);
          removeBelow(files, removed);
          files.delete(removed);
          continue;
        }
        files.delete(path);
        if (entry.type === "directory") continue;
        // A file or link can also take the place of a directory.
        removeBelow(files, path);
        const file = entry.type === "file";
        // Empty files, such as locks, are no database.
        if (UNREADABLE.test(path)) {
          if (!file || entry.body.length) added.set(path, Buffer.alloc(0));
        } else if (isRead(path)) {
          if (file && entry.body.length > limits.file) {
            large = path;
            break;
          }
          added.set(path, file ? entry.body : null);
        }
      }
    } catch (error) {
      throw new Error(`An image layer is damaged. ${(error as Error).message}`, { cause: error });
    }
    if (large !== undefined) throw unsupported(`${large} is larger than ${limits.file / 1024 ** 2} MiB`);
    const total = [...new Map([...files, ...added]).values()].reduce((sum, content) => sum + (content?.length ?? 0), 0);
    if (total > limits.total) throw unsupported(`its os-release files and package databases are larger than ${limits.total / 1024 ** 2} MiB in total`);
    // A copy, because the entry is a view that keeps the whole layer in memory.
    for (const [path, content] of added) files.set(path, content && Buffer.from(content));
  }
  return new Map([...files].sort(([left], [right]) => left < right ? -1 : 1).map(([path, content]) => [path, content && content.toString("utf8")]));
}

function osRelease(content: string): Fields {
  return new Map(content.split("\n").flatMap((line) => {
    const [, key, value] = /^([^=]+)=(.*)$/u.exec(line.trim()) ?? [];
    return key === undefined ? [] : [[key, value!.replace(/^["']+|["']+$/gu, "")] as const];
  }));
}

/** The fields of each package. Lines that continue a field start with a space, and are left out. */
function records(content: string): Fields[] {
  const found: Map<string, string>[] = [new Map()];
  for (const line of content.split("\n")) {
    if (!line.trim()) {
      if (found.at(-1)!.size) found.push(new Map());
      continue;
    }
    const colon = line.indexOf(":");
    // apk repeats some fields for the files of a package, but none of those read here.
    if (colon < 0 || /^[ \t]/u.test(line) || found.at(-1)!.has(line.slice(0, colon))) continue;
    found.at(-1)!.set(line.slice(0, colon), line.slice(colon + 1).trim());
  }
  return found.filter(({ size }) => size);
}

function required(fields: Fields, name: string, path: string): string {
  const value = fields.get(name);
  if (!value) throw new Error(`An installed package in ${path} of the image has no ${name} field.`);
  return value;
}

/** The installed packages of apk, with one-letter fields and an empty line after each package. */
function apkPackages(content: string, path: string): SystemPackage[] {
  return records(content).map((fields) => {
    const name = required(fields, "P", path);
    const [source, license] = [fields.get("o"), fields.get("L")];
    return {
      type: "apk", name, version: required(fields, "V", path), architecture: required(fields, "A", path),
      // The source has the version of the package.
      ...(source && source !== name ? { source } : {}), ...(license ? { license } : {}),
    };
  });
}

/** The packages of dpkg, except those that are removed and left only their configuration. */
function dpkgPackages(content: string, path: string): SystemPackage[] {
  return records(content)
    // The files of distroless images have no status.
    .filter((fields) => !/(?:^|\s)(?:not-installed|config-files)$/u.test(fields.get("Status") ?? ""))
    .map((fields) => {
      const name = required(fields, "Package", path);
      // The version is there only if it differs: `glibc` or `glibc (2.41-12)`.
      const source = fields.get("Source")?.replace(/ \((.*?)\)*$/u, "@$1");
      return {
        type: "deb", name, version: required(fields, "Version", path), architecture: required(fields, "Architecture", path),
        ...(source && source !== name ? { source } : {}),
      };
    });
}

/**
 * The operating system of an image, or `null` for one without any, such as `FROM scratch`. It reads the text databases
 * of apk (Alpine, Wolfi) and dpkg (Debian, Ubuntu, distroless) from the image layers. An operating system whose packages
 * it cannot read is an error, because a shorter list would look complete.
 */
export async function imageSystem(image: ContainerArchive, limits: Readonly<Record<keyof typeof LIMITS, number>> = LIMITS): Promise<ImageSystem | null> {
  if (image.platform.os !== "linux") throw unsupported(`it is a ${image.platform.os} image`);
  const files = await systemFiles(image, limits);
  if (!files.size) return null;
  // Old systems have such a database and no os-release file.
  const unreadable = [...files.keys()].find((path) => UNREADABLE.test(path));
  if (unreadable !== undefined) throw unsupported(`npr cannot read ${unreadable}`);
  const content = OS_RELEASE.map((path) => files.get(path)).find((found) => typeof found === "string");
  if (typeof content !== "string") throw unsupported("it has no readable os-release file");
  const release = osRelease(content);
  const id = release.get("ID");
  if (!id) throw unsupported("its os-release file has no ID");
  const packages = [...files].filter(([path]) => !OS_RELEASE.includes(path)).flatMap(([path, database]) => {
    if (database === null) throw unsupported(`${path} is a link`);
    return APK.includes(path) ? apkPackages(database, path) : dpkgPackages(database, path);
  });
  if (!packages.length) throw unsupported(`it is based on ${id} and has no apk or dpkg packages`);
  const version = release.get("VERSION_ID");
  return { id, ...(version ? { version } : {}), packages };
}
