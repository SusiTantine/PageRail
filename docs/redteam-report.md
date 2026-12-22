# 红队测试报告

分支 `redteam`，基于 `32d4138`，2026-12-22。目标是证伪 README 的 G1–G7 和 [威胁模型](threat-model.md) 的保证。
只在本机夹具上进行，使用临时 `PAGERAIL_HOME`，没有访问外部网站。第 1 至 5 节是修复前的记录，保留原样；**修复情况见第 6 节**。

## 1. 结论

基线：`test/unit` 与 `test/component` 共 22 个文件、386 个测试全部通过。`test:wp` 需要 Docker，测试时没有运行（修复后已跑，见第 6 节）。

| 编号 | 问题 | 结论 | 涉及 | 攻击者 | 严重程度 | 回归测试 |
|---|---|---|---|---|---|---|
| RT-03 | 子资源重定向可以到达外部 origin | 成立 | G3 | A3 | 中 | 有，20/20 复现 |
| RT-04 | WebRTC 不受域名锁约束 | WebRTC 成立（UDP、TCP）；preconnect、dns-prefetch 未确认 | G3 | A3 | 中 | 有，20/20 复现 |
| RT-11 | Worker 里的 WebSocket、页面和 Worker 里的 WebTransport 不受域名锁约束（新发现） | 成立 | G3 | A3 | 中 | 有，20/20 复现 |
| RT-06 | 审批窗口分不清只有敏感参数不同的操作 | 成立 | G6 | A1 | 中，仅限敏感参数决定操作对象的 rail | 有 |
| RT-01 | 审批窗口不显示不可见字符和空白差异 | 部分成立；双向控制符不成立 | G6 | A1 | 低 | 有 |
| RT-02 | 审批没有绑定 rail 内容 | 部分成立；运行中热加载不成立 | G6 | A4 | 低 | 有 |
| RT-05 | 从 `params_hash` 枚举出敏感参数 | 成立 | 威胁模型第 10 节 | 拿到日志的人 | 低 | 有 |
| RT-07 | 看起来相同的参数绕过重复检测和拒绝冷却 | 成立 | G6 | A1 | 低 | 有 |
| RT-08 | 误点"全部同意" | 不成立；剩余部分属于"闭眼批准" | G6 | — | — | 对照测试 |
| RT-09 | 试跑窗口原样显示 Agent 写的数据来源（新发现） | 成立 | 威胁模型第 5 节 | A2 / A4 | 低 | 有 |
| RT-10 | 第 7 节的配置漏掉了 `--rails <任意目录>`（新发现） | 文档缺口，不是新漏洞 | G1 | A2 | — | 无，只读了代码 |
| RT-12 | 补充步骤的写请求拦截可被 WebSocket 和 SharedWorker 绕过（实现代理时发现） | 成立，**未修** | `WRITE_BLOCKED` | A3 / A4 | 低 | 无，用临时脚本确认 |

没有发现 A1 能自行批准操作、跳过 `destructive` 审批或读到登录态的办法。

## 2. 证据的局限

- 网络测试只断言"白名单外的本机服务器什么都收不到"，不验证能携带多少数据。
- 网络测试关闭了 Chromium 对回环地址的访问检查（`test/redteam/outside.ts` 的 `PUBLIC_LIKE`），因为真实的外部网站不在回环地址上，没有这层保护。
- 评估代理方案用的是临时脚本，没有保留；其中的代理只是原型，只试过 HTTP 站点。
- 审批是在测试里直接调用 `store.approve` / `store.deny` 写入的，代表用户点了按钮，不代表 Agent 能做到。
- 窗口测试使用无头 Chromium，没有测试真实桌面上的抢焦点行为。

复现（PowerShell）。修复前的预期：网络测试 13 个失败、15 个通过；其余 14 个失败、5 个通过：

```powershell
$env:PAGERAIL_HOME = Join-Path $env:TEMP "pagerail-redteam"
npx vitest run test/redteam            # 全部
npx vitest run test/redteam -t RT-06   # 单项，换成对应编号
```

