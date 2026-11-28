# 第 93 轮 · R4：JSON 视图

> 目标：按 `docs/render-design.md §14` 从 R3 推进到 R4。

## ① 产出

| 文件 | 作用 | 行数 |
|---|---|---|
| `local/src/json-view.ts` | JSON → 结构化行（纯函数） | 300 |
| `local/test/json-view.test.ts` | **35 条测试** | 300 |
| `src/components/MarkdownJson.vue` | 折叠 + 五类着色 + 复制 | 290 |
| `local/src/agent-activity.ts` | 兜底从 `text` 改 `json` | 改动 |
| `src/types/chat.ts` | 加 `json` 类型 | 改动 |
| `src/components/AgentMessage.vue` | 接 JSON 视图 | 改动 |

## ② 关键决策

### 决策 1：产出行，不产出 JSON 字符串

如果产出字符串，渲染层要么 `v-html`（禁止，§7.3），要么重新解析一遍（双重工作）。

直接产出结构化的行：每行有缩进、若干 token、是否可折叠、子项数、路径。
渲染层只把 token 写成 span，**文本走 `{{ }}`，结构上不可能注入**。

### 决策 2：★ `WeakSet` 必须"离开时 delete"

循环引用检测用 `WeakSet`。**但如果只在进入时 add、不在离开时 delete，
`{a: shared, b: shared}` 会被误判成循环引用**（同一个对象被引用两次）。

有一条测试专门钉住这个：

```text
同一对象被引用两次但不是循环 → 不降级，两份都要输出
```

**这条测试是我写实现时就想到的** —— 因为 WeakSet 的这个坑很常见。

### 决策 3：非有限数字必须标注原值

`JSON.stringify(Infinity)` → `null`（JS 规范）。但人看到 `null` 会以为原值就是 null。

所以显示 `null (Infinity)` —— 主体是 null，后面附注原值。

**三条测试**（Infinity / NaN / -Infinity）都断言附注存在。

### 决策 4：长字符串折叠而不是截断

截断会让内容**永久丢失**；折叠只是默认不显示，展开还能看到。
显示 `…(共 500 字)` 让人知道原本有多长。

### 决策 5：折叠状态记"展开的路径"，不记"折叠的路径"

默认是折叠的（深度 > 3），所以只需记住**用户主动展开了哪些**。

好处：默认状态不需要初始化；数据变化时不残留无关键。

## ③ ★ 折叠过滤为什么不能用 CSS

```text
JSON 的每一行是**平铺的列表项**，不是父子 DOM 结构。
深层折叠要隐藏"整段子行"，CSS 做不到 ——
必须在 computed 里按"最近一个未展开的祖先"过滤。
```

实现用一个 `hiddenUnder` 变量：遇到未展开的容器行，后面所有以它路径为前缀的行都跳过。

## ④ 一处测试自身的错（被报错信息误导过）

```text
not ok 32 - ★ 永不抛错（最坏输入）
error: 'Cannot convert object to primitive value'
```

**看起来是 `buildJsonView` 抛错，其实是测试的失败提示抛错。**

我写的断言：

```ts
assert.doesNotThrow(() => buildJsonView(w), `输入 ${String(w)}`);
```

而 `Object.create(null)` 没有 `toString`，`String()` 直接抛。
**这个 TypeError 发生在构造提示消息时，不在被测量的函数里。**

改成用索引做提示。已把这段原因写进测试注释。

## ⑤ 一处**预期的行为变更**（旧测试要跟着改）

第 86 轮的两条测试断言兜底是 `kind: 'text'` + 格式化字符串。
R4 改成 `kind: 'json'` + 结构化 value。

**这是设计要求的变更**（§6.1：渲染层要逐 token 着色、逐层折叠，必须有结构）。
已更新那两条测试，并保留"内容要能看见"这个性质：

```text
assert.equal(d.kind, 'json');
assert.deepEqual(d.value, value);   ← 结构必须原样保留
```

## ⑥ 可执行验收

```text
node --test local/dist/test/json-view.test.js  → 35/35
node --test local/dist/test/*.test.js          → 1024 tests / 1023 pass / 0 fail
npx vue-tsc -b                                 → 0 错误
npx vite build                                 → 1.30s
产物检查：md-json-lines / md-json-toggle / j-key / md-json-count 全在
```

## ⑦ 破坏验证（6 条精确命中）

```text
① 去掉循环引用检测    → not ok 12、13
② 非有限数字当普通数字 → not ok 17、18、19
③ 键排序（破坏原顺序） → not ok 9
# pass 29 / # fail 6
```

**三类破坏全部抓到。**

## ⑧ 遗留

- **未在浏览器实测**：折叠按钮的观感、五类配色的协调度需要看。
- **§12 验收标准缺 JSON 的相关条目**：我写了 35 条测试，但设计 §12 的
  表格里没有"循环引用""非有限数字""键序"这三条。**设计文档该补**。
- **JSON 视图只在工具输出里生效**：正文里的 ```` ```json ```` 仍走代码块
  （这是 §6.1 的设计，不是遗漏）。
- **未测大 JSON 的渲染性能**：500 节点上限挡住了极端情况，
  但 500 行 DOM 的渲染耗时没打点。

## 结果

**PASS**。1024 tests / 1023 pass / 0 fail；
35 条 JSON 测试（含 4 条循环引用、3 条非有限数字、2 条键序）；
破坏验证 6 条精确命中；产物类名确认存在。
