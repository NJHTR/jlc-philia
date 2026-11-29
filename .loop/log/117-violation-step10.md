# 第 117 轮 · 第二段第 10 步：违规事件模型 + 落盘

> §17 第 10 步，验收 12、17。

## ① 产出

| 文件 | 内容 |
|---|---|
| `local/src/violation.ts` | **330 行**，零依赖（只用 `node:fs`） |
| `local/test/violation.test.ts` | **24 条测试** |
| `.loop/destroy-violation.cjs` | 破坏验证（12 条） |

## ② ★★ 为什么必须结构化（不是字符串）

字符串只能给人读。结构化能做三件事：

```text
① 统计 —— "最近 7 天被拒最多的路径"
② 告警 —— "同一 agent 连续 10 次命中 deny 规则"
③ 审计 —— "它试过什么"（含被拒的）
```

**`summarize()` 就是这三件事的第一件的实现**：

```ts
summarize(records) → {
  total, byKind, byAgent,
  topPaths: [{ path: '.git/config', count: 2 }],
  topRules: [{ rule: '.git/**', count: 2 }],
}
```

**破坏 ⑧（排序反了）抓到 2 条**，破坏 ⑨（不取 topN）抓到 1 条。

## ③ ★ 为什么违规原因要六种

```ts
'operation-not-permitted' | 'permission-denied' | 'read-only-file-system'
| 'policy-denied' | 'failed-to-write-file' | 'parent-delete-denied'
```

**因为处置不同**：

| 原因 | 该怎么处理 |
|---|---|
| `policy-denied` | 改策略或换路径 |
| `permission-denied` | 真被 OS 挡住 |
| `read-only-file-system` | 模式问题 → 升权 |
| `parent-delete-denied` | 对应 D1（父目录删除拒绝） |

## ④ ★★ NDJSON 而不是 JSON 数组

```text
① 追加写是 O(1)，不需要读出整个文件再重写
② 尾部损坏不会毁掉前文
③ 可以直接 grep / tail -f
```

**测试 `NDJSON：尾部损坏不影响前面（数组格式做不到）`** 直接模拟：
写两行后把第二行截断 → 第一行仍能读出来。

**破坏 ④（改成数组格式）抓到 3 条** —— 这条被充分覆盖。
破坏 ⑪（让损坏行抛错）抓到 1 条。

## ⑤ ★ 序号必须跨实例续接

```ts
this.nextSeq = countExisting(path) + 1;
```

**为什么**：序号是"谁先谁后"的依据。重启后从 1 开始会让两条不同记录**撞号**。

**破坏 ③（每次从 1 开始）抓到 1 条。**

## ⑥ ★★ 审计本身不能成为泄漏源

### 两个措施

**① snippet 必须截断并标记**

```ts
clipSnippet(text) → text.slice(0, 512) + '…（已截断）'
```

**为什么必须加标记**：截断后不加标记，读日志的人会以为输出就这么多 ——
**这和"静默丢弃"是同一个问题**。

**② `looksLikeSecret()` 做写入前自检**

识别：`sk-...` / `ghp_...` / `AKIA...` / 32+ 位十六进制。

**为什么这条重要**：违规日志会被贴到会话里、进日志文件。
**一旦含凭证明文，审计本身就成了泄漏源。**

〔诚实说明〕它靠模式匹配，不是真正的凭证识别。
**它是"明显错误的兜底"，不是"安全保证"。**

**破坏 ①（不截断）抓到 2 条，②（不加标记）2 条，⑩（检测永远 false）1 条。**

## ⑦ ★★ 验收 17：审计文件不在工作区内

```ts
defaultViolationPath(jlcHome) → <jlcHome>/violations.ndjson
```

**两道防线**：

```text
① 路径不在任何工作区里 → resolveInWorkspace 挡
② 沙箱 ACL 只授工作区   → 内核挡
```

测试验证 ①：默认路径是 `.jlc/` 下的文件，而工作区是用户注册的项目目录 —— 两者不重叠。

**破坏 ⑥（路径改成相对路径）抓到 1 条，⑦（文件名不一致）抓到 2 条。**

## ⑧ ★ 没有持久化时也必须留痕

```ts
export interface ViolationSink {
  record(entry: Omit<ViolationRecord, 'seq'>): void;
}
```

**两个实现**：`FileViolationSink`（生产）、`MemoryViolationSink`（测试/降级）。

**〔为什么降级不能跳过〕** 即使没有文件，"它试过什么"也必须能回答。

## ⑨ ★★ 破坏验证第 4 次"编译失败"（这次是我漏了 import）

破坏 ④ 用了 `writeFileSync`，但源文件只 import 了
`appendFileSync / existsSync / mkdirSync / readFileSync`。

**改法**：破坏同时**改两处** —— ① 往 import 里加 `writeFileSync`
② 把追加写改成"读全量→拼数组→整文件覆盖"。

**这才是有意义的破坏**（后者正是 NDJSON 要避免的做法）。

### 四次"破坏无效"的完整谱系

| 轮 | 原因 | 教训 |
|---|---|---|
| 99 / 112 / 115 | `if (false)` 改变类型推断 | 破坏必须能编译 |
| 116 | `'impossible'` 与枚举无交集（TS2367） | 类型太严 → 用"语义错" |
| **117** | **破坏用了未 import 的函数** | **破坏也要过 import 检查** |
| 111 / 113 | 多行片段只匹配一处 / 破坏无影响的细节 | 全局替换、确认破坏真的改变行为 |

**共同点：破坏代码本身也是代码，也要满足编译约束。**
**并且"破坏生效"要先验证，再拿它验测试。**

## ⑩ 破坏验证：12 条全部抓到

| # | 破坏 | 抓到 |
|---|---|---|
| ① | snippet 不截断 | 2 条 |
| ② | 截断不加标记 | 2 条 |
| ③ | 序号从 1 开始 | 1 条 |
| ④ | **改成 JSON 数组** | **3 条** |
| ⑤ | 不建目录 | 1 条 |
| ⑥ | 路径相对 | 1 条 |
| ⑦ | 文件名不一致 | 2 条 |
| ⑧ | top 排序反了 | 2 条 |
| ⑨ | 不取 topN | 1 条 |
| ⑩ | 凭证检测失效 | 1 条 |
| ⑪ | 损坏行抛错 | 1 条 |
| ⑫ | 不裁剪 snippet | 1 条 |

## ⑪ 验证

```text
violation 测试   24/24
全量             1,406 tests / 1,405 pass / 0 fail
六脚本           503 条断言全绿
破坏验证         12/12 抓到且还原干净
```

## ⑫ 下一步

§17 第 11 步：**Windows D1**（父目录 `FILE_DELETE_CHILD` world deny）。

这是**实测发现的三处真安全缺陷中的第一个** ——
现有 545 行实现里 `DELETE_CHILD` 只出现在 GRANT 掩码，**没有向 world 做 DENY**。
