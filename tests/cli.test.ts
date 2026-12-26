import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  OkfBundleStore,
  ProjectRegistry,
  locationForRoot
} from "../src/memory/index";
import { createTempProject, sessionTestFixture } from "./helpers";
import type { TempProject } from "./helpers";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TSX_CLI = path.join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const CLI_SCRIPT = path.join(REPO_ROOT, "src", "cli", "memory-sync.ts");

function runCli(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [TSX_CLI, CLI_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env,
    timeout: 25000
  });
}

describe("memory:sync CLI", () => {
  let project: TempProject;
  let bundleRoot: string;

  beforeEach(async () => {
    project = await createTempProject(sessionTestFixture);
    const location = locationForRoot(project.root);
    const store = new OkfBundleStore(new ProjectRegistry([project.root]));
    await store.write(location.projectId, {
      id: "session-test-entry",
      type: "ProjectKnowledge",
      title: "会话测试入口",
      source: "用户会话确认 + 读取测试文件",
      origin: "user_confirmed",
      sources: ["tests/session/session.test.ts", "tests/测试说明.md"],
      content: "入口：tests/session/session.test.ts"
    });
    bundleRoot = project.bundleDir;
  });

  afterEach(async () => {
    await project.cleanup();
  });

  it("exits 0 when everything is fresh", () => {
    const run = runCli(["--root", project.root, "--json"]);
    expect(run.status).toBe(0);
    const report = JSON.parse(run.stdout);
    expect(report.summary).toMatchObject({ total: 1, unchanged: 1, pending: 0 });
  });

  it("exits 2 and reports pending changes after a source file is edited", async () => {
    await project.write(
      "tests/session/session.test.ts",
      "// session test file modified with longer content\nexport {};\n"
    );
    const run = runCli(["--root", project.root, "--json"]);
    expect(run.status).toBe(2);
    const report = JSON.parse(run.stdout);
    expect(report.summary).toMatchObject({ changed: 1, pending: 1, newlyMarked: 1 });
    expect(report.results[0].status).toBe("needs_review");

    const textRun = runCli(["--root", project.root]);
    expect(textRun.status).toBe(2);
    expect(textRun.stdout).toContain("[PENDING] session-test-entry");
    expect(textRun.stdout).toContain("changed source: tests/session/session.test.ts");
  });

  it("exits 0 when no bundle exists yet", () => {
    const run = runCli(["--root", path.join(project.root, "some-subdir")]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("No memory bundle found");
  });

  it("--fix invokes headless pi via PI_MEMORY_PI_CLI and re-checks afterwards", async () => {
    await project.write("tests/测试说明.md", "# 已修改的测试说明，内容更长\n");
    const fakePi = await project.write(
      "fake-pi.js",
      [
        'const crypto = require("node:crypto");',
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const bundle = path.join(process.cwd(), ".pi", "memory");',
        'const target = path.join(process.cwd(), "tests", "测试说明.md");',
        "const content = fs.readFileSync(target);",
        'const sha = crypto.createHash("sha256").update(content).digest("hex");',
        'for (const name of fs.readdirSync(bundle)) {',
        '  if (name === "index.md" || name === "log.md") continue;',
        '  const file = path.join(bundle, name);',
        '  const raw = fs.readFileSync(file, "utf8");',
        '  let updated = raw.replace("status: needs_review", "status: current");',
        '  updated = updated.replace(/(- path: tests\\/测试说明\\.md\\n +sha256: )[0-9a-f]{64}/, `$1${sha}`);',
        '  updated = updated.replace(/(- path: tests\\/测试说明\\.md\\n +sha256: [0-9a-f]{64}\\n +size: )\\d+/, `$1${content.length}`);',
        "  fs.writeFileSync(file, updated);",
        "}",
        'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "已更新 session-test-entry" }] } }));'
      ].join("\n")
    );

    const run = runCli(["--root", project.root, "--fix"], {
      ...process.env,
      PI_MEMORY_PI_CLI: fakePi
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("[ok] session-test-entry");
    expect(run.stdout).toContain("已更新 session-test-entry");
    expect(run.stdout).toContain("All memories are current after reconciliation.");

    expect(await project.read(".pi/memory/session-test-entry.md")).toContain(
      "status: current"
    );
    expect(bundleRoot).toContain(".pi");
  });
});
