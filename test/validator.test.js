import assert from "node:assert/strict";
import test from "node:test";
import { HookValidator } from "../dist/index.js";

test("default validation runs the tests and lint without a time limit", async () => {
  const commands = [];
  await new HookValidator().validate({ run: async (program, args, options) => { commands.push([program, ...args, options?.timeout]); return ""; } });
  assert.deepEqual(commands, [["npm", "test", 0], ["npm", "run", "lint", 0]]);
});
