# Rail 规格（rail.yaml）

Draft · spec_version 1 · 2026-11-29

一个 rail 文件描述一个"可以被 Agent 调用的网页操作"。它是**唯一事实来源**：
MCP 工具的名称、描述、输入 schema、输出 schema、执行步骤、安全策略全部由它推导。

文件约定：`rails/<name>.rail.yaml`，文件名必须与 `name` 一致。

## 1. 顶层字段

| 字段 | 必填 | 类型 | 说明 |
|---|---|---|---|
| `spec_version` | 否 | `1` | rail 文件格式的版本，默认 1 |
| `name` | 是 | string | `^[a-z][a-z0-9_]{2,63}$`，即 MCP tool 名；以站点代号加 `_` 开头（R20） |
| `description` | 是 | string ≤ 500 | 给 Agent 看的说明（作者撰写，可信） |
| `risk` | 是 | `read` \| `write` \| `destructive` | 风险级别，决定审批与幂等策略 |
| `site` | 是¹ | string | 所属站点：站点表 `sites.yaml` 中的代号（第 10 节） |
| `allowed_origins` | 否² | string[] ≥ 1 | 纯 origin（`scheme://host[:port]`），浏览器只能访问这些；须包含站点的地址 |
| `auth_profile` | 否 | string | 登录态名称，对应 `~/.pagerail/profiles/<name>.yaml`；不填则匿名访问 |
| `params` | 是 | 受限的 JSON Schema | 见 1.1 |
| `idempotency` | 否 | object | 见第 6 节；仅 write / destructive 生效 |
| `rate_limit` | 否 | `{ max: int, per: duration }` | 默认 `{ max: 10, per: 1m }` |
| `timeouts` | 否 | `{ step: duration, call: duration }` | 默认 `10s` / `120s` |
| `steps` | 是 | Step[] ≥ 1 | 见第 3 节 |
| `output` | 否 | map<字段名, Extractor> | 见第 5 节；不填则成功时 `data = {}` |

¹ rails 目录中的 rail 必须声明（R20）；单独编译、不带站点表时不检查。
² 不写时取站点地址的 origin；只有需要额外的来源（如单点登录的域名）时才写，写了就要列全。

`duration` 格式：`^\d+(ms|s|m|h)$`，例如 `500ms`、`10s`、`10m`。

### 1.1 参数（params）

`params` 使用 JSON Schema 的一个**受限子集**，由 rail 元 schema 强制：

```yaml
params:
  type: object
  required: [title]          # 可选；只能引用已声明的属性
  properties:
    title: { type: string, minLength: 1, maxLength: 200 }
```

- 根必须是 `type: object`，只允许 `type`、`required`、`properties` 三个键。
- 每个属性是**扁平的标量**，`type` 只能是 `string`、`integer`、`number`、`boolean` 之一（不支持数组、嵌套对象、`$ref`、`oneOf` / `anyOf`、`type` 数组等）。
- 属性上只允许以下关键字：

  | 关键字 | 适用类型 |
  |---|---|
  | `description`、`default`、`x-sensitive` | 全部 |
  | `minLength`、`maxLength`、`pattern`、`enum`、`x-multiline` | string |
  | `minimum`、`maximum` | integer、number |

- 参数名为 snake_case，且不以 `_` 开头：`_` 前缀保留给 `_approval_id`、`_items`（R2）。

**编译器自动追加的约束**（作者无需手写；只用于服务端 ajv 校验，不出现在对外发布的 MCP inputSchema 中）：

| 约束 | 做法 |
|---|---|
| 禁止多余字段 | 根对象 `additionalProperties: false` |
| 拒绝不可见字符 | 每个 string 参数用 `allOf` 追加 `{ type: string, pattern: "^(?:[\\u200C\\u200D]\|[^\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}])*$" }`，不覆盖作者自己的 `pattern`。ajv 默认对 `pattern` 启用 `u` 标志，`\p{…}` 可直接使用 |
| 多行文本 | 参数声明 `x-multiline: true` 时，上述 pattern 额外放行 `\n`、`\r`、`\t` |

- 对外发布的 inputSchema 不含上述 Unicode 属性正则，因为部分 MCP 宿主用不支持 `\p{…}` 的正则引擎校验 schema。服务端校验始终使用完整 schema。
- 参数值**原样**填入网站，不做任何规范化：用户要求填什么就填什么。规范化只用于比较（见 4.3）。
- 保留 ZWJ / ZWNJ（U+200D / U+200C）：它们是 emoji 组合序列和波斯语、印地语等文字的组成部分。
- 拒绝 U+2028 / U+2029（行分隔符 / 段分隔符），使未声明 `x-multiline` 的参数真正是单行。
- `maxLength` 沿用 ajv 的计数方式：一个 Unicode 码点算 1（😀 算 1；由多个码点组成的字形簇，如 👨‍👩‍👧，算多个）。
- `x-multiline`、`x-sensitive` 通过 `ajv.addVocabulary` 注册。ajv 默认 `strictSchema: true`，未注册的关键字会直接报错。
- `default` 由 ajv（`useDefaults: true`）在校验时填入，之后的模板渲染和幂等键都使用填充后的值。

