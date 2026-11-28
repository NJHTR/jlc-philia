# 第 91 轮 · R2：代码块 + 自写正则高亮 + 复制

> 目标：按 `docs/render-design.md §14` 从 R1 推进到 R2。

## ① 产出

| 文件 | 作用 | 行数 |
|---|---|---|
| `local/src/code-highlight.ts` | 自写正则高亮器，产 token | 400 |
| `local/test/code-highlight.test.ts` | **30 条测试** | 300 |
| `src/components/MarkdownCode.vue` | 代码块渲染 + 行号 + 复制 | 230 |

## ② 关键决策

### 决策 1：★ 产出 token，不产出带 `<span>` 的 HTML

**这是本轮最重要的决定。**

如果高亮器直接拼 HTML，那么**代码里的 `<script>` 就得靠它自己转义**——
而代码经常包含尖括号：

```text
JSX:  <div onClick={…}>
Rust: fn f<T>(x: &'a T)
HTML: <a href="x">
```

**一处漏转义就是 XSS，而"代码"恰恰是最容易带尖括号的内容。**

产出 token 后，渲染层用 `{{ }}` 输出每个 token 的文本，**结构上不可能注入**。
与 §7.3 的决策一致。

### 决策 2：Rust 单独关掉单引号字符串

`fn f<'a>(x: &'a str)` 里的 `'a` 是**生命周期**，不是字符字面量。
如果 `singleQuote: true`，`'a` 会被当成未闭合字符串，**后面整行错色**。

`LangSpec.singleQuote` 就是为这个存在的。**有专门的测试钉住它。**

### 决策 3：白名单 16 语言 + 别名归一

```text
typescript→ts   jsx→js   py→python   rs→rust   yml→yaml   shell→bash …
```

不认识别名就等于"不支持"，会白白丢着色机会。

**非白名单语言：不着色，但内容完整**（§6.2）。测试验证"内容一字不差"。

### 决策 4：复制的是**原文**，不含行号

高亮只是视觉。人复制代码是要粘到编辑器里跑，带行号会直接坏掉。

- 复制内容 = `props.code`（原始文本）
- 行号是独立 DOM 元素，`user-select: none`，不参与选中

**这与 EasyCode 的 `original Markdown remains the plain-text clipboard representation`
是同一条原则**（设计 §1.4）。

### 决策 5：剪贴板失败要提示，不能静默

§6.8：`navigator.clipboard` 在非安全上下文/权限受限时会拒绝。
失败时**弹提示让人手动复制** —— **假成功比失败更糟**。

## ③ 已知限制：用测试钉住

§8.4 说"正则无法处理嵌套"。我把这三条**写成测试**，免得以后被当成 bug：

| 限制 | 测试 |
|---|---|
| Rust 生命周期不误判 | ✅ 断言无字符串 token，内容完整 |
| 模板字符串 `${}` 不单独解析 | ✅ 断言整段当字符串（**钉住当前行为**） |
| 跨行块注释不整体识别 | ✅ 断言第一行是注释、共 3 行 |

> **把限制写成测试，是为了"以后改的时候知道自己在改什么"** ——
> 否则有人会以为这是 bug 顺手"修"掉，反而引入新问题。

## ④ 可执行验收

```text
node --test local/dist/test/code-highlight.test.js  → 30/30
node --test local/dist/test/*.test.js               → 955 tests / 954 pass / 0 fail
npx vue-tsc -b                                      → 0 错误
npx vite build                                      → 1.19s
```

**产物检查**（第 90 轮的教训——必须查类名）：

```text
md-code-copy : 2 个文件
tok-keyword  : 1 个文件
tok-comment  : 1 个文件
md-code-no   : 2 个文件
MarkdownCode : 1 个文件
```

## ⑤ 破坏验证（3 条精确命中）

```text
① 白名单失效（任何语言都当 ts）   → not ok 5  非白名单语言不着色
② 去掉行数截断                   → not ok 23 超过 300 行被截断
③ Rust 打开单引号字符串           → not ok 20 Rust 生命周期不误判
# pass 27 / # fail 3
```

**每个破坏恰好对应一条测试。** 恢复后 30/30。

## ⑥ 遗留

- **未在浏览器实测**：行号的视觉对齐、着色配色是否合适，需要刷新页面看。
- ~~`expanded` 状态定义了但没用~~（**已在本轮补完**）：
  加上了「展开全部 / 收起」按钮，`highlight` 支持 `noTruncate` 选项，
  并补了 3 条测试（不截断、内容一字不差、不受字节限制）。
  〔为什么必须补〕只告诉"还有 N 行未显示"却不给看的方式，
  等于把内容藏起来 —— 与 §10「看不见内容比看见丑内容更糟」冲突。
- **token 配色是我选的**：紫/绿/灰/橙。是否与整体暖调协调需实际看。
- **未测性能**：高亮耗时没打点（§9.4 的 4ms 预算）。

## 结果

**PASS**。958 tests / 957 pass / 0 fail；
高亮器产 token 不产 HTML；33 条测试含 3 条「已知限制」的钉子 + 3 条 `noTruncate`；
破坏验证 3 条精确命中；产物类名确认存在（`md-code-expand` / `md-code-copy` / `tok-keyword`）。

**本轮没有留欠账**：`expanded` 补完（展开全部 + 收起）。
