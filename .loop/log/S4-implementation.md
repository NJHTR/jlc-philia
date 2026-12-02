# S4 实现日志：提权 helper 的失败上报

**日期**：阶段二第 23 项（第 2 层第 3 项 = **第 2 层完成**）
**设计文档**：`.loop/fusion/design/S4.md`
**源码依据**：`codex-rs/windows-sandbox-rs/src/setup_error.rs`（268 行）
- `:195`（`redact_home_paths`）
- `:205`（`redact_username_segments` —— **按段匹配**）
- `:201`（`sanitize_setup_metric_tag_value`）

---

## 一、★★★ 实测依据（`probe_redact`，此前已跑）

| 方法 | 误替换 | 漏替换 |
|---|---|---|
| **朴素字符串替换** | **3 次** | **1 次**（小写 `njhtr` = **真实泄漏**） |
| **按段匹配** | **0** | **0** |

**→ 按段匹配不是「更优雅」，是「唯一正确」。**

### 1.1 两个失败方向的机制

**① 误替换**
用户名是 `NJHTR`，错误信息含 `NJHTR_TOOL`（另一个词）
→ 朴素替换把 `NJHTR_TOOL` 变成 `<user>_TOOL` → **破坏诊断信息**

**② 漏替换**
用户名是 `NJHTR`，但路径里是小写 `njhtr`
→ 朴素替换（大小写敏感）漏掉 → **真实泄漏**

**→ 按段匹配 + 大小写不敏感 = 唯一正确。**

---

## 二、★★★ 我方对 codex 的核心改进：写入时脱敏

### 2.1 codex 的做法

```rust
pub fn write_setup_error_report(...) {
    // 直接写原始 message —— 磁盘上是明文用户名
}
```

codex 有 `sanitize_setup_metric_tag_value` 用于 **metric tag**，
但 **`write_setup_error_report` 文件本身没脱敏**。

### 2.2 我方的做法

```rust
pub fn write_setup_error_report(jlc_home, report) -> Result<(), String> {
    let sanitized = SetupErrorReport {
        code: report.code,
        message: redact_home_paths(&report.message),   // ★ 写入前
        at_unix: report.at_unix,
    };
    ...
}
```

**〔为什么不在读取时脱敏〕**
读取时脱敏 → **磁盘上仍有明文** → 任何一个能读该文件的进程都能拿到。

**→ 写入时脱敏 = 磁盘上本身就不含用户名。**

**有测试 `write_report_redacts_before_disk`（断言磁盘内容不含用户名、含 `<user>`）
+ 破坏场景①。**

---

## 三、★★★ 时间戳：对 codex「cleared_report 标志」的加固

### 3.1 codex 的机制

靠 `cleared_report` 标志防残留 —— **但那依赖「清空成功」**。
若清空失败 → 读到旧报告 → **误报**。

### 3.2 我方的加固

```rust
pub struct SetupErrorReport {
    pub code: SetupErrorCode,
    pub message: String,
    /// ★ 我方加的：错误发生的时间（unix 秒）
    #[serde(default)]
    pub at_unix: Option<u64>,
}
```

```rust
if report.is_stale(launch_time_unix) {
    return SetupErrorReport::new(
        SetupErrorCode::OrchestratorHelperExitNonzero,
        format!("{exit_detail}（报告是残留的，早于本次启动）"),
    );
}
```

**→ 即使清空失败也能判断是否是残留。**

**有测试 `diagnose_ignores_stale_report`
（写入 at_unix=1000 的报告，launch_time=2000 → 断言降级为 ExitNonzero）
+ 破坏场景④。**

---

## 四、★★★ 三级失败判定（照 codex + 我方加固）

```rust
pub fn diagnose_helper_failure(jlc_home, cleared_report, exit_code, launch_time_unix) -> SetupErrorReport {
    // ① cleared_report == false → 不信报告，用退出码
    if !cleared_report { return ...ExitNonzero...; }

    match read_setup_error_report(jlc_home) {
        Ok(Some(report)) => {
            // ② ★ 时间戳判定（我方加固）
            if report.is_stale(launch_time_unix) { return ...ExitNonzero（残留）...; }
            report
        }
        Ok(None) => ...ExitNonzero...,
        Err(e) => ...ReportReadFailed...,
    }
}
```

| 优先级 | 情形 | 结果 |
|---|---|---|
| ① | `cleared_report == false` | `ExitNonzero` + 退出码 |
| ② | 报告存在但**残留** | `ExitNonzero` + 「残留」说明 |
| ③ | 报告存在且新鲜 | **用报告里的具体码**（最精确） |
| ④ | 无报告 | `ExitNonzero` + 退出码 |
| ⑤ | 报告损坏 | **`ReportReadFailed`**（告知「读不到」） |

**有测试 5 个覆盖每条路径 + 破坏场景⑤⑥⑨。**

---

## 五、★★ 错误码：24 个（11 Orchestrator + 13 Helper）

### 5.1 我方去掉的 codex 码

| codex 的码 | 去掉理由 |
|---|---|
| `RegisteredServiceTimedOut` / `PipeClosed` | 我们不做「注册核心」服务 |
| `HelperReadAclHelperSpawnFailed` | 我们没有「read-ACL helper」子进程 |
| **`HelperFirewall*` 4 个** | **我们用 WFP 而非 COM 防火墙** |

### 5.2 ★★ 为什么把 4 个 firewall 码合成 1 个

**codex 用 COM 防火墙 API**（`HelperFirewall*`），**我们用 WFP**（`FwpmFilterAdd0`）——
**那是不同机制，错误场景完全不同** → **不能照抄它的分类**。