**保留参数 `_approval_id`**：由编译器加入对外发布的 inputSchema（`{ type: string, pattern: "^[0-9A-Za-z]{8}$" }`），
不参与参数哈希和幂等键。服务端按 Crockford Base32 规则规范化：不区分大小写，`I`/`L` 视为 `1`，`O` 视为 `0`。

**保留参数 `_items`**：批量调用（architecture.md 4.2(7)），数组，1–200 项，每项是一次调用的参数。因为批量调用只传 `_items`，
对外发布的 inputSchema 根对象不再列 `required`，必填参数写在根对象的 `description` 里；服务端对每一项按完整 schema 校验。

**数值参数**

- integer 参数必须声明 `minimum` 和 `maximum`，且都在 ±(2^53−1)（`Number.MAX_SAFE_INTEGER`）之内（R3）。原因有两个：
  - MCP 请求经过 `JSON.parse`，超出这个范围的整数在校验之前就已经丢了精度（`9007199254740993` 会变成 `9007199254740992`）；
  - JSON Schema 的 `type: integer` 也接受 `1e21` 这样的值。

  限定范围后，超范围的输入一律被 `minimum` / `maximum` 拒绝。
- 可能超出这个范围的 ID（如 19 位雪花 ID）请声明为 string：`{ type: string, pattern: "^[0-9]{1,30}$", maxLength: 30 }`。
- `number`（小数）参数可以声明，但不能用于模板（R17），因为 `String(1e-7)` 会得到 `"1e-7"`。

## 2. 定位器（Locator）

一个定位器对象**只能**包含下列"主键"之一，外加可选修饰：

| 主键 | 对应 Playwright | 示例 |
|---|---|---|
| `role`（+ 可选 `name`） | `getByRole(role, { name, exact })` | `{ role: button, name: "Save Draft" }` |
| `label` | `getByLabel(label, { exact })` | `{ label: "Add title" }` |
| `placeholder` | `getByPlaceholder` | `{ placeholder: "Search posts" }` |
| `testid` | `getByTestId` | `{ testid: "submit" }` |
| `text` | `getByText(text, { exact })` | `{ text: "Move to Trash" }` |
| `alt` | `getByAltText(alt, { exact })` | `{ alt: "Company logo" }` |
| `title` | `getByTitle(title, { exact })` | `{ title: "Delete row" }` |
| `css` | `locator(css)` | `{ css: "#the-list tr" }` — 产生 warning（R9） |

修饰：
- `exact`：默认 `true`，大小写敏感的整串匹配。设为 `false` 时为大小写不敏感的子串匹配。两种模式下 Playwright 都会规范化空白。
- `within`：另一个定位器，把查找范围限定在它内部，例如 `{ role: link, name: "Edit", within: { css: "#post-42" } }`。
- `has_text`：只保留包含这段文字的匹配（大小写不敏感的子串，即 Playwright 的 `filter({ hasText })`），例如 `{ role: listitem, has_text: "Beta" }`。可用模板。
- `visible: true`：只保留可见的匹配（`filter({ visible: true })`），用于页面上有隐藏副本的情况。
- `frame`：元素在这个定位器找到的 iframe 里（`contentFrame()`）。嵌套的 iframe 由 frame 定位器自己的 `frame` 表示，例如
  `{ label: "Body", frame: { css: "#editor", frame: { css: "#outer" } } }`。iframe 里的页面同样受域名锁约束：来自白名单之外的 iframe 不会加载。

解析顺序：先进入 `frame`，再在 `within` 的范围内找，最后应用 `has_text` / `visible` 筛选。

不支持 XPath，也不支持 `nth` / `first` —— 匹配多个就是歧义，应该通过 `within` / `has_text` 收窄，而不是挑一个。

**严格性**：执行动作时，匹配数必须恰好为 1。
- `0`（等到步骤超时）→ `LOCATOR_NOT_FOUND`；
- `>1` → `LOCATOR_AMBIGUOUS`。这依赖 Playwright 动作自带的严格模式（strict mode），而不是动作前单独数一次。

注意：`role` 定位器默认忽略隐藏元素，`css` 与 `text` 定位器不忽略。响应式页面常有隐藏的"手机版"副本，后两者更容易报歧义。

## 3. 步骤（Step）

每个步骤**只能**有一个动作键，外加可选的公共字段。

| 动作 | 形式 | 说明 |
|---|---|---|
| `goto` | `goto: "<path 或 URL>"` | 相对路径以 `allowed_origins[0]` 为基准 |
| `go_back` | `go_back: true` | 浏览器后退 |
| `reload` | `reload: true` | 刷新当前页 |
| `fill` | `fill: <Locator>`，`value: <模板串>` | 清空后填入 |
| `select` | `select: <Locator>`，`option: <模板串>` | 按选项文本选择 |
| `check` / `uncheck` | `check: <Locator>` | 复选框 |
| `click` | `click: <Locator>` | 单击 |
| `dblclick` | `dblclick: <Locator>` | 双击 |
| `hover` | `hover: <Locator>` | 鼠标悬停，用于展开悬停菜单、显示行内操作链接 |
| `clear` | `clear: <Locator>` | 清空输入框 |
| `press` | `press: <Locator>`，`key: Enter \| Tab \| Escape` | 按键（白名单） |
| `upload` | `upload: <Locator>`，`files: [<模板串>, …]` | 选择要上传的文件（见 3.3） |
| `wait_for` | `wait_for: { visible \| hidden: <Locator> }` 或 `{ url_matches: <regex> }` | 显式等待 |
| `assert` | `assert: <Expect>` | 纯检查，不操作页面；常用于前置核对 |
| `custom` | `custom: <动作名>`，`args: { … }` | 调用在代码中注册的自定义动作（见 3.1） |

