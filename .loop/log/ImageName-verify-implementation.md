# 运行中进程映像验证（第 74 项）

**日期**：阶段二第 74 项
**来源缺口**：**`ImageName-verify`** —— codex `app_package.rs:125-139` 的更强验证方式，我方未实现
**源码依据**：`codex-rs/windows-sandbox-rs/src/app_package.rs`
- **`:109-141`**（`verify_registered_core_runner`）
  - `:110-112`（`process_package_name` —— MSIX 包身份）
  - `:113-124`（期望路径 == staged 包里的 runner）
  - **`:125-130`**（`QueryFullProcessImageNameW(process, 0, image.as_mut_ptr(), &mut length)`）
  - **`:131-134`**（校验长度 `length > 0 && length <= image.len()`）
  - `:135`（`dunce::canonicalize(OsString::from_wide(...))`）
  - **`:136-139`**（`image.as_os_str().eq_ignore_ascii_case(expected.as_os_str())`）

---

## 一、★★★★★ 为什么需要这个验证（哈希防不了的三种情况）

| # | 攻击 | 哈希能防吗 | 映像验证能防吗 |
|---|---|---|---|
| 1 | **换掉文件内容** | ✅ 能 | ✅ 能 |
| 2 | **用别的路径冒充**（哈希相同但路径不同） | ❌ **不能** | ✅ **能** |
| 3 | **TOCTOU**（哈希校验后、启动前被换） | ❌ **不能** | ✅ **能**（看真实运行的那个） |
| 4 | **符号链接/硬链接**（哈希相同但指向别处） | ❌ **不能** | ✅ **能** |

**〔★★★★★ 一句话〕哈希「内容对」，映像「对象对」—— 互补，缺一不可。**

---

## 二、★★★★ API 细节（都从源码/实测确认）

### 2.1 签名（windows crate 0.58）

```rust
pub unsafe fn QueryFullProcessImageNameW<P0>(
    hprocess: P0,
    dwflags: PROCESS_NAME_FORMAT,
    lpexename: PWSTR,
    lpdwsize: *mut u32,
) -> Result<()>
```

### 2.2 ★★★★ 必须用 `PROCESS_NAME_WIN32`（`0`）而不是 NATIVE

| 常量 | 值 | 返回格式 |
|---|---|---|
| `PROCESS_NAME_WIN32` | **`0`** | `C:\...` ← **可读/可比对** |
| `PROCESS_NAME_NATIVE` | `1` | `\Device\HarddiskVolume3\...` ← 无法比对 |

**〔★★★★ 用错会怎样〕** 返回 NT 路径 → 规范化后与 Win32 路径不同 → **永远 Mismatch**。

### 2.3 ★★★ 缓冲 32768 个 u16（照 codex `:125`）

