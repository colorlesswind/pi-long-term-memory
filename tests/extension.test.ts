import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import path from "node:path";
import memoryExtension from "../.pi/extensions/memory/index";
import { projectIdFromRoot, validateBundle } from "../src/memory/index";
import { createTempProject, sessionTestFixture } from "./helpers";
import type { TempProject } from "./helpers";

interface RegisteredTool {
  name: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: unknown;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: undefined,
    onUpdate: undefined,
    ctx: { cwd: string }
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: Record<string, unknown> }>;
}

type Handler = (event: any, ctx: any) => unknown | Promise<unknown>;

interface RegisteredCommand {
  description?: string;
  handler: (args: string, ctx: any) => Promise<void>;
}

interface ExtensionHarness {
  tools: Map<string, RegisteredTool>;
  handlers: Map<string, Handler[]>;
  commands: Map<string, RegisteredCommand>;
  sentMessages: Array<{ message: any; options: any }>;
}

function loadExtension(): ExtensionHarness {
  const tools = new Map<string, RegisteredTool>();
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, RegisteredCommand>();
  const sentMessages: Array<{ message: any; options: any }> = [];
  const pi = {
    registerTool: (definition: RegisteredTool) => {
      tools.set(definition.name, definition);
    },
    registerCommand: (name: string, options: RegisteredCommand) => {
      commands.set(name, options);
    },
    on: (event: string, handler: Handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    sendMessage: (message: any, options?: any) => {
      sentMessages.push({ message, options });
    }
  } as unknown as ExtensionAPI;
  memoryExtension(pi);
  return { tools, handlers, commands, sentMessages };
}

async function emit(
  harness: ExtensionHarness,
  event: string,
  payload: any,
  ctx: any
): Promise<any> {
  let last: any;
  for (const handler of harness.handlers.get(event) ?? []) {
    last = await handler(payload, ctx);
  }
  return last;
}

async function call(
  tools: Map<string, RegisteredTool>,
  name: string,
  params: Record<string, unknown>,
  cwd: string
): Promise<{ text: string; details: Record<string, unknown> }> {
  const tool = tools.get(name);
  if (!tool) throw new Error(`tool ${name} not registered`);
  const result = await tool.execute("call-1", params, undefined, undefined, { cwd });
  return { text: result.content[0].text, details: result.details };
}

describe("pi memory extension", () => {
  let project: TempProject;
  let ext: ExtensionHarness;
  let tools: Map<string, RegisteredTool>;

  beforeEach(async () => {
    project = await createTempProject(sessionTestFixture);
    ext = loadExtension();
    tools = ext.tools;
  });

  afterEach(async () => {
    await project.cleanup();
  });

  it("registers the four memory tools with prompt metadata", () => {
    expect([...tools.keys()].sort()).toEqual([
      "memory_delete",
      "memory_find",
      "memory_update",
      "memory_write"
    ]);
    for (const tool of tools.values()) {
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.promptSnippet).toBeTruthy();
      expect(tool.promptGuidelines?.join(" ")).toMatch(new RegExp(tool.name));
    }
  });

  it("supports write, find, update and delete end to end", async () => {
    const writeParams = {
      id: "session-test-entry",
      type: "ProjectKnowledge",
      title: "会话测试入口",
      description: "会话测试文件路径与运行命令",
      tags: ["testing", "session"],
      content:
        "## 测试路径\n- `tests/session/session.test.ts`\n\n## 运行命令\n- `npm run test:session`",
      source: "用户会话确认 + 读取测试文件",
      sources: ["tests/session/session.test.ts", "tests/测试说明.md"],
      origin: "user_confirmed"
    };
    const written = await call(tools, "memory_write", writeParams, project.root);
    expect(written.text).toContain(`Saved memory "session-test-entry" to:`);
    expect(written.text).toContain("session-test-entry.md");
    expect(written.details.path).toBe(
      path.join(project.bundleDir, "session-test-entry.md")
    );
    expect((await validateBundle(project.bundleDir)).ok).toBe(true);

    const duplicate = await call(tools, "memory_write", writeParams, project.root);
    expect(duplicate.text).toMatch(/^Error: .*already exists/);

    const found = await call(tools, "memory_find", { query: "运行命令" }, project.root);
    expect(found.text).toContain('Found 1 memory item(s) in project');
    expect(found.text).toContain("freshness: fresh");
    expect(found.text).toContain("npm run test:session");
    expect(found.text).toContain("origin: user_confirmed");
    expect(found.details.count).toBe(1);

    const empty = await call(tools, "memory_find", { query: "无关词条" }, project.root);
    expect(empty.details.count).toBe(0);

    await project.write(
      "tests/auth/test_session.ts",
      "// migrated session test\nexport {};\n"
    );
    const updated = await call(
      tools,
      "memory_update",
      {
        id: "session-test-entry",
        content:
          "## 测试路径\n- `tests/auth/test_session.ts`\n\n## 运行命令\n- `npm run test:auth`",
        sources: ["tests/auth/test_session.ts", "tests/测试说明.md"],
        source: "人工确认 + 重新读取迁移后的测试文件"
      },
      project.root
    );
    expect(updated.text).toContain('Updated memory "session-test-entry" at:');
    expect(updated.text).toContain("status: current");
    expect(updated.text).toContain("freshness: fresh");
    expect(updated.text).toContain("tests/auth/test_session.ts");

    await project.write(
      "tests/auth/test_session.ts",
      "// migrated session test changed again with more content\nexport {};\n"
    );
    const stale = await call(tools, "memory_find", { id: "session-test-entry" }, project.root);
    expect(stale.text).toContain("freshness: stale");
    expect(stale.text).toContain("WARNING: 来源已变化 (stale)");
    expect(stale.text).toContain("memory_update");

    const deleted = await call(tools, "memory_delete", { id: "session-test-entry" }, project.root);
    expect(deleted.text).toContain('Deleted memory "session-test-entry"');
    const missing = await call(tools, "memory_delete", { id: "session-test-entry" }, project.root);
    expect(missing.text).toContain("No memory with id");
  });

  it("reports tool errors as text instead of crashing", async () => {
    const result = await call(
      tools,
      "memory_write",
      {
        type: "ProjectKnowledge",
        title: "Bad source",
        content: "x",
        source: "test",
        sources: ["missing/file.ts"]
      },
      project.root
    );
    expect(result.text).toMatch(/^Error: .*do not exist/);
  });

  it("finds memories in other registered projects by id", async () => {
    const other = await createTempProject(sessionTestFixture);
    try {
      await call(
        tools,
        "memory_write",
        {
          id: "other-note",
          type: "ProjectKnowledge",
          title: "Other project note",
          content: "other content",
          source: "test"
        },
        other.root
      );
      const previous = process.env.PI_MEMORY_PROJECTS;
      process.env.PI_MEMORY_PROJECTS = other.root;
      try {
        const found = await call(
          tools,
          "memory_find",
          { id: "other-note", project: projectIdFromRoot(other.root) },
          project.root
        );
        expect(found.text).toContain("other-note");
        expect(found.text).toContain("other content");
      } finally {
        if (previous === undefined) delete process.env.PI_MEMORY_PROJECTS;
        else process.env.PI_MEMORY_PROJECTS = previous;
      }
    } finally {
      await other.cleanup();
    }
  });

  describe("deterministic hooks and explicit entry", () => {
    function ctx(overrides: Record<string, unknown> = {}) {
      return {
        cwd: project.root,
        hasUI: true,
        isIdle: () => true,
        ui: { notify: () => {} },
        ...overrides
      };
    }

    function toolResultEvent(
      toolName: string,
      input: Record<string, unknown>,
      isError = false
    ) {
      return {
        type: "tool_result",
        toolCallId: `call-${toolName}`,
        toolName,
        input,
        content: [],
        isError,
        details: undefined
      };
    }

    function beforeAgentStartEvent() {
      return {
        type: "before_agent_start",
        prompt: "do something",
        systemPrompt: "BASE PROMPT",
        systemPromptOptions: {}
      };
    }

    async function seedMemory(): Promise<void> {
      const written = await call(
        tools,
        "memory_write",
        {
          id: "session-test-entry",
          type: "ProjectKnowledge",
          title: "会话测试入口",
          description: "会话测试文件路径与运行命令",
          content: "## 正文不应出现在索引中\n- `npm run test:session`",
          source: "测试",
          sources: ["tests/session/session.test.ts"],
          origin: "user_confirmed"
        },
        project.root
      );
      expect(written.text).toContain('Saved memory "session-test-entry"');
    }

    it("injects a compact memory index into the system prompt before each agent run", async () => {
      const empty = await emit(ext, "before_agent_start", beforeAgentStartEvent(), ctx());
      expect(empty).toBeUndefined();

      await seedMemory();
      const injected = await emit(ext, "before_agent_start", beforeAgentStartEvent(), ctx());
      expect(injected.systemPrompt).toContain("BASE PROMPT");
      expect(injected.systemPrompt).toContain('<project-memory-index project="');
      expect(injected.systemPrompt).toContain("Trusted entries:");
      expect(injected.systemPrompt).not.toContain("Needs attention");
      expect(injected.systemPrompt).toContain(
        "- session-test-entry: 会话测试入口 — 会话测试文件路径与运行命令"
      );
      expect(injected.systemPrompt).toContain("freshness=fresh");
      expect(injected.systemPrompt).toContain("origin=user_confirmed");
      expect(injected.systemPrompt).toContain("tests/session/session.test.ts");
      expect(injected.systemPrompt).not.toContain("正文不应出现在索引中");

      await project.write(
        "tests/session/session.test.ts",
        "// changed after the memory was written\nexport {};\n"
      );
      const stale = await emit(ext, "before_agent_start", beforeAgentStartEvent(), ctx());
      expect(stale.systemPrompt).toContain("Needs attention");
      expect(stale.systemPrompt).toContain("- session-test-entry | freshness=stale; status=current; changed=tests/session/session.test.ts");
      expect(stale.systemPrompt).not.toContain("Trusted entries:");
      expect(stale.systemPrompt).not.toContain("会话测试入口");
      expect(stale.systemPrompt).not.toContain("会话测试文件路径与运行命令");
      expect(stale.systemPrompt).not.toContain("sources: tests/session/session.test.ts");
    });

    it("keeps untracked entries trusted and lists needs_review entries by id only", async () => {
      await seedMemory();
      await call(
        tools,
        "memory_write",
        {
          id: "release-note",
          type: "ProjectKnowledge",
          title: "发布检查清单",
          description: "发布前检查项",
          content: "run npm test",
          source: "用户确认",
          origin: "user_confirmed"
        },
        project.root
      );

      const untracked = await emit(ext, "before_agent_start", beforeAgentStartEvent(), ctx());
      expect(untracked.systemPrompt).toContain("Trusted entries:");
      expect(untracked.systemPrompt).toContain("- release-note: 发布检查清单 — 发布前检查项");
      expect(untracked.systemPrompt).toContain("freshness=untracked");

      const marked = await call(
        tools,
        "memory_update",
        {
          id: "release-note",
          status: "needs_review",
          title: "发布检查清单（旧标题）",
          description: "不应注入的旧摘要"
        },
        project.root
      );
      expect(marked.details.status).toBe("needs_review");
      expect(marked.details.freshness).toBe("untracked");

      const injected = await emit(ext, "before_agent_start", beforeAgentStartEvent(), ctx());
      const prompt: string = injected.systemPrompt;
      const trustedHeading = prompt.indexOf("Trusted entries:");
      const attentionHeading = prompt.indexOf("Needs attention");
      expect(trustedHeading).toBeGreaterThan(-1);
      expect(attentionHeading).toBeGreaterThan(trustedHeading);
      expect(prompt).toContain("- session-test-entry: 会话测试入口 — 会话测试文件路径与运行命令");
      expect(prompt).toContain("- release-note | freshness=untracked; status=needs_review");
      expect(prompt).not.toContain("发布检查清单");
      expect(prompt).not.toContain("不应注入的旧摘要");
    });

    it("reminds the model at agent_end when project files changed without a memory write", async () => {
      await emit(ext, "before_agent_start", beforeAgentStartEvent(), ctx());
      await emit(ext, "tool_result", toolResultEvent("write", { path: "src/app.ts", content: "x" }), ctx());
      await emit(
        ext,
        "tool_result",
        toolResultEvent("edit", {
          path: path.join(project.root, "tests/session/session.test.ts"),
          edits: []
        }),
        ctx()
      );
      await emit(ext, "tool_result", toolResultEvent("read", { path: "src/app.ts" }), ctx());
      await emit(ext, "tool_result", toolResultEvent("write", { path: ".pi/memory/ignored.md", content: "x" }), ctx());
      await emit(ext, "tool_result", toolResultEvent("write", { path: "../outside.ts", content: "x" }), ctx());
      await emit(ext, "tool_result", toolResultEvent("write", { path: "src/failed.ts", content: "x" }, true), ctx());

      await emit(ext, "agent_end", { type: "agent_end", messages: [] }, ctx());
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(ext.sentMessages).toHaveLength(1);
      const [{ message, options }] = ext.sentMessages;
      expect(message.customType).toBe("memory-capture-reminder");
      expect(message.display).toBe(false);
      expect(message.content).toContain("src/app.ts");
      expect(message.content).toContain("tests/session/session.test.ts");
      expect(message.content).not.toContain("ignored.md");
      expect(message.content).not.toContain("outside.ts");
      expect(message.content).not.toContain("failed.ts");
      expect([...message.details.files].sort()).toEqual([
        "src/app.ts",
        "tests/session/session.test.ts"
      ]);
      expect(options).toEqual({ triggerTurn: true });

      await emit(ext, "agent_end", { type: "agent_end", messages: [] }, ctx());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(ext.sentMessages).toHaveLength(1);
    });

    it("skips the reminder when a memory tool was used or nothing in the project changed", async () => {
      await emit(ext, "before_agent_start", beforeAgentStartEvent(), ctx());
      await emit(ext, "tool_result", toolResultEvent("edit", { path: "src/app.ts", edits: [] }), ctx());
      await emit(
        ext,
        "tool_result",
        toolResultEvent("memory_write", { id: "x", title: "x" }),
        ctx()
      );
      await emit(ext, "agent_end", { type: "agent_end", messages: [] }, ctx());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(ext.sentMessages).toHaveLength(0);

      await emit(ext, "before_agent_start", beforeAgentStartEvent(), ctx());
      await emit(ext, "tool_result", toolResultEvent("read", { path: "src/app.ts" }), ctx());
      await emit(ext, "agent_end", { type: "agent_end", messages: [] }, ctx());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(ext.sentMessages).toHaveLength(0);
    });

    it("does not trigger a reminder when no UI is available (print/headless mode)", async () => {
      await emit(ext, "before_agent_start", beforeAgentStartEvent(), ctx({ hasUI: false }));
      await emit(ext, "tool_result", toolResultEvent("write", { path: "src/app.ts", content: "x" }), ctx({ hasUI: false }));
      await emit(ext, "agent_end", { type: "agent_end", messages: [] }, ctx({ hasUI: false }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(ext.sentMessages).toHaveLength(0);
    });

    it("exposes an explicit /memory command for listing and remembering notes", async () => {
      const command = ext.commands.get("memory");
      expect(command).toBeTruthy();
      const notifications: Array<{ message: string; type?: string }> = [];
      const commandCtx = {
        cwd: project.root,
        ui: {
          notify: (message: string, type?: string) => {
            notifications.push({ message, type });
          }
        }
      };

      await command!.handler("", commandCtx);
      expect(notifications.at(-1)?.message).toContain("No project memories");

      await command!.handler("remember 发布前必须运行测试", commandCtx);
      expect(notifications.at(-1)?.message).toMatch(/Saved memory "note-[a-z0-9]+" to:/);
      expect(notifications.at(-1)?.type).toBe("info");

      await command!.handler("add Always run tests with npm test", commandCtx);
      expect(notifications.at(-1)?.message).toContain(
        'Saved memory "always-run-tests-with-npm-test" to:'
      );
      expect((await validateBundle(project.bundleDir)).ok).toBe(true);

      const found = await call(tools, "memory_find", { query: "发布前" }, project.root);
      expect(found.text).toContain("发布前必须运行测试");
      expect(found.text).toContain("origin: user_confirmed");
      expect(found.text).toContain("/memory remember");

      await command!.handler("list", commandCtx);
      expect(notifications.at(-1)?.message).toContain("Project memories (2)");
      expect(notifications.at(-1)?.message).toContain("always-run-tests-with-npm-test");

      await command!.handler("bogus", commandCtx);
      expect(notifications.at(-1)?.type).toBe("warning");
      expect(notifications.at(-1)?.message).toContain("Usage: /memory");
    });
  });
});