公共字段：

| 字段 | 说明 |
|---|---|
| `expect` | 动作之后必须满足的条件（第 4 节） |
| `dialog` | 这一步会弹出的对话框以及怎么回答，见 3.2。没有声明的对话框会让调用停下 |
| `commit` | `true` 表示"执行这一步就可能已产生副作用"。**第一个** commit 步骤是副作用边界，用于判定 `side_effect`（见架构文档 4.3）；**最后一个** commit 步骤的 `expect` 负责证明操作成功（R7 / R13） |
| `added` | `true` 表示这一步是编写 rail 时补充的、录制中没有的步骤，见 3.4 |
| `timeout` | 覆盖本步骤的超时 |
| `description` | 写给人看的说明，会出现在审计日志与错误信息中 |

**没有 `sleep` 步骤**。需要等待时用 `wait_for` 或 `expect`。

Playwright 在每个动作前会自动等待元素满足可操作条件（已挂载、可见、稳定无动画、未被遮挡、已启用 / 可编辑），
因此 Vue / React 等页面的异步渲染、过渡动画、加载遮罩无需额外处理。需要 rail 显式声明等待的是：
**数据是否已到齐**（用 `response` 期望或等加载指示器 `hidden`）和**前端路由跳转**（用 `url_matches`）。

### 3.1 自定义动作

白名单覆盖不了的交互（拖拽排序、需要格式操作的富文本等；纯文本的 contenteditable 可以直接用 `fill`）用自定义动作扩展。自定义动作**写在代码里**（`src/actions/`），
经过代码审阅后注册；YAML 中只能按名字引用，**不能在 YAML 里写 JS**。

```ts
// src/actions/tinymce-set-text.ts
export default defineAction({
  name: 'tinymce_set_text',
  description: '在 Classic Editor 的 TinyMCE 编辑器中设置纯文本正文',
  mutates: false,                       // 本动作是否可能改动网站数据
  args: {                               // 参数 schema（与 1.1 相同的受限子集），模板渲染后用 ajv 校验
    type: 'object',
    required: ['text'],
    properties: { text: { type: 'string', maxLength: 5000 } },
  },
  async run({ page, args, locate, signal }) {
    // 只能使用传入的 page / locate；执行受域名锁、步骤超时与审计约束
  },
});
```

```yaml
- custom: tinymce_set_text
  args: { text: "{{body}}" }
```

约束：
- `args` 中可以使用模板。Gateway 在**入队前**渲染并按动作声明的 schema 校验，不通过即 `INVALID_PARAMS`（`REJECTED`，不会产生副作用）。
- `mutates: true` 的动作不能出现在 read rail 中；在 write / destructive rail 中，所在步骤必须标 `commit: true`，或位于第一个 commit 步骤之后（R15）。
- 自定义动作同样适用公共字段 `expect`、`timeout`、`description`。

### 3.2 对话框

`alert` / `confirm` / `prompt` / `beforeunload`（离开有未保存修改的页面时的确认）可能是业务流程的一环，PageRail 不替作者选择答案：
弹出对话框的步骤必须用 `dialog` 声明它，执行器只按声明回答。

```yaml
- click: { role: link, name: "Delete" }
  commit: true
  dialog:
    type: confirm               # alert | confirm | prompt | beforeunload
    action: accept              # accept（确定 / 离开）| dismiss（取消 / 留下）
    message_contains: "确定删除"  # 可选：提示文字须包含这段（规范化后比较，可用模板）
    # prompt_text: "{{name}}"   # 仅 type: prompt 且 action: accept：输入的内容（可用模板）
```

- 每个步骤最多声明一个对话框。对话框出现时，先核对类型和 `message_contains`，都满足才回答。
- 以下情况**不回答**对话框，调用立即以 `DIALOG_UNEXPECTED` 停止：步骤没有声明；类型或提示文字不符；同一步骤中出现第二个对话框；步骤之外（如提取输出时）出现对话框。
  错误信息只包含对话框类型和 rail 中的文字，不包含页面上的提示文字。
- 声明了的对话框在步骤超时前没有出现 → `ASSERTION_FAILED`。
- `dialog` 只能用于有动作的步骤（R18）。

### 3.3 文件上传

```yaml
- upload: { label: "Attachment" }
  files: ["{{attachment}}"]     # 1–10 个文件名，可用模板
  commit: true
```

- 文件只能来自**上传目录**：环境变量 `PAGERAIL_UPLOAD_DIR`，默认 `~/.pagerail/uploads/`。`files` 中的每一项（模板渲染后）必须是该目录下
  一个普通文件的**文件名**：不能包含路径分隔符、`..`、盘符，不能是符号链接或目录，大小不超过上限。
