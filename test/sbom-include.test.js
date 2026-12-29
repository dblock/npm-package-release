import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import test from "node:test";
import { command } from "../dist/command.js";
import { withoutCredentials } from "../dist/credentials.js";
import { filePattern } from "../dist/globs.js";
import { NpmPackage, ReleaseWorkflow, SemanticReleaseWorkflow } from "../dist/index.js";
import { generateSbom } from "../dist/sbom-generator.js";
import { readIncluded } from "../dist/sbom-include.js";

const unix = { skip: process.platform === "win32" };
const cdx = (fields = {}) => ({ bomFormat: "CycloneDX", specVersion: "1.6", components: [{ type: "library", name: "musl", version: "1.2.5" }], ...fields });
const component = (name, more = {}) => ({ type: "library", name, "bom-ref": name, ...more });

async function directory(t, files = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "npr-include-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const write = async (path, value) => {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), typeof value === "string" ? value : JSON.stringify(value));
  };
  for (const [path, value] of Object.entries(files)) await write(path, value);
  return { cwd, write };
}

/** What npr takes from one file. */
async function include(t, value) {
  const { cwd } = await directory(t, { "portal.cdx.json": value });
  return (await readIncluded(cwd, ["portal.cdx.json"]))[0];
}
const refuses = (t, value, reason) => assert.rejects(include(t, value), { message: `Cannot include portal.cdx.json in the generated SBOM: ${reason}.` });

test("user names and passwords are removed from URLs", () => {
  for (const [url, expected] of [
    ["https://token@host/x", "https://host/x"],
    ["https://user:pa%2Fss@host/a.tgz", "https://host/a.tgz"],
    ["https://user:pa%23ss@host/a.tgz", "https://host/a.tgz"],
    ["https://user:pa%3Fss@host/a.tgz", "https://host/a.tgz"],
    ["https://user:p%40secret@host/a.tgz", "https://host/a.tgz"],
    ["https://user:p%40a%2Fb@host/x", "https://host/x"],
    ["https:\\/\\/user:secret@host\\/x", "https:\\/\\/host\\/x"],
    ["https:///user:secret@host/x", "https:///host/x"],
    ["https://a.example,https://user:secret@host/x", "https://a.example,https://host/x"],
    ["https://host%3Fq=a@b/c", "https://b/c"],
    ["https://user:pw@host:8080/@scope/a", "https://host:8080/@scope/a"],
    ["http://user:pw@[::1]:80/@scope/a", "http://[::1]:80/@scope/a"],
    ["git+ssh://git:secret@github.com/a/b.git#1", "git+ssh://github.com/a/b.git#1"],
    ["https://git@github.com/a/b.git", "https://github.com/a/b.git"],
    ["pkg:npm/a@1?download_url=https://user:pa%2Fss@host/a", "pkg:npm/a@1?download_url=https://host/a"],
    ["pkg:npm/a@1?download_url=https://user:se&cret@host/a", "pkg:npm/a@1?download_url=https://host/a"],
    ["pkg:npm/a@1?download_url=https://user:secret%40host/a", "pkg:npm/a@1?download_url=https://host/a"],
    ["pkg:npm/a@1?download_url=https%3A%2F%2Fu%3Ap%252Fw%40host%2Fa", "pkg:npm/a@1?download_url=https%3A%2F%2Fhost%2Fa"],
    ["pkg:npm/a@1?download_url=https%3A%2F%2Fu%3Ap%2540w%2523%40host%3A8080%2Fa%40b", "pkg:npm/a@1?download_url=https%3A%2F%2Fhost%3A8080%2Fa%40b"],
    [
      "pkg:generic/a@1?download_url=https://host/a&vcs_url=git%2Bhttps%3A%2F%2Fuser%3Asecret%40host%2Fb&repository_url=https://user:secret@host",
      "pkg:generic/a@1?download_url=https://host/a&vcs_url=git%2Bhttps%3A%2F%2Fhost%2Fb&repository_url=https://host",
    ],
    ["From https://user:se&cret@host/a and https://other/@scope/b, by me@example.com", "From https://host/a and https://other/@scope/b, by me@example.com"],
  ]) assert.equal(withoutCredentials(url), expected);
});

