# 统一跨会话请求（Exchange）

本文定义跨会话协作模型与迁移边界。生产入口由 `server/src/exchange/service-server.mjs` 独立持有新账本、后端组装与调度租约。Web 通过 IPC 连接，MCP 和后台终端通过认证的本机网关接入。原生适配器提供执行事实与历史，统一服务负责受理、四维事实和交付。第一阶段的影子库及 `scripts/exchange-shadow.mjs` 保留为只读迁移与对账工具。

## 统一原语与入口

Exchange 是带履约契约的跨会话请求。契约包含参与会话、协作 Task、目标能力、授权与策略快照、预期回复或执行结果、取消及结案条件。一次 Task 可以包含多个 Exchange，例如首次请求、续问和结果回投。消息发送、任务执行、交互等待与证据核对分别描述不同事实。

三个规范入口 `thread_chat`、`ask_codex`、`ask_claude` 都映射到同一个受理接口；名称按发起方和目标确定：Codex 会话向 Claude Code 使用 `ask_claude`，Claude Code 会话向 Codex 使用 `ask_codex`，agy 会话按目标使用任一 ask 入口，已有对等会话通过 `thread_chat` 寻址。各入口只负责参数规范化和入口注册项选择，统一受理层据此建立契约。入口名称表达交互目标，内部执行机制沿用自身领域名称。