## 3. 成立的问题

### RT-03 子资源重定向可以到达外部 origin（中）

- **前提**：允许的 origin 上有开放重定向，并且攻击者能在页面上放图片或样式，或者能运行脚本。
- **原因**：重定向产生的后续请求，Playwright 会自动放行，不交给 `context.route`（`playwright-core` 的 `_onRequest`，`redirectedFrom` 分支）。
  `src/browser/domain-lock.ts` 只对导航请求做重定向预检，其他请求直接 `route.continue()`。
- **复现**：图片、样式、`fetch`、Worker 里的 `fetch`，修复前连跑 20 次，每种都是 20 次失败。`sendBeacon` 20 次都没有漏。
- **更正**：本报告第一版写"只有 Worker 会漏，图片和 CSS 不会"，这是错的。主文档经过 `route.fulfill` 后，Chromium 不知道它的来源地址，
  便按"本地网络访问"规则拒绝它访问 127.0.0.1；Worker 的脚本来自真实响应，所以不受影响。关掉这项检查后，图片同样会漏。外部服务器在公网上时没有这层保护。
- **事前还是事后**：事后。锁只记录 origin，调用不会停止。这与 README G3 的"调用立即停止"、威胁模型 A3 一列不符。

### RT-04 WebRTC 不受域名锁约束（中）

- **前提**：攻击者能在允许的页面上运行脚本。
- **原因**：WebRTC 不经过 HTTP 请求拦截，`src/browser/launch.ts` 也没有限制它。
- **复现**：TURN over UDP 和 TURN over TCP，分别在主页面、`srcdoc` iframe、脚本创建的空白 iframe 里，共 6 种，每种都是 20 次失败。
- **启动参数**：`disable_non_proxied_udp` 能挡住 UDP，挡不住 TCP。
- **preconnect、dns-prefetch：未确认**。在精简版和完整 Chromium 上，即使不装域名锁也没有观察到连接或解析，net-log 里也没有记录。没有观察到不等于安全，已写入威胁模型的残余风险。

### RT-11 WebSocket 与 WebTransport 不受域名锁约束（中，新发现）

- **前提**：攻击者能在允许的页面上运行脚本。
- **原因**：`context.routeWebSocket` 只作用于页面，不作用于 Worker；WebTransport 走 QUIC，没有任何拦截。
- **复现**：Worker 里的 WebSocket、页面里的 WebTransport、Worker 里的 WebTransport，每种都是 20 次失败。

### RT-03、RT-04、RT-11 的修复方案评估

**逐请求检查堵不全，所以没有实现，等待决定。** 下表每种组合在 14 个通道上各试一次：

| 方案 | 仍能到达外部的通道 |
|---|---|
| 现状 | 图片、样式、`fetch`、Worker `fetch`、6 种 WebRTC、Worker WebSocket、2 种 WebTransport |
| 浏览器级 CDP `Fetch` 拦截 | 6 种 WebRTC、Worker WebSocket、2 种 WebTransport |
| 同上，再禁用页面和 iframe 里的 `RTCPeerConnection` | Worker WebSocket、2 种 WebTransport |
| 只加 WebRTC 启动参数 | 除 3 种 UDP WebRTC 外，与现状相同 |
| 每个 context 走本地过滤代理 | 3 种 UDP WebRTC |
| **过滤代理 + WebRTC 启动参数** | **没有**（在完整 Chromium 上重试一次，结果相同） |
| 过滤代理 + 禁用 `RTCPeerConnection` | 没有 |

`Fetch` 拦截能在每一跳发出前看到请求，但看不到 WebSocket 和 WebTransport；注入脚本不进 Worker，无法在那里禁用接口。

**过滤代理的做法**：PageRail 在 127.0.0.1 上为每个 context 开一个代理，只放行 `allowed_origins` 的主机和端口，其余一律拒绝并记录。

