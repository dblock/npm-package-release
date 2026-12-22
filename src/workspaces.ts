import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { releaseVersion } from "./command.js";
import type { Artifact, PackageManifest, PackageProject, ProjectContext, Configuration, ReleaseIdentity } from "./contracts.js";
import { manifestLockfile, npmName, NpmPackage, readManifest } from "./package.js";
import { githubRepository } from "./services.js";

/** The dependency fields that must be published before a package; `devDependencies` only get the new version. */
const PUBLISHED = ["dependencies", "optionalDependencies", "peerDependencies"] as const;
const FIELDS = [...PUBLISHED, "devDependencies"] as const;

type Manifest = PackageManifest & { [Field in typeof FIELDS[number]]?: Record<string, string> };

interface Member {
  readonly name: string;
  /** The directory relative to the repository root, with `/` separators. */
  readonly location: string;
  readonly manifest: Manifest;
}

/** The validated `workspaces`, as a frozen list of package names. */
export function workspaceOptions(config: Configuration) {
  const { workspaces } = config;
  if (workspaces === undefined) return {};
  if (!Array.isArray(workspaces) || !workspaces.length || workspaces.some((name) => typeof name !== "string" || !npmName.test(name)) ||
    new Set(workspaces).size !== workspaces.length) {
    throw new Error("`workspaces` must be a nonempty array of distinct npm package names.");
  }
  if (config.project !== undefined || config.projects !== undefined) {
    throw new Error("Configure workspaces or projects, not both.");
  }
  return { workspaces: Object.freeze([...workspaces]) };
}

async function manifestOf(cwd: string, location: string): Promise<Manifest> {
  return JSON.parse(await readFile(join(cwd, location, "package.json"), "utf8"));
}

/** Every workspace npm installed in the checkout, listed or not. */
async function members({ cwd, run }: ProjectContext): Promise<Member[]> {
  const found: { name?: string; location?: string }[] = JSON.parse(await run("npm", ["query", ".workspace"], { cwd }));
  return Promise.all(found.map(async ({ name, location }) => {
    if (typeof name !== "string" || typeof location !== "string") throw new Error("Every workspace needs a package name.");
    return { name, location: location.replaceAll("\\", "/"), manifest: await manifestOf(cwd, location) };
  }));
}

/**
 * Whether a dependency on a workspace can move to a new version: the version alone or after `^` or `~`. `*` stays as it
 * is, so only unpublished manifests may use it: a published `*` installs the `latest` package, not the released one.
 */
function movable(specifier: string, version: string, published: boolean): boolean {
  return (specifier === "*" && !published) || [version, `^${version}`, `~${version}`].includes(specifier);
}

/**
 * Validates the workspaces before anything changes, and returns the listed packages with each one after the listed
 * packages it depends on.
 */
async function graph(context: ProjectContext, names: readonly string[]) {
  const root = await readManifest(context.cwd) as Manifest;
  if (root.private !== true || !root.workspaces) {
    throw new Error("`workspaces` releases need a root package.json that is private and declares npm workspaces.");
  }
  const all = await members(context);
  const byName = new Map(all.map((member) => [member.name, member]));
  if (byName.size !== all.length) throw new Error("Workspace package names must be distinct.");
  const listed = names.map((name) => {
    const member = byName.get(name);
    if (!member) throw new Error(`No installed workspace is named ${name}; check \`workspaces\` and run npm ci.`);
    const { private: hidden, publishConfig, version } = member.manifest;
    if (hidden) throw new Error(`Workspace ${name} is private and cannot be released.`);
    if (publishConfig?.directory || (publishConfig?.registry && publishConfig.registry !== "https://registry.npmjs.org/") ||
      (publishConfig?.tag && publishConfig.tag !== "latest")) {
      throw new Error(`Workspace ${name} must publish from its directory to registry.npmjs.org with the latest tag.`);
    }
    // Trusted Publishing rejects provenance from another repository, which would stop a release partway.
    const repository = githubRepository(root);
    if (repository && githubRepository(member.manifest) !== repository) {
      throw new Error(`Workspace ${name} needs the repository of the root package.json, ${repository}.`);
    }
    if (version !== root.version) throw new Error(`Workspace ${name} must have the root version ${root.version}, not ${version}.`);
    return member;
  });
  for (const { name, manifest } of [{ name: root.name, manifest: root }, ...all]) {
    for (const field of FIELDS) {
      for (const [dependency, specifier] of Object.entries(manifest[field] ?? {})) {
        const published = names.includes(name) && field !== "devDependencies";
        if (names.includes(dependency) && !movable(specifier, root.version, published)) {
          throw new Error(`${name} must depend on ${dependency} with ${root.version}, ^${root.version}, or ~${root.version}, not ${specifier}.`);
        }
      }
    }
  }
  const ordered: Member[] = [];
  const needs = new Map<string, readonly string[]>();
  const visit = (member: Member, path: readonly string[]) => {
    if (path.includes(member.name)) throw new Error(`Workspaces depend on each other: ${[...path, member.name].join(" -> ")}.`);
    if (needs.has(member.name)) return;
    const direct = PUBLISHED.flatMap((field) => Object.keys(member.manifest[field] ?? {})).filter((name) => byName.has(name));
    const transitive = new Set<string>();
    for (const name of direct) {
      if (!names.includes(name)) throw new Error(`${member.name} depends on the workspace ${name}; list it in \`workspaces\`.`);
      visit(byName.get(name)!, [...path, member.name]);
      for (const needed of [name, ...needs.get(name)!]) transitive.add(needed);
    }
    needs.set(member.name, [...transitive]);
    ordered.push(member);
  };
  for (const member of listed) visit(member, []);
  return { root, all, ordered, needs };
}

