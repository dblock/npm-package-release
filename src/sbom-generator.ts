import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, posix, relative, sep } from "node:path";
import process from "node:process";
import { lt, major, valid } from "semver";
import { GENERATED_SBOM, readSbom } from "./sbom.js";
import type { ReleaseSbom } from "./sbom.js";
import { withComponents, withImages } from "./sbom-images.js";
import type { Document, SbomImage } from "./sbom-images.js";
import { readIncluded } from "./sbom-include.js";
import type { IncludedSbom } from "./sbom-include.js";
import type { Command, Environment, PackageProject } from "./contracts.js";

/** The first npm that has `npm sbom` with the options below in every later version. */
const NPM = "10.2.0";
/** Names the root of the lockfile that npm reads when the root package of the repository is not released. */
const ROOT = { name: "npr-release", version: "0.0.0", private: true };
/** The fields of an entry that are replaced, or that would change what npm lists. */
const REPLACED = ["devDependencies", "peerDependencies", "peerDependenciesMeta", "workspaces", "overrides", "dev", "optional", "devOptional"];
const LOCKFILE = "package-lock.json";
const SHRINKWRAP = "npm-shrinkwrap.json";
/** The first npm that ignores `npm-shrinkwrap.json`. Earlier ones read it before `package-lock.json`, and publish it. */
const NO_SHRINKWRAP = 12;

type Dependencies = Readonly<Record<string, string>>;

/** A package.json, or an entry of `packages` in package-lock.json. */
interface Entry {
  readonly name?: string;
  readonly version?: string;
  readonly link?: boolean;
  readonly resolved?: string;
  readonly dependencies?: Dependencies;
  readonly optionalDependencies?: Dependencies;
  readonly peerDependencies?: Dependencies;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
  readonly [field: string]: unknown;
}
type Entries = Readonly<Record<string, Entry>>;

/** What a generated SBOM describes. */
export interface SbomPackages {
  /** The repository root. */
  readonly cwd: string;
  readonly run: Command;
  /** The project of a release without `workspaces`. */
  readonly project: PackageProject;
  /** The released workspaces, the first of which is the main component. */
  readonly workspaces?: readonly string[];
  /** The release version, by default that of package.json, which need not have it with `tagUpdates: "none"`. */
  readonly version?: string;
  /** Whether the release publishes to a registry, as it does by default. */
  readonly published?: boolean;
}

/** The released packages, and a lockfile with only them and what their users get. */
interface Plan {
  readonly released: readonly { readonly name: string; readonly version: string }[];
  /** The `name@version` of each package of the repository that is never published, and so has no package URL. */
  readonly unpublished: ReadonlySet<string>;
  readonly packages: Entries;
  /** The `name@version` of each package that a user always gets. The others are only optional dependencies. */
  readonly required: ReadonlySet<string>;
  /** The version of npm, and the file with the versions of the dependencies. */
  readonly npm: string;
  readonly lockfile: string;
}

