import { valid } from "semver";
import { releaseVersion, knownOptions } from "./command.js";
import { distTag } from "./package.js";
import { previousRelease, releaseMessage } from "./branch-updates.js";
import type { Configuration, ReleaseNotesSource, ReleaseRepository } from "./contracts.js";

/** The commits listed in channel release notes before the rest are summarized. */
const NOTES_LIMIT = 100;

/** Where a channel build goes: `github` is the GitHub Release of the configured host, `npm` the configured publisher. */
export type Destination = "github" | "npm";

/** The destinations there are, in order. */
export const DESTINATIONS: readonly Destination[] = Object.freeze(["github", "npm"]);

/** Words a channel can't be named, because they read as a dist-tag or a version bump. */
const RESERVED = ["latest", "major", "minor", "patch", "premajor", "preminor", "prepatch", "prerelease"];

/** Settings of a pre-release channel, declared in `channels` by name and selected with that name as the version. */
export class Channel {
  /** Where builds go; `["github"]` when omitted. Adding `npm` publishes with the channel name as the dist-tag. */
  readonly destinations: readonly Destination[];
  /** How many GitHub Releases of the channel to keep, newest first; all of them when omitted. */
  readonly keep?: number;

  constructor(options: { readonly destinations?: readonly Destination[]; readonly keep?: number } = {}) {
    knownOptions("Channel", options, ["destinations", "keep"]);
    const { destinations = ["github"], keep } = options;
    if (!Array.isArray(destinations) || !destinations.length || new Set(destinations).size !== destinations.length ||
      destinations.some((destination) => !DESTINATIONS.includes(destination))) {
      throw new Error(`Channel destinations must be a nonempty list of distinct ${DESTINATIONS.join(" and ")} entries.`);
    }
    if (keep !== undefined && (!Number.isSafeInteger(keep) || keep < 1)) throw new Error("Channel keep must be a positive integer.");
    if (keep !== undefined && !destinations.includes("github")) {
      throw new Error("Channel keep applies to GitHub Releases; add github to destinations or omit keep.");
    }
    this.destinations = Object.freeze([...destinations]);
    if (keep !== undefined) this.keep = keep;
    Object.freeze(this);
  }
}

/**
 * A validated pre-release channel name: lowercase letters, digits, and hyphens, starting with a letter. It names the
 * prerelease identifier and the npm dist-tag, so it can be neither `latest`, a bump keyword, nor a `release-BRANCH`
 * maintenance tag.
 */
export function channelName(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]*$/u.test(value)) {
    throw new Error(`Channel name ${JSON.stringify(value)} must be lowercase letters, digits, and hyphens, starting with a letter.`);
  }
  if (RESERVED.includes(value) || value.startsWith("release-")) {
    throw new Error(`Channel name ${value} is reserved: it must not be ${RESERVED.join(", ")}, or a release-BRANCH dist-tag.`);
  }
  try { distTag(value); } catch { throw new Error(`Channel name ${value} is not a valid npm dist-tag.`); }
  return value;
}

/** The validated `channels` of a configuration as a frozen copy, checked against its publisher and host. */
export function channelOptions(config: Configuration): Pick<Configuration, "channels"> {
  if (!config || typeof config !== "object" || config.channels === undefined) return {};
  const { channels } = config;
  if (!channels || typeof channels !== "object" || Array.isArray(channels) || Object.getPrototypeOf(channels) !== Object.prototype) {
    throw new Error("channels must map channel names to Channel instances.");
  }
  for (const [name, channel] of Object.entries(channels)) {
    channelName(name);
    if (!(channel instanceof Channel)) throw new Error(`Channel ${name} must be a Channel instance.`);
    if (channel.destinations.includes("github") && config.host === null) {
      throw new Error(`Channel ${name} sends builds to github, which needs a release host; omit host: null.`);
    }
    if (channel.keep !== undefined && config.host && typeof config.host.prune !== "function") {
      throw new Error(`Channel ${name} sets keep, which needs a release host that implements prune.`);
    }
    if (channel.keep !== undefined && config.repository && typeof config.repository.channelBuilds !== "function") {
      throw new Error(`Channel ${name} sets keep, which needs a repository that implements channelBuilds.`);
    }
    if (channel.destinations.includes("npm") && config.publisher === null) {
      throw new Error(`Channel ${name} sends builds to npm, which needs a publisher; omit publisher: null.`);
    }
  }
  return { channels: Object.freeze({ ...channels }) };
}

