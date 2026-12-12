# Agent Hub

**Agent Hub** 是一个本地 AI 编程工作台，把需求规划、方案审批、Git Worktree 隔离执行和验收合并串联起来。只装 **Codex、Kimi Code 或 Antigravity CLI 中的任意一个**，就可以开始使用。每个 CLI 使用你在本机完成的登录授权。

---

## 核心特性

- **多 CLI 统一管理**：界面支持配置 Codex、Kimi Code 和 Antigravity CLI 实例，可为工人独立设置命令路径、模型、权限模式、并发上限、环境变量和系统提示词。自定义命令行工具可通过 API 接入。
- **方案先行与版本化审批**：先生成 Markdown 技术方案和按波次组织的子任务，再由用户核对分工。批准与打回均绑定方案版本。
- **Git Worktree 隔离与安全合并**：
  - 每个子任务在独立的工作树和分支中运行，互不干扰。
  - 执行完成后自动核对相对基线提交的完整改动与 `ownedPaths` 路径白名单，并生成 Diff 供审查。
  - 已审查的子任务按波次合入集成分支。配置了验收命令时，Agent Hub 会在合并候选上执行校验，通过后才更新任务目标分支。推送由开发者自行执行。
  - 遇到合并冲突时，支持指派具备写权限的 CLI 在独立工作树中自动解冲突并复核。
- **监工对话与现场干预**：内置任务级/子任务级「监工对话」，支持流式查看回复、上传图片/文件附件，并可在对话中直接发起**返工**、**转派工人**或**更新方案**等受控动作。
- **独立聊天**：无需建单即可选择本地 CLI 聊天。生成期间可排队发送，支持同轮追加的实例也可接收补充消息。
- **总看板与实时日志**：提供全局任务总看板（Mission Board）、WebSocket 实时事件推送，以及按任务/子任务筛选的实时日志视图。
- **思源笔记集成（可选）**：支持将任务与思源笔记本分组关联，一键推送需求/方案/验收报告或从思源拉取文档快照，支持批量同步。
- **本地单机可靠运行**：使用 Node.js 内置 SQLite（WAL 模式）持久化状态，具备单实例数据目录锁与异常重启后的中断恢复机制。

---

## 环境要求

- **Node.js 和 npm**。推荐使用项目验证过的 Node.js 24，后端使用 `node:sqlite`。
- **Git**，支持 `git worktree`。执行和合并任务需要在目标仓库中配置 Git 提交身份。
- **一个已登录的 CLI**，从下表任选其一。
- **操作系统**。Windows 提供一键启停脚本，macOS 和 Linux 可通过 `npm` 命令启动。

---

## 快速开始

### 1. 安装并登录一个 CLI

