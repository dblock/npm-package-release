import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ASSET_DIRECTORY } from "./assets.js";
import { retainedSbom, retainedSbomPath } from "./sbom.js";
import type { ContainerPublisher } from "./container.js";
import { releaseArtifacts } from "./services.js";
import type { Command, Environment, Log, ReleaseState } from "./contracts.js";
import type { ExecutionProvider } from "./execution.js";

/**
 * An attestation kind a release can create with `actions/attest`: `build-provenance` is a SLSA build provenance
 * attestation, and `sbom` signs the configured SBOM as a statement about the released files and images.
 */
export type AttestationKind = "build-provenance" | "sbom";

/** The attestation kinds there are, in order. */
export const ATTESTATION_KINDS: readonly AttestationKind[] = Object.freeze(["build-provenance", "sbom"]);

/**
 * The attestation kinds of a space- or comma-separated list, such as the `attestations` input, or of an array, without
 * duplicates. Empty or absent means none; an unknown kind fails.
 */
export function attestationKinds(value: string | readonly string[] | undefined): readonly AttestationKind[] {
  const names = typeof value === "string" ? value.split(/[\s,]+/u) : value ?? [];
  if (!Array.isArray(names)) throw new Error("Attestations must be a list of kinds, such as build-provenance.");
  const kinds = new Set<AttestationKind>();
  for (const name of names) {
    if (name === "") continue;
    if (!ATTESTATION_KINDS.includes(name as AttestationKind)) {
      throw new Error(`Unknown attestation kind ${JSON.stringify(name)}; expected ${ATTESTATION_KINDS.join(", ")}.`);
    }
    kinds.add(name as AttestationKind);
  }
  return Object.freeze([...kinds]);
}

/**
 * The kinds that `NPR_ATTESTATIONS` requests. `sbom` needs a configuration that names the SBOM and, until the attest step
 * ran, a provider that can pass the path of the SBOM to that step.
 */
export function requestedAttestations(
  env: Environment, config: { readonly sbom?: unknown }, provider: Pick<ExecutionProvider, "name" | "output">,
): readonly AttestationKind[] {
  const kinds = attestationKinds(env.NPR_ATTESTATIONS);
  if (kinds.includes("sbom") && config?.sbom === undefined) {
    throw new Error("The sbom attestation kind needs an SBOM; set sbom in the configuration to { generate: \"cyclonedx\" } or to the path of the file.");
  }
  if (kinds.includes("sbom") && !provider.output && !env.NPR_SBOM_ATTESTATION_ID?.trim()) {
    throw new Error(`The sbom attestation kind needs an execution provider with an output method, which passes the path of the SBOM to the attest step; the ${provider.name} provider has none.`);
  }
  return kinds;
}

/** The checksums file the prepared release lists its attestation subjects in, for `actions/attest`. */
export const ATTESTATION_SUBJECTS = "attestation-subjects.txt";

/** The most subjects that `actions/attest` accepts for one attestation. */
const SUBJECT_LIMIT = 1024;

/**
 * An attestation subject: a file the release publishes or attaches, by its released name and SHA-256 digest, or a
 * container image it pushes, by its `registry/repository` and the digest of its index in the registry.
 */
export interface AttestationSubject {
  readonly name: string;
  readonly sha256: string;
}

/** An attestation that `actions/attest` created: its ID and summary URL. */
export interface AttestationReference {
  readonly id: string;
  readonly url?: string;
}

/** The attestations `actions/attest` created for the release files and images before publication. */
export interface ReleaseAttestation {
  /** The attestation kind; with both kinds, `build-provenance`. */
  readonly kind: AttestationKind;
  /** The attestation ID, from the `attestation-id` output of `actions/attest`. */
  readonly id: string;
  /** The attestation summary URL, from the `attestation-url` output. */
  readonly url?: string;
  /** The `owner/repository` the attestation belongs to. */
  readonly repository?: string;
  /** The SBOM attestation of a release that also has a build provenance attestation. */
  readonly sbom?: AttestationReference;
  readonly subjects: readonly AttestationSubject[];
}

