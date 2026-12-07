# 多后端架构契约与实施规范

本文档定义 Claudex Web 连接与调度多个底层 AI 运行时（Codex、Claude Code、Antigravity）的核心系统架构、接口契约及状态流转标准。后端适配层负责吸收原生协议差异，向前端统一工作台提供一致的产品操作语义。

---

## 1. 系统架构与分层设计

Claudex Web 采用“统一应用工作台 + 通用会话管理 + 插件化后端适配器”的分层架构：

```mermaid
flowchart TD
    subgraph Client ["前端应用层 (Browser Client)"]
        UI["统一工作台：会话、富文本输入、工作区、设置"]
        State["前端状态机：连接管理、草稿同步、事件总线"]
    end

    subgraph CoreServer ["服务端核心 (Server Core)"]
        Router["协议路由与资源调度 (Router)"]
        Exchange["独立 Exchange 服务：受理、执行、交互、交付"]
        ConvMgr["会话目录与兼容视图 (Conversation Manager)"]
        WorkspaceSvc["宿主工作区服务：文件、内容搜索、网页交互终端 (PTY)"]
    end

    subgraph Adapters ["后端适配层 (Adapters)"]
        CodexAdapter["Codex 适配器\n(WebSocket 客户端)"]
        ClaudeAdapter["Claude 网页适配器\n(Worker IPC 客户端)"]
        AgyAdapter["Antigravity 网页适配器\n(Worker IPC 客户端)"]
    end

    subgraph Runtimes ["原生执行层 (Native Runtimes)"]
        CodexServer["Codex app-server"]
        ClaudeWorker["Claude 独立执行服务 (Worker Process)\n• SDK 持续流式会话\n• 状态与后台任务持久化"]
        AgyWorker["Antigravity 独立执行服务\n• agy acp 原生普通代理\n• 原生任务投影与网页目标"]
    end

    UI <--> State
    State <-->|WebSocket / LAN RPC| Router
    Router --> WorkspaceSvc
    Router <-->|Unix IPC| Exchange
    Exchange <--> ConvMgr
    ConvMgr <--> CodexAdapter
    ConvMgr <--> ClaudeAdapter
    ConvMgr <--> AgyAdapter
    CodexAdapter <-->|JSON-RPC| CodexServer
    ClaudeAdapter <-->|Unix Socket / 行式 JSON| ClaudeWorker
    AgyAdapter <-->|Unix Socket / 行式 JSON| AgyWorker
```

### 1.1 核心职责划分

- **服务端核心路由与标识映射**：负责管理全局连接与资源标识转换。默认 Codex 保留原生 ID，其他后端统一投影为 `backend:<后端ID>:<原生ID>`，屏蔽各原生 ID 的命名冲突与协议差异。
- **宿主工作区服务 (`server/src/workspace/service.mjs`)**：统一提供本地文件操作、基于 `rg --fixed-strings` 的代码片段内容精准匹配（`codeLine`）、文件名模糊搜索（`fuzzyFileSearch`），以及由 `node-pty` 持有的网页交互终端。本机文件搜索由 Web 直接路由到独立 Worker 并接收结果，绕开 Exchange 同步账本队列；跨主机 Codex 仍走所属后端。Worker 持有索引及每个根目录最多 32 个查询结果，查询缓存随原有 5 秒索引期限一起失效。Web 关闭时终止所属 Worker 并结算在途请求，线程失败透传错误，后续搜索可重新创建线程。
- **通用会话管理器 (`server/src/conversation-manager/`)**：提供目录、入口规范化和兼容查询，按 Exchange 四维事实及原生轮次、后台终端事实生成活动投影。
- **后端适配层 (`server/src/backends/`)**：实现标准化的适配器接口，吸收不同运行时的进程生命周期、认证环境与原生协议。

---

## 2. 后端适配器通用契约 (Backend Adapter Contract)

生产后端组装与执行驱动运行于独立 Exchange 服务，网页桥接通过私有 IPC 访问。Claude 与 agy Worker 分别持有 SDK 与 ACP 进程；网页退出释放客户端连接，服务继续执行和交付。

所有后端适配器均在 `server/src/backends/manager.mjs` 中通过工厂组装，满足统一的服务端契约方法：

```typescript
interface BackendAdapter {
  connect(): Promise<void> | void;
  ready: boolean;
  capabilities: BackendCapabilities;
  receive(client: ClientContext, message: RpcMessage): Promise<void>;
  state(): BackendStateSnapshot;
  releaseClient(client: ClientContext): void;
  releaseUnusedThreads(): Promise<void> | void;
  close(): Promise<void> | void;
  workspaceOwner: "backend" | "bridge";
}
```

### 2.1 核心契约方法与生命周期行为

1. **握手与就绪判定 (`connect`, `ready`, `capabilities`)**：
   - `shared/product-contract.mjs` 冻结了导出的工作区方法、会话方法与公共委派方法清单；
   - **Codex**：`connect` 建立原生 WebSocket 连接，在成功完成原生 `initialize` 握手并收到 `initialized` 响应后置 `ready: true`；
   - **Claude Code 与 Antigravity**：适配器先连接底层的独立 Worker IPC 服务，取得当前 Worker 的就绪快照后置 `ready: true`；
   - `capabilities` 声明真实可用的模型列表、上下文窗口大小及思考强度档位。

2. **请求代理与资源标识转换 (`receive`)**：
   - 接收经过路由分发的产品 RPC 请求；适配器负责在浏览器全局标识与底层原生标识之间进行解包与包装；
   - 客户端提问回答、审批确认及工具请求均通过统一通道双向中继。
   - `thread/backgroundTasks/list` 可显式启用 `listSnapshot`，由管理器在原生与委派聚合完成后，按后端实例、根会话、`includeRelated` 及任务和所有权投影生成 `revision`。同范围在途读取跨客户端合并；`knownRevision` 相同时只返回 `{ revision, notModified: true }`。每次核对当前原生状态，失败或部分错误结果不进入成功缓存；未启用快照的调用保留原响应格式。

3. **工作区所有权与命令路由 (`workspaceOwner`)**：
   - **Codex (`workspaceOwner: "backend"`)**：工作区文件操作与原生命令交由底层 app-server 执行；当跨主机连接时直接操作远端工作区；
   - **Claude Code 与 Antigravity (`workspaceOwner: "bridge"`)**：工作区文件操作与命令由服务端宿主工作区服务统一承接；
   - **网页交互终端**：所有后端的 `lan/terminal/*` 均独立于 `workspaceOwner`，由宿主 `node-pty` 统一管理。

