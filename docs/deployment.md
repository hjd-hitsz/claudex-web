# 部署与维护

本文面向安装和运行 Claudex Web 的使用者，说明发行包安装、配置、服务管理、升级与故障处理。界面预览与快速开始见 [README](../README.md)。

## 安装发行包

安装最新稳定版本。

```bash
npm install -g @hjd-hitsz/claudex-web
```

准备 Node.js 24.5+、npm、OpenSSL、Linux PAM 和 `pamtester`。完成安装后，以运行服务的普通用户执行 `claudex-web start`。进入网页后，在「设置 → 后端」安装并启用所需的 Codex 或 Claude Code。使用 Codex 时另开终端执行 `claudex-web backend`。

npm 全局命令所在目录需在 `PATH` 中，目标电脑的防火墙需允许访问网页端口。开机托管可选择下文的 [systemd 服务部署](#systemd-服务)。

默认网页地址为 `https://电脑IP:8766`，本机可使用 `https://127.0.0.1:8766`。网页登录使用运行服务的系统账户，成功后沿用本机 Codex 授权，以服务用户的完全访问权限执行任务。访问和登录均使用加密连接。

### 下载后安装与校验

从[目标版本 Release](https://github.com/hjd-hitsz/claudex-web/releases) 下载 `.tgz` 和同名 `.sha256` 文件，将两者放在同一目录，然后执行以下命令。

```bash
sha256sum -c claudex-web-4.3.3.tgz.sha256
npm install -g ./claudex-web-4.3.3.tgz
```

仓库安装命令按 Git 标签选择最新稳定版源码；Release 的 `.tgz` 包含预构建网页资源，可用于固定版本安装。两种方式均通过 npm 获取运行依赖。

文件差异与撤销校验需要服务环境能够运行 `git`。文件变更汇总也支持 Git 仓库以外的目录；“撤销”遇到后续修改冲突时会保留当前文件。更新直接交接网页与会话控制服务，当前原生对话和后台工作继续执行；网页恢复连接后刷新页面即可使用新功能。网页交互终端由 Web 持有，更新前单独保护其进程和输出。

代码粘贴的文件候选需要桥接服务环境能够运行 `rg`（ripgrep）并访问对话的工作目录。搜索遵循项目忽略规则，正文在查询前立即插入，命中一至三个文件时显示文件名及行号。

## 计划与执行

计划模式先调查需求并给出完整方案，支持继续提交修改意见。方案完成后可批准执行，批准成功后自动回到执行模式；发送失败时保留方案供重试。刷新后恢复方案和待批准状态，底部未发送草稿与附件在批准时保持独立。计划调查、修改和批准后的执行均使用当前选择的模型，并计入该模型的正常用量。

## HTTPS 与系统登录

系统登录需要 Linux PAM 与 `pamtester`。Debian / Ubuntu 可由管理员安装：

```bash
sudo apt-get install pamtester openssl
```

网页登录只允许运行 Claudex Web 的系统账户，使用该账户的系统密码。账户须有可用密码，且处于允许登录的状态。默认使用系统的 `login` PAM 服务，管理员可通过 `AUTH_PAM_SERVICE` 指定专用策略。仅配置 SSH 密钥、没有可用系统密码的账户，需要先在系统中设置密码。网页服务继续以普通用户身份运行。

登录状态默认保留 30 天，`AUTH_SESSION_DAYS` 可设为 1～90 天。刷新网页、重新打开浏览器或重启服务后，有效登录会自动恢复。退出会让同一浏览器的所有标签页返回登录页面，其他设备继续保持登录。到期或清除浏览器 Cookie 后需要重新登录。未发送草稿保留在原浏览器，已经提交的任务继续运行。

### 双重验证

从其他设备访问、使用 P2P 或经反向代理登录时，默认在系统密码通过后验证六位动态码。在部署电脑上直接用浏览器打开本机 HTTPS 端口，使用回环地址或该电脑的网卡 IP 时，可以凭系统密码登录。服务通过实际连接地址识别本机直连。本机签发的会话只适用于本机直连，设置页会显示验证器是否已绑定。

多人连接同一实例时，每人可以绑定自己的认证应用。所有人使用运行 Claudex Web 的系统账号和密码，第二步输入各自验证器里的六位动态码，共用同一工作区及其权限。服务端根据动态码匹配验证器。

1. 在运行网页服务的电脑上，以运行服务的同一系统用户执行 `claudex-web auth setup "李雷 手机"`，为每位使用者选择不同的名称。源码运行时，在仓库根目录执行 `npm run auth -- setup "李雷 手机"`。服务使用自定义 `CLAUDEX_WEB_CONFIG_DIR` 时，命令也指向同一个目录。
2. 由该使用者用支持 TOTP 的认证应用扫描自己的二维码。二维码包含此验证器的私密密钥。
3. 从其他设备访问网页或打开 P2P 授权链接，输入当前六位动态码。首次验证通过后即可登录并完成绑定。在「设置 → 连接与登录 → 账号与双重验证」可查看双重验证状态。

名称用于管理绑定。省略 `setup` 的名称会绑定 `default` 验证器。旧版的单个验证器自动迁移为 `default`，原密钥和有效会话继续可用。缺少认证凭据的更早期网页会话须重新登录。

用 `claudex-web auth list` 查看名称和验证状态，用 `claudex-web auth revoke "李雷 手机"` 撤销指定验证器及通过它登录的会话。更换设备时可为同一名称重新绑定。撤销最后一个验证器后，远程登录仍需先完成新的绑定。源码运行时用 `npm run auth --` 加相同子命令。

运行 `claudex-web auth disable` 并输入 `yes` 可关闭双重验证，清除全部绑定及关联会话，之后可用系统密码登录。再次运行绑定命令会启用双重验证，并撤销关闭期间为非本机入口签发的系统密码会话。

### 证书配置

未指定证书时，首次启动生成一年有效的本站证书，保存在 `CLAUDEX_WEB_CONFIG_DIR/tls`（默认 `~/.config/claudex-web/tls`）。证书包含 localhost、当前主机名及生成时的本机 IP，私钥仅服务用户可读。首次访问前，在服务电脑查看指纹，并与浏览器显示的证书核对，再按设备的证书管理方式安装该证书：

```bash
openssl x509 -in "${CLAUDEX_WEB_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/claudex-web}/tls/certificate.pem" -noout -fingerprint -sha256
```

登录页和“设置 → 连接与登录”中的“浏览器证书安装”提供证书下载与 Ubuntu、Windows、macOS、iPhone/iPad、Android 安装步骤。先向管理员核对证书，再下载并安装到用于访问的设备上。安装后重新打开浏览器，确认地址栏的证书警告消失，再输入登录密码。

Ubuntu 上，在文件管理器中打开证书下载目录，右键选择“在终端打开”。将下载的 DER 格式证书转换为 PEM 格式并安装到系统信任库，按提示输入本机管理员密码：

```bash
openssl x509 -inform DER -in claudex-web.cer -out claudex-web.crt
sudo install -m 644 claudex-web.crt /usr/local/share/ca-certificates/claudex-web.crt
sudo update-ca-certificates
```

重复下载时请核对实际文件名。完全退出浏览器后重新访问；Chrome / Chromium 仍有警告时，在“设置 → 隐私和安全 → 安全 → 管理证书”的自定义或受信任证书中导入 `claudex-web.crt`。Firefox 可在“设置 → 隐私与安全 → 证书 → 查看证书 → 证书颁发机构”中导入，并信任此证书以标识网站。浏览器版本不同，入口名称可能略有差异；完成后重启浏览器并检查证书警告。

首次证书警告发生在网页打开之前。核对证书后，可通过浏览器的“高级 → 继续访问”进入下载页面；浏览器没有继续入口时，请管理员直接提供证书。证书更新后，各设备需要重新核对并安装。使用证书机构签发的证书仍有警告时，请管理员检查证书配置或提供所需的信任证书。

也可在网页配置文件中指定受浏览器信任的证书链与私钥：

```dotenv
TLS_CERT=/absolute/path/to/fullchain.pem
TLS_KEY=/absolute/path/to/privkey.pem
AUTH_SESSION_DAYS=30
```

两项证书路径须同时设置，并允许服务用户读取；私钥权限应设为 600。域名、IP 或证书有效期变化时更新证书并通过维护入口交接重启网页服务。需要重新生成自动证书时，在服务停止后将整个 `tls` 目录移至备份位置，再启动服务；客户端需重新核对和信任新证书。

网页端口只接受 HTTPS。旧的 HTTP 书签应改为 HTTPS；切换地址前，请先保存旧页面中的未发送草稿；新地址会单独保存浏览器偏好。使用反向代理时，浏览器到代理及代理到网页服务两段都使用 TLS，代理应验证上游证书，保留访问端的原始 Host、Origin 和 WebSocket 升级头，并使用 `Forwarded` 或 `X-Forwarded-For` 标记转发。Codex 后端的 `ws://` 仅限本机回环地址，跨主机后端必须使用 `wss://`。

### 登录故障

用户名或密码错误、账户锁定或到期时，请确认用户名、密码和账户状态。提示“登录暂不可用”时，由管理员检查 `pamtester` 是否安装及服务日志。非标准安装路径可通过 `AUTH_PAMTESTER=/absolute/path/to/pamtester` 指定。尝试次数过多时，请按页面提示稍后重试。

动态码连续验证失败时，请确认设备和服务主机使用自动校时，再等验证器显示一组新数字后重试。页面提示本次验证结束时，重新输入系统密码进入验证页面。

## 命令与前台运行

- `claudex-web` / `claudex-web start`：前台运行网页服务，连接已启用的 Codex 和 Claude Code。
- `claudex-web backend`：前台运行 Codex app-server。
- `claudex-web config init`：创建用户 `.env`，显示配置路径并保留已有文件。
- `claudex-web --version` / `claudex-web version --json`：查看版本或完整的版本来源信息。

在两个终端分别运行 Codex 后端与网页进程。已有可连接的 Codex 后端或仅使用 Claude Code 时，启动网页进程即可。网页的[更新与重启](#网页更新与重启)支持这两种进程部署。

## P2P 远程访问

P2P 默认关闭。通过局域网登录后，在“设置 → 连接与登录”开启「P2P 远程访问」。公网入口就绪后，可生成、复制和删除长期链接。首次打开完整链接时，浏览器会建立 WebRTC 直连，再按[双重验证](#双重验证)的同一流程登录，即可访问聊天、文件和终端。会话有效期由 `AUTH_SESSION_DAYS` 设置。在同一浏览器里刷新、断线重连、恢复原标签页或重新打开同一条完整链接时，有效会话会自动恢复。退出、会话过期、清除站点数据或换用其他浏览器后需要重新登录。为每台设备单独生成链接，便于按设备撤销连接权限。

在运行网页服务的电脑上，也可以通过命令行管理。命令使用网页服务的固定 HTTPS 端口，监听地址需包含本机回环地址，默认配置已满足。`create` 在隧道连接过程中最多等待 90 秒，成功后输出链接。

```bash
claudex-web p2p enable
claudex-web p2p status
claudex-web p2p create "我的手机"
claudex-web p2p list
claudex-web p2p revoke 链接ID
claudex-web p2p disable
```

删除单个链接会关闭关联连接并撤销关联登录会话。关闭 P2P 会立即断开所有远程连接，保留已授权的链接供重新开启后使用。授权和隧道身份保存在网页配置目录下的 `p2p/`，随服务重启保留。请按凭据保护配置目录及备份。

开通后，运行服务的电脑使用 OpenTunnel 提供公网 HTTPS 页面与信令，并通过 STUN 发现 WebRTC 候选地址。业务数据经 WebRTC 直连。页面加载后会显示连接进度，遇到临时信令或直连故障会自动重试一次。再次失败时可在同一页重试，有些网络需要换网才能建立直连。若使用自托管 OpenTunnel，把 `OPENTUNNEL_API` 配置为相应的 HTTPS API 地址，再启用远程访问。保持相同的服务端与隧道身份以继续使用已发出的链接。

## Claude Code 与模型配置

在「设置 → 后端」使用 Codex 或 Claude Code 卡片上的开关启用或停用后端。网页服务启动时及此后每小时检测服务账户的 CLI 安装和 npm 官方包的最新版本，页面展示检测结果。

未安装时点击「一键安装」，有可用更新时点击「更新至」对应版本。安装由服务器使用当前服务账户执行，在关闭设置后继续，完成后自动刷新安装和版本状态。安装或更新前需等待所属后端任务结束。安装失败会显示错误，可重试。npm 全局目录需允许当前账户写入。也可在服务电脑执行以下命令。

```bash
npm install -g @openai/codex
npm install -g @anthropic-ai/claude-code
```

CLI 自动从当前 Node.js 的安装目录、服务 PATH 和用户 `~/.local/bin` 查找。systemd 服务安装时记录当前 Node.js 和 PATH；更换 Node.js 安装后重新执行 `claudex-web service install` 并通过维护入口交接重启网页服务。Claude Code 复用 `CLAUDE_CONFIG_DIR`（默认 `~/.claude`）中的认证、技能、插件和历史；Codex 沿用 `CODEX_HOME`（默认 `~/.codex`）及既有 app-server 连接。使用原生账户时，先在服务电脑以同一账户完成 CLI 登录。

在「设置 → 模型服务商」点击「添加供应商」，填写名称、API 地址、凭据和模型标识。可在 Claude Code 停用时配置供应商。启用后，点击顶部文件夹左侧的后端图标选择 Claude Code，再从输入框选择「供应商/模型」。已有 Claude 对话可在任务结束后更换供应商或模型并继续。

API 地址需支持 Messages 请求及工具调用，填写服务基地址，例如 `https://model.example`，请求路径会追加 `/v1/messages`；服务有统一路径前缀时将其保留在基地址中。默认选择「Message API」（`messages`）使用原生请求。「Message API（兼容）」（`messages_compatible`）将历史系统消息移到请求顶层 `system`，仅用于不接受历史系统消息的端点。模型标识和支持的思考强度、速度档位以服务实际配置为准。API Key 保存在服务器，编辑时留空保留原凭据，勾选清除会移除已保存凭据。

供应商表单先显示连接和保存操作，再显示模型配置。对预置供应商，填写 API Key 并保存即可启用并读取官方模型目录。已有凭据时，打开编辑表单会重新读取目录，也可点击「刷新模型」。输入尚未保存的 Key 后刷新可预览该凭据的目录。刷新失败时继续使用最近成功的目录，首次刷新前使用内置列表。已有模型保留显示选择、别名和能力参数，新模型默认显示，下线模型退出当前候选。留空保存可保留凭据，勾选「清除凭据」并保存会停用供应商。

每个供应商表单的「显示的模型」控制主模型、子代理及委派候选的可见性。已有会话仍可查看其当前使用的隐藏模型。自定义供应商手工维护模型标识。

DeepSeek 使用原生 Message API，基地址为 `https://api.deepseek.com/anthropic`，模型从官方 `GET /models` 读取。侧栏显示服务返回的余额。[DeepSeek Messages](https://api-docs.deepseek.com/guides/anthropic_api/) · [模型目录](https://api-docs.deepseek.com/api/list-models/)

OpenCode Go 使用 `https://opencode.ai/inference/go/anthropic`，凭据为 Go 订阅覆盖的 API Key。模型和额度分别从 `GET /inference/go/v1/models` 与 `GET /inference/go/v1/usage` 读取。Go 聊天目录包括限时免费模型，实际可用性受 OpenCode 工作区隐私设置、地区和目录变动影响。[Claude Code 接入](https://opencode.ai/docs/console/harnesses/claude-code/#go) · [Go 模型目录](https://opencode.ai/docs/console/api/models/#inference-model-lists)

自定义模型可填写可选的显示别名，留空沿用原名称。别名随供应商配置保存在服务器，其他浏览器连接同一服务后使用相同名称，实际调用使用原始模型标识。

自定义模型可在“模型参数”中填写上下文容量，单位为 tokens。填写模型服务当前实际加载的容量，模型说明中的最大支持容量用于核对服务配置；重新加载模型并调整容量后，同步更新此值。网页底部的上下文用量采用当前对话的原生计量。

Claude Code 的对话、配置和原生账户状态保存在本机 CLI 原有目录。使用原生账户时沿用 CLI 的认证，订阅账户可在「设置 → 后端 → Claude Code」选择实际目录中的原生模型。使用外部供应商时，任务采用网页配置的地址、凭据和模型。账户行按当前对话显示身份和服务支持的用量。账户额度读取失败可重试，对话和文件操作继续使用各自的连接状态。

两个后端均提供文件浏览、编辑及文件和目录模糊查询。网页手动终端统一运行在 Claudex Web 服务所在主机，终端按启动文件夹隔离，同目录切换模型后端保留已有进程，返回原文件夹恢复对应终端。Claude Code 同样提供计划与批准、代码审查、目标、后台终端清理、分支与消息编辑；原生技能、命令、插件和工具连接按当前工作目录加载。后台终端由 `/stop` 查看和停止，聊天区停止按钮中断当前轮次。切换供应商或修改配置前，先结束当前任务及需要继续保留的后台终端。

`/init` 检查并保留当前目录已有的 `AGENTS.md`，缺少时生成项目指令。Claude Code 每次提交读取当前目录及祖先目录的 `AGENTS.override.md` 或 `AGENTS.md`，同目录优先 override，更具体目录的规则优先；文件修改和删除从下一轮生效。已有的 `CLAUDE.md` 继续生效。

后端和供应商配置默认保存至 `CLAUDEX_WEB_CONFIG_DIR/backends.json`，可通过 `CLAUDEX_WEB_BACKENDS_FILE` 指定文件位置。配置包含固定的 `codex`、`claude`、`agy`，网页保存各后端的启停选择，以及 Claude Code 和 Antigravity 各自的网络代理。CLI 程序自动检测，原生配置目录和 Codex 连接地址由服务环境统一取得，旧网页记录中的程序路径、参数及目录覆盖会自动归一化。供应商配置独立保留。变更启停前等待所属后端的任务结束。

服务启动时将版本 1 或无版本号的后端配置原子迁移到 `version: 2`。自定义供应商保留原协议行为，预置供应商统一使用原生 Message API。配置含无效协议或无法写入时，服务报告错误并保留原文件。

## Antigravity 与委派

安装官方 Antigravity CLI，使桥接服务可从运行环境发现 `agy`。在「设置 → 后端 → Antigravity」启用后端、选择显示的原生模型并按需设置代理。执行服务连接本机 `agy acp`，CLI 使用自己的认证。代理只作用于 Antigravity 进程，Codex 和 Claude Code 继续使用各自的网络配置。

账号登录和切换由 Antigravity CLI/App 管理，网页登录与后端连接就绪分别表示网页访问和运行时通信状态。SSH 终端与后台服务具有不同的原生运行环境，可能使用不同的原生凭据上下文；网页复用原生选择，不管理或同步这些登录态。任务结束后停用并重新启用 Antigravity 可重建连接，原生运行时据此重新读取自己的状态。认证与连接的职责边界见[原生后端契约](architecture/backends.md#42-antigravity-原生后端与双向委派)。

在「设置 → 委派」配置 Codex 和 Claude Code 的接收开关、模型与思考强度，再为各发起端选择提示词。Codex 和 Claude Code 默认使用原生助手。需要秘书时，在当前对话的输入区开启「委派模式」。秘书可以直接回复，或按需向已开启接收的另一端派单。双向委派共用本机工作区。Antigravity 使用原生普通代理执行命令与子代理，在输入区可切换计划模式。其独立服务在 `backends/agy` 保存会话映射和原生执行事实。Codex 与 Claude Code 的公共委派设置保存在 `backends.json` 的 `delegation` 节点，任务保存在配置目录的 `delegation`，沿用 Exchange 持久账本。systemd 部署为 agy 使用独立用户单元，普通进程部署使用独立后台进程。侧栏账户组件显示原生邮箱和额度；点击额度展开详情，可用“刷新账号”重新核对登录身份。API 密钥模式或登录失效时，账号行提供刷新按钮。超时保留上次邮箱并显示“待更新”；原生 CLI/App 切换账号后可主动刷新，前台自动读取也会核对变化。

在「设置 → 委派 → 提示词预设」编辑默认提示词或添加具名预设。默认提示词适用于未选择具名预设的发起端，也可在 Antigravity 停用时编辑。自定义默认正文以 `0600` 权限保存在配置目录的 `delegation/secretary.md`。载入内置模板并保存后清除该覆盖文件。Codex 与 Claude 在后续秘书轮次应用已保存的角色。内置正文维护于 `prompt/secretary/secretary.md`。

## 目标与预算

在支持目标的后端输入 `/goal`，填写目标后创建。目标摘要和侧边面板提供暂停、恢复、编辑与清除；预算展开后可调整总额，已用量继续累计。暂停后的后台结果仍可查看，恢复时继续核对未处理结果。

Antigravity 网页目标保存在独立执行服务中，刷新网页后恢复当前状态。计量缺报时，摘要同时显示已记录用量、完整性与等待原因，剩余量显示“—”；计量补齐后才受理自动续跑。供应商额度错误显示为目标用量受限。有限 Token 预算目标正常执行，按非缓存输入与输出累计；达到总额后停止新的调用，提高总预算或改为不限后继续执行，保留已用量与后台结果消费记录。原生旧 `/goal` 存在时，页面显示清理提示与待提供的控制入口，普通消息及目标执行保持阻塞；明确的原生取消或完成记录同步后，网页目标进入暂停状态。计划模式用于规划当前任务，网页目标用于持续推进已保存的任务。后台任务面板显示原生命令和子代理的状态、结果与分页日志，单项停止依据原生控制能力开放。

## 配置

在「设置 → 后端」的对应卡片选择子代理模型及思考强度，强度档位随所选模型提供。候选遵循原生模型及各供应商的显示偏好。Claude Code 可为子代理选择其他供应商。隐藏偏好可在运行中修改。选择「原生默认」恢复原生子代理模型规则。

全局命令从 `~/.config/claudex-web/.env` 读取配置；设置 `XDG_CONFIG_HOME` 时使用其下的 `claudex-web` 目录，设置 `CLAUDEX_WEB_CONFIG_DIR` 时优先使用该目录。外部环境变量优先于 `.env`。执行 `claudex-web config init` 可创建配置并显示路径，已有配置和 npm 升级后的配置均会保留。

systemd 服务会记录安装时的配置目录，后续启动继续使用该目录。更换配置目录时，用新的 `CLAUDEX_WEB_CONFIG_DIR` 执行 `claudex-web service install`，再按下文方法重启网页服务。

- `HOST`：HTTPS 监听地址，初始为 `0.0.0.0`，支持通过电脑 IP 访问；仅本机访问可设为 `127.0.0.1`。
- `PORT`：网页端口，初始为 `8766`。
- `CODEX_APP_SERVER_URL`：Codex 后端 WebSocket 地址，初始为 `ws://127.0.0.1:8765`；使用已有后端时填写其实际地址。
- `CLAUDEX_WEB_CONFIG_DIR`：Claudex Web 自身配置与状态目录，默认 `$XDG_CONFIG_HOME/claudex-web`，未设置 `XDG_CONFIG_HOME` 时为 `~/.config/claudex-web`。连接设置、网页登录、证书、项目选择和网页索引统一保存在其中。
- `CODEX_HOME`：本机 Codex CLI 已使用的配置目录，默认 `~/.codex`。
- `CLAUDE_CONFIG_DIR`：本机 Claude Code CLI 已使用的配置目录，默认 `~/.claude`。
- `DEFAULT_CWD`：首次打开网页时的默认目录，未设置时使用当前用户的主目录；浏览器已经选择的项目目录优先。
- `STATIC_DIR`：网页资源目录，未设置时自动定位到当前安装包中的网页资源；相对路径以用户配置目录为基准。

相对 `DEFAULT_CWD` 同样以用户配置目录为基准。建议为工作目录填写绝对路径，便于核对任务实际使用的位置。

修改网页配置前保存交互终端需要保留的工作，保存后通过 `claudex-web service restart-when-idle` 交接重启；前台运行时重新启动网页进程。修改端口后使用新端口访问。

`CODEX_APP_SERVER_URL` 用于指定网页连接地址。已有后端服务的监听地址继续由其服务配置管理，修改连接地址时需与实际后端保持一致。Codex 后端的环境配置见下一节。

## systemd 服务

选择 systemd 托管时，用 `claudex-web service install` 安装并启用 `claudex-web.service`，同时创建缺失的 `codex-app-server.service`。安装保留已有后端配置，并让正在运行的服务继续运行。可用 `claudex-web service start`、`stop` 和 `restart` 管理网页服务，使用兼容命令 `claudex-web service restart-when-idle` 保护已受理请求并直接交接重启。运行 `loginctl enable-linger "$USER"` 可让用户服务在开机后、登录前启动，是否需要管理员操作由系统授权策略决定。

安装脚本创建的后端服务从用户配置目录下的 `.env.backend` 读取环境变量，可在其中配置后端代理。已有后端服务的代理、登录环境和启动设置继续由原服务配置管理。更改后端配置后，在所有相关对话和终端空闲时重启后端服务。

查看状态与日志：

```bash
systemctl --user status claudex-web.service codex-app-server.service
journalctl --user -u claudex-web.service -n 100 --no-pager
journalctl --user -u codex-app-server.service -n 100 --no-pager
curl --cacert "${CLAUDEX_WEB_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/claudex-web}/tls/certificate.pem" https://127.0.0.1:8766/healthz
```

自定义网页端口时，相应替换健康检查地址。`/healthz` 在至少一个已启用后端就绪时返回 HTTP 200，全部后端未就绪时返回 HTTP 503；响应包含连接状态 `ready` 和正在运行的网页服务版本 `version`。

### Claude Code 执行服务

Claude Code 的任务使用独立执行服务。关闭网页、重启网页服务或网页服务异常退出后，已提交的对话任务和后台终端继续运行，重新打开网页后恢复状态。网页交互终端仍由网页服务管理，重启前先保存其需要保留的工作。

使用 systemd 用户服务部署时，Claude Code 首次启用后自动建立名称为 `claudex-web-claude-<标识>.service` 的执行服务，其中标识由 Claudex Web 保存的 Claude 执行状态目录确定。查看状态与日志：

```bash
systemctl --user list-units --all 'claudex-web-claude-*'
journalctl --user -u 'claudex-web-claude-*' -n 100 --no-pager
journalctl --user -u claudex-web.service -n 100 --no-pager
```

网页提示无法连接 Claude 后台服务时会自动重试；持续失败时检查以上服务状态和日志。网页服务日志保留本地连接失败的详细原因。

修改 Claude Code 运行配置或升级程序后，新网页服务自动核对执行服务。仍有对话、提问、整理或后台任务时继续使用原服务，空闲后完成更新。需要完全停止或更换执行服务时，先结束任务、处理待答提问并通过 `/stop` 清理后台终端；普通网页重启只重新连接。前台运行且没有 systemd 用户管理器时，执行服务日志保存在 `CLAUDEX_WEB_CONFIG_DIR/backends/claude/worker.log`。

## 升级和回退

更新到最新稳定版并重启服务。

```bash
npm install -g @hjd-hitsz/claudex-web
claudex-web service install
claudex-web service restart-when-idle
```

最后一个命令名保留兼容，提交后由独立 systemd 用户单元保护已受理请求并直接更新 Web 与会话控制服务。当前原生对话及后台任务继续运行，活动执行进程通过兼容连接保留，实际修订单独记录；业务读取失败明确结束本次更新。网页交互终端由 Web 持有，更新前单独保护其进程与输出。切换 Node.js 版本或 npm prefix 后，也需重新安装服务并重启，以更新服务中的安装路径。

4.1.0、4.1.1 的网页更新若报 `spawn npm ENOENT`，在安装程序的服务账户下执行上述终端升级命令，安装 4.1.2 或后续版本并完成服务重启。新版本的网页更新任务会沿用服务的 Node.js/npm 路径及网络环境。

通过 `journalctl --user -u claudex-web-restart-when-idle.service` 查看请求交接与重启结果。单元在网页服务重启后检查 `/healthz`，控制服务与兼容执行路由的业务读取通过后报告完成；交接、业务或健康检查失败时记录具体错误并结束本次操作。

升级后刷新网页，在“设置 → 更新与重启”核对产品版本，在“设置 → 后端”查看会话服务及 Antigravity 执行服务的同步、执行保护、更新或失败状态，展开诊断可核对目标与实际身份并重试。源码与普通进程的目标发布和撤回操作见[源码后台服务](development.md#从源码运行后台服务)。`claudex-web version --json` 查看当前磁盘安装包，`/healthz` 中的 `version` 查看实际运行的服务，便于确认重启是否生效。

需要回退程序时，使用目标旧版本 Release 的 `.tgz` 安装地址重新安装，执行 `claudex-web service install`，再通过维护入口交接重启。用户配置继续保留；涉及配置或数据迁移的版本，先查看对应发布说明。

服务安装会备份被覆盖的网页服务文件，默认位置为 `~/.local/state/claudex-web/service-backups/时间戳/`；设置 `XDG_STATE_HOME` 时采用其下的对应目录。回退服务路径时，将备份的 `claudex-web.service` 恢复到用户服务目录，默认 `~/.config/systemd/user/`；设置 `XDG_CONFIG_HOME` 时使用其下的 `systemd/user/`。执行 `systemctl --user daemon-reload`，确认原安装路径仍可用，再通过维护入口交接重启网页服务。

## 数据保存与迁移

- Codex 和 Claude Code 的原生对话、配置及登录凭据继续由各自 CLI 管理。网页对话索引和供应商设置保存在 `CLAUDEX_WEB_CONFIG_DIR`；迁移网页时保留该目录，并将后端连接指向本机 CLI 的实际配置目录。系统密码仅用于登录验证。双重验证密钥位于网页配置目录下的私有文件 `auth/totp.sqlite`，请按登录凭据保护该目录和备份。
- 跨会话请求、交付尝试、策略快照、执行及交互事实保存在 `CLAUDEX_WEB_CONFIG_DIR/conversation-manager/exchange.sqlite`，独立 Exchange 服务持有调度租约。同一配置目录的网页客户端共用此服务。ExecutionWork 由服务内统一执行驱动持有，用户决定、答复尝试和证据案件随运行文档原子提交；归档交付保留等待至恢复或显式结案。旧 `messages.sqlite`、native/agy JSON 保留为只读迁移来源，影子对账保存在 `exchange-shadow.sqlite`。迁移时停止网页与对应 Exchange 服务，并保留 SQLite WAL 一致性，随整个配置目录备份；恢复时核对切换记录和来源摘要。Codex 跨会话通信要求 app-server 与 Exchange 服务同机、同系统用户。
- 草稿、置顶、固定文件夹、项目快捷列表和主题保存在当前浏览器中。固定文件夹在全部对话归档后仍会在刷新或重新打开网页时显示；手动添加的项目自动固定，取消固定后在下次加载时按未归档对话重新确定是否显示。使用同一浏览器及站点地址可恢复固定记录，清除站点数据会清除这些记录。
- Codex 每个项目上次选择的模型和思考强度保存在服务所在电脑的 `CLAUDEX_WEB_CONFIG_DIR/project-models.json`。Claude Code 项目选择保存在 `CLAUDEX_WEB_CONFIG_DIR/backends/claude/project-models.json`，迁移服务时分别保留。同项目新建沿用当前选择，跨项目及重新打开网页时恢复目标项目设置，清空浏览器数据后可再次从服务端读取。保存失败时会提示重试。切换模型时保留当前思考强度，目标模型缺少该档位时采用最近的可用档位，距离相同时选较低档。
- 近期打开的对话正文也缓存在当前站点的浏览器数据库中。若从其他客户端修改了较早的记录，打开该对话后刷新浏览器，网页会重新读取完整历史。清除站点数据会删除浏览器缓存，原生对话仍保存在后端。
- “未分类”对话的文件保存在 `CLAUDEX_WEB_CONFIG_DIR/workspaces/chat-XXXXXX`，首次发送时分配。迁移电脑时随 Claudex Web 配置目录一起保留。
- 网页配置 `.env` 与新建后端服务使用的 `.env.backend` 位于用户配置目录，迁移时应一并保留；已有后端服务的配置按原部署方式迁移。
- 思考内容翻译的开关保存在 `CLAUDEX_WEB_CONFIG_DIR/translation.json`，模型保存在独立的用户数据目录。译文缓存在当前标签页的内存与会话存储中，关闭标签页后结束该缓存会话。
- Codex 使用配置的 Codex 模型生成对话标题。Claude Code 由原生运行时使用当前供应商生成标题，遵循原生设置。自动生成会产生少量额外模型用量。

## 思考内容翻译

功能默认关闭。在「设置 → 通用」开启「思考内容翻译」后，服务器从 Microsoft 组件服务取得模型和分词组件，并通过 npm 获取 CPU 运行库，首次合计下载约 300 MB。校验后保留英译中所需文件，当前版本安装后约占 147 MiB。Linux x64（glibc 2.34+）服务器使用单线程 CPU 推理，客户端可使用任意受支持的浏览器。源码构建需要 C 编译器，预构建发行包已包含分词器。

思考消息接收完整后再翻译，流式阶段、下载及翻译等待期间继续显示原文。译文完成后可切换原文与译文，代码、公式及链接目标保持原始内容。翻译正文只在浏览器与本站服务间传输，推理在服务器本地完成。首次下载通过 HTTPS 获取组件目录及 SHA-256，组件文件沿用 Microsoft 返回的下载地址，完整校验后启用。

模型固定保存在运行服务的当前用户的 `~/.local/share/claudex-web/models`。目录按模型及版本组织，下载在临时目录中完成，校验后原子切换已安装版本。

关闭功能会停止下载并释放引擎，已完成的模型继续保留。重新开启和程序升级复用已安装版本，准备完成后可离线翻译。首次下载失败时，在设置中查看错误并点击“重试”。文件缺失或校验失败时，重试会重新下载完整组件。

迁移或离线部署时，将完整模型目录复制到目标服务账户的 `~/.local/share/claudex-web/models`，保留该账户的读取权限，再开启功能。目录中保留 `installed.json`、版本子目录和 `ready.json` 校验记录。模型可在相同 Linux x64 部署间复用。

## 故障定位

网页不可访问时，先检查网页服务状态、监听端口和主机网络。网页可打开但显示后端未连接时，按当前对话所属服务检查 Codex 后端日志与监听地址，或 Claude Code 可执行文件、原有配置目录和供应商连接。列表中某个后端读取失败时，已有对话会继续显示，按实际错误处理后点击重试。

账户额度会自动更新。若额度变灰并显示“待更新”，可稍后重试并检查网络连接。恢复连接后会自动更新。外部供应商的账单及余额在所属服务中核对；输入区的上下文用量反映当前对话占用，与账户额度分别显示。

Claude Code 请求失败时，错误提示显示认证、额度、连接或接口协议等实际问题，并可展开诊断详情。检查并修改对应供应商配置后，可以编辑失败消息重新提交。模型执行期间的草稿和附件继续保留。

思考内容翻译失败时，页面保留原文并提供重试入口。先在设置中检查开关、下载进度和实际错误。首次下载需允许服务账户访问 `edge.microsoft.com` 、返回的 Microsoft 下载地址及所配置的 npm registry，并确认 npm、tar 可用且模型目录可写。已安装模型启动时会校验文件，损坏或缺失后点击设置中的“重试”重新下载。

### 对话被占用

提示对话被占用时，先在另一个 Codex 窗口中结束该对话的任务并关闭对话，再返回网页点击“重试”。恢复后可继续编辑和发送，原有草稿及附件会保留。

网页会在对话空闲时释放自身的占用，下一次发送时自动恢复。关闭页面后，已经提交的任务继续执行，结束后释放占用。独立 Codex 客户端的占用由对应客户端和后端管理，结束任务后仍被占用时，需检查该客户端是否继续加载对话。

为使空闲对话及时释放，本项目启动的 Codex 后端使用以下命令，让无人使用的对话及时解除占用：

```bash
codex -c thread_unload_delay_secs=0 app-server --listen ws://127.0.0.1:8765
```

已有 `codex-app-server.service` 会保留原配置。使用 `systemctl --user cat codex-app-server.service` 检查启动命令，在原 Codex 命令中加入 `-c thread_unload_delay_secs=0`，保留原可执行路径、代理、登录环境和监听地址。该参数在后端启动时生效。

调整已有后端后，先确认所有连接到该后端的客户端均已结束相关任务和终端，再执行：

```bash
systemctl --user daemon-reload
systemctl --user restart codex-app-server.service claudex-web.service
```

`claudex-web service restart-when-idle` 检查网页服务观察到的任务和上下文整理。重启后端还需确认其他客户端以及网页终端、对话后台终端的运行状态。

## 从 Codex Web 更名版本升级

Claudex Web 的命令为 `claudex-web`，网页服务为 `claudex-web.service`，默认配置目录为 `~/.config/claudex-web`；可用 `CLAUDEX_WEB_CONFIG_DIR` 指定其他位置，`CLAUDEX_WEB_BACKENDS_FILE` 指定后端配置文件。原生 Codex 与 Claude Code 的配置和历史沿用各自目录。

Claudex Web 4.0.0 使用本页顶部的正式版安装地址。已发布的 Codex Web 安装包继续使用原有名称与命令。

升级前结束运行中的任务与终端，保存文件，再执行 `systemctl --user disable --now codex-lan-web.service` 停用旧网页服务。安装新包后执行 `claudex-web service install`。首次启动在新配置目录尚未建立时复制旧 `~/.config/codex-web`；曾自定义旧目录的部署可在此次升级时设置 `CODEX_WEB_CONFIG_DIR` 指向原目录。新目录已有配置优先，旧目录保留，已有自动工作目录继续可访问。配置包含供应商凭据、证书和会话，请保护备份权限。

### 从 Claudex Web 4.x 回到 3.x

升级前备份原 `codex-web` 网页配置和用户服务文件。首次迁移保留旧配置目录；4.x 对 `claudex-web` 配置的修改保存在新目录。回到 3.x 前结束两端任务及后台终端，停用 `claudex-web.service`，从稳定版本 Release 重新安装原 `codex-web` 包，再按该版本部署说明恢复旧网页服务。Claude Code 对话继续保存在原生目录，3.x 网页展示 Codex 对话。

### Claude Code 网络代理

Claude Code 的网络代理使用服务器可访问的代理地址和端口，支持 HTTP 代理、关闭及跟随服务环境。HTTP 代理通过 CONNECT 访问 HTTPS 目标；旧 HTTPS 代理选项会迁移为 HTTP。服务器本机部署的代理可填写 `127.0.0.1`，远端代理填写其主机名或 IP。保存配置前结束 Claude 后端的活动任务及后台终端；保存成功后，后续会话使用新代理。

首次升级沿用服务进程的代理环境；选择关闭会清除继承的代理。本机回环地址直接连接，以便访问本地模型服务。代理影响 Claude 执行服务、模型请求及其原生联网工具；WebFetch 的域名安全检查继续开启。WebSearch 还要求上游提供实际搜索能力，或通过搜索 MCP 接入独立搜索服务。

## 网页更新与重启

在设置的“更新与重启”查看当前版本和最新稳定版。服务启动时及每小时自动检查，也可点击“检查更新”。通过 npm 全局安装的部署，发现新版后可点击“更新至版本号”完成更新和重启，服务账户须具有安装目录写权限。新版本先在隔离目录完成安装与校验，启动失败会恢复原安装。源码部署先更新源码并构建，再点击“重启服务”。有新版时更新按钮可点击，部署或权限检查失败会在操作后显示原因。

通过 systemd 用户服务运行时，维护任务由独立用户单元执行；通过 `claudex-web start`、`npm start` 或 Node.js 直接启动时，由独立维护进程完成更新，并按原 Node.js、启动参数、工作目录和环境重新启动网页。原网页退出后，维护和新网页进程继续运行，日志保存在网页配置目录的 `maintenance/worker.log` 和 `maintenance/web.log`。维护入口对已受理请求设置交接期限，原生对话与后台执行保留所属运行时；验证失败明确结束本次维护并显示诊断。

“重启服务”随时可用于重新启动整个网页服务进程，执行期间连接短暂中断，网页自动重连。网页交互终端会结束，请先保存文件编辑。原生后端由其独立服务管理。更新完成后保存编辑并手动刷新网页加载新版界面。维护进度保存在网页配置目录的 `maintenance/status.json`，执行日志可通过 `journalctl --user -u claudex-web-maintenance` 查询。

## Codex 后台终端扩展

在「设置 → 通用」开启 Codex 后台终端功能即可启动同机任务服务。已有独立服务可用 `CLAUDEX_BACKGROUND_TASKS_DIR` 指定其状态目录。配置、停止和日志读取见[后台终端说明](background-tasks.md)。
