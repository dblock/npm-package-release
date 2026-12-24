import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { URL } from "node:url";
import { join } from "node:path";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { once } from "node:events";
import { createServer } from "node:http";
import { command } from "../dist/command.js";
import { VerifyPreservedRelease } from "../dist/index.js";
import { preservedArtifactName, verifyPreservation } from "../dist/preservation.js";
import { SimulatedGitHubDownloader, withDownloader } from "../dist/testing.js";

// A ZIP as actions/upload-artifact streams it: data descriptors, extra fields, directory entries, stored or deflated data.
function uploadZip(files, { stored = false, directories = ["assets/"] } = {}) {
  const locals = [];
  const central = [];
  let offset = 0;
  const extra = Buffer.from([0x55, 0x54, 0x05, 0x00, 0x01, 0, 0, 0, 0]);
  for (const [path, content] of [...directories.map((name) => [name, Buffer.alloc(0)]), ...Object.entries(files)]) {
    const name = Buffer.from(path);
    const data = Buffer.from(content);
    const compressed = stored ? data : deflateRawSync(data);
    const method = stored ? 0 : 8;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0808, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(extra.length, 28);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc32(data), 4);
    descriptor.writeUInt32LE(compressed.length, 8);
    descriptor.writeUInt32LE(data.length, 12);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0808, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt32LE(crc32(data), 16);
    header.writeUInt32LE(compressed.length, 20);
    header.writeUInt32LE(data.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt16LE(extra.length, 30);
    header.writeUInt32LE(offset, 42);
    const entry = Buffer.concat([local, name, extra, compressed, descriptor]);
    locals.push(entry);
    central.push(Buffer.concat([header, name, extra]));
    offset += entry.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const files = {
  "example-0.2.0.tgz": "archive bytes", "release-notes.md": "- Notes.\n", "assets/tool.bin": "binary",
  "attestation-subjects.txt": "attested\n",
  "release.json": '{"phase":"built"}', "release.bundle": "bundle",
};
const required = ["example-0.2.0.tgz", "release-notes.md", "assets/tool.bin"];
const env = { NPR_ARTIFACT_ID: "7", GITHUB_REPOSITORY: "owner/example", GITHUB_RUN_ID: "1234", GITHUB_RUN_ATTEMPT: "2" };
const name = "npm-release-prepared-1234-2";

async function retained(t) {
  const directory = await mkdtemp(join(tmpdir(), "npr-preservation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "assets"));
  for (const [path, content] of Object.entries(files)) await writeFile(join(directory, ...path.split("/")), content);
  return directory;
}

// A downloader whose run has the given artifacts; it records the names it was asked to match.
function downloader(artifacts) {
  const asked = [];
  return {
    asked,
    async *artifacts(matches) {
      for (const [artifact, bytes] of Object.entries(artifacts)) {
        asked.push(artifact);
        if (matches(artifact)) yield { name: artifact, bytes };
      }
    },
    releaseAssets() { throw new Error("Unexpected release asset download"); },
    url() { throw new Error("Unexpected URL download"); },
  };
}

test("the prepublication upload of this run attempt must hold the retained files byte for byte", async (t) => {
  const directory = await retained(t);
  for (const stored of [false, true]) {
    const github = downloader({ "npm-release-prepared-1234-1": Buffer.from("other attempt"), [name]: uploadZip(files, { stored }) });
    assert.equal(await verifyPreservation({ downloader: github, env, directory, required }),
      "verified prepublication upload npm-release-prepared-1234-2 (artifact 7, 3 files)");
  }
  assert.equal(preservedArtifactName("1", "3"), "npm-release-prepared-1-3");
});

// The five second waits between tries, which are recorded instead of slept.
function waits(t) {
  const real = globalThis.setTimeout;
  const delays = [];
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (delay !== 5_000) return real(callback, delay, ...args);
    delays.push(delay);
    return real(callback, 0, ...args);
  });
  return delays;
}

// A downloader that lists the upload only from the given try on.
function late(tries, artifacts) {
  const github = downloader(artifacts);
  const state = { listings: 0 };
  return {
    state,
    downloader: { ...github, async *artifacts(matches) { if (++state.listings >= tries) yield* github.artifacts(matches); } },
  };
}

test("an upload that GitHub does not list yet is tried up to six times, five seconds apart", async (t) => {
  const directory = await retained(t);
  const delays = waits(t);
  const last = late(6, { [name]: uploadZip(files) });
  assert.match(await verifyPreservation({ downloader: last.downloader, env, directory, required }), /^verified prepublication upload/u);
  assert.equal(last.state.listings, 6);
  assert.deepEqual(delays, Array(5).fill(5_000));
  delays.length = 0;
  const never = late(7, { [name]: uploadZip(files) });
  await assert.rejects(verifyPreservation({ downloader: never.downloader, env, directory, required }),
    /^Error: This run has no prepublication upload npm-release-prepared-1234-2\.$/u);
  assert.equal(never.state.listings, 6);
  assert.equal(delays.length, 5);
});

test("wrong contents fail without another try", async (t) => {
  const directory = await retained(t);
  const delays = waits(t);
  const altered = late(1, { [name]: uploadZip({ ...files, "release-notes.md": "- Other notes.\n" }) });
  await assert.rejects(verifyPreservation({ downloader: altered.downloader, env, directory, required }), /differs from the retained/u);
  assert.equal(altered.state.listings, 1);
  assert.deepEqual(delays, []);
});

test("a missing or altered upload fails before publication", async (t) => {
  waits(t);
  const directory = await retained(t);
  const check = (artifacts) => verifyPreservation({ downloader: downloader(artifacts), env, directory, required });
  await assert.rejects(check({ "npm-release-prepared-1234-1": uploadZip(files) }),
    /^Error: This run has no prepublication upload npm-release-prepared-1234-2\.$/u);
  await assert.rejects(check({ [name]: uploadZip({ ...files, "release-notes.md": "- Other notes.\n" }) }),
    /differs from the retained release-notes\.md\./u);
  await assert.rejects(check({ [name]: uploadZip({ "example-0.2.0.tgz": files["example-0.2.0.tgz"], "release-notes.md": files["release-notes.md"] }) }),
    /is missing assets\/tool\.bin\./u);
  const corrupt = uploadZip({ ...files, "release-notes.md": "abc" }, { stored: true });
  corrupt[corrupt.indexOf("abc")] = 0x41;
  await assert.rejects(check({ [name]: corrupt }), /Artifact npm-release-prepared-1234-2 is not a valid ZIP\./u);
  await assert.rejects(check({ [name]: Buffer.from("not a zip") }), /is not a valid ZIP\./u);
  await rm(join(directory, "assets", "tool.bin"));
  await assert.rejects(check({ [name]: uploadZip(files) }), /^Error: Retained assets\/tool\.bin is missing\.$/u);
  await symlink(join(directory, "release.json"), join(directory, "assets", "tool.bin"));
  await assert.rejects(check({ [name]: uploadZip(files) }), /Retained assets\/tool\.bin is not a regular file\./u);
});

test("verification needs the artifact id and the run identity of GitHub Actions", async (t) => {
  const directory = await retained(t);
  const github = downloader({ [name]: uploadZip(files) });
  for (const id of ["", "0", "07", "x"]) {
    await assert.rejects(verifyPreservation({ downloader: github, env: { ...env, NPR_ARTIFACT_ID: id }, directory, required }),
      /NPR_ARTIFACT_ID must be the positive artifact-id of the prepublication upload\./u);
  }
  for (const variable of ["GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"]) {
    await assert.rejects(verifyPreservation({ downloader: github, env: { ...env, [variable]: "0" }, directory, required }),
      /requires GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT\./u);
  }
  assert.deepEqual(github.asked, []);
});

// The GitHub REST API for one run: its artifact listing, and each ZIP through a redirect to storage.
async function api(t, artifacts, respond = () => undefined) {
  const requests = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    requests.push({ path: url.pathname, authorization: request.headers.authorization });
    const status = respond(url.pathname);
    if (status) {
      response.writeHead(status);
      return response.end();
    }
    let match;
    if (url.pathname === "/repos/owner/example/actions/runs/1234/artifacts") {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ total_count: artifacts.length, artifacts: artifacts.map((artifact) => ({ ...artifact, bytes: undefined })) }));
    }
    if ((match = /^\/repos\/owner\/example\/actions\/artifacts\/(\d+)\/zip$/u.exec(url.pathname))) {
      response.writeHead(302, { location: `/storage/${match[1]}` });
      return response.end();
    }
    if ((match = /^\/storage\/(\d+)$/u.exec(url.pathname))) {
      response.writeHead(200);
      return response.end(artifacts.find(({ id }) => String(id) === match[1]).bytes);
    }
    response.writeHead(404);
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const github = new SimulatedGitHubDownloader({ apiUrl: `http://127.0.0.1:${server.address().port}` });
  return { requests, github };
}

