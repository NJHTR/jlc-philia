# A6 实现日志：禁读 glob 展开

**日期**：阶段二第 4 项
**设计文档**：`.loop/fusion/design/A6.md`
**源码依据**：
- codex `deny_read_resolver.rs`（647 行）
- codex `protocol/src/permissions/windows_glob.rs`（42 行，glob 拆分）

---

## 一、实现内容

**文件**：`sandbox/src/deny_read_glob.rs`（约 695 行）
**新依赖**：`ignore = "0.4"`（与 codex 一致，不自己写遍历器）

### 1.1 三个必须照抄的关键设计

| # | 设计 | 为什么 |
|---|---|---|
| ① | `standard_filters(false)` | 语义明确，防行为漂移（**实测发现实际影响被 overrides 掩盖，见 §三**） |
| ② | `follow_links(false)` | **不跟随目录链接**，否则遍历跑出扫描根、禁用错的对象 |
| ③ | 根目录 + 无深度 → 报错 | 否则 `C:\**\*` 会遍历整块磁盘 |

### 1.2 glob 拆分算法（`windows_deny_read_glob_scan`）

**三步：**
1. 找第一个 glob 元字符（`*`、`?`、`[`）→ 之前是**字面前缀**
2. 在字面前缀里找最后一个分隔符 → 之前是 **root**，之后是 **suffix**
3. 算深度：
   - 后缀含 `**` → 用配置的 `max_depth`（可能 None = 无限）
   - 不含 `**` → `min(配置深度, 组件数)`（**精确深度，更严格**）

**〔`drive_root` 的特殊处理〕**
`C:\*.env`：若按常规取 `[..index]` → root 是 `C:`（盘符相对，语义错误）。
→ 检测「分隔符前一个字符是 `:`」→ root 取 `[..index+1]` 即 `C:\`。

**〔实测纠正的一处〕**
我最初以为 `C:\w\a\*.env` 的 suffix 是 `a\*.env`（2 组件）→ 深度断言 2。
**实测是 `*.env`（1 组件）→ 深度 1。** root 已经把 `a` 吃进去了。
→ 修正测试并写清推导。

### 1.3 我方额外加的

| 项 | 为什么 |
|---|---|
| **`max_paths` 上限**（默认 10_000） | codex 只限深度不限数量。`C:\Users\**\*` 在深度内也可能几十万条 |
| **展开耗时进 stderr** | 复用 `jlc-sandbox-note:` 前缀 |

---

## 二、测试（20 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| glob 拆分 | 6 | 字面前缀、drive_root、四个深度规则 |
| `file_filter_glob` | 3 | 加 `**/` 前缀、保留已有、反斜杠规范化 |
| 扫描计划 | 4 | 根目录+无深度拒绝、根目录+有深度通过、同 root 合并、合并取 max 深度 |
| 展开 | 7 | 精确 root 保留（允许不存在）、去重、能找到文件、**max_paths**、**不包含扫描根**、**junction 不跟随**、**overrides 压过 ignore/hidden** |

---

## 三、★★★ 实测推翻了我对 `standard_filters` 的理解

### 3.1 现象

破坏验证场景①（`standard_filters(false)` → `true`）**没有被任何测试抓到**。

### 3.2 探针一：`probe_standard_filters`（不使用 overrides）

```text
[standard_filters(false)] 8 项:
    .git  .gitignore  .hidden.env  .ignore  normal.txt  secret.env  skip.log  skip.tmp

[standard_filters(true)] 2 项:
    normal.txt  secret.env

[差异] true 比 false 少了 6 项
```

**→ 无 overrides 时，`standard_filters(true)` 确实会漏掉 `.hidden.env`、`skip.log` 等。**

### 3.3 探针二：`probe_overrides_vs_filters`（A6 的实际用法，带 overrides）

```text
[standard_filters(false) + overrides] 3 项: [".git", ".hidden.env", "visible.env"]
[standard_filters(true)  + overrides] 2 项: [".hidden.env", "visible.env"]

