import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  MemoryEntry,
  MemoryPatch,
  OkfBundleStore,
  ProjectLocation,
  ProjectRegistry,
  sanitizeProjectId,
  slugifyConceptId
} from "../../../src/memory/index";

function createService(cwd: string): {
  registry: ProjectRegistry;
  store: OkfBundleStore;
} {
  const registry = ProjectRegistry.fromRoot(cwd);
  return { registry, store: new OkfBundleStore(registry) };
}

function resolveProject(
  registry: ProjectRegistry,
  project?: string
): ProjectLocation {
  const requested = project?.trim();
  if (requested) {
    const location = registry.get(sanitizeProjectId(requested));
    if (!location) {
      const known = registry
        .list()
        .map((entry) => entry.projectId)
        .join(", ");
      throw new Error(
        `Unknown project "${requested}". Registered projects: ${known || "(none)"}`
      );
    }
    return location;
  }
  const current = registry.list()[0];
  if (!current) throw new Error("No project is registered for this session");
  return current;
}

function describeFreshness(entry: MemoryEntry): string {
  switch (entry.freshness) {
    case "fresh":
      return "fresh (tracked sources match recorded hashes)";
    case "stale":
      return `stale (changed: ${(entry.changedSources ?? []).join(", ")})`;
    case "missing":
      return `missing (missing: ${(entry.changedSources ?? []).join(", ")})`;
    case "untracked":
      return "untracked (no source files recorded)";
    default:
      return "unknown";
  }
}

function formatEntry(entry: MemoryEntry): string {
  const lines: string[] = [
    `## ${entry.id} — ${entry.title}`,
    `- type: ${entry.type}`,
    `- project: ${entry.project}`,
    `- status: ${entry.status} · origin: ${entry.origin}`,
    `- freshness: ${describeFreshness(entry)}`,
    `- source: ${entry.source}`
  ];
  if (entry.description) lines.push(`- description: ${entry.description}`);
  if (entry.tags.length > 0) lines.push(`- tags: ${entry.tags.join(", ")}`);
  if (entry.resource) lines.push(`- resource: ${entry.resource}`);
  if (entry.sources.length > 0) {
    lines.push(
      `- sources:\n${entry.sources
        .map(
          (source) =>
            `  - ${source.path} (sha256 ${source.sha256.slice(0, 12)}…, size ${source.size})`
        )
        .join("\n")}`
    );
  } else {
    lines.push("- sources: (none tracked)");
  }
  lines.push(
    `- updated: ${entry.timestamp}${entry.verifiedAt ? ` · verified: ${entry.verifiedAt}` : ""}`
  );
  lines.push(`- file: ${entry.path}`);
  if (entry.freshness === "stale" || entry.freshness === "missing") {
    lines.push(
      `- WARNING: 来源已变化 (${entry.freshness}): ${(entry.changedSources ?? []).join(", ")}。不要直接相信旧内容；先用 read 核对源文件，再用 memory_update 更新这条记忆。`
    );
  }
  return `${lines.join("\n")}\n\n${entry.content}`;
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    details: { error: message }
  };
}

const MAX_INDEX_ENTRIES = 30;
const MAX_INDEX_CHARS = 4000;
const MAX_ATTENTION_ENTRIES = 10;
const PROJECT_MUTATION_TOOLS = new Set(["edit", "write"]);
const MEMORY_CAPTURE_TOOLS = new Set([
  "memory_write",
  "memory_update",
  "memory_delete"
]);

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function isAttentionEntry(entry: MemoryEntry): boolean {
  return (
    entry.freshness === "stale" ||
    entry.freshness === "missing" ||
    entry.status === "needs_review"
  );
}

function formatIndexLine(entry: MemoryEntry): string {
  const details = [
    `type=${entry.type}`,
    `freshness=${entry.freshness ?? "unknown"}`,
    `status=${entry.status}`,
    `origin=${entry.origin}`
  ];
  if (entry.freshness === "stale" || entry.freshness === "missing") {
    details.push(`changed=${(entry.changedSources ?? []).join(",")}`);
  }
  const sources =
    entry.sources.length > 0
      ? entry.sources.map((source) => source.path).join(", ")
      : "(none tracked)";
  const description = entry.description
    ? ` — ${collapseWhitespace(entry.description)}`
    : "";
  return `- ${entry.id}: ${collapseWhitespace(entry.title)}${description} | ${details.join("; ")} | sources: ${sources}`;
}

