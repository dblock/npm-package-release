import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspect } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  ContainerTarget, OciContainerPublisher, RegistryClient, RegistryCredentials, ReleaseAssets, ReleaseWorkflow,
} from "../dist/index.js";
import { containerIndex, readContainerArchive, tarFiles } from "../dist/container-archive.js";
import { containerTags } from "../dist/container.js";
import { digest, fakeRegistry, savedImage, tar, writeImage } from "./helpers/registry.js";

const { Response, URL, fetch } = globalThis;

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), "npr-container-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

const image = (options = {}) => new ContainerTarget({ registry: "ghcr.io", repository: "owner/widget", images: ["*.tar"], ...options });

/** A release whose assets are one image per architecture, written into a fresh directory. */
async function release(t, { version = "1.2.3", architectures = ["amd64", "arm64"], containers = [image()], ...options } = {}) {
  const path = await directory(t);
  const assets = [];
  for (const architecture of architectures) {
    const name = `widget-${architecture}.tar`;
    await writeImage(join(path, name), { architecture });
    assets.push({ name, sha256: digest(await readFile(join(path, name))).slice(7) });
  }
  const log = [];
  return { containers, version, assets, directory: path, env: { GITHUB_ACTOR: "bot", GH_TOKEN: "secret-token" }, log: (line) => log.push(line), lines: log, ...options };
}

const login = { username: "bot", token: "secret-token" };
const publisher = (registry) => new OciContainerPublisher({ fetch: registry.fetch });
const tags = (registry, name = "owner/widget") => Object.fromEntries(registry.repository(name).tags);
const writes = (registry) => registry.requests.filter(({ method }) => method === "PUT" || method === "POST");

test("tags never move latest or major.minor to an older version, and only stable versions take them", () => {
  for (const [existing, expected] of [
    [[], ["1.2.3", "1.2", "latest"]],
    [["1.2.3", "1.2", "latest", "sha-1"], ["1.2.3", "1.2", "latest"]],
    [["1.2.4", "1.1.9"], ["1.2.3"]],
    [["1.3.0"], ["1.2.3", "1.2"]],
    [["2.0.0", "1.2.1"], ["1.2.3", "1.2"]],
    [["1.2.4-rc.1", "2.0.0-next.1", "v3.0.0", "99999999999999999.0.0"], ["1.2.3", "1.2", "latest"]],
  ]) assert.deepEqual(containerTags("1.2.3", existing), expected, existing.join());
  for (const version of ["1.2.3-rc.1", "1.2.3+build", "1.2.3-next.4"]) assert.deepEqual(containerTags(version, []), []);
});

test("docker save, legacy, gzip, and OCI layout archives give one deterministic image", async (t) => {
  const path = await directory(t);
  const read = async (name, bytes) => {
    await writeFile(join(path, name), bytes);
    return readContainerArchive(join(path, name));
  };
  const plain = await read("plain.tar", tar(savedImage()));
  for (const bytes of [tar(savedImage({ legacy: true })), gzipSync(tar(savedImage())), tar([...savedImage()].reverse())]) {
    assert.equal((await read("other.tar", bytes)).descriptor.digest, plain.descriptor.digest);
  }
  const layer = JSON.parse(plain.manifest).layers[0];
  const compressed = plain.blobs.get(layer.digest);
  assert.deepEqual([...compressed.subarray(4, 8), compressed[9]], [0, 0, 0, 0, 255]);
  assert.ok(tarFiles(gunzipSync(compressed)).has("app.txt"));

  // A gzip layer is pushed exactly as stored.
  const stored = savedImage({ gzipLayers: true });
  const pushed = await read("gzip.tar", tar(stored));
  assert.ok(pushed.blobs.get(JSON.parse(pushed.manifest).layers[0].digest).equals(stored[2][1]));

  // An OCI layout without manifest.json, with a nested index and a build attestation.
  const [, [, config], [, bytes]] = savedImage();
  const descriptor = (content, mediaType) => ({ mediaType, digest: digest(content), size: Buffer.byteLength(content) });
  const manifest = JSON.stringify({ config: descriptor(config, "config"), layers: [descriptor(bytes, "application/vnd.oci.image.layer.v1.tar")] });
  const attestation = { ...descriptor("{}", "manifest"), annotations: { "vnd.docker.reference.type": "attestation-manifest" } };
  const nested = JSON.stringify({ manifests: [descriptor(manifest, "manifest"), attestation] });
  const layout = [
    ["oci-layout", "{}"], ["index.json", JSON.stringify({ manifests: [descriptor(nested, "index")] })],
    ...[config, bytes, manifest, nested].map((content) => [`blobs/sha256/${digest(content).slice(7)}`, content]),
  ];
  assert.equal((await read("layout.tar", tar(layout))).descriptor.digest, plain.descriptor.digest);
});

