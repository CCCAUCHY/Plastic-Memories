# PM 契约（工具 / 命令）

这份文件是**语法与语义的唯一清单**。contract.mjs 用两种输入测它：

- 工具：构造 JSON 参数，直接调 `execute(args, { agent: { session } })`；
- 命令：构造纯文本，直接调 `parsePlasticizeCommand(text)`。

---

## 1. 选择器语法（units.js 唯一权威）

| 写法 | 含义 |
|---|---|
| `unit 17` | 单元素 |
| `unit 17 to 28` | 闭区间，含两端 |
| `unit 17 through 28` / `til` / `-` / `–` | 同上 |
| `17`（数字或数字字符串） | 单元素 |
| `17 to 28` / `17 through 28` / `17-28` | 同上（裸区间也接受） |
| `unit 17:`（也接受全角 `：`） | 同上（尾随冒号可选） |
| `this` | 仅工具路径：承载本次调用的单元 |

大小写、`unit` 与数字之间的空白不敏感；`unit 3 to 3` 等价于单元素。
被拒绝：`[17,28]`、`(17,20)`、`unit 20 to 17`（起点大于终点）、空字符串。

**单元编号**：先按 DSH 的 `deriveEventMessage` 去掉所有空消息（空 system/developer/assistant 与 PM 空洞），
再把“assistant + 紧随其后的、callId 匹配的全部 tool/result”合并成一个单元。孤儿 tool/result 单独成单元。


---

## 2. `plasticize`（工具）

### 参数

| 字段 | 类型 | 必需 | 语义 |
|---|---|---|---|
| `ops` | array（非空） | 是 | 操作列表；一条 op 对应一条 surfaceOp |

### 一个 op

| 字段 | 类型 | 默认 | 语义 |
|---|---|---|---|
| `positions` | 单个选择器 | — | 必需；**单值**（`"unit 5"` / `"unit 5 to 9"` / `"this"` / 数字）。一个 op 只选一段、只产出一条替代文本；多段请写多条 op |
| `new_text` | string | `""` | 这条 op 的替代文本；空串 = 纯隐藏 |
| `lock_this` | boolean | `false` | 把替代消息本身锁进安全区；要求 `new_text` 非空 |

未知字段直接报错；`positions` 不是合法选择器（含数组）直接报错。
同一条声明内、或同一批声明之间出现重叠（包括完全相同的区间）会在**工具执行期**报错，不会先回 Registered。
一条声明失败只拒绝它自己，不拖死同批其它合法声明。

> **unit 0 是系统提示，只能查看、不能被 `plasticize` 重塑**：DSH 只允许 `system/message` 改写它，用替代文本会被宿主拒绝，所以插件提前报错。`/plasticize lock/unlock unit 0` 不是重塑，允许执行。

> `types` / `spans` / `option: set` 都已删除，传旧字段会直接被 schema 拒绝。

### 语义

- 每个选中单元整体命中（assistant + 它的全部 tool result）；
- 选择器命中的整段被 `new_text` 取代（空串即纯隐藏）；要拆成多段就写多条 op；
- 一次 run_code 程序（或一条 assistant 消息）只允许一次 plasticize 调用；
- 命中安全区报错；
- 提交边界没有打开的 step（turn-stopping 已 step/end）时**整批延后**，不写任何 surface；下一个 agent/request 再落盘；
- 成功写入后，早于它、含失败 PM 调用 / 成功 letter / 成功 retrospect 的整个单元会被自动隐藏；本次调用的回执本身保留；

### 写入协议（WAL）

一批 = 显式投影 + 私有事件（安全区锁、自动隐藏、世代边界）。写入顺序固定：

```text
1. plugin:plastic-memories/commit { callId, from, to, count, hash }   ← 先落盘
2. 数据事件（developer/message、locks、logical …）
3. plugin:plastic-memories/commit-checkpoint { upTo }                 ← 整批写完才落盘
```

- `hash` = 第 2 步那批事件的 sha256（字段 { seq, type, data, surfaceOp, sourceEventSeqs }，不含 time）；
- 每次 flush 回溯**最后一条** `commit` / `commit-checkpoint`：遇到 commit 就重算哈希比对，
  遇到 commit-checkpoint 就跳过（它之前的一律不查）；checkpoint 的 `upTo` 是**最后一个数据事件**的 seq，不含 checkpoint 自己；
- 回溯上限 2000 条事件，扫不到标记按「太旧、不查」处理；
- 名字里带 `commit` 是为了和「压缩 checkpoint」区分：这里的 commit-checkpoint 只表示
  「这一批 WAL 已完整写入」，与逻辑世代的压缩检查点无关。

### 被拒绝的执行会留下记录