第一阶段已切换规范工具名，ask 参数继续使用 `request`、`request_id`、`task_id`、`scope`、`taskSummary`。已加载旧工具表的在线会话仍可把 `delegate_task` 交给同一受理路径，新工具列表与模型描述只发布 ask 规范名。该弃用别名覆盖下一版本（预计 2026-12-10）及其实际发布日期后 14 天，预计约 2026-12-24 后彻底删除，权威期限和清理清单见[兼容别名移除计划](../future_plan.md#delegate_task-兼容别名移除)。当前在线 Worker 和 MCP 进程沿用已加载的旧闭包，新进程只发布规范工具；切换通过现有空闲升级流程完成。

三个后端的会话 MCP 服务器统一使用 `claudex_conversation`，权威常量位于 `conversation-manager/names.mjs`。服务器名是客户端命名空间，工具身份仍是 `ask_codex` / `ask_claude` 等裸名称；客户端可呈现 `mcp__claudex_conversation__ask_codex`。旧 `claudex_conversations` 与 `claudex_delegation` 的接收和历史识别期限见[旧服务器名移除计划](../future_plan.md#旧会话-mcp-服务器名移除)。新注册只发布规范名；在线原生客户端保有的旧服务器路由仍由已加载的 MCP 进程处理，tools/call 到达服务端时通常已去掉前缀，已转发的旧限定名由入口统一还原为裸工具名。服务端无法替已经卸载旧路由的原生客户端重新寻址；该客户端在后续正常重建连接时取得新注册。第一阶段不强制重启在线会话。

`read_delegation_step` 继续作为证据查询入口；它与 ask 命名的一致性留待单独决定，本阶段保持名称与行为。

## 实体、身份与关系

```mermaid
flowchart TD
    Runtime[RuntimeInstance] --> Generation[ConnectionGeneration]
    Runtime --> Binding[SessionNativeBinding]
    Generation --> Binding
    Binding --> Task[Task：协作上下文]
    Task --> Exchange[Exchange：履约请求]
    Alias[RequestAlias] --> Task
    Alias --> Exchange
    Exchange --> Delivery
    Exchange --> ExecutionWork
    Exchange --> Interaction
    Exchange --> EvidenceCase
    Observation[LegacyObservation：来源与原始记录] --> Exchange
```

- RuntimeInstance 的 `runtimeId` 表示运行时实例，沿用 `conversation-manager/address.mjs` 的现有身份算法，包含后端 ID、类型、地址、数据目录。导入时保留旧账本中的 runtimeId，缺少实例信息时由导入清单明确提供所属实例。禁止用后端类型或当前选择替代历史实例身份。
- ConnectionGeneration 由 `(runtimeId, connectionKey)` 唯一确定，同一实例重连使用新 key。代次只能约束该连接的异步事实，旧代次事件不得覆盖新连接。旧账本缺少真实连接代次，影子层以 `(runtimeId, sourceId)` 登记 `legacy_snapshot`，表示历史绑定来源；`generation(runtimeId, key, "connection", metadata)` 单独登记真实连接证据。
- SessionNativeBinding 的身份由 `(runtimeId, threadId)` 确定，保存网页或逻辑 threadId、nativeId 与所属代次。agy 的 sessions 提供网页 ID 与 nativeId；尚未建立原生会话时 nativeId 为 null。原生 ID 相同而 runtimeId 不同时属于不同绑定。`runtime(backend)` 复用该算法登记配置事实，第一阶段不会创建新后端实例或发起连接。
- Task 是协作上下文，拥有发起会话、约束及工作视图可见性。每条请求都必须有 Task，包括普通消息。普通消息的 Task 为空壳，`workVisible: false`、无 ExecutionWork，只出现在消息视图，**绝不进入任务列表和子代理列表**。视图分别通过 `tasks("messages")`、`tasks("tasks")`、`tasks("subagents")` 验证此约束；两个工作视图当前相同集合的原因与分化条件见下节。
- Exchange 关联 Task、收发绑定、回复关系和各维事实 ID。委派的每一步及回投各建 Exchange；首次请求的执行工作和结果投递分别存在。尚未分配执行会话时接收绑定可为 null，保留旧记录中的目标与选择信息作为来源证据。
- RequestAlias 由 `(runtimeId, bindingId, namespace, key)` 唯一确定，关联 Task 或 Exchange。`thread_chat.request` 和 `ask.request` 分开存储；ask 规范名和旧名共用同一请求语义。旧 JSON 回执缺少步骤 ID，request 与调用回执别名保留稳定的 Task 级别归属，步骤别名单独关联 Exchange，后续同文续问沿用此身份。重复导入同一别名得到同一实体，冲突归属使整个批次回滚。
- LegacyObservation 保存 sourceId、记录键、内容指纹与完整原格式记录；sourceId 来自格式及真实路径。SQLite 逐消息记录版本，JSON 按完整原子快照记录版本。原文只留在私有影子数据库，不进入仓库夹具或日志。

## Task 的任务视图与子代理投影

目标模型中的普通任务视图 `tasks("tasks")` 展示发起会话拥有的全部可执行工作 Task，包括本地直接执行的工作与跨会话委派的工作，按 Task 汇总执行、交互与交付事实。子代理投影 `tasks("subagents")` 展示其中具有明确委派关系的 Task，关联父会话和执行端；请求已受理但尚未分配执行会话时仍保留该条目，原生子代理可在原生所有者提供父子归属后进入此投影。两者分别服务工作跟踪与协作层级查看，均排除普通消息空壳。

第一阶段影子库的两个工作视图均筛选 `workVisible: true`，当前来源全部为委派。生产新账本另外保存 `delegated` 关系，任务视图筛选全部工作，子代理视图再筛选该关系；跨会话入口产生的工作均有委派关系，普通消息始终为空壳。已完成和尚未分配执行会话的工作均保留。

分化以引入非委派工作 Task 或独立原生子代理关系为条件：须先持久化来源事实与明确关系字段，再使任务视图包含全部工作、子代理视图按委派或原生父子关系筛选，并分别补齐归属和可见性回归。本地直接工作及原生子代理关系接入前保留这两个查询入口。

## 四维状态与所有者

各维实体分别拥有 `phase`，Exchange 只保存引用。没有横跨交付和执行的公共 `status`，也不新增含义模糊的 `unknown`。原格式证据中的旧字段按原样保存。`phases.mjs` 的 `targetFactPhases` 是完整目标状态集，`shadowProjectionPhases` 列出第一阶段实际写出的交互与证据值，`legacyShadowPhases` 单列旧影子格式的兼容值，`factPhases` 合并完整目标值与旧影子兼容值供影子库校验。第一阶段已校验完整目标取值，实际写入仍由只读导入的来源事实决定；下列用户决定持久化、原生答复与证据结案转换由后续对应所有者实现。

### Delivery：交付服务所有

`pending → submitting → delivered` 表示等待受理、正在提交、原生已确认收到。目标暂不可写时 `pending/submitting → waiting`，恢复可写后 `waiting → pending`。提交结果缺少确定回执时 `submitting → reconcile_pending`，核对结果进入 `delivered`、`pending` 或 `waiting`。确定的永久拒绝进入 `failed`；发起方显式结束跟踪进入 `closed_unresolved`，已提交的原生输入继续按其运行时生命周期处理。

旧消息 `accepted → pending`、`dispatching/unknown → reconcile_pending`、`queued → waiting`、`delivered → delivered`、`failed → failed`、`unconfirmed → closed_unresolved`。旧 JSON notice 的 `submitting/uncertain → reconcile_pending`，`superseded → closed_unresolved`。只有旧字段无法区分排队原因时，来源原文提供进一步核对依据。

**归档等不可写目标统一进入交付等待，恢复可写后继续；发起方可以显式结案为未解决。** 归档本身保留会话和请求，不触发失败结算或强制唤醒归档会话。能力核对和交付策略适用于所有入口。Codex 现存的 `envelope.delegation` 归档绕过将在第二阶段统一交付引擎中删除，本阶段按范围保持旧投递路径。

### ExecutionWork：执行适配器所有

`accepted → starting → running → completed/failed/interrupted/cancelled/closed_unresolved`。执行过程中交互等待由 Interaction 表达，ExecutionWork 保持 running；后台工作仍在执行时保留 running。发起方取消通过执行所有者处理并保留原生停止证据，交付完成不结算执行。

旧委派 `accepted/starting/running/completed/failed/interrupted` 保留同名 phase，`waiting → running` 并投影待答复的 Interaction，`stopped_by_user → cancelled`，**原委派 `unknown → closed_unresolved`**。旧步骤缺少独立结果时以 closed_unresolved 保存未解决事实，同时保留 supersededAt 和原文；结果与当前步骤状态分别按实际记录映射。

### Interaction：交互中继服务所有

目标完整状态集为 `none`、`waiting_peer`、`waiting_input`、`waiting_approval`、`decision_persisted`、`response_submitting`、`resolved`、`cancelled`。交互中继服务拥有交互记录、用户决定日志、原生答复尝试及其回执；适配器提供原生请求和回执事实，用户决定经当前会话授权后交给中继持久化。每项原生请求使用独立 Interaction，按请求 ID 与连接代次隔离。

- `none`：本条投影尚无待处理交互。原生问题、审批或契约要求的对等回复出现后，进入相应 waiting 状态。
- `waiting_peer`：等待关联 Exchange 的对等回复。收到并核对关联回复后进入 resolved；发起方显式结束等待时进入 cancelled。它沿用消息账本的持久受理与回复关联，无须原生答复提交。
- `waiting_input`：原生问题已持久化，等待用户输入。经授权的输入决定原子写入交互账本后进入 decision_persisted。
- `waiting_approval`：原生审批请求已持久化，等待用户允许或拒绝。允许与拒绝都是用户决定；决定写入后进入 decision_persisted。
- `decision_persisted`：用户决定及其请求、代次、决定标识和内容已耐久保存，尚未取得原生答复回执。写入答复尝试标识后才可进入 response_submitting 并提交原生答复；重连按原决定恢复。
- `response_submitting`：原生答复尝试已登记并正在提交，或提交结果仍待核对。确认所属请求已按该决定解决后进入 resolved；核实原生未收到答复后可回到 decision_persisted，按原决定及幂等标识重试。答复丢失时保持此状态并建立证据案件，先核对原生事实。
- `resolved`：关联回复已收到，或原生已确认按持久决定解决交互。终态保留决定与回执，后续同类问题另建 Interaction。
- `cancelled`：请求被撤销、所属轮次已结束，或发起方结束对等回复等待。终态保留已有决定、提交尝试与撤销依据；取消请求时若已有提交尝试，先核对原生状态。

目标转换为 `none → waiting_*`；用户问题与审批采用 `waiting_input/waiting_approval → decision_persisted → response_submitting → resolved`，对等回复采用 `waiting_peer → resolved`。撤销经上述核对进入 cancelled。resolved 与 cancelled 的结案快照不可改写；迟到回执作为追加证据保存。

第一阶段实际只投影 none、waiting_peer、waiting_input、waiting_approval。旧消息 waitingForReply 投影 waiting_peer，旧委派 task.request 按 requestActivity 原生分类投影 waiting_input 或 waiting_approval。旧账本没有用户决定耐久性和答复尝试的完整证明，因此影子导入不推断 decision_persisted、response_submitting、resolved 或 cancelled；生产交互中继根据新保存的决定、尝试和原生回执写入这些状态。旧影子格式曾接受的 answered 仅为兼容值，不能直接等同于目标 resolved，须补齐原生解决证据。

### EvidenceCase：核对服务所有

目标完整状态集为 `pending`、`partial`、`verified`、`refuted`、`conflict`。核对服务拥有案件、待核对命题、追加证据与结案记录；各适配器提供来源、原生标识、连接代次及观察时间明确的证据。命题必须具体到一次操作，例如“答复尝试 A 已使原生请求 R 按决定 D 解决”；同一案件只核对同一命题。

- `pending`：命题与关联操作已登记，尚无足以判断命题的证据。首份相关但不完整的证据使其进入 partial；直接取得充分且一致的证据时可进入 verified 或 refuted。
- `partial`：已有相关证据，尚未满足契约要求的核验范围。追加充分支持证据后进入 verified，追加充分反证后进入 refuted，出现互不相容的证据时进入 conflict。
- `verified`：证据满足契约定义的身份、归属和覆盖条件，足以确认命题成立。核对服务原子保存结论和证据版本后结案；该终态的命题与结论不可改写。
- `refuted`：充分证据确认命题不成立。核对服务原子保存反证结论与证据版本后结案；该终态同样不可改写。反证事实由对应交付或交互所有者决定后续动作。
- `conflict`：来源、代次或内容存在尚未消解的不相容证据。案件保持未决，追加原生事实消解冲突后可进入 partial、verified 或 refuted；显式未解决结案时保留 conflict 及冲突证据快照。

案件的“核验结论”和“是否结案”分别保存：phase 表示上述证据判断，结案记录保存 closedAt、结案原因、finalPhase 与证据版本。发起方可把仍为 pending、partial 或 conflict 的案件显式结为未解决；结案后 finalPhase、命题、原因与证据版本固定。证据项采用追加记录，迟到证据保存为结案后的新观察，必要时另建关联案件，原案件的 phase 与结案快照保持终态。核对服务只记录事实和结论，交付、执行与交互状态仍由各自所有者处理。

第一阶段沿用已落盘的影子格式，实际仍写 `open` 与 `not_required` 两个明确标记的兼容值：Delivery 为 reconcile_pending 或执行为 closed_unresolved 时写 open，其余写 not_required。open 表示需要建案核对，迁移到目标模型时须先固定命题，再建立 pending 案件；not_required 表示该影子记录未要求案件，在目标模型中对应当前无 EvidenceCase。旧影子格式还接受 resolved、closed_unresolved 作为兼容值，当前导入没有写入者；二者都缺少目标核验结论，须分别取得证据或结案快照后转换。兼容 open 不宣称已有 partial 证据，兼容 resolved 也不宣称命题 verified。

pending、partial、verified、refuted、conflict 已纳入影子库合法值校验，本阶段导入不会凭旧 status 推断这些新结论。生产核对服务承担命题、证据追加、原子结案及迟到证据围栏；影子库继续随来源版本重算投影，其写权与不可变结案约束分别归各自所有者。

## 策略与持久服务边界

受理策略来自四层快照的交集：`目标能力 ∩ 会话策略 ∩ Task 约束 ∩ 入口注册项`。快照包含版本、来源与派生结果，受理后持久化。路由按目标绑定和契约能力选择，策略按允许能力集合判断；消息类别和工具名承担参数映射职责，业务路径通过公共决策执行。现有 research/implementation 权限与 Task 约束保持对应。旧账本缺失策略快照时存为 null，并标记 legacy_snapshot，后续必须取得真实证据才能授权新操作。

生产管理器运行于独立持久服务，复用 Worker 的私有 Unix IPC。服务以配置目录摘要标识 socket、systemd 单元和 Linux abstract socket 租约。Web 退出或 IPC 断开只释放客户端连接与订阅，任务、交互决定和回投继续。可用的 systemd 用户管理器通过独立 transient 单元托管并在崩溃后重启；普通 Linux 环境使用脱离 Web 的进程和私有日志。代码修订或配置变更在原生工作空闲时替换服务，忙碌时保留当前所有者。

生产账本为 `conversation-manager/exchange.sqlite`，启用 WAL 和 FULL 同步。统一受理在同一事务建立请求别名、Task、Exchange、Delivery 及可选 ExecutionWork。原生协调器的耐久文档也保存于该库，执行结论、结果 Exchange 和出站 Delivery 在同一 SQLite 事务提交。异步授权提交前再次核对所属连接，文档修订号以比较并交换拒绝迟到写入者。提交意图先于原生 I/O 保存；原生提交属于外部操作，重启通过尝试 ID、原生轮次与完整信封核对，取得明确未提交证据后才重试。

原生协调器在内存中保留兼容投影，耐久文档将执行 phase、原生 request、decisions 和 notices 分开保存。审批与提问先提交决定，再提交带连接代次和幂等标识的答复尝试，传输确认与所属轮次完成证据分别记录。重连复用原决定；迟到观察追加证据，终态快照保留。

每本旧账本首次读取时通过只读 SQLite 或 JSON 快照接入影子对账，切换记录保存来源、摘要、时间和所有者。旧源文件保留原字节，生产写入转到新 SQLite 文档。旧消息调度器在新服务内停用，原生协调器继续持有原生执行职责，结果交付统一交给 Delivery 引擎。研究线程权限查询、侧栏过滤及后台终端从当前 SQLite 文档读取归属。回滚窗口保留旧来源和新库备份；回退前停止受理，并核对切换后的工作、未决交付和文档修订，避免用旧快照覆盖新增工作。

## 不变式

1. 每条请求有 Task 和 Exchange；普通消息 Task 永远只进入消息视图。执行工作只由显式工作契约建立。
2. runtimeId 参与所有会话、代次、请求去重和回执隔离；旧代次结果只能更新所属操作的事实。
3. Delivery、ExecutionWork、Interaction、EvidenceCase 独立写入、独立结算。一个维度的终态不隐式终结其他维度。
4. 归档统一等待，恢复继续，发起方可显式未解决结案；入口与消息类别不改变此规则。
5. 四层策略交集决定授权，原生事实决定能力，工具名只在入口注册和参数映射中使用。
6. 每阶段每本执行账本只有一个调度写入者。影子导入仅写独立数据库，原 SQLite/JSON 保持格式与内容。
7. 同一来源版本重复导入跳过；新版本更新同一实体，失败批次整体回滚；导入保留历史未出现项，不推断删除、取消或结案。
8. 新库与旧账本必须使用不同文件；拒绝把旧账本作为影子输出。导入不调用有修复写入副作用的旧 store 打开方法。
9. 用户决定必须先于原生答复耐久持久化；提交前登记答复尝试和幂等标识。答复或回执丢失时，按原决定核对及恢复，不重新推断用户决定。
10. 目标核对服务以追加方式保存证据；结案快照及终态不可变。迟到证据只追加观察或建立关联新案件，不改写已结案件的命题、phase 与结案记录。
11. 完整目标合法值、当前实际投影值与旧影子兼容值分别登记。影子导入只证明来源中存在的事实；第一阶段通用事实 upsert 只负责重算投影，目标生命周期的决定顺序和结案围栏在所有者接管写权时实现。

## 迁移阶段与门槛

第一阶段：设计、最小身份层、四维事实骨架、请求别名、只读影子导入和 ask 命名迁移。旧调度器继续唯一写入，离线脚本与测试使用独立输出，协议和 UI 沿用原路径。验证重复导入、跨实例隔离、空壳 Task 视图、两个工作视图的集合等价、完整合法值与非法值拒绝、只读不变和失败回滚。

第二阶段：生产启动切换到独立持久服务，统一受理、策略快照、连接代次、提交尝试和交付核对。先迁移对等消息，再将原生协调器的完成与结果出站合入同一事务。归档统一等待，恢复继续；发起方可显式结案。原生适配器继续管理原生历史、权限、队列与后台进程。

后续阶段按[未来计划](../future_plan.md)登记期限清理别名和旧投影；本地直接工作及原生子代理关系在取得可靠来源事实后接入 Task 工作视图。

## 生产验证入口

`node --import ./tests/helpers/test-console.mjs tests/integration/exchange-service.mjs` 使用隔离配置、真实 Codex CLI 与 Claude SDK，加本地确定性模型服务，验证权限阻断、审批与提问、busy、归档恢复、Web 退出和三个崩溃窗口。追加 `--systemd` 验证独立用户单元；默认通过隔离 systemctl 验证普通进程模式。每项记录交付尝试与实际原生事件，证据目录由 `EXCHANGE_PROOF_DIR` 指定。真实模型行为与确定性模型协议夹具分别验收。

## 离线运行与验证

准备本地私有 JSON 清单，output 指向独立影子数据库；sources 逐项指定旧账本路径与格式，agy_json 必须提供所属 runtimeId，native_json 只有在历史缺少 sourceRuntime 时提供明确归属。以下路径与 ID 均为隔离示例：

```json
{
  "output": "/tmp/exchange-review/shadow.sqlite",
  "sources": [
    {
      "format": "conversation_sqlite",
      "path": "/tmp/exchange-review/messages.sqlite"
    },
    {
      "format": "agy_json",
      "path": "/tmp/exchange-review/agy/state.json",
      "runtimeId": "fixture-agy"
    },
    {
      "format": "native_json",
      "path": "/tmp/exchange-review/native/state.json"
    }
  ]
}
```

运行 `node scripts/exchange-shadow.mjs /tmp/exchange-review/manifest.json`。输出只有导入、跳过数量和各实体计数；同一清单再次执行会跳过未变的来源版本。影子数据库、清单及真实原文按用户私有数据保管。无效来源状态或请求别名冲突会使所属来源批次回滚，之前已成功的来源保留。

单元入口为 `node --import ./tests/helpers/test-console.mjs --test server/tests/exchange-shadow.test.mjs server/tests/exchange-ask-tools.test.mjs server/tests/exchange-model.test.mjs`；相关协议回归和集成入口继续使用[开发者指南](../development.md)中的隔离后端流程。
