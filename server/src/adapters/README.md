# 监工 CLI 适配

普通监工咨询通过 `startSupervisorCli` 启动。流式界面消费 `onText`，本轮结束时用 `result.finalMessage` 收口一次。调用方负责校验附件路径，并在提示词中提供普通文件的受控路径。Codex 图片通过 `imagePaths` 转成协议的 `localImage`。规划、子任务执行和原子任务续聊沿用 `runCliWorker`。

- `appendMode` 表达同轮追加或仅排队能力。`getActiveTurn()` 提供当前会话和轮次编号。Codex 完成握手并获得真实轮次编号后才能追加。
- `accepted` 表示 Codex 已返回同一轮的成功回执。`rejected` 表示本地在发送前拒绝，或 CLI 明确返回拒绝。`unknown` 表示发送后未取得可确认的回执，调用方应保留原请求的状态。`queue_only` 由调用方安排下一轮。
- `dispose()` 可重复调用，等待本轮进程退出。正常结束时也会清理进程。Codex 固定使用 STDIO 传输，工作目录和只读策略随轮次请求发送。

## 2026-12-09 验证记录

| CLI | 正文粒度与会话恢复 | 本机结果 |
| --- | --- | --- |
| Codex 0.174.0 | `item/agentMessage/delta` 为正文增量，`item/completed` 校正完整项，`thread/resume` 恢复会话。 | 经 Windows `codex.cmd` 完成 STDIO 握手和只读轮次启动。真实会话尾号 `b89b4` 的有效 PNG 追加返回 `accepted`，回执与活动轮次尾号 `a3e0e` 一致。模型连接预检出现 TLS 错误，追加验证等待约 22 秒后清理进程，正文事件为 0。 |
| Kimi 2.9.1 | `stream-json` 按完整助手消息输出正文，以 `session.resume_hint.session_id` 核验 `-S` 恢复。 | 本机输出了 2.9.1 版本帧，写入会话存储时被拒。正文和恢复以官方格式和模拟子进程校验。 |
| agy 1.5.27 | `agent_response.text_delta` 为正文增量。一条增量可能覆盖完整回复。`result.response` 收口，以 `conversation_id` 核验 `--conversation` 恢复。 | 本机返回鉴权失败的 `result` 帧。增量、汇总去重和恢复以官方样本和模拟子进程校验。 |

验证依据见 [Codex 0.174.0 App Server 协议](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/app-server/README.md)、[Kimi 命令参考](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/reference/kimi-command.md)和 [Antigravity CLI 无头模式](https://antigravity.google/docs/cli/headless/)。
