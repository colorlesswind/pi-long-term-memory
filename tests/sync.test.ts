import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  OkfBundleStore,
  ProjectRegistry,
  buildReconcilePrompt,
  formatSyncReport,
  locationForRoot,
  parsePiJsonOutput,
  pendingResults,
  reconcileEntries,
  syncProject
} from "../src/memory/index";
import type { ProjectLocation } from "../src/memory/index";
import { createTempProject, sessionTestFixture } from "./helpers";
import type { TempProject } from "./helpers";

describe("memory sync", () => {
  let project: TempProject;
  let location: ProjectLocation;
  let store: OkfBundleStore;

  beforeEach(async () => {
    project = await createTempProject(sessionTestFixture);
    location = locationForRoot(project.root);
    store = new OkfBundleStore(new ProjectRegistry([project.root]));
    await store.write(location.projectId, {
      id: "session-test-entry",
      type: "ProjectKnowledge",
      title: "会话测试入口",
      source: "用户会话确认 + 读取测试文件",
      origin: "user_confirmed",
      tags: ["testing"],
      sources: ["tests/session/session.test.ts", "tests/测试说明.md"],
      content: "入口：tests/session/session.test.ts\n命令：npm run test:session"
    });
  });

  afterEach(async () => {
    await project.cleanup();
  });

  it("reports unchanged entries when sources match", async () => {
    const report = await syncProject(location);
    expect(report.summary).toMatchObject({
      total: 1,
      unchanged: 1,
      pending: 0,
      newlyMarked: 0
    });
    expect(report.results[0].status).toBe("current");
    expect(await syncProject(location, { mark: false })).toMatchObject({
      summary: { pending: 0 }
    });
  });

  it("marks changed entries needs_review, logs once and stays idempotent", async () => {
    await project.write(
      "tests/session/session.test.ts",
      "// session test file v2 with a different length\nexport {};\n"
    );

    const first = await syncProject(location);
    expect(first.summary).toMatchObject({ changed: 1, pending: 1, newlyMarked: 1 });
    const result = first.results[0];
    expect(result.status).toBe("needs_review");
    expect(result.newlyMarked).toBe(true);
    expect(result.changes).toEqual([
      expect.objectContaining({
        path: "tests/session/session.test.ts",
        change: "changed"
      })
    ]);

    const raw = await project.read(".pi/memory/session-test-entry.md");
    expect(raw).toContain("status: needs_review");
    const log = await project.read(".pi/memory/log.md");
    expect(log.match(/— sync — session-test-entry/g)).toHaveLength(1);

    const second = await syncProject(location);
    expect(second.results[0].status).toBe("needs_review");
    expect(second.results[0].newlyMarked).toBe(false);
    expect(second.summary.pending).toBe(1);
    expect((await project.read(".pi/memory/log.md")).match(/— sync — session-test-entry/g)).toHaveLength(1);

    const text = formatSyncReport(first);
    expect(text).toContain("[PENDING] session-test-entry");
    expect(text).toContain("changed source: tests/session/session.test.ts");
    expect(text).toContain("memory:sync -- --fix");
  });

  it("detects missing sources", async () => {
    await fs.rm(path.join(project.root, "tests/session/session.test.ts"));
    const report = await syncProject(location);
    expect(report.summary).toMatchObject({ missing: 1, pending: 1 });
    expect(report.results[0].changes).toEqual([
      expect.objectContaining({
        path: "tests/session/session.test.ts",
        change: "missing"
      })
    ]);
    expect(formatSyncReport(report)).toContain("missing source: tests/session/session.test.ts");
  });

  it("does not rewrite entries when mark is false", async () => {
    await project.write("tests/测试说明.md", "# 更新后的说明，更长一些\n");
    const report = await syncProject(location, { mark: false });
    expect(report.summary).toMatchObject({ changed: 1, newlyMarked: 0, pending: 1 });
    expect(report.results[0].status).toBe("current");
    expect(await project.read(".pi/memory/session-test-entry.md")).toContain("status: current");
  });

  it("keeps untracked entries out of pending", async () => {
    await store.write(location.projectId, {
      id: "untracked-note",
      type: "ProjectKnowledge",
      title: "无来源记录",
      source: "口头约定",
      content: "没有登记来源文件"
    });
    const report = await syncProject(location);
    expect(report.summary).toMatchObject({ total: 2, untracked: 1, pending: 0 });
  });

  it("builds a reconcile prompt naming the entry and changed sources", async () => {
    await fs.rm(path.join(project.root, "tests/session/session.test.ts"));
    const report = await syncProject(location);
    const prompt = buildReconcilePrompt(location, report.results[0]);
    expect(prompt).toContain('"session-test-entry"');
    expect(prompt).toContain("tests/session/session.test.ts");
    expect(prompt).toContain("memory_find");
    expect(prompt).toContain("memory_update");
    expect(prompt).toContain("needs_review");
  });

  it("parses assistant text from pi JSON event stream", () => {
    const stdout = [
      '{"type":"session","version":3}',
      '{"type":"message_end","message":{"role":"user","content":[{"type":"text","text":"hi"}]}}',
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"thinking","thinking":"..."},{"type":"text","text":"已更新"}]}}',
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"最终回答"}]}}',
      "non-json banner line"
    ].join("\n");
    expect(parsePiJsonOutput(stdout)).toBe("最终回答");
    expect(parsePiJsonOutput("garbage")).toBe("");
  });

  it("runs headless pi as a subprocess and collects the result", async () => {
    await project.write("tests/测试说明.md", "# 更新后的说明，更长一些\n");
    const report = await syncProject(location);
    const argsFile = path.join(project.root, "pi-args.json");
    const fakePi = await project.write(
      "fake-pi.js",
      [
        'const fs = require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));`,
        'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "已核对并更新 session-test-entry" }] } }));',
        "process.exit(0);"
      ].join("\n")
    );

    const results = await reconcileEntries(location, report, ["session-test-entry"], {
      piCli: fakePi
    });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      entryId: "session-test-entry",
      ok: true,
      exitCode: 0,
      summary: "已核对并更新 session-test-entry"
    });

    const captured = JSON.parse(await fs.readFile(argsFile, "utf8")) as {
      argv: string[];
      cwd: string;
    };
    expect(path.resolve(captured.cwd)).toBe(location.projectRoot);
    expect(captured.argv).toContain("-p");
    expect(captured.argv[captured.argv.indexOf("--mode") + 1]).toBe("json");
    expect(captured.argv).toContain("--no-session");
    expect(captured.argv).toContain("--no-extensions");
    const extensionPath = captured.argv[captured.argv.indexOf("-e") + 1];
    expect(extensionPath.replace(/\\/g, "/")).toMatch(/\.pi\/extensions\/memory\/index\.ts$/);
    const tools = captured.argv[captured.argv.indexOf("--tools") + 1].split(",");
    expect(tools).not.toContain("write");
    expect(tools).not.toContain("edit");
    expect(tools).not.toContain("bash");
    expect(tools).toContain("memory_update");
    expect(captured.argv.join(" ")).toContain("session-test-entry");
  });

  it("selects only pending entries and reports spawn failures", async () => {
    await project.write("tests/测试说明.md", "# 已修改的测试说明，内容更长\n");
    const report = await syncProject(location);
    expect(pendingResults(report)).toHaveLength(1);
    expect(pendingResults(await syncProject(location, { mark: false }))).toHaveLength(1);

    const results = await reconcileEntries(location, report, undefined, {
      piCli: path.join(project.root, "no-such-cli.js")
    });
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toBeTruthy();

    const filtered = await reconcileEntries(location, report, ["other-id"], {
      piCli: path.join(project.root, "no-such-cli.js")
    });
    expect(filtered).toHaveLength(0);
  });
});
