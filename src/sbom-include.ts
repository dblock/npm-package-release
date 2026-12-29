import { join, posix } from "node:path";
import { AmbiguousCredentials, withoutCredentials } from "./credentials.js";
import { regularFile } from "./files.js";
import { filePattern, findFiles } from "./globs.js";
import { SBOM_LIMIT } from "./sbom.js";
import type { Component, Dependency } from "./sbom-images.js";

/** What a CycloneDX file of the project adds to a generated SBOM. */
export interface IncludedSbom {
  /** The components on which the release depends. */
  readonly uses: readonly string[];
  readonly components: readonly Component[];
  readonly dependencies: readonly Dependency[];
}

type Fields = Readonly<Record<string, unknown>>;

/** Earlier versions allow unknown fields, which are not valid in the generated document. */
const VERSIONS = ["1.4", "1.5", "1.6"];
/** What a file can have. Anything else would be missing from the generated document. Annotations are only comments. */
const FIELDS = ["$schema", "bomFormat", "specVersion", "serialNumber", "version", "metadata", "annotations", "components", "dependencies"];
const TYPES = [
  "application", "container", "cryptographic-asset", "data", "device", "device-driver", "file", "firmware", "framework", "library",
  "machine-learning-model", "operating-system", "platform",
];
const CRYPTOGRAPHY = "it lists cryptographic assets, which npr does not include";

const object = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const empty = (value: unknown) => value === null || value === undefined || typeof value === "object" && !Object.keys(value).length;

/** A value for an error, which must not repeat a password or a large part of the file. */
function shown(value: unknown): string {
  if (value === undefined || value === null) return "nothing";
  try { return withoutCredentials(JSON.stringify(value)).slice(0, 200); } catch (error) {
    if (error instanceof AmbiguousCredentials) return "a URL that can have a password";
    throw error;
  }
}

/** The list in a field, which can be missing. */
function list(fields: unknown, name: string): readonly unknown[] {
  const value = object(fields) ? fields[name] : undefined;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`its ${name} are not a list`);
  return value;
}

/** Whether npm refuses to publish the package. The package URL of a Git dependency has the repository, so it is right all the same. */
function isPrivate(component: Fields): boolean {
  return !(typeof component.purl === "string" && component.purl.includes("vcs_url=")) && Array.isArray(component.properties) &&
    component.properties.some((property) => object(property) && property.name === "cdx:npm:package:private" && property.value === "true");
}

/**
 * Leaves out what is not published: credentials, fields without a value, the evidence of a scanner, which has paths of
 * its machine, and signatures, which sign the references that change here.
 */
function publicValue(value: unknown): unknown {
  if (typeof value === "string") return withoutCredentials(value);
  if (Array.isArray(value)) return value.map(publicValue);
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([name, field]) => field !== null && name !== "evidence" && name !== "signature")
    .map(([name, field]) => [withoutCredentials(name), publicValue(field)]));
}

function publicComponent(component: Fields): Fields {
  try { return publicValue(component) as Fields; } catch (error) {
    if (!(error instanceof AmbiguousCredentials)) throw error;
    throw new Error(`the component ${shown(component.name)} has a URL that can have a password, which would be published. ` +
      "Percent-encode the characters / ? # @ in the password, or remove it");
  }
}

/** Check the fields that people write by hand, also of the components inside a component. */
function checkComponent(component: unknown): asserts component is Fields {
  if (!object(component) || !["type", "name"].every((name) => typeof component[name] === "string" && component[name])) {
    throw new Error("it has a component without a type or name");
  }
  const name = shown(component.name);
  if (!TYPES.includes(component.type as string)) throw new Error(`the component ${name} has the type ${shown(component.type)}, which CycloneDX does not have`);
  for (const field of ["group", "version", "description", "scope", "purl"]) {
    if (!empty(component[field]) && typeof component[field] !== "string") throw new Error(`the component ${name} has the ${field} ${shown(component[field])}, which must be text`);
  }
  for (const inner of list(component, "components")) checkComponent(inner);
}

/** Adds what only the copy has. A package that is required in one place is required, as is one without a scope. */
function merge(component: Fields, copy: Fields): Fields {
  const merged: Record<string, unknown> = { ...component };
  for (const [name, value] of Object.entries(copy)) {
    const known = merged[name];
    if (known === undefined) merged[name] = value;
    else if (Array.isArray(known) && Array.isArray(value)) {
      const values = new Map([...known, ...value].map((entry) => [JSON.stringify(entry), entry]));
      merged[name] = [...values.values()];
    }
  }
  const scopes = [component, copy].map(({ scope }) => scope ?? "required");
  if (scopes[0] !== scopes[1]) merged.scope = ["required", "optional"].find((scope) => scopes.includes(scope));
  return merged;
}

/** Merges the components that are the same package. npm before 11.1 lists one for each directory that it is installed in. */
function withoutCopies(components: readonly Fields[]): readonly Fields[] {
  const key = (component: Fields) => JSON.stringify(["bom-ref", "type", "group", "name", "version", "purl"].map((field) => component[field] ?? null));
  const merged = new Map<string, Fields>();
  for (const component of components) {
    const first = merged.get(key(component));
    if (first && isPrivate(first) !== isPrivate(component)) {
      throw new Error(`it lists ${shown(component["bom-ref"])} both as a private package and as a public one; rename the private package`);
    }
    merged.set(key(component), first ? merge(first, component) : component);
  }
  return [...merged.values()];
}