- 单个文件的大小上限默认 2 GB，可用环境变量 `PAGERAIL_UPLOAD_MAX_MB` 修改（正整数，单位 MB，例如 `500` 或 `4096`）；
  它和 `PAGERAIL_UPLOAD_DIR` 一样，设置在运行 PageRail 的环境里（MCP 配置中 `pagerail` 服务的环境变量）。设置了但值不合法时，所有上传都被拒绝。
- Gateway 在调用**入队前**检查，不满足即 `INVALID_PARAMS`（`REJECTED`，不会产生副作用）；执行器在上传前再检查一次。
  错误信息不包含文件名之外的路径信息。
- 上传会把本地文件发送到网站：不能用于 read rail，步骤须为 commit 步骤或位于第一个 commit 步骤之后（R19）。
- 文件名参数建议声明 `pattern: "^[^\\\\/:]+$"`，让不合规的输入在参数校验阶段就被拒绝。

### 3.4 补充的步骤（`added`）

从录制编写 rail 时，每个操作页面的步骤都要对应一次录制到的操作（architecture.md 4.7 的接地检查）。录制漏掉的少量步骤可以补充，标 `added: true`：

```yaml
- click: { role: tab, name: "Advanced" }
  added: true
  description: 录制时"高级"标签页已经是打开的，执行时需要先切换过去
```

- 只能使用 `goto`、`click`、`fill`、`clear`、`select`、`check`、`uncheck`、`press`、`hover`；不能是 commit 步骤，不能声明 `dialog`，必须写 `description`；一个 rail 最多 3 个（R21）。`assert` / `wait_for` 本来就不需要对应录制操作，不标 `added`。
- **执行时不能写入**：从补充步骤开始，到下一个非补充步骤开始为止，页面发出的写请求（GET / HEAD / OPTIONS 以外的方法）在发出前被拦下，调用以 `WRITE_BLOCKED` 失败。试跑和正式调用都是如此。
- 接地检查不核对补充步骤，而是逐个列为 warning（D10），供人审阅；含补充步骤的 rail 启用前必须在当前版本上试跑成功过。

## 4. 期望（Expect）

一个 Expect 对象可以包含多个键，**全部满足**才算通过。同一步骤的所有期望共用一个截止时间：动作开始时间 + 步骤超时。

| 键 | 形式 | 含义 | 强证据 |
|---|---|---|---|
| `response` | `{ method, url_matches, status }` | 本步骤动作期间，出现了满足条件的网络响应（见 4.1） | ✔ |
| `url_matches` | 正则字符串 | 动作之后主框架发生了导航，且新 URL 匹配（见 4.2） | ✔ |
| `text` | `{ locator, equals \| contains: <模板串>, match? }` | **指定元素**的文本相等或包含 | ✔ |
| `text_visible` | 模板串 | 整个页面上存在可见元素，其文本包含该字符串（大小写不敏感） | |
| `title` | `{ equals \| contains: <模板串>, match? }` | 页面 `<title>` | |
| `visible` | Locator | 该元素可见（且唯一） | |
| `hidden` | Locator | 该元素不存在或不可见（常用于等加载指示器消失） | |
| `value` | `{ locator, equals: <模板串>, match? }` | 输入框当前值相等 | |
| `checked` | `{ locator, equals: true \| false }` | 复选框 / 单选框的勾选状态 | |
| `enabled` | `{ locator, equals: true \| false }` | 元素是否可用 | |
| `attribute` | `{ locator, name, equals \| matches, match? }` | 属性值相等（`equals`）或匹配正则（`matches`） | |
| `count` | `{ locator, equals: int }` | 匹配数量相等 | |

`match` 取值 `normalized`（默认）或 `exact`，见 4.3。

### 4.1 `response` 的匹配规则

```yaml
expect:
  response:
    method: POST                          # 可选，默认任意方法
    url_matches: "/wp-admin/post\\.php$"  # 必填，对完整请求 URL 做 search 匹配
    status: 3xx                           # 可选：整数、"2xx" / "3xx"，或它们的数组；默认 [2xx, 3xx]
```

- **监听从动作开始前挂上**，到截止时间为止。如果在动作之后才开始监听，快速返回的响应可能已经错过。
- 取**第一个**满足 `method` 和 `url_matches` 的响应，再检查 `status`；状态码不符立即判定 `ASSERTION_FAILED`，不会继续等后面的响应。
- 一次重定向会产生多个响应（例如先 302、再 200），每一跳都分别参与匹配。
- 被域名锁拦截的请求没有响应，永远不会匹配。
- 只能用于有动作的步骤（`goto`、`click`、`fill`、`custom` 等），不能用于 `assert` 和 `wait_for`（R14）。

### 4.2 `url_matches` 的语义

- **在有动作的步骤上**：动作开始后，主框架发生的**任一次导航**（包括前端路由通过 History API 改变 URL）的 URL 匹配正则，即为满足。
  - 只看"当前 URL 是否匹配"不够：实测 `page.waitForURL` 在当前 URL 已匹配时约 1 ms 就返回，如果动作前的 URL 本来就能匹配，这项期望在动作还没生效时就通过了。
  - 也不能只看"最终 URL"：实测 WordPress 在回收站操作后先跳到 `edit.php?…&trashed=1&ids=N`，页面加载后再用 `history.replaceState` 去掉这些参数。
