import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import {
  attestationSubjects, attestedFiles, releaseAttestation, subjectCount, verifyAttestations, writeAttestationSubjects,
} from "../dist/attestation.js";
import { command } from "../dist/command.js";
import { ATTESTATION_KINDS, ATTESTATION_SUBJECTS, attestationKinds, DirectoryReleaseStore, RecordAttestation, ReleaseWorkflow, release, verify } from "../dist/index.js";
import { scopedCommand } from "../dist/steps.js";
import { releaseFixture } from "./helpers/release-fixture.js";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const files = {
  "example-0.2.0.tgz": "package", "example-v0.2.0.zip": "zip", "assets/tool.bin": "binary",
  "assets/example-0.2.0.assets.json": "inventory", "release-notes.md": "- Notes.\n", "release.bundle": "bundle",
};
const state = {
  name: "example", version: "0.2.0", timezone: "UTC", verificationOptions: { attempts: 1, delay: 0 },
  artifacts: [{ filename: "example-0.2.0.tgz" }, { filename: "example-v0.2.0.zip" }],
  assets: [{ name: "tool.bin" }, { name: "example-0.2.0.assets.json" }],
};
const subjects = [
  { name: "example-0.2.0.tgz", sha256: sha256("package") }, { name: "example-v0.2.0.zip", sha256: sha256("zip") },
  { name: "tool.bin", sha256: sha256("binary") }, { name: "example-0.2.0.assets.json", sha256: sha256("inventory") },
];

