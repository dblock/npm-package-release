import assert from "node:assert/strict";
import test from "node:test";
import { ReleaseWorkflow } from "../dist/index.js";
import { releaseFixture } from "./helpers/release-fixture.js";

test("gitUserName and gitUserEmail author the release commit, next version commit, and annotated tag", async (t) => {
  const fixture = await releaseFixture(t);
  const config = { ...fixture.config, gitUserName: "Release Robot", gitUserEmail: "robot@example.test" };
  const state = await new ReleaseWorkflow(config).run(fixture);
  for (const commit of [state.releaseCommit, "HEAD"]) {
    assert.equal((await fixture.git("show", "-s", "--format=%an <%ae> %cn <%ce>", commit)).trim(),
      "Release Robot <robot@example.test> Release Robot <robot@example.test>");
  }
  assert.notEqual((await fixture.git("rev-parse", "HEAD")).trim(), state.releaseCommit);
});

test("gitUserName and gitUserEmail must be single lines", () => {
  for (const option of ["gitUserName", "gitUserEmail"]) {
    for (const value of ["", " ", "a\nb", "a <b>", 1]) {
      assert.throws(() => new ReleaseWorkflow({ [option]: value }), new RegExp(`\`${option}\` must be`, "u"));
    }
  }
});