- **在 `wait_for` / `assert` 上**：检查当前 URL 是否匹配（`wait_for` 会等到匹配为止）。

### 4.3 什么是"强证据"

最后一个 commit 步骤的期望用来证明"操作确实成功了"，所以**至少要有一项强证据**（R13）：

- `response`：服务器确认收到请求并给出了预期的结果；
- `url_matches`：动作触发了导航，并到达只有成功后才会到达的地址；
- `text`：限定在特定元素（如提示框）内的文字。

`text_visible` 是整页搜索，页面上任何地方出现这段文字都算数，包括文章正文等用户可写入的内容，因此只能作为辅助。

### 4.4 文本比较规则

`text`、`title`、`value`、`attribute` 的字符串比较默认在**规范化之后**进行：
期望值（模板渲染结果）和页面实际值都经过同一个函数 `normalize`。

```ts
function normalize(s: string): string {
  return s
    .normalize('NFC')                                            // Unicode 标准等价合成（é 的两种编码视为相同）
    .replace(/(?![\t\n\v\f\r\u200C\u200D])[\p{Cc}\p{Cf}]/gu, '') // 删除控制/格式字符（零宽空格、双向控制符等），保留空白类控制符与 ZWJ/ZWNJ
    .replace(/\s+/g, ' ')                                        // 任意空白（换行、制表、NBSP、全角空格、行/段分隔符…）→ 一个空格
    .trim();
}
```

- 空白处理与 Playwright 文本匹配的规则一致。Playwright 文档原文："turns multiple spaces into one, turns line breaks into spaces and ignores leading and trailing whitespace"。
  PageRail 只额外做了 NFC 合成和 Cc/Cf 删除，全部使用 JS 内置能力（`String.prototype.normalize`、Unicode 属性正则），不引入第三方库。
- 需要逐字符比较时，在该期望上写 `match: exact`，跳过规范化。
- `text_visible` 不支持 `match`：它基于 Playwright 的 `getByText` 子串匹配，固定为"规范化空白 + 大小写不敏感"。
- 规范化消除不了网站自身对内容的加工，例如 WordPress 会把 `'` 显示为 `’`、把 `--` 显示为 `–`。核对用户输入的数据时：
  1. 优先比较输入框的 `value`，它是存储的原文（`wp_trash_post` 的前置核对就是这样做的）；
  2. 其次用 `contains` 比较一段有辨识度的片段；
  3. 避免对显示文本做整段 `equals`。

### 4.5 实现映射

Executor 只使用 `playwright` 库自身的 API。`@playwright/test` 的 `expect` 属于测试运行器，不在运行时使用。

| 期望 | 实现 |
|---|---|
| `response` | `page.waitForResponse(predicate)`，在动作前挂上 |
| `url_matches`（动作步骤） | 动作前记录 URL，监听主框架 `framenavigated`，导航后检查新 URL |
| `url_matches`（`wait_for` / `assert`） | `page.waitForURL(regex)` / 检查当前 URL |
| `visible` / `hidden` | `locator.waitFor({ state: 'visible' \| 'hidden' })` |
| `text_visible` | `page.getByText(s)` 的匹配中存在可见元素 |
| `text` / `value` / `title` / `attribute` | 轮询取值（`innerText()` / `inputValue()` / `page.title()` / `getAttribute()`），按 `match` 比较 |
| `checked` / `enabled` / `count` | 轮询 `isChecked()` / `isEnabled()` / `count()` |

- 轮询间隔 100 ms，直到截止时间。
- 轮询期间遇到导航导致的 "Execution context was destroyed" 视为暂时状态，继续轮询。

### 4.6 错误信息

断言失败的错误信息形如：`step 3 (Save draft): expect.text "Post draft updated." not satisfied within 10s`。
引号中的内容来自 rail 本身，**不包含页面文本**。

## 5. 输出（Output）

`output` 是"字段名 → 提取器"的映射。字段名须为 snake_case，且不能以 `_truncated` 结尾（R8）。

| `from` | 其他字段 | 结果 |
|---|---|---|
| `url` | `capture`：带**恰好一个**捕获组的正则 | 当前 URL 中的捕获组 |
| `text` | `locator` | 元素的 innerText |
| `attribute` | `locator`、`name`、可选 `capture` | 属性值 |
| `count` | `locator` | 匹配数量（integer） |
| `list` | `each`：每行的定位器；`max_items`；`fields`：行内字段 | 对象数组 |

所有非 `list` 提取器的公共字段：

| 字段 | 说明 |
|---|---|
| `type` | `string` \| `integer` \| `number` |
| `maxLength` | `type: string` 时**必填**（R8） |
| `enum` / `pattern` / `minimum` / `maximum` | 标准 JSON Schema 校验约束 |
| `optional` | `true` 时元素不存在返回 `null`；否则缺失即 `OUTPUT_INVALID` |
| `x-sensitive` | `true` 时审计日志中脱敏 |