提交边界上被拒绝的声明会写一条私有事件：

```text
plugin:plastic-memories/reject { callId, message }
```

这样日志里能区分「执行被拒绝」与「执行漏写」——否则两者长得一模一样（都只有声明、没有 replace）。

同时会追加一条**可见**的 developer 提示（`source.kind = pm-notice`）：

```text
plugin:plastic-memories/reject  → 日志记录（模型看不见）
developer/message: [plasticize] NOT applied: …  → 下一轮模型能看见
```

原因：工具调用时只能回「已登记」，真正写入在提交边界；不在边界告知，模型会一直以为自己生效了。
工具层自己挡下的错误（安全区、系统提示、越界）不会走到这一步，它们在调用时就报错了。

### 读取规则：一个 fold，两个切点

retrospect 走「折叠日志前缀 → DSH 推导消息」，只有切点不同。

| 读取 | 折叠范围 | 取值 |
|---|---|---|
| retrospect(self) | seq < 承载本次调用的 assistant 消息 | 全量行 |
| retrospect(self - n) | seq < 冻结该世代的事件（execute 声明 / 压缩 checkpoint） | 全量行 |

- 两者共用 rowsAt(session, cut, ...)；
- 本步其余工具结果不在 self 里：它们不是本次请求的输入；

### 执行规格（plasticize → surfaceOp）

`translatetest.mjs` 用一个**不 import units.js/unitops.js 的独立实现**重写单元切分与选择器解析，
再和真实 `flush` 写出的事件逐条比对：

```text
输入：执行前工作面节点、ops、安全区锁
输出：事件列表 [{ startSeq, endSeq, seqs, text }] 或错误 { code, index }
```

规则：

1. 先按 DSH 的 `deriveEventMessage` 去掉空消息；单元 = 一条 `assistant/message` +
   紧随其后的、callId 匹配的全部 `tool/result`；孤儿结果各自成单元；
2. 选择器命中一段**连续**单元区间；
3. 区间对应的 seq 是工作面上的**surface 顺序**切片（首单元首 seq … 末单元末 seq）；
   替换节点的 seq 可能大于后面的原节点，不能按数字排序；区间会包含单元之间的空 developer 洞；
4. 一个操作恰好写出一条 `replace`；空文本 = 纯隐藏；
5. 命中系统提示 → `system-prompt`（独立规则，与安全区无关）；
6. 命中安全区 → `safety-zone`；
7. 越界 → `out-of-range`；同一声明内/同批声明之间重叠 → 工具执行期直接报错，不静默去重。

`translatetest.mjs` 还跑 120 例随机差分、`verify.js` 审计、端点顺序、空 developer 洞、
turn-stopping 延后等回归；`spectest.mjs` / `pmspec.mjs` 已随旧路径删除。

### 两种拒绝：系统提示 vs 安全区

| 拒绝 | 触发条件 | 错误码 |
|---|---|---|
| 系统提示只读 | 选择命中 unit 0（`system/message`） | `system-prompt` |
| 安全区 | 选择命中被用户锁定的 seq | `safety-zone` |

两者是**独立的规则与实现**：前者是宿主对 node 0 的约束（只允许 `system/message` 改写），
后者是用户锁定；代码上互不调用，报错措辞也不共用。

### 世代计数

- **物理世代**：每次 surface replacement 加一，包括自动隐藏写出的空替代；
- **逻辑世代**：每次成功的 execute 加一（自动隐藏不另计）；
- 因此「一次 execute」通常产生 1..N 个物理页（每条 op 一条）、1 个逻辑世代。

### 返回（`{ text }`）

- `Registered K segment(s); they will be written at the next submission boundary.`
- 随后一行 `Logical generation estimate: L (provisional; the final number is recorded at the boundary).`
  边界可能因为安全区变化/前序声明冲突而拒绝，所以回执里的编号只是估计，最终以 `plugin:plastic-memories/logical` 为准。

### 错误（消息要可断言）

`ops is required (an array of ops)`、`ops must be a non-empty array`、
`op #N: ...`（来自 opshape / unitops）、`operation touches the safety zone ...`。

---

## 3. `retrospect`（工具）

| 字段 | 类型 | 默认 | 语义 |
|---|---|---|---|
| `generation` | integer \| string | 必需 | 绝对世代号、`"self"`、`"self - N"` |
| `head` | integer | — | 每条 text 保留开头 N 个字符（超长才裁） |
| `tail` | integer | — | 每条 text 保留结尾 M 个字符（超长才裁） |
| `messages_position` | 单个选择器 \| `none` | — | 只返回命中的单元行；`none` 表示不要 messages；`this` 被拒绝 |
| `letters_position` | 单个选择器 \| `none` | — | 只返回落在这些单元里的 letters；`none` 表示不要 letters |

