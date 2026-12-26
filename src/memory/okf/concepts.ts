import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  Freshness,
  MemoryEntry,
  MemoryError,
  MemoryOrigin,
  MemoryStatus,
  SourceRef
} from "../types";
import { parseFrontmatter, serializeFrontmatter } from "./frontmatter";

export const RESERVED_FILES = new Set(["index.md", "log.md"]);

const KNOWN_KEYS = new Set([
  "type",
  "title",
  "description",
  "resource",
  "tags",
  "timestamp",
  "project",
  "source",
  "origin",
  "status",
  "verifiedAt",
  "sources"
]);

export function conceptIdFromFile(filePath: string): string {
  return path.basename(filePath, ".md");
}

export function isReservedFile(filePath: string): boolean {
  return RESERVED_FILES.has(path.basename(filePath).toLowerCase());
}

export function slugifyConceptId(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
}

export function validateConceptId(id: string): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || id.length > 80) {
    throw new MemoryError(
      `Invalid concept id "${id}": use lowercase letters, digits and hyphens (max 80 chars)`,
      "invalid"
    );
  }
  return id;
}

export async function listConceptFiles(bundleDir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(bundleDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return names
    .filter((name) => name.toLowerCase().endsWith(".md"))
    .filter((name) => !RESERVED_FILES.has(name.toLowerCase()))
    .sort()
    .map((name) => path.join(bundleDir, name));
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readEntryFile(
  filePath: string,
  projectId: string
): Promise<MemoryEntry> {
  const raw = await fs.readFile(filePath, "utf8");
  const { data, body } = parseFrontmatter(raw);
  const id = conceptIdFromFile(filePath);
  const type = asString(data.type)?.trim();
  if (!type) {
    throw new MemoryError(
      `Concept "${id}" is missing the mandatory OKF "type" field`,
      "invalid"
    );
  }
  const sources: SourceRef[] = (Array.isArray(data.sources) ? data.sources : [])
    .filter(isRecord)
    .map((source) => ({
      path: String(source.path ?? ""),
      sha256: String(source.sha256 ?? ""),
      size: Number(source.size ?? 0),
      mtimeMs: Number(source.mtimeMs ?? 0)
    }))
    .filter((source) => source.path.length > 0);

  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (!KNOWN_KEYS.has(key)) extra[key] = value;
  }

  const origin: MemoryOrigin =
    data.origin === "user_confirmed" ? "user_confirmed" : "agent_inferred";
  const status: MemoryStatus =
    data.status === "needs_review" ? "needs_review" : "current";

  return {
    id,
    type,
    title: asString(data.title) ?? id,
    description: asString(data.description),
    resource: asString(data.resource),
    tags: Array.isArray(data.tags) ? data.tags.map(String) : [],
    timestamp: asString(data.timestamp) ?? "",
    project: asString(data.project) ?? projectId,
    source: asString(data.source) ?? "",
    origin,
    status,
    verifiedAt: asString(data.verifiedAt),
    sources,
    extra,
    content: body,
    path: filePath
  };
}

export function entryToFrontmatter(entry: MemoryEntry): Record<string, unknown> {
  const data: Record<string, unknown> = {
    type: entry.type,
    title: entry.title
  };
  if (entry.description) data.description = entry.description;
  if (entry.resource) data.resource = entry.resource;
  if (entry.tags.length > 0) data.tags = entry.tags;
  data.timestamp = entry.timestamp;
  data.project = entry.project;
  data.source = entry.source;
  data.origin = entry.origin;
  data.status = entry.status;
  if (entry.verifiedAt) data.verifiedAt = entry.verifiedAt;
  if (entry.sources.length > 0) {
    data.sources = entry.sources.map((source) => ({
      path: source.path,
      sha256: source.sha256,
      size: source.size,
      mtimeMs: source.mtimeMs
    }));
  }
  for (const [key, value] of Object.entries(entry.extra)) {
    if (!(key in data)) data[key] = value;
  }
  return data;
}

export async function writeEntryFile(
  filePath: string,
  entry: MemoryEntry
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const text = serializeFrontmatter(entryToFrontmatter(entry), entry.content);
  await fs.writeFile(filePath, text, "utf8");
}

export function normalizeSourcePath(
  projectRoot: string,
  sourcePath: string
): string {
  const absolute = path.resolve(projectRoot, sourcePath);
  const relative = path.relative(projectRoot, absolute);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new MemoryError(
      `Source path "${sourcePath}" must be inside the project root (${projectRoot})`,
      "invalid"
    );
  }
  return relative.split(path.sep).join("/");
}

export async function hashFile(
  absolutePath: string
): Promise<{ sha256: string; size: number; mtimeMs: number }> {
  const stat = await fs.stat(absolutePath);
  if (!stat.isFile()) {
    throw new MemoryError(`Source path is not a file: ${absolutePath}`, "invalid");
  }
  const hash = createHash("sha256");
  hash.update(await fs.readFile(absolutePath));
  return {
    sha256: hash.digest("hex"),
    size: stat.size,
    mtimeMs: Math.round(stat.mtimeMs)
  };
}

export async function hashSourceFiles(
  projectRoot: string,
  sourcePaths: string[]
): Promise<SourceRef[]> {
  const unique = [...new Set(sourcePaths.map((entry) => entry.trim()).filter(Boolean))];
  const refs: SourceRef[] = [];
  const missing: string[] = [];
  for (const sourcePath of unique) {
    const relative = normalizeSourcePath(projectRoot, sourcePath);
    const absolute = path.join(projectRoot, relative);
    try {
      const info = await hashFile(absolute);
      refs.push({ path: relative, ...info });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        missing.push(relative);
      } else {
        throw error;
      }
    }
  }
  if (missing.length > 0) {
    throw new MemoryError(
      `Source file(s) do not exist in project: ${missing.join(", ")}`,
      "invalid"
    );
  }
  return refs;
}

export interface FreshnessResult {
  freshness: Freshness;
  changedSources: string[];
}

/**
 * Lazy freshness check. Default mode uses a cheap stat (size + mtime) and only
 * hashes the file when metadata differs; sync uses forceHash for an exact
 * content comparison.
 */
export async function verifyFreshness(
  entry: MemoryEntry,
  projectRoot: string,
  options: { forceHash?: boolean } = {}
): Promise<FreshnessResult> {
  if (entry.sources.length === 0) {
    return { freshness: "untracked", changedSources: [] };
  }
  let anyMissing = false;
  let anyStale = false;
  const changedSources: string[] = [];
  for (const ref of entry.sources) {
    const absolute = path.resolve(projectRoot, ref.path);
    let stat;
    try {
      stat = await fs.stat(absolute);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        anyMissing = true;
        changedSources.push(ref.path);
        continue;
      }
      throw error;
    }
    const unchangedByStat =
      !options.forceHash &&
      stat.isFile() &&
      stat.size === ref.size &&
      Math.round(stat.mtimeMs) === ref.mtimeMs;
    if (unchangedByStat) continue;
    const current = await hashFile(absolute);
    if (current.sha256 !== ref.sha256) {
      anyStale = true;
      changedSources.push(ref.path);
    }
  }
  const freshness: Freshness = anyMissing
    ? "missing"
    : anyStale
      ? "stale"
      : "fresh";
  return { freshness, changedSources };
}
