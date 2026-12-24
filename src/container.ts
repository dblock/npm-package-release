import { knownOptions } from "./command.js";
import { join } from "node:path";
import { Minimatch } from "minimatch";
import { gt, major, minor, prerelease, valid } from "semver";
import { INDEX_TYPE, MANIFEST_TYPE, containerIndex, digestOf, readContainerArchive } from "./container-archive.js";
import type { ContainerArchive, ContainerIndex } from "./container-archive.js";
import { RegistryClient, RegistryCredentials, RegistryError } from "./container-registry.js";
import type { ContainerRepositoryClient } from "./container-registry.js";
import type { Environment, Log, PublishedContainer, Verification } from "./contracts.js";

export type ContainerAuth = "github-token" | "variables";

export interface ContainerTargetOptions {
  /** The registry host, with an optional port, such as `ghcr.io`. */
  readonly registry: string;
  /** The image repository, such as `owner/name`. */
  readonly repository: string;
  /** Globs over release asset names; each matching asset is the image of one platform. */
  readonly images: readonly string[];
  /** `github-token`, for `ghcr.io` only, logs in with `GITHUB_ACTOR` and `GH_TOKEN`; `variables` reads the two named environment variables. */
  readonly auth?: ContainerAuth;
  readonly usernameVariable?: string;
  readonly tokenVariable?: string;
}

const OPTIONS = ["registry", "repository", "images", "auth", "usernameVariable", "tokenVariable"];
const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::[0-9]{1,5})?$/u;
const COMPONENT = "[a-z0-9]+(?:(?:\\.|_|__|-+)[a-z0-9]+)*";
const REPOSITORY = new RegExp(`^${COMPONENT}(?:/${COMPONENT})*$`, "u");
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const MATCH_OPTIONS = { dot: true, nonegate: true, nocomment: true, platform: "linux" } as const;

function validRegistry(registry: unknown): registry is string {
  return typeof registry === "string" && HOST.test(registry) && URL.canParse(`https://${registry}`);
}

/** The only registry that the GitHub token is sent to. A GitHub Enterprise Server's registry is not one: releases there aren't supported. */
const githubRegistry = (registry: string) => registry.toLowerCase() === "ghcr.io";

const validRepository = (repository: unknown): repository is string => typeof repository === "string" && REPOSITORY.test(repository);

/** A container repository that receives the release's image, built from image archives among the release assets. */
export class ContainerTarget {
  readonly registry: string;
  readonly repository: string;
  readonly images: readonly string[];
  readonly auth: ContainerAuth;
  readonly usernameVariable?: string;
  readonly tokenVariable?: string;

  constructor(options: ContainerTargetOptions) {
    const unknown = Object.keys(options ?? {}).find((key) => !OPTIONS.includes(key));
    if (unknown !== undefined) throw new Error(`Unsupported ContainerTarget option: ${unknown}.`);
    const { registry, repository, images, auth = "github-token", usernameVariable, tokenVariable } = options ?? {};
    if (!validRegistry(registry)) throw new Error("ContainerTarget registry must be a host name with an optional port, such as ghcr.io.");
    if (!validRepository(repository)) {
      throw new Error("ContainerTarget repository must be a lowercase image repository path, such as owner/name.");
    }
    if (!Array.isArray(images) || !images.length || images.some((pattern) => typeof pattern !== "string" || !pattern || pattern.includes("/"))) {
      throw new Error("ContainerTarget images must list globs over release asset names.");
    }
    if (auth !== "github-token" && auth !== "variables") throw new Error("ContainerTarget auth must be github-token or variables.");
    if (auth === "github-token" && !githubRegistry(registry)) {
      throw new Error(`ContainerTarget registry ${registry} can't use auth: "github-token", which sends the GitHub token to ghcr.io only; use auth: "variables".`);
    }
    const variables = [usernameVariable, tokenVariable];
    if (auth === "github-token" && variables.some((name) => name !== undefined)) {
      throw new Error("ContainerTarget usernameVariable and tokenVariable require auth: \"variables\".");
    }
    if (auth === "variables" && variables.some((name) => typeof name !== "string" || !VARIABLE.test(name))) {
      throw new Error("ContainerTarget auth: \"variables\" requires usernameVariable and tokenVariable.");
    }
    this.registry = registry;
    this.repository = repository;
    this.images = Object.freeze([...images]);
    this.auth = auth;
    if (usernameVariable !== undefined) this.usernameVariable = usernameVariable;
    if (tokenVariable !== undefined) this.tokenVariable = tokenVariable;
    Object.freeze(this);
  }