/** Sets the version of the root and the listed workspaces, their dependencies on each other, and the lockfile. */
async function setWorkspaceVersion(context: ProjectContext, names: readonly string[], version: string): Promise<void> {
  releaseVersion(version);
  const { root, all } = await graph(context, names);
  const lock = await manifestLockfile(context.cwd, root);
  if (root.version === version) return;
  const update = (metadata: Partial<Manifest>, versioned: boolean) => {
    if (versioned) (metadata as { version: string }).version = version;
    for (const field of FIELDS) {
      const dependencies = metadata[field];
      for (const name of names) {
        const specifier = dependencies?.[name];
        if (specifier !== undefined && specifier !== "*") dependencies![name] = specifier.replace(/[^^~].*$/u, version);
      }
    }
  };
  const files: [string, (metadata: Manifest) => void][] = [{ name: root.name, location: "" }, ...all].map(({ name, location }) =>
    [join(context.cwd, location, "package.json"), (metadata) => update(metadata, location === "" || names.includes(name))]);
  if (lock) {
    files.push([join(context.cwd, "package-lock.json"), (metadata) => {
      const locked = metadata as unknown as { version: string; packages?: Record<string, Manifest> };
      locked.version = version;
      for (const { name, location } of [{ name: root.name, location: "" }, ...all]) {
        const entry = locked.packages?.[location];
        if (entry) update(entry, location === "" || names.includes(name));
      }
    }]);
  }
  for (const [path, edit] of files) {
    const source = await readFile(path, "utf8");
    const metadata = JSON.parse(source);
    const before = JSON.stringify(metadata);
    edit(metadata);
    if (JSON.stringify(metadata) === before) continue;
    const indent = /\r?\n([ \t]+)"/u.exec(source)?.[1] || 2;
    const newline = source.includes("\r\n") ? "\r\n" : "\n";
    await writeFile(path, JSON.stringify(metadata, null, indent).replaceAll("\n", newline) + newline);
  }
}

/**
 * One listed workspace of a release. The private root package names the release and holds its version, so `read`,
 * `setVersion`, and `lockfile` act on all of them, and the rest acts on this workspace.
 */
class WorkspacePackage extends NpmPackage {
  constructor(private readonly root: ProjectContext, private readonly names: readonly string[], private readonly member: Member,
    /** The listed packages this one needs, and the archives packed so far in this release. */
    private readonly needs: readonly string[], private readonly archives: Map<string, string>) {
    const directory = join(root.cwd, member.location);
    super(directory, (program, args, options) => root.run(program, args, { cwd: directory, ...options }));
  }

  override async read(): Promise<PackageManifest> {
    return (await graph(this.root, this.names)).root;
  }

  override async setVersion(version: string) {
    await setWorkspaceVersion(this.root, this.names, version);
  }

  override async lockfile(manifest: PackageManifest) {
    return manifestLockfile(this.root.cwd, manifest);
  }

  override async pack(directory: string, identity: ReleaseIdentity): Promise<Artifact> {
    const artifact = await super.pack(directory, { name: this.member.name, version: identity.version });
    this.archives.set(this.member.name, join(directory, artifact.filename));
    return Object.freeze({ ...artifact, name: this.member.name });
  }

  /** Installs the archive with those of the listed packages it needs, which no registry has yet. */
  override async consumer(archive: string, check: (consumer: string) => Promise<void>) {
    await super.consumer(archive, check, this.needs.map((name) => this.archives.get(name)!));
  }
}

/** The packages of a `workspaces` release, in publication order. */
export async function workspacePackages(context: ProjectContext, names: readonly string[]): Promise<readonly PackageProject[]> {
  const { ordered, needs } = await graph(context, names);
  const archives = new Map<string, string>();
  return ordered.map((member) => new WorkspacePackage(context, names, member, needs.get(member.name)!, archives));
}
