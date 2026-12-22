import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { URL } from "node:url";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import {
  prepare, release, ArtifactDownload, Download, ReleaseAssetDownload, UrlDownload, GitHubReleaseHost, IntrideaChangelog, ReleaseAssets, ReleaseWorkflow,
} from "../dist/index.js";
import { ReleaseTestProject, SimulatedGitHubDownloader, withDownloader } from "../dist/testing.js";
import * as api from "../dist/index.js";
import { GitHubDownloader } from "../dist/download.js";
import { command } from "../dist/command.js";
import { DownloadWriter, downloadFiles, extractArtifact, nameMatcher } from "../dist/download.js";
import { simulatedGitHub } from "./helpers/hosting.js";

const unix = { skip: process.platform === "win32" };
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const digest = (bytes) => `sha256:${sha256(bytes)}`;

// A ZIP with arbitrary paths, Unix modes, and stored or deflated entries.
function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { path, content = "", mode = 0o100644, method = 8 } of entries) {
    const name = Buffer.from(path);
    const data = Buffer.from(content);
    const stored = method === 8 ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, stored);
    centrals.push(central, name);
    offset += 30 + name.length + stored.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// A loopback GitHub API and signed storage that record every request.
async function simulatedServer(t, { artifacts = [], releases = {}, files = {} } = {}) {
  const requests = [];
  const storage = new Map();
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    requests.push({ path: url.pathname, query: url.search, authorization: request.headers.authorization });
    const json = (status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    const redirect = (location, status = 302) => { response.writeHead(status, { location }); response.end(); };
    const page = (items) => {
      const number = Number(url.searchParams.get("page"));
      assert.equal(url.searchParams.get("per_page"), "100");
      return items.slice((number - 1) * 100, number * 100);
    };
    let match;
    if (url.pathname.startsWith("/storage/")) {
      if (request.headers.authorization) return json(400, { message: "Credentials reached signed storage" });
      const stored = storage.get(url.pathname);
      if (!stored) return json(404, {});
      // Chunked responses have no length, so only the streaming limit applies.
      if (stored.chunked) {
        response.writeHead(200);
        return response.end(stored.chunked);
      }
      response.writeHead(200, { "content-length": stored.length });
      return response.end(stored);
    }
    if (url.pathname.startsWith("/repos/") && request.headers.authorization !== "Bearer test-token") return json(401, {});
    if ((match = /^\/repos\/npr-test\/widget\/actions\/runs\/(\d+)\/artifacts$/u.exec(url.pathname))) {
      return json(200, { total_count: artifacts.length, artifacts: page(artifacts) });
    }
    if ((match = /^\/repos\/npr-test\/widget\/actions\/artifacts\/(\d+)\/zip$/u.exec(url.pathname))) {
      return redirect(`/storage/artifact-${match[1]}`);
    }
    if ((match = /^\/repos\/npr-test\/widget\/releases\/tags\/([^/]+)$/u.exec(url.pathname))) {
      const found = releases[decodeURIComponent(match[1])];
      if (found?.raw) {
        response.writeHead(200);
        return response.end(found.raw);
      }
      return found ? json(200, found.release) : json(404, { message: "Not Found" });
    }
    if ((match = /^\/repos\/npr-test\/widget\/releases\/(\d+)\/assets$/u.exec(url.pathname))) {
      const found = Object.values(releases).find(({ release: { id } }) => String(id) === match[1]);
      return json(200, page(found.assets));
    }
    if ((match = /^\/repos\/npr-test\/widget\/releases\/assets\/(\d+)$/u.exec(url.pathname))) {
      assert.equal(request.headers.accept, "application/octet-stream");
      return redirect(`/storage/asset-${match[1]}`);
    }
    const file = files[url.pathname];
    if (file?.redirect === null) {
      response.writeHead(302);
      return response.end();
    }
    if (file?.redirect) return redirect(file.redirect, 301);
    if (file) {
      response.writeHead(200);
      return response.end(file.bytes);
    }
    json(404, {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, requests, storage };
}

async function collect(files) {
  const collected = [];
  for await (const file of files) collected.push(file);
  return collected;
}

function artifact(id, name, bytes, extra = {}) {
  return { id, name, size_in_bytes: bytes.length, expired: false, digest: digest(bytes), workflow_run: { id: 7 }, ...extra };
}

function downloader(base, env = {}) {
  return new SimulatedGitHubDownloader({ apiUrl: base }).bind({
    cwd: process.cwd(), run: command, env: { GH_TOKEN: "test-token", GITHUB_REPOSITORY: "npr-test/widget", GITHUB_RUN_ID: "7", ...env },
  });
}

async function checkout(t, gitignore = "/downloads/\n/vendor\n") {
  const cwd = await mkdtemp(join(tmpdir(), "npr-download-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await command("git", ["init", "-q"], { cwd });
  await writeFile(join(cwd, ".gitignore"), gitignore);
  const directory = join(cwd, ".git", "npr-release");
  await mkdir(directory);
  return { cwd, directory };
}

test("downloads validate their own fields and a repository-relative directory", () => {
  const sha = "a".repeat(64);
  for (const into of [undefined, "", "/abs", "C:/abs", "../up", "a\\b", ".git/x", "a//b", "CON", "out/nul.txt", "out.", "out /x", "a:b", ".git./x"]) {
    assert.throws(() => new ArtifactDownload({ name: "a", into }), /Download into must be a repository-relative directory/u);
  }
  for (const [create, error] of [
    [() => new Download({ into: "d" }), /Download is abstract; use ArtifactDownload, ReleaseAssetDownload, or UrlDownload/u],
    [() => new ArtifactDownload({ name: "", into: "d" }), /ArtifactDownload name must be a name or glob/u],
    [() => new ArtifactDownload({ name: 7, into: "d" }), /ArtifactDownload name must be a name or glob/u],
    [() => new ArtifactDownload({ into: "d" }), /ArtifactDownload name must be a name or glob/u],
    [() => new ReleaseAssetDownload({ tag: " ", name: "a", into: "d" }), /ReleaseAssetDownload tag must be a tag/u],
    [() => new ReleaseAssetDownload({ tag: "v1\n", name: "a", into: "d" }), /ReleaseAssetDownload tag must be a tag/u],
    [() => new ReleaseAssetDownload({ name: "a", into: "d" }), /ReleaseAssetDownload tag must be a tag/u],
    [() => new ReleaseAssetDownload({ tag: "v1", name: "", into: "d" }), /ReleaseAssetDownload name must be a name or glob/u],
    [() => new ReleaseAssetDownload({ tag: "v1", into: "d" }), /ReleaseAssetDownload name must be a name or glob/u],
    [() => new ArtifactDownload(), /Expected ArtifactDownload options/u],
    [() => new ReleaseAssetDownload([]), /Expected ReleaseAssetDownload options/u],
    [() => new UrlDownload(null), /Expected UrlDownload options/u],
    [() => new ArtifactDownload({ name: "a", into: "d", url: "https://example.com/a" }), /Unsupported ArtifactDownload option: url/u],
    [() => new ReleaseAssetDownload({ release: "v1", asset: "a", into: "d" }), /Unsupported ReleaseAssetDownload option: release/u],
    [() => new UrlDownload({ url: "https://example.com/a", sha256: sha, nmae: "b", into: "d" }), /Unsupported UrlDownload option: nmae/u],
    [() => new UrlDownload({ url: "http://example.com/a", sha256: sha, into: "d" }), /HTTPS URL without credentials or a fragment/u],
    [() => new UrlDownload({ url: "https://user:pass@example.com/a", sha256: sha, into: "d" }), /HTTPS URL without credentials/u],
    [() => new UrlDownload({ url: "https://example.com/a#part", sha256: sha, into: "d" }), /or a fragment/u],
    [() => new UrlDownload({ url: "not a url", sha256: sha, into: "d" }), /HTTPS URL/u],
    [() => new UrlDownload({ url: 7, sha256: sha, into: "d" }), /HTTPS URL/u],
    [() => new UrlDownload({ url: "https://example.com/a", into: "d" }), /64-digit hexadecimal sha256/u],
    [() => new UrlDownload({ url: "https://example.com/a", sha256: "abc", into: "d" }), /64-digit hexadecimal sha256/u],
    [() => new UrlDownload({ url: "https://example.com/", sha256: sha, into: "d" }), /set name when the URL path does not end in one/u],
    [() => new UrlDownload({ url: "https://example.com/%E0%A4%A", sha256: sha, into: "d" }), /set name/u],
    [() => new UrlDownload({ url: "https://example.com/a", sha256: sha, name: "../a", into: "d" }), /set name/u],
    [() => new UrlDownload({ url: "https://example.com/aux.txt", sha256: sha, into: "d" }), /set name/u],
  ]) assert.throws(create, error);
  const url = new UrlDownload({ url: "https://example.com/tools/signer%202.1.tar.gz?x=1", sha256: sha.toUpperCase(), into: "vendor/tools" });
  assert.deepEqual({ ...url }, { into: "vendor/tools", url: "https://example.com/tools/signer%202.1.tar.gz?x=1", sha256: sha, name: "signer 2.1.tar.gz" });
  assert.ok(url instanceof Download && Object.isFrozen(url));
  assert.equal(new UrlDownload({ url: "https://example.com/a", sha256: sha, name: "b", into: "d" }).name, "b");
  assert.equal(new ArtifactDownload({ name: "a", into: "vendor/" }).into, "vendor");
  const asset = new ReleaseAssetDownload({ tag: "release/v1", name: "*.tgz", into: "d" });
  assert.deepEqual({ ...asset }, { into: "d", tag: "release/v1", name: "*.tgz" });
  assert.ok(Object.isFrozen(asset));
  const artifact = new ArtifactDownload({ name: "binary-*", into: "d" });
  assert.deepEqual({ ...artifact }, { into: "d", name: "binary-*" });
  assert.ok(Object.isFrozen(artifact));
  assert.throws(() => new ReleaseWorkflow({ download: [{ name: "a", into: "d" }] }), /download must be a list of Download instances/u);
  assert.throws(() => new ReleaseWorkflow({ download: new ArtifactDownload({ name: "a", into: "d" }) }), /download must be a list of Download instances/u);
  // The downloader is not configuration: releases always download from GitHub, and only tests swap it in.
  assert.equal(Object.hasOwn(api, "GitHubDownloader"), false);
  assert.throws(() => withDownloader({ download: [new ArtifactDownload({ name: "a", into: "d" })] }, {}),
    /^Error: A test downloader must implement artifacts, releaseAssets, and url\.$/u);
  const swapped = withDownloader({ development: null }, new SimulatedGitHubDownloader());
  assert.deepEqual(Object.keys(swapped), ["development"]);
  // Both workflows keep the test downloader in the configuration their steps read.
  for (const Workflow of [ReleaseWorkflow, api.SemanticReleaseWorkflow]) {
    assert.equal(Object.getOwnPropertySymbols(new Workflow(swapped).config).length, 1);
  }
  assert.throws(() => new ReleaseWorkflow({ assets: new ReleaseAssets({ files: ["d/*"], artifactCheckCommand: ["node"] }) }),
    /ReleaseAssets needs a packageCommand unless download lists files/u);
  assert.ok(new ReleaseWorkflow({
    download: [new ArtifactDownload({ name: "a", into: "d" })],
    assets: new ReleaseAssets({ files: ["d/*"], artifactCheckCommand: ["node"] }),
  }).preparation);
  assert.ok(new ReleaseWorkflow({ download: [new ArtifactDownload({ name: "a", into: "d" })] }).preparation);
  assert.throws(() => new GitHubDownloader({ repository: "nope" }), /owner\/repository/u);
  assert.throws(() => new GitHubDownloader({ apiUrl: "http://example.com" }), /GitHub API URL is not an allowed HTTPS URL/u);
  assert.throws(() => new GitHubDownloader({ apiUrl: "::" }), /Invalid GitHub API URL/u);
});

test("names match exactly unless they contain glob characters", () => {
  assert.equal(nameMatcher("binary-linux")("binary-linux"), true);
  assert.equal(nameMatcher("binary-linux")("binary-linux2"), false);
  assert.equal(nameMatcher("a(b)")("a(b)"), true);
  assert.equal(nameMatcher("binary-*")("binary-linux"), true);
  assert.equal(nameMatcher("binary-{linux,mac}")("binary-mac"), true);
  assert.equal(nameMatcher("binary-?")("binary-ab"), false);
});

test("artifact ZIPs extract regular files only, inside their directory, never overwriting", async (t) => {
  const { cwd } = await checkout(t);
  const extract = (entries, into = "downloads", writer = new DownloadWriter(cwd, ["downloads", "other"])) => extractArtifact(writer, into, { name: "binary", bytes: zip(entries) });
  const writer = new DownloadWriter(cwd, ["downloads", "other"]);
  await extract([
    { path: "bin/", mode: 0o040755 }, { path: "bin/widget", content: "widget", mode: 0o100755 },
    { path: "README", content: "stored", method: 0, mode: 0 },
  ], "downloads", writer);
  assert.deepEqual(writer.files, [
    { path: "downloads/bin/widget", size: 6, sha256: sha256("widget") }, { path: "downloads/README", size: 6, sha256: sha256("stored") },
  ]);
  assert.equal(await readFile(join(cwd, "downloads", "bin", "widget"), "utf8"), "widget");
  assert.equal(await readFile(join(cwd, "downloads", "README"), "utf8"), "stored");
  await assert.rejects(extract([{ path: "README", content: "again" }]), /Downloads collide at downloads\/README/u);
  await assert.rejects(extract([{ path: "README/inner", content: "x" }]), /Downloads collide at downloads\/README\/inner/u);
  await assert.rejects(extract([{ path: "README/", mode: 0o040755 }]), /Downloads collide at downloads\/README/u);
  for (const path of ["../escape", "/abs", "a/../../b", "a\\b", "C:/x", ".git/hooks/x", "a//b", "./a", "a:b", "CON", "x/nul.txt", ".git./x", "dot."]) {
    await assert.rejects(extract([{ path, content: "x" }], "other"), /has an unsafe file path/u);
  }
  await assert.rejects(extract([{ path: "link", content: "target", mode: 0o120777 }], "other"), /contains link, which is not a regular file/u);
  await assert.rejects(extract([{ path: "fifo", mode: 0o010644 }], "other"), /not a regular file/u);
  await assert.rejects(extract([{ path: "a", content: "x", method: 12 }], "other"), /unsupported compression method/u);
  await assert.rejects(extractArtifact(new DownloadWriter(cwd, ["downloads", "other"]), "other", { name: "binary", bytes: Buffer.from("not a zip") }), /binary is not a valid ZIP/u);
  const corrupt = zip([{ path: "a", content: "abc", method: 0 }]);
  corrupt[31] ^= 0xff;
  await assert.rejects(extractArtifact(new DownloadWriter(cwd, ["downloads", "other"]), "other", { name: "binary", bytes: corrupt }), /is not a valid ZIP/u);
  const encrypted = zip([{ path: "a", content: "abc" }]);
  encrypted.writeUInt16LE(1, encrypted.length - 22 - 46 - 1 + 8);
  await assert.rejects(extractArtifact(new DownloadWriter(cwd, ["downloads", "other"]), "other", { name: "binary", bytes: encrypted }), /is encrypted/u);
  const zip64 = zip([{ path: "a", content: "abc" }]);
  zip64.writeUInt16LE(0xffff, zip64.length - 12);
  await assert.rejects(extractArtifact(new DownloadWriter(cwd, ["downloads", "other"]), "other", { name: "binary", bytes: zip64 }), /needs ZIP64/u);
  await assert.rejects(extractArtifact(new DownloadWriter(cwd, ["downloads", "other"]), "other", { name: "binary", bytes: zip([{ path: "a", content: "abcdef" }]) }, 5),
    /expands beyond the download limit/u);
  assert.deepEqual(await readdir(join(cwd, "other")).catch(() => []), []);
  const limited = new DownloadWriter(cwd, ["limited"], 5);
  await limited.write("limited", ["a"], Buffer.from("abc"));
  await assert.rejects(limited.write("limited", ["b"], Buffer.from("abc")), /Downloads exceed the total download limit/u);
  assert.deepEqual(await readdir(join(cwd, "limited")), ["a"]);
  // The writer writes only inside the checked directories, whatever a custom download passes it.
  for (const [into, parts] of [["vendor", ["a"]], ["limited", []], ["limited", ["..", "a"]], ["limited", ["a/b"]], ["limited", [".git"]]]) {
    await assert.rejects(limited.write(into, parts, Buffer.from("x")), /Downloads cannot write/u);
    await assert.rejects(limited.directory(into, parts), /Downloads cannot write/u);
  }
});

test("every download directory is checked before anything downloads", async (t) => {
  const { cwd, directory } = await checkout(t);
  const calls = [];
  const stub = {
    // An empty array stands in for an asynchronous iterable with no files.
    artifacts() { calls.push("artifacts"); return []; },
    releaseAssets() { calls.push("release"); return []; },
    async url() { calls.push("url"); return Buffer.alloc(0); },
  };
  const run = (downloads) => downloadFiles(downloads, { cwd, run: command, directory, commit: "c".repeat(40), downloader: stub, log: () => {} });
  const artifactInto = (into) => new ArtifactDownload({ name: "binary-*", into });
  await assert.rejects(run([artifactInto("downloads/ok"), artifactInto("tracked")]), /Download directory tracked must be ignored by Git/u);
  await writeFile(join(cwd, "downloads"), "a file");
  await assert.rejects(run([artifactInto("downloads/x")]), /must not pass through a file or symbolic link/u);
  await rm(join(cwd, "downloads"));
  if (process.platform !== "win32") {
    await mkdir(join(cwd, "real"));
    await symlink(join(cwd, "real"), join(cwd, "downloads"));
    await assert.rejects(run([artifactInto("downloads/x")]), /must not pass through a file or symbolic link/u);
    await rm(join(cwd, "downloads"));
  }
  await mkdir(join(cwd, "vendor"));
  await writeFile(join(cwd, "vendor", "leftover"), "partial");
  await assert.rejects(run([artifactInto("downloads/x"), artifactInto("vendor")]),
    /Download directory vendor must be empty or absent; remove it to retry a failed download/u);
  assert.deepEqual(calls, []);
  await rm(join(cwd, "vendor"), { recursive: true });
  await assert.rejects(run([artifactInto("downloads/x")]), /No artifact of this run matches binary-\*/u);
  await assert.rejects(run([new ReleaseAssetDownload({ tag: "v1", name: "*.tgz", into: "vendor" })]), /No asset of release v1 matches \*\.tgz/u);
  const url = new UrlDownload({ url: "https://example.com/tool", sha256: "0".repeat(64), into: "vendor" });
  await assert.rejects(run([url]), /Download tool has a different SHA-256 than its sha256/u);
  stub.releaseAssets = async function* () { yield { name: "../escape", bytes: Buffer.from("x") }; };
  await assert.rejects(run([new ReleaseAssetDownload({ tag: "v1", name: "*", into: "downloads/y" })]), /has an asset with an unsafe name/u);
  assert.deepEqual(calls, ["artifacts", "release", "url"]);
});

test("downloads never overwrite each other and are reused only for the same release commit", async (t) => {
  const { cwd, directory } = await checkout(t);
  let fetched = 0;
  const tool = Buffer.from("tool");
  const stub = {
    async *artifacts(matches) {
      fetched++;
      for (const name of ["binary-linux", "binary-mac", "npm-release-prepared-7-1"].filter(matches)) {
        yield { name, bytes: zip([{ path: `${name}.bin`, content: name }]) };
      }
    },
    async *releaseAssets(tag, matches) { fetched++; if (matches("old.tgz")) yield { name: "old.tgz", bytes: Buffer.from(tag) }; },
    async url() { fetched++; return tool; },
  };
  const downloads = [
    new ArtifactDownload({ name: "*", into: "downloads" }),
    new ReleaseAssetDownload({ tag: "v1.0.0", name: "old.tgz", into: "downloads/previous" }),
    new UrlDownload({ url: "https://example.com/tool", sha256: sha256(tool), into: "vendor" }),
  ];
  const run = (commit = "c".repeat(40), entries = downloads) => downloadFiles(entries, { cwd, run: command, directory, commit, downloader: stub, log: () => {} });
  await run();
  assert.equal(fetched, 3);
  assert.deepEqual((await readdir(join(cwd, "downloads"))).sort(), ["binary-linux.bin", "binary-mac.bin", "previous"]);
  const record = JSON.parse(await readFile(join(directory, "downloads.json"), "utf8"));
  assert.deepEqual(record.files.map(({ path }) => path),
    ["downloads/binary-linux.bin", "downloads/binary-mac.bin", "downloads/previous/old.tgz", "vendor/tool"]);
  assert.deepEqual(record.downloads, [
    { type: "ArtifactDownload", into: "downloads", name: "*" },
    { type: "ReleaseAssetDownload", into: "downloads/previous", tag: "v1.0.0", name: "old.tgz" },
    { type: "UrlDownload", into: "vendor", url: "https://example.com/tool", sha256: sha256(tool), name: "tool" },
  ]);
  await run();
  assert.equal(fetched, 3);
  // A record made for other downloads on the same commit is not reused.
  await assert.rejects(run(undefined, downloads.slice(0, 2)), /must be empty or absent/u);
  await assert.rejects(run("d".repeat(40)), /must be empty or absent/u);
  await writeFile(join(cwd, "vendor", "tool"), "changed");
  await assert.rejects(run(), /Files in downloads, downloads\/previous, vendor changed after they were downloaded for this release commit/u);
  await writeFile(join(cwd, "vendor", "tool"), "tool");
  await writeFile(join(cwd, "downloads", "added"), "by a command");
  await assert.rejects(run(), /must not write into download directories; remove them to download again/u);
  await rm(join(cwd, "downloads"), { recursive: true });
  await rm(join(cwd, "vendor"), { recursive: true });
  await assert.rejects(run(undefined, [downloads[0], new ArtifactDownload({ name: "binary-linux", into: "downloads" })]),
    /Downloads collide at downloads\/binary-linux\.bin/u);
});

test("GitHub downloads list run artifacts and release assets by page and never send credentials elsewhere", async (t) => {
  const linux = zip([{ path: "widget-linux", content: "linux" }]);
  const mac = zip([{ path: "widget-mac", content: "mac" }]);
  const others = Array.from({ length: 99 }, (_, index) => artifact(1000 + index, `other-${index}`, Buffer.from("x")));
  const asset = Buffer.from("previous");
  const server = await simulatedServer(t, {
    artifacts: [artifact(1, "binary-linux", linux), ...others, artifact(2, "binary-mac", mac, { digest: null }),
      artifact(3, "expired-one", linux, { expired: true })],
    releases: {
      "release/v1.0.0": {
        release: { id: 11, tag_name: "release/v1.0.0", draft: false },
        assets: [{ id: 21, name: "widget-1.0.0.tgz", size: asset.length, state: "uploaded", digest: digest(asset) },
          { id: 22, name: "notes.txt", size: 1, state: "uploaded" }],
      },
    },
  });
  server.storage.set("/storage/artifact-1", linux);
  server.storage.set("/storage/artifact-2", mac);
  server.storage.set("/storage/asset-21", asset);
  const github = downloader(server.base);
  const artifacts = await collect(github.artifacts(nameMatcher("binary-*")));
  assert.deepEqual(artifacts.map(({ name }) => name), ["binary-linux", "binary-mac"]);
  assert.deepEqual(artifacts[0].bytes, linux);
  assert.deepEqual(server.requests.filter(({ path }) => path.endsWith("/artifacts")).map(({ query }) => query),
    ["?per_page=100&page=1", "?per_page=100&page=2"]);
  for (const { path, authorization } of server.requests) {
    assert.equal(authorization, path.startsWith("/storage/") ? undefined : "Bearer test-token");
  }
  await assert.rejects(collect(github.artifacts(nameMatcher("expired-*"))), /Artifact expired-one has expired/u);
  const assets = await collect(github.releaseAssets("release/v1.0.0", nameMatcher("*.tgz")));
  assert.deepEqual(assets.map(({ name, bytes }) => [name, bytes.toString()]), [["widget-1.0.0.tgz", "previous"]]);
  assert.ok(server.requests.some(({ path }) => path === "/repos/npr-test/widget/releases/tags/release%2Fv1.0.0"));
  await assert.rejects(collect(github.releaseAssets("v9.9.9", nameMatcher("*"))), /This repository has no published release v9\.9\.9/u);
  await assert.rejects(collect(downloader(server.base, { GH_TOKEN: "wrong" }).releaseAssets("v1", nameMatcher("*"))), /failed with HTTP 401/u);
});

test("GitHub downloads reject other runs, duplicates, drafts, digests, redirect loops, and missing runs", async (t) => {
  const bytes = zip([{ path: "a", content: "a" }]);
  const tool = Buffer.from("tool");
  const server = await simulatedServer(t, {
    artifacts: [artifact(1, "dup", bytes), artifact(2, "dup", bytes), artifact(3, "bad-digest", bytes, { digest: digest(Buffer.from("x")) }),
      artifact(4, "empty", Buffer.alloc(0)), artifact(5, "short", bytes, { size_in_bytes: bytes.length + 1 }),
      artifact(6, "long", bytes, { size_in_bytes: bytes.length - 1, digest: null }),
      artifact(7, "chunked", bytes, { size_in_bytes: bytes.length - 1, digest: null })],
    releases: {
      draft: { release: { id: 31, tag_name: "draft", draft: true }, assets: [] },
      partial: { release: { id: 32, tag_name: "partial", draft: false }, assets: [{ id: 41, name: "a", size: 1, state: "starter" }] },
      changed: { release: { id: 33, tag_name: "changed", draft: false }, assets: [{ id: 42, name: "a", size: 4, state: "uploaded", digest: digest(Buffer.from("else")) }] },
      broken: { raw: "not json" },
    },
    files: {
      "/tool": { bytes: tool },
      "/moved": { redirect: "/tool" },
      ...Object.fromEntries(Array.from({ length: 7 }, (_, index) => [`/loop${index}`, { redirect: `/loop${index + 1}` }])),
      "/away": { redirect: "http://example.com/tool" },
      "/nowhere": { redirect: null },
    },
  });
  for (const id of [1, 2, 3, 5, 6]) server.storage.set(`/storage/artifact-${id}`, bytes);
  server.storage.set("/storage/artifact-7", { chunked: bytes });
  server.storage.set("/storage/asset-42", Buffer.from("same"));
  const github = downloader(server.base);
  await assert.rejects(collect(github.artifacts(nameMatcher("dup"))), /more than one artifact named dup/u);
  await assert.rejects(collect(github.artifacts(nameMatcher("bad-digest"))), /Artifact bad-digest differs from its digest/u);
  await assert.rejects(collect(github.artifacts(nameMatcher("empty"))), /Artifact empty is empty or too large/u);
  await assert.rejects(collect(github.artifacts(nameMatcher("short"))), /differs from its listed size/u);
  await assert.rejects(collect(github.artifacts(nameMatcher("long"))), /Download from 127\.0\.0\.1:\d+ exceeds the size limit/u);
  await assert.rejects(collect(github.artifacts(nameMatcher("chunked"))), /exceeds the size limit/u);
  await assert.rejects(collect(github.releaseAssets("broken", nameMatcher("*"))), /Invalid GitHub API response/u);
  await assert.rejects(github.url(`${server.base}/nowhere`), /Download redirect has no location/u);
  await assert.rejects(collect(downloader(server.base, { GITHUB_REPOSITORY: undefined }).artifacts(nameMatcher("dup"))),
    /GITHUB_REPOSITORY is not set/u);
  await assert.rejects(collect(downloader(server.base, { GITHUB_RUN_ID: "8" }).artifacts(nameMatcher("dup"))), /GitHub listed an artifact of another run/u);
  await assert.rejects(collect(downloader(server.base, { GITHUB_RUN_ID: undefined }).artifacts(nameMatcher("dup"))),
    /Artifact downloads require a GitHub Actions run: GITHUB_RUN_ID is not set/u);
  await assert.rejects(collect(github.releaseAssets("draft", nameMatcher("*"))), /GitHub returned a release other than the published draft/u);
  await assert.rejects(collect(github.releaseAssets("partial", nameMatcher("*"))), /Asset a of release partial is incomplete or too large/u);
  await assert.rejects(collect(github.releaseAssets("changed", nameMatcher("*"))), /Asset a of release changed differs from its size or digest/u);
  assert.deepEqual(await github.url(`${server.base}/moved`), tool);
  await assert.rejects(github.url(`${server.base}/loop0`), /exceeded the redirect limit/u);
  await assert.rejects(github.url(`${server.base}/away`), /Download location is not an allowed HTTPS URL/u);
  await assert.rejects(github.url(`${server.base}/missing`), /failed with HTTP 404/u);
  assert.equal(server.requests.filter(({ path }) => !path.startsWith("/repos/")).every(({ authorization }) => authorization === undefined), true);
  await assert.rejects(collect(new GitHubDownloader().releaseAssets("v1", nameMatcher("*"))), /needs a release context/u);
  const unauthenticated = new SimulatedGitHubDownloader({ apiUrl: server.base, repository: "npr-test/widget" })
    .bind({ cwd: process.cwd(), run: async () => { throw new Error("no gh"); }, env: {} });
  await assert.rejects(collect(unauthenticated.releaseAssets("v1", nameMatcher("*"))), /require GH_TOKEN, GITHUB_TOKEN, or gh auth/u);
  // Without a token in the environment, gh supplies the token for the API host.
  const hosts = [];
  const gh = new SimulatedGitHubDownloader({ apiUrl: server.base, repository: "npr-test/widget" }).bind({
    cwd: process.cwd(), env: {},
    run: async (program, args) => { hosts.push([program, ...args].join(" ")); return "test-token\n"; },
  });
  await assert.rejects(collect(gh.releaseAssets("draft", nameMatcher("*"))), /other than the published draft/u);
  assert.deepEqual(hosts, [`gh auth token --hostname ${new URL(server.base).host}`]);
  // Release downloads read the repository from package.json without GITHUB_REPOSITORY.
  const { cwd } = await checkout(t);
  const local = () => new SimulatedGitHubDownloader({ apiUrl: server.base }).bind({ cwd, run: command, env: { GH_TOKEN: "test-token" } })
    .releaseAssets("draft", nameMatcher("*"));
  await writeFile(join(cwd, "package.json"), JSON.stringify({ repository: { url: "git+https://github.com/npr-test/widget.git" } }));
  await assert.rejects(collect(local()), /other than the published draft/u);
  await writeFile(join(cwd, "package.json"), JSON.stringify({ repository: { url: "https://gitlab.com/npr-test/widget" } }));
  await assert.rejects(collect(local()), /GitHub downloads require a GitHub repository/u);
});

// GitHub downloads from the loopback server, which also serves the pinned HTTPS file.
class LoopbackDownloader {
  constructor(base, github = new SimulatedGitHubDownloader({ apiUrl: base })) {
    this.base = base;
    this.github = github;
  }
  bind(context) { return new LoopbackDownloader(this.base, this.github.bind(context)); }
  artifacts(matches) { return this.github.artifacts(matches); }
  releaseAssets(tag, matches) { return this.github.releaseAssets(tag, matches); }
  async url(url) {
    assert.equal(url, "https://example.test/tool.txt");
    return this.github.url(`${this.base}/tool.txt`);
  }
}

// An earlier job's artifact, a pinned file, and an asset of an earlier release go into the npm tarball and the assets.
test("downloaded files feed the npm package and the release assets, and a retry downloads nothing", unix, async (t) => {
  const project = await ReleaseTestProject.create();
  t.after(() => project.dispose());
  await project.write("package.json", JSON.stringify({
    name: "@npr-test/widget", version: "1.2.0", files: ["index.js", "vendor/"],
    repository: { type: "git", url: "git+https://github.com/npr-test/widget.git" },
    scripts: { test: "node index.js", lint: "node --check index.js" },
  }, null, 2) + "\n");
  await project.write("index.js", "export const widget = true;\n");
  await project.write(".gitignore", "/vendor/\n/release/\n/dist/\n");
  await project.write("CHANGELOG.md", "# Changelog\n\n## 1.2.0 (Next)\n\n- Ship binaries.\n- Your contribution here.\n");
  await project.commit("Download fixture");
  const binaries = zip([{ path: "widget-windows.exe", content: "windows" }, { path: "widget-macos", content: "macos", mode: 0o100755 }]);
  const tool = Buffer.from("pinned tool");
  const previous = Buffer.from("previous notes");
  const server = await simulatedServer(t, {
    artifacts: [artifact(1, "binaries", binaries), artifact(2, "npm-release-prepared-7-1", binaries)],
    releases: { "v1.1.0": { release: { id: 9, tag_name: "v1.1.0", draft: false }, assets: [{ id: 19, name: "NOTES-1.1.0.txt", size: previous.length, state: "uploaded" }] } },
    files: { "/tool.txt": { bytes: tool } },
  });
  server.storage.set("/storage/artifact-1", binaries);
  server.storage.set("/storage/asset-19", previous);
  const hosted = { release: null, assets: new Map() };
  const env = { ...project.environment, GH_TOKEN: "test-token", GITHUB_REPOSITORY: "npr-test/widget", GITHUB_RUN_ID: "7" };
  const workflow = new ReleaseWorkflow(withDownloader({
    changelog: new IntrideaChangelog(), publisher: project.publisher, development: null,
    host: new GitHubReleaseHost(simulatedGitHub(project.run, hosted), "npr-test/widget"),
    download: [
      new ArtifactDownload({ name: "*", into: "release" }),
      new ReleaseAssetDownload({ tag: "v1.1.0", name: "NOTES-*", into: "release" }),
      new UrlDownload({ url: `https://example.test/tool.txt`, sha256: sha256(tool), into: "vendor" }),
    ],
    // The package command reads the downloads and writes outside every download directory.
    assets: new ReleaseAssets({
      packageCommand: [process.execPath, "-e", `const fs = require("node:fs"); fs.mkdirSync("dist");
fs.writeFileSync("dist/SHA256SUMS", fs.readdirSync("release").sort().join("\\n"));`],
      files: ["release/*", "dist/SHA256SUMS"], artifactCheckCommand: [process.execPath, "-e", ""],
    }),
  }, new LoopbackDownloader(server.base)));
  const options = { ...project.options, env };
  const built = await prepare(workflow, options);
  const downloads = () => server.requests.filter(({ path }) => path.startsWith("/storage/") || path === "/tool.txt").length;
  assert.equal(downloads(), 3);
  assert.equal(server.requests.some(({ path }) => path.includes("artifacts/2")), false);
  const tarball = join(project.artifactDirectory, "npr-test-widget-1.2.0.tgz");
  assert.equal(await command("tar", ["-xOf", tarball, "package/vendor/tool.txt"]), "pinned tool");
  assert.deepEqual(built.state.assets.map(({ name }) => name),
    ["NOTES-1.1.0.txt", "SHA256SUMS", "widget-macos", "widget-windows.exe", "npr-test-widget-1.2.0.assets.json"]);
  assert.equal(await readFile(join(project.cwd, "dist", "SHA256SUMS"), "utf8"), "NOTES-1.1.0.txt\nwidget-macos\nwidget-windows.exe");
  const result = await release(workflow, { ...options, env: { ...built.runtime.env, GH_TOKEN: "test-token" } });
  assert.equal(result.verification, "verified");
  assert.equal(downloads(), 3);
  assert.deepEqual([...hosted.assets.keys()].sort(), ["NOTES-1.1.0.txt", "SHA256SUMS", "npr-test-widget-1.2.0.assets.json", "npr-test-widget-1.2.0.tgz", "widget-macos", "widget-windows.exe"]);
  assert.equal(hosted.assets.get("widget-windows.exe").toString(), "windows");
  // A new attempt downloads again into a fresh checkout and artifacts directory.
  await rm(join(project.cwd, "release"), { recursive: true });
  await rm(join(project.cwd, "vendor"), { recursive: true });
  await rm(join(project.cwd, "dist"), { recursive: true });
  await rm(project.artifactDirectory, { recursive: true });
  await release(workflow, { ...options, env: { ...built.runtime.env, GH_TOKEN: "test-token" } });
  assert.equal(downloads(), 6);
});