**〔为什么〕** `MAX_PATH` = 260，但**长路径**（`\\?\`）可到 32767 →
用 32768 覆盖极端情况 → **一次调用即可**，不必「先问长度再分配」。
**〔★ 代价：每次 64 KB —— 可接受（启动前一次）。〕**

### 2.4 ★★★★ 必须「规范化 + 大小写不敏感」

- **规范化**：`C:\a\..\b` 与 `C:\b` 是同一路径
- **大小写不敏感**：Windows 默认不区分 → `CMD.EXE` 与 `cmd.exe` 是同一文件
- **→ `eq_ignore_ascii_case`（照 codex `:137`）**

---

## 三、★★★★★ 实现

```rust
pub fn verify_process_image(
    process: HANDLE,
    expected: &Path,
) -> Result<ImageVerdict, String> {
    let mut buf = vec![0u16; 32768];
    let mut length: u32 = buf.len() as u32;

    let r = unsafe {
        QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut length)
    };

    if r.is_err() {
        return Ok(ImageVerdict::Unavailable { reason: ... });
    }

    if length == 0 || length as usize > buf.len() { return Err(...); }

    let actual_raw = OsString::from_wide(&buf[..length as usize]);
    let actual = canonicalize(...).unwrap_or_else(|_| ...);
    let expected_canon = canonicalize(expected).unwrap_or_else(|_| ...);

    if actual.as_os_str().eq_ignore_ascii_case(expected_canon.as_os_str()) {
        Ok(ImageVerdict::Match)
    } else {
        Ok(ImageVerdict::Mismatch { expected: ..., actual: ... })
    }
}
```

### 3.1 ★★★★ 为什么返回 `ImageVerdict` 而不是 `Result<(), String>`

**〔「不一致」是**正常判定结果**，不是「查询出错」〕**

| 情况 | 语义 | 调用方处置 |
|---|---|---|
| `Mismatch` | **有进程冒充** | **拒绝 + 安全告警** |
| `Unavailable` | 进程已退出 / 权限不足 | **环境问题** |

### 3.2 ★★★★★ `gate_process_image` —— 硬门禁

```rust
pub fn gate_process_image(process: HANDLE, expected: &Path) -> Result<(), String> {
    let verdict = verify_process_image(process, expected)?;
    if verdict.is_trusted() { Ok(()) } else { Err(verdict.explain()) }
}
```

### 3.3 ★★★ 为什么与 `gate_helper_launch` 分成两个函数

| 函数 | 时机 | 验证对象 |
|---|---|---|
| `gate_helper_launch` | **启动前** | 磁盘文件哈希（**没有进程句柄**） |
| `gate_process_image` | **启动后** | 运行中的进程镜像（**才有句柄**） |

**〔★★★★ 无法合并 —— 时机不同，可用的信息不同。〕**

---

## 四、★★★★★ 安全默认：`Unavailable` 也**不可信**

```rust
pub fn is_trusted(&self) -> bool {
    matches!(self, Self::Match)      // ← ★ 只有 Match 可信
}
```

**〔★★★★★ 为什么 `Unavailable` 也必须不可信〕**
若「查不到 = 可信」→ **失败即放行** → 攻击者只要让查询失败就能绕过。

**〔★★ 但实际调用方可以区分处置〕**
`Gate` 返回 `Err` 时，调用方看错误信息：
- 「不一致」→ **安全事件**
- 「无法查询」→ **环境问题**（可能允许重试）

---

## 五、测试（1112 个，新增 8 个）

| 测试 | 覆盖 |
|---|---|
| `image_verdict_variants_are_distinct` | 三变体互不相同 + `is_trusted` |
| `image_verdict_mismatch_explains_both_paths` | 不一致时**同时**给期望与实际 |
| **★★★★★ `verify_process_image_matches_for_real_process`** | **真实进程 → Match** |
| **★★★★★ `verify_process_image_detects_mismatch`** | **错误路径 → Mismatch** |
| **★★★★★ `gate_process_image_rejects_mismatch`** | **硬门禁拒绝** |
| **★★★ `gate_process_image_accepts_match`** | 对照：一致 → Ok |
| `verify_process_image_handles_invalid_handle` | 无效句柄 → `Unavailable` |
| **`image_verdict_unavailable_is_not_trusted`** | ★★★★★ **失败不放行** |

### 5.1 ★★★★★ 最关键的测试：真实进程的映像匹配

```rust
// 起 cmd.exe /c timeout /t 10
let Some((h, expected)) = spawn_probe_process() else { return; };

let v = verify_process_image(h, &expected);

match v {
    Ok(ImageVerdict::Match) => { /* ★ 期望 */ }
    Ok(ImageVerdict::Mismatch { expected: e, actual: a }) =>
        panic!("★★★★★ 真实进程的映像应匹配 —— 期望 {e}，实际 {a}"),
    ...
}
```

**〔★★★★ 若用错 `PROCESS_NAME_NATIVE` → 返回 NT 路径 → 本测试失败。〕**

### 5.2 ★★★★★ 冒充检测

```rust
let wrong = PathBuf::from("C:\\Windows\\System32\\definitely-not-the-image.exe");
let v = verify_process_image(h, &wrong);