| CLI | 在本机终端如何登录 | 在 Agent Hub 配置的实例 |
| --- | --- | --- |
| Codex | 可用 `npm install -g @openai/codex` 安装。运行 `codex login`，在浏览器授权 ChatGPT 账号，再用 `codex login status` 查看状态。[安装](https://github.com/openai/codex#quickstart) · [登录](https://learn.chatgpt.com/docs/auth?surface=cli) | 新增 `codex-main` |
| Kimi Code | 安装后运行 `kimi`，在交互界面输入 `/login`，选择 **Kimi Code**。打开终端提示的官方授权链接，用自己的账号登录并输入设备码。页面若提供扫码入口，也可按页面提示操作。[安装与登录](https://www.kimi.ai/help/kimi-code/cli-getting-started) | 新增 `kimi-coder` |
| Antigravity CLI | 安装后运行 `agy`，按提示在浏览器完成 Google 账号授权。[安装](https://antigravity.google/docs/getting-started/?app=antigravity&tab=cli) · [登录](https://antigravity.google/docs/install/?tab=cli) | `agy-coder`，预置状态为禁用 |

需要跨设备登录 Codex 时，在 ChatGPT 安全设置或工作区权限中启用设备码授权，再运行 `codex login --device-auth`。扫码、浏览器授权和设备码都在各 CLI 的官方流程里完成。Agent Hub 使用本地 CLI 保存的授权，请用同一个系统用户和 CLI 配置目录启动服务。 [Codex 官方认证说明](https://learn.chatgpt.com/docs/auth?surface=cli)

### 2. 启动 Agent Hub

下载或克隆本仓库，在项目根目录运行下面的命令。

```sh
npm ci
npm run build
npm start
```

启动成功后在浏览器打开 [本地工作台](http://127.0.0.1:3890)。Windows 安装完依赖后也可以双击 `start-agent-hub.bat`，脚本会构建并启动服务。用 `stop-agent-hub.bat` 停止服务，两个脚本均支持 `--no-pause`。

### 3. 在页面上接入刚登录的 CLI

1. 打开 **设置 → 工人实例池**。使用 Codex 或 Kimi 时，点击 **新增实例** 并选中对应引擎。实例 ID 填 `codex-main` 或 `kimi-coder` 即可使用新建需求中的对应自动规划选项。使用 agy 时，编辑预置的 `agy-coder`。
2. 在 **CLI 命令路径** 填入本机的可执行文件路径。Codex 和 Kimi 都必须显式填写。模型和推理强度可以先沿用默认。首次跑任务可将并发上限设为 `1`，需要改代码时选择 **工作区可写**。
3. 保存后，如果所选实例显示禁用或认证过期，先在该 CLI 的终端确认已登录，再点击页面顶部的该实例名称，将状态重置为可用。只用 `agy` 时也可以这样启用 `agy-coder`。
4. 先在 **聊天窗口** 选该实例发一条简单消息，确认 Hub 确实能调用它。Kimi 聊天会要求确认按本机账号权限运行，请阅读界面说明后再发送。

Windows 可以用 PowerShell 查看安装位置，再把输出中的 **Source** 填进设置。Codex 可使用 `codex.exe` 或 `codex.cmd`。Kimi 和 agy 的聊天入口请使用 `kimi.exe` 或 `agy.exe`。

```powershell
Get-Command codex.exe,codex.cmd,kimi.exe,agy.exe -ErrorAction SilentlyContinue | Select-Object Name, Source
```

macOS 和 Linux 可以运行 `command -v codex`、`command -v kimi` 或 `command -v agy` 查看对应命令的位置。终端能运行而 Hub 找不到命令时，优先使用绝对路径，并确认启动 Hub 的终端加载了相同的环境变量。

### 4. 用一个实例跑通第一项任务

1. 打开 **设置 → 受管仓库**，添加要开发的本地 Git 仓库，确认默认分支，并按项目实际情况填写验收命令，例如 `npm test`。执行前整理目标分支工作区的未提交改动。
2. 点击 **新建需求**，在 **架构师驱动** 选择已接入的 CLI。使用自定义实例 ID 时，选择 **等待对话窗口手工出方案（manual）**，建单后在 **审批与控制 → 规划 CLI** 选中该实例，点击 **生成方案**。
3. 在 **方案与分工** 检查子任务分配。只有一个实例时，可把全部子任务分配给它。如果任务需要改文件，这个实例应设为 **工作区可写**。也可以在需求里提前写明「所有子任务只使用 `kimi-coder`」，将示例 ID 替换成自己的实例，再批准执行。
4. 在 **实时日志** 看执行进展，在 **Diff 与验收** 核对改动。候选通过配置的校验后，由 Agent Hub 合入本地目标分支。

同一套 Codex 安装也可以同时配置 `codex-main` 和 `codex-reviewer`。两个实例可填写同一个命令路径、复用同一次登录，分别用于开发和只读审查。这一步按需配置。

## 典型工作流

1. **新建需求**：点击右上角 **「新建需求」**，选择目标仓库、填写标题与需求说明（可附带截图或文档附件），选择规划方式（自动调用 CLI 规划或手动规划）。
2. **方案审查与分工**：在 **「方案与分工」** 页签查看生成的技术方案和子任务 DAG，可调整每个子任务分配的工人；确认无误后点击 **批准执行**，或填写修改意见 **打回重规划**。
3. **波次执行与监控**：批准后调度器按 Wave 顺序并发派发子任务（遵循每个工人的 `maxConcurrency` 上限），可在 **「实时日志」** 查看各子任务的实时输出，在 **「Diff 与验收」** 查看每个子任务的改动。
4. **异常处理与监工对话**：
   - 发现越界改动时，调度器会在配置的重试次数内自动返工，并在恢复时核对已拒绝的文件树。未能继续时，按原因暂停并保留工作树。
   - 可在右侧 **「监工对话」** 让只读监工分析日志并给出建议，通过受控动作对指定子任务发起 **返工** 或 **转派其他工人**；遇到合并冲突可直接触发 **CLI 解冲突**。
   - 处理完毕后点击 **「恢复执行」** 继续推进后续波次与验收合并。
5. **验收与本地合并**：所有波次合入集成分支后，系统校验合并候选，并在验收报告中记录最终合入的本地目标分支和提交。

### 多任务并行与冲突规避建议

- **审批前核对 `ownedPaths`**：若同一仓库有两个待审任务都会修改共享入口文件（如路由注册文件、根组件或设置抽屉），建议等前一个任务 `DONE` 合入目标分支后再批准下一个，使后一个任务直接基于最新提交切分支，避免无谓的合并冲突。
- **独立目录或跨仓库可放心并行**：当不同任务的 `ownedPaths` 互不重叠，或分属不同受管仓库时，可同时批准并行执行。
- **发生冲突优先使用内置解冲突**：合并阶段若命中文本冲突，可直接在右侧面板选择具备写权限的 CLI，在独立 Worktree 中自动解冲突并复核后继续验收。

---

## 环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3890` | 后端 HTTP / WebSocket 监听端口（仅绑定 `127.0.0.1`） |
| `AGENT_HUB_DATA_DIR` | `./data/` | SQLite 数据库（`agent-hub.db`）、附件和运行锁存储目录 |
| `AGENT_HUB_WORKTREES_DIR` | `./worktrees/` | Git Worktree 隔离工作区根目录 |

这两个目录的相对路径都以 Agent Hub 项目根目录为起点。升级已有安装时，如果以前从其他目录启动并设置了相对路径，请按项目根目录重新填写，使其仍指向原有数据和工作树。

---

## 常用命令

```bash
npm run build       # 构建前端 (web/dist) 与后端 (server/dist)
npm start           # 启动已构建的本地服务（同时托管前端静态资源）
npm run dev:server  # 启动后端开发模式（tsx watch）
npm run dev:web     # 启动前端开发模式（Vite，端口 5173）
npm test            # 运行前后端全部自动化测试
```

开发模式分别运行 `npm run dev:server` 和 `npm run dev:web`。前端默认访问 `http://localhost:5173`，API 和 WebSocket 代理到本地 `3890`。

---

## 目录结构

```text
agent-hub/
├── server/                 # Fastify 后端、SQLite 存储、编排调度器、Git/CLI 适配层
│   ├── src/
│   │   ├── index.ts        # 服务入口与单实例启动保护
│   │   ├── application.ts  # HTTP API 与 WebSocket 路由
│   │   ├── orchestrator.ts # 波次 DAG 调度、校验合并与监工动作执行
│   │   ├── git.ts          # Worktree、路径白名单、Diff、冲突解决与校验封装
│   │   ├── db.ts           # SQLite Schema、迁移与数据访问层
│   │   ├── siyuan.ts       # 思源笔记同步模块
│   │   └── adapters/       # Codex / Kimi / agy / custom CLI 适配器
│   └── test/               # 后端单元测试与集成测试
├── web/                    # React 19 + Vite 前端工作台
│   ├── src/                # 总看板、任务工作台、审批、日志、监工对话、设置面板
│   └── test/               # 前端组件测试
├── scripts/                # Windows 启停 PowerShell 脚本
├── start-agent-hub.bat     # Windows 一键启动脚本
├── stop-agent-hub.bat      # Windows 一键停止脚本
├── data/                   # 运行时本地数据目录（已 .gitignore）
└── worktrees/              # 运行时 Git Worktree 目录（已 .gitignore）
```

---

## 安全与使用提示

- 服务默认仅绑定 `127.0.0.1`，不对外网暴露；敏感本地操作（附件访问、思源分组变更等）额外启用了同源校验。
- Agent Hub 只会操作本地 Git 分支与工作树，**不会自动执行 `git push`**。
- 同一数据目录同时只允许运行一个 Agent Hub 实例，防止多进程并发破坏任务状态。

---

## 许可证

本项目采用 GNU Affero General Public License v3.0（AGPL-3.0），与思源笔记采用的许可证一致。完整条款见 [LICENSE](LICENSE)。

思源笔记集成及其上游项目见 [思源笔记](https://github.com/siyuan-note/siyuan)。
