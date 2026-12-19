import { createHash } from "node:crypto";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ASSET_DIRECTORY } from "./assets.js";
import { releaseArtifacts } from "./services.js";
import type { Command, Environment, Log, ReleaseState } from "./contracts.js";

/** The checksums file the prepared release lists its attestation subjects in, for `actions/attest`. */
export const ATTESTATION_SUBJECTS = "attestation-subjects.txt";

/** A file the release publishes or attaches, as an attestation subject: its released name and SHA-256 digest. */
export interface AttestationSubject {
  readonly name: string;
  readonly sha256: string;
}

/** The build provenance attestation `actions/attest` created for the release files before publication. */
export interface ReleaseAttestation {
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

/** The released name and digest of every file the release publishes or attaches, read from the retained copies. */
export async function attestationSubjects(directory: string, state: ReleaseState): Promise<readonly AttestationSubject[]> {
  const subjects: AttestationSubject[] = [];
  for (const { name, path } of attestedFiles(directory, state)) {
    if (!(await lstat(path)).isFile()) throw new Error(`Retained ${name} is not a regular file.`);
    subjects.push(Object.freeze({ name, sha256: createHash("sha256").update(await readFile(path)).digest("hex") }));
  }
  if (!subjects.length) throw new Error("The release has no files to attest.");
  return Object.freeze(subjects);
}

function checksums(subjects: readonly AttestationSubject[]): string {
  return subjects.map(({ name, sha256 }) => `${sha256}  ${name}\n`).join("");
}

/** The number of files as words, such as `1 file` or `4 files`. */
export function fileCount(count: number): string {
  return `${count} ${count === 1 ? "file" : "files"}`;
}

function attestationId(env: Environment): string | undefined {
  const id = env.NPR_ATTESTATION_ID?.trim();
  if (!id && env.NPR_ATTEST === "true") throw new Error("Attestation was requested, but the attest step produced no attestation ID.");
  return id || undefined;
}

/**
 * Write the attestation subjects of a prepared release as a `sha256sum` checksums file, for `subject-checksums`.
 * Publication after an attestation keeps the file that was attested, so `releaseAttestation` compares the files with it.
 */
export async function writeAttestationSubjects(directory: string, state: ReleaseState, env: Environment = {}): Promise<void> {
  const subjects = checksums(await attestationSubjects(directory, state));
  await writeFile(join(directory, ATTESTATION_SUBJECTS), subjects, { flag: attestationId(env) ? "wx" : "w" }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
}

/**
 * The attestation created for this release before publication, or null when `NPR_ATTESTATION_ID` is unset or empty,
 * unless `NPR_ATTEST` is `true`.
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
  return Object.freeze({ id, ...(url ? { url } : {}), ...(repository ? { repository } : {}), subjects });
}

/**
 * Check every file the release publishes or attaches with `gh attestation verify FILE --repo OWNER/REPO`, which fails
 * unless GitHub holds a valid build provenance attestation for its digest from a workflow in that repository.
 */
export async function verifyAttestations({ directory, state, repository, run, log }: {
  readonly directory: string; readonly state: ReleaseState; readonly repository?: string; readonly run: Command; readonly log: Log;
}): Promise<void> {
  const repo = repository?.trim() || state.attestation?.repository;
  if (!repo) throw new Error("Name the repository whose attestations to verify with --repo OWNER/REPO.");
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repo)) throw new Error("Attestations need a GitHub OWNER/REPO repository.");
  const files = attestedFiles(directory, state);
  if (!files.length) throw new Error("The release has no files to attest.");
  for (const { name, path } of files) {
    try {
      await run("gh", ["attestation", "verify", path, "--repo", repo]);
    } catch (error) {
      throw new Error(`${name} has no valid attestation from ${repo}.`, { cause: error });
    }
  }
  log(`[npr] verified attestations of ${fileCount(files.length)} from ${repo}`);
}
