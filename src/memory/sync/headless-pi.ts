import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ProjectLocation } from "../project";
import { EntrySyncResult, SyncReport } from "./sync-service";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const BUNDLED_PI_CLI = path.join(
  REPO_ROOT,
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "dist",
  "cli.js"
);
const DEFAULT_EXTENSION_PATH = path.join(
  REPO_ROOT,
  ".pi",
  "extensions",
  "memory",
  "index.ts"
);

/**
 * Built-in tools are restricted to read-only ones so a headless reconcile can
 * inspect files but never modify project source/tests; memory tools stay
 * available for updating the bundle.
 */
export const DEFAULT_HEADLESS_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "memory_find",
  "memory_write",
  "memory_update",
  "memory_delete"
];

export interface ReconcileOptions {
  /** Explicit concept ids to reconcile; defaults to all pending entries. */
  entryIds?: string[];
  /** Path to the pi CLI script; defaults to env PI_MEMORY_PI_CLI or bundled package. */
  piCli?: string;
  /** Extension entry path; defaults to env PI_MEMORY_EXTENSION or this repo's extension. */
  extensionPath?: string;
  model?: string;
  provider?: string;
  tools?: string[];
  timeoutMs?: number;
}

export interface ReconcileResult {
  entryId: string;
  ok: boolean;
  exitCode: number | null;
  summary: string;
  error?: string;
}

export function buildReconcilePrompt(
  location: ProjectLocation,
  result: EntrySyncResult
): string {
  const reasons =
    result.changes.length > 0
      ? result.changes.map((change) =>
          change.change === "missing"
            ? `- 来源文件已不存在 (missing): ${change.path}`
            : `- 来源文件内容已变化 (changed): ${change.path}`
        )
      : ["- 此前已被标记为 needs_review，尚未核对（当前未检测到文件再次变化）"];

  return [
    `你在项目 "${location.projectId}" (根目录 ${location.projectRoot}) 中工作。`,
    `该项目的长期记忆 bundle 位于 ${location.bundleDir}。`,
    `长期记忆条目 "${result.id}"（文件 ${path.join(location.bundleDir, `${result.id}.md`)}）当前状态为 needs_review，原因：`,
    ...reasons,
    "",
    "请按以下步骤处理。你只能更新长期记忆，不要修改项目里的任何源代码、测试文件或其他文件：",
    `1. 调用 memory_find（project: "${location.projectId}", id: "${result.id}"），了解这条记忆现在记录了什么。`,
    "2. 读取相关来源文件、测试说明以及必要的项目目录结构，核对记忆里记录的路径、运行命令和结论哪些已经过时（不要臆测文件内容）。",
    "3. 调用 memory_update（project 同上, id 同上）更新该条目：",
    "   - 修正过时的路径、命令和结论，使正文与实际项目一致；若核对后内容仍然准确，保留原正文即可；",
    "   - 把 sources 更新为当前真实存在且与记忆内容相关的文件路径（相对项目根目录）；",
    '   - 在 source 字段写明本次更新依据，例如 "人工确认 + 重新读取实际文件"；',
    '   - 将 status 设为 "current"。',
    "4. 最后用一两句话简要说明你更新了哪些内容。"
  ].join("\n");
}

async function resolvePiCommand(
  override?: string
): Promise<{ command: string; prefixArgs: string[] }> {
  const explicit = override ?? process.env.PI_MEMORY_PI_CLI;
  if (explicit) {
    if (explicit.endsWith(".js") || explicit.endsWith(".mjs")) {
      return { command: process.execPath, prefixArgs: [explicit] };
    }
    return { command: explicit, prefixArgs: [] };
  }
  try {
    await fs.access(BUNDLED_PI_CLI);
    return { command: process.execPath, prefixArgs: [BUNDLED_PI_CLI] };
  } catch {
    return { command: "pi", prefixArgs: [] };
  }
}

export interface PiRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  assistantText: string;
}

export function parsePiJsonOutput(stdout: string): string {
  const texts: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const event = JSON.parse(trimmed) as {
        type?: string;
        message?: {
          role?: string;
          content?: Array<{ type?: string; text?: string }>;
        };
      };
      if (
        event.type === "message_end" &&
        event.message?.role === "assistant" &&
        Array.isArray(event.message.content)
      ) {
        const text = event.message.content
          .filter((part) => part.type === "text" && typeof part.text === "string")
          .map((part) => part.text as string)
          .join("");
        if (text.trim()) texts.push(text.trim());
      }
    } catch {
      // Non-JSON line (e.g. banner); ignore.
    }
  }
  return texts.length > 0 ? texts[texts.length - 1] : "";
}

export async function runPiHeadless(
  prompt: string,
  cwd: string,
  options: {
    piCli?: string;
    extensionPath?: string;
    model?: string;
    provider?: string;
    tools?: string[];
    timeoutMs?: number;
  } = {}
): Promise<PiRunResult> {
  const { command, prefixArgs } = await resolvePiCommand(options.piCli);
  const extensionPath =
    options.extensionPath ??
    process.env.PI_MEMORY_EXTENSION ??
    DEFAULT_EXTENSION_PATH;
  const tools = options.tools ?? DEFAULT_HEADLESS_TOOLS;
  const args = [
    ...prefixArgs,
    "-p",
    prompt,
    "--mode",
    "json",
    "--no-session",
    "--no-extensions",
    "-e",
    extensionPath,
    "--tools",
    tools.join(","),
    ...(options.provider ? ["--provider", options.provider] : []),
    ...(options.model ? ["--model", options.model] : [])
  ];

  return new Promise<PiRunResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: process.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timeoutMs = options.timeoutMs ?? 180_000;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      resolve({
        exitCode: timedOut ? null : exitCode,
        stdout: timedOut ? `${stdout}\n[timed out after ${timeoutMs}ms]` : stdout,
        stderr,
        assistantText: parsePiJsonOutput(stdout)
      });
    });
  });
}

export async function reconcileEntries(
  location: ProjectLocation,
  report: SyncReport,
  entryIds?: string[],
  options: ReconcileOptions = {}
): Promise<ReconcileResult[]> {
  const targets = report.results.filter(
    (result) =>
      (result.changes.length > 0 || result.status === "needs_review") &&
      (entryIds === undefined ||
        entryIds.length === 0 ||
        entryIds.includes(result.id))
  );

  const results: ReconcileResult[] = [];
  for (const target of targets) {
    const prompt = buildReconcilePrompt(location, target);
    try {
      const run = await runPiHeadless(prompt, location.projectRoot, options);
      const ok = run.exitCode === 0;
      results.push({
        entryId: target.id,
        ok,
        exitCode: run.exitCode,
        summary:
          run.assistantText ||
          (run.stderr.trim() ? run.stderr.trim() : run.stdout.trim().slice(-500)),
        ...(ok ? {} : { error: `headless pi exited with code ${run.exitCode}` })
      });
    } catch (error) {
      results.push({
        entryId: target.id,
        ok: false,
        exitCode: null,
        summary: "",
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
  return results;
}
