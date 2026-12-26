import { OkfBundleStore } from "./okf/bundle-store";
import { ProjectLocation, ProjectRegistry, locationForRoot } from "./project";

export interface MemoryService {
  registry: ProjectRegistry;
  store: OkfBundleStore;
  location: ProjectLocation;
}

export function createMemoryService(projectRoot: string): MemoryService {
  const registry = ProjectRegistry.fromRoot(projectRoot);
  return {
    registry,
    store: new OkfBundleStore(registry),
    location: locationForRoot(projectRoot)
  };
}