match v {
    Ok(ImageVerdict::Mismatch { expected, actual }) => {
        assert!(actual.to_lowercase().contains("cmd.exe"));
    }
    Ok(ImageVerdict::Match) => panic!("★★★★★ 错误路径竟然「匹配」—— 比对逻辑有 bug"),
    ...
}
```

---

## 六、破坏验证（`break-test-img.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **比对恒为 Match**（冒充检测失效） | 捕获 |
| **②** | **比对恒为 Mismatch** | 捕获 |
| **③** | **查询失败当作 Match**（fail-open） | 捕获 |
| **④** | **`is_trusted` 对 `Unavailable` 返回 true** | 捕获 |
| **⑤** | **用 `PROCESS_NAME_NATIVE`** | 捕获 |
| **⑥** | **`gate_process_image` 永不拒绝** | 捕获 |
| ⑦ | 只改注释 | 不误报 |

---

## 七、★★★★★ 本轮的一个严重事故（必须记录）

### 7.1 我把数组直接传给了 `String.replace`

```js
const block = ['...', '...', ...];   // 数组
t = t.replace(anchor, block);         // ← ★★★★★ 数组被 toString 成**逗号分隔**
```

**〔★★★★★ 后果〕** 整个文件被逗号污染 →
`error: expected item, found ','` → **文件报废**。

**〔★★ 恢复〕** `git checkout -- sandbox/src/setup_helper.rs` → 66,520 字节 → 构建通过。

### 7.2 ★★★★★ 这是本轮**第二次**同类错误

| 轮次 | 错误 | 后果 |
|---|---|---|
| 第 69 项 | `lines.splice(0, lines.length)` | **清空 190 KB 文件** |
| **第 74 项** | **`replace(anchor, array)`** | **逗号污染 66 KB 文件** |

**〔★★★★ 共同点：都是「把容器当字符串用」→ 隐式 toString。〕**

### 7.3 ★★★★★ 已落地的防护（本脚本已用）

```js
const block = [...].join('\n');        // ★ ① 显式 join

// ★ ② 写入前断言「不含污染痕迹」
if (/,,\s*\/\* ─/.test(t)) { 拒绝写入 }
if (t.split('\n').some(l => l.includes('},,'))) { 拒绝写入 }

// ★ ③ 大小断言（双向）
if (newSize < origSize * 0.95) { 拒绝 }    // 防清空
if (newSize > origSize * 2) { 拒绝 }       // ★ 防暴增（拼接错误）
```

**〔★★★★★ 特别是「防暴增」—— 这次若没有它，我可能写入一个 3 倍大的坏文件。〕**

---

## 八、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★ MSIX 包身份验证未实现** | ⚠️ codex `:110-112` 的 `process_package_name` 依赖 MSIX；我方非 MSIX 应用 → **无法照搬** |
| **★★★ 映像验证未接入 `RealSpawner`** | ⚠️ 函数已就绪，但 `spawn` 里**还没调用**（需要进程句柄 → 在 spawn 之后） |
| **★★ 20 个既有测试的资源泄漏** | ⚠️ `jlc-u1`(12) / `jlc-s4`(5) / `jlc-h1`(2) / `jlc-i4`(1) —— 上轮发现，本轮未修 |
| **★★ 跨用户场景未测** | ⚠️ 沙箱账户下的进程映像查询 —— **未实测** |

### 8.1 ★★★★★ 如实标注：**接线只完成了一半**

**〔做到〕** `verify_process_image` + `gate_process_image` 完整实现，**8 个测试全过**（含 4 个真实进程）。

**〔★★★★ 没做〕** `RealSpawner::spawn` **还没调用** `gate_process_image`。

**〔★★★ 为什么本轮没接〕**
`spawn` 当前**只返回 PID**，不返回进程句柄（句柄被 `self.process` 持有）→
要调用映像验证，需要在 `spawn` 内部（拿到句柄后、连接管道前）调用，
且需要**期望路径**（`self.exe`）→ 技术上可行，但**本轮已做了 8 个测试 + 破坏验证，
接入可以作为下一个小步。**

**→ 记为下一步第一项。**

---

## 九、下一步

| 优先级 | 项 | 理由 |
|---|---|---|
| **高** | **把 `gate_process_image` 接入 `spawn`** | 完成 G4 的**另一半**（启动后验证） |
| 中 | 修 20 个资源泄漏 | 测试卫生 |

**→ 下一步：`spawn` 里调用 `gate_process_image`（拿到句柄后、连接管道前）。**