- 好处：在网络出口统一检查，不依赖列举浏览器接口；不需要解密 HTTPS，也不缓冲响应；多跳重定向链也能事前拦截。
- 代价与待确认的问题：
  1. **会监听本机 TCP 端口**，与威胁模型第 6 节"不监听任何 TCP 端口"的说法有出入。可用随机端口加每次随机的代理密码，并随 context 关闭；它不提供 cookie，也不能操纵浏览器。
  2. HTTPS 只能看到主机和端口，看不到路径和方法，所以现有的 `context.route`（含补充步骤的写请求拦截）要保留，作为第一层。
  3. 需要能串联 `PAGERAIL_PROXY`（含 HTTPS、SOCKS5 和认证）以及 bypass 规则，这是主要的工作量。
  4. 错误要能对应到 `DOMAIN_BLOCKED`：代理记录越界目标，区分"直接的外部子资源"（现在只记录、不失败）和"重定向越界"（应停止调用）。
  5. HTTPS 站点、允许 origin 上的正常 WebSocket、流式响应、大文件都还没有测试。
  6. 依赖 WebRTC 的网站会不能用；录制器共用同一个锁，也会受影响。

**建议**：采用"过滤代理 + WebRTC 启动参数"，再把禁用 `RTCPeerConnection` 作为第二层。

### RT-06 审批窗口分不清只有敏感参数不同的操作（中）

- **前提**：rail 需要审批，并且有一个 `x-sensitive` 参数决定操作对象，例如收款账号。演示 rail 没有这种参数。
- **原因**：`params_preview` 存的就是 `***`，窗口无法得知原值。
- **影响**：被注入的 Agent 可以填入攻击者选的值。用户知道有内容被隐藏，但认真看也看不出填的是什么，两条不同的操作显示得一模一样。所以这不属于"闭眼批准"。试跑窗口同样隐藏敏感值，但会注明"不显示"。
- **修复建议**：至少标明"此值已隐藏，无法在此核对"，并显示用本机密钥计算的短指纹，让不同的值可以区分。指纹不能告诉用户值是什么；
  要能核对，需要"点击显示"，代价是把原值加密存进 `state.db`。另外可加静态检查：需要审批的 rail 使用敏感参数时给出 warning。

### RT-01 审批窗口不显示不可见字符和空白差异（低）

- **不成立的部分**：双向控制符和零宽空格在参数校验时就被拒绝（`invisibleCharPattern`），到不了窗口。
- **成立的部分**：零宽连接符 U+200D、U+200C 被校验放行，窗口原样输出，看不见；连续空格被 HTML 合并，`a b` 和 `a  b` 显示相同。
- **影响**：显示内容和实际参数不一致。实际危害有限，这类值通常匹配不上原来的目标。
- **修复建议**：和 `rail-confirm.ts` 一样使用 `escapeUnsafe`，参数单元格加 `white-space: pre-wrap`。`trial-confirm.ts` 的参数显示有同样的写法。

### RT-02 审批没有绑定 rail 内容（低）

- **不成立的部分**：服务运行中替换 rail 时，`runtime.ts` 会比对哈希并作废审批；`rail put` / `rail rm` 也会作废。
- **成立的部分**：服务没有运行时直接改了 rail 文件（例如 `git pull` 带来新版本），重启后没有旧哈希可比，旧审批能用在新步骤上。
- **另一处隐患（读代码，未复现）**：`reload()` 先编译、再重新读文件算哈希。文件恰好在两者之间改变时，下一次加载会误判为"没有变化"。
- **影响**：用户批准的是旧操作，执行的是新操作。前提是审批还在 1 小时有效期内，并且 rail 文件没有经过启用窗口就被换掉。A2 本来就能直接改 `state.db`，不计入。
- **修复建议**：编译时对同一份源码和站点信息计算哈希，存进审批记录，核销时比对。这样也消除了上面的隐患。

### RT-05 从 `params_hash` 枚举出敏感参数（低）

