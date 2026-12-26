import { parseDocument, stringify } from "yaml";
import { MemoryError } from "../types";

export interface ParsedMarkdown {
  data: Record<string, unknown>;
  body: string;
}

const FRONTMATTER_PATTERN =
  /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/;

export function parseFrontmatter(raw: string): ParsedMarkdown {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const match = FRONTMATTER_PATTERN.exec(text);
  if (!match) {
    throw new MemoryError(
      "Missing YAML frontmatter: file must start with a --- block",
      "invalid"
    );
  }
  const doc = parseDocument(match[1]);
  if (doc.errors.length > 0) {
    throw new MemoryError(
      `Invalid YAML frontmatter: ${doc.errors[0].message}`,
      "invalid"
    );
  }
  const value = doc.toJS() as unknown;
  const body = (match[2] ?? "").replace(/^\n+/, "").replace(/\s+$/, "");
  if (value === null || value === undefined) {
    return { data: {}, body };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new MemoryError("YAML frontmatter must be a mapping", "invalid");
  }
  return { data: value as Record<string, unknown>, body };
}

export function serializeFrontmatter(
  data: Record<string, unknown>,
  body: string
): string {
  const yamlText = stringify(data, { lineWidth: 0 }).replace(/\n+$/, "");
  const trimmedBody = body.replace(/^\n+/, "").replace(/\s+$/, "");
  return `---\n${yamlText}\n---\n\n${trimmedBody}\n`;
}
