# I2 实现日志：DPAPI 加密存储密码

**日期**：阶段二第 9 项（第 1 层第 1 项）
**设计文档**：`.loop/fusion/design/I2.md`
**源码依据**：`codex-rs/windows-sandbox-rs/src/dpapi.rs`（82 行全文）

---

## 一、实现内容

**文件**：`sandbox/src/dpapi_store.rs`（约 640 行）

### 1.1 三个类型

```rust
pub enum DpapiScope { Machine, User }        // 作用域可配置
pub struct ProtectedBlob(Vec<u8>);           // 密文，不需清零
pub struct SecretBytes(Vec<u8>);             // ★ 明文，Drop 时清零
```

### 1.2 两个核心函数（照 codex）

```rust
pub fn protect(data: &[u8], scope: DpapiScope, entropy: Option<&[u8]>) -> Result<ProtectedBlob, String>
pub fn unprotect(blob: &[u8], scope: DpapiScope, entropy: Option<&[u8]>) -> Result<SecretBytes, String>
```

---

## 二、★★★ 关键决策：作用域默认机器级（因「无法验证」而保守）

### 2.1 我原本的设计

> 用**用户级**（更安全）。理由：我们的安装与运行都是同一用户。

### 2.2 实测无法验证（设计文档 §八 已记录）

**`probe_dpapi_scope`：**

```text
blob 不含明文 SID（DPAPI 用 SID 派生密钥，不嵌入）
用户级 vs 机器级 blob: 161/230 字节不同 → 作用域确实影响加密
⚠️「提权进程能否解密非提权进程的用户级 blob」
   → 当前会话全未提权，**无法构造那个场景**
```

### 2.3 为什么这个未知很关键

```text
若「用户级跨完整性级别不可用」
  → 安装时提权加密 → 运行时非提权解密失败
  → 拿不到密码 → 无法 LogonUser
  → **整个提权路径崩掉**
```

### 2.4 修正后的取舍

| 方案 | 决定 | 依据强度 |
|---|---|---|
| **默认机器级** | ✅ | codex 注释 + 生产使用（**非本机实测**） |
| **可配置切用户级** | ✅ | 给需要更高保密性的用户 |

**如实标注**：机器级 = **本机任何用户都能解密**，是为跨上下文可用牺牲保密性。

---

## 三、★★ 实测得到的四条 DPAPI 语义

| # | 实测结论 | 对实现的影响 |
|---|---|---|
| ① | 两种作用域都能 round-trip | —— |
| ② | **★ 交叉解密也成功** —— blob 自带作用域标记，解密 flag 不影响 | 仍传对应 scope（语义清晰），但知道它不是硬约束 |
| ③ | 每次加密结果不同（含随机盐） | 有专门测试钉住 |
| ④ | **★ 篡改检测：偏移 15 不触发；偏移 20+ 全部 err=13** | 测试改 body 区（偏移 20） |
| ⑤ | blob 不含明文 SID | —— |
| ⑥ | 用户级 vs 机器级 blob 161/230 字节不同 | 作用域确实影响加密 |

---

## 四、★★★ 我方对 codex 的三处加固

| # | codex | 我方 | 理由 |
|---|---|---|---|
| 1 | 返回 `Vec<u8>`，明文在堆里残留 | **`SecretBytes` Drop 时 `write_volatile` 清零** | `Vec` 的 Drop 只释放不写零 |
| 2 | `LocalFree` 前不清零 | **先 `write_volatile` 清零再 `LocalFree`** | DPAPI 解密的输出缓冲里是**明文密码** |
| 3 | 不用熵 | **可选熵（账号名 + MachineGuid 派生）** | 把密码与账号绑定 |

### 4.1 `write_volatile` 为什么必需

编译器可能把「写零后立即释放」优化掉（死存储消除）。
`write_volatile` + `compiler_fence` 阻止优化。

### 4.2 熵的诚实标注

```rust
/// ⚠️ 这不是强防护
/// MachineGuid 普通用户可以读。
/// 熵只是提高门槛，不是密码学保证。
/// 真正的保护来自「DPAPI 作用域 + 文件 ACL」。
```

---

## 五、测试（20 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| round-trip | 2 | 机器级 / 用户级 |
| **交叉解密** | 1 | ★ 钉住实测②（blob 自带作用域标记） |
| 随机性 | 1 | 同明文两次不同 blob |
| **篡改检测** | 1 | ★ body 区（偏移 20）篡改必失败 |
| 熵 | 5 | round-trip / **错误熵失败** / 缺熵失败 / 不同账号不同熵 / 确定性 / 版本前缀 |
| SecretBytes | 2 | **Debug 不泄露密码** / accessors |
| 边界 | 2 | 空输入 / **非法 blob 返回 Err 不 panic** |
| 标志位 | 4 | UI_FORBIDDEN ×2 / LOCAL_MACHINE ×2 |
| ProtectedBlob | 1 | accessors |
| MachineGuid | 1 | 可读则验格式，读不到则跳过 |

### 5.1 ★ 一处实测纠正

**断言** `dbg.contains("12")` —— 但 `"SuperSecret123"` 实测是 **14 字节**。
我最初数错（把 `123` 当成 `12`）。
→ 修正为断言 `"14"`，并补 `dbg.contains("字节")`。

---

## 六、破坏验证（`break-test-i2.cjs`）

**6 场景全部断言失败 + 无害改动通过 + 文件完整性通过**

| # | 破坏 | 抓到者 |
|---|---|---|
| ① | 去掉 `CRYPTPROTECT_UI_FORBIDDEN` | `protect_flags_include_ui_forbidden` |
| ② | 用户级也带 `LOCAL_MACHINE` | `user_scope_lacks_local_machine_flag` |
| ③ | 加密时忽略熵 | `entropy_roundtrip` + `missing_entropy_fails_when_encrypted_with_entropy` |
| ④ | 熵派生忽略账号名 | `entropy_differs_for_different_accounts` + `wrong_entropy_fails` |
| ⑤ | Debug 泄露密码 | `secret_bytes_debug_hides_content` |
| ⑥ | 非法 blob 时 panic | 4 个测试失败 |
| ⑦ | 只改注释 | ✅ 不误报 |

---

## 七、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 156 passed（A10:10+A11:9+A12:18+A6:20+A9:11+I1:29+I1win:6+P3:27+P4:6+I2:20）
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
```

---

## 八、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ 提权/非提权能否共享用户级 DPAPI** | **本机无法验证**（当前会话全未提权）—— 这决定了默认作用域的选择 |
| `SecretBytes::to_string_lossy()` 返回的 `String` **不清零** | 已知短板：转 wide 给 `LogonUserW` 时需要一个拥有所有权的缓冲 |
| 机器级 blob 是否可被**其他用户**解密 | 未实测（本机单用户） |
| `MachineGuid` 读不到时的退化路径 | 有代码（退化为只用账号名），但未实测该分支 |

### 8.1 ★ 一个必须记录的设计短板

**`SecretBytes::to_string_lossy()` 返回 `String`** —— 该 `String` **不清零**。

**〔为什么这么做〕**
密码要转成 `Vec<u16>` 传给 `LogonUserW`，中间需要拥有所有权。

**〔风险〕**
那一刻明文存在于一个不受清零管理的 `String` 里。

**〔将来的改进方向〕**
用一个 `SecretWide` 类型（`Vec<u16>` + Drop 清零）直接产出 wide 缓冲，
避免经过 `String`。→ 与 I3（LogonUser）一起做更合适。
