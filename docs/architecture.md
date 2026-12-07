# Claudex Web 架构总览

本文件是每次任务开始时必读的架构入口，概括系统组成、依赖方向和状态归属。阅读后，AI Agent 根据任务自主选择下方专题及章节，并沿实际调用链查验实现。

## 系统组成

Claudex Web 是连接 Codex app-server、Claude Code 和可选 Antigravity CLI 的浏览器工作台。React 前端提供统一交互，Node.js 网页桥接负责身份验证、请求路由与主机工作区；各原生运行时执行模型轮次并保存历史。

```mermaid
flowchart LR
  Browser[浏览器：交互与草稿] <-->|HTTPS / WSS| Web[网页桥接]
  Browser <-->|可选 WebRTC 直连| Web
  Web --> Host[主机服务：文件、网页终端、配置]
  Web <-->|本机 IPC| Conversations[Exchange 持久服务：受理、租约、交付、恢复]
  Conversations --> Router[后端路由与适配器]
  Router <-->|JSON-RPC| Codex[Codex app-server]
  Router <-->|本机 IPC| Worker[Claude 独立执行服务]
  Worker <--> SDK[Claude Agent SDK]
  Router <-->|本机 IPC| Agy[agy 独立服务]
  Agy <-->|ACP| Antigravity[Antigravity CLI]
  Web -.->|部署目标核对与请求交接| Agy
```

网页关闭或桥接重启时，原生模型任务继续由所属运行时持有。Exchange 服务和 Claude 执行服务独立于桥接进程；Codex 后台终端扩展的任务服务负责后台结果投递。本地翻译在独立子进程中执行 CPU 推理。

## 模块与依赖

