import assert from "node:assert/strict";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  HookValidator, InitializeRelease, LifecycleHooks, prepare, PrepareRelease, release, ReleaseObserver, ReleaseWorkflow,
  ValidateRelease, Workflow,
} from "../dist/index.js";
import { Git } from "../dist/git.js";
import { releaseFixture } from "./helpers/release-fixture.js";

const read = (fixture, path) => readFile(join(fixture.cwd, path), "utf8");
const status = async (fixture) => (await fixture.git("status", "--porcelain")).split("\n").filter(Boolean).sort();
const failing = async () => { throw new Error("Boom."); };

async function contents(fixture) {
  return Promise.all(["package.json", "package-lock.json", "CHANGELOG.md", "index.js"].map((path) => read(fixture, path)));
}

test("a failed validation restores the release files and lists other changes", async (t) => {
  const fixture = await releaseFixture(t);
  const before = await contents(fixture);
  const head = await fixture.commit();
  const logs = [];
  const workflow = new ReleaseWorkflow({
    ...fixture.config,
    prepare: async ({ cwd }) => {
      await writeFile(join(cwd, "index.js"), "export const message = 1;\n");
      await writeFile(join(cwd, "generated.txt"), "new\n");
    },
    validator: new HookValidator({
      validate: async ({ cwd }) => {
        await writeFile(join(cwd, "test.js"), "// changed by validation\n");
        await failing();
      },
    }),
  });
  await assert.rejects(release(workflow, { ...fixture, log: (line) => logs.push(line) }), /^Error: Boom\.$/u);
  assert.deepEqual(await contents(fixture), before);
  assert.equal(await fixture.commit(), head);
  assert.deepEqual(await status(fixture), [" M test.js", "?? generated.txt"]);
  assert.equal(await read(fixture, "generated.txt"), "new\n");
  assert.deepEqual(logs.filter((line) => line.includes("Restored")), [
    '[npr] Restored the release files. These other changes are left in the checkout:\n   M "test.js"\n  ?? "generated.txt"',
  ]);
});

test("a failure anywhere before the release commit restores the release files", async (t) => {
  for (const [name, settings] of [
    ["prepare", { prepare: failing }],
    ["a hook before validate", { hooks: new LifecycleHooks().before("validate", { id: "boom", run: failing }) }],
    ["a hook after validate", { hooks: new LifecycleHooks().after("validate", { id: "boom", run: failing }) }],
    ["a hook before commit", { hooks: new LifecycleHooks().before("commit", { id: "boom", run: failing }) }],
  ]) {
    await t.test(name, async (t) => {
      const fixture = await releaseFixture(t);
      const head = await fixture.commit();
      await assert.rejects(prepare(new ReleaseWorkflow({ ...fixture.config, ...settings }), fixture), /Boom\./u);
      assert.equal(await fixture.commit(), head);
      assert.deepEqual(await status(fixture), []);
      // The same checkout releases once the problem is fixed.
      assert.equal((await release(new ReleaseWorkflow(fixture.config), fixture)).version, "0.1.0");
    });
  }
  await t.test("the commit itself", async (t) => {
    const fixture = await releaseFixture(t);
    const hook = join(fixture.cwd, ".git", "hooks", "pre-commit");
    await writeFile(hook, "#!/bin/sh\nexit 1\n");
    await chmod(hook, 0o755);
    const head = await fixture.commit();
    await assert.rejects(prepare(new ReleaseWorkflow(fixture.config), fixture));
    assert.equal(await fixture.commit(), head);
    assert.deepEqual(await status(fixture), []);
  });
});

test("a composed workflow restores the release files", async (t) => {
  const fixture = await releaseFixture(t);
  const workflow = Workflow.start(new ReleaseObserver()).then(new InitializeRelease(fixture.config))
    .then(new PrepareRelease()).then(new ValidateRelease()).then({ id: "boom", run: failing });
  await assert.rejects(workflow.run(fixture), /^Error: Boom\.$/u);
  assert.deepEqual(await status(fixture), []);
});

