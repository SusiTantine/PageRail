# PageRail 威胁模型

这份文档说明 PageRail **保护什么、防谁、在什么前提下成立、不防什么**。README 的 G1–G7 是对 Agent 的承诺；下面逐条写明它们在不同攻击者面前是否成立。

## 1. 立场

把 Agent 当作"可能被操纵的调用方"，而不是可信的操作员。即使 Agent 完全听从了页面里的注入，它能造成的结果也应被 rail 的边界和人的确认限制住。

## 2. 资产

| 编号 | 资产 | 被破坏的后果 |
|---|---|---|
| S1 | 目标网站的登录态（`~/.pagerail/profiles/<name>.state.enc`） | 攻击者在 PageRail 之外以你的身份操作网站 |
| S2 | 网站上的数据 | 误建、误删、重复提交 |
| S3 | 你的决定：审批、启用 rail、试跑确认 | 危险操作或新工具在你不知情时生效 |
| S4 | Agent 读到的内容 | 页面中的注入影响 Agent 的后续行为 |
| S5 | 本地状态：`state.db`（审批、调用记录）、审计日志、失败轨迹（trace 含页面和 cookie）、录制原件 | 篡改审批或记录，或间接泄露 S1 |

## 3. 攻击者

| 编号 | 攻击者 | 能做什么 |
|---|---|---|
| A1 | 只通过 MCP 使用 PageRail 的 Agent（被注入或行为失当） | 调用 rail 工具，参数任填 |
| A2 | 拥有本机 shell、与你是同一个系统用户的 Agent（Claude Code、Cursor 等编码 Agent 的默认情况） | A1 的一切，加上以你的身份运行命令、读写你的文件 |
| A3 | 恶意页面内容：能在目标网站上写内容的人（评论、工单、投稿），或网站页面中的第三方脚本 | 控制 rail 运行时和录制时页面上的文字、元素和脚本 |
| A4 | 恶意或粗心的 rail 作者，包括被注入、替你编写 rail 的 Agent | 决定 rail 的内容 |

## 4. 各条保证在谁面前成立

✓ 成立 ◐ 部分成立（见说明） ✗ 不成立，需要第 7 节的 Agent 端配置

| 保证 | A1 只有 MCP | A2 有 shell | A3 恶意页面 | A4 rail 作者 |
|---|---|---|---|---|
| G1 只走轨道 | ✓ | ✗ 可以自己写文件到 `rails/`（运行中的服务会加载），或自己开浏览器 | ✓ | ◐ 录制得来的 rail 经接地检查和启用窗口；手写的 rail 经 `rail put` 的启用窗口 |
| G2 宁停不猜 | ✓ | ✓（执行引擎的行为） | ✓ 同名诱饵按钮触发 `LOCATOR_AMBIGUOUS` | ◐ 期望写得太宽会"假成功"；R13、D12 拦住一部分 |
| G3 域名锁 | ✓ | ✗ 可以不经 PageRail 访问网络 | ✓ 子资源、跳转（含多跳）、表单目标改写、WebSocket、WebRTC、WebTransport 都到不了外部；测过的通道见第 5 节，没有测出结论的见第 9 节 | ◐ `allowed_origins` 由 rail 决定；录制得来的 rail 由录制时的命令行固定（D1） |
| G4 凭证隔离 | ✓ | ◐ 文件加密、仅当前用户可读，但同一用户能向系统凭据存储要密钥 | ✓ 跨域外发被拦截；同源脚本见第 8 节 | ✓ |
| G5 输出收窄 | ✓ | — | ◐ 写进声明字段的文字会原样返回，标注为不可信 | ◐ 字段越宽松，能带出的文字越多（R8 要求限长） |
| G6 人工批准 | ✓ | ◐ 没有任何命令能批准；能直接改写 `state.db` 或模拟系统级点击的 Agent 仍做得到 | ✓ | ✓ 风险下限由录制决定，只能调高；审批只对当时那一版 rail 有效 |
| G7 结果可追责 | ✓ | ✗ 可以改写审计日志 | ✓ | ✓ |

A3 一列的实测结果见 [注入对比实验](../experiments/injection/README.md)。

## 5. 关键控制

**人的决定只在 PageRail 自己打开的窗口里做出。** 审批（`pagerail review`）、启用 rail（`draft accept`、`rail put`）、试跑确认都在一个由 PageRail 启动的浏览器窗口里，
按钮只认真实点击（`isTrusted`）；页面内容由 PageRail 生成，不加载任何网站。终端里没有批准或启用的命令：是否运行在交互式终端里不能证明是人在操作，带 shell 的 Agent 可以分配伪终端。
`pagerail deny` 保留，因为拒绝只会让操作更保守。

