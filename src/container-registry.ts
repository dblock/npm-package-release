import { Buffer } from "node:buffer";
import { INDEX_TYPE, MANIFEST_TYPE, digestOf } from "./container-archive.js";

const MANIFEST_ACCEPT = [
  MANIFEST_TYPE, INDEX_TYPE,
  "application/vnd.docker.distribution.manifest.v2+json", "application/vnd.docker.distribution.manifest.list.v2+json",
].join(", ");
const TIMEOUT = 30 * 60 * 1000;
const PAGES = 100;

/** A registry login. Its values are private fields, so logging or serializing it shows nothing. */
export class RegistryCredentials {
  readonly #username: string;
  readonly #token: string;

  constructor(username: string, token: string) {
    this.#username = username;
    this.#token = token;
  }

  basic(): string {
    return `Basic ${Buffer.from(`${this.#username}:${this.#token}`).toString("base64")}`;
  }

  toString(): string {
    return "[redacted]";
  }

  toJSON(): string {
    return "[redacted]";
  }
}

/** A failed registry response; the status distinguishes a refused read from other failures. */
export class RegistryError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

interface RequestOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
}

/** The operations of the OCI distribution API that publication needs, for one repository. */
export interface ContainerRepositoryClient {
  tags(): Promise<readonly string[]>;
  hasBlob(digest: string): Promise<boolean>;
  putBlob(digest: string, bytes: Uint8Array): Promise<void>;
  manifestDigest(reference: string): Promise<string | undefined>;
  /** The bytes of a manifest, which verification needs to check the attestation of an image. */
  manifest?(digest: string): Promise<Uint8Array>;
  putManifest(reference: string, mediaType: string, bytes: Uint8Array): Promise<void>;
}

/**
 * Talks to one repository of one registry over HTTPS. Credentials go only to the registry origin and to the HTTPS token
 * realm it names, redirects are refused, nothing is retried, and errors never quote a response or a header.
 */
export class RegistryClient implements ContainerRepositoryClient {
  readonly #credentials: RegistryCredentials | undefined;
  readonly #fetch: typeof fetch;
  #authorization: string | undefined;
  private readonly origin: string;

  constructor(registry: string, private readonly repository: string, options: {
    readonly credentials?: RegistryCredentials; readonly fetch?: typeof fetch;
  } = {}) {
    this.origin = new URL(`https://${registry}`).origin;
    this.#credentials = options.credentials;
    this.#fetch = options.fetch ?? fetch;
  }