test("text and URLs without a user name or password stay the same", () => {
  for (const text of [
    "", "musl", "me@example.com", "@scope/a@1.0.0", "https://host/a?b=c@d#e@f", "https://host:8080/@scope/a", "http://[::1]:80/@scope/a", "file:///C:/a@b",
    "git+ssh://git@github.com/a/b.git#1", "pkg:npm/a@1?vcs_url=git%2Bssh%3A%2F%2Fgit%40github.com%2Fa%2Fb.git", "https://a.example|https://b.example/@scope/a",
    "pkg:npm/%40scope/a@1.0.0", "pkg:npm/a@1?download_url=https://host&by=me@host",
    "pkg:npm/a@1?download_url=https%3A%2F%2Fcdn.example%3Fpkg%3Dleft%40pad.example", "pkg:npm/a@1?download_url=https%3A%2F%2Fhost%3Fx=@evil.example",
    "pkg:npm/a@1?download_url=https%3A%2F%2Fhost%2F%40scope%2Fa",
  ]) assert.equal(withoutCredentials(text), text);
});

test("the time to remove credentials grows with the length of the text only", { timeout: 20_000 }, () => {
  for (const [url, expected] of [
    ["https://u:p@example.com/a,", "https://example.com/a,"], ["https://example.com/a,", "https://example.com/a,"], ["https://h:x/", "https://h:x/"],
    ["ssh://git@example.com/a,", "ssh://git@example.com/a,"],
  ]) assert.ok(withoutCredentials(url.repeat(200_000)) === expected.repeat(200_000), url);
});

test("a URL whose password cannot be told from a path is refused, without showing it", async (t) => {
  for (const url of [
    "https://user:pa/ss@host", "https://user:pa/ss@host/x", "https://user:pa#ss@host/x", "https://user:1a?ss@host/x", "https://user:secret%40host/a",
    "https://user:/secret@host/x", "https://user:?secret@host/x", "https://user%3Asecret%40host/x", "https://proxy/?u=https://token%40host/x",
    "https://user:pa\"ss@host/x", '{"homepage":"https://a.example","email":"me@example.com"}', "(https://a.example),me@example.com",
    "pkg:npm/a@1?download_url=https%3A%2F%2Fuser%3Apa%2Fss%40host%2Fx",
  ]) {
    assert.throws(() => withoutCredentials(url), url);
    for (const fields of [{ purl: url }, { externalReferences: [{ type: "website", url }] }, { components: [component("b", { description: url })] }]) {
      await refuses(t, cdx({ components: [component("a", fields)] }), 'the component "a" has a URL that can have a password, which would be published. ' +
        "Percent-encode the characters / ? # @ in the password, or remove it");
    }
    await refuses(t, cdx({ components: [component(url)] }), "the component a URL that can have a password has a URL that can have a password, which would be published. " +
      "Percent-encode the characters / ? # @ in the password, or remove it");
    await refuses(t, cdx({ dependencies: [{ ref: url }] }), "its dependencies name a URL that can have a password, which is none of its components");
    await refuses(t, cdx({ [url]: ["a"] }), "it has a URL that can have a password, and npr includes only components and their dependencies");
  }
  await refuses(t, cdx({ dependencies: [{ ref: "https://user:secret@host/a" }] }), 'its dependencies name "https://host/a", which is none of its components');
});

test("credentials are removed everywhere in a component, and its dependencies still match", async (t) => {
  const url = "https://user:p%2Fw@host/a.tgz";
  const { components, dependencies } = await include(t, cdx({
    components: [component("a", { "bom-ref": url, purl: `pkg:npm/a@1?download_url=${url}`, properties: [{ name: "from", value: url }], components: [component("b", { description: url })] })],
    dependencies: [{ ref: url, dependsOn: ["b"] }],
  }));
  assert.deepEqual(components, [{
    type: "library", name: "a", "bom-ref": "portal.cdx.json#https://host/a.tgz", purl: "pkg:npm/a@1?download_url=https://host/a.tgz",
    properties: [{ name: "from", value: "https://host/a.tgz" }], components: [{ type: "library", name: "b", "bom-ref": "portal.cdx.json#b", description: "https://host/a.tgz" }],
  }]);
  assert.deepEqual(dependencies, [{ ref: "portal.cdx.json#https://host/a.tgz", dependsOn: ["portal.cdx.json#b"] }]);
});