function formatAttentionLine(entry: MemoryEntry): string {
  const details = [
    `freshness=${entry.freshness ?? "unknown"}`,
    `status=${entry.status}`
  ];
  const changed = entry.changedSources ?? [];
  if (
    (entry.freshness === "stale" || entry.freshness === "missing") &&
    changed.length > 0
  ) {
    details.push(`changed=${changed.join(", ")}`);
  }
  return `- ${entry.id} | ${details.join("; ")}`;
}

function buildMemoryIndexBlock(
  projectId: string,
  entries: MemoryEntry[]
): string | undefined {
  if (entries.length === 0) return undefined;
  const byNewest = (a: MemoryEntry, b: MemoryEntry) =>
    (b.timestamp ?? "").localeCompare(a.timestamp ?? "");
  const trusted = entries.filter((entry) => !isAttentionEntry(entry)).sort(byNewest);
  const attention = entries.filter(isAttentionEntry).sort(byNewest);

  const lines: string[] = [
    `<project-memory-index project="${projectId}">`,
    "Long-term project memory index (auto-injected; memory bodies are omitted).",
    "Call memory_find(id) to read a full memory body before relying on it. Never trust stale content: verify the referenced source files first and then update the entry with memory_update."
  ];
  let budget = MAX_INDEX_CHARS;
  let slots = MAX_INDEX_ENTRIES;

  const appendEntries = (
    candidates: MemoryEntry[],
    lineFor: (entry: MemoryEntry) => string,
    limit: number
  ): { shown: number; omitted: number } => {
    let shown = 0;
    let omitted = 0;
    for (const entry of candidates) {
      if (shown >= limit) {
        omitted++;
        continue;
      }
      const line = lineFor(entry);
      if (line.length > budget) {
        omitted++;
        continue;
      }
      lines.push(line);
      budget -= line.length + 1;
      slots--;
      shown++;
    }
    return { shown, omitted };
  };

  if (trusted.length > 0) {
    lines.push("Trusted entries:");
    const { omitted } = appendEntries(trusted, formatIndexLine, slots);
    if (omitted > 0) {
      lines.push(
        `... (${omitted} more trusted memories omitted; use memory_find to search them)`
      );
    }
  }

  if (attention.length > 0) {
    lines.push(
      "Needs attention (NOT trustworthy as facts: verify the referenced or changed sources with read first, then fix with memory_update or remove with memory_delete):"
    );
    const limit = Math.min(MAX_ATTENTION_ENTRIES, Math.max(slots, 0));
    const { omitted } = appendEntries(attention, formatAttentionLine, limit);
    if (omitted > 0) {
      lines.push(
        `... (${omitted} more memories need review; use memory_find to inspect them)`
      );
    }
  }

  lines.push("</project-memory-index>");
  return lines.join("\n");
}

function projectRelativePath(
  projectRoot: string,
  cwd: string,
  rawPath: string
): string | undefined {
  const cleaned = rawPath.trim().replace(/^@/, "");
  if (!cleaned) return undefined;
  const absolute = path.resolve(cwd, cleaned);
  const relative = path.relative(projectRoot, absolute);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    return undefined;
  }
  const posix = relative.split(path.sep).join("/");
  if (
    posix === ".git" ||
    posix.startsWith(".git/") ||
    posix === ".pi/memory" ||
    posix.startsWith(".pi/memory/")
  ) {
    return undefined;
  }
  return posix;
}