> 注意区分：`capture` 是**抽取**用的正则；`pattern` 是 JSON Schema 的**校验**约束。

**提取时机与唯一性**
- 提取在所有步骤完成后进行。数据是否已到齐应由最后一步的 `expect` 保证（例如 `response` 或等加载指示器 `hidden`）。
- 非 `optional` 的字段等待其定位器出现至少一个匹配，最长等待一个步骤超时，然后读取**一次**；`optional` 字段不等待，直接读取。
- 非 `list` 字段的定位器匹配多于 1 个 → `LOCATOR_AMBIGUOUS`，与动作的严格性一致。

**列表**
- `each` 可以匹配 0 到多行；0 行得到空数组（不等待）。
- `fields` 中的定位器相对于当前行查找；`text` / `attribute` 省略 `locator` 时表示行本身；`count` 必须写 `locator`。
- 行内字段的定位器匹配多于 1 个 → `LOCATOR_AMBIGUOUS`。
- 不支持嵌套 `list`。
- `max_items` 必填且 ≤ 100；超出部分丢弃，并附加 `<字段名>_truncated: true`。

**字符串字段**（固定执行，不可关闭）：
1. 先用 4.4 节的 `normalize` 规范化；
2. 再截断到 `maxLength`：
   - 按字形簇（`Intl.Segmenter`）截断，不会把一个 emoji 或带组合符号的字符切成两半；
   - 长度按 ajv 的码点方式计数，保证截断结果一定能通过 outputSchema 校验；
   - 被截断的字段附加 `<字段名>_truncated: true`。

所有可能出现的 `<字段名>_truncated` 都由编译器写入 outputSchema（类型 boolean，可选）。

**数值字段**：
1. 捕获到的文本先 `normalize`；
2. 再要求整体匹配 `^-?\d+$`（integer）或 `^-?\d+(\.\d+)?$`（number）；
3. 用 `Number()` 解析，integer 还要求 `Number.isSafeInteger`；
4. 任一步不满足即 `OUTPUT_INVALID`。

可能超出安全范围的 ID 请用 string 类型并加 `pattern`。

## 6. 幂等（Idempotency）

```yaml
idempotency:
  key: ["{{title}}"]   # 模板列表；默认 = 全部参数（按属性名排序）
  window: 10m          # 默认 10m，最大 24h
```

- 幂等键 = `sha256(JSON.stringify([rail名, ...渲染值]))`。用列表而不是把多个值拼成一个字符串，避免 `"x"+"yz"` 与 `"xy"+"z"` 撞键。
- 渲染值只做 NFC 合成，不做空白合并：`"hello  world"` 与 `"hello world"` 视为不同的键。
- 以下情况视为**碰撞**，触发 `COLLISION_PENDING`，由用户裁决：
  - 同一键下有调用**正在排队或执行**，不论开始了多久；
  - 同一键下最近一次"有效结果"是**成功**，且结束时间在 `window` 之内；
  - 同一键下最近一次"有效结果"是**副作用未知**（`failed_unknown`），不论多久之前。
- 确定没有副作用的失败、排队中放弃的调用，不算碰撞。完整定义见架构文档 4.2(3)。

`key` 的选择体现业务语义：上例意味着"10 分钟内不应创建两篇同标题草稿"。

## 7. 模板

- 语法只有 `{{param_name}}`，不支持表达式、过滤器、嵌套、默认值。
- 可用位置：`goto`、`value`、`option`、定位器中的 `name` / `label` / `text` / `placeholder`、Expect 中的字符串、`dialog` 的 `message_contains` / `prompt_text`、`custom` 的 `args`、`idempotency.key` 的各项。
- 被引用的参数必须在 `required` 中，或声明了 `default`（R4），因此渲染时值总是存在。
- `css` 定位器中**只允许插入 `minimum ≥ 0` 的 integer 参数**（如 `#post-{{post_id}}`）：值只含数字，无法改变选择器结构；插入其他类型为 error（R4）。
- 插值规则：
  - 在 `goto` 中：值先 `encodeURIComponent`；URL 路径部分（`?`、`#` 之前）的参数值不能是 `.` 或 `..`（浏览器会把它解析成当前 / 上级目录，改变访问的页面），Gateway 直接以 `INVALID_PARAMS` 拒绝；绝对 URL 的 scheme / host / port 部分不能含模板（R5）；
  - 在其他位置：作为**字面量**传给 Playwright（定位器使用 `exact` 匹配），从不拼接进 CSS / 正则 / 代码（上一条 `css` 中的非负整数除外）。
- 插值时的类型转换：
  - integer → `String(n)`。安全整数范围内一定输出纯十进制数字，不会出现科学计数法（见 1.1）；
  - boolean → `"true"` / `"false"`；
  - `number` 不允许插值（R17）。
- 不支持在 rail 中书写字面量 `{{`。

## 8. 静态检查规则

`pagerail check` 与 MCP 启动时执行。**E** = error（拒绝加载），**W** = warning。

