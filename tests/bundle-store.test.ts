import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  MemoryError,
  OkfBundleStore,
  ProjectRegistry,
  locationForRoot,
  validateBundle
} from "../src/memory/index";
import type { ProjectLocation } from "../src/memory/index";
import { createTempProject, sessionTestFixture } from "./helpers";
import type { TempProject } from "./helpers";

function baseInput() {
  return {
    id: "session-test-entry",
    type: "ProjectKnowledge",
    title: "会话测试入口",
    description: "会话测试文件路径与运行命令",
    tags: ["Testing", "session"],
    source: "用户会话确认 + 读取测试文件",
    origin: "user_confirmed" as const,
    sources: ["tests/session/session.test.ts", "tests/测试说明.md"],
    content: "## 测试路径\n- `tests/session/session.test.ts`\n\n## 运行命令\n- `npm run test:session`"
  };
}

describe("OkfBundleStore", () => {
  let project: TempProject;
  let location: ProjectLocation;
  let store: OkfBundleStore;
  const fixedNow = () => new Date("2026-12-26T03:00:00.000Z");

  beforeEach(async () => {
    project = await createTempProject(sessionTestFixture);
    location = locationForRoot(project.root);
    store = new OkfBundleStore(new ProjectRegistry([project.root]), fixedNow);
  });

  afterEach(async () => {
    await project.cleanup();
  });

  it("writes an OKF concept with frontmatter, index and log", async () => {
    const entry = await store.write(location.projectId, baseInput());
    const expectedPath = path.join(project.bundleDir, "session-test-entry.md");
    expect(entry.path).toBe(expectedPath);
    expect(entry.tags).toEqual(["testing", "session"]);
    expect(entry.freshness).toBe("fresh");
    expect(entry.sources).toHaveLength(2);
    expect(entry.sources[0].sha256).toMatch(/^[0-9a-f]{64}$/);

    const raw = await fs.readFile(expectedPath, "utf8");
    expect(raw.startsWith("---\n")).toBe(true);
    expect(raw).toContain("type: ProjectKnowledge");
    expect(raw).toContain("sha256:");
    expect(raw).toContain("source: 用户会话确认 + 读取测试文件");

    const index = await fs.readFile(path.join(project.bundleDir, "index.md"), "utf8");
    expect(index).toContain("# Memory Index");
    expect(index).toContain("[会话测试入口](session-test-entry.md)");
    expect(index).toContain("type `ProjectKnowledge`");

    const log = await fs.readFile(path.join(project.bundleDir, "log.md"), "utf8");
    expect(log).toContain("# Memory Log");
    expect(log).toContain("## 2026-12-26T03:00:00.000Z — write — session-test-entry");

    const validation = await validateBundle(project.bundleDir);
    expect(validation).toEqual({ ok: true, issues: [] });
  });

  it("rejects duplicates, empty fields, invalid ids and missing source files", async () => {
    await store.write(location.projectId, baseInput());
    await expect(store.write(location.projectId, baseInput())).rejects.toMatchObject({
      code: "conflict"
    });
    await expect(
      store.write(location.projectId, { ...baseInput(), id: "other", source: " " })
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      store.write(location.projectId, {
        ...baseInput(),
        id: "other",
        sources: ["tests/does-not-exist.ts"]
      })
    ).rejects.toThrow(/do not exist/);
    await expect(
      store.write(location.projectId, { ...baseInput(), id: "Bad_ID" })
    ).rejects.toMatchObject({ code: "invalid" });
  });

  it("finds by keywords, tags, type and reads by id with freshness", async () => {
    await store.write(location.projectId, baseInput());

    const byKeyword = await store.find(location.projectId, { query: "运行命令" });
    expect(byKeyword.map((entry) => entry.id)).toEqual(["session-test-entry"]);
    expect(byKeyword[0].freshness).toBe("fresh");

    const byTag = await store.find(location.projectId, { tags: ["testing"] });
    expect(byTag).toHaveLength(1);
    expect(await store.find(location.projectId, { tags: ["missing-tag"] })).toHaveLength(0);
    expect(await store.find(location.projectId, { type: "OtherType" })).toHaveLength(0);
    expect(await store.find(location.projectId, { query: "不存在的关键词" })).toHaveLength(0);

    const read = await store.read(location.projectId, "session-test-entry");
    expect(read?.title).toBe("会话测试入口");
    expect(await store.read(location.projectId, "not-there")).toBeNull();
  });

  it("detects stale and missing sources lazily, then updates and clears them", async () => {
    await store.write(location.projectId, baseInput());

    await project.write("tests/session/session.test.ts", "// session test file v2 with new content\nexport {};\n");
    const stale = await store.read(location.projectId, "session-test-entry");
    expect(stale?.freshness).toBe("stale");
    expect(stale?.changedSources).toEqual(["tests/session/session.test.ts"]);

    await fs.rm(path.join(project.root, "tests/session/session.test.ts"));
    const missing = await store.read(location.projectId, "session-test-entry");
    expect(missing?.freshness).toBe("missing");
    expect(missing?.changedSources).toEqual(["tests/session/session.test.ts"]);

    const updated = await store.update(location.projectId, "session-test-entry", {
      content: "## 新位置\n- `tests/auth/test_session.ts`",
      source: "人工确认 + 重新读取文件",
      sources: ["tests/测试说明.md"]
    });
    expect(updated.freshness).toBe("fresh");
    expect(updated.status).toBe("current");
    expect(updated.sources.map((source) => source.path)).toEqual(["tests/测试说明.md"]);
    expect(updated.timestamp).toBe("2026-12-26T03:00:00.000Z");
  });

  it("preserves unknown OKF frontmatter keys across updates", async () => {
    await fs.mkdir(project.bundleDir, { recursive: true });
    const filePath = path.join(project.bundleDir, "handwritten.md");
    await fs.writeFile(
      filePath,
      [
        "---",
        "type: CustomType",
        "title: Handwritten",
        "custom_field: keep-me",
        "custom_nested:",
        "  a: 1",
        "---",
        "",
        "body",
        ""
      ].join("\n"),
      "utf8"
    );

    const updated = await store.update(location.projectId, "handwritten", {
      title: "Handwritten 2"
    });
    expect(updated.extra).toEqual({ custom_field: "keep-me", custom_nested: { a: 1 } });
    const raw = await fs.readFile(filePath, "utf8");
    expect(raw).toContain("custom_field: keep-me");
    expect(raw).toContain("custom_nested:");
    expect(raw).toContain("title: Handwritten 2");

    const validation = await validateBundle(project.bundleDir);
    expect(validation.ok).toBe(true);
  });

  it("deletes a concept, updates index and log", async () => {
    await store.write(location.projectId, baseInput());
    expect(await store.delete(location.projectId, "session-test-entry")).toBe(true);
    expect(await store.delete(location.projectId, "session-test-entry")).toBe(false);
    await expect(
      fs.access(path.join(project.bundleDir, "session-test-entry.md"))
    ).rejects.toThrow();

    const index = await fs.readFile(path.join(project.bundleDir, "index.md"), "utf8");
    expect(index).not.toContain("session-test-entry.md");
    expect(index).toContain("_No memories recorded yet._");
    const log = await fs.readFile(path.join(project.bundleDir, "log.md"), "utf8");
    expect(log).toContain("— delete — session-test-entry");
  });

  it("reports unknown projects", async () => {
    await expect(store.find("nope")).rejects.toBeInstanceOf(MemoryError);
    await expect(store.read("nope", "x")).rejects.toMatchObject({ code: "unknown_project" });
  });

  it("derives a concept id from the title when omitted", async () => {
    const entry = await store.write(location.projectId, {
      ...baseInput(),
      id: undefined,
      title: "Session Test Entry"
    });
    expect(entry.id).toBe("session-test-entry");
  });
});