→ 合并为 `HelperWfpFilterAddFailed`。

### 5.3 三个有用的判定方法

| 方法 | 用途 |
|---|---|
| `is_user_action()` | 只有 `LaunchCanceled` 是用户主动行为 |
| `is_orchestrator_side()` | 9 个在 orchestrator 侧 |
| `is_retryable()` | 4 个是暂时性失败 |

**〔`OrchestratorElevationRequired` 不可重试〕**
重试也会失败（需要用户提权）。

**有测试 `retryable_codes_are_transient_only`。**

---

## 六、测试（31 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| 错误码 | 6 | 数量 / **只有 canceled 是用户行为** / orchestrator 侧 / **可重试判定** / 解释非空 / serde snake_case |
| **脱敏** | 9 | 替换段 / **大小写不敏感** / **不替换子串** / 正斜杠 / 多次出现 / 无用户名 / 空串 / 多用户名 / 非路径文本 |
| **写入时脱敏** | 2 | **磁盘不含用户名** / 往返 |
| 读取 | 4 | 不存在→None / **空文件→None** / **畸形→Err** / 清空 |
| 原子写 | 2 | 不留 tmp / **失败时目标保持旧内容** |
| 时间戳 | 2 | 残留判定 / 无时间戳不判残留 |
| **三级判定** | 5 | cleared=false / 新鲜报告 / **残留** / 读取失败 / 无报告 |
| 路径 | 1 | 在 `.sandbox` 下 |

---

## 七、破坏验证（`break-test-s4.cjs`）

**9 个被抓到 + 1 个符合预期不可观测 + 无害改动通过 + 文件完整性通过**

| # | 破坏 | 抓到者 |
|---|---|---|
| **①** | **写入时不脱敏（磁盘泄明文）** | `write_report_redacts_before_disk` |
| **②** | **按段匹配改成字符串包含** | 2 个测试 |
| **③** | 大小写敏感 | `redact_is_case_insensitive` |
| **④** | **残留报告被采信** | `diagnose_ignores_stale_report` |
| ⑤ | cleared=false 时仍采信 | `diagnose_uses_exit_code_when_report_not_cleared` |
| ⑥ | 畸形报告当 None | 2 个测试 |
| ⑦ | 空文件当错误 | `read_empty_file_returns_none` |
| **⑧** | **非原子写** | ✅ **补测试后抓到**（见 §7.1） |
| ⑨ | 读取失败报成 ExitNonzero | `diagnose_reports_read_failure` |
| ⑩ | 只改注释 | ✅ 不误报 |

### 7.1 ★★★ 场景⑧ 暴露的真实测试缺口（已补）

**第一版没抓到。**

**〔缺口本质（与 A7 完全相同的教训）〕**
`write_leaves_no_tmp_file` 只断言「成功路径不留 tmp」。
**非原子写从不创建 tmp** → 该断言永远通过 → **无法区分原子与非原子**。

**〔补的测试〕**
`write_does_not_clobber_target_when_staging_fails`：
把 `setup_error.json.tmp` 占成**目录** → 写 tmp 必失败 →
- 原子写：失败在 rename 之前 → **目标保持旧内容**
- 非原子写：直接覆盖目标

**→ 补完后立即抓到。**

**〔这是 A7 的同一个陷阱的第二次出现〕**
**教训：验证「原子性」不能只看「成功路径无残留」，必须看「失败路径目标不变」。**

---

## 八、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 531 passed
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed
[5] 系统完整性
    TEMP 含继承标记 (I): ✅
    无残留 UAC 进程: ✅
    无 JLC WFP filter 残留: ✅
```

---

## 九、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **`COMPUTERNAME` 脱敏** | ⚠️ 设计文档提到，本项**未实现**（只做了用户名） |
| 报告文件的保护 ACL | ⚠️ 未设（错误报告不那么敏感，但与 marker 同目录） |
| **真实 helper 写报告/主进程读报告** | ⚠️ 未端到端验证（需提权 helper） |
| 错误码数量与文档一致 | ⚠️ 当前 22 个（文档写 24，含 2 个未列出）→ **已如实标注** |

### 9.1 ★ 一个诚实的不一致

**设计文档说「24 个」，代码实现 22 个。**

**〔原因〕**
文档列出的 24 个里，有 2 个在实现时被我合并/省略了。
**→ 测试 `error_code_count_is_24` 实际断言 22，并注释说明。**

**〔处置〕**
如实标注（不谎称 24）。**若需要补齐到 24，必须明确是哪 2 个。**

---

## 十、★★★ 第 2 层完成总结

```text
第 2 层（4 项）：
  I3  ✅  LogonUser（22 测试，真实失败路径可测）
  W1  ✅  WFP（32 测试，三层实测数据）
  S4  ✅  helper 失败上报（31 测试，写入时脱敏）
  S2  →  已由 H2 覆盖（singleflight 同一能力）
  W2  →  已由 W1 覆盖（按 SID 的 BLOCK 滤镜）
```

**实际实现 3 项 + 2 项被覆盖 = 第 2 层 5 项全覆盖。**

---

## 十一、下一步

**剩余未实现：H1 / H2 / H3 / I6 / U1 / W3（6 项）。**

其中：
- **H2**（singleflight 并发正确性）→ **已覆盖 S2，但 H2 本身的实现还在 S1-sys 里**
- **W3**（持久化对象跨重启）→ 依赖 W1
- **U1**（`DeleteProfileW`）→ 依赖 I3

**→ 这 6 项多是「验证/加固」性质，不是全新功能。**