function deriveNoteTitle(text: string): string {
  const firstLine =
    text.split(/\r?\n/).find((line) => line.trim().length > 0) ?? text;
  const cleaned = firstLine.replace(/^#+\s*/, "").trim();
  return cleaned.slice(0, 80);
}

function callWhenIdle(ctx: ExtensionContext, action: () => void): void {
  let attempts = 0;
  const attempt = () => {
    let idle = true;
    try {
      idle = ctx.isIdle();
    } catch {
      idle = true;
    }
    if (idle) {
      action();
      return;
    }
    if (attempts++ < 40) {
      setTimeout(attempt, 25);
    }
  };
  setTimeout(attempt, 0);
}

export default function memoryExtension(pi: ExtensionAPI) {
  const capture = {
    touchedFiles: new Set<string>(),
    memoryCaptured: false,
    reminderIssued: false
  };
  const resetCapture = () => {
    capture.touchedFiles.clear();
    capture.memoryCaptured = false;
    capture.reminderIssued = false;
  };

  pi.on("before_agent_start", async (event, ctx) => {
    resetCapture();
    try {
      const { registry, store } = createService(ctx.cwd);
      const location = resolveProject(registry);
      const entries = await store.find(location.projectId);
      const block = buildMemoryIndexBlock(location.projectId, entries);
      if (!block) return;
      return { systemPrompt: `${event.systemPrompt}\n\n${block}` };
    } catch {
      return;
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.isError) return;
    if (MEMORY_CAPTURE_TOOLS.has(event.toolName)) {
      capture.memoryCaptured = true;
      capture.touchedFiles.clear();
      return;
    }
    if (!PROJECT_MUTATION_TOOLS.has(event.toolName)) return;
    const rawPath = event.input.path;
    if (typeof rawPath !== "string") return;
    try {
      const { registry } = createService(ctx.cwd);
      const location = resolveProject(registry);
      const relative = projectRelativePath(
        location.projectRoot,
        ctx.cwd,
        rawPath
      );
      if (relative) capture.touchedFiles.add(relative);
    } catch {
      // Tracking must never interfere with the agent loop.
    }
  });

  pi.on("agent_end", async (_event, ctx) => {
    const files = [...capture.touchedFiles];
    capture.touchedFiles.clear();
    if (files.length === 0) return;
    if (capture.memoryCaptured || capture.reminderIssued || !ctx.hasUI) return;
    capture.reminderIssued = true;
    const content = [
      "[memory-capture] 本轮对话修改了以下项目文件，但尚未写入长期记忆：",
      ...files.map((file) => `- ${file}`),
      "如果这些改动包含经用户确认或经文件/测试验证、值得跨会话复用的项目知识（路径、运行命令、约定、架构决策等），请调用 memory_write 写入新条目或 memory_update 更新已有条目，在 sources 中列出依据文件，按实际确认情况设置 origin，并写明 source。",
      "如果只是猜测、临时调试或琐碎改动，请不要写入，用一句话说明无需记录即可。"
    ].join("\n");
    callWhenIdle(ctx, () => {
      pi.sendMessage(
        {
          customType: "memory-capture-reminder",
          content,
          display: false,
          details: { files }
        },
        { triggerTurn: true }
      );
    });
  });

  pi.registerTool({
    name: "memory_write",
    label: "Memory Write",
    description:
      "Write a new long-term project memory as an OKF-compliant Markdown concept into the current project's <project>/.pi/memory bundle. Returns the actual saved file path, records sha256 hashes of the listed source files, and updates index.md and log.md.",
    promptSnippet:
      "Write a confirmed project fact to long-term memory (OKF Markdown bundle under .pi/memory)",
    promptGuidelines: [
      "Use memory_write to store project knowledge that was actually confirmed (by reading files or by the user), not guesses. Always pass a human-readable source (e.g. \"用户会话确认 + 阅读 tests/...\") and list every file the memory relies on in sources, using project-relative paths.",
      "Set origin to user_confirmed only when the user explicitly confirmed the fact; otherwise set origin to agent_inferred.",
      "A project memory index is injected into your system prompt automatically; use memory_find to read an existing entry before writing so you do not duplicate it."
    ],
    parameters: Type.Object({
      title: Type.String({ description: "Short title of the memory" }),
      type: Type.String({
        description:
          "OKF concept type (mandatory frontmatter field), e.g. ProjectKnowledge or SessionTestEntry"
      }),
      content: Type.String({
        description: "Markdown body containing the confirmed knowledge"
      }),
      source: Type.String({
        description:
          "Provenance: where this knowledge came from, e.g. \"用户会话确认 + 读取 tests/session/session.test.ts\""
      }),
      description: Type.Optional(
        Type.String({ description: "One-line summary used in the index" })
      ),
      tags: Type.Optional(Type.Array(Type.String(), { description: "Tags" })),
      sources: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Project-relative paths of source files this memory is based on; must exist. Hashes are recorded for staleness detection."
        })
      ),
      resource: Type.Optional(
        Type.String({
          description: "OKF resource field: primary source file path or URL"
        })
      ),
      id: Type.Optional(
        Type.String({
          description:
            "Optional concept id (lowercase kebab-case); derived from title when omitted"
        })
      ),
      origin: Type.Optional(
        StringEnum(["user_confirmed", "agent_inferred"] as const)
      ),
      project: Type.Optional(
        Type.String({ description: "Project id; defaults to current project" })
      )
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
      try {
        const { registry, store } = createService(ctx.cwd);
        const location = resolveProject(registry, params.project);
        const entry = await store.write(location.projectId, {
          id: params.id,
          type: params.type,
          title: params.title,
          content: params.content,
          source: params.source,
          description: params.description,
          tags: params.tags,
          sources: params.sources,
          resource: params.resource,
          origin: params.origin
        });
        const text = [
          `Saved memory "${entry.id}" to: ${entry.path}`,
          "",
          `OKF bundle: ${location.bundleDir}`,
          `- index: ${path.join(location.bundleDir, "index.md")}`,
          `- log: ${path.join(location.bundleDir, "log.md")}`,
          `- project: ${entry.project} · status: ${entry.status} · origin: ${entry.origin} · freshness: ${entry.freshness}`,
          `- tracked sources: ${entry.sources.map((source) => `${source.path} (sha256 ${source.sha256.slice(0, 12)}…)`).join(", ") || "(none)"}`,
          "",
          formatEntry(entry)
        ].join("\n");
        return {
          content: [{ type: "text" as const, text }],
          details: {
            id: entry.id,
            path: entry.path,
            projectId: entry.project,
            sources: entry.sources
          }
        };
      } catch (error) {
        return errorResult(error);
      }
    }
  });

  pi.registerTool({
    name: "memory_find",
    label: "Memory Find",
    description:
      "Find and read long-term project memories by project (defaults to the current project), optional keywords, tags, type, or exact concept id. Each returned memory includes its freshness: fresh | stale | missing | untracked, verified lazily at read time against its tracked source files.",
    promptSnippet:
      "Search or read long-term project memory (by project, keyword, tag, type or id) with freshness info",
    promptGuidelines: [
      "A project memory index is injected into your system prompt automatically: trusted entries include id, title, description, freshness, status, origin and sources, while entries under Needs attention are listed by id, freshness, status and changed sources only (not trustworthy as facts). Use memory_find with an id or query to read full memory bodies before relying on them, and at the start of a task before re-discovering project facts.",
      "Treat source files as ground truth: when memory_find reports freshness stale or missing, or before relying on a critical detail, read the referenced source file with read; if the memory disagrees with reality, correct it with memory_update. Memories with origin agent_inferred must be verified before being presented as fact."
    ],
    parameters: Type.Object({
      query: Type.Optional(
        Type.String({
          description: "Keywords to match against id, title, description, tags, source and content"
        })
      ),
      id: Type.Optional(
        Type.String({ description: "Exact concept id to read" })
      ),
      tags: Type.Optional(
        Type.Array(Type.String(), { description: "Only memories having all these tags" })
      ),
      type: Type.Optional(
        Type.String({ description: "Only memories with this OKF type" })
      ),
      project: Type.Optional(
        Type.String({ description: "Project id; defaults to current project" })
      )
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
      try {
        const { registry, store } = createService(ctx.cwd);
        const location = resolveProject(registry, params.project);

        let entries: MemoryEntry[];
        if (params.id) {
          const entry = await store.read(location.projectId, params.id);
          entries = entry ? [entry] : [];
        } else {
          entries = await store.find(location.projectId, {
            query: params.query,
            tags: params.tags,
            type: params.type
          });
        }

        if (entries.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: `No memory matched in project "${location.projectId}" (bundle: ${location.bundleDir}).`
              }
            ],
            details: { projectId: location.projectId, count: 0, entries: [] }
          };
        }

        const header = `Found ${entries.length} memory item(s) in project "${location.projectId}" (bundle: ${location.bundleDir}):`;
        const body = entries.map(formatEntry).join("\n\n---\n\n");
        return {
          content: [{ type: "text" as const, text: `${header}\n\n${body}` }],
          details: {
            projectId: location.projectId,
            count: entries.length,
            entries: entries.map((entry) => ({
              id: entry.id,
              title: entry.title,
              status: entry.status,
              freshness: entry.freshness,
              changedSources: entry.changedSources,
              path: entry.path
            }))
          }
        };
      } catch (error) {
        return errorResult(error);
      }
    }
  });

  pi.registerTool({
    name: "memory_update",
    label: "Memory Update",
    description:
      "Update an existing long-term project memory (frontmatter fields and/or Markdown body). Re-hashes sources when provided, refreshes timestamp/verifiedAt, defaults status to current, and appends a record to log.md.",
    promptSnippet:
      "Update an existing long-term project memory after verifying it against actual source files",
    promptGuidelines: [
      "Use memory_update only after checking the actual source files or real command output; update stale paths, commands and conclusions, refresh sources to files that really exist, note the basis in source, and set status to current.",
      "Use memory_update instead of memory_write when the concept id already exists; use memory_delete only for memories that are obsolete or wrong and cannot be corrected by updating."
    ],
    parameters: Type.Object({
      id: Type.String({ description: "Concept id of the memory to update" }),
      type: Type.Optional(Type.String()),
      title: Type.Optional(Type.String()),
      description: Type.Optional(Type.String()),
      resource: Type.Optional(Type.String()),
      tags: Type.Optional(Type.Array(Type.String())),
      source: Type.Optional(
        Type.String({ description: "Updated human-readable provenance" })
      ),
      origin: Type.Optional(
        StringEnum(["user_confirmed", "agent_inferred"] as const)
      ),
      status: Type.Optional(StringEnum(["current", "needs_review"] as const)),
      sources: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Replacement list of project-relative source file paths; each must exist and is re-hashed"
        })
      ),
      content: Type.Optional(Type.String({ description: "Replacement Markdown body" })),
      project: Type.Optional(
        Type.String({ description: "Project id; defaults to current project" })
      )
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
      try {
        const { registry, store } = createService(ctx.cwd);
        const location = resolveProject(registry, params.project);
        const patch: MemoryPatch = {
          type: params.type,
          title: params.title,
          description: params.description,
          resource: params.resource,
          tags: params.tags,
          source: params.source,
          origin: params.origin,
          status: params.status,
          sources: params.sources,
          content: params.content
        };
        const entry = await store.update(location.projectId, params.id, patch);
        const text = [
          `Updated memory "${entry.id}" at: ${entry.path}`,
          "",
          `- project: ${entry.project} · status: ${entry.status} · origin: ${entry.origin} · freshness: ${entry.freshness}`,
          `- log: ${path.join(location.bundleDir, "log.md")}`,
          "",
          formatEntry(entry)
        ].join("\n");
        return {
          content: [{ type: "text" as const, text }],
          details: {
            id: entry.id,
            path: entry.path,
            projectId: entry.project,
            status: entry.status,
            freshness: entry.freshness
          }
        };
      } catch (error) {
        return errorResult(error);
      }
    }
  });

  pi.registerTool({
    name: "memory_delete",
    label: "Memory Delete",
    description:
      "Delete a long-term project memory concept from the OKF bundle, update index.md and record the removal in log.md. Irreversible.",
    promptSnippet: "Delete a long-term project memory (concept) from the OKF bundle",
    promptGuidelines: [
      "Use memory_delete only when a memory is obsolete or wrong and cannot be fixed with memory_update."
    ],
    parameters: Type.Object({
      id: Type.String({ description: "Concept id of the memory to delete" }),
      project: Type.Optional(
        Type.String({ description: "Project id; defaults to current project" })
      )
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
      try {
        const { registry, store } = createService(ctx.cwd);
        const location = resolveProject(registry, params.project);
        const deleted = await store.delete(location.projectId, params.id);
        const text = deleted
          ? `Deleted memory "${params.id}" from project "${location.projectId}".\n- bundle: ${location.bundleDir}\n- index and log updated.`
          : `No memory with id "${params.id}" exists in project "${location.projectId}".`;
        return {
          content: [{ type: "text" as const, text }],
          details: { id: params.id, projectId: location.projectId, deleted }
        };
      } catch (error) {
        return errorResult(error);
      }
    }
  });

  pi.registerCommand("memory", {
    description:
      "Project long-term memory: /memory [list] | /memory remember <text> (save a user-confirmed note)",
    handler: async (args, ctx) => {
      const input = args.trim();
      try {
        const { registry, store } = createService(ctx.cwd);
        const location = resolveProject(registry);
        if (input === "" || input === "list") {
          const entries = await store.find(location.projectId);
          if (entries.length === 0) {
            ctx.ui.notify(
              `No project memories in "${location.projectId}" (${location.bundleDir}).`,
              "info"
            );
            return;
          }
          const lines = entries.map((entry) => formatIndexLine(entry));
          ctx.ui.notify(
            `Project memories (${entries.length}) in "${location.projectId}":\n${lines.join("\n")}`,
            "info"
          );
          return;
        }
        const rememberMatch = /^(?:remember|add|save)\s+([\s\S]+)$/i.exec(input);
        if (rememberMatch) {
          const text = rememberMatch[1].trim();
          const title = deriveNoteTitle(text);
          const id =
            slugifyConceptId(title) || `note-${Date.now().toString(36)}`;
          const entry = await store.write(location.projectId, {
            id,
            type: "ProjectKnowledge",
            title,
            content: text,
            source: "用户通过 /memory remember 显式确认",
            origin: "user_confirmed"
          });
          ctx.ui.notify(`Saved memory "${entry.id}" to: ${entry.path}`, "info");
          return;
        }
        ctx.ui.notify("Usage: /memory [list] | /memory remember <text>", "warning");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`Memory error: ${message}`, "error");
      }
    }
  });
}
