import { join } from "node:path";
import { Minimatch } from "minimatch";
import { readContainerArchive } from "./container-archive.js";
import type { ContainerArchive } from "./container-archive.js";
import { imageSystem } from "./container-packages.js";
import type { ImageSystem } from "./container-packages.js";
import type { ContainerRelease, ContainerTarget } from "./container.js";
import type { SbomImage } from "./sbom-images.js";

const MATCH_OPTIONS = { dot: true, nonegate: true, nocomment: true, platform: "linux" } as const;

/** The image archives of one repository among the release assets, in the order of their names. */
export async function matchingImages(image: ContainerTarget, release: Pick<ContainerRelease, "assets" | "directory">,
  cache: Map<string, Promise<ContainerArchive>>): Promise<{ readonly name: string; readonly archive: ContainerArchive }[]> {
  const patterns = image.images.map((pattern) => new Minimatch(pattern, MATCH_OPTIONS));
  const assets = release.assets.filter(({ name }) => patterns.some((pattern) => pattern.match(name)))
    .sort((left, right) => left.name < right.name ? -1 : 1);
  if (!assets.length) throw new Error(`No release asset is a container image for ${image.name}.`);
  const images = [];
  for (const { name, sha256 } of assets) {
    let archive = cache.get(name);
    if (!archive) {
      archive = readContainerArchive(join(release.directory, name), { sha256 }).catch((error: unknown) => {
        throw new Error(`Cannot read the container image ${name}. ${(error as Error).message}`, { cause: error });
      });
      cache.set(name, archive);
    }
    images.push({ name, archive: await archive });
  }
  return images;
}

/** The images of a release for its SBOM. Each repository that gets a file has its own image. */
export async function sbomImages(containers: readonly ContainerTarget[], release: Pick<ContainerRelease, "assets" | "directory">): Promise<readonly SbomImage[]> {
  const archives = new Map<string, Promise<ContainerArchive>>();
  const systems = new Map<string, Promise<ImageSystem | null>>();
  const images: SbomImage[] = [];
  for (const target of containers) {
    for (const { name, archive } of await matchingImages(target, release, archives)) {
      let system = systems.get(name);
      if (!system) {
        system = imageSystem(archive).catch((error: unknown) => {
          throw new Error(`Cannot describe the container image ${name} in the SBOM. ${(error as Error).message}`, { cause: error });
        });
        systems.set(name, system);
      }
      images.push({ repository: target.name, platform: archive.platform, digest: archive.descriptor.digest, system: await system });
    }
  }
  return images;
}