  get name(): string {
    return `${this.registry}/${this.repository}`;
  }
}

/** Validates the `containers` option and returns a frozen copy. */
export function containerOptions(config: { readonly containers?: readonly ContainerTarget[] }): { containers?: readonly ContainerTarget[] } {
  const { containers } = config;
  if (containers === undefined) return {};
  if (!Array.isArray(containers) || !containers.length || containers.some((entry) => !(entry instanceof ContainerTarget))) {
    throw new Error("containers must list ContainerTarget instances.");
  }
  const seen = new Set<string>();
  for (const { registry, repository, name } of containers) {
    const key = `${registry.toLowerCase()}/${repository}`;
    if (seen.has(key)) throw new Error(`Container ${name} is listed twice.`);
    seen.add(key);
  }
  return { containers: Object.freeze([...containers]) };
}

/** A version that takes container tags: no prerelease suffix or build metadata. */
export const taggedVersion = (version: string): boolean => valid(version) === version && prerelease(version) === null;

/**
 * The tags of a stable version, given the tags the repository already holds: the version, then `major.minor` and `latest`
 * unless a higher version owns them.
 */
export function containerTags(version: string, existing: readonly string[]): string[] {
  if (!taggedVersion(version)) return [];
  const versions = existing.filter(taggedVersion);
  const higher = versions.filter((other) => gt(other, version));
  const newerPatch = higher.some((other) => major(other) === major(version) && minor(other) === minor(version));
  return [version, ...(newerPatch ? [] : [`${major(version)}.${minor(version)}`]), ...(higher.length ? [] : ["latest"])];
}

export interface ContainerRelease {
  readonly containers: readonly ContainerTarget[];
  readonly version: string;
  /** A channel build takes no tags and publishes no image. */
  readonly channel?: string;
  /** The retained and verified release assets, without the inventory. */
  readonly assets: readonly { readonly name: string; readonly sha256: string }[];
  readonly directory: string;
  readonly env: Environment;
  readonly log: Log;
}

/** Publishes release images to container registries. */
export interface ContainerPublisher {
  /**
   * Read-only: builds each index from the assets and fails on a missing login or a conflicting version tag.
   * Returns what the release is going to publish, which is nothing for a prerelease or channel build.
   */
  check(release: ContainerRelease): Promise<readonly PublishedContainer[]>;
  /** Pushes what each registry lacks and returns what every repository now holds, which must be what `check` returned. */
  publish(release: ContainerRelease): Promise<readonly PublishedContainer[]>;
  verify(published: readonly PublishedContainer[], options: {
    readonly containers?: readonly ContainerTarget[]; readonly version: string; readonly env: Environment; readonly log: Log;
  }): Promise<Verification>;
  /**
   * Read-only: the bytes of the image index that the version tag holds, which must have the recorded digest. Without this
   * method, `verify` cannot check the attestation of an image.
   */
  index?(published: PublishedContainer, options: { readonly version: string; readonly env: Environment }): Promise<Uint8Array>;
  /** Read-only preflight: reads each repository with its credentials and reports what it found. */
  access(containers: readonly ContainerTarget[], version: string | undefined, env: Environment): Promise<readonly string[]>;
}

export type RegistryClientFactory = (registry: string, repository: string, credentials?: RegistryCredentials) => ContainerRepositoryClient;

function credentials(image: Pick<ContainerTarget, "auth" | "usernameVariable" | "tokenVariable">, env: Environment): RegistryCredentials | undefined {
  const [username, token] = image.auth === "variables"
    ? [env[image.usernameVariable!], env[image.tokenVariable!]]
    : [env.GITHUB_ACTOR, env.GH_TOKEN || env.GITHUB_TOKEN];
  return username && token ? new RegistryCredentials(username, token) : undefined;
}

/** A release that publishes needs the login: a public repository can be read without one and still refuse the push. */
function requireLogin(image: ContainerTarget, env: Environment): void {
  if (credentials(image, env)) return;
  const [username, token] = image.auth === "variables" ? [image.usernameVariable, image.tokenVariable] : ["GITHUB_ACTOR", "GH_TOKEN"];
  throw new Error(`Set ${username} and ${token} to log in to ${image.registry}.`);
}