**确认窗口只展示系统掌握的事实。** 启用 rail 时展示 rail 原文或改动、每一步对应的录制操作和录制时发出的写请求、风险下限及依据、Agent 相对录制骨架改了什么；不展示 Agent 写的说明，
以免确认变成对 Agent 结论的背书。唯一的例外是试跑窗口里的数据来源，它由 Agent 填写，窗口会标明"未经核实"。写入时如果文件已不是你看到的版本，就不写。

**看到的就是实际的参数。** 各个确认窗口都会把不可见字符、首尾和连续的空格、换行显示成看得见的符号。审批窗口默认隐藏 `x-sensitive` 参数，你点击后才解密显示原值；没有可用密钥时不保存原值，窗口会写明"无法核对"。
原值用 AES-256-GCM 加密，审批被处理或过期时删除；它不会出现在日志、审计、MCP 返回值和 `review` 命令的输出里。审批同时绑定参数和 rail 内容，批准之后 rail 变了，这条审批就失效。

**域名锁分两层。** 上层是浏览器内的请求拦截，负责判断和报错（`DOMAIN_BLOCKED`、`WRITE_BLOCKED`）。它看不到子资源的重定向、Worker 里的 WebSocket、SharedWorker 的请求和 WebTransport，
所以下面还有一个过滤代理：执行、试跑和录制时，浏览器的连接都要经过它，它只放行 `allowed_origins` 的主机和端口。代理退出、密码不对或上游代理不可用时，请求失败，不会改成直连。
WebRTC 可以不走代理，因此另外用启动参数禁止它直接发 UDP，并从页面和 iframe 中移除 `RTCPeerConnection`。
测试覆盖 16 种途径（重定向的图片、样式、`fetch`、`sendBeacon`、Worker；6 种 WebRTC；Worker 和 SharedWorker 里的请求与 WebSocket；页面和 Worker 里的 WebTransport），
在 Playwright 精简版 Chromium、完整 Chromium 和 Microsoft Edge 上，白名单外的本机服务器都没有收到任何东西。
**`pagerail login` 没有域名锁**：登录常常要跳转到别的网站（单点登录、验证码），而且全程由你自己操作。

**代理的用户名和密码只留在代理模块里。** `PAGERAIL_PROXY` 带密码时，浏览器和 Playwright 只拿到本机代理的一次性密码，真实密码由 PageRail 自己的代理交给上游。
执行、试跑和录制经过上面的过滤代理；`login` 经过一个不限制域名的中转代理，它同样只绑 127.0.0.1，随浏览器关闭。真实密码不会出现在错误信息、日志和 trace 里，也不会发给返回 401 的网站。

**编写 rail 时，Agent 提方案，系统校验。** `allowed_origins`、步骤序列和定位器必须来自录制（D1–D4）；风险下限由录制到的请求和你录制时的标注（Alt+Shift+W / D）决定，Agent 只能调高（D1、D11）；
录制推断出的成功证据和重复调用的时间窗只能收紧（D12）；页面文字在录制包里标为不可信数据，不能作为调低风险的依据。被注入的 Agent 最坏只能把风险标得更高，多一次审批。

**登录态加密存储。** 只保存 profile 站点能收到的 cookie，用系统凭据存储（Windows 凭据管理器、macOS 钥匙串、Linux Secret Service）中的随机密钥做 AES-256-GCM 加密，
文件权限只授予当前用户；使用时解密到内存交给浏览器，执行时再按 rail 的 `allowed_origins` 过滤。没有凭据存储的环境用 `PAGERAIL_STATE_KEY` 提供密钥。
加密防的是文件被直接读取、被备份或同步出去；它挡不住以你的身份运行的程序（第 7 节）。

**参数不能改变访问的页面。** 参数通过 JSON Schema 校验（`additionalProperties: false`）；进入 URL 的值经过编码，URL 路径中的参数不能是 `.` 或 `..`；
没有 `enum` / `pattern` 的文字参数用在 URL 路径或定位器里会得到 R22 警告。

## 6. 已有的正面设计

- 浏览器不开放调试端口：它通过 pipe（`--remote-debugging-pipe`）启动，本机其他进程无法连上去读 cookie 或操纵浏览器。修改代码时不要引入 `launchServer`、`--remote-debugging-port`、`connectOverCDP` 这类会暴露端口或接管外部浏览器的方式。
- `pagerail login` 只在 `PAGERAIL_PROXY` 带用户名密码时启动一个中转代理。它不限制域名，其余与下面的过滤代理相同；没有一次性密码的本机程序不能借它上网。
- 执行、试跑和录制期间，会有一个仅限本机、需要密码的过滤代理：只绑定 127.0.0.1 的随机端口，每个浏览器 context 一个随机密码，随 context 关闭。它只能连到 `allowed_origins`，不提供 cookie，也不能操纵浏览器；
  HTTPS 仍是浏览器与网站之间端到端加密，代理只看到主机和端口。密码不写进日志和 trace，也不会发给要求登录的网站。
