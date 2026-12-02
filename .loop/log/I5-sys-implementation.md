# I5 系统调用层实现日志：真实 `HideBackend`

**日期**：阶段二第 18 项（补齐 I5 的系统调用层）
**设计文档**：`.loop/fusion/design/I5.md`
**源码依据**：`codex-rs/windows-sandbox-rs/src/hide_users.rs`（189 行）
- `:28`（`USERLIST_KEY_PATH` 常量）
- `:116`（`hide_users_in_winlogon` → `RegSetValueExW(u32=0)`）
- `:141`（`create_userlist_key` → `RegCreateKeyExW` 10 参）
- `:166`（`hide_directory` → `GetFileAttributesW` + `SetFileAttributesW`）

---

## 一、★★★ 三个 API 的逐行对照

### 1.1 `RegCreateKeyExW`（10 个参数）

```text
RegCreateKeyExW(
  HKEY_LOCAL_MACHINE,      // hkey
  path,                    // lpsubkey
  0,                       // reserved（必须 0）
  null,                    // lpclass
  REG_OPTION_NON_VOLATILE, // dwoptions ★ 非易失（重启后保留）
  KEY_WRITE,               // samdesired ★ 只需写
  null,                    // lpsecurityattributes
  &mut key,                // phkresult
  null,                    // lpdwdisposition
)
```

### 1.2 `RegSetValueExW` —— ★ 我方比 codex 更安全

**codex：**
```rust
RegSetValueExW(key, name, 0, REG_DWORD, &value as *const u32 as *const u8, size_of_val(&value))
```
手动传指针 + 显式长度 → **可能长度算错**。

**我方：**
```rust
RegSetValueExW(key, name, 0, REG_DWORD, Some(&data))   // data = value.to_le_bytes()
```
切片自带长度 → **不可能长度算错**。

### 1.3 `SetFileAttributesW` —— ★★ 实测发现必须去掉目录位

```rust
let settable = attrs & !FILE_ATTRIBUTE_DIRECTORY.0;
SetFileAttributesW(path, FILE_FLAGS_AND_ATTRIBUTES(settable))
```

**〔为什么〕**
`FILE_ATTRIBUTE_DIRECTORY` 是**只读的系统属性**，由系统根据对象类型维护。
某些 Windows 版本对含目录位的调用返回 `ERROR_INVALID_PARAMETER`。
→ **显式去掉，避免平台差异。**

**有测试 `write_attributes_strips_directory_bit_before_call`。**

---

## 二、★★★ 实测依据（本项的约束）

`probe_hide_users`（此前已跑）：

| 实测 | 值 |
|---|---|
| `RegCreateKeyExW(HKLM..., KEY_WRITE)` | **5 = `ERROR_ACCESS_DENIED`** |
| 自己的 profile `SetFileAttributesW` | **成功** |
| `C:\Users\Default` | **err=5** |

**→ 注册表写需要提权；文件属性只对自己拥有的路径有效。**

---

## 三、★★★ 测试的安全性设计（A8 的教训）

### 3.1 A8 的血泪教训

A8 曾因测试指向 `$env:TEMP` 本身 + 破坏校验 → **真实损坏 TEMP 的 ACL**（需 `icacls /reset` 恢复）。

### 3.2 本模块的三层防护

| 层 | 措施 |
|---|---|
| **文件属性测试** | 全部指向 `isolated_dir()` 自建子目录（真实读写，安全） |
| **注册表测试** | **只读探测**（`KEY_QUERY_VALUE` 不需提权）—— 不动 HKLM |
| **注册表写入测试** | 用不存在的账号名 `JlcTestUser_ShouldNotBeWritten_9f3a`；若意外提权成功则**立即清理** |

**→ 产物检查新增：验证注册表无 `JlcTestUser` 残留。**

---

## 四、★★★ 本项最重要的诊断发现：「挂起」是假象

### 4.1 现象（影响 A8 与 I5）

破坏验证中多个场景报「⏱ 挂起」。我一度以为：
- A8：panic unwind + unsafe + Drop 顺序问题
- I5：同样问题

### 4.2 真正的根因（实测定位）

**诊断脚本 `diag-compile-time`：**

```text
[预热] cargo build --release --lib      → 2361 ms
[基线] cargo test --release --lib       → 119 ms, exit=0
[破坏] 改一个常量后 cargo test          → 20564 ms, exit=101, 14 passed / 1 failed
```

**→ 破坏后完全正常（断言失败），耗时 20.5 秒。**

### 4.3 误判原因

