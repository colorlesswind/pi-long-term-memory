import path from "node:path";
import { MemoryEntry, MemoryStatus } from "../types";
import { ProjectLocation } from "../project";
import {
  hashFile,
  listConceptFiles,
  readEntryFile,
  writeEntryFile
} from "../okf/concepts";
import { appendLog, rebuildIndex } from "../okf/index-log";

export type SourceChangeKind = "changed" | "missing";

export interface SyncChange {
  path: string;
  change: SourceChangeKind;
  recordedSha256: string;
  currentSha256?: string;
}

export interface EntrySyncResult {
  id: string;
  title: string;
  file: string;
  status: MemoryStatus;
  hasTrackedSources: boolean;
  changes: SyncChange[];
  newlyMarked: boolean;
}

export interface SyncSummary {
  total: number;
  unchanged: number;
  changed: number;
  missing: number;
  untracked: number;
  newlyMarked: number;
  invalid: number;
  pending: number;
}

export interface SyncReport {
  projectId: string;
  projectRoot: string;
  bundleDir: string;
  checkedAt: string;
  results: EntrySyncResult[];
  invalid: Array<{ file: string; message: string }>;
  summary: SyncSummary;
}

export interface SyncOptions {
  mark?: boolean;
  now?: () => Date;
}

function shortHash(value: string | undefined): string {
  return (value ?? "").slice(0, 12);
}

function isPending(result: EntrySyncResult): boolean {
  return result.changes.length > 0 || result.status === "needs_review";
}

/**
 * Deterministic full check of every memory concept's recorded source files.
 * Files are re-hashed (not stat-shortcutted) because this runs on demand.
 * Entries whose sources changed or vanished are marked `needs_review`;
 * the memory itself is never rewritten semantically here.
 */
export async function syncProject(
  location: ProjectLocation,
  options: SyncOptions = {}
): Promise<SyncReport> {
  const mark = options.mark ?? true;
  const now = options.now ?? (() => new Date());
  const files = await listConceptFiles(location.bundleDir);

  const results: EntrySyncResult[] = [];
  const invalid: Array<{ file: string; message: string }> = [];
  let unchanged = 0;
  let changedEntries = 0;
  let missingEntries = 0;
  let untracked = 0;
  let newlyMarked = 0;

  for (const file of files) {
    let entry: MemoryEntry;
    try {
      entry = await readEntryFile(file, location.projectId);
    } catch (error) {
      invalid.push({
        file: path.basename(file),
        message: error instanceof Error ? error.message : String(error)
      });
      continue;
    }

    const result: EntrySyncResult = {
      id: entry.id,
      title: entry.title,
      file,
      status: entry.status,
      hasTrackedSources: entry.sources.length > 0,
      changes: [],
      newlyMarked: false
    };

    if (entry.sources.length === 0) {
      untracked++;
      results.push(result);
      continue;
    }

    const changes: SyncChange[] = [];
    for (const ref of entry.sources) {
      const absolute = path.resolve(location.projectRoot, ref.path);
      try {
        const current = await hashFile(absolute);
        if (current.sha256 !== ref.sha256) {
          changes.push({
            path: ref.path,
            change: "changed",
            recordedSha256: ref.sha256,
            currentSha256: current.sha256
          });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          changes.push({
            path: ref.path,
            change: "missing",
            recordedSha256: ref.sha256
          });
        } else {
          throw error;
        }
      }
    }
    result.changes = changes;

    if (changes.length === 0) {
      unchanged++;
    } else {
      const hasChanged = changes.some((change) => change.change === "changed");
      const hasMissing = changes.some((change) => change.change === "missing");
      if (hasChanged) changedEntries++;
      if (hasMissing) missingEntries++;
    }

    if (changes.length > 0 && mark && entry.status !== "needs_review") {
      entry.status = "needs_review";
      await writeEntryFile(file, entry);
      await appendLog(
        location.bundleDir,
        location.projectId,
        "sync",
        entry.id,
        [
          ...changes.map((change) =>
            change.change === "missing"
              ? `missing source: ${change.path}`
              : `changed source: ${change.path} (sha256 ${shortHash(change.recordedSha256)} → ${shortHash(change.currentSha256)})`
          ),
          "status marked as needs_review; reconcile manually or via memory:sync --fix after human confirmation"
        ],
        now()
      );
      result.status = "needs_review";
      result.newlyMarked = true;
      newlyMarked++;
    }

    results.push(result);
  }

  if (newlyMarked > 0) {
    await rebuildIndex(location.bundleDir, location.projectId);
  }

  const pending = results.filter(isPending).length;
  return {
    projectId: location.projectId,
    projectRoot: location.projectRoot,
    bundleDir: location.bundleDir,
    checkedAt: now().toISOString(),
    results,
    invalid,
    summary: {
      total: results.length,
      unchanged,
      changed: changedEntries,
      missing: missingEntries,
      untracked,
      newlyMarked,
      invalid: invalid.length,
      pending
    }
  };
}

export function pendingResults(report: SyncReport): EntrySyncResult[] {
  return report.results.filter(isPending);
}

export function formatSyncReport(report: SyncReport): string {
  const lines: string[] = [
    `Memory sync — project "${report.projectId}"`,
    `- project root: ${report.projectRoot}`,
    `- bundle: ${report.bundleDir}`,
    `- checked at: ${report.checkedAt}`,
    ""
  ];

  if (report.results.length === 0 && report.invalid.length === 0) {
    lines.push("No memories recorded yet.");
  }

  for (const result of report.results) {
    const state =
      result.changes.length === 0 && result.status !== "needs_review"
        ? result.hasTrackedSources
          ? "unchanged"
          : "untracked (no source files)"
        : "PENDING";
    lines.push(`[${state}] ${result.id} — ${result.title} (status: ${result.status})`);
    for (const change of result.changes) {
      if (change.change === "missing") {
        lines.push(`  - missing source: ${change.path}`);
      } else {
        lines.push(
          `  - changed source: ${change.path} (sha256 ${shortHash(change.recordedSha256)} → ${shortHash(change.currentSha256)})`
        );
      }
    }
    if (result.changes.length > 0 && result.newlyMarked) {
      lines.push("  - marked as needs_review and recorded in log.md");
    }
    if (result.changes.length === 0 && result.status === "needs_review") {
      lines.push("  - status is needs_review without detected file changes; still awaiting reconciliation");
    }
  }

  for (const issue of report.invalid) {
    lines.push(`[INVALID] ${issue.file}: ${issue.message}`);
  }

  const s = report.summary;
  lines.push(
    "",
    `Summary: ${s.total} memories — ${s.unchanged} unchanged, ${s.changed} changed, ${s.missing} missing, ${s.untracked} untracked; ${s.newlyMarked} newly marked; ${s.pending} pending; ${s.invalid} invalid.`
  );
  if (s.pending > 0) {
    lines.push(
      'Next step: review the changes above, then run "npm run memory:sync -- --fix" (optionally --id <conceptId>) to let headless pi rewrite the affected memories.'
    );
  }
  return lines.join("\n");
}
