# 未来规划

本文件记录 Claudex Web 已知、需要长期跟踪的能力缺口与后续规划，作为问题登记与实施排期的统一入口。各专题分别说明原生现状、本项目当前实现或计划、切回原生的条件；能力补齐后更新对应条目，不保留过期内容。

## Antigravity 能力缺失

Antigravity（agy）的 ACP 服务端缺少若干产品交互所需的能力。Claudex Web 先在桥接层做替代实现，等 agy 原生补齐后立即切换回原生。

判定口径以本机 `agy acp` 的实际响应为准。只有对应 ACP 方法返回 `-32601 Method not found`，或能力协商与事件流中没有等价信息，才登记为 ACP 缺口；仅是网页尚未接入的原生能力不计入替代实现范围。

agy 1.5.18 是下表部分接口的历史探测基线，自动整理也保留 1.5.19 的记录；1.5.25 的普通代理、原生执行、附件及账号补充证据位于 `.cache/agy-acp-1.5.25/`、`.cache/agy-w1/`、`.cache/agy-w6-w7/`。运行时按 ACP 协商字段、事件和实际存储格式判断能力。`node scripts/agy-acp-probe.mjs` 在临时 HOME 与 XDG 中启动原生普通代理，逐项输出 supported / missing / inconclusive；当前复查结果统一刷新到 `.cache/agy-acp-probe/current.json`。这些缓存为本地验证证据，发布契约以本表及对应架构专题为准。

## 替代实现约定

所有为 agy 补齐缺失能力的临时代码统一放在 `server/src/backends/agy/tmp_function/`，由该目录的 README 维护命名与结构约定。每个文件开头注明三项内容：对应的 ACP 缺口、`-32601` 证据或缺失字段、切回原生的条件。原生实现可用后，删除对应临时文件并移除前端兜底分支，不保留两套并行逻辑。

## 缺口登记