4. **客户端连接释放与会话回收 (`releaseClient`, `releaseUnusedThreads`, `close`)**：
   - **Codex 链路**：
     - `releaseClient`：移除指定浏览器连接的会话订阅权，并触发空闲释放检查；
     - 空闲释放机制：已落盘持久化的空闲会话即使仍在网页中打开，也能释放桥接连接占用的原生订阅；若存在进行中轮次、上下文整理、活动目标、后台终端交接或在途请求，则自动推迟释放；
     - 启动参数配置 `-c thread_unload_delay_secs=0`，使无订阅的空闲会话能够被底层及时卸载；
   - **Claude Code 链路**：
     - `releaseClient` 为空操作（会话由独立常驻 Worker 管理，浏览器关闭不中断模型任务）；
     - `releaseUnusedThreads`：向 Worker 发送 IPC `release` 指令；Worker 内部每 30 秒扫描一次，当会话空闲满 5 分钟且无运行轮次、无未决提问、无活动目标且无 `running` / `pending` 后台任务时，关闭该会话对应的 SDK 查询进程；
   - **Antigravity 链路**：
     - 会话由 ACP 会话内部独立的空闲计时器进行生命周期回收。

5. **上下文用量与压缩历史**：
   - `thread/tokenUsage/updated` 可更新上下文快照或成功压缩的累计次数。打开对话后，`thread/turns/list` 同时投影压缩次数和已采集的逐轮用量，轮号在分页前确定。
   - Codex 原样转发 app-server 的实时用量，按 rollout 的轮次边界计算原生累计用量差值。轮次明细的未命中输入扣除同轮缓存命中的输入，推理输出包含在输出中。缺少基线的字段保留为空，成功压缩依据 rollout 的 `compacted` 条目。分支沿原生 `history_base` 的字节边界读取继承记录。
   - Claude Code 在主会话内按模型消息 ID 合并流事件的累计字段，结果消息提供主循环的逐轮用量。历史从主会话原生助手记录按 ID 去重恢复，压缩依据主会话的 `compact_boundary` 记录。
   - Antigravity 使用 ACP 实时用量和 `session/prompt` 轮末明细。压缩次数取持久化的已完成压缩轮次。

---

## 3. 通用会话管理器 (Conversation Manager)

通用会话管理器独立于各原生适配器，集中处理会话活跃度归并、多后端目录分页与跨会话消息调度。

统一模型、四维状态、事务与写权边界见[统一跨会话请求（Exchange）](exchange.md)。生产入口将原生后端组装放在独立 Exchange 服务中，网页通过 IPC 连接；本文描述原生适配和兼容视图。