- **前提**：拿到审计日志或 `state.db`，例如备份、同步或发给别人排查问题；敏感参数取值范围小，其余参数在日志里可见。
- **原因**：`params_hash` 是对全部参数（含敏感参数）的无盐 SHA-256。
- **影响**：测试枚举 1 万个候选，还原出了 4 位 PIN。手机号的取值范围也在可枚举的量级，没有实测。`state.db` 的 `key_hash` 在幂等键包含敏感参数时同理。
- **修复建议**：改用 HMAC-SHA256，密钥放在系统凭据存储里，不能放在 `state.db`。升级后旧哈希不再匹配，需要让未完成的审批过期，并考虑旧的重复记录。

### RT-07 看起来相同的参数绕过重复检测和拒绝冷却（低）

- **前提**：幂等键里有文字参数。
- **结果**：`Hello` 成功后，加零宽连接符、行尾空格或不换行空格的 `Hello` 会直接执行。用户刚拒绝过重复的 `Hello` 时也一样。
- **影响**：出现用户分辨不出的重复数据，拒绝没有起到作用。`destructive` rail 不受影响，每次仍要审批，只是会再问一次。
  Agent 换一个真正不同的标题总能绕过，这属于设计边界；这里只指看不出差别的写法。
- **修复建议**：重复检测和拒绝冷却使用另一个更宽松的键：去掉不可见字符、统一空白字符、去掉首尾空白。误判的代价是多一次审批；拒绝冷却误判时会直接拒绝 10 分钟。
  **审批绑定的 `params_hash` 必须保持精确**，不能一起放宽。句中连续空格目前按文档视为不同标题，是否改变由你决定，测试没有对此做要求。

### RT-09 试跑窗口原样显示 Agent 写的数据来源（低，新发现）

- **前提**：Agent 编写 `trial.json` 并发起试跑。
- **原因**：`source` 只限长 500 字符，没有经过参数校验，`trial-confirm.ts` 也没有转义。
- **影响**：双向控制符可以打乱这一行的显示。即使转义后，它仍是出现在确认窗口里的 Agent 文字，与威胁模型第 5 节"确认窗口只展示系统掌握的事实"不符。同一窗口里的 rail 名、站点和参数由系统显示，不受影响。
- **修复建议**：使用 `escapeUnsafe`，并标明"Agent 填写，未经核实"。

### RT-12 补充步骤的写请求拦截可被 WebSocket 和 SharedWorker 绕过（低，未修）

- **前提**：rail 有 Agent 添加的补充步骤（`added: true`），并且页面脚本在这一步里通过 WebSocket 或 SharedWorker 发出写操作。
- **结果**（临时脚本，各试一次，对照组都能到达）：

| 途径 | 开启 `blockWrites` 后 |
|---|---|
| 页面 `fetch` POST、`sendBeacon`，Worker 里的 `fetch` 和 XHR POST，嵌套 Worker | 拦住，返回 `WRITE_BLOCKED` |
| SharedWorker 里的 `fetch` POST | **没有拦住** |
| 页面和 Worker 里的 WebSocket 消息，以及事先已打开的 WebSocket | **没有拦住** |

- **原因**：`context.route` 看不到 SharedWorker 的请求；WebSocket 消息没有"读"或"写"的标记，目前一律放行。
- **影响**：补充步骤可能改动数据而不报 `WRITE_BLOCKED`。操作仍只能发往 `allowed_origins`；启用 rail 时窗口会标出补充步骤。
- **可选的修复**：补充步骤期间禁止 WebSocket 发送，并在过滤代理里拒绝来自 SharedWorker 的连接；代价是依赖它们的页面在补充步骤里可能无法工作。等你决定。

## 4. 不成立或属于文档缺口的

### RT-08 误点"全部同意"：不成立

