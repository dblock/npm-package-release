import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Git, ReleaseWorkflow } from "../../dist/index.js";
import { releaseFixture } from "./release-fixture.js";

export const tip = async (fixture) => (await fixture.git("ls-remote", "origin", "refs/heads/master")).split("\t")[0];
export const remoteTags = async (fixture) => (await fixture.git("ls-remote", "--tags", "origin")).split("\n").filter(Boolean).map((line) => line.split("\t")[1]);

export async function change(fixture, message, edit = {}) {
  await fixture.git("switch", "--quiet", "master");
  for (const [path, text] of Object.entries(edit)) await writeFile(join(fixture.cwd, path), text);
  await fixture.git("add", ".");
  await fixture.git("commit", "--quiet", "--allow-empty", "-m", message);
  await fixture.git("push", "--quiet", "origin", "master");
  return fixture.commit();
}

export const dated = (...versions) => ({
  "CHANGELOG.md": ["# Changelog", ...versions.map((version) => `## ${version} (2026/01/02)\n\n- Changes of ${version}.`)].join("\n\n") + "\n",
});

/** A project whose branch keeps version 0.1.0 and whose changelog dates the versions to release. */
export async function tagOnlyFixture(t, versions = ["1.2.0"], settings = {}) {
  const fixture = await releaseFixture(t, { ...settings, intercept: async (program, args, options, context) => {
    const handled = await settings.intercept?.(program, args, options, context);
    if (handled !== undefined) return handled;
    if (program === "gh" && args[0] === "release" && args[1] === "create") (context.created ??= []).push(args);
  } });
  delete fixture.config.next;
  fixture.config.branchUpdates = "none";
  await change(fixture, "Date the changelog", dated(...versions));
  return fixture;
}

export const release = (fixture, version, config = {}) =>
  new ReleaseWorkflow({ ...fixture.config, host: null, ...config }).run({ ...fixture, version });

/** Prepares channel builds, as an earlier job would, and returns their versions without keeping them. */
export function channelVersions(fixture, options = {}) {
  return async (source, requested) => {
    await fixture.git("switch", "--quiet", "--detach", source);
    const repository = new Git((program, args) => fixture.run(program, args, { cwd: fixture.cwd }),
      { defaultBranch: "master", channel: "next", branchUpdates: "none", ...options });
    await repository.initialize();
    const version = await repository.channelVersion(JSON.parse(await fixture.git("show", `${source}:package.json`)).version, "next", requested);
    await repository.checkVersion(version);
    return version;
  };
}
