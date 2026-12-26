---
type: ProjectKnowledge
title: login_demo 会话测试入口与运行命令
description: login_demo 会话测试路径为 login_demo/tests/auth/test_session.ts，在 login_demo 目录下运行 npm run test:session（等价 npx vitest run tests/auth/test_session.ts），由 vitest.config.mts 的 include 显式纳入
resource: login_demo/tests/auth/test_session.ts
tags:
  - login_demo
  - session-test
  - vitest
  - test-command
timestamp: 2026-12-26T08:43:07.960Z
project: pi-long-term-memory
source: 用户会话确认迁移要求 + 读取 login_demo/tests/测试说明.md、login_demo/tests/auth/test_session.ts、login_demo/package.json、login_demo/vitest.config.mts，并实际在 login_demo 下运行 npm run test:session 与 npm test 验证通过（6 tests）
origin: user_confirmed
status: current
verifiedAt: 2026-12-26T08:43:07.960Z
sources:
  - path: login_demo/tests/auth/test_session.ts
    sha256: fadb32fd329b311e112f057b5bbdf756a540208f8a3888c9702c97e4fb5f6efa
    size: 3797
    mtimeMs: 1798255788399
  - path: login_demo/tests/测试说明.md
    sha256: 26c0c9a51008a7fd4d8315d2a6d63e30548f9fabe0396b54dd5e29d69fbf557c
    size: 1140
    mtimeMs: 1798274583992
  - path: login_demo/package.json
    sha256: ef96e946312702dbc9e697d3da60a7d395df8c97d4960419226a2edc94892542
    size: 625
    mtimeMs: 1798274574862
  - path: login_demo/vitest.config.mts
    sha256: 1a3184afd91c973df8d4e0e16f0bce12d2df87f710165dec3d21557e85f08861
    size: 183
    mtimeMs: 1798274578410
---

## 会话测试入口

- 测试文件：`login_demo/tests/auth/test_session.ts`（在 login_demo 项目内相对路径 `tests/auth/test_session.ts`；原路径 `tests/session/session.test.ts` 已迁移删除）
- 测试说明：`login_demo/tests/测试说明.md`
- 测试框架：Vitest；通过 `createApp()` 在 `127.0.0.1` 随机端口启动临时 HTTP 服务
- 命名说明：文件名 `test_session.ts` 不符合 Vitest 默认的 `*.test.ts`/`*.spec.ts` 匹配规则，因此 `login_demo/vitest.config.mts` 中 `test.include` 显式加入了 `tests/auth/test_session.ts`（同时保留 `tests/**/*.test.ts` 与 `tests/**/*.spec.ts`）

## 运行命令（在 `login_demo/` 目录下执行）

```bash
npm run test:session
# 等价写法
npx vitest run tests/auth/test_session.ts
# 运行全部测试
npm test
```

`login_demo/package.json` 中定义 `"test:session": "vitest run tests/auth/test_session.ts"`。

## 覆盖范围

- `GET /health` 健康检查
- `POST /api/login` 正确凭证登录并签发 `demo-token.*` 会话 token
- 携带 token 访问 `GET /api/profile` 返回当前用户
- 错误密码/未知用户 401，缺少 email/password 400，缺失或非法 token 401

## 环境要求

Node.js 18+，已在 `login_demo/` 执行 `npm install`。实测 `npm run test:session` 与 `npm test` 均通过（1 个测试文件，6 个测试）。