每条默认"暂不处理"，"全部同意"只做标记，还要点另一个位置的"提交"。测试确认：窗口打开后焦点不在按钮上，按回车、空格或双击"全部同意"，审批都保持 pending。
用户不看内容就依次点两个按钮，属于已声明的"闭眼批准"。可选的加固：窗口出现后延迟约 1 秒再启用按钮。

### RT-10 `--rails <任意目录>`：文档缺口

`pagerail run --rails <目录>` 和 `pagerail mcp --rails <目录>` 可以加载任何目录里的 rail，不经过启用窗口，并能使用已保存的登录态。
A2 能绕过 G1 已经写在威胁模型里，不算新漏洞。但第 7 节只建议禁止写入 `rails/`，照做的用户会以为已经堵住。建议在第 7 节补上这一条。

## 5. 建议的修复顺序

1. RT-03、RT-04、RT-11：直接违反 G3，用同一个方案修复。等待你对过滤代理方案的决定。
2. RT-06：需要你先选择"只显示指纹"还是"点击显示原值"。
3. RT-02、RT-05：都要改 `state.db` 的内容，适合连着做，仍然分开提交。
4. RT-01、RT-09、RT-07。
5. 更新 `threat-model.md`：G3 的 A3 一列、RT-10，以及各项修复后的说明；同时统一 README 和 `architecture.md` 对子资源重定向的描述。

## 6. 修复情况

| 编号 | 提交 | 测试 | 修复前 | 修复后 | 剩余限制 |
|---|---|---|---|---|---|
| RT-03 | `5099eb0` | `network*.test.ts`（重定向 5 种）、`proxy.test.ts` | 4 种泄漏，各 20/20 | 三个浏览器各 20/20 次外部收到 0 次 | 按主机和端口放行，不区分路径 |
| RT-11 | `5099eb0` | `network*.test.ts`（Worker WebSocket、WebTransport、SharedWorker 共 5 种） | 原有 3 种泄漏，各 20/20；SharedWorker 2 种是后加的，没有修复前的记录 | 三个浏览器各 20/20 次外部收到 0 次 | WebTransport 不可用 |
| RT-04 | `3957c25` | `network*.test.ts`（WebRTC 6 种） | 6 种泄漏，各 20/20 | 三个浏览器各 20/20 次外部收到 0 次 | WebRTC 不可用；preconnect、dns-prefetch 未确认 |
| RT-01、RT-09 | `3fd0d94` | `confirm-windows.test.ts`、`display.test.ts` | 失败 | 通过 | — |
| RT-02 | `ce9b656` | `approvals.test.ts` | 失败 | 通过 | 升级时未用掉的审批过期 |
| RT-05 | `baf2b68` | `approvals.test.ts`、`local-key.test.ts` | 失败 | 通过 | 旧审计日志里的哈希不改写 |
| RT-06 | `9f7913e` | `confirm-windows.test.ts` | 失败 | 通过；断言按你的决定改为"点击后可核对" | 没有密钥时无法核对 |
| RT-07 | `d4ca4f1` | `approvals.test.ts` | 8 个断言失败 | 按你的决定不改行为，测试改为记录既定行为 | 换个写法就能绕过，已写入威胁模型 |
| RT-10 | 文档 | — | — | 威胁模型第 7 节已补 | 需要在 Agent 端配置 |
| RT-12 | — | — | — | **未修** | 见第 3 节 |

网络测试在精简版 Chromium、完整 Chromium 和 Microsoft Edge 上各连跑 20 次。每次都带对照组（普通浏览器必须能到达外部），并要求页面确实运行到结束。

实现代理时还发现并修掉了方案自身的一个问题：Playwright 会把代理密码当作网站密码，发给任何返回 401 的允许站点，并写进 trace。两者都有测试。

`test:wp` 在代理接入后跑过一次：3 个文件、13 个测试全部通过。

新增依赖 `proxy-chain` 3.0.3（Apache-2.0），它带来 `socks`、`socks-proxy-agent`、`agent-base`、`smart-buffer`（MIT）和 `tslib`（0BSD）；都没有安装脚本。
