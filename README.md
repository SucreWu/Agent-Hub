# Agent Hub

Agent Hub 是一个本地 AI 编程工作台。只需装好 **Codex、Kimi Code 或 Antigravity CLI** 中的一个，就能从需求开始，先审方案，再让 AI 改代码。

你决定每个子任务由谁执行、能改哪些文件。Agent Hub 在独立的 Git 工作树中并行执行子任务，检查通过后合入本地目标分支。**是否推送到远端由你决定。**

[快速开始](#快速开始) · [第一个任务](#第一个任务) · [使用指南](docs/guide.md) · [开发与配置](#开发与配置)

![Agent Hub 总看板，两个任务正在执行，连线显示各子任务分配给了哪些 CLI 实例](docs/images/board.png)

*总看板上的亮线表示正在执行的子任务。图中「草稿自动保存与恢复」由 Codex 和 Kimi 并行处理。所有截图均使用演示数据。*

## 快速开始

准备好 **Node.js 24**、npm 和支持 `git worktree` 的 Git。用启动 Agent Hub 的系统账号登录一个 CLI，已有登录可直接复用。[安装与登录说明](docs/guide.md#安装与登录)

在本仓库根目录运行以下命令，启动后打开 [http://127.0.0.1:3890](http://127.0.0.1:3890)。

```sh
npm ci
npm run build
npm start
```

Windows 用户运行 `npm ci` 后也可以双击 [start-agent-hub.bat](start-agent-hub.bat) 构建并启动，使用 [stop-agent-hub.bat](stop-agent-hub.bat) 停止服务。

### 接入一个 CLI

在 **设置 → 工人实例池** 配置一个实例。下列 ID 对应「新建需求」里的自动规划选项。

| 已登录的 CLI | 实例 ID | 配置方式 |
| --- | --- | --- |
| Codex | `codex-main` | 新增实例，选择 Codex，填写命令路径 |
| Kimi Code | `kimi-coder` | 新增实例，选择 Kimi，填写命令路径 |
| Antigravity CLI | `agy-coder` | 编辑预置实例，确认命令路径并启用 |

初次使用建议将并发上限设为 `1`。如果需要修改代码，权限选 **工作区可写**。保存后打开 **聊天窗口**，选择该实例发一条消息，确认它能正常回复。[查找命令路径或恢复实例](docs/guide.md#配置工人实例)

## 第一个任务

先选一个可信的本地 Git 仓库，确认已配置 Git 提交身份，整理好工作区中的未提交改动。可以先在单独的本地分支试跑。

1. **添加仓库。** 在 **设置 → 受管仓库** 选择项目，确认默认分支，填写项目实际可用的校验命令，例如 `npm test`。
2. **新建需求。** 选择仓库和目标分支，填写需求与验收标准。在 **架构师驱动** 中选择刚配置的 CLI，点击 **创建**。
3. **审核方案。** 在 **方案与分工** 核对每项任务的工人、执行顺序和允许路径。在 **审批与控制** 确认目标分支、基线和验收命令，再点击 **批准方案并自动执行**。只有一个实例时，可将子任务都分配给它。
4. **检查结果。** 在 **实时日志** 跟踪进度。任务完成后，打开 **Diff 与验收** 核对改动、审查结论、命令结果和本地合入提交。

| [方案与分工](docs/guide.md#审批方案) | [Diff 与验收](docs/guide.md#核对交付结果) |
| --- | --- |
| [![标签筛选需求的技术方案、两波子任务和审批面板](docs/images/approval.png)](docs/images/approval.png) | [![目录定位修复的代码差异、命令结果与只读审查结论](docs/images/delivery.png)](docs/images/delivery.png) |

> **批准前请确认验收条件。** 未配置验收命令时，需要明确同意跳过命令验证。包含 `verify` 子任务的方案必须配置命令。工作树只隔离文件改动，CLI 和仓库脚本仍可能使用当前系统账号的权限。

执行遇阻时，可在 **监工对话** 中分析日志、确认返工或转派任务。详见 [暂停、返工与恢复](docs/guide.md#暂停返工与恢复)。工作台也支持 [独立聊天](docs/guide.md#聊天与笔记) 以及**可选的** [思源笔记同步](docs/guide.md#思源笔记同步)（不安装思源笔记不影响任何核心功能）。

## 开发与配置

开发时在两个终端分别运行 `npm run dev:server` 和 `npm run dev:web`。打开 [http://localhost:5173](http://localhost:5173)，Vite 默认将 API 和 WebSocket 转发到本机 `3890` 端口。运行 `npm test` 执行前后端测试。

- [前端](web/src) 使用 React 和 Vite。[后端](server/src) 使用 Fastify 和 Node.js 内置 SQLite。
- [运行配置与升级](docs/guide.md#运行配置与升级) 介绍监听端口、数据目录、工作树位置和旧任务迁移。
- [接口约定](docs/guide.md#接口约定) 说明方案版本、审查结果和监工动作回执。

## 许可证

[GNU Affero General Public License v3.0](LICENSE)
