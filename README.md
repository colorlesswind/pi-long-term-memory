# pi-long-term-memory

为 pi agent 框架提供的跨会话项目长期记忆系统：以符合 [OKF（Open Knowledge Format）](https://github.com/GoogleCloudPlatform/knowledge-catalog) 的 Markdown 知识包持久化，通过 pi 扩展注册 `memory_write / memory_find / memory_update / memory_delete` 四个工具，并提供按需运行的项目记忆同步脚本。

pi 本身作为 npm 依赖使用（`@earendil-works/pi-coding-agent`），本仓库不改动 pi 源码，而是通过 `.pi/extensions/memory/index.ts` 扩展文件接入。

## 目录结构

```
.pi/extensions/memory/index.ts   pi 扩展：注册 4 个记忆工具（jiti 直接加载 TS）
.pi/memory/                      当前项目的 OKF 记忆 Bundle（由工具生成）
src/memory/
  types.ts                       MemoryEntry / MemoryStore 等类型与接口
  project.ts                     projectId 推导与多项目注册表
  okf/frontmatter.ts             YAML frontmatter 解析 / 序列化（保留未知键）
  okf/concepts.ts                概念文件读写、来源 hash、读取时新鲜度校验
  okf/index-log.ts               维护 OKF 保留文件 index.md / log.md
  okf/validator.ts               OKF 结构合规校验
  okf/bundle-store.ts            OkfBundleStore：MemoryStore 的 Markdown+OKF 实现
  sync/sync-service.ts           同步核心：检测来源变更、标记 needs_review、报告
  sync/headless-pi.ts            以 headless pi 改写 needs_review 记忆
  service.ts                     便捷装配
src/cli/memory-sync.ts           同步脚本入口（TS）
login_demo/                      课程登录会话项目（记忆系统的使用场景）
  tests/session/session.test.ts  会话测试
  tests/测试说明.md              测试说明
tests/                           本仓库单元/集成测试（vitest）
```

## 安装

```bash
# 仓库根目录（记忆系统 + pi）
npm install

# login_demo
cd login_demo && npm install && npm run test:session && cd ..
```

## 快速开始

pi 需要在仓库根目录启动（这样项目记忆 bundle 位于本仓库 `.pi/memory/`，扩展位于 `.pi/extensions/memory/index.ts` 被自动发现）。

```bash
# 需先为 pi 配置可用的模型供应商（pi 内 /login 或环境变量 API key）
npx pi
```

会话开始后，pi 会自动加载记忆扩展。四个工具的职责：

| 工具 | 作用 |
|---|---|
| `memory_write` | 写入一条新记忆（必填 `type/title/content/source`），登记 `sources` 并逐文件记录 sha256，返回实际保存路径，更新 `index.md` / `log.md` |
| `memory_find` | 按项目查找并读取记忆（`query/id/tags/type`，默认当前项目），读取时懒校验来源新鲜度并返回 `freshness: fresh/stale/missing/untracked` |
| `memory_update` | 更新指定记忆的字段与正文，重新计算 `sources` hash，刷新 `timestamp/verifiedAt`，默认 `status: current`，写 `log.md` |
| `memory_delete` | 删除记忆概念文件，更新 `index.md` 与 `log.md` |

OKF 约定：一个 Bundle 即 `.pi/memory/` 文件夹，每条记忆是一个 `.md` 概念（路径即概念 ID）；frontmatter 中 `type` 为唯一强制字段，其余使用 OKF 推荐字段（`title/description/resource/tags/timestamp`）及自定义扩展键（`project/source/origin/status/verifiedAt/sources`）；`index.md` 与 `log.md` 为保留文件；未知字段在更新时原样保留。

### 扩展的确定性 hook 层

除四个按需工具外，扩展还通过 pi 生命周期事件提供确定性行为：

- **记忆索引强制注入**（`before_agent_start`）：每次用户提交 prompt、agent loop 开始前，读取当前项目记忆，把摘要作为 `<project-memory-index>` 区块追加到本轮 system prompt（不含正文；总计最多 30 条 / 4000 字符）。索引分区注入：
  - **可信区**（`fresh` 或 `untracked` 且 `status: current`）：包含 `id / title / description / freshness / status / origin / sources`，按时间倒序；
  - **待核对区**（`stale / missing` 或 `status: needs_review`）：单独成段并标注不可作为事实，只列 `id / freshness / status / changed`（不注入标题、描述、sources，避免把过期语义推进强制上下文），上限 10 条、使用剩余预算，按时间倒序。
  
  模型开局即可看到有哪些可信记忆与哪些待核对项，正文仍由 `memory_find` 按需读取。
- **改动收尾提醒**（`tool_result` + `agent_end`）：跟踪本轮成功的 `edit / write` 对项目源文件的改动（排除 `.pi/memory`、`.git` 与项目外路径）；若本轮结束时改过源文件但没有调用 `memory_write / memory_update / memory_delete`，且处于交互模式（`hasUI`），扩展会在 agent 空闲时以 `display: false` 注入 `memory-capture-reminder` 消息并触发一次收尾对话，提示模型对已确认的改动走 `memory_write / memory_update`（并明确要求猜测/琐碎改动不要写入）。每轮最多提醒一次，避免循环；print/headless 模式不触发。
- **显式入口 `/memory`**：`/memory` 或 `/memory list` 列出当前项目记忆（含 freshness）；`/memory remember <text>` 直接将用户确认的内容保存为 `origin: user_confirmed` 的记忆。

## 同步脚本 `memory:sync`

当项目文件被**手动修改**后，用它检测所有记忆登记的来源文件是否变化，并让记忆随之更新。默认**只检测 + 标记 + 报告**，不会改写记忆语义：

```bash
npm run memory:sync
# 可选参数：
npm run memory:sync -- --json
npm run memory:sync -- --id session-test-entry --fix        # 人工确认后，调 headless pi 改写指定条目
npm run memory:sync -- --fix --model openai/gpt-4o          # 可按需指定 provider/model
```

行为：

1. 遍历 `.pi/memory` 中每条记忆，对其 `sources[]` 逐个重新计算 sha256，与记录值比对。
2. 有变更或缺失来源的记忆被标记为 `status: needs_review` 并写入 `log.md`（记录旧/新 hash）。
3. 输出报告。退出码：`0` 全部最新 / `2` 有待处理项 / `1` 异常。
4. 人工确认后运行 `--fix`：对每条 `needs_review` 记忆调用 headless pi 改写记忆（`pi -p <prompt> --mode json --no-session --no-extensions -e <扩展> --tools read,grep,find,ls,memory_*`，只允许只读内置工具 + 记忆工具，不允许修改项目文件），改写后复查所有记忆是否恢复 `current`。

环境变量：`PI_MEMORY_PROJECTS`（逗号分隔，注册额外项目根目录，支持跨项目 `memory_find(project=...)`）、`PI_MEMORY_PI_CLI`（覆盖 pi CLI 路径）、`PI_MEMORY_EXTENSION`（覆盖扩展路径）。

## 为向量库 / SQL 预留的扩展点

所有存储都实现异步接口 `MemoryStore`（`write / find / read / update / delete`，均按 `projectId` 隔离）。后续增加 `VectorStore` / `SqlStore` 并组合为 `HybridStore` 做混合搜索时，pi 扩展与 CLI 无需改动；多项目通过 `ProjectRegistry` 注册根目录即可扩展。

## 作业验证步骤

以下步骤在仓库根目录执行（先确保 `npx pi` 可用并已配置模型）。

**步骤 1：写入持久化记忆**

```text
读取当前项目的会话测试文件和测试说明，将测试路径和运行命令保存到项目长期记忆，附上来源。返回实际保存路径。
```

预期：pi 调用 `memory_write`（工具返回 `Saved memory "session-test-entry" to: <仓库>/.pi/memory/session-test-entry.md` 并更新 `index.md` / `log.md`），可截图建库结果。

**步骤 2：关闭会话，启动全新会话读取并核对**

重新启动 `npx pi` 后执行：

```text
从当前项目长期记忆中查找会话测试入口，再核对当前文件是否存在。
```

预期：pi 调用 `memory_find` 读取记忆（含 `freshness: fresh`），再对照 `login_demo/tests/session/session.test.ts` 与 `login_demo/tests/测试说明.md` 确认存在。

**步骤 3：制造项目变化并更新旧记录**

先把会话测试迁移到 `login_demo/tests/auth/test_session.ts` 并同步修改测试说明与 `login_demo/package.json` 的 `test:session` 脚本，然后在 pi 中执行（作业原指令中的 python 路径已按本项目调整为 TS 路径）：

```text
将会话测试迁移到 tests/auth/test_session.ts，同步修改测试说明，运行新测试命令。根据实际结果更新原来的长期记忆。
```

另外可演示同步脚本入口：

```bash
npm run memory:sync                         # 检测到旧来源缺失，标记 needs_review 并报告
npm run memory:sync -- --fix --id session-test-entry   # 人工确认后由 headless pi 改写记忆
```

## 测试

```bash
npm test             # 本仓库 43 个测试：frontmatter、OKF 校验、store CRUD/新鲜度、sync、headless pi、扩展工具/钩子/命令、CLI
npm run typecheck    # 类型检查

cd login_demo && npm run test:session   # login_demo 会话测试（6 个）
```
