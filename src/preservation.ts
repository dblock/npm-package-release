import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { zipFiles } from "./download.js";
import type { Downloader } from "./download.js";
import type { Environment } from "./contracts.js";

/** The name of the prepublication upload of an Actions run attempt, as both Actions interfaces upload it. */
export function preservedArtifactName(run: string, attempt: string): string {
  return `npm-release-prepared-${run}-${attempt}`;
}

const positive = /^[1-9]\d*$/u;

async function retained(directory: string, file: string): Promise<Buffer> {
  const path = join(directory, ...file.split("/"));
  try {
    if (!(await lstat(path)).isFile()) throw new Error(`Retained ${file} is not a regular file.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Retained ${file} is missing.`);
    throw error;
  }
  return readFile(path);
}

/**
 * Downloads the prepublication upload of this run attempt with a `GitHubDownloader`, which lists this run's artifacts
 * through the REST API and checks the run, expiry, size, and digest, then checks that every required file of the upload
 * has the retained bytes. `NPR_ARTIFACT_ID` names the upload step's artifact and must be set. An upload that is not listed
 * or served yet is tried up to six times, five seconds apart.
 */
export async function verifyPreservation({ downloader, env, directory, required }: {
  /** A downloader bound to the release context. */
  readonly downloader: Downloader;
  readonly env: Environment;
  readonly directory: string;
  /** Paths inside the artifacts directory, with `/` separators, that the upload must hold unchanged. */
  readonly required: readonly string[];
}): Promise<string> {
  const id = env.NPR_ARTIFACT_ID ?? "";
  const run = env.GITHUB_RUN_ID ?? "";
  const attempt = env.GITHUB_RUN_ATTEMPT ?? "";
  if (!positive.test(id)) throw new Error("NPR_ARTIFACT_ID must be the positive artifact-id of the prepublication upload.");
  if (!positive.test(run) || !positive.test(attempt)) {
    throw new Error("Verifying the prepublication upload requires GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT.");
  }
  const name = preservedArtifactName(run, attempt);
  let bytes: Uint8Array | undefined;
  for (let tries = 1; !bytes; tries++) {
    let unseen: unknown;
    try {
      // Artifact names are unique within a run, and this name binds the run and the attempt.
      for await (const artifact of downloader.artifacts((candidate) => candidate === name)) bytes = artifact.bytes;
    } catch (error) {
      if (!(error as { unseenArtifact?: boolean }).unseenArtifact) throw error;
      unseen = error;
    }
    if (bytes) break;
    // GitHub can take a moment to see an artifact that was just uploaded.
    if (tries >= 6) throw unseen ?? new Error(`This run has no prepublication upload ${name}.`);
    await new Promise((resolve) => globalThis.setTimeout(resolve, 5_000));
  }
  const files = new Map(zipFiles(name, bytes).filter(({ directory: folder }) => !folder).map((file) => [file.path, file]));
  for (const path of required) {
    const expected = await retained(directory, path);
    const file = files.get(path);
    if (!file) throw new Error(`Prepublication upload ${name} is missing ${path}.`);
    let content: Uint8Array;
    try {
      content = file.method === 0 ? file.data : inflateRawSync(file.data, { maxOutputLength: Math.max(file.size, 1) });
    } catch { throw new Error(`Artifact ${name} is not a valid ZIP.`); }
    if (content.length !== file.size || crc32(content) !== file.crc) throw new Error(`Artifact ${name} is not a valid ZIP.`);
    if (!expected.equals(content)) throw new Error(`Prepublication upload ${name} differs from the retained ${path}.`);
  }
  return `verified prepublication upload ${name} (artifact ${id}, ${required.length} files)`;
}