| 前端功能                       | agy 1.5.18 的 ACP 历史探测                                                                                                                   | 本项目实现                                                                                                                                                                                                                                                                                                                                                                                     | 切换为原生的条件                                                        |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 按轮次分叉会话（“从这里继续”） | `session/fork`、`session/fork_at` 返回 `-32601`；提示词 `/fork` 只产生普通回复                                                               | 已由 `tmp_function/session-history.mjs` 创建新网页对话和原生会话，首次提交重放截至所选轮次的用户、助手、工具结果与文件变更摘要；原会话保持不变                                                                                                                                                                                                                                                 | `session/fork` 可用且能返回新会话标识，并由原生保留工具上下文           |
| 原位编辑上一条消息并重发       | `session/rewind`、`session/revert`、`session/rollback` 返回 `-32601`                                                                         | 已由 `tmp_function/session-history.mjs` 截断本地轮次、创建新原生会话并重放保留上下文，再提交编辑后的消息；网页对话标识不变，原原生会话保留                                                                                                                                                                                                                                                     | 上述回退方法任一可用并回推历史变更事件                                  |
| 历史重放的工具结果             | ACP 的 `tool_call_update` 未携带结果正文，原生 `steps` 表保留同一工具调用 ID 与提交给模型的输出                                              | 已由 `tmp_function/history-tool-results.mjs` 按 steps 实际列与记录编码只读补齐结果摘要，单项上限 4,000 字符，随工具项记录结果状态                                                                                                                                                                                                                                                              | 原生分叉或回退保留工具上下文，或 ACP 事件提供完整工具结果               |
| 改名、归档、删除同步到原生历史 | `session/rename`、`session/set_title`、`session/archive`、`session/delete` 返回 `-32601`                                                     | 已由 `tmp_function/native-history-actions.mjs`、`native-history-index.mjs` 和 `native-history-transaction.mjs` 实现：按实际数据库及侧车格式检查，原生回读匹配后保存网页状态。改名写原生 annotations；归档把当前原生 DB 移到 `.claudex-history/archived` 并从网页恢复；删除核对空闲、委派结果和执行端后台终端后，事务清理当前原生 DB、索引与侧车。编辑或整理前保留的上一原生会话仍可在 agy 查看 | 对应元数据方法可用                                                      |
| 后台任务面板与 `/stop`         | `session/tasks/list`、`thread/backgroundTasks/list`、`thread/backgroundTerminals/list` 返回 `-32601`                                         | 原生命令与子代理由 AGY 执行，网页已接入[统一后台任务列表、结果与分页日志](architecture/behavior.md#41-后台终端与任务面板-background-tasks)，单项停止按原生控制能力开放。原生 `/tasks` 沿用 CLI 行为                                                                                                                                                                                            | ACP 提供任务列举、日志读取与单项取消                                    |
| 插件与 MCP 状态                | 没有 `plugin/installed`、`mcpServerStatus/list` 的等价方法                                                                                   | 已由 `tmp_function/plugin-status.mjs` 只读 `agy plugin list --json` 与 `agy mcp list`，并用当前 ACP 会话的 MCP 工具清单和就绪回执显示 `claudex_conversation`；读取失败保留另一项与已有快照并显示原因                                                                                                                                                                                           | ACP 提供插件与 MCP 查询接口                                             |
| 请求外自动执行边界             | AGY 1.5.25 在 daemon 原请求结束后发布晚到工具与文本，ACP 缺少独立轮次开始与结束通知                                                          | `tmp_function/native-execution.mjs` 读取 trajectory、run ID、SYSTEM_MESSAGE 来源与步骤终态；独立 automatic 轮次保存收录游标，边界未确认时保留同步状态和租约                                                                                                                                                                                                                                    | ACP 发布可核对的原生执行身份、来源和生命周期事件                        |
| 生成中途 steer 消息            | `session/steer`、`turn/steer` 返回 `-32601`；同一会话的第二次 `session/prompt` 被接受，旧请求可能提前返回 `end_turn`                         | 已由 `tmp_function/session-steer.mjs` 在同一 ACP 会话追加 `session/prompt`，沿用当前网页轮次与更新流；纯文本补充在原请求结束后处理，最新请求结束后结算轮次                                                                                                                                                                                                                                     | ACP 提供运行中轮次的显式 steer 方法，并保持当前流、已生成内容与轮次语义 |
| 自动整理的完成记录             | ACP 只发送 `usage_update`，未发送检查点生命周期或整理事件                                                                                    | 已由 `tmp_function/compaction-checkpoint.mjs` 优先使用 ACP 整理事件，事件缺失时按步骤结构比较原生检查点。读取失败显示无法确认。1.5.18 和 1.5.19 隔离探测使用了步骤检查点                                                                                                                                                                                                                       | ACP 发出 `compaction_update` 或等价的整理事件                           |
| 项目技能与原生斜杠命令         | `skills/list`、`session/skills/list` 返回 `-32601`；原生代理的 `available_commands_update` 提供原生命令，ACP 缺少独立的项目技能目录接口      | 已由 `tmp_function/project-skills.mjs` 与 `embedded-resources.mjs` 实现：按工作目录至仓库根列出 `.agents/skills` 等项目技能，显式选中后内嵌当前 `SKILL.md` 正文；原生命令来自 ACP 目录，经 `session/prompt` 交由 agy 展开，并在补入恢复上下文时保持提示开头                                                                                                                                    | ACP 提供项目技能列举及显式调用接口                                      |
| 普通文件内嵌资源               | `promptCapabilities.embeddedContext` 接收 `resource.text`；`resource.blob` 在 `session/prompt` 中被接受但不进入模型请求；图片走 ACP `image`  | 已由 `tmp_function/embedded-resources.mjs` 实现：文本附件以 `resource.text` 携带原文；二进制附件只传受控目录内的原件路径、文件名、MIME 和大小，模型选择原生工具读取；图片保留 `image`，代码行引用沿用带位置的文本。附件契约见[后端规范](architecture/backends.md#42-antigravity-原生后端与双向委派)                                                                                            | ACP 将 `resource.blob` 的字节和原始媒体类型送入模型请求                 |
| 逐轮 Token 明细缺失            | `session/prompt` 响应的 `usage` 在上游缺少 `usageMetadata` 时整体缺失，`usage_update` 仍提供上下文占用；原生 `gen_metadata` 同步缺少该轮计数 | 客户端直接使用 ACP 上报的逐轮字段；缺失时本轮显示「本轮明细未上报」，已保存的历史轮次仍可查看，不做估算                                                                                                                                                                                                                                                                                        | 上游缺少 `usageMetadata` 时 agy 仍提供可核对计数，或 ACP 提供补录接口   |

项目技能范围是工作目录至仓库根的 `.agents/skills` 及 `.agent`、`_agents`、`_agent` 别名下的直接技能目录。个人技能目录和插件提供的技能不在当前替代实现范围内。

## 目标与预算

网页 `/goal` 已接入 Exchange 持久目标、逐调用计量、暂停恢复与后台结果合并，契约见[网页目标](architecture/backends.md#42-antigravity-原生后端与双向委派)。有限预算正式执行，达到总预算后停止下一调用，调整总额保留已用量。预算回归使用合成 CLI 和本机确定性端点，见[目标交互回归](development.md#目标交互回归)。原生旧目标需要用户主动结束后再使用网页目标。

## 明确不接入

以下能力按当前产品定位不纳入适配，登记在此避免重复评估：

- 网页发起 agy 原生登录：复用 agy 自身的登录状态，本项目不为任何后端提供替代登录。

## 跟踪流程

升级流程为：**AGY 新版本 → 重跑 ACP 探测 → 对照项目补齐项 → 原生可用即替换，否则保持 → 覆盖刷新旧记录**。

1. 核对实际 CLI 版本和二进制来源，运行 `node scripts/agy-acp-probe.mjs`。探测不调用模型，使用独立临时配置；成功输出先写临时结果，校验 JSON 后替换 `.cache/agy-acp-probe/current.json`，避免失败输出覆盖可用记录。
2. 按本表对照方法、协商字段、事件和原生历史格式。supported 只确认接口响应，须用隔离数据验收该行的切换条件、历史与断线恢复；inconclusive 保留实际错误与待查项。
3. 原生操作满足切换条件时，同次修改切换适配器、删除 `tmp_function` 对应模块和已无用途的调用分支。仍缺失或未通过行为验收时，保持当前补齐实现与具体原因。
4. 更新本表及对应架构契约，覆盖刷新 `.cache/agy-acp-probe/current.json` 与同目录的能力对照记录。旧结论由新记录替换，按版本保存的原始证据用于追溯。

## delegate_task 兼容别名移除

对象为 `delegate_task` 旧名兼容别名。Codex 会话使用 `ask_claude`，Claude Code 会话使用 `ask_codex`；旧名仅供已加载旧工具表的在线会话继续调用，避免打断在途工作，新工具列表和面向模型的描述只发布规范名。

兼容期覆盖下一版本（预计 2026-12-10 左右发布）及该版本实际发布日期后的 14 天，预计约 2026-12-24 后彻底删除旧名和别名。删除日期按实际发布日期加 14 天计算；发布维护者在发布记录中核对日期，并在期限到达时实施清理。

删除时同步清理工具 schema 与兼容受理路径、Claude MCP 前缀工具名 `mcp__claudex_conversation__delegate_task`、prompt 描述、测试断言、架构文档及[统一 Exchange 设计](architecture/exchange.md)中的弃用说明。当前 schema 和 prompt 已发布 ask 规范名，清理时仍须检索旧名引用。该期限由版本维护流程执行。

## 旧会话 MCP 服务器名移除

三个后端统一发布 `claudex_conversation`，工具身份使用 `ask_codex` / `ask_claude` 等裸工具名。旧服务器名 `claudex_conversations`（Codex）和 `claudex_delegation`（agy）仅作为接收与历史识别别名，用于仍持有旧工具表的在线原生客户端；新目录只发布规范服务器名。

期限与[delegate_task 兼容别名](#delegate_task-兼容别名移除)相同：覆盖下一版本（预计 2026-12-10 发布）及实际发布日期后 14 天，预计约 2026-12-24 后彻底移除。MCP 的客户端按已注册服务器路由，服务端 tools/call 通常只接收裸工具名；在线旧进程保留原客户端路由，重建连接后使用新注册。兼容代码接收已转发到服务端的旧限定名，不为新客户端重复注册旧服务器。

到期同步清理 names.mjs 的旧服务器名与限定名前缀、接收规范化与历史信封识别、Claude 权限钩子的旧前缀、MCP/ACP 注册与启动参数残留、prompt 描述、fixtures、单元/集成/浏览器断言，以及架构与 Exchange 设计文档的弃用说明。到期核对真实在线连接的路由状态并按上述期限删除；计划由维护流程执行。
