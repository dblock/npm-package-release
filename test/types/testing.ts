import { ReleaseWorkflow } from "../../src/index.js";
import { ReleaseTestProject, SimulatedRegistry, SimulatedReleaseHost } from "../../src/testing.js";
import type { PackagePublisher, ReleaseHost } from "../../src/index.js";

export async function testingContracts() {
  const project = await ReleaseTestProject.create();
  project.publisher satisfies PackagePublisher;
  project.host satisfies ReleaseHost;
  const workflow = new ReleaseWorkflow(project.services);
  await project.copyFiles(".");
  await project.copyFiles(".", []);
  await project.copyFiles(".", "**/*.{js,md}");
  await project.copyFiles(".", "README.md");
  await project.copyFiles(".", ["README.md"] as const);
  await project.write("nested/file.txt", "Fixture.");
  await workflow.prepare({ ...project.options, version: "0.2.0" });
  await project.dispose();
  (await ReleaseTestProject.create({ defaultBranch: "main" })).defaultBranch satisfies string;
  // @ts-expect-error Default branches are names.
  await ReleaseTestProject.create({ defaultBranch: 1 });
  // @ts-expect-error File selections must be glob strings or arrays.
  await project.copyFiles(".", 123);
  // @ts-expect-error Omit the list for recursion rather than passing null.
  await project.copyFiles(".", null);
  // @ts-expect-error Temporary projects can only be created by the owning factory.
  new ReleaseTestProject(".");
  new SimulatedRegistry(".", { failure: "Rejected" });
  new SimulatedReleaseHost(".", { failure: "Rejected" });
}
