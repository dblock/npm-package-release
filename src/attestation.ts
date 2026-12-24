import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASSET_DIRECTORY } from "./assets.js";
import type { ContainerPublisher } from "./container.js";
import { releaseArtifacts } from "./services.js";
import type { Command, Environment, Log, ReleaseState } from "./contracts.js";

/** An attestation kind a release can create; `build-provenance` is a SLSA build provenance attestation from `actions/attest`. */
export type AttestationKind = "build-provenance";

/** The attestation kinds there are, in order. */
export const ATTESTATION_KINDS: readonly AttestationKind[] = Object.freeze(["build-provenance"]);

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

/** The build provenance attestation `actions/attest` created for the release files before publication. */
export interface ReleaseAttestation {
  /** The attestation kind. */
  readonly kind: AttestationKind;
  /** The attestation ID, from the `attestation-id` output of `actions/attest`. */
  readonly id: string;
  /** The attestation summary URL, from the `attestation-url` output. */
  readonly url?: string;
  /** The `owner/repository` the attestation belongs to. */
  readonly repository?: string;
  readonly subjects: readonly AttestationSubject[];
}

/** The retained path of every file the release publishes or attaches, by released name: project archives, then assets. */
export function attestedFiles(directory: string, state: ReleaseState): readonly { readonly name: string; readonly path: string }[] {
  return [
    ...releaseArtifacts(state).map(({ filename }) => ({ name: filename, path: join(directory, filename) })),
    ...(state.assets ?? []).map(({ name }) => ({ name, path: join(directory, ASSET_DIRECTORY, name) })),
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

function attestationId(env: Environment): string | undefined {
  const id = env.NPR_ATTESTATION_ID?.trim();
  if (!id && attestationKinds(env.NPR_ATTESTATIONS).includes("build-provenance")) {
    throw new Error("build-provenance attestations were requested, but the attest step produced no attestation ID.");
  }
  return id || undefined;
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
  await writeFile(join(directory, ATTESTATION_SUBJECTS), checksums(subjects), { flag: env.NPR_ATTESTATION_ID?.trim() ? "wx" : "w" }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
}

/**
 * The attestation created for this release before publication, or null when `NPR_ATTESTATION_ID` is unset or empty,
 * unless `NPR_ATTESTATIONS` lists `build-provenance`.
 * The retained files must still have the digests in the checksums file that `actions/attest` signed.
 */
export async function releaseAttestation(directory: string, state: ReleaseState, env: Environment): Promise<ReleaseAttestation | null> {
  const id = attestationId(env);
  if (!id) return null;
  const subjects = await attestationSubjects(directory, state);
  let attested: string;
  try {
    attested = await readFile(join(directory, ATTESTATION_SUBJECTS), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Retained ${ATTESTATION_SUBJECTS} is missing.`);
    throw error;
  }
  if (attested !== checksums(subjects)) throw new Error("The attested files differ from the release files.");
  const url = env.NPR_ATTESTATION_URL?.trim();
  const repository = env.GITHUB_REPOSITORY?.trim();
  return Object.freeze({ kind: "build-provenance" as const, id, ...(url ? { url } : {}), ...(repository ? { repository } : {}), subjects });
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
 * Check every file and image the release publishes with `gh attestation verify`, which fails unless GitHub holds a valid
 * build provenance attestation for its digest, of a release that ran in the repository, from an accepted signer.
 * With an attestation in `release.json`, they must be exactly the files and images that it records.
 * The version tag in the registry must hold the recorded image. `gh` gets the index of the image as a file, so it needs
 * no registry login.
 */
export async function verifyAttestations({ directory, state, repository, run, log, env = {}, publisher }: {
  readonly directory: string; readonly state: ReleaseState; readonly repository?: string; readonly run: Command; readonly log: Log;
  readonly env?: Environment; readonly publisher?: Pick<ContainerPublisher, "index">;
}): Promise<void> {
  const repo = repository?.trim() || state.attestation?.repository;
  if (!repo) throw new Error("Name the repository whose attestations to verify with --repo OWNER/REPO.");
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repo)) throw new Error("Attestations need a GitHub OWNER/REPO repository.");
  const files = attestedFiles(directory, state);
  const subjects = await attestationSubjects(directory, state);
  if (state.attestation?.subjects) sameSubjects(subjects, state.attestation.subjects);
  const digests = new Map(subjects.map(({ name, sha256 }) => [name, sha256]));
  const check = async (name: string, path: string) => {
    try {
      await run("gh", ["attestation", "verify", path, "--repo", repo, "--cert-identity-regex", attestationSigner(repo)]);
    } catch (error) {
      throw new Error(`${name} has no valid attestation from ${repo}.`, { cause: error });
    }
    log(`[npr] verified the attestation of ${name} at sha256:${digests.get(name)}`);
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
  log(`[npr] verified attestations of ${subjectCount([...files, ...images])} from ${repo}`);
}