async function matchingIndex(image: ContainerTarget, release: ContainerRelease, cache: Map<string, Promise<ContainerArchive>>): Promise<ContainerIndex> {
  const patterns = image.images.map((pattern) => new Minimatch(pattern, MATCH_OPTIONS));
  const assets = release.assets.filter(({ name }) => patterns.some((pattern) => pattern.match(name)))
    .sort((left, right) => left.name < right.name ? -1 : 1);
  if (!assets.length) throw new Error(`No release asset is a container image for ${image.name}.`);
  const archives: ContainerArchive[] = [];
  for (const { name, sha256 } of assets) {
    let archive = cache.get(name);
    if (!archive) {
      archive = readContainerArchive(join(release.directory, name), { sha256 }).catch((error: unknown) => {
        throw new Error(`Cannot read the container image ${name}. ${(error as Error).message}`, { cause: error });
      });
      cache.set(name, archive);
    }
    archives.push(await archive);
  }
  return containerIndex(archives);
}

/** The tags to write, after refusing to replace a published version. */
async function plan(client: ContainerRepositoryClient, version: string, digest: string): Promise<string[]> {
  const tags = containerTags(version, await client.tags());
  if (tags.length) {
    const existing = await client.manifestDigest(version);
    if (existing !== undefined && existing !== digest) {
      throw new Error(`${version} already holds ${existing}, not ${digest}; a published version is never replaced.`);
    }
  }
  return tags;
}

async function push(client: ContainerRepositoryClient, version: string, index: ContainerIndex): Promise<readonly string[]> {
  // Refuse a conflicting version before uploading anything.
  await plan(client, version, index.digest);
  for (const [digest, bytes] of index.blobs) {
    if (!await client.hasBlob(digest)) await client.putBlob(digest, bytes);
  }
  for (const { digest, bytes } of index.manifests) {
    if (await client.manifestDigest(digest) === undefined) await client.putManifest(digest, MANIFEST_TYPE, bytes);
  }
  if (await client.manifestDigest(index.digest) === undefined) await client.putManifest(index.digest, INDEX_TYPE, index.bytes);
  // Another release can have published while the blobs uploaded, so the tags are planned again.
  const tags = await plan(client, version, index.digest);
  for (const tag of tags) {
    const existing = await client.manifestDigest(tag);
    if (existing === index.digest) continue;
    if (tag === version && existing !== undefined) {
      throw new Error(`${version} already holds ${existing}, not ${index.digest}; a published version is never replaced.`);
    }
    await client.putManifest(tag, INDEX_TYPE, index.bytes);
  }
  for (const tag of tags) {
    if (await client.manifestDigest(tag) !== index.digest) {
      throw new Error(`${tag} doesn't hold ${index.digest} after it was written; read the registry before retrying.`);
    }
  }
  return tags;
}

/** Publishes over the OCI distribution API, without a container runtime. */
export class OciContainerPublisher implements ContainerPublisher {
  private readonly client: RegistryClientFactory;

  constructor(options: { readonly client?: RegistryClientFactory; readonly fetch?: typeof fetch } = {}) {
    knownOptions("OciContainerPublisher", options, ["client", "fetch"]);
    this.client = options.client ?? ((registry, repository, login) =>
      new RegistryClient(registry, repository, { credentials: login, fetch: options.fetch }));
  }

  private open(image: ContainerTarget, env: Environment): ContainerRepositoryClient {
    return this.client(image.registry, image.repository, credentials(image, env));
  }

  async check(release: ContainerRelease): Promise<readonly PublishedContainer[]> {
    const cache = new Map<string, Promise<ContainerArchive>>();
    const planned: PublishedContainer[] = [];
    for (const image of release.containers) {
      const index = await matchingIndex(image, release, cache);
      if (release.channel !== undefined || !taggedVersion(release.version)) {
        release.log(`[npr] checked container images for ${image.name}; v${release.version} publishes none`);
        continue;
      }
      try {
        requireLogin(image, release.env);
        await plan(this.open(image, release.env), release.version, index.digest);
      } catch (error) {
        throw new Error(`Cannot publish ${image.name}. ${(error as Error).message}`, { cause: error });
      }
      planned.push(Object.freeze({ registry: image.registry, repository: image.repository, digest: index.digest }));
      release.log(`[npr] checked container ${image.name}: ${index.digest}`);
    }
    return Object.freeze(planned);
  }