- `client/src/app` 组装应用外壳与路由，`features` 组织业务界面并通过参数取得外壳操作，`ui` 提供基础控件。`main.jsx` 只挂载，`store.js` 连接 React 订阅与应用动作。
- 前端核心依赖方向为 `application → infrastructure → domain → shared`，应用层也可直接使用领域规则。`application` 管理用例与请求生命周期，`infrastructure` 访问 RPC 和浏览器存储，`domain` 维护纯规则。核心三层保持与 React 无关；`ui` 只依赖本层与领域层。
- `server/src/server.mjs` 与 `application.mjs` 组装服务。`http` 处理 HTTP，`bridge` 维护公共网页操作，`backends/manager.mjs` 路由固定的执行后端和可选 Antigravity 后端，`workspace` 提供主机文件和网页交互终端。
- `server/src/updates` 维护持久部署目标、AGY 独立交接与组件验收；Web 持有协调生命周期，目标与运行状态按配置目录隔离，详见[更新协调契约](architecture/exchange.md#部署目标与执行服务更新)。
- `server/src/exchange` 的独立服务承载统一受理、四维账本、调度租约和交付核对，组装后端适配器。Web、后台终端和 MCP 作为客户端；`server/src/conversation-manager` 提供目录、入口映射和兼容视图。统一执行驱动持有 ExecutionWork，适配器提供原生协议、历史、消费回执及结果事实。
- HTTP 与公共桥接通过参数取得所需服务和状态；`backends/codex`、`backends/claude` 与 `backends/agy` 分别管理原生传输、订阅与执行。公共桥接保持与具体后端解耦，三个适配器各自持有协议与原生能力。
- `shared` 提供跨端纯逻辑，只依赖本层；前后端通过协议协作。`packages/background-terminal` 与 `packages/translation-engine` 各自只依赖本子项目及外部包。

源码依赖图保持无环。新增职责沿上述边界放置；跨组件状态变更由应用控制器协调，状态和服务通过显式参数注入。

## 状态与生命周期

原生后端保存对话、轮次和工具历史，是恢复执行结果的事实来源。桥接只持有网页连接及网页专用状态，原生会话和后台任务由所属适配器及运行时管理。网页交互终端的进程与缓冲区归主机工作区服务。

Antigravity 使用原生普通代理、命令与子代理，Worker 将原生后台事实投影到共用任务面板，并在 Exchange 中持久保存网页目标与逐调用计量。身份和额度经原生只读入口独立采集；二进制附件传递受控原件路径，由原生工具读取。具体契约与验收边界见[原生后端](architecture/backends.md#42-antigravity-原生后端与双向委派)。Codex↔Claude 的秘书与委派配置独立于 Antigravity。

Exchange 服务持久保存 Task、Exchange、交付意图、策略快照及独立的交付、执行、交互和证据事实。Web 退出只释放连接，服务继续执行与回投；服务重启从耐久意图向所属运行时核对回执。旧账本保留为只读迁移来源，新交付只由服务调度。

网页配置、证书、登录状态、项目偏好及 Claude 网页索引保存在 `CLAUDEX_WEB_CONFIG_DIR`；原生配置沿用 `CODEX_HOME` 与 `CLAUDE_CONFIG_DIR`。浏览器持有草稿、界面偏好和文件编辑缓冲区。私有持久文件采用权限限制与原子写入；目录设置和迁移见[部署与维护](deployment.md#数据保存与迁移)。

前端共享状态保存跨组件事实。频繁更新路径上的独立视图使用选择订阅，读取原始值或引用稳定的数据。草稿使用独立订阅，避免每次输入刷新完整历史。展开状态、选区、滚动位置和编辑器实例归组件，未保存文件按所属主对话保留。发送读取输入快照，成功后只清理已提交内容。

请求链为“界面 → 应用用例 → RPC → 桥接 → 所属后端”，通知与历史读取共同更新界面。请求确认、轮次结束和进程退出分别结算。异步结果按资源标识、请求修订和连接代次隔离，实时事件优先于迟到读取；断线保留草稿和可读历史，恢复后核对原生状态。每个异步操作明确取消、清理、失败呈现和恢复依据。

局域网浏览器使用同源 HTTPS/WSS。可选 P2P 使用链接授权和 HTTPS 信令建立 WebRTC 直连，随后使用与局域网一致的网页登录流程。业务请求校验所属传输的登录会话，退出或过期撤销会话和传输权限。配置与使用见[HTTPS 与系统登录](deployment.md#https-与系统登录)及 [P2P 远程访问](deployment.md#p2p-远程访问)。

## 构建与验证

根 npm workspaces 使用单一锁文件。后端和共享模块可以使用 TypeScript，源码安装和构建将 `.mts` 转为同路径的 `.mjs`。生产桥接读取 `client/dist`，npm 包包含 Node.js 运行模块和 Vite 构建的前端资源。`style.css` 按顺序导入职责样式；Vite 交付根部 JavaScript 分块、单一 CSS 和带内容哈希的字体。按需加载保持样式顺序和编辑缓冲区生命周期。

`npm run architecture:check` 检查源码行数、导入存在性、循环和分层方向；`npm run check` 依次检查版本、类型、架构、格式、单元与组件、构建及发行包安装。编译和验证入口见[开发者指南](development.md#本地环境与源码启动)。

## 专题导航

以下按职责提供下一层入口，Agent 自主判断本任务需要哪些内容。

- **产品行为**：[产品行为与交互契约](architecture/behavior.md)。
  - [侧栏与会话状态](architecture/behavior.md#1-侧栏导航会话列表与状态指示)、[草稿](architecture/behavior.md#2-草稿生命周期与跨后端共享)、[计划](deployment.md#计划与执行)及[目标交互回归](development.md#目标交互回归)。
  - [后台任务与终端](architecture/behavior.md#4-后台任务概览与交互终端-pty)、[外观与恢复](architecture/behavior.md#6-系统外观尺寸调节与异常恢复)。
- **原生后端**：[多后端架构契约与实施规范](architecture/backends.md)，包含适配器职责、执行生命周期与协议差异；[回归审查](architecture/backend-regressions.md)保留兼容基线与验证依据。
  - [秘书会话与委派](architecture/backends.md#42-antigravity-原生后端与双向委派)维护原生执行、生命周期和 Codex↔Claude 委派契约。
  - [统一 Exchange 模型与持久服务](architecture/exchange.md)定义统一原语、四维事实、策略交集和单一写权边界。
  - [通用会话管理器](architecture/backends.md#3-通用会话管理器-conversation-manager)维护活跃会话发现、会话间通信与投递恢复契约。
  - [命令覆盖](cli-command-coverage.md)维护快捷命令及原生扩展；[Codex 后台终端](background-tasks.md)维护独立任务扩展；[翻译引擎](../packages/translation-engine/README.md)维护独立翻译子项目。
- **开发与交付**：[开发者指南](development.md)提供本地环境、测试入口和源码服务操作。
  - [部署与维护](deployment.md)维护安装、配置、迁移和排障；[版本管理](versioning.md)维护版本准备、发布及重试。
