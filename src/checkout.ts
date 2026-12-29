import type { ReleaseRepository } from "./contracts.js";

/**
 * Fails when a hook or command committed or checked out another commit, because the release files may then come from
 * a commit other than the tagged one.
 */
export async function unmoved(repository: ReleaseRepository, commit: string): Promise<void> {
  const head = await repository.head?.();
  if (head !== undefined && head !== commit) {
    throw new Error(`The release expects commit ${commit} to be checked out, but a hook or command moved the checkout to ${head}. ` +
      "Hooks and commands must not commit or check out another commit during a release.");
  }
}