  private async send(url: URL, { method = "GET", headers = {}, body }: RequestOptions, authorization?: string): Promise<Response> {
    try {
      return await this.#fetch(url, {
        method, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT),
        headers: { ...headers, ...(authorization ? { Authorization: authorization } : {}) },
        ...(body ? { body: new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength) } : {}),
      });
    } catch {
      // The cause can quote a header value, so it is dropped.
      throw new RegistryError("The container registry request failed; read the registry's state before retrying.");
    }
  }

  private async request(path: string | URL, options: RequestOptions = {}): Promise<Response> {
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin) throw new RegistryError("The container registry pointed to another origin.");
    const response = await this.send(url, options, this.#authorization);
    if (response.status !== 401) return response;
    await response.body?.cancel();
    this.#authorization = await this.authenticate(response.headers.get("www-authenticate") ?? "");
    return this.send(url, options, this.#authorization);
  }

  private async authenticate(challenge: string): Promise<string> {
    const scheme = challenge.split(" ", 1)[0]!.toLowerCase();
    if (scheme === "basic") {
      if (!this.#credentials) throw new RegistryError("The container registry requires a login, and no credentials are set.", 401);
      return this.#credentials.basic();
    }
    const parameters = new Map([...challenge.matchAll(/([a-z_]+)="([^"]*)"/giu)].map((match) => [match[1]!.toLowerCase(), match[2]!]));
    let realm: URL | undefined;
    try { realm = new URL(parameters.get("realm") ?? ""); } catch { /* Reported below. */ }
    if (scheme !== "bearer" || !realm) throw new RegistryError("The container registry offers neither Bearer nor Basic authentication.", 401);
    if (realm.protocol !== "https:" || realm.username || realm.password) {
      throw new RegistryError("The container registry's token realm is not a plain HTTPS URL.", 401);
    }
    const service = parameters.get("service");
    if (service !== undefined) realm.searchParams.set("service", service);
    realm.searchParams.set("scope", `repository:${this.repository}:${this.#credentials ? "pull,push" : "pull"}`);
    const response = await this.send(realm, {}, this.#credentials?.basic());
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new RegistryError(`The container registry login failed with HTTP ${response.status}.`, response.status);
    }
    const body = await response.json().catch(() => null) as { token?: unknown; access_token?: unknown } | null;
    const token = body?.token ?? body?.access_token;
    if (typeof token !== "string" || !token) throw new RegistryError("The container registry login returned no token.", 401);
    return `Bearer ${token}`;
  }

  private async expect(response: Response, status: number, operation: string): Promise<void> {
    await response.body?.cancel();
    if (response.status !== status) {
      throw new RegistryError(`The container registry ${operation} failed with HTTP ${response.status}.`, response.status);
    }
  }

  private async exists(path: string, headers: Readonly<Record<string, string>>, operation: string): Promise<Response | undefined> {
    const response = await this.request(path, { method: "HEAD", headers });
    if (response.status === 404) return undefined;
    await this.expect(response, 200, operation);
    return response;
  }

  async tags(): Promise<readonly string[]> {
    const tags: string[] = [];
    let url: URL | undefined = new URL(`/v2/${this.repository}/tags/list?n=1000`, this.origin);
    for (let page = 0; url; page++) {
      if (page === PAGES) throw new RegistryError("The container registry tag listing has too many pages.");
      const response = await this.request(url);
      if (response.status === 404 && page === 0) {
        await response.body?.cancel();
        return tags;
      }
      if (response.status !== 200) await this.expect(response, 200, "tag listing");
      const body = await response.json().catch(() => null) as { tags?: unknown } | null;
      if (!body || (body.tags !== null && !Array.isArray(body.tags))) {
        throw new RegistryError("The container registry returned an invalid tag listing.");
      }
      tags.push(...((body.tags ?? []) as unknown[]).filter((tag): tag is string => typeof tag === "string"));
      // `rel` may follow other parameters of the same link.
      const next = [...(response.headers.get("link") ?? "").matchAll(/<([^>]*)>((?:\s*;\s*[^;,=\s]+(?:=(?:"[^"]*"|[^;,]*))?)*)/gu)]
        .find(([, , parameters]) => /;\s*rel=(?:"(?:[^"]* )?next(?: [^"]*)?"|next(?![^;\s]))/u.test(parameters!))?.[1];
      url = next === undefined ? undefined : new URL(next, url);
    }
    return tags;
  }

  async hasBlob(digest: string): Promise<boolean> {
    return await this.exists(`/v2/${this.repository}/blobs/${digest}`, {}, "blob lookup") !== undefined;
  }

  async putBlob(digest: string, bytes: Uint8Array): Promise<void> {
    const started = await this.request(`/v2/${this.repository}/blobs/uploads/`, { method: "POST" });
    await this.expect(started, 202, "upload start");
    const location = started.headers.get("location");
    if (!location) throw new RegistryError("The container registry returned no upload location.");
    const upload = new URL(location, this.origin);
    upload.searchParams.append("digest", digest);
    await this.expect(await this.request(upload, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: bytes }), 201, "blob upload");
    if (!await this.hasBlob(digest)) throw new RegistryError("The container registry doesn't hold an uploaded blob.");
  }

  async manifestDigest(reference: string): Promise<string | undefined> {
    const response = await this.exists(`/v2/${this.repository}/manifests/${reference}`, { Accept: MANIFEST_ACCEPT }, "manifest lookup");
    if (!response) return undefined;
    const digest = response.headers.get("docker-content-digest");
    if (!digest) throw new RegistryError("The container registry reported no manifest digest.");
    return digest;
  }

  async manifest(digest: string): Promise<Uint8Array> {
    const response = await this.request(`/v2/${this.repository}/manifests/${digest}`, { headers: { Accept: MANIFEST_ACCEPT } });
    if (response.status !== 200) await this.expect(response, 200, "manifest download");
    return new Uint8Array(await response.arrayBuffer());
  }

  async putManifest(reference: string, mediaType: string, bytes: Uint8Array): Promise<void> {
    const response = await this.request(`/v2/${this.repository}/manifests/${reference}`, {
      method: "PUT", headers: { "Content-Type": mediaType }, body: bytes,
    });
    await this.expect(response, 201, "manifest upload");
    const reported = response.headers.get("docker-content-digest");
    if (reported && reported !== digestOf(bytes)) throw new RegistryError("The container registry stored a different manifest.");
  }
}
