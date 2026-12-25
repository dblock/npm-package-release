import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import process from "node:process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { command } from "../dist/command.js";
import { auditPackage, generatedPatterns } from "../dist/audit.js";
import { ReleaseWorkflow, release } from "../dist/index.js";
import { releaseFixture } from "./helpers/release-fixture.js";

// A committed package whose `files` include ignored build output in dist/ and downloads in vendor/.
async function packed(t, edit = async () => {}, { format = "sha1", before = async () => {} } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "npr-audit-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args) => command("git", args, { cwd, env: { GIT_CONFIG_NOSYSTEM: "1" } });
  await git("init", "-q", "-b", "master", `--object-format=${format}`);
  await git("config", "user.name", "Audit Test");
  await git("config", "user.email", "audit@example.test");
  await git("config", "commit.gpgsign", "false");
  await git("config", "core.autocrlf", "false");
  await writeFile(join(cwd, "package.json"), JSON.stringify({
    name: "audit-example", version: "1.0.0", files: ["index.js", "lib/", "dist/", "vendor/"],
  }, null, 2) + "\n");
  await writeFile(join(cwd, ".gitignore"), "/dist/\n/vendor/\n");
  await writeFile(join(cwd, "index.js"), "export {};\n");
  await mkdir(join(cwd, "lib"));
  await writeFile(join(cwd, "lib", "binary.bin"), Buffer.from([0, 1, 2, 255]));
  await before(cwd);
  await git("add", ".");
  await git("commit", "-q", "-m", "Source");
  await mkdir(join(cwd, "dist"));
  await writeFile(join(cwd, "dist", "index.js"), "export const built = true;\n");
  await mkdir(join(cwd, "vendor", "tool"), { recursive: true });
  await writeFile(join(cwd, "vendor", "tool", "binary"), "downloaded\n");
  await edit(cwd);
  const output = join(cwd, "..", `${cwd.split(/[\\/]/u).at(-1)}-pack`);
  await mkdir(output);
  t.after(() => rm(output, { recursive: true, force: true }));
  await command("npm", ["pack", "--pack-destination", output, "--ignore-scripts"], { cwd });
  const archive = join(output, (await readdir(output))[0]);
  const commit = (await git("rev-parse", "HEAD")).trim();
  return {
    cwd, archive, commit, output,
    audit: (options, file = archive) => auditPackage(file, { run: (program, args) => command(program, args, { cwd }), commit, ...options }),
  };
}

test("packed files must match Git unless they are generated or downloaded", async (t) => {
  const { audit, commit } = await packed(t);
  await audit({ generated: ["dist/**"], downloads: ["vendor"] });
  // A package in a subdirectory looks its files up under that directory; download directories stay repository paths.
  await assert.rejects(audit({ generated: ["dist/**"], downloads: ["vendor"], prefix: "packages/example" }),
    /not in Git at [0-9a-f]{12}: index\.js, lib\/binary\.bin, package\.json, vendor\/tool\/binary\./u);
  await assert.rejects(audit({ generated: ["dist/**"], downloads: ["packages/example/vendor"], prefix: "packages/example" }),
    /not in Git at [0-9a-f]{12}: index\.js, lib\/binary\.bin, package\.json\./u);
  await audit({ generated: ["dist/*.js"], downloads: ["vendor/"] });
  await assert.rejects(audit({}), {
    message: `npm package files are not in Git at ${commit.slice(0, 12)}: dist/index.js, vendor/tool/binary. ` +
      'Commit source files, or list build output in generatedFiles, such as generatedFiles: ["dist/**"].',
  });
  await assert.rejects(audit({ generated: ["dist/**"] }), /not in Git at [0-9a-f]{12}: vendor\/tool\/binary\./u);
});

test("packed bytes must match the blob at the release commit", async (t) => {
  const { audit, commit } = await packed(t, async (cwd) => {
    await writeFile(join(cwd, "lib", "binary.bin"), Buffer.from([0, 1, 2, 254]));
    await writeFile(join(cwd, "index.js"), "export const changed = true;\n");
  });
  await assert.rejects(audit({ generated: ["dist/**"], downloads: ["vendor"] }), {
    message: `npm package files differ from Git at ${commit.slice(0, 12)}: index.js, lib/binary.bin. ` +
      "Commit them before the release, or list build output in generatedFiles.",
  });
  const manifest = await packed(t, async (cwd) => {
    await writeFile(join(cwd, "package.json"), JSON.stringify({
      name: "audit-example", version: "1.0.0", files: ["index.js", "lib/", "dist/", "vendor/"], description: "Changed",
    }) + "\n");
  });
  await assert.rejects(manifest.audit({ generated: ["dist/**"], downloads: ["vendor"] }), /differ from Git at [0-9a-f]{12}: package\.json\./u);
});