test("a file adds its components and dependencies, and nothing that changes with each run", async (t) => {
  assert.deepEqual(await include(t, cdx()), {
    uses: ["portal.cdx.json#/components/0"], dependencies: [],
    components: [{ "bom-ref": "portal.cdx.json#/components/0", type: "library", name: "musl", version: "1.2.5" }],
  });
  const file = (time) => cdx({
    $schema: "http://cyclonedx.org/schema/bom-1.5.schema.json", specVersion: "1.5", version: time, serialNumber: `urn:uuid:${time}`, services: [], compositions: null,
    metadata: { timestamp: time, tools: [{ name: `scan-${time}` }], component: { type: "application", name: "portal", "bom-ref": "portal@0.0.0" } },
    annotations: [{ text: String(time) }],
    components: [component("ms", { evidence: { occurrences: [{ location: `/tmp/${time}` }] }, signature: { value: String(time) }, author: null })],
    dependencies: [{ ref: "portal@0.0.0", dependsOn: ["ms"] }, { ref: "portal@0.0.0", dependsOn: ["ms"] }, { ref: "ms" }],
  });
  const first = await include(t, file(1));
  assert.deepEqual(await include(t, file(2)), first);
  // The document says that the others belong to its main component.
  assert.deepEqual(first, {
    uses: ["portal.cdx.json#portal@0.0.0"],
    components: [
      { "bom-ref": "portal.cdx.json#portal@0.0.0", type: "application", name: "portal" }, { "bom-ref": "portal.cdx.json#ms", type: "library", name: "ms" },
    ],
    dependencies: [{ ref: "portal.cdx.json#portal@0.0.0", dependsOn: ["portal.cdx.json#ms"] }, { ref: "portal.cdx.json#ms", dependsOn: [] }],
  });
});

test("a file that npr cannot include completely is refused", async (t) => {
  const version = (shown) => `it must be CycloneDX JSON of a version from 1.4 to 1.6, and its specVersion is ${shown}`;
  for (const [value, reason] of [
    ["{ secret", "it is not JSON"], ["[]", version("missing")], [{ spdxVersion: "SPDX-2.3" }, version("missing")],
    [cdx({ specVersion: "1.7" }), version('"1.7"')], [cdx({ specVersion: 1.6 }), version("1.6")],
    ...["services", "vulnerabilities", "compositions", "externalReferences", "anything"].map((name) =>
      [cdx({ [name]: [{}] }), `it has "${name}", and npr includes only components and their dependencies`]),
    [cdx({ components: [] }), "it lists no components"], [cdx({ components: {} }), "its components are not a list"],
    [cdx({ components: [{ name: "a" }] }), "it has a component without a type or name"], [cdx({ components: ["a"] }), "it has a component without a type or name"],
    [cdx({ components: [component("a", { components: [{ type: "library" }] })] }), "it has a component without a type or name"],
    [cdx({ components: [component("a", { type: "gem" })] }), 'the component "a" has the type "gem", which CycloneDX does not have'],
    [cdx({ components: [component("a", { version: 1 })] }), 'the component "a" has the version 1, which must be text'],
    [cdx({ components: [component("a", { "bom-ref": 1 })] }), "it has the bom-ref 1, which must be text"],
    [cdx({ components: [component("a"), component("b", { "bom-ref": "a" })] }), 'two of its components have the bom-ref "a"'],
    [cdx({ components: [component("a", { cryptoProperties: { assetType: "algorithm" } })] }), "it lists cryptographic assets, which npr does not include"],
    [cdx({ dependencies: [{ ref: "a", provides: ["b"] }] }), "it lists cryptographic assets, which npr does not include"],
    [cdx({ components: [component("a", { modelCard: { modelParameters: { datasets: [{ ref: "b" }] } } })] }), 'it has a component that refers to "b", and npr includes only references in dependencies'],
    [cdx({ components: [component("a", { licenses: [{ expression: "MIT" }, { license: { id: "MIT" } }] })] }), "it has a component with a license expression and other licenses; join them in one expression"],
    [cdx({ components: [component("a")], dependencies: [{ ref: "a", dependsOn: ["b"] }] }), 'its dependencies name "b", which is none of its components'],
    [cdx({ dependencies: [{}] }), "its dependencies name nothing, which is none of its components"],
  ]) await refuses(t, value, reason);
  const { cwd } = await directory(t, { "large.json": "" });
  await truncate(join(cwd, "large.json"), 16 * 1024 * 1024 + 1);
  await assert.rejects(readIncluded(cwd, ["large.json"]), { message: "Cannot include large.json in the generated SBOM: it is larger than 16 MiB." });
});

