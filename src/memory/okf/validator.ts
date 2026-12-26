import { promises as fs } from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "./frontmatter";

export interface ValidationIssue {
  file: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
}

/**
 * Structural OKF compliance check: frontmatter is parseable, `type` is a
 * non-empty string, and reserved `index.md` / `log.md` (when present) have
 * the expected structure. Unknown types, extra keys and broken links are
 * tolerated as required by OKF.
 */
export async function validateBundle(
  bundleDir: string
): Promise<ValidationResult> {
  let names: string[];
  try {
    names = await fs.readdir(bundleDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        ok: false,
        issues: [{ file: bundleDir, message: "Bundle directory does not exist" }]
      };
    }
    throw error;
  }

  const issues: ValidationIssue[] = [];
  const markdownFiles = names
    .filter((name) => name.toLowerCase().endsWith(".md"))
    .sort();

  for (const name of markdownFiles) {
    const filePath = path.join(bundleDir, name);
    const lower = name.toLowerCase();
    if (lower === "index.md") {
      issues.push(...(await validateIndex(filePath, name)));
    } else if (lower === "log.md") {
      issues.push(...(await validateLog(filePath, name)));
    } else {
      issues.push(...(await validateConcept(filePath, name)));
    }
  }
  return { ok: issues.length === 0, issues };
}

export async function validateConcept(
  filePath: string,
  displayName: string = path.basename(filePath)
): Promise<ValidationIssue[]> {
  const raw = await fs.readFile(filePath, "utf8");
  let data: Record<string, unknown>;
  try {
    data = parseFrontmatter(raw).data;
  } catch (error) {
    return [
      {
        file: displayName,
        message: error instanceof Error ? error.message : String(error)
      }
    ];
  }
  const issues: ValidationIssue[] = [];
  const type = data.type;
  if (typeof type !== "string" || type.trim() === "") {
    issues.push({
      file: displayName,
      message: 'OKF requires a non-empty string "type" field'
    });
  }
  return issues;
}

async function validateIndex(
  filePath: string,
  displayName: string
): Promise<ValidationIssue[]> {
  const raw = (await fs.readFile(filePath, "utf8")).replace(/^\uFEFF/, "");
  const issues: ValidationIssue[] = [];
  if (!raw.startsWith("# ")) {
    issues.push({
      file: displayName,
      message: "index.md must start with a level-1 Markdown heading"
    });
  }
  const itemLines = raw
    .split(/\r?\n/)
    .filter((line) => line.trimStart().startsWith("- "));
  for (const line of itemLines) {
    if (!/\]\([^)]+\.md\)/.test(line)) {
      issues.push({
        file: displayName,
        message: `index.md list item must link to a concept file: ${line.trim()}`
      });
    }
  }
  return issues;
}

async function validateLog(
  filePath: string,
  displayName: string
): Promise<ValidationIssue[]> {
  const raw = (await fs.readFile(filePath, "utf8")).replace(/^\uFEFF/, "");
  const issues: ValidationIssue[] = [];
  if (!raw.startsWith("# ")) {
    issues.push({
      file: displayName,
      message: "log.md must start with a level-1 Markdown heading"
    });
  }
  const sections = raw
    .split(/\r?\n/)
    .filter((line) => line.startsWith("## "));
  for (const section of sections) {
    if (!/^## \d{4}-\d{2}-\d{2}T/.test(section)) {
      issues.push({
        file: displayName,
        message: `log.md section heading must start with an ISO timestamp: ${section.trim()}`
      });
    }
  }
  return issues;
}