test("a leading ! or # in generatedFiles is an ordinary character", async (t) => {
  const { audit } = await packed(t, async (cwd) => {
    await writeFile(join(cwd, "index.js"), "export const changed = true;\n");
    await writeFile(join(cwd, "lib", "binary.bin"), "changed");
    for (const name of ["!built.js", "#built.js", "built.js"]) await writeFile(join(cwd, name), "built\n");
  }, {
    before: (cwd) => writeFile(join(cwd, "package.json"), JSON.stringify({
      name: "audit-example", version: "1.0.0", files: ["index.js", "lib/", "dist/", "?built.js", "built.js"],
    })),
  });
  const rejected = (generated, missing, differing = "index.js, lib/binary.bin") => assert.rejects(audit({ generated: ["dist/**", ...generated] }), (error) => {
    assert.equal(/not in Git at [0-9a-f]{12}: (.*?)\. Commit/u.exec(error.message)?.[1], missing, generated.join());
    assert.equal(/differ from Git at [0-9a-f]{12}: (.*?)\. Commit/u.exec(error.message)?.[1], differing, generated.join());
    return true;
  });
  await rejected([], "!built.js, #built.js, built.js");
  for (const pattern of ["!foo.js", "!lib/foo.js", "!**/foo.js", "!!index.js", "!index.js", "#foo.js"]) {
    await rejected([pattern], "!built.js, #built.js, built.js");
  }
  await rejected(["!built.js"], "#built.js, built.js");
  await rejected(["!*.js"], "#built.js, built.js");
  await rejected(["#built.js"], "!built.js, built.js");
  await rejected(["!built.js", "#*.js", "built.js", "index.js"], undefined, "lib/binary.bin");
});

test("line endings that Git converts on checkout and SHA-256 repositories still match", async (t) => {
  const converted = await packed(t, async () => {}, {
    before: async (cwd) => {
      await writeFile(join(cwd, ".gitattributes"), "*.txt text eol=crlf\n");
      await writeFile(join(cwd, "lib", "notes.txt"), "one\r\ntwo\r\n");
    },
  });
  await converted.audit({ generated: ["dist/**"], downloads: ["vendor"] });
  const sha256 = await packed(t, async () => {}, { format: "sha256" });
  assert.equal(sha256.commit.length, 64);
  await sha256.audit({ generated: ["dist/**"], downloads: ["vendor"] });
  const changed = await packed(t, async (cwd) => writeFile(join(cwd, "index.js"), "export const changed = true;\n"), { format: "sha256" });
  await assert.rejects(changed.audit({ generated: ["dist/**"], downloads: ["vendor"] }), /differ from Git at [0-9a-f]{12}: index\.js\./u);
});

test("tarballs must hold a package directory of regular files", async (t) => {
  const { audit, output } = await packed(t);
  const source = join(output, "source");
  await mkdir(join(source, "package"), { recursive: true });
  await writeFile(join(source, "other.txt"), "x\n");
  await command("tar", ["-czf", join(output, "other.tgz"), "-C", source, "other.txt"]);
  await assert.rejects(audit({}, join(output, "other.tgz")), /^Error: npm tarball has no package directory\.$/u);
  if (process.platform !== "win32") {
    await symlink("index.js", join(source, "package", "link.js"));
    await command("tar", ["-czf", join(output, "link.tgz"), "-C", source, "package"]);
    await assert.rejects(audit({}, join(output, "link.tgz")), /^Error: npm package entry link\.js must be a regular file\.$/u);
  }
});

test("generatedFiles must be relative globs with / separators", () => {
  assert.equal(generatedPatterns(undefined), undefined);
  const patterns = generatedPatterns(["dist/**", "types/*.d.ts"]);
  assert.deepEqual(patterns, ["dist/**", "types/*.d.ts"]);
  assert.ok(Object.isFrozen(patterns));
  for (const generated of ["dist/**", [""], [" "], ["/dist/**"], ["dist\\**"], ["../dist/**"], ["./dist/**"], ["dist/"], ["dist//*"], [1]]) {
    assert.throws(() => generatedPatterns(generated), /generatedFiles must be a list of relative glob patterns with \/ separators, such as dist\/\*\*\./u);
    assert.throws(() => new ReleaseWorkflow({ generatedFiles: generated }), /generatedFiles must be a list of relative glob patterns/u);
  }
});

async function buildOutputFixture(t) {
  const fixture = await releaseFixture(t, { manifest: { files: ["index.js", "test.js", "dist/"] } });
  await writeFile(join(fixture.cwd, ".gitignore"), "/dist/\n");
  await fixture.git("add", ".gitignore");
  await fixture.git("commit", "-m", "Ignore build output");
  await fixture.git("push", "origin", "master");
  await mkdir(join(fixture.cwd, "dist"));
  await writeFile(join(fixture.cwd, "dist", "built.js"), "export const built = true;\n");
  return fixture;
}

test("a release fails before tagging or publishing when the package holds files Git does not", async (t) => {
  const fixture = await buildOutputFixture(t);
  await assert.rejects(release(new ReleaseWorkflow(fixture.config), fixture),
    /npm package files are not in Git at [0-9a-f]{12}: dist\/built\.js\./u);
  assert.equal(fixture.published.length, 0);
  assert.equal((await fixture.git("tag", "--list")).trim(), "");
  const negated = await buildOutputFixture(t);
  await assert.rejects(release(new ReleaseWorkflow({ ...negated.config, generatedFiles: ["!foo.js"] }), negated),
    /npm package files are not in Git at [0-9a-f]{12}: dist\/built\.js\./u);
  assert.equal(negated.published.length, 0);
  assert.equal((await negated.git("tag", "--list")).trim(), "");
  const generated = await buildOutputFixture(t);
  await generated.assertReleased(await release(new ReleaseWorkflow({ ...generated.config, generatedFiles: ["dist/**"] }), generated));
});