test("copies of a package are one component, and a private package has no package URL", async (t) => {
  const isPrivate = { name: "cdx:npm:package:private", value: "true" };
  const path = (value) => ({ name: "cdx:npm:package:path", value });
  const { components } = await include(t, cdx({ components: [
    component("ms", { purl: "pkg:npm/ms", scope: "optional", properties: [path("a")] }), component("ms", { purl: "pkg:npm/ms", properties: [path("b")], description: "Time." }),
    component("tool", { purl: "pkg:npm/tool", properties: [isPrivate] }),
    component("fetched", { purl: "pkg:npm/fetched?vcs_url=git%2Bhttps%3A%2F%2Fhost%2Fa", properties: [isPrivate] }),
  ] }));
  assert.deepEqual(components, [
    { type: "library", name: "ms", "bom-ref": "portal.cdx.json#ms", purl: "pkg:npm/ms", scope: "required", properties: [path("a"), path("b")], description: "Time." },
    { type: "library", name: "tool", "bom-ref": "portal.cdx.json#tool", properties: [isPrivate] },
    { type: "library", name: "fetched", "bom-ref": "portal.cdx.json#fetched", purl: "pkg:npm/fetched?vcs_url=git%2Bhttps%3A%2F%2Fhost%2Fa", properties: [isPrivate] },
  ]);
  await refuses(t, cdx({ components: [component("tool"), component("tool", { properties: [isPrivate] })] }),
    'it lists "tool" both as a private package and as a public one; rename the private package');
});

const names = async (cwd, patterns, exclude) => (await readIncluded(cwd, patterns, exclude)).map(({ uses }) => uses[0].split("#")[0]);

test("globs select files on disk", async (t) => {
  const { cwd } = await directory(t, Object.fromEntries([
    "build/one.json", "build/two.json", "build/Three.JSON", "build/.hidden.json", "build/deep/er/four.json", "[id].json", "i.json", "!bang.json",
    "node_modules/dep/dep.json", ".git/inside.json", "artifacts/retained.json",
  ].map((path) => [path, cdx()])));
  for (const [patterns, expected] of [
    [["build/one.json"], ["one.json"]],
    // A file that matches twice counts once, and the order does not depend on the list.
    [["build/two.json", "build/*.json"], [".hidden.json", "one.json", "two.json"]],
    [["build/**/*.json"], [".hidden.json", "four.json", "one.json", "two.json"]],
    [["build/{one,two}.json"], ["one.json", "two.json"]], [["build/[!a-n]*.json"], [".hidden.json", "one.json", "two.json"]], [["build/tw?.json"], ["two.json"]],
    // The name of a file can have the characters of a glob.
    [["[id].json"], ["[id].json", "i.json"]], [["!bang.json"], ["!bang.json"]],
    [["**/dep.json", "node_modules/dep/*.json"], ["dep.json"]],
  ]) assert.deepEqual(await names(cwd, patterns, join(cwd, "artifacts")), expected, patterns.join(" "));
  for (const pattern of ["build/none.json", "build/ONE.json", "build", "**/dep.json", "**/inside.json", "**/retained.json", "build/+(one).json"]) {
    await assert.rejects(names(cwd, ["build/one.json", pattern], join(cwd, "artifacts")), {
      message: `sbom include ${pattern} matches no file. The project must build it before the SBOM is generated.`,
    });
  }
});