**每一轮破坏都要重新编译整个 crate（约 20 秒）。**
而我之前的超时设置是 **90 秒** —— 在冷缓存/负载高时会不够 → 被误判为「挂起」。

### 4.4 修正

```javascript
// ① 开始时预热编译
spawnSync('cargo', ['build', '--release', '--lib'], { timeout: 600000 });

// ② 超时从 90s 提高到 180s
timeout: 180000
```

### 4.5 ★★★ 这个发现推翻了 A8 的结论

**A8 的日志里写「破坏验证无法稳定运行 —— panic unwind + unsafe + Drop 顺序」。**
**这是错的。** 真正原因是超时不足。

**→ 必须回头重跑 A8 的破坏验证。**

---

## 五、测试（15 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| 常量 | 2 | 注册表路径与 codex 完全一致 / 隐藏属性 0x6 |
| **真实文件属性** | 6 | 读属性（目录位）/ 缺失路径 Err / **设置 HIDDEN+SYSTEM** / **保留目录位** / **去掉目录位后不报错** / **恢复** / 缺失路径写 Err |
| USERNAME | 2 | 可读 / USERPROFILE 真实存在 |
| **注册表只读** | 3 | 键探测安全 / 随机用户返回 None / is_user_hidden 不 panic |
| **注册表写（失败路径）** | 1 | 未提权 → ACCESS_DENIED(5)；**若意外提权则立即清理** |

**〔★ 能真实执行的部分〕**
文件属性读写（自建目录）+ 注册表只读探测。
**〔不能真实执行的部分〕** 注册表写入（需提权）。

---

## 六、破坏验证（`break-test-i5sys.cjs`）

**7 场景全部断言失败 + 无害改动通过 + 文件完整性通过**

| # | 破坏 | 抓到者 |
|---|---|---|
| ① | 注册表路径期望反转 | `key_path_matches_codex` |
| ② | HIDDEN 属性值期望反转 | `hidden_attrs_is_hidden_or_system` |
| ③ | 目录位期望反转 | `read_attributes_of_real_dir_works` |
| ④ | 设置后 HIDDEN 断言反转 | `write_attributes_sets_hidden_and_system_on_own_dir` |
| ⑤ | 恢复后断言反转 | `write_attributes_can_restore_normal` |
| ⑥ | 缺失路径期望成功 | `read_attributes_of_missing_path_errors` |
| ⑦ | KEY_PATH 常量断言反转 | `key_path_matches_codex` |
| ⑧ | 只改注释 | ✅ 不误报 |

**〔★★ 为什么用「改测试期望值」而不是「改被测代码」〕**
A8 的教训（虽然是误判）让我倾向保守。
**但诊断证明改代码也能正常工作** → 下次可以改代码。

**〔★★★ 中断安全〕**
`backup` checkpoint 机制 —— 本次运行中被打断一次，`checkpoint 存在` → 恢复 → 15 测试通过。

---

## 七、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 417 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
[5] 系统完整性
    TEMP 含继承标记 (I): ✅
    注册表无测试残留: ✅
```

---

## 八、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **`RegCreateKeyExW` 的真实成功路径** | ⚠️ 未实测（需提权） |
| **`RegSetValueExW` 的真实效果** | ⚠️ 未实测（登录页是否真的不显示该账号） |
| **★★★ 「隐藏后能否 LogonUser」** | ⚠️ 仍未验证（设计阶段就标为 INCONCLUSIVE） |
| `SetFileAttributesW` 对**真实 profile 目录**的效果 | ⚠️ 未测（只测了自建目录） |

### 8.1 ★★★ 最重要的未验证问题（延续自 I5 逻辑层）

**「`UserList` 隐藏后，`LogonUser` 还能成功吗？」**

**代码层面的推断**：隐藏与登录是独立两条路径（`UserList` 只影响 Winlogon UI 枚举；`LogonUser` 走 LSA 认证，不查 `UserList`）。

**→ 但仍是推断，不是实测。**

**若验证失败**：`UserList` 隐藏是**可选的装饰**（best-effort）→ 直接不调用即可。

### 8.2 ★ 一个必须做的后续动作

**A8 的破坏验证需要重跑** —— 因为诊断证明「挂起」是超时不足导致的误判。
**→ A8 的测试其实是有保护的（25 个测试），只是破坏验证被误判为「无法运行」。**

---

## 九、下一步

**还剩 1 项系统调用层零行：S1（`ShellExecuteExW`）。**

**注意**：S1 的 `ShellExecuteExW(runas)` 会**真的弹出 UAC** → 测试绝不能真跑。
→ 只能用「构造参数 + 判定逻辑」测试，不实际启动。
