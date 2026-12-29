import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";

const { Headers, Response, URL } = globalThis;

export const digest = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** A tar archive of regular files. */
export function tar(files) {
  const blocks = [];
  for (const [name, content, type = "0"] of files) {
    const bytes = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write("0000644\0", 100);
    header.write(`${bytes.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("        ", 148);
    header.write(type, 156);
    header.write("ustar\0", 257);
    header.write(`${header.reduce((total, byte) => total + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

/** The files of a `docker save` archive of one image. `layers` has the entries of each layer for `tar`, or its bytes. */
export function savedImage({ architecture = "amd64", os = "linux", variant, content = "layer", gzipLayers = false, legacy = false, layers } = {}) {
  const archives = (layers ?? [[["app.txt", `${content} ${architecture}`]]]).map((layer) => Buffer.isBuffer(layer) ? layer : tar(layer));
  const config = JSON.stringify({ architecture, os, ...(variant ? { variant } : {}), rootfs: { type: "layers", diff_ids: archives.map(digest) } });
  const hex = digest(config).slice(7);
  const configPath = legacy ? `${hex}.json` : `blobs/sha256/${hex}`;
  const files = archives.map((layer, index) => {
    const bytes = gzipLayers ? gzipSync(layer) : layer;
    return [legacy ? `${String(index).padStart(4, "0")}/layer.tar` : `blobs/sha256/${digest(bytes).slice(7)}`, bytes];
  });
  return [["manifest.json", JSON.stringify([{ Config: configPath, Layers: files.map(([path]) => path) }])], [configPath, config], ...files];
}

export async function writeImage(path, options) {
  await writeFile(path, tar(savedImage(options)));
}

/**
 * An in-memory OCI registry behind a `fetch`. With `auth`, it challenges with `Bearer` or `Basic` and accepts only that
 * login. Every request is recorded with its `Authorization` header.
 */
export function fakeRegistry({ host = "ghcr.io", auth, pageSize = 1000 } = {}) {
  const repositories = new Map();
  const requests = [];
  const repository = (name) => {
    if (!repositories.has(name)) repositories.set(name, { blobs: new Map(), manifests: new Map(), tags: new Map() });
    return repositories.get(name);
  };
  const tokens = new Set();
  let issued = 0;
  const state = { repositories, repository, requests, tokens, fail: undefined, onRequest: undefined };
  const respond = (status, headers = {}, body = null) => new Response(body, { status, headers });
  state.fetch = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const authorization = headers.get("authorization");
    requests.push({ method, url: url.href, authorization });
    await state.onRequest?.(method, url);
    if (url.origin === `https://auth.${host}`) {
      const basic = `Basic ${Buffer.from(`${auth.username}:${auth.token}`).toString("base64")}`;
      if (authorization !== basic) return respond(401);
      const token = `token-${++issued}`;
      tokens.add(token);
      return respond(200, {}, JSON.stringify({ token }));
    }
    if (url.origin !== `https://${host}`) throw new Error(`Unexpected origin ${url.origin}`);
    if (auth) {
      const allowed = auth.scheme === "basic"
        ? authorization === `Basic ${Buffer.from(`${auth.username}:${auth.token}`).toString("base64")}`
        : tokens.has(authorization?.replace("Bearer ", ""));
      if (!allowed) {
        const challenge = auth.scheme === "basic" ? "Basic realm=\"test\"" : `Bearer realm="https://auth.${host}/token",service="${host}"`;
        return respond(401, { "www-authenticate": challenge });
      }
    }
    const failure = state.fail?.(method, url);
    if (failure) return respond(failure);
    const match = /^\/v2\/(.+?)\/(tags\/list|blobs\/uploads\/.*|blobs\/.+|manifests\/.+)$/u.exec(url.pathname);
    if (!match) return respond(404);
    const [, name, rest] = match;
    const store = repository(name);
    const body = init.body === undefined ? undefined : Buffer.from(init.body);
    if (rest === "tags/list") {
      if (!repositories.get(name).tags.size) return respond(404);
      const all = [...store.tags.keys()].sort();
      const start = Number(url.searchParams.get("last") ?? 0);
      const next = start + pageSize < all.length ? { link: `</v2/${name}/tags/list?last=${start + pageSize}>; rel="next"` } : {};
      return respond(200, next, JSON.stringify({ tags: all.slice(start, start + pageSize) }));
    }
    if (rest === "blobs/uploads/" && method === "POST") return respond(202, { location: `/v2/${name}/blobs/uploads/session?state=1` });
    if (rest.startsWith("blobs/uploads/") && method === "PUT") {
      const expected = url.searchParams.get("digest");
      if (url.searchParams.get("state") !== "1" || digest(body) !== expected) return respond(400);
      store.blobs.set(expected, body);
      return respond(201);
    }
    const reference = rest.slice(rest.indexOf("/") + 1);
    if (rest.startsWith("blobs/")) return respond(store.blobs.has(reference) ? 200 : 404);
    if (method === "PUT") {
      const stored = digest(body);
      store.manifests.set(stored, { bytes: body, type: headers.get("content-type") });
      if (!reference.startsWith("sha256:")) store.tags.set(reference, stored);
      return respond(201, { "docker-content-digest": stored });
    }
    const found = reference.startsWith("sha256:") ? reference : store.tags.get(reference);
    return found && store.manifests.has(found)
      ? respond(200, { "docker-content-digest": found }, method === "GET" ? store.manifests.get(found).bytes : null) : respond(404);
  };
  return state;
}