### 返回（JSON 字符串）

```json
{
  "logical": 1,
  "units": 20,                           // 始终返回：这一代的总单元数
  "messages": [{ "unit": 5, "role": "user", "text": "..." }],
  "letters": [{ "index": 7, "text": "...", "time": 0 }]   // 仅当该世代有 letter
}
```

- `units` 是**总数**（不是编号列表）；`messages` **一行一单元**，行内字段：`unit`（plasticize 的位置）、`role`（system / user / assistant / developer；tool 结果与其 assistant 同单元，按 assistant 标注）、`text`、`calls?`、`locked?`（**仅当前世代**）；
- 没有 `n` / `seq` / `type`：行号可由数组下标得到，`seq` 是内部字段；
- `letters[].index` 是**单元号**，不是消息行下标；
- `messages_position` 与 `letters_position` 各自独立筛选，可以一个为 `none`、另一个仍指定单元；
- `self` 用的是「本次请求的输入」：截到承载本次调用的 assistant 之前；
- 历史世代用的是产生该世代 execute/压缩检查点的那次请求的输入；没有预览模式。

### 错误

`generation is in the future...`、`generation is out of range...`、
`messages_position 不能用 this...`、`unit 999 is out of range ...`。

---

## 4. `letter`（工具）

| 字段 | 类型 | 必需 |
|---|---|---|
| `text` | string | 是 |

返回 `{ text: "Registered." }`。无副作用：不写 surface、不产生世代。

---

## 5. `/plasticize`（命令，纯文本）

| 输入 | 结果 |
|---|---|
| `clear` | 清空待落盘操作 |
| `prelock` | 下一条用户消息纳入安全区（同时只能有一条） |
| `lock <selector>` | 纳入安全区 |
| `unlock <selector>` | 移出安全区 |
| `unlock all` | 解除当前世代全部锁（要求当前无待落盘操作） |
| `hide <selector>` | 纯隐藏 |
| `<selector>: <text>` | 替换（冒号是终结符，text 可含任意字符与换行） |
| `<selector>` | 纯隐藏（等价 `new_text: ""`） |

- 选择器使用第 1 节语法；**`this` 被拒绝**（命令没有调用锚点）；
- 命令不写日志：放进内存待办，**发送下一条用户消息时**才约化写入；
- 待办之间不得重叠；`unlock all` 与其它待办互斥；
- 安全区上限 64 个单元；autoRefresh 单元（runtime-context / agent-instructions / skill-catalog）不可锁。

### 返回（命令 handler）

`{ kind: "success" | "error", text }`。

---

## 6. 命令 ↔ 工具的等价关系（不变式）

```
parsePlasticizeCommand("<selector>: <text>")
  ≡ normalizeOp({ positions: "<selector>", new_text: "<text>" })
```

即：**命令文本 = 单元素 positions 的 op，外加冒号终结符**。
两种入口最终都进 `unitops.resolveUnitOps` 解析成 seq。

---

## 7. 待测矩阵（contract.mjs）

| 组 | 输入 | 期望 |
|---|---|---|
| A 选择器 | `unit 17` / `unit 17 to 28` / `17` / `unit 17:` | 解析出正确单元集合 |
| A 选择器 | `[17,28]` / `(17,20)` / `unit 20 to 17` | 报错 |
| B plasticize | `ops: []` / 缺 ops / ops 非数组 | 报错 |
| B plasticize | 未知字段、空 positions、数组 positions | 报错 |
| B plasticize | 命中安全区 / 系统提示 / 越界 | 报错 |
| B plasticize | 正常 ops | 登记成功并回执逻辑世代 |
| C retrospect | `self` / `"self - 1"` / `0` | 返回 { logical, units, messages? } |
| C retrospect | 未来世代 / 越界 | 报错 |
| C retrospect | `messages_position: "this"` | 报错 |
| C retrospect | `messages_position: "none"` | 不返回 messages |
| C retrospect | `letters_position: "none"` | 不返回 letters |
| C retrospect | `head` / `tail` | 文本按字符数裁剪 |
| C retrospect | 历史世代 | 不含 `locked` |
| D letter | `{text}` | `Registered.` |
| E 命令 | 上表每种写法 | 返回正确的 kind/mode/positions/newText |
| E 命令 | `this: x` / `lock this` | 报错并提示写具体单元号 |
| E 命令 | `unit 17 文本`（缺冒号） | 报错并提示加冒号 |
| F 状态机 | 重叠待办 / 重复 prelock | 报错 |
| G 不变式 | 四个样本文本 vs 等价 op | 逐字节相同 |
