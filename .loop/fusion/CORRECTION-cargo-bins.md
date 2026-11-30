# 第 12 次方法误报：Cargo.toml 的「注册」

> 本文件是**诚实记录**，不是设计文档。

---

## 一、发生了什么

**我在多轮里反复做了这些事：**
1. 写一个 `probe_xxx.rs`
2. 用 `.cjs` 脚本往 `sandbox/Cargo.toml` 追加 `[[bin]] name = "probe_xxx"`
3. 输出「已注册 probe_xxx」
4. 然后 `cargo build --release --bin probe_xxx` 成功

**看起来一切都对。**

---

## 二、实际情况（实测核实）

**用 `node .loop/fusion/audit-cargo-bins.cjs` 核实：**

```text
[1] 编码
    字节数: 2286
    合法 UTF-8: true
    含 U+FFFD: false
    description: description = "JLC 受限令牌沙箱：创建受限令牌 + 授予工作区写权限，然后执行命令"

[2] 显式声明的 [[bin]]
    数量: 6
    名字: jlc-sandbox, probe_job, probe_acl_wfp, probe_wfp_filter, probe_job_quota, probe_acl_repair

[3] autobins
    显式出现 autobins: false
    -> 未关闭，默认 true，src/bin/*.rs 自动成为 bin

[4] src/bin 文件
    总数: 26，probe_*: 26

[5] 未显式声明但物理存在的 probe
    数量: 21
```

**→ 21 个 probe 从未被显式声明，但仍能构建。**

---

## 三、根因

**Cargo 的 `autobins` 默认是 `true`。**

只要 `.rs` 放进 `src/bin/`，Cargo 就自动把它当成一个 bin ——
**不需要 `[[bin]]` 声明。**

**〔为什么我的修改没留下〕**
我用「读全文 → 字符串替换 → 写全文」的方式改 Cargo.toml。
后续某次写入用了**旧的全文副本**，把之前的追加覆盖掉了。

**→ 修改丢失，但因为 autobins，构建照样成功 → 我没发现。**

---

## 四、这是虚假陈述，必须更正

**我之前说的「已注册 probe_xxx」是**不准确**的。**

| 我说的 | 实际情况 |
|---|---|
| 「已注册 probe_account」 | 未注册，靠 autobins |
| 「已注册 probe_dpapi」 | 未注册，靠 autobins |
| …（21 次） | 同上 |

**〔为什么这是问题〕**
不是功能问题（probe 确实能跑），而是**陈述准确性问题**。
用户看到的日志里有一个不成立的说法。

---

## 五、顺带核实：Cargo.toml 没有编码损坏

**之前我用 PowerShell `Get-Content` 看 Cargo.toml，看到：**

```toml
description = "JLC 鍙楅檺浠ょ墝娌欑锛?...
# 鈹€鈹€ 鍙鐢烘€ф帰閽?鈹€鈹€...
```

**看起来是 UTF-8 被当 GBK 读。**

**〔实测：文件本身完全正常〕**
```text
合法 UTF-8: true
含 U+FFFD: false
description = "JLC 受限令牌沙箱：创建受限令牌 + 授予工作区写权限，然后执行命令"
```

**→ 这是 PowerShell 的显示编码问题，不是文件损坏。**

**〔这也是一次方法误报〕**
我差点去「修复」一个不存在的问题。

---

## 六、处置

### 6.1 不补 `[[bin]]` 声明

**理由：**
- `autobins` 自动发现已足够
- 补 21 个 `[[bin]]` 会让 Cargo.toml 膨胀（每个 3 行 = 63 行）
- **6 个显式声明是历史遗留**（早期我不知道 autobins），它们无害

### 6.2 但要在文档里更正说法

**融合设计文档的「实测探针」表里，不能说「已注册」。**

### 6.3 把核实脚本保留为常驻

`.loop/fusion/audit-cargo-bins.cjs` 保留 ——
将来若有人误加 `autobins = false`，这个脚本能立刻发现。

---

## 七、本会话「方法误报」累计 12 次

| # | 误报 | 根因 |
|---|---|---|
| 1 | `resolve_sid` 依赖本地化不可靠 | 英文 canonical 名任何语言都能查 |
| 2 | codex 只加组成员不建组 | `winutil.rs:226` 确实建组 |
| 3 | 目录占位无害 | **阻止同名文件创建（错误 5）** |
| 4 | 私有桌面与受限令牌不兼容 | 探针令牌构造错了（3 个前提） |
| 5 | 容器里建令牌可能失败 | 本机不在容器 → 无法验证 |
| 6 | 交叉解密会失败 | 成功（blob 自带作用域标记） |
| 7 | DPAPI 无完整性校验 | 有（偏移 20+ 触发 err=13） |
| 8 | `C:\Users\Default` 隐藏失败是 bug | 真实 Windows 行为 |
| 9 | UAC 调用会立即返回 | 阻塞线程（`consent.exe` 出现） |
| 10 | 朴素脱敏只是「误伤」 | 还会漏掉小写路径（泄露） |
| 11 | 空用户名返回凭据错误 | `ERROR_INVALID_PARAMETER(87)` |
| **12** | **「已注册 probe」** | **一直靠 autobins，修改被覆盖** |

**〔第 12 次的特殊性〕**
前 11 次是**对技术的误判**，第 12 次是**对自己操作的误报**。
**→ 后者更危险，因为它不会导致构建失败，所以不会被发现。**

---

## 八、教训

**「命令成功」≠「我的假设成立」。**

`cargo build --bin probe_xxx` 成功，我归因为「我注册了」。
**但真正的因果是「autobins 自动发现」。**

**→ 必须验证因果链，不能只验证结果。**

**〔具体做法〕**
声称「我做了 X 使得 Y 成立」时，要能证明：
- 不做 X 时 Y 不成立（反例测试）
- 或 X 的痕迹确实存在于产物中（核实脚本）

**本轮的 `audit-cargo-bins.cjs` 就是后者。**