- MCP 服务只走 stdio，不监听网络。除上面两种代理外，PageRail 不监听任何端口。
- 执行路径上没有 LLM 调用：rail 怎么执行完全由 rail 文件决定。
- 不使用浏览器的持久化配置目录（`launchPersistentContext`）。Playwright 启动 Chromium 时默认带 `--password-store=basic`（Linux）和 `--use-mock-keychain`（macOS），
  浏览器自身的 cookie 加密在这种情况下基本只是混淆；Windows 上走 DPAPI，同一用户的进程都能解密。所以浏览器加密不作为 PageRail 的安全保证，登录态由 PageRail 自己加密（第 5 节）。

## 7. 有 shell 的 Agent：需要你在 Agent 端配置

A2 和你是同一个系统用户，PageRail 无法在技术上区分"你"和"以你的身份运行的程序"。下表是 A2 能绕过的地方，以及对应要禁止的操作：

| A2 能做的 | 要禁止的 |
|---|---|
| 读出登录态，或调用系统凭据存储解密 | 读取 `~/.pagerail/`；读取系统凭据存储里服务名为 `pagerail` 的条目 |
| 改写 `state.db` 把审批标成已批准 | 写入 `~/.pagerail/` |
| 直接把文件写进 `rails/`，绕过启用窗口 | 写入 rails 目录（通过 `pagerail rail put` / `draft accept` 走窗口确认） |
| 用 `pagerail run --rails <目录>` 或 `pagerail mcp --rails <目录>` 加载**任意目录**里的 rail：不经过启用窗口，并能使用已保存的登录态。只禁止写入 `rails/` 挡不住这一条 | 运行带 `--rails` 的 `pagerail` 命令，修改 MCP 配置里的启动参数 |
| 用系统级自动化（模拟鼠标）点击确认窗口 | 屏幕控制、桌面自动化类工具 |
| 自己开浏览器访问网站 | 不在 PageRail 的范围内；涉及登录态的部分由上面第一行覆盖 |

以 Claude Code 为例，可以在 `settings.json` 里加 deny 规则，阻止文件类工具读写这些位置：

```json
{
  "permissions": {
    "deny": [
      "Read(~/.pagerail/**)",
      "Edit(~/.pagerail/**)",
      "Edit(./rails/**)"
    ]
  }
}
```

这些规则约束的是 Agent 的文件工具；Agent 仍可以通过 shell 命令读写同样的文件，按命令前缀写的 shell 规则也很容易换个写法绕开。
**可靠的做法是让 Agent 运行在另一个系统用户、容器或沙箱里**，让它的进程根本没有权限访问你的 `~/.pagerail`、你的凭据存储和你的桌面会话；PageRail 和审批窗口留在你自己的用户下。
Agent 日常需要的 `pagerail review`、`pagerail draft accept` 等命令只会打开窗口等你决定，不需要额外权限。

## 8. 范围外

- 本机或你的系统账户已被入侵。
- 你自己泄露登录态（例如把 `~/.pagerail` 打包发给别人）。
- 目标网站自身的漏洞（XSS、CSRF 等）：允许的 origin 上的恶意脚本能以你的登录态在该网站内做任何事，域名锁只阻止它把数据发到别的网站。
- 对目标网站的拒绝服务。

## 9. 残余风险

