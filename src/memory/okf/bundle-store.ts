import { promises as fs } from "node:fs";
import path from "node:path";
import {
  MemoryEntry,
  MemoryError,
  MemoryPatch,
  MemoryQuery,
  MemoryStore,
  NewMemoryInput
} from "../types";
import { ProjectLocation, ProjectRegistry } from "../project";
import {
  hashSourceFiles,
  listConceptFiles,
  readEntryFile,
  slugifyConceptId,
  validateConceptId,
  verifyFreshness,
  writeEntryFile
} from "./concepts";
import { appendLog, rebuildIndex } from "./index-log";

function normalizeTags(tags: string[] | undefined): string[] {
  if (!tags) return [];
  return [
    ...new Set(
      tags
        .map((tag) => tag.trim().toLowerCase())
        .filter((tag) => tag.length > 0)
    )
  ];
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Markdown-based MemoryStore that persists each memory as an OKF concept
 * (YAML frontmatter + Markdown body) inside the project's `.pi/memory` bundle.
 */
export class OkfBundleStore implements MemoryStore {
  constructor(
    private readonly registry: ProjectRegistry,
    private readonly now: () => Date = () => new Date()
  ) {}

  private location(projectId: string): ProjectLocation {
    const location = this.registry.get(projectId);
    if (!location) {
      const known = this.registry
        .list()
        .map((entry) => entry.projectId)
        .join(", ");
      throw new MemoryError(
        `Unknown project "${projectId}". Registered projects: ${known || "(none)"}`,
        "unknown_project"
      );
    }
    return location;
  }

  private conceptFile(location: ProjectLocation, id: string): string {
    return path.join(location.bundleDir, `${validateConceptId(id)}.md`);
  }

  private async loadAll(location: ProjectLocation): Promise<MemoryEntry[]> {
    const files = await listConceptFiles(location.bundleDir);
    const entries: MemoryEntry[] = [];
    for (const file of files) {
      try {
        entries.push(await readEntryFile(file, location.projectId));
      } catch {
        // Tolerate one unreadable concept file; validateBundle reports it.
      }
    }
    return entries;
  }

  private async withFreshness(
    entry: MemoryEntry,
    location: ProjectLocation
  ): Promise<MemoryEntry> {
    const { freshness, changedSources } = await verifyFreshness(
      entry,
      location.projectRoot
    );
    entry.freshness = freshness;
    entry.changedSources = changedSources;
    return entry;
  }

  async write(projectId: string, input: NewMemoryInput): Promise<MemoryEntry> {
    const location = this.location(projectId);
    const type = input.type?.trim();
    if (!type) {
      throw new MemoryError("A non-empty type is required", "invalid");
    }
    const title = input.title?.trim();
    if (!title) {
      throw new MemoryError("A non-empty title is required", "invalid");
    }
    const content = input.content?.trim();
    if (!content) {
      throw new MemoryError("Non-empty content is required", "invalid");
    }
    const source = input.source?.trim();
    if (!source) {
      throw new MemoryError(
        "A non-empty source is required (provenance of the memory)",
        "invalid"
      );
    }

    const id = validateConceptId(
      input.id?.trim() ? input.id.trim().toLowerCase() : slugifyConceptId(title)
    );
    if (!id) {
      throw new MemoryError(
        `Cannot derive a concept id from title "${title}"; pass id explicitly`,
        "invalid"
      );
    }
    const filePath = this.conceptFile(location, id);
    if (await fileExists(filePath)) {
      throw new MemoryError(
        `Memory "${id}" already exists in project "${location.projectId}". Use memory_update to modify it.`,
        "conflict"
      );
    }

    const sources = await hashSourceFiles(
      location.projectRoot,
      input.sources ?? []
    );
    const now = this.now();
    const timestamp = now.toISOString();
    const entry: MemoryEntry = {
      id,
      type,
      title,
      description: input.description?.trim() || undefined,
      resource: input.resource?.trim() || undefined,
      tags: normalizeTags(input.tags),
      timestamp,
      project: location.projectId,
      source,
      origin: input.origin ?? "agent_inferred",
      status: "current",
      verifiedAt: timestamp,
      sources,
      extra: {},
      content,
      path: filePath
    };

    await writeEntryFile(filePath, entry);
    await rebuildIndex(location.bundleDir, location.projectId);
    await appendLog(
      location.bundleDir,
      location.projectId,
      "write",
      id,
      [
        `title: ${title}`,
        `source: ${source}`,
        ...(sources.length > 0
          ? [`sources: ${sources.map((item) => item.path).join(", ")}`]
          : []),
        `file: ${filePath}`
      ],
      now
    );

    entry.freshness = sources.length > 0 ? "fresh" : "untracked";
    entry.changedSources = [];
    return entry;
  }

  async find(projectId: string, query: MemoryQuery = {}): Promise<MemoryEntry[]> {
    const location = this.location(projectId);
    let entries = await this.loadAll(location);

    if (query.id) {
      entries = entries.filter((entry) => entry.id === query.id);
    }
    if (query.type) {
      entries = entries.filter((entry) => entry.type === query.type);
    }
    if (query.tags && query.tags.length > 0) {
      const wanted = normalizeTags(query.tags);
      entries = entries.filter((entry) =>
        wanted.every((tag) => entry.tags.includes(tag))
      );
    }

    const tokens = (query.query ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    let ranked: Array<{ entry: MemoryEntry; score: number }>;
    if (tokens.length > 0) {
      ranked = [];
      for (const entry of entries) {
        const haystack = [
          entry.id,
          entry.title,
          entry.description ?? "",
          entry.tags.join(" "),
          entry.source,
          entry.resource ?? "",
          entry.content
        ]
          .join("\n")
          .toLowerCase();
        const score = tokens.reduce(
          (total, token) => total + (haystack.includes(token) ? 1 : 0),
          0
        );
        if (score > 0) ranked.push({ entry, score });
      }
      ranked.sort(
        (a, b) =>
          b.score - a.score || b.entry.timestamp.localeCompare(a.entry.timestamp)
      );
    } else {
      ranked = entries
        .map((entry) => ({ entry, score: 0 }))
        .sort((a, b) => b.entry.timestamp.localeCompare(a.entry.timestamp));
    }

    const results: MemoryEntry[] = [];
    for (const { entry } of ranked) {
      results.push(await this.withFreshness(entry, location));
    }
    return results;
  }

  async read(projectId: string, id: string): Promise<MemoryEntry | null> {
    const location = this.location(projectId);
    const filePath = this.conceptFile(location, id);
    if (!(await fileExists(filePath))) return null;
    const entry = await readEntryFile(filePath, location.projectId);
    return this.withFreshness(entry, location);
  }

  async update(
    projectId: string,
    id: string,
    patch: MemoryPatch
  ): Promise<MemoryEntry> {
    const location = this.location(projectId);
    const conceptId = validateConceptId(id);
    const filePath = this.conceptFile(location, conceptId);
    if (!(await fileExists(filePath))) {
      throw new MemoryError(
        `Memory "${conceptId}" not found in project "${location.projectId}"`,
        "not_found"
      );
    }
    const existing = await readEntryFile(filePath, location.projectId);
    const now = this.now();
    const timestamp = now.toISOString();

    const pickText = (
      value: string | undefined,
      current: string | undefined,
      field: string,
      required: boolean
    ): string | undefined => {
      if (value === undefined) return current;
      const trimmed = value.trim();
      if (!trimmed) {
        if (required) {
          throw new MemoryError(`${field} cannot be empty`, "invalid");
        }
        return undefined;
      }
      return trimmed;
    };

    const updated: MemoryEntry = {
      ...existing,
      type: pickText(patch.type, existing.type, "type", true) as string,
      title: pickText(patch.title, existing.title, "title", true) as string,
      description: pickText(patch.description, existing.description, "description", false),
      resource: pickText(patch.resource, existing.resource, "resource", false),
      tags: patch.tags !== undefined ? normalizeTags(patch.tags) : existing.tags,
      source: pickText(patch.source, existing.source, "source", true) as string,
      origin: patch.origin ?? existing.origin,
      status: patch.status ?? "current",
      sources:
        patch.sources !== undefined
          ? await hashSourceFiles(location.projectRoot, patch.sources)
          : existing.sources,
      content: pickText(patch.content, existing.content, "content", true) as string,
      timestamp,
      verifiedAt: timestamp,
      path: filePath
    };

    const changedFields: string[] = [];
    const compareKeys: Array<keyof MemoryEntry> = [
      "type",
      "title",
      "description",
      "resource",
      "tags",
      "source",
      "origin",
      "status",
      "sources",
      "content"
    ];
    for (const key of compareKeys) {
      if (JSON.stringify(existing[key]) !== JSON.stringify(updated[key])) {
        changedFields.push(key);
      }
    }

    await writeEntryFile(filePath, updated);
    await rebuildIndex(location.bundleDir, location.projectId);
    await appendLog(
      location.bundleDir,
      location.projectId,
      "update",
      conceptId,
      [
        ...(changedFields.length > 0
          ? [`changed: ${changedFields.join(", ")}`]
          : ["verified with no field changes"]),
        `source: ${updated.source}`,
        `status: ${updated.status}`,
        `file: ${filePath}`
      ],
      now
    );

    return this.withFreshness(updated, location);
  }

  async delete(projectId: string, id: string): Promise<boolean> {
    const location = this.location(projectId);
    const conceptId = validateConceptId(id);
    const filePath = this.conceptFile(location, conceptId);
    if (!(await fileExists(filePath))) return false;

    const now = this.now();
    await fs.unlink(filePath);
    await rebuildIndex(location.bundleDir, location.projectId);
    await appendLog(location.bundleDir, location.projectId, "delete", conceptId, [
      `file: ${filePath}`
    ], now);
    return true;
  }
}