test("the same image files always make the same index", async (t) => {
  const path = await directory(t);
  // An already compressed layer, since compressed bytes can differ between versions of zlib.
  const layer = Buffer.from("H4sIAAAAAAAC/0tMSk4BABHNgu0EAAAA", "base64");
  const images = [];
  for (const architecture of ["arm64", "amd64"]) {
    const config = JSON.stringify({ architecture, os: "linux", rootfs: { type: "layers", diff_ids: [digest("abcd")] } });
    await writeFile(join(path, `${architecture}.tar`), tar([
      ["manifest.json", JSON.stringify([{ Config: "config.json", Layers: ["layer.tar"] }])], ["config.json", config], ["layer.tar", layer],
    ]));
    images.push(await readContainerArchive(join(path, `${architecture}.tar`)));
  }
  // The attestation of an image names this digest before the push, and the registry holds these bytes after it.
  const index = containerIndex(images);
  assert.equal(index.bytes.toString(), '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[' +
    '{"mediaType":"application/vnd.oci.image.manifest.v1+json","digest":"sha256:a87b30f54c892a5d7ed001f12359b4f6b6724d373219010d998bc0329d3f79d7","size":400,"platform":{"architecture":"amd64","os":"linux"}},' +
    '{"mediaType":"application/vnd.oci.image.manifest.v1+json","digest":"sha256:ac43bc3008bf8e0ad6cb6c43a5eb4b6e85b7bbb18dea31d82d8188b9f2fe4122","size":400,"platform":{"architecture":"arm64","os":"linux"}}]}');
  assert.equal(index.digest, "sha256:eab9105c34a9686aa300203ecd6676e494b726e3fbac4edff730587a83c0dd3b");
});

test("several platforms make one index ordered by platform, and a repeated platform fails", async (t) => {
  const path = await directory(t);
  const read = async (options, name = `${options.architecture}-${options.variant}-${options.content}.tar`) => {
    await writeImage(join(path, name), options);
    return readContainerArchive(join(path, name));
  };
  const amd = await read({ architecture: "amd64" });
  const arm = await read({ architecture: "arm", variant: "v7" });
  const index = containerIndex([arm, amd]);
  assert.equal(index.digest, containerIndex([amd, arm]).digest);
  assert.deepEqual(JSON.parse(index.bytes).manifests.map(({ platform }) => platform),
    [{ architecture: "amd64", os: "linux" }, { architecture: "arm", os: "linux", variant: "v7" }]);
  const again = await read({ architecture: "amd64", content: "other" });
  assert.throws(() => containerIndex([amd, again]), /^Error: Two container images are for the platform linux\/amd64\.$/u);
});

