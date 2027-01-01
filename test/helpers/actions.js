import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { command } from "../../dist/command.js";
import { releaseFixture } from "./release-fixture.js";
import { selfReleaseFixture } from "./self-release.js";
import { parse } from "yaml";

// Each entry is a YAML interface, optionally followed by `@BRANCH` to release from that listed maintenance branch,
// or by `+github-release-notes` to release with GitHub's generated notes instead of a changelog file, or by `+channel`
// to make a `next` channel release of a detached commit after a workflow run.
export async function checkActions(t, archive, files = [
  ".github/workflows/release.yml", "action.yml", "action.yml@0-1-stable", "action.yml+github-release-notes", "action.yml+channel",
]) {
  for (const entry of files) {
    const [interfaceName, mode] = entry.split("+");
    const [file, branch = "master"] = interfaceName.split("@");
    const githubNotes = mode === "github-release-notes";
    const channel = mode === "channel";
    const selfRelease = file === ".github/workflows/self-release.yml";
    const semantic = file === ".github/workflows/release.yml";
    const releasedVersion = semantic ? "1.0.0" : channel ? "0.1.0-next.1" : "0.2.0";
    const source = await readFile(fileURLToPath(new URL(`../../${file}`, import.meta.url)), "utf8");
    const definition = parse(source);
    let releaseDefinition = definition;
    if (selfRelease) {
      assert.equal(definition.jobs.release.uses, "./.github/workflows/release.yml");
      releaseDefinition = parse(await readFile(
        fileURLToPath(new URL(`../../${definition.jobs.release.uses}`, import.meta.url)), "utf8",
      ));
    }
    const steps = file === "action.yml" ? definition.runs.steps : releaseDefinition.jobs.release.steps;
    if (file !== "action.yml") {
      // Releases need a manual dispatch from a branch. A channel release may also follow a push to the default branch, or a
      // successful CI run for one in this repository; the same for the branches input. Never another branch or a fork.
      assert.equal(releaseDefinition.jobs.release.if, "${{ (github.event_name == 'workflow_dispatch' && github.ref_type == 'branch') || " +
        "(inputs.version != '' && ((github.event_name == 'push' && (github.ref == format('refs/heads/{0}', github.event.repository.default_branch) || " +
        "(github.ref_type == 'branch' && contains(format(' {0} ', inputs.branches), format(' {0} ', github.ref_name))))) || " +
        "(github.event_name == 'workflow_run' && github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'push' && " +
        "(github.event.workflow_run.head_branch == github.event.repository.default_branch || " +
        "contains(format(' {0} ', inputs.branches), format(' {0} ', github.event.workflow_run.head_branch))) && " +
        "github.event.workflow_run.head_repository.full_name == github.repository))) }}");
      assert.equal(steps.find((step) => step.uses?.startsWith("actions/checkout@")).with.ref,
        "${{ github.event.workflow_run.head_sha || (github.event_name == 'push' && github.sha) || github.ref }}");
      assert.equal(releaseDefinition.concurrency.group,
        "npm-package-release-${{ github.repository }}${{ github.event_name != 'workflow_dispatch' && inputs.version != '' && format('-{0}', inputs.version) || '' }}");
    }
    const executable = "npm exec --offline -- npr";
    const preparation = steps.findIndex((step) => step.run?.startsWith(`${executable} prepare `));
    const publicationStep = steps.findIndex((step) => step.run?.startsWith(`${executable} release `));
    assert.ok(preparation >= 0 && publicationStep === preparation + 4, `Missing prepublication upload in ${file}`);
    const upload = steps[preparation + 1];
    // Opt-in attestation signs the prepared files after the upload, so a failed attestation publishes nothing.
    const attest = steps[preparation + 2];
    // The version is checked against the lockfile in actions-lock.test.js; the composite action names a commit.
    assert.match(attest.uses, /^actions\/attest@/);
    assert.equal(attest.id, "attest");
    assert.equal(attest.if, file === "action.yml" ? "${{ contains(inputs.attestations, 'build-provenance') }}" :
      "${{ contains(inputs.attestations, 'build-provenance') && !inputs.dry-run }}");
    assert.deepEqual(attest.with, { "subject-checksums": "${{ runner.temp }}/npr-release/attestation-subjects.txt" });
    // An empty sbom-path would sign build provenance instead, so the step also needs the path that preparation returned.
    const sbom = steps[preparation + 3];
    assert.equal(sbom.uses, attest.uses);
    assert.equal(sbom.id, "attest-sbom");
    assert.equal(sbom.if, "${{ contains(inputs.attestations, 'sbom') && steps.prepare.outputs.sbom != ''" +
      (file === "action.yml" ? " }}" : " && !inputs.dry-run }}"));
    assert.deepEqual(sbom.with, { ...attest.with, "sbom-path": "${{ steps.prepare.outputs.sbom }}" });
    // Preflight validates the attestation kinds before anything is built, and publication requires the requested ones.
    for (const step of [steps[preparation - 1], steps[preparation], steps[publicationStep]]) {
      assert.equal((file === "action.yml" ? step.env : releaseDefinition.jobs.release.env).NPR_ATTESTATIONS, "${{ inputs.attestations }}");
    }
    assert.equal(steps[publicationStep].env.NPR_ATTESTATION_ID, "${{ steps.attest.outputs.attestation-id }}");
    assert.equal(steps[publicationStep].env.NPR_ATTESTATION_URL, "${{ steps.attest.outputs.attestation-url }}");
    assert.equal(steps[publicationStep].env.NPR_SBOM_ATTESTATION_ID, "${{ steps.attest-sbom.outputs.attestation-id }}");
    assert.equal(steps[publicationStep].env.NPR_SBOM_ATTESTATION_URL, "${{ steps.attest-sbom.outputs.attestation-url }}");
    assert.match(upload.uses, /^actions\/upload-artifact@/u);
    assert.equal(upload.id, "preserve");
    // Publication downloads and checks that upload before it publishes anything.
    assert.equal(steps[publicationStep].env.NPR_ARTIFACT_ID, "${{ steps.preserve.outputs.artifact-id }}");
    assert.equal(upload.with["if-no-files-found"], "error");
    assert.equal(upload.with["include-hidden-files"], true);
    // A dry run of the reusable workflow prepares and uploads, then skips attestation, publication, and the final upload.
    for (const index of [preparation, preparation + 1]) assert.equal(steps[index].if, undefined);
    assert.equal(steps[publicationStep].if, file === "action.yml" ? undefined : "${{ !inputs.dry-run }}");
    if (file !== "action.yml") {
      assert.deepEqual(steps.filter((step) => step.if?.includes("dry-run")).map((step) => step.name),
        ["Attest Release Files", "Attest SBOM", "Publish Release", "Run Failure Command", "Preserve Release Artifacts"]);
    }
    if (file !== "action.yml") {
      const identity = steps.find((step) => step.name === "Configure Git Identity");
      assert.deepEqual(identity.env, { NPR_GIT_USER_NAME: "${{ inputs.git-user-name }}", NPR_GIT_USER_EMAIL: "${{ inputs.git-user-email }}" });
      assert.equal(identity.run.trim(), 'git config --local user.name "$NPR_GIT_USER_NAME"\ngit config --local user.email "$NPR_GIT_USER_EMAIL"');
      const inputs = releaseDefinition.on.workflow_call.inputs;
      assert.equal(inputs["git-user-name"].default, "github-actions[bot]");
      assert.equal(inputs["git-user-email"].default, "41898282+github-actions[bot]@users.noreply.github.com");
    }
    // A failure that npr release cannot see, in preflight, preparation or before publication, runs the failure command.
    const notify = steps.find((step) => step.name === "Run Failure Command");
    assert.equal(notify.if.replaceAll(/\s+/gu, " "), "${{ failure() && " + (file === "action.yml" ? "" : "!inputs.dry-run && ") +
      "(steps.preflight.outcome == 'failure' || steps.prepare.outcome == 'failure' || (steps.prepare.outcome == 'success' && steps.publish.outcome == 'skipped')) }}");
    assert.equal(steps[preparation].id, "prepare");
    assert.equal(steps[publicationStep].id, "publish");
    assert.match(notify.run, /^npm exec --offline -- npr notify-failure /u);
    const prerequisites = steps[preparation - 1];
    assert.equal(prerequisites.id, "preflight");
    assert.equal(prerequisites.run, `${executable} preflight --config "$NPR_CONFIG" --release-version "$NPR_VERSION"`);
    assert.equal(prerequisites.if, undefined);
    const fixture = selfRelease ?
      await selfReleaseFixture(t, fileURLToPath(new URL("../../", import.meta.url)), true) :
      await releaseFixture(t);
    const bin = join(fixture.directory, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "package.json"), '{"type":"module"}\n');
    if (!selfRelease) {
      await writeFile(join(fixture.cwd, ".gitignore"), "node_modules/\n");
      await command("npm", ["install", "--save-dev", "--ignore-scripts", "--no-audit", "--no-fund", archive], {
        cwd: fixture.cwd,
      });
      await writeFile(join(fixture.cwd, "npr.config.js"),
        semantic ?
          'import { SemanticReleaseWorkflow } from "npm-package-release"; export default new SemanticReleaseWorkflow();\n' :
          githubNotes ?
            'import { ReleaseWorkflow, GitHubReleaseNotes } from "npm-package-release"; export default new ReleaseWorkflow({ changelog: new GitHubReleaseNotes() });\n' :
            channel ?
              'import { Channel, ReleaseWorkflow, IntrideaChangelog } from "npm-package-release"; export default new ReleaseWorkflow({ changelog: new IntrideaChangelog(), channels: { next: new Channel() } });\n' :
            'import { ReleaseWorkflow, IntrideaChangelog } from "npm-package-release"; export default new ReleaseWorkflow({ changelog: new IntrideaChangelog()' +
              (branch === "master" ? "" : `, branches: ["master", "${branch}"]`) + " });\n");
      // GitHub's notes replace the changelog file, and start after the previous stable release tag.
      if (githubNotes) {
        await fixture.git("tag", "v0.1.0");
        await fixture.git("push", "origin", "v0.1.0");
        await fixture.git("rm", "--quiet", "CHANGELOG.md");
      }
      await fixture.git("add", ".");
      await fixture.git("commit", "-m", "feat: install release tooling");
      await fixture.git("push", "origin", "master");
    }
    const publication = join(fixture.directory, "publication.json");
    const hosted = join(fixture.directory, "hosted.json");
    const generated = join(fixture.directory, "generated-notes.json");
    const notesRequests = join(fixture.directory, "generated-notes-requests.jsonl");
    const attestationRequests = join(fixture.directory, "attestation-requests.jsonl");
    const notes = "## What's Changed\n\n* Release from pull requests by @dev in https://github.com/npr-test/example/pull/42\n\n" +
      "**Full Changelog**: https://github.com/npr-test/example/compare/v0.1.0...v0.2.0\n";
    await writeFile(generated, JSON.stringify({ body: notes }));
    const npm = join(bin, "npm-shim.mjs");
    const realNpm = process.env.npm_execpath;
    await writeFile(npm, `
import { spawnSync, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
const args = process.argv.slice(2);
const publication = ${JSON.stringify(publication)};
if (args[0] === "view") {
  if (existsSync(publication)) process.stdout.write(readFileSync(publication));
  else { process.stdout.write('{"error":{"code":"E404"}}'); process.exitCode = 1; }
} else if (args[0] === "publish") {
  if (existsSync(publication)) throw new Error("Duplicate publication");
  const bytes = readFileSync(args[1]);
  const metadata = JSON.parse(execFileSync("tar", ["-xOf", args[1], "package/package.json"], { encoding: "utf8" }));
  writeFileSync(publication, JSON.stringify({
    name: metadata.name, version: metadata.version, tag: args.find((arg) => arg.startsWith("--tag=")),
    dist: {
      integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64"),
      shasum: createHash("sha1").update(bytes).digest("hex"),
    },
  }));
} else {
  const result = spawnSync(process.execPath, [${JSON.stringify(realNpm)}, ...args], { stdio: "inherit" });
  process.exitCode = result.status ?? 1;
}
`);
    const shell = join(bin, "script-shell");
    const quotedNpm = "'" + npm.replaceAll("'", "'\\''") + "'";
    await writeFile(shell, `#!/bin/sh\nexport npm_execpath=${quotedNpm}\nexec /bin/sh "$@"\n`, { mode: 0o755 });
    await writeFile(join(bin, "gh"), `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { basename } from "node:path";
const args = process.argv.slice(2);
const hosted = ${JSON.stringify(hosted)};
if (args[0] === "attestation") {
  appendFileSync(${JSON.stringify(attestationRequests)}, JSON.stringify(args) + "\\n");
} else if (args[0] === "api" && args.includes("repos/npr-test/example/releases/generate-notes")) {
  appendFileSync(${JSON.stringify(notesRequests)}, JSON.stringify(args) + "\\n");
  process.stdout.write("HTTP/2.0 200 OK\\n\\n" + readFileSync(${JSON.stringify(generated)}, "utf8"));
} else if (args[0] === "api") {
  if (args[1] === "repos/npr-test/example/releases/assets/42") process.stdout.write(readFileSync(hosted + ".tgz"));
  else if (existsSync(hosted)) process.stdout.write("HTTP/2.0 200 OK\\n\\n" + readFileSync(hosted, "utf8"));
  else { process.stdout.write("HTTP/2.0 404 Not Found\\n\\n{}"); process.exitCode = 1; }
} else if (args[0] === "release" && args[1] === "create") {
  if (existsSync(hosted)) throw new Error("Duplicate hosted release");
  if (existsSync(hosted + ".outage")) {
    unlinkSync(hosted + ".outage");
    throw new Error("Simulated hosting outage");
  }
  writeFileSync(hosted, JSON.stringify({
    tag_name: args[2], name: args[args.indexOf("--title") + 1],
    body: readFileSync(args[args.indexOf("--notes-file") + 1], "utf8"),
    draft: false, prerelease: args.includes("--prerelease"), latest: args.find((arg) => arg.startsWith("--latest")) ?? null,
    assets: [{ name: basename(args[3]), id: 42 }],
  }));
  writeFileSync(hosted + ".tgz", readFileSync(args[3]));
} else throw new Error("Unexpected hosted operation");
`, { mode: 0o755 });
    const artifacts = join(fixture.directory, "npr-release");
    const env = {
      ...fixture.env,
      PATH: bin + delimiter + process.env.PATH,
      ...(selfRelease ? { npm_config_cache: join(fixture.directory, "npm-cache") } : {}),
      npm_config_script_shell: shell,
      NPR_CONFIG: "npr.config.js", NPR_VERSION: semantic ? "" : channel ? "next" : "0.2.0", NPR_TIMEZONE: "America/New_York",
      NPR_ARTIFACTS: artifacts, RUNNER_TEMP: fixture.directory, NPR_DEFAULT_BRANCH: "master",
      GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: channel ? "workflow_run" : "workflow_dispatch", GITHUB_REF: `refs/heads/${branch}`,
      GITHUB_STEP_SUMMARY: join(fixture.directory, "summary.md"), GH_TOKEN: "isolated-test-only", GITHUB_REPOSITORY: "npr-test/example",
    };
    if (selfRelease) {
      await assert.rejects(readFile(join(fixture.cwd, "dist/index.js")), { code: "ENOENT" });
      const build = steps.find((step) => step.name === "Build Release Tooling");
      assert.equal(build.if, "${{ inputs.build-command != '' }}");
      assert.deepEqual(build.env, { NPR_BUILD_COMMAND: "${{ inputs.build-command }}" });
      const setup = [steps.find((step) => step.name === "Install Project Dependencies")];
      const buildCommand = definition.jobs.release.with["build-command"];
      assert.equal(buildCommand, "npm run build");
      setup.push(build);
      for (const step of setup) {
        // The build command reaches the shell through the environment, never by expanding the input into the script.
        await command("bash", ["-euo", "pipefail", "-c", step.run], {
          cwd: fixture.cwd, env: step === build ? { ...env, NPR_BUILD_COMMAND: buildCommand } : env,
        });
      }
    }
    const remoteHead = async (name) => (await fixture.git("ls-remote", "origin", `refs/heads/${name}`)).split(/\s/u)[0];
    const master = await remoteHead("master");
    if (branch !== "master") {
      // An unlisted branch fails in the real prepare command before anything is built.
      await fixture.git("switch", "-c", "unlisted");
      await assert.rejects(command("bash", ["-euo", "pipefail", "-c", steps[preparation].run], {
        cwd: fixture.cwd, env: { ...env, GITHUB_REF: "refs/heads/unlisted" },
      }), /Release checkout must be on a listed release branch: master, 0-1-stable\./u);
      await fixture.git("switch", "-c", branch);
      await fixture.git("push", "-u", "origin", branch);
    }
    // The reusable workflow checks out the commit a workflow run tested for a channel release, detached.
    const changelog = await readFile(join(fixture.cwd, "CHANGELOG.md"), "utf8").catch(() => null);
    if (channel) await fixture.git("switch", "--quiet", "--detach");
    const remoteRefs = await fixture.git("ls-remote", "origin");
    // Preparation sees the requested kinds before the attest step ran; maintenance releases don't attest.
    const attested = branch === "master";
    if (attested) env.NPR_ATTESTATIONS = "build-provenance";
    await command("bash", ["-euo", "pipefail", "-c", steps[preparation].run], { cwd: fixture.cwd, env });
    // Preparation, the last thing a dry run does before uploading, pushes and publishes nothing.
    assert.equal(await fixture.git("ls-remote", "origin"), remoteRefs);
    await assert.rejects(readFile(publication), { code: "ENOENT" });
    await assert.rejects(readFile(hosted), { code: "ENOENT" });
    const durable = join(fixture.directory, "uploaded-artifacts");
    await cp(artifacts, durable, { recursive: true });
    const prepared = JSON.parse(await readFile(join(durable, "release.json"), "utf8"));
    const bytes = await readFile(join(durable, prepared.artifacts[0].filename));
    // The attest step signs exactly the files the release publishes or attaches, as sha256sum lines.
    assert.equal(await readFile(join(durable, "attestation-subjects.txt"), "utf8"),
      `${createHash("sha256").update(bytes).digest("hex")}  ${prepared.artifacts[0].filename}\n`);
    // As the attest step would output them, for the publication step's environment.
    if (attested) Object.assign(env, { NPR_ATTESTATION_ID: "77", NPR_ATTESTATION_URL: "https://github.com/npr-test/example/attestations/77" });
    await assert.rejects(readFile(join(durable, "checkpoint.json")), { code: "ENOENT" });
    for (const line of (await readFile(env.GITHUB_ENV, "utf8")).trim().split("\n")) {
      const equals = line.indexOf("=");
      env[line.slice(0, equals)] = line.slice(equals + 1);
    }
    assert.equal(env.NPR_SOURCE_COMMIT, prepared.initialCommit);
    assert.equal(env.NPR_MANIFEST_VERSION, prepared.previousVersion);
    assert.equal(env.NPR_RELEASE_DATE, prepared.date);
    assert.match(env.SOURCE_DATE_EPOCH, /^\d+$/u);
    if (semantic) {
      assert.equal(prepared.semantic.decision.version, releasedVersion);
      assert.equal(prepared.nextVersion, undefined);
      assert.equal(JSON.parse(await readFile(env.NPR_STATE_FILE, "utf8")).analysis.version, releasedVersion);
    }
    const generatedRequests = async () => (await readFile(notesRequests, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    if (githubNotes) {
      const [request, ...others] = await generatedRequests();
      assert.equal(others.length, 0);
      assert.deepEqual(request.filter((arg, index) => request[index - 1] === "-f"), [
        "tag_name=v0.2.0", `target_commitish=${prepared.initialCommit}`, "previous_tag_name=v0.1.0",
      ]);
      assert.deepEqual(JSON.parse(await readFile(env.NPR_STATE_FILE, "utf8")), { notes });
      // Publication and its retry reuse the prepared notes after GitHub would generate different ones.
      await writeFile(generated, JSON.stringify({ body: "- Different notes after preparation." }));
      await writeFile(hosted + ".outage", "");
      await assert.rejects(command("bash", ["-euo", "pipefail", "-c", steps[publicationStep].run], { cwd: fixture.cwd, env }),
        /Simulated hosting outage/u);
    } else await assert.rejects(readFile(notesRequests), { code: "ENOENT" });
    const output = await command("bash", ["-euo", "pipefail", "-c", steps[publicationStep].run], { cwd: fixture.cwd, env });
    if (githubNotes) {
      assert.equal(JSON.parse(await readFile(hosted, "utf8")).body, notes + "\n");
      assert.equal((await generatedRequests()).length, 1);
      await assert.rejects(readFile(join(fixture.cwd, "CHANGELOG.md")), { code: "ENOENT" });
    }
    const packageName = selfRelease ? "npm-package-release" : "@npr-test/example";
    assert.ok(output.includes(`[npr] verified: ${packageName}@${releasedVersion}`));
    // The simulation has no GitHub API to download the upload from; test/preservation.test.js covers that.
    assert.ok(output.includes("[npr] prepublication upload not verified: NPR_ARTIFACT_ID is not set"));
    assert.equal(JSON.parse(await readFile(hosted, "utf8")).tag_name, `v${releasedVersion}`);
    if (channel) {
      // Publication reused the build preparation tagged: GitHub-only, a prerelease, and nothing pushed to a branch.
      await assert.rejects(readFile(publication), { code: "ENOENT" });
      assert.equal(JSON.parse(await readFile(hosted, "utf8")).prerelease, true);
      assert.equal(JSON.parse(await readFile(hosted, "utf8")).latest, "--latest=false");
      assert.equal(await remoteHead("master"), master);
      assert.equal((await fixture.git("rev-parse", `v${releasedVersion}^`)).trim(), master);
      assert.equal(JSON.parse(await readFile(join(fixture.cwd, "package.json"), "utf8")).version, releasedVersion);
      assert.equal(await readFile(join(fixture.cwd, "CHANGELOG.md"), "utf8"), changelog);
      assert.equal(JSON.parse(await readFile(join(artifacts, "release.json"), "utf8")).channel, "next");
      continue;
    }
    // Only a maintenance branch keeps the latest dist-tag and GitHub Release where they are.
    assert.equal(JSON.parse(await readFile(publication, "utf8")).tag, branch === "master" ? "--tag=latest" : `--tag=release-${branch}`);
    assert.equal(JSON.parse(await readFile(hosted, "utf8")).latest, branch === "master" ? null : "--latest=false");
    assert.equal(await remoteHead(branch), await fixture.commit());
    if (branch !== "master") assert.equal(await remoteHead("master"), master);
    assert.equal(JSON.parse(await readFile(join(fixture.cwd, "package.json"), "utf8")).version, semantic ? releasedVersion : "0.2.1");
    const before = await readFile(publication, "utf8");
    await command("bash", ["-euo", "pipefail", "-c",
      `${executable} verify --artifact-directory "$NPR_ARTIFACTS"`,
    ], { cwd: fixture.cwd, env });
    assert.equal(await readFile(publication, "utf8"), before);
    const verified = JSON.parse(await readFile(join(artifacts, "release.json"), "utf8"));
    assert.equal(verified.verification, "verified");
    assert.deepEqual(await readFile(join(artifacts, prepared.artifacts[0].filename)), bytes);
    assert.deepEqual(await readFile(join(durable, prepared.artifacts[0].filename)), bytes);
    const summary = await readFile(env.GITHUB_STEP_SUMMARY, "utf8");
    if (!attested) {
      assert.equal(verified.attestation, undefined);
      assert.doesNotMatch(summary, /Attested/u);
      continue;
    }
    assert.deepEqual(verified.attestation, {
      kind: "build-provenance", id: "77", url: env.NPR_ATTESTATION_URL, repository: "npr-test/example",
      subjects: [{ name: prepared.artifacts[0].filename, sha256: createHash("sha256").update(bytes).digest("hex") }],
    });
    assert.ok(output.includes(`[npr] attested 1 file (build-provenance): ${env.NPR_ATTESTATION_URL}`));
    assert.match(summary, /Attested 1 file \(build-provenance\) before publication: https:\/\/github\.com\/npr-test\/example\/attestations\/77\./u);
    // Without --repo, verification uses the repository the attestation recorded.
    await command("bash", ["-euo", "pipefail", "-c",
      `${executable} verify --artifact-directory "$NPR_ARTIFACTS" --attestations build-provenance`,
    ], { cwd: fixture.cwd, env });
    assert.deepEqual((await readFile(attestationRequests, "utf8")).trim().split("\n").map((line) => JSON.parse(line)), [
      ["attestation", "verify", join(artifacts, prepared.artifacts[0].filename), "--repo", "npr-test/example",
        "--cert-identity-regex", String.raw`(?i)^https://github\.com/(npr-test/example/|dblock/npm-package-release/\.github/workflows/release\.yml@(refs/.*|[0-9a-f]+)$)`],
    ]);
  }
}