| 规则 | 级别 | 内容 |
|---|---|---|
| R1 | E | `name` 格式合法，且与文件名一致、在目录内唯一 |
| R2 | E | `params` 符合 1.1 的受限形状（由元 schema 检查）；参数名 snake_case 且不以 `_` 开头；`required` 只引用已声明属性 |
| R3 | E | string 参数必须有 `maxLength`；integer 参数必须有 `minimum` 和 `maximum`，且在 ±(2^53−1) 之内 |
| R4 | E / W | 每个 `{{x}}` 必须引用已声明参数，且该参数在 `required` 中或有 `default`（E）；`css` 定位器中引用了非 integer 参数或 `minimum < 0` 的 integer 参数（E）；声明了但没用到（W） |
| R5 | E | `allowed_origins` 均为纯 http(s) origin；绝对 URL 的 `goto` 在 origin 部分不含模板，且 origin 在白名单内 |
| R6 | E | write / destructive 至少有一个 `commit: true` 步骤；read 不得有 commit 步骤 |
| R7 | E | 最后一个 `commit: true` 步骤必须有 `expect` |
| R8 | E | 输出 string 字段必须有 `maxLength`；`list` 必须有 `max_items` 且 ≤ 100、不得嵌套；`capture` 正则恰好一个捕获组；字段名不得以 `_truncated` 结尾 |
| R9 | W | 使用了 `css` 定位器 |
| R10 | W | read rail 声明了 `idempotency`（将被忽略） |
| R11 | E | `auth_profile` 对应的 profile 配置存在，且其 `origin` 在 `allowed_origins` 内（`check --no-profiles` 可跳过，供 CI 使用） |
| R12 | E | rail 中所有正则（`url_matches`、`capture`、`matches`，以及会作用于 Agent 输入的参数 `pattern`）都能以 `u` 标志编译，且通过现成的 ReDoS 检测库（如 `safe-regex2`）的检查 |
| R13 | E | 最后一个 `commit: true` 步骤的 `expect` 至少包含一项强证据：`response`、`url_matches` 或 `text` |
| R14 | E | `response` 期望只能用于有动作的步骤，不能用于 `assert` / `wait_for` |
| R15 | E | `custom` 引用的动作必须已注册；`mutates: true` 的动作不能用于 read rail，且所在步骤须为 commit 步骤或位于其后 |
| R16 | W | 使用了 `custom` 动作（提示审阅其实现） |
| R17 | E | `number` 类型参数不能用于模板 |
| R18 | E | `dialog` 只能用于有动作的步骤，不能用于 `assert` / `wait_for` |
| R19 | E | `upload` 不能用于 read rail；所在步骤须为 commit 步骤或位于第一个 commit 步骤之后；`files` 中的字面量部分不能包含路径 |
| R20 | E | 声明了 `site`，且站点表中有这个代号；`name` 以"代号_"开头；站点地址的 origin 在 `allowed_origins` 内；站点表本身格式正确（第 10 节） |
| R21 | E | `added: true` 的步骤只能用 `goto` / `click` / `fill` / `clear` / `select` / `check` / `uncheck` / `press` / `hover`，不能是 commit 步骤，不能声明 `dialog`，必须有 `description`；最多 3 个；`assert` / `wait_for` 不标 `added`（3.4） |
| R22 | W | 没有 `enum` / `pattern` 约束的 string 参数用在 URL 路径或定位器里：调用方能借它改变访问的页面或操作的元素（查询参数中的值经过编码，不报） |

所有正则在运行时同样以 `u` 标志编译。

## 9. 登录态 profile

`~/.pagerail/profiles/wp_admin.yaml`：

```yaml
origin: http://localhost:8080
locale: en-US
login_url_pattern: "/wp-login\\.php"   # 任何一步之后命中即 AUTH_EXPIRED
```

`wp_admin.state.enc` 由 `pagerail login wp_admin` 生成：只含该站点的 cookie，用系统凭据存储中的密钥加密，不手写、不入库。

## 10. 站点表

rails 目录中的 `sites.yaml` 登记 rail 所在的网站。每个站点只写一次，rail 用 `site: <代号>` 引用：

```yaml
wp:
  title: 演示 WordPress 后台            # 人们对这个网站的叫法，1–40 字
  url: http://localhost:8080/wp-admin/  # 入口地址，可以带路径和查询参数
hr:
  title: 人事系统
  url: https://oa.example.com/portal/hr/index.html
```

- **代号**：`^[a-z][a-z0-9]{1,15}$`，只含小写字母和数字，**不含下划线**，这样 rail 名中第一个 `_` 之前就是代号，读起来没有歧义。
- **它用来做什么**：
  - Agent 选工具：工具说明末尾写着站点名称和一个简短标签（主机名加路径，不含查询参数，最多 40 字符），完整地址只在 MCP 服务说明（`instructions`）里出现一次；
  - rail 的 `allowed_origins` 默认取站点地址；
  - 录制时 `--site` 决定录制的网站、起始页面和 rail 名前缀。
- **与登录 profile 分开**：站点表随 rail 一起分享和版本管理；登录 profile（第 9 节）属于每个人自己的电脑，不随 rail 分享。
- **修改**：用 `pagerail site put <代号> --title … --url …` / `pagerail site rm <代号>`，不要直接改文件（architecture.md 4.5）：
  - 修改前会用新表检查所有引用该站点的 rail，有 rail 不再通过检查就拒绝修改；
  - 有 rail 引用的站点不能删除；
  - 旧的站点表备份到 `~/.pagerail/rail-history/`；
  - 站点地址变化时，该站点各 rail 的 pending / approved 审批作废。