| 风险 | 说明 |
|---|---|
| 声明字段里的注入 | rail 读的字段本身就是攻击者可写的文字时（如工单标题），注入会在 `maxLength` 以内到达 Agent，标注为不可信内容。能否收窄取决于字段（编号只允许数字，标题做不到） |
| 闭眼批准 | 审批和启用的价值取决于你是否看了窗口里的内容 |
| rail 写得不严 | 例如成功证据太宽，导致"假成功"。静态检查和接地检查覆盖一部分 |
| 风险推断的盲区 | 用 GET 改数据、又不带防伪令牌、地址里也没有删除类词语的操作，录制推断不出写操作；这时靠你录制时用 Alt+Shift+W / D 标注 |
| 换写法绕过重复检测和拒绝冷却 | 两者按参数的精确取值识别，**只防误操作，不防蓄意改写参数**。多一个空格、换一种 Unicode 写法或改一个字，就是另一个操作：非破坏性的 write 操作被拒绝后，换个写法可能**直接执行**，不再询问。每次都必须由人决定的操作，应把 rail 的风险标为 `destructive` |
| dns-prefetch、preconnect | 网页可以提示浏览器提前解析域名或建立连接，域名锁不检查这两种提示。测试中即使不装域名锁也没有观察到解析或连接，所以既没有确认会泄露，也没有证明不会 |
| 补充步骤里的写操作 | `WRITE_BLOCKED` **不能保证补充步骤不写数据**。它只拦页面、iframe 和普通 Worker 发出的 HTTP 写请求，不覆盖 WebSocket 消息和 SharedWorker 的请求，也认不出用 GET 改数据的操作。这是已知限制，测试 `added-steps.test.ts` 记录了这一行为。启用 rail 时请留意窗口里标出的补充步骤 |
| 依赖 Playwright 内部结构的补丁 | Playwright 1.61 会把代理密码发给返回 401 的网站，并写进 trace。PageRail 用一个依赖其内部结构的补丁，把本机代理的一次性密码限定在代理自己的地址。结构对不上时直接报错，不会带着风险运行；真实的上游密码不依赖这个补丁。上游从 1.65 起修复，但升级会影响录制器，所以暂时锁定 1.61.1 |
| 自带的 Chromium 版本较旧 | 版本随 Playwright 锁定（目前是 149），得不到之后的安全更新，而它要打开真实网站。日常运行建议用 `--channel msedge`，由系统更新浏览器 |
| 过滤代理按主机和端口判断 | 它不区分同一主机和端口上的不同路径，也不检查主机名解析到哪个地址。数据仍可发往 `allowed_origins` 里的任何主机，所以这个列表应尽量短 |
| 本地敏感文件 | 失败轨迹（trace）含页面内容和 cookie，只在失败时保留，存放在 `~/.pagerail/traces/`，同样需要第 7 节的配置 |

## 10. 审计日志

每次调用（包括被拒绝的）写一行 JSON 到 `~/.pagerail/audit/YYYY-MM-DD.jsonl`：

```json
{"ts":"2026-12-10T08:00:00.000Z","call_id":"c_01J…","rail":"wp_create_draft","origin":"mcp","params_hash":"…",
 "params":{"title":"…"},"status":"SUCCEEDED","code":null,"side_effect":"committed",
 "approval_id":null,"duration_ms":4210,"steps_done":3,"blocked_requests":["https://cdn.example.com"],"trace":null}
```

| 字段 | 含义 |
|---|---|
| `ts`、`call_id`、`rail` | 时间、调用编号、rail 名称 |
| `origin` | 调用来源：`mcp` 或 `cli` |
| `params_hash`、`params` | 参数的哈希与参数本身；`x-sensitive: true` 的参数记为 `"***"`。哈希以 `h1:` 开头，用本机密钥计算（HMAC-SHA-256），只拿到日志的人无法靠逐个尝试还原敏感参数 |
| `status`、`code` | 结果状态与错误码 |
| `side_effect` | `none` / `unknown` / `committed` |
| `approval_id` | 本次使用的审批 |
| `duration_ms`、`steps_done` | 用时与完成的步骤数 |
| `blocked_requests` | 被域名锁拦下的来源，不含路径。`connect://主机:端口` 表示过滤代理拒绝的连接，它不知道连接的用途。这些拦截不会让调用失败；主框架要离开 `allowed_origins` 时才会以 `DOMAIN_BLOCKED` 失败 |
| `trace` | 失败轨迹的路径（不含内容） |

日志不含登录态和页面内容。`state.db` 则以明文保存每次成功调用的输出，用来说明重复调用与哪次结果冲突；输出字段上的 `x-sensitive` 目前不起作用。两者都是普通文件：对 A2 来说可以改写，需要第 7 节的配置才能作为可信记录。

**从旧版本升级**：

- 升级前写下的审计日志不会改写，里面的 `params_hash` 是不带密钥的哈希，敏感参数取值范围小时仍可被枚举。介意的话请自行删除旧日志。
- `state.db` 里的旧哈希在第一次启动时原地转换，重复检测和拒绝冷却的记录都保留。
- 升级前还没用掉的审批会过期，需要重新申请，因为旧记录里没有 rail 内容的哈希。
- 哈希密钥由系统凭据存储（或 `PAGERAIL_STATE_KEY`）里的主密钥派生；没有主密钥的环境使用 `~/.pagerail/local.key`，它和 `state.db` 放在一起，只能防住单独拿到日志或数据库的人。
  密钥丢失或更换后，无法再判断是否重复，调用会以 `CONFIG_INVALID` 拒绝执行。
- 过期审批的密文由运行中的 PageRail 清除；没有进程运行时，要等下次启动。
