import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const workflows = path.join(root, ".github", "workflows");
const lockfile = fs.readFileSync(path.join(workflows, "actions.lock"), "utf8");

// The commit that the lockfile has for each reference, such as `actions/checkout@v7.0.1`.
const locked = new Map(
  [...lockfile.matchAll(/^ {4}'([^']+)':\r?\n {8}ref: '[^']+'\r?\n {8}commit: 'sha1-([0-9a-f]{40})'\r?$/gm)].map((match) => [match[1], match[2]])
);

function references(file) {
  return [...fs.readFileSync(file, "utf8").matchAll(/^\s*(?:- )?uses: (\S+)(?: # (\S+))?\r?$/gm)]
    .map((match) => ({ file: path.relative(root, file).replaceAll(path.sep, "/"), target: match[1], comment: match[2] }))
    .filter((reference) => !reference.target.startsWith("./"));
}

const workflowReferences = fs
  .readdirSync(workflows)
  .filter((name) => name.endsWith(".yml"))
  .flatMap((name) => references(path.join(workflows, name)));

test("the lockfile locks every action of a workflow, named by its full version", () => {
  const actions = workflowReferences.filter((reference) => !reference.target.includes("/.github/workflows/"));
  assert.notEqual(actions.length, 0);
  for (const { file, target } of actions) {
    assert.match(target, /^[\w.-]+\/[\w./-]+@v\d+\.\d+\.\d+$/, `${file}: ${target}`);
    assert.ok(locked.has(target), `${file}: ${target} is not in the lockfile; run gh actions-lock.`);
  }
});

test("a reusable workflow of another repository is pinned to a commit with its version as a comment", () => {
  const calls = workflowReferences.filter((reference) => reference.target.includes("/.github/workflows/"));
  assert.notEqual(calls.length, 0);
  for (const { file, target, comment } of calls) {
    assert.match(target, /@[0-9a-f]{40}$/, `${file}: ${target}`);
    assert.match(comment ?? "", /^v\d+\.\d+\.\d+$/, `${file}: ${target}`);
  }
});

test("the composite action pins every action to the commit that the lockfile has for its version", () => {
  const actions = references(path.join(root, "action.yml"));
  assert.notEqual(actions.length, 0);
  for (const { file, target, comment } of actions) {
    const [name, commit] = target.split("@");
    assert.equal(locked.get(`${name}@${comment}`), commit, `${file}: ${target} # ${comment}`);
  }
});