test("unsupported or inconsistent archives are refused", async (t) => {
  const path = await directory(t);
  const [manifest, config, layer] = savedImage();
  const zstd = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0]);
  const corrupt = tar(savedImage());
  corrupt[0] ^= 1;
  for (const [bytes, error] of [
    [zstd, /zstd compression is not supported/u],
    [tar([manifest, config, [layer[0], zstd]]), /zstd layers are not supported/u],
    [tar([manifest, config, [layer[0], "changed"]]), /doesn't match its image config/u],
    [tar([manifest, [config[0], `${config[1]} `], layer]), /image config doesn't match its digest/u],
    [tar([manifest, config]), /is missing blobs\/sha256\//u],
    [tar([["manifest.json", JSON.stringify(Array(2).fill({ Config: "c", Layers: [] }))]]), /exactly one image, not 2/u],
    [tar([["manifest.json", "{"]]), /invalid manifest\.json/u],
    [tar([["other", ""]]), /neither a docker save nor an OCI layout/u],
    [tar([manifest, manifest]), /holds manifest\.json twice/u],
    [tar([["manifest.json", "[]", "2"]]), /neither a docker save/u],
    [tar(savedImage()).subarray(0, 700), /truncated tar/u],
    [corrupt, /not a valid tar/u],
    [Buffer.from([0x1f, 0x8b, 0, 0]), /invalid gzip/u],
  ]) {
    await writeFile(join(path, "bad.tar"), bytes);
    await assert.rejects(readContainerArchive(join(path, "bad.tar")), error);
  }
  await writeImage(join(path, "good.tar"));
  await assert.rejects(readContainerArchive(join(path, "good.tar"), { sha256: "0".repeat(64) }), /changed after it was verified/u);
});

test("publication uploads blobs, the platform manifests, the index, and the tags, and a rerun writes nothing", async (t) => {
  const registry = fakeRegistry({ auth: login });
  const input = await release(t);
  await publisher(registry).check(input);
  assert.deepEqual(writes(registry), []);
  const [published] = await publisher(registry).publish(input);
  assert.deepEqual(tags(registry), { "1.2.3": published.digest, "1.2": published.digest, latest: published.digest });
  const store = registry.repository("owner/widget");
  const index = JSON.parse(store.manifests.get(published.digest).bytes);
  assert.equal(index.manifests.length, 2);
  for (const { digest: child } of index.manifests) {
    const manifest = JSON.parse(store.manifests.get(child).bytes);
    for (const blob of [manifest.config, ...manifest.layers]) assert.ok(store.blobs.has(blob.digest));
  }
  const before = writes(registry).length;
  await publisher(registry).check(input);
  await publisher(registry).publish(input);
  assert.equal(writes(registry).length, before);
  assert.equal(await publisher(registry).verify([published], { containers: input.containers, version: "1.2.3", env: input.env, log() {} }), "verified");
});

test("a published version is never replaced, and an older patch leaves newer tags alone", async (t) => {
  const registry = fakeRegistry();
  const store = registry.repository("owner/widget");
  store.tags.set("1.2.3", "sha256:other").set("1.3.0", "sha256:newer").set("latest", "sha256:newer");
  store.manifests.set("sha256:other", {}).set("sha256:newer", {});
  const input = await release(t);
  await assert.rejects(publisher(registry).check(input),
    /^Error: Cannot publish ghcr\.io\/owner\/widget\. 1\.2\.3 already holds sha256:other, not sha256:[a-f0-9]{64}; a published version is never replaced\.$/u);
  await assert.rejects(publisher(registry).publish(input), /failed for 1 of 1 registries; read each registry before retrying\. .*never replaced\.$/u);
  assert.deepEqual(writes(registry), []);
  store.tags.delete("1.2.3");
  const [published] = await publisher(registry).publish(input);
  assert.deepEqual(tags(registry), { "1.2.3": published.digest, "1.2": published.digest, "1.3.0": "sha256:newer", latest: "sha256:newer" });
});

test("a version tag taken after the second plan is not replaced", async (t) => {
  const registry = fakeRegistry();
  const store = registry.repository("owner/widget");
  let lookups = 0;
  // Another release writes the version tag right after the tags are planned for the second time.
  registry.onRequest = (method, url) => {
    if (method !== "HEAD" || !url.pathname.endsWith("/manifests/1.2.3") || ++lookups !== 3) return;
    store.manifests.set("sha256:concurrent", {});
    store.tags.set("1.2.3", "sha256:concurrent");
  };
  await assert.rejects(publisher(registry).publish(await release(t)), /never replaced/u);
  assert.equal(store.tags.get("1.2.3"), "sha256:concurrent");
});

test("tags are planned again after the uploads", async (t) => {
  for (const [concurrent, expected] of [["1.3.0", "newer"], ["1.2.3", "taken"]]) {
    const registry = fakeRegistry();
    const store = registry.repository("owner/widget");
    // Another release publishes while this one uploads.
    registry.onRequest = (method) => {
      if (method !== "PUT" || store.tags.has(concurrent)) return;
      store.manifests.set("sha256:concurrent", {});
      store.tags.set(concurrent, "sha256:concurrent").set("latest", "sha256:concurrent");
    };
    const publication = publisher(registry).publish(await release(t));
    if (expected === "taken") await assert.rejects(publication, /never replaced/u);
    else await publication;
    assert.equal(store.tags.get("latest"), "sha256:concurrent");
  }
});

test("registries are independent, and the failure names those that failed", async (t) => {
  const registry = fakeRegistry();
  registry.fail = (method, url) => url.pathname.startsWith("/v2/owner/broken/") ? 503 : undefined;
  const containers = [image({ repository: "owner/broken" }), image()];
  await assert.rejects(publisher(registry).publish(await release(t, { containers })),
    /^Error: Container publication failed for 1 of 2 registries; read each registry before retrying\. ghcr\.io\/owner\/broken: The container registry tag listing failed with HTTP 503\.$/u);
  assert.ok(registry.repository("owner/widget").tags.has("latest"));
});

test("a tag that doesn't hold the index after it is written fails", async (t) => {
  const registry = fakeRegistry();
  const store = registry.repository("owner/widget");
  registry.onRequest = () => { store.tags.delete("latest"); };
  await assert.rejects(publisher(registry).publish(await release(t)), /latest doesn't hold sha256:[a-f0-9]{64} after it was written/u);
});

test("prerelease and channel builds check the images without contacting a registry", async (t) => {
  for (const options of [{ version: "1.2.3-rc.1" }, { version: "1.2.3-next.4", channel: "next" }]) {
    const registry = fakeRegistry();
    const input = await release(t, options);
    await publisher(registry).check(input);
    assert.deepEqual(await publisher(registry).publish(input), []);
    assert.deepEqual(registry.requests, []);
    await assert.rejects(publisher(registry).check({ ...input, assets: [] }), /No release asset is a container image for/u);
  }
});

test("assets that are not images fail the check before any registry request", async (t) => {
  const registry = fakeRegistry();
  const input = await release(t, { containers: [image({ images: ["*.zip"] })] });
  await assert.rejects(publisher(registry).check(input), /^Error: No release asset is a container image for ghcr\.io\/owner\/widget\.$/u);
  await writeFile(join(input.directory, "source.tar"), "source");
  const source = { ...input, containers: [image()], assets: [{ name: "source.tar", sha256: digest("source").slice(7) }] };
  await assert.rejects(publisher(registry).check(source), /^Error: Cannot read the container image source\.tar\. The container archive is a truncated tar file\.$/u);
  assert.deepEqual(registry.requests, []);
});

test("logins follow Bearer and Basic challenges, renew expired tokens, and follow tag pages", async (t) => {
  for (const scheme of ["bearer", "basic"]) {
    const registry = fakeRegistry({ auth: { ...login, scheme }, pageSize: 1 });
    const store = registry.repository("owner/widget");
    store.tags.set("1.0.0", "sha256:a").set("2.0.0", "sha256:b").set("3.0.0", "sha256:c");
    // The token expires before each upload, and one new login is enough.
    let posts = 0;
    registry.onRequest = (method) => { if (method === "POST" && posts++ % 2 === 0) registry.tokens.clear(); };
    await publisher(registry).publish(await release(t));
    assert.equal(store.tags.has("latest"), false);
    assert.equal(registry.requests.filter(({ url }) => url.includes("tags/list?last=2")).length, 2);
    for (const { url, authorization } of registry.requests) {
      if (url.startsWith("https://auth.")) assert.match(authorization, /^Basic /u);
      else if (authorization) assert.match(authorization, scheme === "basic" ? /^Basic /u : /^Bearer token-/u);
    }
  }
});

test("credentials come from the configured variables and never appear in errors or printed values", async (t) => {
  const registry = fakeRegistry({ host: "registry.test", auth: login });
  const containers = [image({ registry: "registry.test", auth: "variables", usernameVariable: "USER_NAME", tokenVariable: "USER_TOKEN" })];
  await publisher(registry).publish(await release(t, { containers, env: { USER_NAME: "bot", USER_TOKEN: "secret-token" } }));
  const wrong = await release(t, { containers, env: { USER_NAME: "bot", USER_TOKEN: "wrong-secret" } });
  await assert.rejects(publisher(registry).check(wrong), (error) => {
    assert.match(error.message, /login failed with HTTP 401/u);
    assert.doesNotMatch(inspect(error), /wrong-secret|Basic /u);
    return true;
  });
  registry.requests.length = 0;
  await assert.rejects(publisher(registry).check(await release(t, { containers, env: { USER_NAME: "bot" } })),
    /Set USER_NAME and USER_TOKEN to log in to registry\.test\./u);
  assert.deepEqual(registry.requests, []);
  const credentials = new RegistryCredentials("bot", "secret-token");
  const client = new RegistryClient("registry.test", "owner/widget", { credentials });
  assert.doesNotMatch(`${inspect(credentials, { depth: 5 })}${inspect(client, { depth: 5 })}${JSON.stringify({ credentials, client })}${String(credentials)}`,
    /secret-token/u);
});

test("the client refuses redirects, foreign origins, insecure realms, and unknown challenges", async () => {
  const respond = (responses) => {
    const seen = [];
    const client = new RegistryClient("ghcr.io", "owner/widget", {
      credentials: new RegistryCredentials("bot", "secret-token"),
      fetch: async (url, init) => {
        seen.push({ url: String(url), redirect: init.redirect, authorization: init.headers.Authorization });
        return responses.shift()();
      },
    });
    return { client, seen };
  };
  const reply = (status, headers = {}, body = null) => () => new Response(body, { status, headers });
  const redirected = respond([reply(302, { location: "https://evil.test/" })]);
  await assert.rejects(redirected.client.tags(), /tag listing failed with HTTP 302/u);
  assert.equal(redirected.seen[0].redirect, "manual");
  assert.equal(redirected.seen.length, 1);
  for (const [responses, error] of [
    [[reply(202, { location: "https://evil.test/upload" })], /another origin/u],
    [[reply(202, { location: "http://ghcr.io/upload" })], /another origin/u],
    [[reply(202)], /no upload location/u],
    [[reply(401, { "www-authenticate": "Bearer realm=\"http://auth.test/token\"" })], /not a plain HTTPS URL/u],
    [[reply(401, { "www-authenticate": "Bearer realm=\"https://u:p@auth.test/token\"" })], /not a plain HTTPS URL/u],
    [[reply(401, { "www-authenticate": "Digest realm=\"x\"" })], /neither Bearer nor Basic/u],
    [[reply(401, { "www-authenticate": "Bearer realm=\"https://auth.test/token\"" }), reply(200, {}, "{}")], /returned no token/u],
    [[() => { throw new TypeError("Invalid header value secret-token"); }], /^RegistryError: The container registry request failed; read|request failed/u],
  ]) {
    const { client, seen } = respond(responses);
    await assert.rejects(client.putBlob("sha256:abc", Buffer.from("x")), (thrown) => {
      assert.match(thrown.message, error.source.includes("request failed") ? /^The container registry request failed; read the registry's state before retrying\.$/u : error);
      assert.doesNotMatch(inspect(thrown), /secret-token/u);
      return true;
    });
    assert.ok(seen.every(({ url }) => !url.includes("evil.test") && !url.startsWith("http://")));
  }
  const next = respond([reply(200, { link: "<https://evil.test/next>; rel=\"next\"" }, "{\"tags\":[]}")]);
  await assert.rejects(next.client.tags(), /another origin/u);
  for (const link of ["<https://evil.test/next>; title=\"a, b\"; rel=\"next\"", "</a>; rel=\"prev\", <https://evil.test/next>; type=x; rel=next"]) {
    await assert.rejects(respond([reply(200, { link }, "{\"tags\":[]}")]).client.tags(), /another origin/u);
  }
  const previous = respond([reply(200, { link: "<https://evil.test/a>; rel=\"prev\"; title=\"next\"" }, "{\"tags\":[\"1.0.0\"]}")]);
  assert.deepEqual(await previous.client.tags(), ["1.0.0"]);
  const endless = respond(Array.from({ length: 100 }, () => reply(200, { link: "</v2/owner/widget/tags/list>; rel=\"next\"" }, "{\"tags\":null}")));
  await assert.rejects(endless.client.tags(), /too many pages/u);
  await assert.rejects(respond([reply(200, {}, "[")]).client.tags(), /invalid tag listing/u);
  await assert.rejects(respond([reply(200)]).client.manifestDigest("1.0.0"), /no manifest digest/u);
  await assert.rejects(respond([reply(404)]).client.manifest("sha256:x"), /manifest download failed with HTTP 404\./u);
  await assert.rejects(respond([reply(201, { "docker-content-digest": "sha256:x" })]).client.putManifest("1", "t", Buffer.from("x")), /different manifest/u);
});

test("the client works over real HTTP", async (t) => {
  const registry = fakeRegistry({ auth: login });
  // A loopback server in front of the fake; the client still believes it talks HTTPS.
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", async () => {
      const origin = request.headers["x-origin"];
      const reply = await registry.fetch(new URL(request.url, origin), {
        method: request.method, headers: request.headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      });
      response.writeHead(reply.status, Object.fromEntries(reply.headers));
      response.end(Buffer.from(await reply.arrayBuffer()));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const loopback = (url, init) => fetch(`http://127.0.0.1:${server.address().port}${url.pathname}${url.search}`,
    { ...init, headers: { ...init.headers, "x-origin": url.origin } });
  const [published] = await new OciContainerPublisher({ fetch: loopback }).publish(await release(t));
  assert.equal(tags(registry).latest, published.digest);
});

test("verification fails on a moved tag, tolerates newer releases, and limits logins taken from release.json", async (t) => {
  const registry = fakeRegistry();
  const input = await release(t);
  const [published] = await publisher(registry).publish(input);
  const options = { containers: input.containers, version: "1.2.3", env: input.env, log() {} };
  registry.repository("owner/widget").tags.set("1.3.0", "sha256:newer").set("latest", "sha256:newer");
  assert.equal(await publisher(registry).verify([published], options), "verified");
  registry.repository("owner/widget").tags.set("1.2", "sha256:moved");
  await assert.rejects(publisher(registry).verify([published], options), /owner\/widget:1\.2 doesn't hold the index/u);
  await assert.rejects(publisher(registry).verify([{ ...published, registry: "evil.test/x" }], options), /Invalid retained container record/u);

  const closed = fakeRegistry({ host: "registry.test", auth: login });
  const lines = [];
  // Without configuration, the GitHub token is not sent to a registry named by release.json.
  assert.equal(await publisher(closed).verify([{ ...published, registry: "registry.test" }], { version: "1.2.3", env: input.env, log: (line) => lines.push(line) }), "not-visible");
  assert.ok(closed.requests.every(({ authorization }) => authorization === null));
  assert.deepEqual(lines, ["[npr] could not verify container registry.test/owner/widget without its credentials"]);
  const ghcr = fakeRegistry({ host: "ghcr.io", auth: { ...login, scheme: "basic" } });
  const [hosted] = await publisher(ghcr).publish({ ...input, containers: [image({ registry: "ghcr.io" })] });
  ghcr.requests.length = 0;
  assert.equal(await publisher(ghcr).verify([hosted], { version: "1.2.3", env: input.env, log() {} }), "verified");
  assert.ok(ghcr.requests.some(({ authorization }) => authorization));
});

test("preflight access reads each repository and reports an existing version", async () => {
  const registry = fakeRegistry();
  registry.repository("owner/widget").tags.set("1.2.3", "sha256:a");
  const containers = [image()];
  const env = { GITHUB_ACTOR: "bot", GH_TOKEN: "secret-token" };
  await assert.rejects(publisher(registry).access(containers, "1.2.3", {}), /Set GITHUB_ACTOR and GH_TOKEN to log in to ghcr\.io\./u);
  assert.deepEqual(await publisher(registry).access(containers, "1.2.3", env),
    ["Verified container read access to ghcr.io/owner/widget: 1.2.3 exists and is reused only for an identical image"]);
  assert.deepEqual(await publisher(registry).access(containers, undefined, env), ["Verified container read access to ghcr.io/owner/widget"]);
  assert.deepEqual(await publisher(registry).access(containers, "1.2.3-rc.1", {}),
    ["Skipped container ghcr.io/owner/widget: v1.2.3-rc.1 publishes no image"]);
  registry.fail = () => 403;
  await assert.rejects(publisher(registry).access(containers, "1.2.3", env), /^Error: Cannot read the container repository .* HTTP 403\.$/u);
  assert.deepEqual(writes(registry), []);
});

test("the GitHub token login is accepted for ghcr.io only", () => {
  const options = { repository: "owner/name", images: ["*.tar"] };
  for (const registry of ["registry.test", "ghrc.io", "ghcr.io.example.com", "example.ghcr.io", "ghcr.io:443", "containers.github.example.com"]) {
    for (const auth of [undefined, "github-token"]) {
      assert.throws(() => new ContainerTarget({ ...options, registry, auth }),
        { message: `ContainerTarget registry ${registry} can't use auth: "github-token", which sends the GitHub token to ghcr.io only; use auth: "variables".` });
    }
    assert.ok(new ContainerTarget({ ...options, registry, auth: "variables", usernameVariable: "USER_NAME", tokenVariable: "USER_TOKEN" }));
  }
  for (const registry of ["ghcr.io", "GHCR.io"]) assert.equal(new ContainerTarget({ ...options, registry }).auth, "github-token");
});

test("container configuration is validated", () => {
  const options = { registry: "ghcr.io", repository: "owner/name", images: ["*.tar"] };
  for (const [change, error] of [
    [{ extra: 1 }, /Unsupported ContainerTarget option: extra\./u],
    [{ registry: "https://ghcr.io" }, /registry must be a host name/u],
    [{ registry: "user@ghcr.io" }, /registry must be a host name/u],
    [{ registry: "ghcr.io:99999" }, /registry must be a host name/u],
    [{ repository: "Owner/name" }, /repository must be/u],
    [{ repository: "owner/../name" }, /repository must be/u],
    [{ images: [] }, /images must list/u],
    [{ images: ["dist/*.tar"] }, /images must list/u],
    [{ auth: "password" }, /auth must be/u],
    [{ tokenVariable: "TOKEN" }, /require auth: "variables"\./u],
    [{ auth: "variables", tokenVariable: "TOKEN" }, /requires usernameVariable and tokenVariable\./u],
  ]) assert.throws(() => new ContainerTarget({ ...options, ...change }), error);
  const assets = new ReleaseAssets({ files: ["dist/*.tar"], packageCommand: ["make"], artifactCheckCommand: ["check"] });
  const containers = [new ContainerTarget(options)];
  for (const [config, error] of [
    [{ containers }, /Containers are built from release assets; configure assets\./u],
    [{ containers, assets, host: null }, /omit host: null|host: null/u],
    [{ containers: [], assets }, /containers must list ContainerTarget instances\./u],
    [{ containers: [options], assets }, /containers must list ContainerTarget instances\./u],
    [{ containers: [...containers, new ContainerTarget({ ...options, registry: "GHCR.io" })], assets }, /listed twice\./u],
  ]) assert.throws(() => new ReleaseWorkflow(config), error);
  assert.ok(new ReleaseWorkflow({ containers, assets }));
});

test("tar long names, pax sizes, and prefixes are read, and malformed entries fail", () => {
  const pax = (key, value) => {
    const record = ` ${key}=${value}\n`;
    let length = record.length + 1;
    while (`${length}${record}`.length !== length) length++;
    return `${length}${record}`;
  };
  const long = `${"d/".repeat(60)}name`;
  const files = tarFiles(tar([
    ["pax", pax("path", `./${long}`) + pax("size", "3"), "x"], ["short", "abc"],
    ["global", "ignored", "g"], ["gnu", `${long}-gnu\0`, "L"], ["short", "gnu"],
    ["old", "old", "\0"], ["link", "", "2"],
  ]));
  assert.deepEqual([...files].map(([name, bytes]) => [name, String(bytes)]),
    [[long, "abc"], [`${long}-gnu`, "gnu"], ["old", "old"]]);
  const patch = (offset, text) => {
    const archive = tar([["name", "x"]]);
    archive.write(text, offset);
    archive.fill(32, 148, 156);
    const sum = archive.subarray(0, 512).reduce((total, byte) => total + byte, 0);
    archive.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return archive;
  };
  assert.deepEqual([...tarFiles(patch(345, "prefix")).keys()], ["prefix/name"]);
  assert.throws(() => tarFiles(patch(124, "\u0080")), /beyond the 2 GiB limit/u);
  assert.throws(() => tarFiles(patch(124, "size")), /not a valid tar file/u);
  assert.throws(() => tarFiles(patch(124, "77777777")), /truncated tar/u);
  for (const record of ["path=x", "99 path=x\n", "1 x"]) {
    assert.throws(() => tarFiles(tar([["pax", record, "x"], ["name", ""]])), /not a valid tar file/u);
  }
});

test("image configs and layout descriptors must be complete", async (t) => {
  const path = await directory(t);
  const saved = (config, layers = []) => tar([
    ["manifest.json", JSON.stringify([{ Config: "config.json", Layers: layers }])], ["config.json", JSON.stringify(config)],
  ]);
  const layout = (manifests) => tar([["oci-layout", "{}"], ["index.json", JSON.stringify({ manifests })]]);
  const nested = [];
  let content = JSON.stringify({ manifests: [] });
  for (let depth = 0; depth < 7; depth++) {
    nested.push([`blobs/sha256/${digest(content).slice(7)}`, content]);
    content = JSON.stringify({ manifests: [{ digest: digest(content) }] });
  }
  for (const [bytes, error] of [
    [saved({ os: "linux" }), /names no platform/u],
    [saved({ os: "linux", architecture: "arm", variant: 7 }), /names no platform/u],
    [saved({ os: "linux", architecture: "arm" }), /invalid image config/u],
    [saved({ os: "linux", architecture: "arm", rootfs: { diff_ids: [] } }, ["layer"]), /layers differ/u],
    [tar([["manifest.json", JSON.stringify([{ Layers: [] }])]]), /is missing a referenced file/u],
    [tar([["manifest.json", "{}"]]), /invalid manifest\.json/u],
    [layout([{ digest: "sha512:1" }]), /without a SHA-256 digest/u],
    [tar([["oci-layout", "{}"], ["index.json", JSON.stringify(JSON.parse(content))], ...nested]), /nests its indexes too deeply/u],
  ]) {
    await writeFile(join(path, "bad.tar"), bytes);
    await assert.rejects(readContainerArchive(join(path, "bad.tar")), error);
  }
});