/** Puts the name of the file in front of each `bom-ref`, and adds it to the known ones. */
function prefixed(value: unknown, file: string, known: Set<string>): unknown {
  if (Array.isArray(value)) return value.map((entry) => prefixed(entry, file, known));
  if (!object(value)) return value;
  if (value.cryptoProperties !== undefined) throw new Error(CRYPTOGRAPHY);
  // The data of a machine learning model.
  if (value.ref !== undefined) throw new Error(`it has a component that refers to ${shown(value.ref)}, and npr includes only references in dependencies`);
  // Version 1.6 allows an expression only alone.
  if (Array.isArray(value.licenses) && value.licenses.length > 1 && value.licenses.some((license) => object(license) && license.expression !== undefined)) {
    throw new Error("it has a component with a license expression and other licenses; join them in one expression");
  }
  const hidden = isPrivate(value);
  return Object.fromEntries(Object.entries(value).filter(([name]) => name !== "purl" || !hidden).map(([name, field]) => {
    if (name !== "bom-ref") return [name, prefixed(field, file, known)];
    if (typeof field !== "string" || !field) throw new Error(`it has the bom-ref ${shown(field)}, which must be text`);
    const reference = `${file}#${field}`;
    if (known.has(reference)) throw new Error(`two of its components have the bom-ref ${shown(field)}`);
    known.add(reference);
    return [name, reference];
  }));
}

function parse(bytes: Uint8Array): unknown {
  // The error of JSON.parse repeats a part of the file.
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { throw new Error("it is not JSON"); }
}

/** Takes the components and dependencies of a document, with references that start with the name of its file. */
function included(document: unknown, file: string): IncludedSbom {
  if (!object(document) || document.bomFormat !== "CycloneDX" || !VERSIONS.includes(document.specVersion as string)) {
    const version = object(document) && document.specVersion !== undefined ? shown(document.specVersion) : "missing";
    throw new Error(`it must be CycloneDX JSON of a version from 1.4 to 1.6, and its specVersion is ${version}`);
  }
  for (const [name, field] of Object.entries(document)) {
    if (!empty(field) && !FIELDS.includes(name)) throw new Error(`it has ${shown(name)}, and npr includes only components and their dependencies`);
  }
  const main = object(document.metadata) ? document.metadata.component : undefined;
  const hasMain = main !== undefined && main !== null;
  // The format does not require a reference.
  const listed = [
    ...(hasMain ? [[main, "/metadata/component"] as const] : []),
    ...list(document, "components").map((component, index) => [component, `/components/${index}`] as const),
  ];
  if (!listed.length) throw new Error("it lists no components");
  const known = new Set<string>();
  const components = withoutCopies(listed.map(([component, place]) => {
    checkComponent(component);
    return { "bom-ref": place, ...publicComponent(component) };
  })).map((component) => prefixed(component, file, known) as Component);
  const resolve = (value: unknown) => {
    let reference: string | undefined;
    try { reference = typeof value === "string" ? `${file}#${withoutCredentials(value)}` : undefined; } catch (error) {
      if (!(error instanceof AmbiguousCredentials)) throw error;
    }
    if (reference === undefined || !known.has(reference)) throw new Error(`its dependencies name ${shown(value)}, which is none of its components`);
    return reference;
  };
  const dependencies = new Map<string, Set<string>>();
  for (const dependency of list(document, "dependencies")) {
    if (list(dependency, "provides").length) throw new Error(CRYPTOGRAPHY);
    const reference = resolve(object(dependency) ? dependency.ref : undefined);
    const uses = dependencies.get(reference) ?? new Set();
    for (const used of list(dependency, "dependsOn")) uses.add(resolve(used));
    dependencies.set(reference, uses);
  }
  return {
    // Without a main component, nothing says which of them the others belong to.
    uses: (hasMain ? components.slice(0, 1) : components).map((component) => component["bom-ref"]), components,
    dependencies: [...dependencies].map(([ref, uses]) => ({ ref, dependsOn: [...uses] })),
  };
}

/** Read the CycloneDX files that the globs select. A wildcard does not search the `exclude` directory. */
export async function readIncluded(cwd: string, patterns: readonly string[], exclude?: string): Promise<readonly IncludedSbom[]> {
  const paths = await findFiles(cwd, patterns.map((pattern) => filePattern(pattern, "sbom include")), {
    label: "sbom include", ...(exclude === undefined ? {} : { exclude }),
    unmatched: (pattern) => `sbom include ${pattern} matches no file. The project must build it before the SBOM is generated.`,
  });
  const names = new Set<string>();
  const files: IncludedSbom[] = [];
  for (const path of paths) {
    const name = posix.basename(path);
    if (names.has(name)) throw new Error(`sbom include selects two files with the name ${name}; rename one.`);
    names.add(name);
    // Its references would be the same as those of another file.
    if (name.includes("#")) throw new Error(`The file name of the sbom include ${path} must not have a #; rename it.`);
    try {
      files.push(included(parse(await regularFile(join(cwd, ...path.split("/")), "it", { limit: SBOM_LIMIT, oversized: "it is larger than 16 MiB" })), name));
    } catch (error) {
      throw new Error(`Cannot include ${path} in the generated SBOM: ${(error as Error).message.replace(/\.$/u, "")}.`);
    }
  }
  return files;
}