/** Whether a requested version is a channel name rather than a version: it starts with a letter, but not `v` and a digit. */
export function namesChannel(version: string | undefined): version is string {
  return /^[a-z]/iu.test(version ?? "") && !/^v\d/iu.test(version ?? "");
}

/** The declared channel that a requested version names, such as `next`, or is a build of, such as `1.2.0-next.14`. */
export function declaredChannel({ channels = {} }: Configuration, version?: string): string | undefined {
  const requested = version?.trim() ?? "";
  return Object.keys(channels).find((name) => name === requested || channelBuild(`v${requested}`, name) !== undefined);
}

/** A declared channel, and the exact version of its build when an earlier job chose one. */
export interface SelectedChannel {
  readonly name: string;
  readonly channel: Channel;
  readonly version?: string;
}

/**
 * The declared channel that a requested version selects, or `undefined` for an empty version or one such as `1.2.0` or
 * `1.2.0-rc.1` that is no build of a declared channel. A name that isn't declared fails with the declared names.
 */
export function selectedChannel(config: Configuration, version?: string): SelectedChannel | undefined {
  const name = version?.trim();
  const channels = config.channels ?? {};
  const declared = declaredChannel(config, name);
  if (declared !== undefined) return Object.freeze({ name: declared, channel: channels[declared]!, ...(declared === name ? {} : { version: name! }) });
  if (namesChannel(name)) {
    const names = Object.keys(channels);
    throw new Error(`Unknown version or channel ${JSON.stringify(name)}: expected MAJOR.MINOR.PATCH, a prerelease, or ` +
      (names.length ? `a declared channel: ${names.join(", ")}.` : "a channel declared in channels."));
  }
  return undefined;
}

/** The version of a channel build. Fails when an earlier job chose a version that is not the next build of the source. */
export async function channelBuildVersion(repository: ReleaseRepository, { name, version: requested }: SelectedChannel, base: string): Promise<string> {
  const version = await repository.channelVersion!(channelBase(base), name, requested);
  if (requested !== undefined && version !== requested) {
    throw new Error(`Version ${requested} is not the next build of the ${name} channel from this commit, which is ${version}. ` +
      `Pass that version, or ${name} to choose it.`);
  }
  return version;
}

/** The stable version a channel release precedes: the numeric part of the selected version, `1.2.0` for `1.2.0-rc.2`. */
export function channelBase(version: string): string {
  return releaseVersion(version).replace(/-.*$/u, "");
}

/** The stable version and number of a build of the channel, such as `1.2.0` and 14 for `v1.2.0-next.14`, or `undefined` for any other tag. */
export function channelBuild(tag: string, channel: string): { readonly base: string; readonly build: number } | undefined {
  const [, base, build] = new RegExp(`^v(\\d+\\.\\d+\\.\\d+)-${channelName(channel)}\\.(0|[1-9]\\d*)$`, "u").exec(tag) ?? [];
  if (base === undefined || valid(base) !== base || !Number.isSafeInteger(Number(build))) return undefined;
  return { base, build: Number(build) };
}

/**
 * Notes for a channel release of a changelog that doesn't generate them: the commit subjects since the highest stable
 * release that the source follows, or all commits without one. The changelog file is never read or changed.
 */
export class ChannelNotes {
  async generate({ cwd, commit, version, remote, run }: ReleaseNotesSource): Promise<string> {
    releaseVersion(version);
    const git = (...args: string[]) => run("git", args, { cwd });
    const release = await previousRelease(git, commit, { remote, below: version });
    const previous = release?.tag;
    const subjects = (await git("log", "--no-merges", "--format=%s", release ? `${release.commit}..${commit}` : commit))
      .split(/\r?\n/u).map((subject) => subject.trim()).filter((subject) => subject && !releaseMessage(subject));
    const listed = subjects.slice(0, NOTES_LIMIT).map((subject) => `- ${subject}`);
    if (subjects.length > NOTES_LIMIT) listed.push(`- And ${subjects.length - NOTES_LIMIT} more.`);
    const since = previous ? ` since ${previous}` : "";
    return [`Pre-release ${version} built from ${commit}.`, "", listed.length ? `Changes${since}:` : `No changes${since}.`,
      ...(listed.length ? ["", ...listed] : [])].join("\n");
  }

  async release({ notes }: { readonly notes?: string }): Promise<string> {
    if (typeof notes !== "string") throw new Error("Channel release notes were not generated.");
    return notes;
  }

  async next(): Promise<void> {}
}
