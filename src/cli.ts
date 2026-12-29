import { resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { bootstrap, reserve, trust } from "./bootstrap.js";
import { release, verify, prepare, preflight, notifyFailure } from "./release.js";
import { version } from "./index.js";
import { attestationKinds } from "./attestation.js";

export const help = `Usage: npr [--help | --version]
       npr release [--config npr.config.js] [--release-version X.Y.Z|CHANNEL] [--artifact-directory PATH]
       npr prepare [--config npr.config.js] [--release-version X.Y.Z|CHANNEL] [--artifact-directory PATH]
       npr preflight [--config npr.config.js] [--release-version X.Y.Z|CHANNEL]
       npr notify-failure [--config npr.config.js] [--release-version X.Y.Z|CHANNEL] [--artifact-directory PATH]
       npr verify [--artifact-directory PATH] [--attestations "build-provenance sbom" [--repo OWNER/REPO]]
       npr reserve [--name NAME] [--license SPDX] [--dry-run]
       npr trust [--name NAME] [--repo OWNER/REPO] [--file release.yml] [--env release] [--config npr.config.js] [--dry-run]
       npr bootstrap [--name NAME] [--license SPDX] [--repo OWNER/REPO] [--file release.yml] [--env release] [--config npr.config.js] [--dry-run]

Release publishes to npm, unless configured without a registry, and pushes Git commits/tags.
Verify never publishes. With --attestations, it also checks each released file and image for the kinds listed, build-provenance or sbom, with gh attestation verify.
Preflight checks the checkout, npm Trusted Publishing, push access, and repository rules without changing anything.
Prepare validates and preserves artifacts without publishing. Release reconciles the current checkout.
Release runs the configured successCommand or failureCommand; notify-failure runs failureCommand for an earlier failure.
A --release-version naming a declared channel, such as next, or its build X.Y.Z-next.N, makes a build that is tagged but not committed.
Reserve publishes an empty, deprecated 0.0.0 placeholder for an unpublished npm name.
Trust configures GitHub Actions Trusted Publishing for an existing npm package.
Bootstrap reserves a new name, then configures Trusted Publishing.
Trust and bootstrap also read the GitHub rules of the release branch, and say when branchUpdates in the config does not fit them.
Names, licenses, and repositories default to ./package.json and the origin remote.
`;

const setup = { reserve, trust, bootstrap } as const;
type Setup = keyof typeof setup;

function setupOptions(action: Setup): ParseArgsConfig["options"] {
  const text = { type: "string" } as const;
  return {
    name: text,
    "dry-run": { type: "boolean" },
    ...(action !== "trust" ? { license: text } : {}),
    ...(action !== "reserve" ? { repo: text, file: text, env: text, config: text } : {}),
  };
}

async function runSetup(action: Setup, flags: string[]) {
  const { values, positionals } = parseArgs({ args: flags, options: setupOptions(action), allowPositionals: true });
  if (positionals.length) throw new Error("Unexpected positional arguments.");
  const options = values as Record<string, string | boolean | undefined>;
  await setup[action]({
    name: options.name as string | undefined,
    license: options.license as string | undefined,
    repo: options.repo as string | undefined,
    file: options.file as string | undefined,
    environment: options.env as string | undefined,
    config: options.config as string | undefined,
    dryRun: options["dry-run"] === true,
  });
}

export async function main(args = process.argv.slice(2)) {
  if (!args.length || (args.length === 1 && args[0] === "--help")) {
    process.stdout.write(help);
    return;
  }
  if (args.length === 1 && args[0] === "--version") {
    process.stdout.write(`${version}\n`);
    return;
  }
  const [action, ...flags] = args;
  if (Object.hasOwn(setup, action)) return await runSetup(action as Setup, flags);
  if (!["release", "prepare", "preflight", "verify", "notify-failure"].includes(action)) throw new Error("Unknown arguments. Use npr --help.");
  const { values, positionals } = parseArgs({
    args: flags,
    options: {
      ...(action !== "preflight" ? { "artifact-directory": { type: "string" } } : {}),
      ...(action !== "verify" ? { config: { type: "string", default: "npr.config.js" } } : {}),
      ...(["release", "prepare", "preflight", "notify-failure"].includes(action) ? { "release-version": { type: "string" } } : {}),
      ...(action === "verify" ? { attestations: { type: "string" }, repo: { type: "string" } } : {}),
    },
    allowPositionals: true,
  });
  if (positionals.length) throw new Error("Unexpected positional arguments.");
  if (action === "verify") {
    const repo = (values.repo as string | undefined)?.trim() || undefined;
    const attestations = attestationKinds(values.attestations as string | undefined);
    if (repo !== undefined && !attestations.length) throw new Error("--repo applies to --attestations.");
    return await verify({ artifactDirectory: values["artifact-directory"] as string | undefined, attestations, ...(repo === undefined ? {} : { repository: repo }) });
  }
  const { default: config } = await import(pathToFileURL(resolve(values.config as string)).href);
  if (action === "preflight") return void await preflight(config, { version: values["release-version"] as string | undefined });
  const options = { version: values["release-version"] as string | undefined, artifactDirectory: values["artifact-directory"] as string | undefined };
  if (action === "prepare") return await prepare(config, options);
  if (action === "notify-failure") return await notifyFailure(config, options);
  return await release(config, options);
}