  async publish(release: ContainerRelease): Promise<readonly PublishedContainer[]> {
    if (release.channel !== undefined || !taggedVersion(release.version)) {
      release.log(`[npr] no container image published for prerelease v${release.version}`);
      return [];
    }
    const cache = new Map<string, Promise<ContainerArchive>>();
    const published: PublishedContainer[] = [];
    const failures: string[] = [];
    for (const image of release.containers) {
      try {
        const index = await matchingIndex(image, release, cache);
        const tags = await push(this.open(image, release.env), release.version, index);
        published.push(Object.freeze({ registry: image.registry, repository: image.repository, digest: index.digest }));
        release.log(`[npr] published container ${image.name}:${tags.join(", ")} at ${index.digest}`);
      } catch (error) {
        failures.push(`${image.name}: ${(error as Error).message.replace(/\.$/u, "")}`);
      }
    }
    if (failures.length) {
      throw new Error(`Container publication failed for ${failures.length} of ${release.containers.length} registries; ` +
        `read each registry before retrying. ${failures.join("; ")}.`);
    }
    return Object.freeze(published);
  }

  /** Opens the repository of a retained record. */
  private recorded({ registry, repository, digest }: PublishedContainer, env: Environment, containers?: readonly ContainerTarget[]) {
    // The record comes from release.json, which may have been downloaded, so it is validated before any login.
    if (!validRegistry(registry) || !validRepository(repository) || !/^sha256:[a-f0-9]{64}$/u.test(digest)) {
      throw new Error("Invalid retained container record.");
    }
    const name = `${registry}/${repository}`;
    const configured = containers?.find((image) => image.name === name);
    // Without the configuration, the GitHub token is sent to GitHub's registry only.
    const login = configured ? credentials(configured, env)
      : githubRegistry(registry) ? credentials({ auth: "github-token" }, env) : undefined;
    return { client: this.client(registry, repository, login), name, configured };
  }

  async index(published: PublishedContainer, { version, env }: { readonly version: string; readonly env: Environment }): Promise<Uint8Array> {
    const { client, name } = this.recorded(published, env);
    const { digest } = published;
    try {
      const held = await client.manifestDigest(version);
      if (held === undefined) throw new Error(`The registry has no tag ${version}.`);
      if (held !== digest) throw new Error(`${version} holds ${held}, not the image ${digest} of this release.`);
      if (!client.manifest) throw new Error("The registry client cannot read a manifest.");
      const bytes = await client.manifest(digest);
      if (digestOf(bytes) !== digest) throw new Error(`The registry returned other bytes for ${digest}.`);
      return bytes;
    } catch (error) {
      throw new Error(`Cannot check the image ${name}. ${(error as Error).message}`, { cause: error });
    }
  }

  async verify(published: readonly PublishedContainer[], { containers, version, env, log }: Parameters<ContainerPublisher["verify"]>[1]): Promise<Verification> {
    let verification: Verification = "verified";
    for (const image of published) {
      const { digest } = image;
      const { client, name, configured } = this.recorded(image, env, containers);
      try {
        for (const tag of containerTags(version, await client.tags())) {
          if (await client.manifestDigest(tag) !== digest) {
            throw new Error(`${name}:${tag} doesn't hold the index ${digest} of this release.`);
          }
        }
        log(`[npr] verified container ${name} at ${digest}`);
      } catch (error) {
        const refused = error instanceof RegistryError && (error.status === 401 || error.status === 403);
        if (configured || !refused) throw error;
        log(`[npr] could not verify container ${name} without its credentials`);
        verification = "not-visible";
      }
    }
    return verification;
  }

  async access(containers: readonly ContainerTarget[], version: string | undefined, env: Environment): Promise<readonly string[]> {
    const lines: string[] = [];
    for (const image of containers) {
      if (version !== undefined && !taggedVersion(version)) {
        lines.push(`Skipped container ${image.name}: v${version} publishes no image`);
        continue;
      }
      try {
        requireLogin(image, env);
        const client = this.open(image, env);
        const tags = await client.tags();
        lines.push(version !== undefined && tags.includes(version)
          ? `Verified container read access to ${image.name}: ${version} exists and is reused only for an identical image`
          : `Verified container read access to ${image.name}`);
      } catch (error) {
        throw new Error(`Cannot read the container repository ${image.name}. ${(error as Error).message}`, { cause: error });
      }
    }
    return lines;
  }
}