test("a symbolic link and files with names that conflict are refused", unix, async (t) => {
  const { cwd, write } = await directory(t, { "a/portal.json": cdx(), "b/portal.json": cdx(), "a/one#two.json": cdx() });
  await assert.rejects(readIncluded(cwd, ["*/portal.json"]), { message: "sbom include selects two files with the name portal.json; rename one." });
  await assert.rejects(readIncluded(cwd, ["a/one*.json"]), { message: "The file name of the sbom include a/one#two.json must not have a #; rename it." });
  await symlink("portal.json", join(cwd, "a", "link.json"));
  await symlink("a", join(cwd, "linked"));
  await assert.rejects(readIncluded(cwd, ["a/l*.json"]), { message: "sbom include a/link.json must be a regular file, not a symbolic link." });
  await assert.rejects(readIncluded(cwd, ["linked/portal.json"]), { message: "sbom include directory linked must not be a symbolic link." });
  // A link to a directory is not followed.
  await write("c/other.json", cdx());
  assert.deepEqual(await names(cwd, ["**/other.json"]), ["other.json"]);
});

test("include is a list of distinct files or globs inside the repository", () => {
  const outside = (pattern) => `sbom include ${pattern} must be a file or glob inside the repository, with / separators, outside .git and without . or .. segments.`;
  for (const Workflow of [ReleaseWorkflow, SemanticReleaseWorkflow]) {
    const list = ["build/*.json"];
    const { sbom } = new Workflow({ sbom: { generate: "cyclonedx", include: list } }).config;
    list.push("other.json");
    assert.deepEqual(sbom, { generate: "cyclonedx", include: ["build/*.json"] });
    assert.ok(Object.isFrozen(sbom) && Object.isFrozen(sbom.include));
    for (const [include, message] of [
      [[], "sbom include must be a nonempty list of files or globs."], ["a.json", "sbom include must be a nonempty list of files or globs."],
      [null, "sbom include must be a nonempty list of files or globs."], [["a.json", "a.json"], "sbom include must be a list of distinct files or globs."],
      [[1], "sbom include must be a file or glob, not 1."], [[""], 'sbom include must be a file or glob, not "".'],
      ...["/a.json", "../a.json", "a/../b.json", "./a.json", "a\\b.json", "C:/a.json", ".git/a.json", "{..,a}/b.json", "a//b.json"].map((pattern) => [[pattern], outside(pattern)]),
      [["a[b.json"], "sbom include a[b.json has a [ that is not closed."], [["a{b,c.json"], "sbom include a{b,c.json has a { that is not closed."],
      [["a**/b.json"], "sbom include a**/b.json has a ** that is not a whole path segment."],
    ]) assert.throws(() => new Workflow({ sbom: { generate: "cyclonedx", include } }), { message }, JSON.stringify(include));
  }
  assert.equal(filePattern("a]b}.json", "File").matches("a]b}.json"), true);
});

test("the generated SBOM has the included components, and is the same each time", async (t) => {
  const manifest = { name: "widget", version: "1.0.0" };
  const { cwd, write } = await directory(t, {
    "package.json": manifest, "package-lock.json": { ...manifest, lockfileVersion: 3, requires: true, packages: { "": manifest } },
    "build/b.cdx.json": cdx({ serialNumber: "one" }), "build/a.cdx.json": cdx({ components: [component("ms")], dependencies: [{ ref: "ms" }] }),
  });
  const generate = (more = {}) => generateSbom({
    cwd, project: new NpmPackage(cwd, command), run: (program, args, options) => command(program, args, { cwd, ...options }), env: {}, epoch: "1700000000", ...more,
  });
  const { bytes } = await generate({ include: ["build/*.cdx.json"] });
  const document = JSON.parse(bytes);
  assert.equal(document.specVersion, "1.6");
  assert.equal(document.$schema, "http://cyclonedx.org/schema/bom-1.6.schema.json");
  assert.deepEqual(document.components.map((entry) => entry["bom-ref"]), ["a.cdx.json#ms", "b.cdx.json#/components/0"]);
  assert.deepEqual(document.dependencies, [
    { ref: "widget@1.0.0", dependsOn: ["a.cdx.json#ms", "b.cdx.json#/components/0"] }, { ref: "a.cdx.json#ms", dependsOn: [] },
  ]);
  await write("build/b.cdx.json", cdx({ serialNumber: "two" }));
  assert.deepEqual((await generate({ include: ["build/b.cdx.json", "build/a.cdx.json"] })).bytes, bytes);
  assert.equal(JSON.parse((await generate()).bytes).specVersion, "1.5");
});
