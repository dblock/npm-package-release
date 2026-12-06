import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { checkCli } from "../helpers/cli.js";
import { releaseFixture } from "../helpers/release-fixture.js";
import { checkActions } from "../helpers/actions.js";
import { command } from "../../dist/command.js";
import { checkComposition, checkDefaultChangelog } from "../helpers/composition.js";
import { checkGeneratedChangelog, checkSemanticRelease } from "../helpers/semantic.js";
import { checkSelfRelease } from "../helpers/self-release.js";
import { checkLifecycle } from "../helpers/lifecycle.js";
import { checkMarkdownSection, checkMarkdownSubstitutions } from "../helpers/markdown.js";
import { checkRecursiveCopying, checkGitMetadataCopying, checkGlobCopying } from "../helpers/testing.js";
import { checkChromeWebStore } from "../helpers/chrome.js";

test("the actual tarball installs with strict engines and exposes its API and CLI", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "npm-package-release-consumer-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const env = { ...process.env };
  delete env.npm_config_call;
  delete env.npm_config_package;
  assert.ok(env.npm_execpath, "Run this check through npm run test:package.");

  function npm(args, cwd) {
    return spawnSync(process.execPath, [env.npm_execpath, ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
  }

  let archive = process.env.PACKAGE_ARCHIVE?.trim();
  if (archive) {
    archive = isAbsolute(archive) ? archive : resolve(root, archive);
  } else {
    const packed = npm(["pack", "--json", "--pack-destination", directory], root);
    assert.equal(packed.status, 0, packed.stderr || packed.error?.message);
    const output = JSON.parse(packed.stdout);
    const packages = Array.isArray(output) ? output : Object.values(output);
    assert.equal(packages.length, 1);
    const metadata = packages[0];
    assert.equal(typeof metadata.filename, "string");
    archive = join(directory, metadata.filename);
  }
  const listing = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
  assert.equal(listing.status, 0, listing.stderr);
  const digest = () => readFile(archive).then((bytes) => createHash("sha512").update(bytes).digest("hex"));
  const originalDigest = await digest();
  const files = listing.stdout.trim().split(/\r?\n/u);
  for (const file of [
    "package/dist/index.js",
    "package/dist/index.d.ts",
    "package/dist/lifecycle.js",
    "package/dist/lifecycle.d.ts",
    "package/dist/testing.js",
    "package/dist/testing.d.ts",
    "package/docs/hooks.md",
    "package/docs/testing.md",
    "package/examples/lifecycle-hooks/release.test.js",
    "package/bin/npr.js",
    "package/README.md",
    "package/LICENSE",
    "package/DESIGN.md",
    "package/UPGRADING.md",
  ]) {
    assert.ok(files.includes(file), `Missing packed file: ${file}`);
  }
  assert.ok(!files.some((file) => /^package\/(?:node_modules|test|coverage|\.github)\//u.test(file)));

  const consumer = join(directory, "consumer");
  await mkdir(consumer);
  await writeFile(join(consumer, "package.json"), JSON.stringify({ private: true, type: "module" }));
  const installed = npm(["install", "--engine-strict", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false", archive], consumer);
  assert.equal(installed.status, 0, installed.stderr || installed.error?.message);
  const imported = spawnSync(process.execPath, [
    "--input-type=module",
    "--eval",
    'import { version } from "npm-package-release"; process.stdout.write(version);',
  ], { cwd: consumer, encoding: "utf8" });
  assert.equal(imported.status, 0, imported.stderr);
  assert.match(imported.stdout, /^\d+\.\d+\.\d+$/u);
  checkCli((args) => npm(["exec", "--silent", "--offline", "--", "npr", ...args], consumer));
  const installedApi = await import(pathToFileURL(join(consumer, "node_modules/npm-package-release/dist/index.js")).href);
  const installedTestingApi = await import(pathToFileURL(join(consumer, "node_modules/npm-package-release/dist/testing.js")).href);
  await checkRecursiveCopying(t, installedTestingApi);
  await checkGitMetadataCopying(t, installedTestingApi);
  await checkGlobCopying(t, installedTestingApi);
  await command(process.execPath, [
    "--test", join(consumer, "node_modules/npm-package-release/examples/lifecycle-hooks/release.test.js"),
  ], { cwd: consumer });
  await checkComposition(t, installedApi);
  await checkDefaultChangelog(t, installedApi);
  await checkLifecycle(t, installedApi);
  await checkMarkdownSection(t, installedApi);
  await checkMarkdownSubstitutions(t, installedApi);
  await checkSemanticRelease(t, installedApi);
  await checkGeneratedChangelog(t, installedApi);
  await checkSelfRelease(t, join(consumer, "node_modules/npm-package-release"));
  await checkChromeWebStore(t, installedApi, installedTestingApi);
  const typed = join(consumer, "consumer.ts");
  await writeFile(typed, `
import { Workflow, InitializeRelease, PrepareRelease, PublishArtifact, LocalExecutionProvider, ReleaseWorkflow, prepare, release, SemanticReleaseWorkflow, AnalyzeSemanticRelease, InitializeSemanticRelease, KeepAChangelog, IntrideaChangelog, HookValidator, LifecycleHooks, MarkdownSection, GeneratedChangelog, ZipArchive, GitHubAction, ChromeWebStore, EnvironmentAccessToken } from "npm-package-release";
import type { Step, ReleaseOptions, PreparedRelease, ExecutionContext, LifecycleHook, LifecycleContext } from "npm-package-release";
import { ReleaseTestProject, TestPublisher, TestReleaseHost } from "npm-package-release/testing";
export async function commitContract(repository: import("npm-package-release").ReleaseRepository, tree: string) {
  await repository.commitRelease("0.1.2", tree);
  await repository.commitNext("0.1.3", tree);
  await repository.commit("Project change", tree);
  // @ts-expect-error Release commits require a prepared tree.
  await repository.commitRelease("0.1.2");
  // @ts-expect-error Next-development versions must be strings.
  await repository.commitNext(123, tree);
}
export async function testProjectContracts() {
  const project = await ReleaseTestProject.create();
  new ReleaseWorkflow(project.services);
  await project.copyFiles(".");
  await project.copyFiles(".", []);
  await project.copyFiles(".", "**/*.{js,md}");
  await project.copyFiles(".", "README.md");
  await project.copyFiles(".", ["README.md"]);
  await project.dispose();
  // @ts-expect-error File selections must be glob strings or arrays.
  await project.copyFiles(".", 123);
  // @ts-expect-error Omit the list for recursion rather than passing null.
  await project.copyFiles(".", null);
  new TestPublisher(".");
  new TestReleaseHost(".");
}
class Inspect implements Step<PreparedRelease, PreparedRelease> {
  readonly id = "inspect";
  async run(input: PreparedRelease, execution?: ExecutionContext) {
    execution?.release?.manifestVersion satisfies string | undefined;
    return input;
  }
}
const flow = Workflow.start<ReleaseOptions>({}, new LocalExecutionProvider({}))
  .then(new InitializeRelease({ changelog: null }))
  .then(new PrepareRelease()).then(new Inspect());
export async function run(options: ReleaseOptions) { return flow.run(options); }
export async function staged(options: ReleaseOptions) {
  const workflow = new ReleaseWorkflow({ changelog: null });
  const built = await prepare(workflow, options);
  built.state.artifacts[0].integrity satisfies string;
  return release(workflow, { ...options, env: built.runtime.env });
}
export const semantic = new SemanticReleaseWorkflow({ development: null });
export function generated(decision: import("npm-package-release").SemanticDecision) {
  const changelog: import("npm-package-release").Changelog = new GeneratedChangelog(decision, "docs/HISTORY.md");
  // @ts-expect-error Generated changelog paths must be strings.
  new GeneratedChangelog(decision, 123);
  return changelog;
}
new ReleaseWorkflow({ changelog: new KeepAChangelog("docs/HISTORY.md"), validator: new HookValidator() });
new ReleaseWorkflow({ changelog: new IntrideaChangelog() });
new KeepAChangelog("CHANGELOG.md", { placeholder: "* Contribute.", sections: ["Added", "Fixed"] });
new IntrideaChangelog("CHANGELOG.md", { placeholder: "* Contribute." });
new MarkdownSection("README.md", "## Stable").replace("New.", { cwd: "." });
new MarkdownSection("README.md", "## Stable").replace("Old.", "New.");
new MarkdownSection("README.md", "## Stable").replace(/version (\\S+)/gu, "release $1", { cwd: "." });
// @ts-expect-error Markdown section bodies must be strings.
new MarkdownSection("README.md", "## Stable").replace(123);
// @ts-expect-error A regular expression requires replacement text.
new MarkdownSection("README.md", "## Stable").replace(/Old/u);
// @ts-expect-error Substitution text must be a string.
new MarkdownSection("README.md", "## Stable").replace(/Old/u, () => "New.");
// @ts-expect-error Template sections require an array.
new KeepAChangelog("CHANGELOG.md", { sections: "Added" });
class CheckBuild implements LifecycleHook<"build", "after"> {
  readonly id = "check-build";
  async run({ output }: LifecycleContext<"build", "after">) {
    output.state.artifacts[0].integrity satisfies string;
  }
}
const hooks = new LifecycleHooks().after("build", new CheckBuild());
new ReleaseWorkflow({ hooks });
new SemanticReleaseWorkflow({ hooks });
export function hookPayloads(beforeInitialize: LifecycleContext<"initialize", "before">,
  preparation: LifecycleContext<"prepare" | "next", "before" | "after">,
  afterBuild: LifecycleContext<"build", "after">) {
  beforeInitialize.input.version satisfies string | undefined;
  preparation.context.version satisfies string;
  // @ts-expect-error Hook payloads no longer expose an ambiguous value property.
  String(afterBuild.value);
  // @ts-expect-error Preparation hooks expose context, not step output.
  String(preparation.output);
}
// @ts-expect-error Before-build hooks cannot assume an archive exists.
hooks.before("build", new CheckBuild());
// @ts-expect-error Hook stage types cannot be interchanged.
hooks.after("prepare", new CheckBuild());
// @ts-expect-error Format objects are not changelog implementations.
new ReleaseWorkflow({ changelog: { format: "intridea" } });
// @ts-expect-error Release calls require workflow instances.
release({ changelog: null });
// @ts-expect-error Hosting uses service instances rather than flags.
new ReleaseWorkflow({ github: false });
Workflow.start<ReleaseOptions>().then(new AnalyzeSemanticRelease()).then(new InitializeSemanticRelease());
// @ts-expect-error A semantic initializer needs an immutable analyzed decision.
Workflow.start<ReleaseOptions>().then(new InitializeSemanticRelease());
// @ts-expect-error Prepared releases cannot skip artifact validation.
flow.then(new PublishArtifact());
new ReleaseWorkflow({
  project: new ZipArchive({ build: ["npm", "run", "build"], directory: "build", name: "extension" }), publisher: null,
  versionReferences: { "public/manifest.json": [/"version": "(?<version>[^"]+)"/u] },
});
new ReleaseWorkflow({ project: new GitHubAction({ output: ["dist"], name: "example-action" }), publisher: null, floatingTags: ["major", "minor"] });
// @ts-expect-error Floating tags are major or minor version tags only.
new ReleaseWorkflow({ floatingTags: ["patch"] });
export async function actionBranch() { return (await ReleaseTestProject.create({ branch: "main" })).branch; }
// @ts-expect-error GitHub Action builds run an argument array without a shell.
new GitHubAction({ build: "npm run build" });
new ReleaseWorkflow({
  project: new ZipArchive({ name: "example-extension" }),
  publisher: new ChromeWebStore({ publisherId: "example-publisher", itemId: "abcdefghijklmnopabcdefghijklmnop", token: new EnvironmentAccessToken() }),
});
export async function storeStatus(store: ChromeWebStore) {
  (await store.verify({ name: "x", version: "1.0.0", artifact: { filename: "x.zip", integrity: "", shasum: "" } }, { attempts: 1, delay: 0 }, () => {})).status satisfies string;
}
// @ts-expect-error Chrome Web Store tokens come from a token source, not a configured string.
new ChromeWebStore({ publisherId: "p", itemId: "abcdefghijklmnopabcdefghijklmnop", token: "secret" });
// @ts-expect-error Releases without a registry cannot verify registry visibility.
String(new ReleaseWorkflow({ publisher: null }).prepare().then((built) => built.runtime.services.verifier.options));
`);
  await writeFile(join(consumer, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      strict: true, noEmit: true, module: "NodeNext", target: "ES2023", types: [],
    },
    files: ["consumer.ts"],
  }));
  await command(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "--project", consumer]);
  const fixture = await releaseFixture(t);
  await fixture.assertReleased(await installedApi.release(new installedApi.ReleaseWorkflow(fixture.config), fixture));
  const extension = await mkdtemp(join(tmpdir(), "npr-installed-zip-"));
  t.after(() => rm(extension, { recursive: true, force: true }));
  await mkdir(join(extension, "build"));
  await writeFile(join(extension, "build", "manifest.json"), "{}\n");
  const zipped = await new installedApi.ZipArchive({ build: [process.execPath, "-e", ""], cwd: extension,
    env: { SOURCE_DATE_EPOCH: "0" } }).pack(extension, { name: "extension", version: "1.0.0" });
  assert.equal(zipped.filename, "extension-v1.0.0.zip");
  const action = await installedTestingApi.ReleaseTestProject.create({ branch: "main" });
  t.after(() => action.dispose());
  await action.write(".gitignore", "dist\n");
  await action.write("package.json", JSON.stringify({ name: "example-action", version: "1.0.0", private: true }));
  await action.write("action.yml", "runs:\n  using: node24\n  main: dist/index.js\n");
  await action.commit();
  const built = await new installedApi.GitHubAction({
    build: [process.execPath, "-e", 'require("fs").mkdirSync("dist");require("fs").writeFileSync("dist/index.js","")'],
  }).bind({ cwd: action.cwd, run: action.run, env: action.environment }).pack(action.directory, { name: "example-action", version: "1.0.0" });
  assert.equal(built.filename, "example-action-v1.0.0.zip");
  assert.equal((await action.git("show", "-s", "--format=%P %s", built.commit)).trim(),
    `${(await action.git("rev-parse", "HEAD")).trim()} ${installedApi.buildCommitMessage("1.0.0")}`);
  await action.git("tag", "v1.0.0", built.commit);
  await action.git("push", "origin", "v1.0.0");
  assert.deepEqual(await new installedApi.Git(action.run, { branch: "main" }).floatingTags("1.0.0", built.commit, ["major", "minor"]),
    ["v1", "v1.0"]);
  assert.equal((await action.git("ls-remote", "origin", "refs/tags/v1")).split("\t")[0], built.commit);
  const { NpmPackage } = installedApi;
  const publicRegistry = new NpmPackage(consumer, (program, args, options) =>
    command(program, args, { cwd: consumer, ...options }));
  assert.equal((await publicRegistry.view("semver", "7.8.6")).version, "7.8.6");
  if (process.platform !== "win32") await checkActions(t, archive);
  assert.equal(await digest(), originalDigest);
});