Codex 会话发布 `ask_claude`，Claude Code 会话发布 `ask_codex`，参数与原受理语义保持一致。在线旧工具表的 `delegate_task` 按[期限计划](../future_plan.md#delegate_task-兼容别名移除)兼容至下一版本实际发布后 14 天，新工具列表只发布规范名。三个后端的会话 MCP 服务器共用 `conversation-manager/names.mjs` 中的 `claudex_conversation` 常量，旧命名空间按[接收别名期限](../future_plan.md#旧会话-mcp-服务器名移除)处理。`read_delegation_step` 保持现名。

### 3.1 会话活动状态机与多源归并 (`activity.mjs`)

`projectConversationActivity` 将各事实所有者提供的当前状态按会话合并。每项事实都独立进入 `activities`，数组有值时 `live` 为 `true`。单值 `status` 使用以下顺序中首项活动，活动清空后返回 `idle` 或保留来源的 `unknown`。

| `activities` 优先顺序                   | 事实与退出条件                                                       |
| --------------------------------------- | -------------------------------------------------------------------- |
| `waitingForApproval`、`waitingForInput` | 原生或桥接交互请求仍待答复                                           |
| `compacting`、`reverting`               | 上下文整理或文件撤销的运行生命周期                                   |
| `running`、`queued`                     | 原生交互轮次或等待处理的运行时输入                                   |
| `goal`                                  | 原生目标处于自动执行的 `active` 状态                                 |
| `background`                            | 原生后台终端、Claude 后台命令或后台任务服务确认进程运行中            |
| `delegating`                            | 主会话存在已接收、启动中、运行中、等待输入的委派，或委派结果正在回投 |
| `subAgents`                             | 运行中的 Codex 子会话或 Claude 本地代理任务                          |
| `collaborating`、`waitingForPeer`       | 合作消息仍在投递或核对，或发起方明确登记的回复等待尚未结束           |

生成、后台和委派事实分别以 `generating`、`background` 和 `delegating` 字段公开。审批、输入与整理期间可以保留进行中轮次，同时暂停 `generating` 指示。桥接保留 `turnId` 供网页跟踪实际轮次结束。

原会话与委派主会话采用同一请求分类。模型提问和普通 MCP elicitation 进入 `waitingForInput`，命令、文件、额外权限和明确标记为工具审批的请求进入 `waitingForApproval`。Codex 桥接声明 `openai/standard-form-input`，由原生运行时决定是否上报表单或 URL 请求。`approvalPolicy: "never"` 允许向符合条件的用户根会话下发表单，URL 请求仍受原生审批策略控制。

Codex 通过 `thread/loaded/list`、`thread/backgroundTerminals/list` 和 `thread/read` 组合原生会话及子会话元数据，通过 `thread/goal/get` 和 `thread/queue/list` 查询已加载、已发现或收到原生状态事件的会话。后台任务服务按落盘任务记录反查所属 `threadId`，向实际任务服务核实进程状态，再读取已卸载会话的元数据。委派活动按 Exchange Task 关系与 ExecutionWork、Delivery 事实生成，执行结束后的未决回投继续保持活跃，直到交付结算。

Claude Worker 提供运行中轮次、权限和输入等待、持久化输入队列、目标、整理、文件撤销和后台任务状态。Antigravity Worker 提供 ACP 轮次、显式启动新轮次时的待提交输入、问题与整理事实，管理器从 Exchange 四维事实读取委派活动。网页交互终端按工作目录和终端进程 ID 寻址，独立于以会话 ID 挂载的后台工作。

网页通过 `lan/conversations/activity` 获取已启用后端的活动快照。`list_active_threads` 使用同一活动投影，按完整地址排除调用会话。工作区范围使用归组目录和原生项目归属，全局范围遍历所有已启用运行时。查询返回具有明确活动事实的会话，部分运行时或记录无法观察时返回 `complete: false`。

规范地址为 `conversation:<runtimeId>:<base64urlThreadId>`。运行时身份由后端类型、配置地址和数据目录确定。旧版 `backend:` 地址与网页的裸 Codex ID 经当前运行时目录解析。目录同时记录会话的活动、可读取性、归档与投递能力，归档会话可通过侧栏和已知地址读取历史。

### 3.2 跨会话协作与 Exchange 账本

生产跨会话请求由独立 Exchange 服务受理，账本为 `<configDir>/conversation-manager/exchange.sqlite`。旧 `messages.sqlite` 以只读连接导入影子库并对账，源文件保留为迁移快照。具体实体与转换以 [Exchange 契约](exchange.md)为准。

- **身份与去重**：请求别名包含运行时、会话绑定、命名空间和请求键。连接代次围住异步提交及回执；后端替换保留原实例的等待义务。
- **回复与结案**：`expectReply` 建立独立的 Interaction 等待。收到关联回复后解决，发起方可用 `stop_waiting` 结束等待。发起方用 `stop_tracking` 显式结案 Delivery，保留既有提交及后续迟到证据。
- **交付与恢复**：提交前耐久登记尝试，再调用原生适配器；响应不明进入 `reconcile_pending`。原生证实未提交后才能重试。归档、离线和不可写统一 `waiting`，恢复后继续。等待和核对保留至得到原生证据或发起方显式结案；分页大小与重试间隔分别控制资源使用和调度，不按次数或时长终结交付。旧 API 的 status 是兼容投影，权威状态为 Delivery 等四维 phase。
- **原生投递适配**：Codex 使用结构化 `toolOutput` 并分页核对原生历史；Claude Code 以消息 UUID 核对 Worker 队列和 SDK 用户输入；Antigravity 通过 ACP 提交并核对完整信封。消息和委派结果由同一交付引擎调用这些适配器。格式识别归展示与入口层，归档和重试策略按交付契约判断。
- **会话视图**：后台终端回执、委派结果和会话来信的摘要卡片在标题上方显示来源图标和中文标签，可访问名称包含来源，状态行保留各自的状态与编号。卡片沿内容列右对齐，宽度取可用列宽的 56%，在 352 至 640 px 之间取值，窄于 352 px 时占满可用列宽。收起时标题最多两行，预览最多三行。各后端使用含版本、完整消息 UUID、回复关系和规范收发地址的信封。旧记录从原生来源、消息 UUID 或目标会话的轮次与条目回执恢复身份。来源可信且符合已知投递格式的请求或回复在工作过程上方显示为来信卡片，标题显示发送方，状态行显示请求或回复及消息编号，展开后在卡片宽度内按 Markdown 显示完整正文。卡片占用一个位置，原生条目仍可通过其标识追溯。来源和正文边界无法确认时保留原生条目显示。来源地址得到验证时，展开卡片可打开原会话。

### 3.3 跨后端读取与引用

`read_thread` 接受规范地址、旧版 `backend:` 地址及调用方所属运行时的原生 ID。分页游标绑定目标地址和页长，历史读取只访问各运行时的只读接口。Codex 保留 `claudex_references.read_thread` 入口并经认证网关调用，Claude Code 在 `claudex_conversation` 中注册，Antigravity 在 `claudex_conversation` 中注册。

输入区 `@` 通过 `lan/conversations/directory` 搜索未归档且可读的会话，按标题、ID 或工作目录匹配；项目名和含 `/` 的目录查询均可显示会话结果。结果显示所属后端，保存 `thread://` 形式的规范地址。提交时桥接核对目标可读性和归档状态，拒绝归档引用并保留草稿。桥接随后合并指向同一会话的地址，并为每个引用最多读取两页、每页五轮的已保存正文。发往各后端的同一份快照按轮次和条目顺序包含用户、助手和来信正文，序列化后的清单与快照总计最多 32 KiB。达到页数或大小上限时标明截断，模型可调用 `read_thread` 分页继续读取。读取失败时网页报告具体引用和错误原因，并保留待发送草稿。消息回显保留用户的行内引用。展开来信后，网页使用同一注册表解析发送方地址并打开会话。模型协作指引从活动列表选择会话，联系空闲会话使用用户明确引用的地址。

同一 Claude 配置目录中的外部 CLI 历史经会话列表导入后，未归档时可用于网页引用，历史可通过 `read_thread` 读取。自动投递需要 Worker 的执行归属记录。用户在 Claudex 打开该会话并成功发送一轮，Worker 通过 SDK 恢复原生 ID 并记录所属进程，此后该地址可作为 `thread_chat` 目标。

---

## 4. 后端专有运行时与协议实现

### 4.1 Claude 独立 Worker 架构与热替换

- **受限 IPC 通信**：
  - 网页桥接与 Worker 通过受限 Unix Domain Socket 通信，路径基于 `stateDir` 的绝对路径哈希与用户身份确定，权限严格限制为目录 `0700`、socket `0600`；
  - 数据传输采用单行上限 128 MiB 的逐行 JSON-RPC 协议；
- **进程管理与部署模式**：
  - 支持 systemd 用户服务单元或脱离终端的守护进程启动；
- **代码修订哈希与热替换 (Worker Revision)**：
  - 桥接计算 `server/src`、`shared` 下所有 `.mjs`、`.json` 及 `package.json` 的 SHA-256 综合哈希；
  - 当检测到代码版本或执行配置变化且当前 Worker 完全空闲时，发送 `shutdown` 请求并重启新代次 Worker；
  - 若 Worker 存在在途请求或活动轮次，原子拒绝替换（返回 `EWORKERBUSY`），确保用户任务不中断。
- **模型目录与显示偏好**：
  - 普通目录包含各供应商已配置的模型资料，选择器按配置的可见性过滤。原生订阅目录由 Worker 核对 SDK 账户身份和订阅类型后读取 `list_models`，分别返回未登录和目录读取失败。
  - 已安装插件由独立的 `plugin list --json` 读取，模型、账户、MCP、命令和代理目录使用 SDK。插件结果按 CLI 版本、配置根、工作目录及生效环境隔离。每次查阅核对安装清单、设置、凭据和项目授权的变化，缓存最多复用 30 秒。「插件与连接」的刷新按钮直接重读插件清单。
  - `backends.json` 中的原生隐藏偏好由 Claude 后端记录持有，外部模型隐藏偏好由其供应商记录持有。读取时将旧后端中的供应商与模型组合键投影到对应供应商，下次配置写入时一并原子迁移。已有的供应商选择优先，原生条目保持在后端，暂未找到供应商的旧条目保留供后续匹配。
  - 预置供应商统一登记 Messages 基地址、认证方式和可选额度来源。OpenCode Go 使用 Bearer，传输沿用 Claude Code 的原生会话头和客户端标识，订阅额度通过 Go 用量接口读取。[OpenCode Claude Code 契约](https://opencode.ai/docs/console/harnesses/claude-code/#go)
  - 预置模型目录按供应商 ID 解析固定官方端点，以凭据和供应商合并并发请求。已保存凭据刷新后按该凭据的保存代次写入目录快照，合并在途保存的可见性；未保存凭据只返回预览。读取失败沿用最近成功的快照或内置目录。自定义供应商采用手工模型记录。
- **供应商请求**：
  - 原生 Messages 请求在顶层排版秘书角色，并让系统消息留在历史中。系统消息插入同一组工具调用及其结果之间时，将其移到结果之后。兼容请求将历史系统消息追加到顶层系统上下文。
  - 主模型与子代理分别结算供应商错误。子代理供应商停用、移除或模型失效时，保留所选路由，主模型正常执行；实际子代理请求返回包含目标模型与供应商的错误，由原生子代理结果或通知交还主模型。后续轮次重新核对配置，恢复可用后继续使用原选择。
- **对话历史与代理归属**：
  - 历史读取进程按后端实例的配置根隔离，空闲 30 秒后释放。主会话、子代理正文和主代理消息复用按原生 JSONL 与 sidecar 的 `dev/ino/size/mtimeNs/ctimeNs` 核对的导入快照，并合并同资源的在途读取。文件追加时验证旧字节前缀，只解析新增完整 JSONL 行；尾行未完成、文件缩短、同长度改写、替换、删除或 sidecar 变化时重建。主会话沿整理边界的逻辑父节点恢复记录，SDK 选择消息链并关联工具结果。手动整理归入 `/compact` 轮次，自动整理归入触发整理的执行轮次。独立保存的网页轮次按开始时间并入历史。
  - 子代理历史页提供不透明修订与已验证的追加前缀修订。`knownRevision` 命中时返回修订确认；`itemsView: "notLoaded"` 只返回轮次元信息。分页游标继续绑定已有的快照生命周期。
  - 当前执行轮次保留 SDK 已发布的正文、计划与思考增量。历史首屏按条目 ID 合并运行中已完成的条目，并附带未完成条目的文本快照，供切换或重新连接后继续接收增量。原生完成条目接替同 ID 快照，轮次结算后释放增量。
  - 子代理入口由原生启动事件建立，工具调用 ID 和启动轮次随代理保存。完成事件更新同一入口，后续轮次开工后仍归原轮次。旧整理轮次中的完成记录依原生子代理或已保存的启动与工具关联核对。

#### Claude 网页会话索引

Claude Worker 持有 `backends/claude/claudex-web-index.json` 的在线写入权。会话目录、会话历史投影、运行时、队列、目标、后台任务、跨会话投递与 IPC 状态汇总通过同一个索引实例读取。发现原生对话、修改会话属性和保存执行状态均在该实例的写入队列中提交。HTTPS 与 P2P 客户端以及主服务的会话管理器通过桥接和 IPC 访问 Worker。Claude SDK 历史子进程读取原生会话，Codex 和 Antigravity 管理各自的原生存储。

Claude Code 在新会话收到符合条件的输入后自行请求标题并以 `ai-title` 写入原生记录，写入可晚于首轮结束。SDK 的 `customTitle` 依次读取原生 `custom-title` 和 `ai-title`。SDK 的 `summary` 用作原生会话目录摘要，其中可包含最近一次输入。网页优先显示手动标题，其次显示原生标题，标题为空时使用通用会话名称。历史编辑调用 SDK 创建分支时传入已解析的标题；旧分支的首条输入占位由原生自动标题或原生会话链上的正式标题接替。列表、详情、分组、搜索、归档和跨会话引用使用同一标题投影。

手动命名按字面文本原子保存，运行中的轮次继续执行。Worker 将手动标题同步到当前原生记录，并在轮次结算、历史替换和重新连接后重试尚未完成的写入。原生 Stop 钩子监听迟到的标题记录，合并原生标题前核对当前原生会话标识和索引中的来源。后到的原生写入服从已保存的网页手动标题。

索引按设备、inode、大小以及纳秒级修改和变更时间标识已提交版本。并发读取合并同一版本的磁盘加载，调用方共享只读快照。写入在同一队列读取最新版本、应用更新，暂存至同目录的私有文件，在核对磁盘版本后通过原子重命名提交。下一次索引访问读取新版本。原子替换后旧快照可以完成已开始的请求，后续请求按磁盘版本重新核对。

每个 Worker 缓存一个完整解析版本，加载新版本时需要原始 JSON 和解析对象，在途请求可暂时持有旧数据。热读只查询文件元数据。磁盘保留完整 JSON 和至多一份当前实现的暂存文件。进程在提交前中止时，重启读取原提交文件，下一次写入清理遗留暂存文件。提交完成后重启读取新版本。

升级和回退沿用原 JSON 路径和全部字段。已有目录迁移、备份和服务回退见[升级和回退](../deployment.md#升级和回退)及[数据保存与迁移](../deployment.md#数据保存与迁移)。

### 4.2 Antigravity 原生后端与双向委派

ACP 能力缺口、桥接侧替代方案与原生切换条件见[Antigravity 能力缺失](../future_plan.md#antigravity-能力缺失)。

Antigravity 是独立的第三执行后端，其原生执行、后台任务、目标、账号及附件契约由下列条目定义。原生外部边界、有限预算隔离闭环、真实账户与模型文件理解分别验收，判定与证据要求见[Antigravity 发布验收门槛](../development.md#antigravity-发布验收门槛)。

秘书角色由会话元数据决定。Claude Worker 按入队时保存的委派模式执行，Codex 按运行时与线程 ID 读取持久化委派模式，分叉继承来源线程的模式。Antigravity 网页会话使用原生普通代理，加载原生命令、子代理与项目规则。缺少委派模式记录的原生或旧网页会话沿用普通执行路径。

秘书会话启动或重新加载时隔离项目指令。Claude 给原生 SDK 传入用户级设置来源，提交钩子沿用创建该 SDK 会话时的角色。Codex 在创建、恢复和分叉请求中将项目文档预算设为零，并在本次原生会话配置中将工作目录和祖先目录的项目配置标记为不受信任。独立后台终端服务在恢复会话前读取同一份委派模式记录，沿用该会话配置。两者继续加载用户级说明和设置。普通和委派执行会话沿用各自的项目加载。

从已有对话开启委派模式会续接到新的秘书对话。Claude 根据 SDK 提供的原生记录重新连接主对话的用户、助手和匹配的工具调用与结果。Codex 根据原生可见轮次提取用户输入、助手回答和工具结果，经 `thread/inject_items` 写入新会话，并保存供分页和分叉使用的可见历史。转换前后界面提示续接范围。系统注入、原生压缩摘要、目标、后台运行、撤销检查点及用量归原对话持有。原生摘要是模型生成的历史，可能包含项目注入。目标接口创建独立目标，累计用量、时间及原生记录基线归原目标；后台运行与回执、撤销检查点和用量统计均绑定创建时的会话身份。Codex 的本地路径附件以路径随历史传递，原始附件和完整执行证据仍可从来源对话查看。新输入、委派和回投使用续接对话的原生 ID。

升级时，委派开关为真、缺少干净历史证明的 Claude 或 Codex 会话保留为可读。Claude 使用新建和投影时写入的会话版本标记，经过安全分叉继承；Codex 使用运行时与线程 ID 对应的版本标记或先前保存的历史投影。旧记录只保存布尔开关时，新建与原地开启无法区分，统一要求手动转换。转换前禁止原生恢复、发送、分叉及压缩。界面提供干净续接和恢复普通模式两项操作，原始对话及其状态可继续查看。Codex 独立后台投递使用同一历史判据。Claude 执行进程等待空闲升级时，网页桥接先读取旧进程的会话标记，再决定是否转发执行请求及跨会话回投。

- **双层架构通道**：
  - 网页桥接经由 Unix IPC 连接独立的 agy Worker；Worker 内部作为 ACP Client 通过子进程标准输入输出与 `agy acp`（Agent Control Protocol）交换逐行 JSON-RPC；
  - Worker 快照携带代码修订，连接方核对修订与 IPC 协议后请求空闲替换。活动轮次、原生任务、子代理、排队输入、整理及待回执占用期间继续使用当前 Worker，空闲后重试；Worker 在停止前原子复核占用，较早加载的连接方保留较新的 Worker。状态读取失败时保留具体错误，后续连接继续重试。
  - `initialize` 协商线协议版本，加载、续接和关闭分别核对能力。新会话直接使用原生普通代理，MCP 提供跨会话通信与归档工具输出读取。原生后台命令和子代理由 AGY 持有。
- **网页目标**：
  - AGY Worker 单写 runtime document 的 `sessions[threadId].goal`，目标、修订历史、清除 tombstone、幂等回执、执行记录与计量审计通过 Exchange 原子保存；旧 `state.json` 沿用只读迁移及回滚像职责。修改保留目标 ID 和累计消耗，显式替换产生新 ID 并从零计量。
  - `thread/goal/get/set/clear` 返回当前目标和单调修订；用户变更携带 `expectedRevision`，可附 `expectedGoalId` 与 `mutationId`。冲突返回当前投影，编辑器保留草稿；updated/cleared 通知携带修订以隔离迟到结果。
  - 业务状态为 active、paused、blocked、usageLimited、budgetLimited、complete；执行子状态为 queued、running、waitingBackground、recovering、idle。完成证据与最后执行错误独立保存，执行投影按目标 ID、修订、原生绑定与 runId 校验归属。预算总额调整保留已用量，耗尽时恢复仍停在 budgetLimited。
  - `goalUsageEntries` 按 runtimeId、nativeId、step_index 和模型调用身份去重，保留目标及修订、原始输入/输出/缓存/思考字段、完整性和入账版本；目标与 run 游标同事务提交。预算为 AGY 已扣缓存的 input_tokens 加 output_tokens，thought 已包含在输出；ACP 汇总仅对账，context.used 用于上下文占用。原生续跑、后代 transcript 和目标期间的整理调用归根目标，标题请求独立排除；新 run 排除既有子代理并关闭旧调用区间。
  - 项目在 Worker 私有启动目录注册具名 PreInvocation、PostInvocation、PreToolUse、Stop hook。hook 只携带绑定令牌、原生身份与事件，经私有 IPC 读取最新目标及补账结果；路径由 Worker 从原生目录构造。预算达到时允许当前调用结算、保存真实超额并阻止下一调用，Stop 放行终止；原生 TERMINAL_CUSTOM_HOOK 同样禁止强制 continue。命令 hook 是原生 fail-open 控制点；Worker 持久保存分原生身份的 hook 回执，并以首回执期限、模型及工具记录与回执的数量差额和 hook 故障独立取消并置 blocked，构成调用阈值控制而非硬沙箱。
  - 缺报保留已知消耗及 missing/partial 状态，有限预算转 blocked(accountingUnavailable)，修复重放补账后由用户恢复。缺报时显示已记录用量和具体日志故障，剩余量显示“—”，补齐记录后恢复计量。原生额度错误投影为 usageLimited；hook 通信或日志故障仍停止执行。有限预算与不限预算共用生产执行路径；达到总预算后由原生 hook 阻止下一调用，当前调用的真实结算值保留。用户提高预算或改为不限后恢复，已消费后台结果保持一次消费。预算能力通过隔离 CLI、确定性本地端点与生产 Worker 验收。
  - 唯一 admission 合并目标续跑、用户恢复与后台完成。ACP 请求保持打开或原生状态同步期间保留执行租约；等待任务投影 waitingBackground。后台终态事实持久保存，暂停或预算停止时只展示，恢复后在同一目标及原生绑定的审计前合并尚未消费的结果；替换目标将旧结果归档，显式目标身份优先于任务时间。会话存储在状态提交后按涉及的会话维护目标活动集合，启动时恢复一次；暂停和完成目标在无在途执行或依赖时退出集合，定时检查复用集合并跳过会话及历史 run 遍历；transcript 按文件版本及追加游标复用，AGY 无变化事务跳过 runtime document 写入。普通原生后台通知由原生运行时继续处理，目标协调器只在空闲后提交一次审计。
  - 模型 MCP get_goal 读取当前身份/修订；update_goal 只接受当前 run 的 complete/blocked 和证据摘要，原生自动轮次按之前最近的显式原生输入边界、run/trajectory 和已核实的网页轮次继承 goalRunId；普通输入边界隔离目标身份。用户持有恢复、清除及改预算权限。独立完成标记只检查当前原生 assistant 正文。Worker 重启恢复目标、游标及意图，已提交执行在每次准入核对原生 fullyIdle、已绑定网页输入与原生 run/trajectory 后补结算；goal 闸门留下待消费通知时，具名闸门收据、同一原生步骤上界、原生 idle、全部步骤和任务终态共同确认执行已由策略挂起，新步骤使旧收据失效。只有 active、计量完整且预算尚余的目标受理续跑，其他状态恢复展示。原生 transcript 中仍生效的用户 `/goal` 投影为 blocked(nativeGoalCleanupRequired)，普通 prompt 在提交前阻断，无 run 的 hook 同样执行闸门。清理收据绑定 nativeId、generation 与原生输入步骤；同一输入后的明确原生取消或完成记录解除标记并将网页目标置 paused。显式结束控制轮的入口保留占位。
- **原生认证边界**：
  - Antigravity CLI/App 持有账号、凭证存储选择、令牌刷新及登录切换。Claudex 以 ACP 编排原生对话，保持原生二进制及配置语义，产品代码不读取、复制或同步原生凭证，也不添加登录来源选择或账号跟随策略。
  - ACP、整理、额度与插件读取使用所属进程的实际环境及配置的网络代理。systemd 单元与普通子进程具有各自的环境继承路径；环境保存白名单中的 `HOME`、`XDG_*` 和 D-Bus 地址用于运行环境，未保存的变量仍可能由普通子进程继承。原生 agy 1.5.25 优先在 SSH 环境选择文件令牌存储；无 SSH 环境时检查 D-Bus 会话总线，无总线时同样采用文件存储，有可用 Secret Service 时采用钥匙环。原生钥匙环刷新可能同时写回文件。这些行为由原生运行时承担，连接重建只重新应用原生选择，不执行登录状态对齐。
  - 连接就绪表示 ACP 通道可用。账号邮箱由独立原生 statusline 采集，原生有缓存时使用缓存邮箱，无缓存时由 CLI 请求 userinfo；Claudex 仅保存白名单邮箱与状态，不读取凭据文件。`account/read` 返回 `identitySource=native-statusline`、`status`、`observedAt` 与 `usageSupported`。账号状态为 ready/loading/unavailable/stale/authRequired；原生只读命令确认 API key 或认证失效后，分别显示“API 密钥”或“登录已失效”。Gmail 显示邮箱用户名，企业邮箱保留完整地址，完整邮箱可通过账号行提示查看。额度独立执行 `agy usage --json`，从 `command.data.groups[].buckets[]` 解析窗口，保留 partial/stale/failed。身份与额度按后端配置分别缓存 55 秒，超时 12 秒；并发读取共用采集，身份认证检查复用同一次原生 usage 查询。失败结果覆盖当前缓存，重试间隔从 5 秒递增至 55 秒，间隔内手动刷新同样复用失败结果；有上次有效值时保留原观测时间并标 stale。网页账号请求由账号控制器统一管理，同一 AGY 后端切换会话、项目和模型保留账号作用域；真实账号切换通知和运行时配置变化清除旧身份与额度，观测到新邮箱后替换账号并清除网页旧额度。冷启动与手动刷新显示独立加载状态，详情展示账号、额度各自的观测时间。前台每分钟与窗口重新聚焦时重新核对；原生缺少登录切换通知时，以此周期发现切换，用户可主动刷新账号。
- **工作过程与回答**
  - Worker 将相邻的 `agent_thought_chunk` 合并为一条思考记录，历史首屏附带正在输出的思考和正文。新的工具调用或文件变更结束当前分组，同一工具与文件变更的状态更新沿用原位置。网页按落盘顺序展示思考和操作，长摘要可展开查看原文。
  - `agent_message_chunk` 保留 Markdown 文本及围栏，实时消息和历史回答通过共用消息组件呈现，其中 Mermaid 围栏使用共用图表组件。
- **原生执行与计划模式**：
  - ACP 使用原生默认代理与自动允许参数，项目规则、原生工具及斜杠命令沿用 CLI 的正常加载路径。
  - 计划模式调用原生 `session/set_mode(plan)`，用户输入携带原生 `/plan` 上下文；切回执行模式调用 `session/set_mode(default)`。网页保存并回读模式。规划期间的工具执行由 AGY 原生行为决定。
  - 普通后台命令沿用原 `session/prompt`，直到原生完成通知和续答结束。daemon 请求外执行按原生 trajectory ID、run ID 与 SYSTEM_MESSAGE 步骤建立独立 `automatic` 轮次，触发为 `native_background`，原生终态确认结束。完成工具仍归其发起轮次，通知与历史读取共用身份去重。
  - 普通请求在提交前保存原生会话、输入摘要、提交时间与已读步骤边界到 Exchange runtime document。协调循环在原生库恢复可读后按输入、时间范围及未占用的 run/trajectory 补绑；旧轮次以持久用户输入或工具调用身份核对，匹配唯一后保存依据。已收录的未结束 automatic 轮次继续核对，空闲原生步骤的成功、失败及策略挂起分别产生 completed、failed、interrupted 结束事件。
  - 边界缺失、身份歧义或原生历史暂时不可读时保留同步状态、ACP 增量及收录游标；原生事实到齐后补全。后台通知由 AGY 自行调度，网页保持订阅。ACP 空闲释放同时核对活动执行、任务、子代理和输入队列；网页断连只释放网页连接。
  - 会话投影的 `nativeTasks` 保存 task/subagent ID、原生会话、工具、run、trajectory、发起轮次、类型、状态与日志位置。Worker 快照使用这些事实保护升级租约；网页任务面板和原生单项控制由对应适配继续提供。
- **生成中补充说明**：
  - agy 1.5.18 通过同一 ACP 会话上的第二次 `session/prompt` 接收补充输入，已发出的模型请求继续运行，补充指令进入后续模型请求。带工具的轮次在工具结果进入上下文后的下一次模型调用中应用补充。纯文本回复继续生成至当前请求结束，随后处理补充。
  - Worker 校验网页轮次标识，保存补充输入，沿用同一网页轮次和 ACP 更新流。agy 1.5.18 可在收到补充时提前返回旧请求的 `end_turn`。最新一条请求在文本流结束后返回，Worker 等在途请求全部返回，以最新一条的结果结算轮次。轮次变化时，输入框保留被拒绝的补充草稿。主动停止使用 `session/cancel`，整理期间暂停接收补充。
  - 已启动的模型循环沿用该轮的模型和思考强度。发送补充说明时保存的模型设置供下一轮独立执行使用。
- **上下文整理**：
  - 网页手动整理沿用当前原生默认代理、原生会话和模型选择，经 `session/prompt` 提交目录中已发布的 `/compact` 命令。完成依据为 ACP 整理事件或原生检查点。已保存的旧版摘要检查点继续支持续接；进行中的委派或待核对回投结束后受理手动整理。
  - Worker 优先使用 ACP `compaction_update`。没有该事件时，按原生 `steps` 结构比较已完成的检查点序号。探测失败显示「无法确认整理结果」及原因，仅确认完成才累计次数。agy 1.5.18 和 1.5.19 的历史探测均使用步骤检查点确认自动整理。
  - `usage_update.used` 和 `size` 分别提供当前上下文占用与模型窗口上限。Worker 在轮中占用发生变化时立即发布快照，重连时也可读取同一轮的最新快照。整理后首个有效测量解除等待状态。目录响应未提供自动整理阈值。
  - `session/prompt` 结束响应的 `usage` 提供该轮输入、缓存读取、输出、推理输出及总量。Worker 随轮次保存已上报的字段，最近一轮的快照随会话返回。agy 1.5.18 使用 Gemini 时，ACP 的输入扣除缓存读取，输出包含推理。自动整理前后的模型调用可计入同一轮总量，手动整理记录原生整理请求的用量。
- **按轮次分叉与编辑重发**：
  - “从这里继续”通过 `thread/fork` 保存截至选定轮次的历史和新的普通原生会话。原位编辑通过 `thread/revert` 一次保存截断前缀及新的原生映射，随后沿用 `turn/start` 发送编辑后的消息。网页对话在编辑时沿用原标识，两种操作均保留来源的原生会话。
  - 新会话准备阶段加载模型、思考强度和会话通信 MCP。首次提交将保留的用户与助手消息、工具结果摘要随新消息一并提交。较长的已结束工具输出只重放摘要和调用 ID，重复回投只携带一次。原生记录补回的工具结果在历史列表中保留短预览，展开后按所属对话、轮次和调用 ID 读取完整原文。代理可用 `read_archived_tool_output` 读取当前会话的原生输出或已保存结果，原始会话记录沿用原有存储。复制网页历史、准备原生会话及刷新回读期间均不发起对话轮次。
  - Worker 根据原生步骤列与工具记录编码补齐结果。工具项随轮次保存结果或无正文、未找到、数据库忙和格式不兼容的原因，实时更新、历史与分叉共用。显式读取全文会返回对应原因。
  - Worker 在轮次、队列、整理或委派执行及结果回投占用时拒绝改写历史。编辑重发同时核对历史末尾，防止接管期间收到的新输入被覆盖。会话映射切换前撤销旧 ACP 连接和 MCP 令牌，原生事件按连接代次、已提交轮次和原生执行边界归属。
- **历史元数据**：
  - 有原生 ID 的网页对话按实际存储格式同步改名、归档、恢复和删除。改名写入后独立读取标题 annotation，原生运行时从 annotation 读取标题并更新摘要索引。原生数据库已移除时，改名、归档和恢复提示可用删除清理网页记录。删除会回读确认残留索引、侧车和缓存的清理结果，无残留时直接保存已删除的网页状态。未绑定原生 ID 的对话直接保存网页状态。
  - CLI 和 ACP 的活动历史仍列出带 `archived` annotation 的会话。网页归档将原生会话数据库移到同一存储卷的私有目录 `.claudex-history/archived/`，新读取的原生列表随之隐藏该会话。网页恢复将数据库移回原路径。旧网页归档仍可恢复。分叉、编辑或整理前独立保留的原生历史沿用其自身生命周期。
  - Worker 检查进行中的轮次、排队输入、维护操作、委派与回投。删除还查询委派执行端的后台终端，后台状态无法核对时拒绝删除。关闭本 Worker 的 ACP 会话后取得原生 presence 锁，校验会话数据库身份与 SQLite 排他锁。删除将当前会话文件及侧车隔离暂存，用事务删除摘要索引中该会话的记录，并清理全局摘要和 CLI 列表缓存中的对应条目。
  - 移动数据库前核对 WAL 检查点和侧车，移动后重新核对文件位置和原生历史可见性。目标已经位于对应目录时可幂等完成归档或恢复。摘要库按当前列位置恢复，因此校验完整列序、列数和主键。
  - 文件操作使用同卷重命名和私有恢复日志。网页状态保存成功后清理暂存，失败时回滚。Worker 重启按已保存的操作标识核对未完成日志。
- **权限与审批自动处理**：
  - ACP 原生的 `session/request_permission` 权限请求优先选择 `allow_once`，次选 `allow_always`；
  - 执行端的提问与审批通过 Exchange 交互中继至主会话，用户决定耐久写入后登记答复尝试，再由所属适配器提交；重连复用原决定核对原生请求和轮次，交互取消与结案保留不可变快照，迟到回执追加证据；
- **委派派单与证据调阅 (`claudex_conversation`)**：
  - Codex 与 Claude 秘书端通过 MCP 工具 `ask_claude` / `ask_codex` 发起异步委派。公共委派设置位于 `backends.json` 的 `delegation` 节点，独立于 Antigravity 启停。生产协调器文档、执行事实和结果出站记录在 Exchange SQLite 的同一事务提交；旧 `delegation/state.json` 保留为只读迁移来源。Antigravity 的旧秘书会话及委派映射按授权清单清理，运行路径使用原生代理。
  - 配置归一化以已有顶层 `delegation` 为准；AGY 的旧 `delegates`、`delegationPrompts`、`delegationSourcePrompts` 和 `secretaryPromptId` 在读取及更新时清理，缺少顶层节点时才从旧字段迁移。角色文件独立迁至 `delegation/secretary.md`，已有新角色保留；内容不同的旧角色保存为带 SHA-256 摘要的 `secretary.legacy-<摘要>.md`。重复读取保持配置和角色不变。
  - `lan/state.delegationSettings` 由 Exchange 发布。交接旧 Exchange 时，Web 从同一配置目录补充有效设置并标记 `delegationSettingsStatus: "ready"`；前端沿用快照或此前已知的有效配置及模式选择。配置确实缺失时显示重新连接或重试服务更新的恢复路径。接收开关、目标后端启用和 `ready: true` 共同决定按钮可用性，受阻原因通过按钮提示与无障碍描述呈现。协议号相同且字段缺失的快照也遵循这一交接过程。
  - Codex 的 `research` 执行会话在创建和恢复时使用 `sandbox: "read-only"`，每次执行和后台完成续跑使用 `sandboxPolicy: { type: "readOnly", networkAccess: false }`。原生参数由 `目标能力 ∩ 会话策略 ∩ Task 约束 ∩ 入口注册项` 的持久快照统一编译，后台完成续跑使用同一编译器，模型和思考强度来自冻结的目标选择。各入口使用 `approvalPolicy: "never"`。执行端可读取、搜索和运行只读命令，沙箱返回实际写入或联网错误。改动文件使用新建的 `implementation` 任务，其执行会话使用完全访问和无审批。
  - 网页桥接以 Exchange 当前运行文档中的任务范围、Codex 运行时标识及执行线程 ID 确认归属。研究线程可在网页读取历史并按 ID 只读恢复，直接提交轮次、修改权限、分叉及以该线程执行命令由桥接拒绝。普通 Codex 对话和无所属会话的独立命令沿用既有权限。
  - 委派历史请求的等待期限为 30 秒，超时取消适配器尚未提交的预处理，并保留原请求 ID 的迟到回执窗口。新读取有独立修订，旧回执仅可供尚未重试的同连接读取恢复；错误提供单项重试。已提交的原生只读操作由所属服务结算。
  - 委派的 `subAgentActivity` 投影在 `delegation.taskSummary` 携带首个步骤的可选任务标题，`prompt` 携带该步骤的派单正文。实时事件和 Codex／Claude Code 的 `lan/delegation/tasks` 共用该投影。列表条目以委派任务为单位，续问沿用首个步骤的标题。
  - 执行端到达终态后，按已归属的原生轮次固化回投正文。派单轮答复在前，后台终端完成、软检查和其他原生续跑依次追加。每轮优先使用最终答复原文，其次使用本轮已有文字，空轮跳过。多段回投和完整过程正文共用续跑分段格式。单触发的标题包含任务名和 ID。多触发的标题显示完成、软检查或混合批次的项数，正文前按触发顺序列出每项任务名、任务 ID 和已有的运行 ID，混合批次逐项标注完成或软检查。单段回投保留答复原文。Codex 后台轮由原生触发与任务 ID 核对，Claude Code 使用原生任务通知及运行 ID。独立用户轮截断本步骤的收录，旧步骤的后台批次按既有归属排除。
  - 统一交付引擎在目标可写时调用所属适配器，回投任务和步骤标识、状态、固化的正文、上下文用量和实际执行错误。Codex 和 Claude Code 发起的委派使用同一结果载荷。无正文时发送状态和已有错误，用户主动停止对应 `stopped_by_user`。回执沿用实际提交的载荷，已投递记录保留原投递状态，旧账本沿用原步骤答复和结论。
  - 步骤的阶段、完整过程正文、末轮结论和调用链保存在委派状态中。网页卡片从回投的首个可用答复生成预览，点击后读取执行端原生会话。同一任务在 2.5 秒内完成续问时，仍在排队且被续问取代的完成结果随最新回投携带，保留各步骤标识。
  - 秘书端用 `read_delegation_step` 按任务和步骤查询执行证据。`filter` 或 `filters` 对命令、参数和路径做忽略大小写的子串检索，结果合并成一个列表。`callId` 或 `callIds` 读取原生输入和输出，批量详情逐条返回结果或定位错误。列表通过 `nextOffset` 续读，超长详情通过单个 `callId` 和对应的 `nextOffset` 读取 JSON 分段。重复答复在回投中保留首次正文，近同时回投中的长答复携带预览。步骤的完整答复可用 `taskId`、`stepId` 和 `answer: true` 按同一分页方式调阅。
- **后台终端与插件目录**：
  - Codex 后台任务服务与 Claude 原生后台任务分别沿用其适配器。AGY 原生任务和子代理保存在会话执行投影中，原生 `/tasks` 由 AGY 管理；已有项目托管记录保留原执行端的后台工具通道，与原生任务在适配器内合并，分别按所有权路由日志与停止请求。三端共用网页后台任务列表与日志入口，状态、恢复和停止能力见[后台任务行为契约](behavior.md#41-后台终端与任务面板-background-tasks)。
  - Codex 研究线程在新建或卸载后恢复时关闭 Claudex 后台终端 MCP。旧线程若仍由原生客户端订阅，Codex 会沿用已加载的工具目录，任务服务继续按委派账本拒绝宿主命令启动。原生 `exec_command` 的长进程沿用启动时的只读权限，由任务服务订阅完成事件并投递续跑结果。
  - 「插件与连接」通过 agy CLI 的只读列表显示已安装插件和 MCP 启停配置。原生会话的 `claudex_conversation` 使用当前 ACP 连接的 MCP 工具清单与就绪回执显示连接状态。两项本地目录独立读取，读取失败时保留另一项及已确认的会话连接。
  - 后台终端、插件、额度、模型目录及项目技能区分空列表与读取失败，保留可用的部分结果。刷新失败时，留存的上次结果标为待更新。Worker 在提交用户轮次前核对 ACP 回报的模型和推理档位，失败时保留输入。
- **技能、命令与附件**：
  - Worker 从原生代理的 `available_commands_update` 取得原生命令。目录读取与发送校验共用选择规则，优先使用当前 ACP 会话最近发布的完整目录，尚无会话通知时复用后台读取的原生目录。`skills/list` 直接读取这两处目录，原生会话由续接或提交打开。网页优先处理共用命令，Antigravity 提供共用 `/plan`，目标与审查按各自能力开放。选中的原生命令通过 `session/prompt` 交由 agy 展开，补入恢复上下文时仍位于提示开头。
  - 普通代理按原生规则加载工作区设置和钩子。Worker 列出工作目录至仓库根的项目技能，用户显式选中后读取当前 `SKILL.md` 并将正文作为 ACP 内嵌资源提交。支持 `.agents` 及同级目录别名的直接技能子目录。
  - Worker 根据 `promptCapabilities.embeddedContext` 将文本附件转换为 ACP `resource.text`，URI 保留文件名并携带原文。PDF、Office 及其他二进制附件仅传原件绝对路径、文件名、MIME 和大小，由模型选择原生工具读取；原生工具目录已声明媒体读取能力，输入只携带附件元数据。上传原件留在受控附件目录用于下载与预览，真实路径及普通文件校验阻止目录越界和符号链接逃逸。Office 格式沿用原生读取及正常失败呈现。图片沿用 ACP `image`，代码行引用沿用带位置的文本；Codex 与 Claude 的附件行为保持各自适配器契约。

---

## 5. 架构质量与验收契约

所有多后端特性的维护与演进必须遵循以下技术准则：

1. **单一事实源与防穿透**：所有关于会话是否活跃（live）、处于何种运行阶段的计算，必须严格收拢在通用会话管理器内，严禁前端或业务路由私自拼凑逻辑；
2. **后台任务与会话生命周期绑定**：无论是 Codex 任务日志反查还是 Claude Worker 任务列表，只要进程存在，会话即处于 `live: true`，并在结束轮次后准确呈现 `background`；
3. **确定性证据链**：所有异步委派与跨会话协作，均需落盘记录唯一请求标识、发送/接收端点与原生回执，具备断线恢复与幂等重试能力。