[差异] true 比 false 少了 1 项: [".git"]
```

**→ 有 overrides 时，差异只剩 `.git` 目录。**

### 3.4 ★★★ 结论（诚实标注）

**`overrides` 的 allow 规则让匹配 `*.env` 的文件直接通过，ignore/hidden 规则不再过滤它们。**

因此：

| 断言 | 状态 |
|---|---|
| 「`standard_filters(false)` 保护 `.env` 不被漏掉」 | ❌ **不成立** —— overrides 已保证 |
| 「`standard_filters(false)` 是正确的显式设置」 | ✅ 成立 —— 防将来去掉 overrides 时行为漂移 |

**→ 破坏验证场景① 抓不到测试失败，是**符合预期**的，不是测试缺口。**

**〔处置〕**
- 把测试的说明改写为「本测试验证 overrides 的 allow 规则能压过 ignore/hidden」
- 把破坏验证场景① 的期望改成 `expectFail = false`，并写明实测理由
- 保留 `standard_filters(false)` 作为显式防御

**〔这是「不猜测」的一次严格应用〕**
我原本的设计里写「`standard_filters(false)` 否则 `**/.env` 会漏掉被 gitignore 的 .env」——
**那句是推断，实测证明在当前实现里不成立。**

---

## 四、破坏验证（`break-test-a6.cjs`）

**7 场景（6 个断言失败 + 1 个符合预期的通过）+ 无害改动通过 + 文件完整性通过**

| # | 破坏 | 期望 | 实际 |
|---|---|---|---|
| ① | `standard_filters(true)` | **不失败**（overrides 已覆盖） | ✅ 通过 |
| ② | `follow_links(true)` | 失败 | ✅ `expand_does_not_follow_directory_junctions` |
| ③ | 去掉根目录+无深度检查 | 失败 | ✅ `plans_reject_root_without_depth` |
| ④ | `max_paths` → `usize::MAX` | 失败 | ✅ `expand_respects_max_paths` |
| ⑤ | 去掉 `drive_root` 处理 | 失败 | ✅ `scan_root_drive_root_keeps_backslash` |
| ⑥ | `**` 分支深度改 `Some(0)` | 失败 | ✅ 5 个测试 |
| ⑦ | 不跳过 `depth==0` | 失败 | ✅ `expand_does_not_include_scan_root_itself` |
| ⑧ | 只改注释 | 通过 | ✅ 不误报 |

### 4.1 ★★ 破坏验证暴露的**真实**测试缺口（已补）

| 破坏 | 原本 | 补的测试 |
|---|---|---|
| ② `follow_links(true)` | ❌ 无测试 | **`expand_does_not_follow_directory_junctions`**（真实创建 junction） |
| ④ `max_paths` | ❌ 无测试 | `expand_respects_max_paths`（已有，但破坏方式原本编译失败 → 改成 `usize::MAX`） |
| ⑦ `depth==0` | ❌ 无测试 | `expand_does_not_include_scan_root_itself`（已有） |

---

## 五、★★ 一个我自己犯的低级错误

**初版用块注释写说明，注释内容里含 glob 模式 `.env`：**

```rust
/*
 * standard_filters(false) —— 不应用 .gitignore/.ignore
 *   〔为什么〕否则 `**/.env` 会漏掉...
 */
```

**其中的星号+斜杠序列提前关闭了块注释** → 后面的中文变成代码 → **11 个编译错误**。

**→ 改为行注释（`//`）。**

**〔顺带写了个扫描器〕** `.loop/fusion/scan-comment.cjs`
但它对字符串里的 `**/*.env` 会误报（把字符串当注释）。
**→ 扫描器本身也有缺陷，只作为辅助，不列入强制检查。**

---

## 六、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
    probe_standard_filters.exe (833 KB)
    probe_overrides_vs_filters.exe (834 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 57 passed（A10:10 + A11:9 + A12:18 + A6:20）
    集成测试 6 passed
```

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| 超深目录树（> 100 层）的遍历性能 | 未测 |
| 网络盘上的 glob 展开 | 本机无网络盘 |
| 符号链接（非 junction）的遍历行为 | junction 已测，symlink 未测 |
| `ignore` 的 `parents(yes)` 对父目录 ignore 文件的读取 | 未测 |