async function retained(t) {
  const directory = await mkdtemp(join(tmpdir(), "npr-attestation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "assets"));
  for (const [path, content] of Object.entries(files)) await writeFile(join(directory, ...path.split("/")), content);
  return directory;
}

test("the release attests every archive and release asset it publishes or attaches, with the inventory", async (t) => {
  const directory = await retained(t);
  assert.deepEqual(attestedFiles(directory, state).map(({ path }) => path), [
    join(directory, "example-0.2.0.tgz"), join(directory, "example-v0.2.0.zip"),
    join(directory, "assets", "tool.bin"), join(directory, "assets", "example-0.2.0.assets.json"),
  ]);
  assert.deepEqual(await attestationSubjects(directory, state), subjects);
  await writeAttestationSubjects(directory, state);
  // The sha256sum format that the subject-checksums input of actions/attest reads; notes and bundles are not attested.
  assert.equal(await readFile(join(directory, ATTESTATION_SUBJECTS), "utf8"),
    subjects.map(({ name, sha256: digest }) => `${digest}  ${name}\n`).join(""));
  const archiveOnly = { ...state, artifacts: [{ filename: "example-0.2.0.tgz" }], assets: undefined };
  assert.deepEqual(await attestationSubjects(directory, archiveOnly), subjects.slice(0, 1));
  await assert.rejects(attestationSubjects(directory, { ...state, artifacts: [], assets: undefined }),
    /^Error: The release has no files to attest\.$/u);
  await rm(join(directory, "example-v0.2.0.zip"));
  await assert.rejects(attestationSubjects(directory, state), { code: "ENOENT" });
  if (process.platform !== "win32") {
    await symlink(join(directory, "example-0.2.0.tgz"), join(directory, "example-v0.2.0.zip"));
    await assert.rejects(attestationSubjects(directory, state), /^Error: Retained example-v0\.2\.0\.zip is not a regular file\.$/u);
  }
});

test("publication records the attestation only for the files that were attested", async (t) => {
  const directory = await retained(t);
  const env = {
    NPR_ATTESTATION_ID: "77", NPR_ATTESTATION_URL: "https://github.com/owner/example/attestations/77", GITHUB_REPOSITORY: "owner/example",
  };
  for (const id of [undefined, "", " "]) {
    assert.equal(await releaseAttestation(directory, state, { ...env, NPR_ATTESTATION_ID: id }), null);
    assert.equal(await releaseAttestation(directory, state, { ...env, NPR_ATTESTATIONS: "", NPR_ATTESTATION_ID: id }), null);
    // With build-provenance requested, a missing attestation stops the release instead of publishing without one.
    for (const kinds of ["build-provenance", " build-provenance, build-provenance "]) {
      await assert.rejects(releaseAttestation(directory, state, { ...env, NPR_ATTESTATIONS: kinds, NPR_ATTESTATION_ID: id }),
        /^Error: build-provenance attestations were requested, but the attest step produced no attestation ID\.$/u);
    }
    await assert.rejects(releaseAttestation(directory, state, { ...env, NPR_ATTESTATIONS: "true", NPR_ATTESTATION_ID: id }),
      /^Error: Unknown attestation kind "true"; expected build-provenance, sbom\.$/u);
  }
  await assert.rejects(releaseAttestation(directory, state, env), /^Error: Retained attestation-subjects\.txt is missing\.$/u);
  await mkdir(join(directory, ATTESTATION_SUBJECTS));
  await assert.rejects(releaseAttestation(directory, state, env), { code: "EISDIR" });
  await rm(join(directory, ATTESTATION_SUBJECTS), { recursive: true });
  await writeAttestationSubjects(directory, state);
  assert.deepEqual(await releaseAttestation(directory, state, env), {
    kind: "build-provenance", id: "77", url: env.NPR_ATTESTATION_URL, repository: "owner/example", subjects,
  });
  assert.deepEqual(await releaseAttestation(directory, state, { NPR_ATTESTATION_ID: "77", NPR_ATTESTATION_URL: "" }),
    { kind: "build-provenance", id: "77", subjects });
  // A file that changed after the attest step signed its digest stops the release before publication.
  await writeFile(join(directory, "assets", "tool.bin"), "other");
  await assert.rejects(releaseAttestation(directory, state, env), /^Error: The attested files differ from the release files\.$/u);
  // Preparation for publication keeps the attested list; without an attestation it writes the current one.
  await writeAttestationSubjects(directory, state, env);
  await assert.rejects(releaseAttestation(directory, state, env), /^Error: The attested files differ from the release files\.$/u);
  await writeAttestationSubjects(directory, state);
  assert.equal((await releaseAttestation(directory, state, env)).subjects[2].sha256, sha256("other"));
  assert.equal(subjectCount(subjects.slice(0, 1)), "1 file");
  assert.equal(subjectCount(subjects), "4 files");
  assert.equal(subjectCount([...subjects, { name: "ghcr.io/owner/example" }]), "4 files and 1 image");
  assert.equal(subjectCount([{ name: "a.tgz" }, { name: "ghcr.io/owner/example" }, { name: "docker.io/owner/example" }]), "1 file and 2 images");
});

test("container images are attested by the digest of their index, after the files", async (t) => {
  const directory = await retained(t);
  const released = { ...state, containers: [
    { registry: "ghcr.io", repository: "owner/example", digest: `sha256:${"a".repeat(64)}` },
    { registry: "docker.io", repository: "owner/example", digest: `sha256:${"a".repeat(64)}` },
  ] };
  await writeAttestationSubjects(directory, released);
  assert.equal(await readFile(join(directory, ATTESTATION_SUBJECTS), "utf8"),
    subjects.map(({ name, sha256: digest }) => `${digest}  ${name}\n`).join("") +
    `${"a".repeat(64)}  ghcr.io/owner/example\n${"a".repeat(64)}  docker.io/owner/example\n`);
  assert.equal((await releaseAttestation(directory, released, { NPR_ATTESTATION_ID: "77" })).subjects.length, 6);
  // An image that differs from the attested one stops the release before publication.
  const other = { ...released, containers: [{ ...released.containers[0], digest: `sha256:${"b".repeat(64)}` }] };
  await assert.rejects(releaseAttestation(directory, other, { NPR_ATTESTATION_ID: "77" }), /^Error: The attested files differ from the release files\.$/u);
});

test("preparation needs no attestation ID and refuses more subjects than one attestation takes", async (t) => {
  const directory = await retained(t);
  // The reusable workflow sets NPR_ATTESTATIONS for the whole job, so preparation sees it before the attest step ran.
  await writeAttestationSubjects(directory, state, { NPR_ATTESTATIONS: "build-provenance" });
  const containers = Array.from({ length: 1021 }, (_, index) =>
    ({ registry: "ghcr.io", repository: `owner/image-${index}`, digest: `sha256:${"a".repeat(64)}` }));
  await writeAttestationSubjects(directory, { ...state, containers: containers.slice(1) }, { NPR_ATTESTATIONS: "build-provenance" });
  await writeAttestationSubjects(directory, { ...state, containers });
  await assert.rejects(writeAttestationSubjects(directory, { ...state, containers }, { NPR_ATTESTATIONS: "build-provenance" }),
    /^Error: The release has 1025 files and images, but GitHub attests at most 1024 at once\.$/u);
});

test("a release whose files differ from the attested ones publishes nothing", async (t) => {
  const fixture = await releaseFixture(t);
  const workflow = new ReleaseWorkflow(fixture.config);
  const prepared = await workflow.prepare({ ...fixture, version: "0.1.0" });
  const subjects = join(prepared.runtime.services.store.directory, ATTESTATION_SUBJECTS);
  const [archive] = prepared.state.artifacts;
  assert.equal(await readFile(subjects, "utf8"), `${sha256(await readFile(join(fixture.artifactDirectory, archive.filename)))}  ${archive.filename}\n`);
  // As if the attest step had signed other bytes than the ones the release rebuilds and publishes.
  await writeFile(subjects, `${"0".repeat(64)}  ${archive.filename}\n`);
  await assert.rejects(release(workflow, { ...fixture, version: "0.1.0", env: { ...fixture.env, NPR_ATTESTATION_ID: "77" } }),
    /^Error: The attested files differ from the release files\.$/u);
  assert.equal(fixture.published.length, 0);
  assert.equal((await fixture.state()).failedStep, "attestation");
});

test("the attestation step saves the attestation in the release state and logs it", async (t) => {
  const directory = await retained(t);
  await writeAttestationSubjects(directory, state);
  const store = new DirectoryReleaseStore(directory);
  await store.initialize(state);
  const log = [];
  const input = Object.freeze({
    kind: "built", state, runtime: { env: {}, log: (line) => log.push(line), services: { store } },
  });
  assert.equal(await new RecordAttestation().run(input), input);
  assert.equal((await store.read()).attestation, undefined);
  const attested = { ...input, runtime: { ...input.runtime, env: { NPR_ATTESTATION_ID: "77" } } };
  const output = await new RecordAttestation().run(attested);
  assert.deepEqual(output.state.attestation, { kind: "build-provenance", id: "77", subjects });
  assert.ok(Object.isFrozen(output.state.attestation.subjects[0]));
  assert.deepEqual((await store.read()).attestation, { kind: "build-provenance", id: "77", subjects });
  assert.deepEqual(log, ["[npr] attested 4 files (build-provenance): 77"]);
});

const signer = (repository) =>
  String.raw`(?i)^https://github\.com/(${repository}/|dblock/npm-package-release/\.github/workflows/release\.yml@(refs/.*|[0-9a-f]+)$)`;

test("verification accepts attestations signed by the repository or the reusable workflow only", async (t) => {
  const directory = await retained(t);
  const patterns = [];
  const run = async (program, args) => { patterns.push(args[args.indexOf("--cert-identity-regex") + 1]); return ""; };
  await verifyAttestations({ directory, kinds: ["build-provenance"], state, repository: "owner/example.js", run, log() {} });
  assert.deepEqual([...new Set(patterns)], [signer(String.raw`owner/example\.js`)]);
  // JavaScript has no leading (?i), which Go's regular expressions accept.
  const accepts = new RegExp(patterns[0].replace("(?i)", ""), "iu");
  const reusable = "https://github.com/dblock/npm-package-release/.github/workflows/release.yml";
  assert.match("https://github.com/Owner/example.js/.github/workflows/publish.yml@refs/heads/main", accepts);
  assert.match(`${reusable}@refs/tags/v0.8.1`, accepts);
  assert.match(`${reusable}@${"0a".repeat(20)}`, accepts);
  for (const other of [
    "https://github.com/owner/example-js/.github/workflows/publish.yml@refs/heads/main",
    "https://github.com/owner/example.js-fork/.github/workflows/publish.yml@refs/heads/main",
    "https://github.com/dblock/npm-package-release/.github/workflows/test.yml@refs/heads/master",
    `${reusable}.other.yml@refs/heads/master`,
    `${reusable}@other.yml@refs/heads/master`,
    `https://example.com/${reusable}@refs/heads/master`,
  ]) assert.doesNotMatch(other, accepts);
});

test("verification checks each released file with gh attestation verify when asked", async (t) => {
  const directory = await retained(t);
  const calls = [];
  const log = [];
  const run = async (program, args) => {
    calls.push([program, ...args]);
    if (args.includes(join(directory, "assets", "tool.bin")) && args.includes("other/example")) throw new Error("no attestation");
    return "";
  };
  const recorded = { ...state, attestation: { id: "77", repository: "owner/example", subjects } };
  await verifyAttestations({ directory, kinds: ["build-provenance"], state: recorded, run, log: (line) => log.push(line) });
  assert.deepEqual(calls, attestedFiles(directory, state).map(({ path }) => ["gh", "attestation", "verify", path, "--repo", "owner/example", "--cert-identity-regex", signer("owner/example")]));
  assert.deepEqual(log, [
    ...subjects.map(({ name, sha256: digest }) => `[npr] verified the build-provenance attestation of ${name} at sha256:${digest}`),
    "[npr] verified build-provenance attestations of 4 files from owner/example",
  ]);
  await assert.rejects(verifyAttestations({ directory, kinds: ["build-provenance"], state: recorded, repository: "other/example", run, log() {} }), (error) =>
    error.message === "tool.bin has no valid build-provenance attestation from other/example." && error.cause.message === "no attestation");
  await assert.rejects(verifyAttestations({ directory, kinds: ["build-provenance"], state, run, log() {} }),
    /^Error: Name the repository whose attestations to verify with --repo OWNER\/REPO\.$/u);
  await assert.rejects(verifyAttestations({ directory, kinds: ["build-provenance"], state, repository: "owner/example --deny", run, log() {} }),
    /^Error: Attestations need a GitHub OWNER\/REPO repository\.$/u);
  await assert.rejects(verifyAttestations({ directory, kinds: ["build-provenance"], state: { ...state, artifacts: [], assets: undefined }, repository: "o/r", run, log() {} }),
    /^Error: The release has no files to attest\.$/u);
});

test("verification requires exactly the files and images that were attested", async (t) => {
  const directory = await retained(t);
  const calls = [];
  const run = async (program, args) => { calls.push(args); return ""; };
  const index = "index";
  const image = { registry: "ghcr.io", repository: "owner/example", digest: `sha256:${sha256(index)}` };
  const attestation = { id: "77", repository: "owner/example", subjects: [...subjects, { name: "ghcr.io/owner/example", sha256: sha256(index) }] };
  const recorded = { ...state, containers: [image], attestation };
  const check = (changes, bytes = index) =>
    verifyAttestations({ directory, kinds: ["build-provenance"], state: { ...recorded, ...changes }, run, log() {}, publisher: { index: async () => bytes } });
  await check();
  assert.equal(calls.length, 5);
  calls.length = 0;
  // A release.json that lost its images or a file would otherwise pass without checking them.
  for (const containers of [undefined, []]) {
    await assert.rejects(check({ containers }),
      /^Error: ghcr\.io\/owner\/example was attested, but release\.json no longer lists it as a file or image of the release\.$/u);
  }
  await assert.rejects(check({ artifacts: state.artifacts.slice(0, 1) }), /^Error: example-v0\.2\.0\.zip was attested, but/u);
  await assert.rejects(check({ containers: [image, { ...image, registry: "docker.io" }] }),
    /^Error: docker\.io\/owner\/example is not among the attested files and images that release\.json records\.$/u);
  await assert.rejects(check({ containers: [{ ...image, digest: `sha256:${"b".repeat(64)}` }] }),
    /^Error: ghcr\.io\/owner\/example has the digest sha256:b{64}, but sha256:[0-9a-f]{64} was attested\.$/u);
  assert.deepEqual(calls, []);
  await assert.rejects(check({}, "other"), /^Error: The container publisher returned another image for ghcr\.io\/owner\/example than sha256:/u);
});

const BOM = "https://cyclonedx.org/bom";
const document = `{ "bomFormat": "CycloneDX", "specVersion": "1.6", "serialNumber": "urn:uuid:1", "score": 10.0, "zero": -0, "huge": 1e400,
  "long": 0.76762634487247094, "components": [{ "name": "a", "version": "1" }, { "name": "b", "scope": null }] }`;
// As signing writes it: other spaces, key order and numbers.
const signed = '{"components":[{"version":"1","name":"a"},{"scope":null,"name":"b"}],"long":0.767626344872471,"huge":null,"zero":0,"score":10,' +
  '"serialNumber":"urn:uuid:1","specVersion":"1.6","bomFormat":"CycloneDX"}';
const another = signed.replace("urn:uuid:1", "urn:uuid:2");
/** What `gh attestation verify --format json` prints for attestations with these predicates. */
const printed = (...predicates) => `[${predicates.map((predicate) => `{"attestation":{},"verificationResult":{"statement":{"predicate":${predicate}}}}`).join()}]`;

/** A release with an SBOM and an image, and `gh` as a program that prints a file for each path. */
async function signedRelease(t) {
  const directory = await retained(t);
  await mkdir(join(directory, "sbom"));
  await writeFile(join(directory, "sbom", "widget.cdx.json"), document);
  const index = "index";
  const released = {
    ...state, containers: [{ registry: "ghcr.io", repository: "owner/example", digest: `sha256:${sha256(index)}` }],
    sbom: { name: "widget.cdx.json", size: document.length, sha256: sha256(document), predicateType: BOM },
  };
  const calls = [];
  const check = (outputs = {}, kinds = ["sbom"]) => verifyAttestations({
    directory, kinds, state: released, repository: "owner/example", log() {}, publisher: { index: async () => index },
    run: async (program, args) => {
      calls.push([program, ...args]);
      const name = args[2].split(/[\\/]/u).at(-1);
      return args.includes("--format") ? outputs[name] ?? printed(signed) : "Loaded digest";
    },
  });
  return { directory, released, calls, check };
}

test("verification requires that the SBOM signed for each file and image is the one of the release", async (t) => {
  const { check, calls } = await signedRelease(t);
  await check();
  assert.equal(calls.length, 6);
  for (const call of calls) {
    assert.deepEqual(call.slice(4), ["--repo", "owner/example", "--cert-identity-regex", signer("owner/example"), "--predicate-type", BOM, "--format", "json", "--limit", "1000"]);
  }
  await check({ "tool.bin": printed(another, signed), "index.json": printed(signed, another) }, ["build-provenance", "sbom"]);
  const names = { "example-0.2.0.tgz": "example-0.2.0.tgz", "tool.bin": "tool.bin", "widget.cdx.json": "widget.cdx.json", "index.json": "ghcr.io/owner/example" };
  for (const [path, name] of Object.entries(names)) {
    await assert.rejects(check({ [path]: printed(another) }), { message: `No SBOM signed for ${name} matches widget.cdx.json, the SBOM of this release.` });
  }
  for (const output of [
    printed(), printed(another, another), printed("null"), "[{}]", "[null]", '[{"verificationResult":{}}]',
    ...[
      ['"score":10', '"score":9'], ['"score":10', '"score":"10"'], ['"score":10,', ""], ['"score":10', '"score":10,"more":1'], ['"score"', '"scores"'],
      ['"scope":null,', ""], ['{"version":"1","name":"a"},', ""], ["0.767626344872471", "0.767626344872472"],
      ['{"version":"1","name":"a"},{"scope":null,"name":"b"}', '{"scope":null,"name":"b"},{"version":"1","name":"a"}'],
    ].map(([from, to]) => {
      assert.ok(signed.includes(from));
      return printed(signed.replace(from, to));
    }),
  ]) await assert.rejects(check({ "example-0.2.0.tgz": output }), /^Error: No SBOM signed for example-0\.2\.0\.tgz matches widget\.cdx\.json, the SBOM of this release\.$/u, output);
  for (const output of ["", "Loaded digest", printed(signed).slice(0, -1), "{}", "null"]) {
    await assert.rejects(check({ "example-0.2.0.tgz": output }), /^Error: Cannot read the sbom attestations of example-0\.2\.0\.tgz that gh printed\.$/u, output);
  }
});

test("verification needs the SBOM of the release to compare the signed ones with", async (t) => {
  const { directory, released, calls, check } = await signedRelease(t);
  const path = join(directory, "sbom", "widget.cdx.json");
  for (const content of ["", "{", "[]", "null"]) {
    await writeFile(path, content);
    await assert.rejects(check({}), /^Error: The SBOM sbom\/widget\.cdx\.json must be SPDX 2 JSON, or CycloneDX JSON/u);
  }
  await writeFile(path, another);
  await assert.rejects(check({}), { message: "The retained SBOM widget.cdx.json changed." });
  await rm(path);
  await assert.rejects(check({}), { message: "The retained SBOM widget.cdx.json is missing." });
  const { sbom, ...without } = released;
  assert.ok(sbom);
  await assert.rejects(verifyAttestations({ directory, kinds: ["sbom"], state: without, repository: "owner/example", run: async () => printed(signed), log() {} }),
    { message: "The release has no SBOM, so it has no sbom attestations." });
  assert.deepEqual(calls, []);
});

test("verification reads the JSON of gh when the environment forces colors", async (t) => {
  const { directory, released } = await signedRelease(t);
  const forced = { CLICOLOR_FORCE: "1", GH_FORCE_TTY: "1" };
  for (const [name, value] of Object.entries(forced)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  // A program that colors its JSON as gh does.
  const gh = `const color = process.env.CLICOLOR_FORCE || process.env.GH_FORCE_TTY ? "\\x1b[1;37m" : "";
    process.stdout.write(color + ${JSON.stringify(printed(signed))});`;
  const run = scopedCommand(directory, (_program, _args, options) => command(process.execPath, ["-e", gh], options), "UTC", "verify", forced);
  assert.ok((await run("gh", [])).startsWith("\x1b"));
  await verifyAttestations({ directory, kinds: ["sbom"], state: released, repository: "owner/example", run, log() {}, publisher: { index: async () => "index" } });
});

test("verification says when gh prints too much", async (t) => {
  const { directory, released } = await signedRelease(t);
  await assert.rejects(verifyAttestations({
    directory, kinds: ["sbom"], state: released, repository: "owner/example", log() {},
    run: (_program, _args, options) => command(process.execPath, ["-e", "process.stdout.write('a'.repeat(100))"], { ...options, maxBuffer: 10 }),
  }), { message: "gh printed more about the sbom attestations of example-0.2.0.tgz than npr can read." });
});

test("a command can print several large attestations", async () => {
  const output = await command(process.execPath, ["-e", "process.stdout.write('a'.repeat(40 * 1024 * 1024))"]);
  assert.equal(output.length, 40 * 1024 * 1024);
});

test("npr verify checks attestations before the release and leaves them alone by default", async (t) => {
  const directory = await retained(t);
  const store = new DirectoryReleaseStore(directory);
  await store.initialize(state);
  const calls = [];
  const run = async (program, args) => { calls.push([program, ...args]); throw new Error("not attested"); };
  // An attestation failure stops verification before any registry or Git check.
  await assert.rejects(verify({ services: { store }, run, log() {}, attestations: ["build-provenance"], repository: "owner/example" }),
    /^Error: example-0\.2\.0\.tgz has no valid build-provenance attestation from owner\/example\.$/u);
  assert.deepEqual(calls, [["gh", "attestation", "verify", join(directory, "example-0.2.0.tgz"), "--repo", "owner/example", "--cert-identity-regex", signer("owner/example")]]);
  await assert.rejects(verify({ services: { store }, run, log() {}, attestations: ["build-provenance"] }), /--repo OWNER\/REPO/u);
  await assert.rejects(verify({ services: { store }, run, log() {}, repository: "owner/example" }), /^Error: repository applies to attestations\.$/u);
  await assert.rejects(verify({ services: { store }, run, log() {}, attestations: ["provenance"] }), /^Error: Unknown attestation kind "provenance"/u);
  // Without a repository, the one recorded in release.json is used.
  await store.save({ ...state, attestation: { id: "77", repository: "recorded/example", subjects } });
  calls.length = 0;
  await assert.rejects(verify({ services: { store }, run, log() {}, attestations: ["build-provenance"] }), /from recorded\/example\./u);
  assert.deepEqual(calls[0].slice(-4), ["--repo", "recorded/example", "--cert-identity-regex", signer("recorded/example")]);
  calls.length = 0;
  await assert.rejects(verify({ services: { store }, run, log() {} }));
  assert.equal(calls.some(([program, subcommand]) => program === "gh" && subcommand === "attestation"), false);
});

test("attestation kinds are a list of known kinds without duplicates", () => {
  assert.deepEqual(ATTESTATION_KINDS, ["build-provenance", "sbom"]);
  assert.deepEqual(attestationKinds("sbom, build-provenance sbom"), ["sbom", "build-provenance"]);
  for (const value of [undefined, "", " , ", []]) assert.deepEqual(attestationKinds(value), []);
  assert.deepEqual(attestationKinds("build-provenance,\nbuild-provenance"), ["build-provenance"]);
  assert.deepEqual(attestationKinds(["build-provenance"]), ["build-provenance"]);
  assert.ok(Object.isFrozen(attestationKinds("build-provenance")));
  assert.throws(() => attestationKinds(true), /^Error: Attestations must be a list of kinds, such as build-provenance\.$/u);
  assert.throws(() => attestationKinds("Build-Provenance"), /^Error: Unknown attestation kind "Build-Provenance"; expected build-provenance, sbom\.$/u);
});
