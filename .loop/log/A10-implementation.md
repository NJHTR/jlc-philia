# A10 实现日志：无 reparse 的路径打开

**日期**：阶段二第 1 项
**设计文档**：`.loop/fusion/design/A10.md`
**源码依据**：`codex-rs/windows-sandbox-rs/src/no_reparse_dir.rs`（272 行）

---

## 一、实现内容

### 1.1 新增文件

| 文件 | 行数 | 内容 |
|---|---|---|
| `sandbox/src/no_reparse.rs` | ~470 | A10 核心模块（lib） |
| `sandbox/src/lib.rs` | 15 | 库入口（为集成测试暴露模块） |
| `sandbox/tests/no_reparse.rs` | 170 | 集成测试（真实 junction） |
| `sandbox/src/bin/probe_abs_check.rs` | ~110 | 盘符相对路径探针 |

### 1.2 核心机制

**`OBJ_DONT_REPARSE` 传给 `NtCreateFile`** —— 内核在解析路径**每一级**时不跟随 reparse。

```rust
let object_attributes = ObjectAttributes {
    length: size_of::<ObjectAttributes>(),
    root_directory,
    object_name: &object_name,
    attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,   // ★
    security_descriptor: null,
    security_quality_of_service: null,
};
```

**〔为什么这比「逐级 GetFileAttributesW 检查」强〕**
没有 TOCTOU 窗口 —— 检查与打开是**同一个原子操作**。

**〔为什么需要 `QueryDosDeviceW` 预热〕**
Windows 10 在 `OBJ_DONT_REPARSE` 下**会拒绝** Object Manager 的盘符链接
（`\??\C:` 本身是 reparse-like）。
**→ 必须先把 `C:` 解析成 `\Device\HarddiskVolumeN` 再交给 NtCreateFile。**

沿用 codex 的 `is_disk_volume` 校验，拒绝网络驱动器与设备命名空间。

---

## 二、测试

### 2.1 单元测试（10 个）

| 测试 | 覆盖 |
|---|---|
| `reject_relative_path` | `foo\bar` |
| **`reject_drive_relative_path`** | **`C:data`（★ 破坏验证后补的）** |
| `reject_non_disk_prefix` | `\\server\share` |
| `reject_ads` | `C:\dir\file:hidden` |
| `reject_parent_dir_component` | `C:\a\..\b` |
| `accept_normal_disk_path` | `C:\data\proj` |
| `accept_verbatim_disk_path` | `\\?\C:\data\proj` |
| `is_disk_volume_accepts_harddisk` | `\Device\HarddiskVolume3` |
| `is_disk_volume_rejects_network` | `\Device\Mup\...` |
| `is_disk_volume_rejects_no_number` | `\Device\HarddiskVolume` |

### 2.2 集成测试（6 个，真实文件系统）

| 测试 | 覆盖 |
|---|---|
| `plain_directory_opens` | 普通目录能打开 |
| **`rejects_junction_as_final_component`** | junction 作为最终组件 |
| **`rejects_junction_in_parent_chain`** | **★★★ 父链 junction（A10 的核心差异点）** |
| `open_or_create_creates_missing_dir` | 创建语义 |
| `open_existing_fails_on_missing_dir` | 不创建语义 |
| `rejects_unc_path` | UNC |

---

## 三、破坏验证（`.loop/fusion/break-test-a10.cjs`）

**结果：5 个破坏场景全部被抓 + 无害改动不误报**

| # | 破坏 | 抓到者 | 结果 |
|---|---|---|---|
| ① | 去掉 `OBJ_DONT_REPARSE` | **集成测试 ×2** | ✅ |
| ② | 去掉 ADS 检查 | 单测 `reject_ads` | ✅ |
| ③ | 去掉 `is_absolute()` 检查 | **单测 `reject_drive_relative_path`** | ✅（补测试后才抓到） |
| ④ | 去掉 `is_disk_volume` 编号校验 | 单测 | ✅ |
| ⑤ | 去掉「必须本地盘符」 | 单测 `reject_non_disk_prefix` | ✅ |
| ⑥ | 只改注释（无害） | —— | ✅ 不误报 |

### 3.1 ★★★ 破坏验证暴露的真实缺口

**场景③ 一开始没被抓到。**

**原因**：`reject_relative_path` 用的是 `foo\bar` ——
它没有盘符 → 会被「必须本地盘符」检查拒绝 →
**即使去掉 `is_absolute()` 检查，测试仍通过（弱断言）。**

**〔查清是「测试弱」还是「检查冗余」〕**
写了 `probe_abs_check.rs` 实测 12 种路径形态：

```text
路径           is_absolute  首个组件        盘符检查会拒？
C:data         false        Prefix(Disk(67))  false      ← ★ 反例
```

**`C:data`（盘符相对路径）**：
- `is_absolute()` = **false**
- 首个组件是 **`Prefix(Disk)`** → **能通过**盘符检查
- 完整 components 里**没有 `RootDir`** → 循环不会拒绝
- **→ 只有 `is_absolute()` 能拦住它**

**→ 结论：检查**不冗余**，是**测试太弱**。补了 `reject_drive_relative_path`。**

---

## 四、构建产物检查（`.loop/fusion/verify-a10-artifacts.cjs`）

```text
[1] cargo build --release       exit 0，49 警告
[2] 产物检查
    ✅ jlc-sandbox.exe (226 KB)
    ✅ probe_abs_check.exe (114 KB)
[3] 产物可运行性
    jlc-sandbox --recon: exit=0, 输出 612 字节
[4] 最终测试确认
    lib 单测 10 passed
    集成测试 6 passed
```

---

## 五、我方相对 codex 的差异

| 项 | codex | 我方 |
|---|---|---|
| `OBJ_DONT_REPARSE` | ✅ | ✅ 照抄 |
| `QueryDosDeviceW` 预热 | ✅ | ✅ 照抄 |
| `is_disk_volume` | ✅ | ✅ 照抄 |
| `create_directory_guard` | ✅ | ✅ 照抄（见 `no_reparse.rs`） |
| **破坏验证证明测试有效** | codex 测试文件未做破坏验证 | **✅ 5 场景** |
| **盘符相对路径测试** | 未读到 | **✅ 补（实测发现必需）** |

---

## 六、本会话方法误报累计 15 次

| # | 误报 | 根因 |
|---|---|---|
| 13 | 「删账号需要权限」 | 删不存在的对象不需要 |
| 14 | 破坏验证只跑集成测试就能覆盖全部 | **ADS 单测在 lib 里，没跑** |
| 15 | 「`is_absolute()` 检查冗余」 | **实测发现 `C:data` 是反例** |

**〔第 14、15 次的共同点〕**
都是**验证脚本/测试设计**的问题，不是实现的问题。
**→ 印证约束「核验脚本报错先怀疑脚本本身」。**

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| `create_directory_guard` 未测试 | 需要真实的「目录非空防转换」场景，未构造 |
| `NtCreateFile` 对网络盘的行为 | 本机无网络盘可测 |
| 符号链接（非 junction） | 未测（junction 已测） |

**→ 这三项需在后续实现阶段补。**