/** Every attestation of a release with its kind. */
export function recordedAttestations(attestation: ReleaseAttestation): readonly (AttestationReference & { readonly kind: AttestationKind })[] {
  const { kind, id, url, sbom } = attestation;
  return [{ kind, id, ...(url ? { url } : {}) }, ...(sbom ? [{ kind: "sbom" as const, ...sbom }] : [])];
}

/** The retained path of every file the release publishes or attaches, by released name: project archives, then assets, then an SBOM that is not one of them. */
export function attestedFiles(directory: string, state: ReleaseState): readonly { readonly name: string; readonly path: string }[] {
  const assets = (state.assets ?? []).map(({ name }) => ({ name, path: join(directory, ASSET_DIRECTORY, name) }));
  const { sbom } = state;
  return [
    ...releaseArtifacts(state).map(({ filename }) => ({ name: filename, path: join(directory, filename) })),
    ...assets,
    ...(sbom && !assets.some(({ name }) => name === sbom.name)
      ? [{ name: sbom.name, path: join(directory, ...retainedSbomPath(state)!.split("/")) }] : []),
  ];
}

/**
 * The name and digest of every file the release publishes or attaches, read from the retained copies, then of every
 * container image it pushes. `CheckContainers` computed the image digests from the retained files before any push.
 */
export async function attestationSubjects(directory: string, state: ReleaseState): Promise<readonly AttestationSubject[]> {
  const subjects: AttestationSubject[] = [];
  for (const { name, path } of attestedFiles(directory, state)) {
    if (!(await lstat(path)).isFile()) throw new Error(`Retained ${name} is not a regular file.`);
    subjects.push(Object.freeze({ name, sha256: createHash("sha256").update(await readFile(path)).digest("hex") }));
  }
  if (!subjects.length) throw new Error("The release has no files to attest.");
  for (const { registry, repository, digest } of state.containers ?? []) {
    subjects.push(Object.freeze({ name: `${registry}/${repository}`, sha256: digest.replace(/^sha256:/u, "") }));
  }
  return Object.freeze(subjects);
}

function checksums(subjects: readonly AttestationSubject[]): string {
  return subjects.map(({ name, sha256 }) => `${sha256}  ${name}\n`).join("");
}

/** The number of files and images as words, such as `1 file` or `4 files and 2 images`. */
export function subjectCount(subjects: readonly { readonly name: string }[]): string {
  const count = (number: number, noun: string) => `${number} ${noun}${number === 1 ? "" : "s"}`;
  // Only an image has a slash in its name.
  const images = subjects.filter(({ name }) => name.includes("/")).length;
  return count(subjects.length - images, "file") + (images ? ` and ${count(images, "image")}` : "");
}

/** The attestations whose outputs the attest steps passed on, in the order of `ATTESTATION_KINDS`. */
function createdAttestations(env: Environment): readonly (AttestationReference & { readonly kind: AttestationKind })[] {
  const outputs = (id?: string, url?: string) => ({ id: id?.trim(), url: url?.trim() });
  const created: Readonly<Record<AttestationKind, { readonly id?: string; readonly url?: string }>> = {
    "build-provenance": outputs(env.NPR_ATTESTATION_ID, env.NPR_ATTESTATION_URL),
    sbom: outputs(env.NPR_SBOM_ATTESTATION_ID, env.NPR_SBOM_ATTESTATION_URL),
  };
  return ATTESTATION_KINDS.flatMap((kind) => {
    const { id, url } = created[kind];
    return id ? [{ kind, id, ...(url ? { url } : {}) }] : [];
  });
}

/**
 * Write the attestation subjects of a prepared release as a `sha256sum` checksums file, for `subject-checksums`.
 * Publication after an attestation keeps the file that was attested, so `releaseAttestation` compares the files with it.
 */
