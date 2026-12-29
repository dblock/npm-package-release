import type { Platform } from "./container-archive.js";
import type { ImageSystem } from "./container-packages.js";

/** A component of a CycloneDX document. */
export interface Component {
  readonly "bom-ref": string;
  readonly name: string;
  readonly type: string;
  readonly version?: string;
  readonly scope?: string | undefined;
  readonly purl?: string | undefined;
  readonly [field: string]: unknown;
}
export interface Dependency { readonly ref: string; readonly dependsOn: readonly string[] }
/** The parts of a CycloneDX document that npr writes. */
export interface Document {
  readonly metadata: { readonly component: Component; readonly timestamp: string };
  readonly components: readonly Component[];
  readonly dependencies: readonly Dependency[];
  readonly serialNumber?: string | undefined;
  readonly $schema?: string;
  readonly specVersion?: string;
}

/** An image that a release publishes to a repository. */
export interface SbomImage {
  /** The registry and the repository, such as `ghcr.io/owner/name`. */
  readonly repository: string;
  readonly platform: Platform;
  /** The digest of the image manifest. */
  readonly digest: string;
  readonly system: ImageSystem | null;
}

/** Encode a part of a package URL. */
const encode = (part: string) => encodeURIComponent(part).replace(/%3A/gu, ":")
  .replace(/[!'()*]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);

function imageComponent({ repository, platform, digest }: SbomImage, version: string): Component {
  const { os, architecture, variant } = platform;
  const purl = `pkg:oci/${encode(repository.split("/").at(-1)!)}@${digest}?arch=${encode(architecture)}&repository_url=${encode(repository)}`;
  return {
    type: "container", "bom-ref": purl, name: repository, version,
    description: `Container image for ${[os, architecture, ...(variant ? [variant] : [])].join("/")}`, purl,
  };
}

function systemComponents({ id, version, packages }: ImageSystem): Component[] {
  // Scanners choose their vulnerability list by this name and version.
  const distribution = version === undefined ? id : `${id}-${version}`;
  return [
    { type: "operating-system", "bom-ref": `os/${distribution}`, name: id, ...(version === undefined ? {} : { version }) },
    ...packages.map((entry): Component => {
      // Package URLs of both types have lowercase names.
      const purl = `pkg:${entry.type}/${encode(id)}/${encode(entry.name.toLowerCase())}@${encode(entry.version)}` +
        `?arch=${encode(entry.architecture)}&distro=${encode(distribution)}${entry.source === undefined ? "" : `&upstream=${encode(entry.source)}`}`;
      return {
        type: "library", "bom-ref": purl, name: entry.name, version: entry.version, purl,
        // A distribution does not promise a valid SPDX expression.
        ...(entry.license === undefined ? {} : { licenses: [{ license: { name: entry.license } }] }),
      };
    }),
  ];
}

/** Add the images, on which the main component depends, and what they contain. Images with the same package share its component. */
export function withImages(document: Document, images: readonly SbomImage[], version: string): Document {
  if (!images.length) return document;
  const components = new Map<string, Component>();
  const dependencies = new Map<string, readonly string[]>();
  for (const image of images) {
    const contents = image.system ? systemComponents(image.system) : [];
    const container = imageComponent(image, version);
    for (const component of [container, ...contents]) components.set(component["bom-ref"], component);
    dependencies.set(container["bom-ref"], [...new Set(contents.map((component) => component["bom-ref"]))].sort());
  }
  const uses = [...dependencies.keys()].sort();
  return withComponents(document, {
    uses, components: [...components.keys()].sort().map((ref) => components.get(ref)!),
    dependencies: uses.map((ref) => ({ ref, dependsOn: dependencies.get(ref)! })),
  });
}

/** Add components and their dependencies, and `uses` to the dependencies of the main component. */
export function withComponents(document: Document, { uses, components, dependencies }: {
  readonly uses: readonly string[]; readonly components: readonly Component[]; readonly dependencies: readonly Dependency[];
}): Document {
  const main = document.metadata.component["bom-ref"];
  const known = document.dependencies.some(({ ref }) => ref === main) ? document.dependencies : [{ ref: main, dependsOn: [] }, ...document.dependencies];
  return {
    ...document,
    components: [...document.components, ...components],
    dependencies: [
      ...known.map((dependency) => dependency.ref === main ? { ...dependency, dependsOn: [...dependency.dependsOn, ...uses] } : dependency),
      ...dependencies,
    ],
  };
}
