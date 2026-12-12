# Agent Hub — 轻量多 CLI Agent 协作主控台设计文档

日期：2026-12-08  
仓库根目录用 `./` 表示。

## 1. 目标与角色分工

- **人类（唯一人工审批闸门）**：提出需求、审核架构方案与子任务拆解、点击「批准并自动执行」或「打回修改」。批准后只要三道自动门禁全绿即自动合并到本地目标分支（绝不自动 `git push`）。
- **架构师 / 监工（混合模式）**：平时由 Antigravity 通过 MCP/API 接入当主架构师与监工；也支持在主控台直接点选本地 CLI（Codex / Kimi / agy）顶班出方案。
- **工人池（Engine 与 Profile 分离）**：
  - 底层引擎：`codex`、`kimi`、`agy`、`custom`
  - 上层实例：同一引擎可注册多个 Worker Profile（不同角色提示词、模型、推理强度、权限、`env`/`$CODEX_HOME` 账号隔离、`max_concurrency`、`fallback_chain`）。
- **共享文档**：本机思源笔记（SiYuan Notes）指定笔记本（如 `AgentHub`）双向实时同步。

## 2. 技术栈与目录结构

- **运行环境**：Windows 原生 + Node.js v24 + TypeScript
- SQLite 数据库和附件默认存放在 `./data/`，Git 工作树默认存放在 `./worktrees/`。
- **后端**：Fastify + WebSocket（实时流日志）+ MCP Server（`@modelcontextprotocol/sdk`）
- **前端**：React + Vite + Tailwind CSS（极简三栏审批控制台）

```text
./
├── docs/plans/2026-12-08-agent-hub-design.md
├── data/                    # 数据库与运行文件，Git 已忽略
├── worktrees/               # 受管 Git 工作树，Git 已忽略
├── server/                  # 后端 API、数据库、CLI 适配器与任务调度
│   └── src/
│       ├── index.ts         # Fastify HTTP + WS server + static web serving
│       ├── db.ts            # node:sqlite schema, migrations, seed data
│       ├── types.ts         # Shared domain types
│       ├── git.ts           # Git worktree, diff, owned-paths check, local merge
│       ├── quota.ts         # Error classifier (RATE_LIMITED / QUOTA_EXHAUSTED / AUTH / TASK)
│       ├── adapters/        # CLI 适配器
│       ├── orchestrator.ts  # DAG wave scheduler, failover handoff, verify & auto-merge
│       └── siyuan.ts        # (Phase 2) SiYuan Notes bidirectional sync
└── web/                     # React + Vite 工作台
```

## 3. 核心状态机

```text
NEW -> PLANNING -> PENDING_APPROVAL (★ 唯一人工闸门 ★)
                     ├─ 打回 -> PLANNING
                     └─ 批准 -> RUNNING (DAG 波次 + Git Worktree 并发)
                                  └─ VERIFYING (路径白名单 + 交叉 Review + 构建/测试)
                                       ├─ 未通过 (≤ max_retries) -> resume 自动返工
                                       ├─ 额度耗尽 -> fallback_chain 无损交接 / PAUSED_QUOTA
                                       ├─ 冲突或超限 -> PAUSED_ATTENTION
                                       └─ 全绿 -> 自动合并到本地目标分支 -> DONE
```

## 4. 额度耗尽与无损接力

- 适配器识别错误类型：`RATE_LIMITED`（退避重试）、`QUOTA_EXHAUSTED`（熔断进入 `COOLDOWN`）、`AUTH_EXPIRED`（标红提示重登）、`TASK_ERROR`（正常返工）。
- 熔断后按 `fallback_chain` 自动切同引擎备用实例或跨引擎接盘，并将**原任务契约 + 当前 Worktree `git status / git diff` + 最后 50 行日志**拼装成《交接单》喂给接盘工人，在原 Worktree 原地续写。
- 全池耗尽时进入 `PAUSED_QUOTA`，保留现场，恢复后一键续跑。

## 5. 分期路线

- **Phase 0（最小自举骨架 — 当前）**：
  - `server/`：SQLite 存储 + 仓库/工人/任务 CRUD + Codex/Kimi/agy 适配器 + 额度分类器 + Git Worktree 隔离调度与本地合并 + WebSocket 实时日志流
  - `web/`：三栏审批与监工界面（新建需求、提交/审核方案、查看工人状态与实时日志、批准自动执行）
  - 自举时选择当前仓库，在工人实例池添加 `codex-main` 并填写本机 Codex 命令路径，再派发开发任务。
- **Phase 1（完善多波次调度 & 三道自动门禁）**：
  - DAG 波次依赖执行、文件白名单强校验、跨引擎自动 Review、仓库校验命令自动返工、多实例并发与降级交接单完善
- **Phase 2（思源笔记双向同步 + MCP Server）**：
  - 思源 HTTP API 双向同步（防覆盖保护）+ `@modelcontextprotocol/sdk` MCP Server 供 Antigravity 直连操作