export async function writeAttestationSubjects(directory: string, state: ReleaseState, env: Environment = {}): Promise<void> {
  const subjects = await attestationSubjects(directory, state);
  if (attestationKinds(env.NPR_ATTESTATIONS).length && subjects.length > SUBJECT_LIMIT) {
    throw new Error(`The release has ${subjects.length} files and images, but GitHub attests at most ${SUBJECT_LIMIT} at once.`);
  }
  // Preparation comes before the attest step, so a missing attestation ID is not an error here.
  await writeFile(join(directory, ATTESTATION_SUBJECTS), checksums(subjects), { flag: createdAttestations(env).length ? "wx" : "w" }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
}

/**
 * The attestations created for this release before publication, or null without any. Every kind that `NPR_ATTESTATIONS`
 * lists needs one: `NPR_ATTESTATION_ID` for `build-provenance`, and `NPR_SBOM_ATTESTATION_ID` for `sbom`.
 * The retained files must still have the digests in the checksums file that `actions/attest` signed.
 */
export async function releaseAttestation(directory: string, state: ReleaseState, env: Environment): Promise<ReleaseAttestation | null> {
  const created = createdAttestations(env);
  for (const kind of attestationKinds(env.NPR_ATTESTATIONS)) {
    if (!created.some((attestation) => attestation.kind === kind)) {
      throw new Error(`${kind} attestations were requested, but the attest step produced no attestation ID.`);
    }
  }
  const [first, second] = created;
  if (!first) return null;
  const subjects = await attestationSubjects(directory, state);
  let attested: string;
  try {
    attested = await readFile(join(directory, ATTESTATION_SUBJECTS), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Retained ${ATTESTATION_SUBJECTS} is missing.`);
    throw error;
  }
  if (attested !== checksums(subjects)) throw new Error("The attested files differ from the release files.");
  const repository = env.GITHUB_REPOSITORY?.trim();
  return Object.freeze({
    ...first, ...(repository ? { repository } : {}),
    ...(second ? { sbom: Object.freeze({ id: second.id, ...(second.url ? { url: second.url } : {}) }) } : {}), subjects,
  });
}

/**
 * The workflows that may sign an attestation, as a pattern for `gh attestation verify --cert-identity-regex`.
 * The composite action signs as the workflow of `repo` that runs it, and the reusable workflow as itself. With `--repo`
 * alone, `gh` accepts only the first. `--repo` still requires that the release ran in `repo`. The end of the pattern is
 * a Git reference or commit, so that no other file whose name starts with `release.yml@` matches.
 */
function attestationSigner(repo: string): string {
  return `(?i)^https://github\\.com/(${repo.replaceAll(".", "\\.")}/|dblock/npm-package-release/\\.github/workflows/release\\.yml@(refs/.*|[0-9a-f]+)$)`;
}

/** Refuse a release whose files and images are not exactly the ones that `release.json` records as attested. */
function sameSubjects(subjects: readonly AttestationSubject[], attested: readonly AttestationSubject[]): void {
  const released = new Map(subjects.map(({ name, sha256 }) => [name, sha256]));
  const recorded = new Map(attested.map(({ name, sha256 }) => [name, sha256]));
  for (const name of recorded.keys()) {
    if (!released.has(name)) throw new Error(`${name} was attested, but release.json no longer lists it as a file or image of the release.`);
  }
  for (const [name, digest] of released) {
    if (!recorded.has(name)) throw new Error(`${name} is not among the attested files and images that release.json records.`);
    if (recorded.get(name) !== digest) throw new Error(`${name} has the digest sha256:${digest}, but sha256:${recorded.get(name)} was attested.`);
  }
}

/**
 * Whether one of the attestations that `gh attestation verify --format json` accepted holds the SBOM. One is enough,
 * because an attempt that failed and ran again can leave another SBOM signed for the same file.
 */
function attestsSbom(output: string, sbom: unknown): boolean {
  const attestations: unknown = JSON.parse(output);
  if (!Array.isArray(attestations)) throw new Error("Expected a list of attestations.");
  return attestations.some((attestation: { readonly verificationResult?: { readonly statement?: { readonly predicate?: unknown } } } | null) =>
    isDeepStrictEqual(attestation?.verificationResult?.statement?.predicate, sbom));
}

/**
 * Check every file and image the release publishes with `gh attestation verify`, which fails unless GitHub holds a valid
 * attestation of each of `kinds` for its digest, of a release that ran in the repository, from an accepted signer.
 * One `sbom` attestation of each must hold the retained SBOM, compared by its JSON values because signing rewrites it.
 * With an attestation in `release.json`, they must be exactly the files and images that it records.
 * The version tag in the registry must hold the recorded image. `gh` gets the index of the image as a file, so it needs
 * no registry login.
 */
export async function verifyAttestations({ directory, state, kinds, repository, run, log, env = {}, publisher }: {
  readonly directory: string; readonly state: ReleaseState; readonly kinds: readonly AttestationKind[];
  readonly repository?: string; readonly run: Command; readonly log: Log;
  readonly env?: Environment; readonly publisher?: Pick<ContainerPublisher, "index">;
}): Promise<void> {
  const repo = repository?.trim() || state.attestation?.repository;
  if (!repo) throw new Error("Name the repository whose attestations to verify with --repo OWNER/REPO.");
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repo)) throw new Error("Attestations need a GitHub OWNER/REPO repository.");
  const sbom = kinds.includes("sbom") ? await retainedSbom(directory, state) : undefined;
  const files = attestedFiles(directory, state);
  const subjects = await attestationSubjects(directory, state);
  if (state.attestation?.subjects) sameSubjects(subjects, state.attestation.subjects);
  const digests = new Map(subjects.map(({ name, sha256 }) => [name, sha256]));
  if (kinds.includes("sbom") && !state.sbom) throw new Error("The release has no SBOM, so it has no sbom attestations.");
  const check = async (name: string, path: string) => {
    for (const kind of kinds) {
      let output: string;
      try {
        output = await run("gh", ["attestation", "verify", path, "--repo", repo, "--cert-identity-regex", attestationSigner(repo),
          // Without a predicate type, gh accepts only build provenance. Without a limit, it reads 30 attestations.
          ...(kind === "sbom" ? ["--predicate-type", state.sbom!.predicateType, "--format", "json", "--limit", "1000"] : [])],
        // Either variable makes gh print colors in the JSON, also with NO_COLOR.
        { env: { CLICOLOR_FORCE: "", GH_FORCE_TTY: "" } });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          throw new Error(`gh printed more about the ${kind} attestations of ${name} than npr can read.`, { cause: error });
        }
        throw new Error(`${name} has no valid ${kind} attestation from ${repo}.`, { cause: error });
      }
      if (kind !== "sbom") continue;
      let matches: boolean;
      try {
        matches = attestsSbom(output, sbom);
      } catch (error) {
        throw new Error(`Cannot read the sbom attestations of ${name} that gh printed.`, { cause: error });
      }
      if (!matches) throw new Error(`No SBOM signed for ${name} matches ${state.sbom!.name}, the SBOM of this release.`);
    }
    log(`[npr] verified the ${kinds.join(" and ")} attestation${kinds.length === 1 ? "" : "s"} of ${name} at sha256:${digests.get(name)}`);
  };
  for (const { name, path } of files) await check(name, path);
  const images = (state.containers ?? []).map((image) => ({ image, name: `${image.registry}/${image.repository}` }));
  if (images.length) {
    if (!publisher?.index) throw new Error("The container publisher cannot read images, so their attestations cannot be checked.");
    const temporary = await mkdtemp(join(tmpdir(), "npr-images-"));
    try {
      for (const { image, name } of images) {
        const path = join(temporary, "index.json");
        const bytes = await publisher.index(image, { version: state.version, env });
        if (createHash("sha256").update(bytes).digest("hex") !== digests.get(name)) {
          throw new Error(`The container publisher returned another image for ${name} than ${image.digest}.`);
        }
        await writeFile(path, bytes);
        await check(name, path);
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
  log(`[npr] verified ${kinds.join(" and ")} attestations of ${subjectCount([...files, ...images])} from ${repo}`);
}