async function json(path: string): Promise<Entry | null> {
  let content: string;
  try { content = await readFile(path, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  // The error of JSON.parse repeats a part of the file.
  try { return JSON.parse(content) as Entry; } catch { throw new Error(`Generating an SBOM needs a valid ${basename(path)}, which is not JSON.`); }
}

/**
 * JSON for npm, whose document and error messages repeat it. A URL has no user, password or query, any of which can hold
 * a credential, also inside other text. Only the `git` user of an SSH URL stays, because it is the same for everyone.
 */
function publicJson(value: unknown): string {
  return JSON.stringify(value, (_field, field: unknown) => typeof field !== "string" ? field : field
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^\s/?#]*@)/giu, (_url, scheme: string, user: string) => scheme + (user === "git@" && /ssh:/iu.test(scheme) ? user : ""))
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#]*)\?[^\s#]*/giu, "$1"));
}

/** The dependencies that npm installs for a user of a package. Optional peers are left to the user. */
function installed({ dependencies = {}, optionalDependencies = {}, peerDependencies = {}, peerDependenciesMeta = {} }: Entry) {
  const optional = Object.keys(optionalDependencies);
  const required = Object.keys(dependencies).filter((name) => !optional.includes(name));
  return {
    required, optional,
    peers: Object.keys(peerDependencies).filter((name) => !peerDependenciesMeta[name]?.optional && ![...required, ...optional].includes(name)),
  };
}

/**
 * The dependencies that a package declares, in a form that is the same for its package.json and an up-to-date lockfile.
 * The versions of the released packages do not count, because a release changes them, but not in `npm-shrinkwrap.json`.
 */
function declared(entry: Entry, workspaces: readonly string[] = []): string {
  const { dependencies = {}, optionalDependencies = {}, peerDependencies = {} } = entry;
  const sorted = (values: Dependencies) => Object.entries(values).map(([name, range]) => [name, workspaces.includes(name) ? "*" : range] as const).sort(([one], [other]) => one < other ? -1 : 1);
  return JSON.stringify([sorted({ ...dependencies, ...optionalDependencies }), Object.keys(optionalDependencies).sort(), sorted(peerDependencies)]);
}

/** The location of the package that a dependency resolves to, searched for in `node_modules` as Node.js does. */
function locate(packages: Entries, from: string, name: string): string | undefined {
  const parts = from ? from.split("/") : [];
  for (;;) {
    const location = [...parts, "node_modules", name].join("/");
    if (Object.hasOwn(packages, location)) return location;
    if (!parts.length) return undefined;
    parts.pop();
  }
}

async function plan({ cwd, run, project, workspaces, version, published = true }: SbomPackages): Promise<Plan> {
  const npm = (await run("npm", ["--version"])).trim();
  if (!valid(npm) || lt(npm, NPM)) throw new Error(`Generating an SBOM needs npm ${NPM} or later, which has npm sbom, not ${npm}. Update npm.`);
  const own = (project as { readonly cwd?: unknown }).cwd;
  const directory = workspaces || typeof own !== "string" ? cwd : own;
  // A package in a directory can have its own lockfile, or share the one of the repository.
  const read = async (top: string) => {
    const shrinkwrap = await json(join(top, SHRINKWRAP));
    if (shrinkwrap && major(npm) < NO_SHRINKWRAP) return { top, lockfile: SHRINKWRAP, lock: shrinkwrap };
    const lock = await json(join(top, LOCKFILE));
    if (!lock && shrinkwrap) throw new Error(`npm ${npm} does not read ${SHRINKWRAP}. Rename it to ${LOCKFILE} and commit it.`);
    return lock && { top, lockfile: LOCKFILE, lock };
  };
  const found = await read(directory) ?? (directory === cwd ? null : await read(cwd));
  if (!found) {
    throw new Error(`Generating an SBOM needs a ${LOCKFILE}, which has the versions of the dependencies. Run npm install and commit ${LOCKFILE}.`);
  }
  const { top, lockfile, lock } = found;
  const advice = `Run npm install and commit ${lockfile}.`;
  if (!lock.packages) throw new Error(`Generating an SBOM needs a ${lockfile} of npm 7 or later. ${advice}`);
  const packages: Record<string, Entry> = { ...lock.packages as Entries };
  const outdated = (detail: string) => new Error(`${lockfile} is out of date: ${detail}. ${advice}`);
  const locations = workspaces?.map((name) => {
    const link = packages[`node_modules/${name}`];
    if (!link?.link || !link.resolved) throw outdated(`it has no workspace ${name}`);
    return link.resolved;
  }) ?? [relative(top, directory).split(sep).join("/")];
  const released = [];
  for (const location of locations) {
    const manifest = await json(join(top, location, "package.json"));
    const locked = packages[location];
    if (!manifest?.name || !manifest.version) throw new Error(`Generating an SBOM needs a package.json with a name and a version in ${location || "the package directory"}.`);
    if (!locked || declared(locked, workspaces) !== declared(manifest, workspaces)) throw outdated(`it does not have the dependencies in the package.json of ${manifest.name}`);
    released.push({ name: manifest.name, version: version ?? manifest.version });
    packages[location] = { ...manifest, version: version ?? manifest.version };
  }

  const kept = new Map<string, Entry>();
  const required = new Set<string>();
  const unpublished = new Set<string>();
  // Everything that a released package requires is found before the first optional dependency.
  const pending = [...locations];
  const optionals: string[] = [];
  let optionalOnly = false;
  const next = () => {
    if (!pending.length) optionalOnly = true;
    return pending.pop() ?? optionals.pop();
  };
  for (let location = next(); location !== undefined; location = next()) {
    if (kept.has(location)) continue;
    const entry = packages[location]!;
    if (entry.link) {
      kept.set(location, { resolved: entry.resolved, link: true });
      if (entry.resolved === undefined || !packages[entry.resolved]) throw outdated(`it has no package for ${location}`);
      pending.push(entry.resolved);
      continue;
    }
    const needs = installed(entry);
    // npm leaves out a name that is the same as the directory.
    const name = entry.name ?? /(?:@[^/]+\/)?[^/]*$/u.exec(location)![0];
    if (!entry.version) throw new Error(`Generating an SBOM needs a version in the package.json of ${name}. Add one, and commit ${lockfile} after npm install.`);
    if (posix.normalize(location).startsWith("..") && Object.values(needs).some((names) => names.length)) {
      throw new Error(`${name} is in ${location}, outside the directory of ${lockfile}, so npm cannot list its dependencies in an SBOM. Move it into the repository, or publish it.`);
    }
    if (!optionalOnly) required.add(`${name}@${entry.version}`);
    const local = !location.split("/").includes("node_modules");
    // The lockfile does not say that a package is private.
    const unreleased = local && (!published && locations.includes(location) || (await json(join(top, location, "package.json")))?.private);
    if (unreleased) unpublished.add(`${name}@${entry.version}`);
    const resolve = (names: readonly string[], queue: string[], missing?: (name: string) => Error) => Object.fromEntries(names.flatMap((dependency) => {
      const target = locate(packages, location!, dependency);
      if (target === undefined) {
        if (missing) throw missing(dependency);
        return [];
      }
      queue.push(target);
      // The lockfile chose the version, so npm has no range to check, which `overrides` could have changed.
      return [[dependency, "*"]];
    }));
    // A lockfile made with `legacy-peer-deps` has no peers, which a user gets all the same.
    const peer = (dependency: string) => new Error(`${lockfile} has no ${dependency}, a peer dependency of ${name}. ` +
      `Add it to devDependencies, run npm install, and commit ${lockfile}.`);
    kept.set(location, {
      ...Object.fromEntries(Object.entries(entry).filter(([field]) => !REPLACED.includes(field))),
      // npm takes a name in node_modules for that of an alias.
      ...(local ? { name } : {}),
      // The path of a file in the checkout says nothing to a user.
      ...(/^(?:git\+)?file:/iu.test(entry.resolved ?? "") ? { resolved: undefined } : {}),
      dependencies: { ...resolve(needs.required, pending, (dependency) => outdated(`it has no ${dependency}, which ${name} needs`)), ...resolve(needs.peers, pending, peer) },
      optionalDependencies: resolve(needs.optional, optionals),
    });
  }
  // npm lists what the root of the lockfile needs, so a root that is not released needs the released packages.
  const links = released.flatMap(({ name }, index) => locations[index] === "" ? [] : [[name, locations[index]!] as const]);
  for (const [name, resolved] of links) kept.set(`node_modules/${name}`, { resolved, link: true });
  const root = kept.get("") ?? { ...ROOT, dependencies: Object.fromEntries(links.map(([name]) => [name, "*"])) };
  kept.delete("");
  return { released, required, unpublished, npm, lockfile, packages: { "": root, ...Object.fromEntries(kept) } };
}

/** Check that an SBOM can be generated, before anything changes. Returns what generates it. */
export async function checkSbomGenerator(packages: SbomPackages): Promise<string> {
  const { npm, lockfile } = await plan(packages);
  return `npm ${npm} and ${lockfile}`;
}

/** A version 8 UUID from the rest of the document, so that the same document always has the same one. */
function serialNumber(document: Document): string {
  const bytes = createHash("sha256").update(JSON.stringify(document)).digest().subarray(0, 16);
  bytes[6] = bytes[6]! & 0x0f | 0x80;
  bytes[8] = bytes[8]! & 0x3f | 0x80;
  return `urn:uuid:${bytes.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, "$1-$2-$3-$4-$5")}`;
}

/** The first of each. npm 10 repeats a package that is installed in several directories, but a reference must be unique. */
const unique = <T>(values: readonly T[], key: (value: T) => string) => values.filter((value, index) => values.findIndex((other) => key(other) === key(value)) === index);

/** Describe the release instead of the repository, and replace what npm writes differently each time. */
function releaseDocument(document: Document, { released, required, unpublished }: Plan, images: readonly SbomImage[], files: readonly IncludedSbom[], epoch: string): Document {
  const root = document.metadata.component;
  // npm 10 names a package after its directory. The lockfile also counts dependencies of packages that are not released as required.
  const listed = unique([root, ...document.components], (component) => component["bom-ref"]).map((component) => ({
    ...component, name: component["bom-ref"].slice(0, component["bom-ref"].lastIndexOf("@")), scope: required.has(component["bom-ref"]) ? "required" : "optional",
    // The package URL would mean the package with that name in the registry, which can be another one.
    ...(unpublished.has(component["bom-ref"]) ? { purl: undefined } : {}),
  }));
  const main = released.map(({ name, version }) => {
    const component = listed.find((candidate) => candidate["bom-ref"] === `${name}@${version}`);
    if (!component) throw new Error(`The SBOM does not describe ${name}.`);
    return component;
  })[0]!;
  const described: Document = {
    ...document, serialNumber: undefined,
    metadata: {
      ...document.metadata, timestamp: new Date(Number(epoch) * 1000).toISOString().replace(".000Z", "Z"),
      component: { ...main, scope: undefined, type: "library" },
    },
    components: listed.filter((candidate) => candidate !== main && candidate["bom-ref"] !== root["bom-ref"]),
    dependencies: unique(document.dependencies, ({ ref }) => ref).filter(({ ref }) => ref === main["bom-ref"] || ref !== root["bom-ref"])
      .map((dependency) => ({ ...dependency, dependsOn: [...new Set(dependency.dependsOn)] })),
  };
  let complete = withImages(described, images, released[0]!.version);
  for (const file of files) complete = withComponents(complete, file);
  // Files can have fields of the latest version that npr reads, which is later than that of npm.
  if (files.length) complete = { ...complete, $schema: "http://cyclonedx.org/schema/bom-1.6.schema.json", specVersion: "1.6" };
  return { ...complete, serialNumber: serialNumber(complete) };
}

/**
 * Generate the SBOM of the released packages with `npm sbom`. npm reads a copy of the lockfile that has only what a
 * user gets, outside the checkout: `--omit dev` also leaves out peer dependencies that are development dependencies.
 */
export async function generateSbom(packages: SbomPackages & {
  /** The environment of `run`. */
  readonly env: Environment;
  readonly epoch: string;
  readonly images?: readonly SbomImage[];
  /** Globs of CycloneDX files of the project to add, and the artifacts directory, which is not searched. */
  readonly include?: readonly string[];
  readonly artifacts?: string;
}): Promise<{ readonly bytes: Uint8Array; readonly sbom: ReleaseSbom }> {
  const planned = await plan(packages);
  const { packages: entries } = planned;
  const files = packages.include ? await readIncluded(packages.cwd, packages.include, packages.artifacts) : [];
  const temporary = await mkdtemp(join(tmpdir(), "npr-sbom-"));
  try {
    const cwd = join(temporary, "release");
    for (const [location, entry] of Object.entries(entries)) {
      // npm reads the package.json of the root and of each linked package.
      if (entry.link || location.split("/").includes("node_modules") || posix.normalize(location).startsWith("..")) continue;
      await mkdir(join(cwd, location), { recursive: true });
      await writeFile(join(cwd, location, "package.json"), publicJson(entry));
    }
    const { name, version } = entries[""]!;
    await writeFile(join(cwd, LOCKFILE), publicJson({ name, version, lockfileVersion: 3, requires: true, packages: entries }));
    const output = join(temporary, "npm.json");
    // npm reads no configuration of the user, which could select a workspace or the global packages.
    const options = Object.keys({ ...process.env, ...packages.env }).filter((name) => /^npm_config_/iu.test(name)).map((name) => [name, undefined]);
    await packages.run("npm", [
      "sbom", "--package-lock-only", "--sbom-format", "cyclonedx", "--sbom-type", "library", "--offline",
      "--include", "dev", "--include", "optional", "--include", "peer",
    ], { cwd, output, env: {
      ...Object.fromEntries(options), npm_config_userconfig: join(temporary, "user.npmrc"), npm_config_globalconfig: join(temporary, "global.npmrc"),
    } });
    const document = releaseDocument(JSON.parse(await readFile(output, "utf8")) as Document, planned, packages.images ?? [], files, packages.epoch);
    await writeFile(join(temporary, GENERATED_SBOM), JSON.stringify(document, null, 2) + "\n");
    return await readSbom(temporary, GENERATED_SBOM);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
