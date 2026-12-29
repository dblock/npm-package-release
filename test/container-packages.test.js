import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { readContainerArchive } from "../dist/container-archive.js";
import { imageSystem, LIMITS } from "../dist/container-packages.js";
import { savedImage, tar } from "./helpers/registry.js";

const ALPINE = "NAME=\"Alpine Linux\"\nID=alpine\nVERSION_ID=3.25.1\n";
const DEBIAN = "ID=debian\nVERSION_ID=\"13\"\n";
const MUSL = "C:Q1abc=\nP:musl\nV:1.2.6-r2\nA:x86_64\nL:MIT\no:musl\nF:lib\nR:ld-musl-x86_64.so.1\n\n";
const SSL = "P:libssl3\nV:3.5.4-r0\nA:x86_64\nL:Apache-2.0\no:openssl\n\n";
const link = (path) => [path, "", "2"];
const directory = (path) => [`${path}/`, "", "5"];
const names = ({ packages }) => packages.map(({ name }) => name);

/** Reads the system of an image with these layers. */
async function reader(t) {
  const path = await mkdtemp(join(tmpdir(), "npr-packages-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return async (layers, { limits, ...options } = {}) => {
    await writeFile(join(path, "image.tar"), tar(savedImage({ layers, ...options })));
    return imageSystem(await readContainerArchive(join(path, "image.tar")), limits);
  };
}
const refused = (reason) => ({ message: `npr cannot list the operating system packages of the image, because ${reason}. Set sbom to the path of an SBOM that your project builds.` });

test("an image from scratch has no operating system", async (t) => {
  assert.equal(await (await reader(t))([[["widget", "program"]]]), null);
});

test("Alpine packages have their source and license", async (t) => {
  const read = await reader(t);
  const layers = [[link("etc/os-release"), ["usr/lib/os-release", ALPINE], ["lib/apk/db/installed", MUSL + SSL]]];
  for (const gzipLayers of [false, true]) {
    assert.deepEqual(await read(layers, { gzipLayers }), {
      id: "alpine", version: "3.25.1", packages: [
        { type: "apk", name: "musl", version: "1.2.6-r2", architecture: "x86_64", license: "MIT" },
        { type: "apk", name: "libssl3", version: "3.5.4-r0", architecture: "x86_64", source: "openssl", license: "Apache-2.0" },
      ],
    });
  }
});

test("Wolfi has its database below usr and no version", async (t) => {
  const system = await (await reader(t))([[["etc/os-release", "ID=wolfi\n"], link("lib"), ["./usr/lib/apk/db/installed", MUSL]]]);
  assert.deepEqual([system.id, Object.hasOwn(system, "version"), names(system)], ["wolfi", false, ["musl"]]);
});

test("the os-release file in etc comes first", async (t) => {
  const system = await (await reader(t))([
    [["usr/lib/os-release", ALPINE], link("etc/os-release"), ["lib/apk/db/installed", MUSL]],
    [["etc/os-release", "ID=derived\nVERSION_ID=\"\"\n"]],
  ]);
  assert.deepEqual([system.id, system.version], ["derived", undefined]);
});

test("Debian leaves out removed packages and keeps the version of a source that differs", async (t) => {
  const status = "Package: libc6\nStatus: install ok installed\nArchitecture: amd64\nSource: glibc (2.41-12)\nVersion: 2.41-12+deb13u1\nDescription: GNU C Library\n Version: not a field\n\n" +
    "Package: gone\nStatus: deinstall ok config-files\nArchitecture: amd64\nVersion: 1\n\n" +
    "Package: held\nStatus: hold ok installed\nArchitecture: all\nSource: other\nVersion: 1:2.0\n";
  const system = await (await reader(t))([[["usr/lib/os-release", DEBIAN], ["var/lib/dpkg/status", status]]]);
  assert.deepEqual(system, {
    id: "debian", version: "13", packages: [
      { type: "deb", name: "libc6", version: "2.41-12+deb13u1", architecture: "amd64", source: "glibc@2.41-12" },
      { type: "deb", name: "held", version: "1:2.0", architecture: "all", source: "other" },
    ],
  });
});

test("distroless has a file for each package", async (t) => {
  const system = await (await reader(t))([
    [
      ["usr/lib/os-release", DEBIAN],
      ["var/lib/dpkg/status.d/base-files", "Package: base-files\nVersion: 13\nArchitecture: amd64\n"],
      ["var/lib/dpkg/status.d/base-files.md5sums", "0  etc/passwd\n"],
    ],
    [["var/lib/dpkg/status.d/tzdata", "Package: tzdata\nVersion: 2026c-0\nArchitecture: all\n"]],
  ]);
  assert.deepEqual(names(system), ["base-files", "tzdata"]);
});

test("later layers replace and remove files", async (t) => {
  const read = await reader(t);
  const base = [["usr/lib/os-release", ALPINE], ["lib/apk/db/installed", MUSL]];
  assert.deepEqual(names(await read([base, [directory("lib/apk/db"), ["lib/apk/db/installed", MUSL + SSL]]])), ["musl", "libssl3"]);
  // An opaque directory hides earlier layers, and keeps the files of its own layer before and after it.
  assert.deepEqual(names(await read([base, [["lib/apk/db/installed", SSL], ["lib/apk/.wh..wh..opq", ""]]])), ["libssl3"]);
  // A link that replaces a directory hides the files in it.
  assert.deepEqual(names(await read([base, [link("lib"), ["usr/lib/apk/db/installed", SSL]]])), ["libssl3"]);
  for (const removed of ["lib/apk/db/.wh.installed", ".wh.lib", "lib/.wh..wh..opq"]) {
    await assert.rejects(read([base, [[removed, ""]]]), refused("it is based on alpine and has no apk or dpkg packages"), removed);
  }
  // Everything of the base can go.
  assert.equal(await read([base, [[".wh..wh..opq", ""]]]), null);
});

test("systems that cannot be read are refused", async (t) => {
  const read = await reader(t);
  const os = ["usr/lib/os-release", ALPINE];
  await assert.rejects(read([[["etc/os-release", "ID=\"fedora\"\n"]]]), refused("it is based on fedora and has no apk or dpkg packages"));
  for (const database of ["var/lib/rpm/Packages", "usr/lib/sysimage/rpm/rpmdb.sqlite", "var/lib/pacman/local/zlib-1.3-1/desc"]) {
    const reason = refused(`npr cannot read ${database}`);
    const mixed = [os, ["lib/apk/db/installed", MUSL], [database, "packages"]];
    // CentOS 6 has no os-release file.
    for (const layer of [[[database, "packages"]], mixed, [link(database)]]) await assert.rejects(read([layer]), reason);
    assert.equal(await read([[[database, ""]]]), null);
    // A later layer can remove or empty it.
    for (const later of [`${dirname(database)}/.wh.${database.split("/").at(-1)}`, database]) {
      assert.deepEqual(names(await read([mixed, [[later, ""]]])), ["musl"]);
    }
  }
  await assert.rejects(read([[["lib/apk/db/installed", MUSL]]]), refused("it has no readable os-release file"));
  await assert.rejects(read([[link("etc/os-release")]]), refused("it has no readable os-release file"));
  await assert.rejects(read([[["etc/os-release", "NAME=x\n"]]]), refused("its os-release file has no ID"));
  await assert.rejects(read([[os, link("lib/apk/db/installed")]]), refused("lib/apk/db/installed is a link"));
  await assert.rejects(read([[["widget", "program"]]], { os: "windows" }), refused("it is a windows image"));
});

test("a layer can end without the empty blocks of a tar archive, or have no entries", async (t) => {
  const read = await reader(t);
  const layer = tar([["usr/lib/os-release", ALPINE], ["lib/apk/db/installed", MUSL]]);
  assert.deepEqual(names(await read([layer.subarray(0, -1024), Buffer.alloc(0)])), ["musl"]);
});

test("a file that npr reads from a layer has a size limit", async (t) => {
  const read = await reader(t);
  const limit = 64 * 1024 ** 2;
  const padded = (text, size) => Buffer.concat([Buffer.from(text), Buffer.alloc(size - text.length, " ")]);
  const image = (size) => [[["usr/lib/os-release", ALPINE], ["usr/bin/program", Buffer.alloc(limit + 1)], ["lib/apk/db/installed", padded(MUSL, size)]]];
  assert.deepEqual(names(await read(image(limit))), ["musl"]);
  await assert.rejects(read(image(limit + 1)), refused("lib/apk/db/installed is larger than 64 MiB"));
  await assert.rejects(read([[["etc/os-release", padded(ALPINE, limit + 1)]]]), refused("etc/os-release is larger than 64 MiB"));
  await assert.rejects(read([[["usr/lib/os-release", ALPINE], ["var/lib/dpkg/status.d/libc6", padded("Package: libc6\n", limit + 1)]]]),
    refused("var/lib/dpkg/status.d/libc6 is larger than 64 MiB"));
});

test("the files that npr reads from an image have a total limit", async (t) => {
  assert.deepEqual(LIMITS, { file: 64 * 1024 ** 2, total: 256 * 1024 ** 2 });
  const read = await reader(t);
  const mebibyte = 1024 ** 2;
  const limits = { file: mebibyte, total: 2 * mebibyte };
  const os = ["usr/lib/os-release", ALPINE];
  const database = (name, size) => {
    const text = `Package: ${name}\nVersion: 1\nArchitecture: amd64\n`;
    return [`var/lib/dpkg/status.d/${name}`, Buffer.concat([Buffer.from(text), Buffer.alloc(size - text.length, "\n")])];
  };
  const [first, last] = [database("a", mebibyte), database("b", mebibyte - ALPINE.length)];
  assert.deepEqual(names(await read([[os, first], [last]], { limits })), ["a", "b"]);
  const reason = refused("its os-release files and package databases are larger than 2 MiB in total");
  const over = database("b", mebibyte - ALPINE.length + 1);
  await assert.rejects(read([[os, first, over]], { limits }), reason);
  await assert.rejects(read([[os, first], [over]], { limits }), reason);
  // Files that a layer replaces or removes do not count.
  assert.deepEqual(names(await read([[os, first], [first], [["var/lib/dpkg/status.d/.wh.a", ""], over]], { limits })), ["b"]);
});

test("a damaged image does not give a shorter list", async (t) => {
  const read = await reader(t);
  const os = ["usr/lib/os-release", ALPINE];
  await assert.rejects(read([[os, ["lib/apk/db/installed", "P:musl\nA:x86_64\n"]]]), {
    message: "An installed package in lib/apk/db/installed of the image has no V field.",
  });
  await assert.rejects(read([[os, ["var/lib/dpkg/status", "Package: libc6\nArchitecture: amd64\n"]]]), {
    message: "An installed package in var/lib/dpkg/status of the image has no Version field.",
  });
  await assert.rejects(read([tar([os]).subarray(0, 700)]), /^Error: An image layer is damaged\. /u);
});
