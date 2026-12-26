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

## 作业验证证据

- 验证日期：2026-12-26
- 运行目录：仓库根目录 `D:\develop\pi-long-term-memory`
- 运行环境：pi 0.74.2，provider `deepseek`，model `deepseek-v4-flash`；API key 通过环境变量 `DEEPSEEK_API_KEY` 传入（不写入仓库，截图中已脱敏）
- 运行方式：每一步都以独立的 headless pi 进程执行，完整 JSON 事件流保存在 `evidence/logs/step1.jsonl`、`step2.jsonl`、`step3.jsonl`：

```bash
DEEPSEEK_API_KEY=*** node_modules/.bin/pi -p "<提示词>" \
  --provider deepseek --model deepseek-v4-flash --mode json
```

### 验证 1：把测试路径与运行命令写入长期记忆

提示词：

```text
读取当前项目的会话测试文件和测试说明，将测试路径和运行命令保存到项目长期记忆，附上来源。返回实际保存路径。
```

验证过程与结果：

- pi 调用 `memory_find` 确认当时项目尚无记忆，随后读取 `login_demo/tests/session/session.test.ts`、`login_demo/tests/测试说明.md`、`login_demo/package.json`，并实际运行 `cd login_demo && npm run test:session`（6 个测试通过）。
- pi 调用 `memory_write` 写入记忆 `session-test-entry`，OKF bundle 位于 `.pi/memory/`，同时更新了 `index.md` 与 `log.md`。
- 实际保存路径：`.pi/memory/session-test-entry.md`（即 `D:\develop\pi-long-term-memory\.pi\memory\session-test-entry.md`）。
- 记录的测试路径：`login_demo/tests/session/session.test.ts`；运行命令：在 `login_demo/` 下执行 `npm run test:session`（等价 `npx vitest run tests/session/session.test.ts`）。
- 来源：`source` 字段写明依据，`sources` 登记了上述 3 个文件及各自 sha256；`status: current`，读取时 `freshness: fresh`。

运行截图（建库结果）：

![验证 1：写入长期记忆并返回实际保存路径](evidence/01-memory-write.png)

截图文件：[evidence/01-memory-write.png](evidence/01-memory-write.png)

### 验证 2：关闭会话后启动全新会话读取并核对记忆

提示词：

```text
从当前项目长期记忆中查找会话测试入口，再核对当前文件是否存在。
```

验证过程与结果：

- 启动全新的 pi 进程（未使用 `--continue` / `--resume`，属于新会话），pi 从系统提示自动注入的记忆索引定位到 `session-test-entry`，并调用 `memory_find(id: "session-test-entry")` 读取全文。
- `memory_find` 返回 `freshness: fresh (tracked sources match recorded hashes)`、`status: current`、`origin: user_confirmed`。
- pi 核对当前文件：`login_demo/tests/session/session.test.ts`（3797 字节）与 `login_demo/tests/测试说明.md`（1035 字节）均存在且与记忆记录一致；`login_demo/package.json` 第 11 行仍为 `"test:session": "vitest run tests/session/session.test.ts"`。

运行截图（全新会话查询与文件核对）：

![验证 2：全新会话读取并核对长期记忆](evidence/02-fresh-session-verify.png)

截图文件：[evidence/02-fresh-session-verify.png](evidence/02-fresh-session-verify.png)

### 验证 3：制造 login_demo 项目变化并更新旧记忆

提示词：

```text
将会话测试迁移到 tests/auth/test_session.ts，同步修改测试说明，运行新测试命令。根据实际结果更新原来的长期记忆。
```

实际实施的项目改动：

- 将会话测试从 `login_demo/tests/session/session.test.ts` 迁移到 `login_demo/tests/auth/test_session.ts`，删除旧的 `tests/session/` 目录。
- 修改 `login_demo/package.json`：`"test:session"` 改为 `vitest run tests/auth/test_session.ts`。
- 同步修改 `login_demo/tests/测试说明.md`：测试文件路径、等价运行命令均更新为 `tests/auth/test_session.ts`，并补充命名与配置说明。
- 新增 `login_demo/vitest.config.mts`：由于 `test_session.ts` 不符合 Vitest 默认的 `*.test.ts` / `*.spec.ts` 匹配规则，在 `test.include` 中显式加入 `tests/auth/test_session.ts`。
- 首次按新命令运行因 `No test files found` 失败，补充 `vitest.config.mts` 后 `npm run test:session` 与 `npm test` 均通过（1 个测试文件，6 个测试）。

记忆更新结果：

- pi 调用 `memory_update(id: "session-test-entry")` 更新原条目：测试路径改为 `login_demo/tests/auth/test_session.ts`，运行命令改为 `npm run test:session`（等价 `npx vitest run tests/auth/test_session.ts`），并补充 `vitest.config.mts` 的说明。
- `sources` 更新为当前真实存在的 4 个文件并重新计算 sha256：`login_demo/tests/auth/test_session.ts`、`login_demo/tests/测试说明.md`、`login_demo/package.json`、`login_demo/vitest.config.mts`；`status: current`，`freshness: fresh`，`log.md` 追加一条 `update` 记录。
- 事后执行 `npm run memory:sync`：`1 memories — 1 unchanged, 0 changed, 0 missing, 0 untracked; 0 newly marked; 0 pending`。

运行截图（迁移改动、测试结果与记忆更新）：

![验证 3：项目变化后更新长期记忆](evidence/03-change-and-update-memory.png)

截图文件：[evidence/03-change-and-update-memory.png](evidence/03-change-and-update-memory.png)
