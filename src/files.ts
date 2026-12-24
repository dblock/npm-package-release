import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

/** A file attached to the GitHub Release next to the project archives, as retained and recorded in the inventory. */
export interface ReleaseAssetFile {
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Read a regular file through one handle that never follows a symbolic link, so that a swapped path cannot change what
 * is read. `label` names the file in errors. A file larger than `limit` bytes is not read, and `oversized` is the error.
 */
export async function regularFile(path: string, label: string,
  { limit, oversized }: { readonly limit?: number; readonly oversized?: string } = {}): Promise<Uint8Array> {
  let handle;
  try { handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new Error(`${label} must be a regular file.`);
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || (await lstat(path)).isSymbolicLink()) throw new Error(`${label} must be a regular file.`);
    if (limit !== undefined && info.size > limit) throw new Error(oversized ?? `${label} is larger than ${limit} bytes.`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** Whether GitHub keeps an asset name as given: it renames names with other characters or a leading or trailing period. */
export function assetName(name: unknown): string {
  if (typeof name !== "string" || !/^[A-Za-z0-9_+-](?:[A-Za-z0-9._+-]*[A-Za-z0-9_+-])?$/u.test(name)) {
    throw new Error(`Release asset name ${JSON.stringify(name)} must use letters, digits, ".", "_", "+", and "-", ` +
      "without a leading or trailing period, which GitHub would rename.");
  }
  return name;
}
