import { describe, expect, it } from "vitest";
import { parseFrontmatter, serializeFrontmatter } from "../src/memory/okf/frontmatter";

describe("OKF frontmatter", () => {
  it("round-trips YAML frontmatter and markdown body", () => {
    const data = {
      type: "ProjectKnowledge",
      title: "会话测试入口",
      tags: ["testing", "session"],
      timestamp: "2026-12-26T03:00:00.000Z",
      custom_key: { nested: [1, 2, 3] }
    };
    const text = serializeFrontmatter(data, "# 标题\n\n- 内容\n");
    const parsed = parseFrontmatter(text);
    expect(parsed.data).toEqual(data);
    expect(parsed.data.timestamp).toBe("2026-12-26T03:00:00.000Z");
    expect(typeof parsed.data.timestamp).toBe("string");
    expect(parsed.body).toBe("# 标题\n\n- 内容");
  });

  it("handles CRLF and BOM", () => {
    const raw = "\uFEFF---\r\ntype: Note\r\ntitle: x\r\n---\r\n\r\nbody\r\n";
    const parsed = parseFrontmatter(raw);
    expect(parsed.data.type).toBe("Note");
    expect(parsed.body).toBe("body");
  });

  it("rejects missing frontmatter", () => {
    expect(() => parseFrontmatter("# no frontmatter")).toThrow(/Missing YAML frontmatter/);
  });

  it("rejects invalid YAML", () => {
    expect(() => parseFrontmatter("---\ntype: [unclosed\n---\n")).toThrow(/Invalid YAML/);
  });

  it("rejects non-mapping frontmatter", () => {
    expect(() => parseFrontmatter("---\n- a\n- b\n---\n")).toThrow(/must be a mapping/);
  });
});