const listed = (bytes, overrides = {}) => ({
  id: 7, name, size_in_bytes: bytes.length, expired: false, workflow_run: { id: 1234 },
  digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, bytes, ...overrides,
});

test("the step downloads the upload from the GitHub REST API before publication", async (t) => {
  const directory = await retained(t);
  const bytes = uploadZip(files);
  const { requests, github } = await api(t, [listed(bytes)]);
  const log = [];
  const input = {
    state: { timezone: "UTC", artifacts: [{ filename: "example-0.2.0.tgz" }], assets: [{ name: "tool.bin" }] },
    runtime: {
      provider: { name: "github" }, cwd: directory, run: command, log: (line) => log.push(line), config: withDownloader({}, github),
      env: { ...env, GH_TOKEN: "test-token" }, services: { store: { directory } },
    },
  };
  assert.equal(await new VerifyPreservedRelease().run(input), input);
  assert.deepEqual(log, ["[npr] verified prepublication upload npm-release-prepared-1234-2 (artifact 7, 4 files)"]);
  // The token goes only to the API, never to storage.
  assert.deepEqual(requests.map(({ path, authorization }) => [path.replace(/\?.*$/u, ""), authorization]), [
    ["/repos/owner/example/actions/runs/1234/artifacts", "Bearer test-token"],
    ["/repos/owner/example/actions/artifacts/7/zip", "Bearer test-token"],
    ["/storage/7", undefined],
  ]);
  for (const [overrides, error] of [
    [{ digest: `sha256:${"0".repeat(64)}` }, /Artifact npm-release-prepared-1234-2 differs from its digest\./u],
    [{ expired: true }, /Artifact npm-release-prepared-1234-2 has expired\./u],
    [{ workflow_run: { id: 99 } }, /GitHub listed an artifact of another run\./u],
  ]) {
    const other = await api(t, [listed(bytes, overrides)]);
    await assert.rejects(new VerifyPreservedRelease().run({ ...input, runtime: { ...input.runtime, config: withDownloader({}, other.github) } }), error);
  }
  // An SBOM that is not one of the assets must be in the upload too.
  const sbom = { ...input, state: { ...input.state, sbom: { name: "release.spdx.json" } } };
  await mkdir(join(directory, "sbom"));
  await writeFile(join(directory, "sbom", "release.spdx.json"), "sbom");
  const without = await api(t, [listed(bytes)]);
  await assert.rejects(new VerifyPreservedRelease().run({ ...sbom, runtime: { ...input.runtime, config: withDownloader({}, without.github) } }), /sbom\/release\.spdx\.json/u);
  // Outside GitHub Actions the step does nothing; on Actions without the id it says so.
  const local = { ...input, runtime: { ...input.runtime, provider: { name: "local" } } };
  assert.equal(await new VerifyPreservedRelease().run(local), local);
  const unset = { ...input, runtime: { ...input.runtime, env: {}, log: (line) => log.push(line) } };
  assert.equal(await new VerifyPreservedRelease().run(unset), unset);
  assert.equal(log.at(-1), "[npr] prepublication upload not verified: NPR_ARTIFACT_ID is not set");
});