const repository = (fixture) => new Git((program, args) => fixture.run(program, args, { cwd: fixture.cwd }));

test("a release file changed after preparation is kept", async (t) => {
  const fixture = await releaseFixture(t);
  const git = repository(fixture);
  await git.stage(async () => {
    await writeFile(join(fixture.cwd, "index.js"), "prepared\n");
    await rm(join(fixture.cwd, "test.js"));
  });
  await writeFile(join(fixture.cwd, "index.js"), "prepared\nlater\n");
  await writeFile(join(fixture.cwd, "test.js"), "written later\n");
  assert.deepEqual(await git.restore(), ['   M "index.js"', '   M "test.js"']);
  assert.equal(await read(fixture, "index.js"), "prepared\nlater\n");
  assert.equal(await read(fixture, "test.js"), "written later\n");
});

test("restoring never deletes a new file", async (t) => {
  const fixture = await releaseFixture(t);
  await mkdir(join(fixture.cwd, "directory"));
  await writeFile(join(fixture.cwd, "directory", "file"), "tracked\n");
  await fixture.git("add", ".");
  await fixture.git("commit", "-m", "Add a directory");
  const git = repository(fixture);
  await git.stage(async () => {
    await rm(join(fixture.cwd, "directory"), { recursive: true });
    await writeFile(join(fixture.cwd, "directory"), "new\n");
    await rm(join(fixture.cwd, "index.js"));
    await mkdir(join(fixture.cwd, "index.js"));
    await writeFile(join(fixture.cwd, "index.js", "new"), "new\n");
  });
  await git.restore();
  assert.equal(await read(fixture, "directory"), "new\n");
  assert.equal(await read(fixture, "index.js/new"), "new\n");
});

test("a removed release file is put back into its remaining directory", async (t) => {
  for (const [name, leftover] of [["empty", undefined], ["holding an ignored file", "cache.log"]]) {
    await t.test(name, async (t) => {
      const fixture = await releaseFixture(t);
      await mkdir(join(fixture.cwd, "changes"));
      await writeFile(join(fixture.cwd, "changes", "one.md"), "fragment\n");
      await writeFile(join(fixture.cwd, ".gitignore"), "*.log\n");
      await fixture.git("add", ".");
      await fixture.git("commit", "-m", "Add a fragment");
      const git = repository(fixture);
      await git.stage(async () => {
        await rm(join(fixture.cwd, "changes", "one.md"));
        if (leftover) await writeFile(join(fixture.cwd, "changes", leftover), "ignored\n");
      });
      assert.deepEqual(await git.restore(), []);
      assert.equal(await read(fixture, "changes/one.md"), "fragment\n");
    });
  }
});

test("edits of an earlier release are not restored over later work", async (t) => {
  const fixture = await releaseFixture(t);
  const git = repository(fixture);
  await git.stage(async () => writeFile(join(fixture.cwd, "index.js"), "prepared\n"));
  await assert.rejects(git.stage(async () => {}), /clean checkout/u);
  assert.equal(await git.restore(), undefined);
  assert.equal(await read(fixture, "index.js"), "prepared\n");
});

test("a failure after the release commit keeps it", async (t) => {
  const fixture = await releaseFixture(t);
  const head = await fixture.commit();
  const logs = [];
  const hooks = new LifecycleHooks().after("commit", { id: "boom", run: failing });
  await assert.rejects(prepare(new ReleaseWorkflow({ ...fixture.config, hooks }), { ...fixture, log: (line) => logs.push(line) }), /Boom\./u);
  assert.notEqual(await fixture.commit(), head);
  assert.equal(JSON.parse(await read(fixture, "package.json")).version, "0.1.0");
  assert.deepEqual(await status(fixture), []);
  assert.deepEqual(logs.filter((line) => line.includes("Restor")), []);
});