- **热重载**：站点表变化与 rail 文件变化一样触发热重载；地址变了的站点，其 rail 视为已修改。

## 11. 完整示例（WordPress，英文界面 + Classic Editor）

### 11.1 `wp_search_posts`（read）

```yaml
name: wp_search_posts
description: 在 WordPress 后台按关键词搜索文章，返回当前页最多 20 条结果的 ID 和标题。
risk: read
site: wp
allowed_origins: ["http://localhost:8080"]
auth_profile: wp_admin
params:
  type: object
  required: [query]
  properties:
    query: { type: string, minLength: 1, maxLength: 100 }
steps:
  - goto: "/wp-admin/edit.php?post_status=all&s={{query}}"
    expect:
      response: { method: GET, url_matches: "/wp-admin/edit\\.php\\?", status: 200 }
      visible: { role: heading, name: "Posts" }
output:
  posts:
    from: list
    each: { css: "#the-list tr[id^='post-']" }
    max_items: 20
    fields:
      id:    { from: attribute, name: id, capture: "post-(\\d+)", type: integer }
      title: { from: text, locator: { css: "a.row-title" }, type: string, maxLength: 200 }
```

### 11.2 `wp_create_draft`（write）

```yaml
name: wp_create_draft
description: 在 WordPress 后台新建一篇草稿文章（只填标题），返回文章 ID。
risk: write
site: wp
allowed_origins: ["http://localhost:8080"]
auth_profile: wp_admin
params:
  type: object
  required: [title]
  properties:
    title: { type: string, minLength: 1, maxLength: 200 }
idempotency:
  key: ["{{title}}"]
  window: 10m
steps:
  - goto: /wp-admin/post-new.php
    expect:
      visible: { label: "Add title" }
  - fill: { label: "Add title" }
    value: "{{title}}"
    # WordPress 在标题失焦时会自动保存（wp_autosave），从这一步起就可能已产生草稿
    commit: true
  - click: { role: button, name: "Save Draft" }
    commit: true
    description: Save draft
    expect:
      # 表单 POST 到 post.php，成功后 302 重定向回编辑页
      response: { method: POST, url_matches: "/wp-admin/post\\.php$", status: 302 }
      url_matches: "/wp-admin/post\\.php\\?post=\\d+&action=edit"
      text: { locator: { css: "#message" }, contains: "Post draft updated." }
output:
  post_id: { from: url, capture: "post=(\\d+)", type: integer }
```

### 11.3 `wp_trash_post`（destructive）

```yaml
name: wp_trash_post
description: 将指定 ID 的文章移到回收站。每次都需要用户批准；执行前会核对标题，标题不一致则停止。
risk: destructive
site: wp
allowed_origins: ["http://localhost:8080"]
auth_profile: wp_admin
params:
  type: object
  required: [post_id, expected_title]
  properties:
    post_id:        { type: integer, minimum: 1, maximum: 100000000 }
    expected_title: { type: string, minLength: 1, maxLength: 200 }
steps:
  - goto: "/wp-admin/post.php?post={{post_id}}&action=edit"
    expect:
      visible: { label: "Add title" }
  - assert:
      value: { locator: { label: "Add title" }, equals: "{{expected_title}}" }
    description: 前置核对——标题一致才继续，防止 ID 写错删错文章
  - click: { role: link, name: "Move to Trash" }
    commit: true
    description: Move to trash
    expect:
      # 回收站链接是带 nonce 的 GET 请求，成功后 302 到 edit.php?post_type=post&trashed=1&ids=N
      response: { method: GET, url_matches: "/wp-admin/post\\.php\\?.*action=trash", status: 302 }
      # 页面加载后 WordPress 会用 history.replaceState 去掉 trashed/ids，所以这里匹配的是导航过程中的 URL
      url_matches: "/wp-admin/edit\\.php\\?.*trashed=1"
      text: { locator: { css: "#message" }, contains: "moved to the Trash" }
output:
  # 最终 URL 已不含 ids，改从提示框里 "Undo" 链接的 href 提取
  trashed_id:
    from: attribute
    locator: { role: link, name: "Undo", within: { css: "#message" } }
    name: href
    capture: "ids=(\\d+)"
    type: integer
```

这里从编辑页执行"Move to Trash"。如果改为在文章列表页操作，"Trash"链接要鼠标悬停在该行上才会显示，需要先 `hover` 该行：

```yaml
  - hover: { css: "#post-{{post_id}}" }
  - click: { text: "Trash", within: { css: "#post-{{post_id}}" } }
```

（列表行里该链接的可访问名称来自 aria-label，形如 `Move "标题" to the Trash`，所以这里按可见文本 `Trash` 定位，并用 `within` 限定在该行内。
`css` 中只允许插入 integer 参数，见第 7 节。）

`expected_title` 这个参数是一个刻意的设计示范：**破坏性操作应当要求调用方证明自己知道要删的是什么**，
而不是只给一个可能写错的 ID。