test("a download of the upload that returns 404 is tried again, but other failures are not", async (t) => {
  const directory = await retained(t);
  const delays = waits(t);
  const bytes = uploadZip(files);
  const environment = { ...env, GH_TOKEN: "test-token" };
  async function verify(failing, status, times, overrides = {}) {
    let failures = 0;
    const { requests, github } = await api(t, [listed(bytes, overrides)],
      (path) => failing.test(path) && failures++ < times ? status : undefined);
    const bound = github.bind({ cwd: directory, run: command, env: environment });
    const error = await verifyPreservation({ downloader: bound, env: environment, directory, required }).then(() => null, (reason) => reason);
    return { error, listings: requests.filter(({ path }) => path.endsWith("/runs/1234/artifacts")).length };
  }
  for (const path of [/\/zip$/u, /^\/storage\//u]) {
    delays.length = 0;
    assert.deepEqual(await verify(path, 404, 5), { error: null, listings: 6 });
    assert.equal(delays.length, 5);
  }
  const exhausted = await verify(/\/zip$/u, 404, 6);
  assert.equal(exhausted.listings, 6);
  assert.match(exhausted.error.message, /failed with HTTP 404\./u);
  delays.length = 0;
  // A listing that returns 404 means the run or the access to it is wrong, not that the upload is late.
  for (const [path, status] of [[/\/artifacts$/u, 401], [/\/artifacts$/u, 404], [/\/zip$/u, 403]]) {
    const refused = await verify(path, status, 1);
    assert.equal(refused.listings, 1);
    assert.match(refused.error.message, new RegExp(`failed with HTTP ${status}\\.`, "u"));
  }
  for (const overrides of [{ digest: `sha256:${"0".repeat(64)}` }, { size_in_bytes: bytes.length + 1 }]) {
    const wrong = await verify(/^$/u, 0, 0, overrides);
    assert.equal(wrong.listings, 1);
    assert.match(wrong.error.message, /differs from its (?:digest|listed size)\./u);
  }
  assert.deepEqual(delays, []);
});

test("Actions releases check the upload and record the attestation right before publication", async () => {
  const { finishRelease } = await import("../dist/release.js");
  const { Workflow } = await import("../dist/workflow.js");
  assert.deepEqual(finishRelease(Workflow.start(), {}).steps.slice(0, 3), ["preservation", "attestation", "publish"]);
});
