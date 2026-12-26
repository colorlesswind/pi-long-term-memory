import path from "node:path";

export interface ProjectLocation {
  projectId: string;
  projectRoot: string;
  bundleDir: string;
}

export function sanitizeProjectId(id: string): string {
  const slug = id
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "project";
}

export function projectIdFromRoot(root: string): string {
  return sanitizeProjectId(path.basename(path.resolve(root)));
}

export function locationForRoot(
  root: string,
  projectIdOverride?: string
): ProjectLocation {
  const projectRoot = path.resolve(root);
  const projectId = projectIdOverride
    ? sanitizeProjectId(projectIdOverride)
    : projectIdFromRoot(projectRoot);
  return {
    projectId,
    projectRoot,
    bundleDir: path.join(projectRoot, ".pi", "memory")
  };
}

/**
 * Maps project ids to project roots (each root hosts an in-repo OKF bundle at
 * `<root>/.pi/memory`). The default registration is the current project;
 * additional roots can be registered via PI_MEMORY_PROJECTS (comma-separated)
 * and later via a persistent registry or a SQL/vector backend.
 */
export class ProjectRegistry {
  private readonly locations = new Map<string, ProjectLocation>();

  constructor(roots: string[] = []) {
    for (const root of roots) {
      this.register(root);
    }
  }

  register(root: string, projectIdOverride?: string): ProjectLocation {
    const location = locationForRoot(root, projectIdOverride);
    this.locations.set(location.projectId, location);
    return location;
  }

  get(projectId: string): ProjectLocation | undefined {
    return this.locations.get(sanitizeProjectId(projectId));
  }

  list(): ProjectLocation[] {
    return [...this.locations.values()];
  }

  static fromRoot(defaultRoot: string): ProjectRegistry {
    const roots = [defaultRoot];
    const extra = process.env.PI_MEMORY_PROJECTS;
    if (extra) {
      roots.push(
        ...extra
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean)
      );
    }
    return new ProjectRegistry(roots);
  }
}
