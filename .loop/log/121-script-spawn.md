# 第 121 轮 · 修复 `.cmd` / `.ps1` 无法 spawn（npm/tsc 跑不了）

> 不是 §17 原定步骤，但它挡住了"沙箱内能跑主流工具"这个基本能力 ——
> 优先级高于剩余的任何纵深防御步骤。

## ① 产出

| 文件 | 变化 |
|---|---|
| `sandbox/src/main.rs` | **1037 → 1238 行** |
| `docs/permission-sandbox-design.md` | **v1.9**：新增 §27 |
| `.loop/probe-cmd.cjs` / `probe-script.cjs` | 两个探针 |
| `.loop/verify-sandbox2.cjs` | **31 条**（+6 条脚本解析） |

## ② 现象与根因（实测）

```text
where npm  →  C:\nvm4w\nodejs\npm
              C:\nvm4w\nodejs\npm.cmd
```

**`npm` 不是可执行映像，是 `.cmd` 批处理脚本。**

`CreateProcessAsUserW` 的 PE 加载器只能执行**可执行映像**。
`.cmd` / `.bat` 是文本、`.ps1` 是 PowerShell 脚本 —— 必须由解释器读进去。

`2147942402` = `ERROR_BAD_EXE_FORMAT`。

**这不是权限问题** —— 沙箱内 `cmd.exe` / `powershell.exe` 都跑得动（实测）。

## ③ 修复：spawn 前重写 argv

```text
npm --version   →  cmd.exe /d /c "npm --version"
foo.ps1 a b     →  powershell.exe -NoProfile -NonInteractive -File foo.ps1 a b
```

**四个设计细节，各有理由：**

| 细节 | 为什么 |
|---|---|
| `cmd /d` | 关掉 AutoRun —— 用户注册的 AutoRun 会污染输出、拖慢启动 |
| `/c` 接**一整条字符串** | `/c` 只取一个命令字符串；拆成多参数会让 cmd 把后面的当它自己的开关 |
| `.ps1` 用 `-File` 而非 `-Command` | `-Command` 会把后续文本当代码解析，参数里的引号/分号语义会变。**文件名可信、参数不可信** |
| `ComSpec` 而非硬编码 | 精简系统或重定向环境下硬编码会失败 |

## ④ ★★ 第一版修复不完整：`npm` 仍然失败

**第一版只按扩展名字符串判断** → `npm`（无扩展名）被判成 `Native` → 仍走 PE 加载器 → 125。

```text
✗ npm --version        → 125   （argv[0] 无扩展名）
✓ npm.cmd --version    → 10.9.2
```

**Windows 的 PATHEXT 机制会把 `npm` 解析到 `npm.cmd`，但我的分类器只看原始字符串。**

**这个发现只有靠实测才能得到** —— 代码"看起来对"，`.cmd` 那条分支也确实生效了，
唯独最常见的用法（不带扩展名）失败。

## ⑤ 第二版：按 PATHEXT 探测

```rust
fn probe_with_pathext(program: &str) -> Option<PathBuf> {
    // 已有扩展名 → 直接返回
    // 否则按 PATHEXT（.COM;.EXE;.BAT;.CMD）在"当前目录 + PATH"里找
}
```

**两个要点：**

1. **必须同时看当前目录** —— Windows 搜索顺序是"当前目录 → PATH"，
   工作区里的 `npm.cmd` 应该能跑
2. **用 `Path::extension()` 而不是 `contains('.')`** ——
   文件名里可能有点（如 `node.js` 目录）

## ⑥ 修复后实测：全部通过

```text
✓ npm --version（.cmd）              → 10.9.2
✓ npm.cmd --version（显式扩展名）    → 10.9.2
✓ npx --version（.cmd）              → 10.9.2
✓ node -e（PE 对照）                 → PE-OK
✓ cmd /c echo（解释器对照）          → CMD-OK
✓ powershell -Command（解释器对照）  → PS-OK
✓ .ps1 用 -File 执行                 → PS-FILE-OK
✓ 工作区内的 .cmd 文件               → CMD-FILE-OK
✓ definitely-not-a-real-command      → 仍然失败（没有变宽松）
```

**最后一条很重要**：脚本解析不应该把"找不到的命令"变成"放过"。
它防止"解析逻辑过度兜底"这种回归。

## ⑦ ★ 第 11 次踩反引号陷阱

这次是在**生成脚本里**写 Rust 注释时踩的：

```js
const anchor = `unsafe fn spawn_with_token(...) {
    unsafe {`;
// 里面还有：
/// ① 扩展名是 Windows 的约定，`where npm` 给出的是 `npm.cmd`
//                                              ↑ 反引号提前结束模板字符串
```

**改法**：把那一段改成**数组 join**（`L.push('...')`），全程不用模板字符串。

> **规律：写生成脚本时，植入的文本里不能有反引号。**
> 用数组 + 单引号字符串是最稳的写法。

## ⑧ 剩余限制（如实标注，写进 §27.8）

| 限制 | 说明 |
|---|---|
| `pwsh` 不支持 | 本机只装 Windows PowerShell 5.1；若要支持应在 policy 里配而不是猜 |
| `.vbs` / `.js`（WSH）不支持 | 未实测需求，暂不处理 |
| 探测失败的兜底 | 原样交给 `CreateProcessAsUserW`，由它报错 |

## ⑨ 验证

```text
全量测试        1,406 tests / 1,405 pass / 0 fail
verify-sandbox2 31 条（+6 条脚本解析）
六脚本          全绿
```

## ⑩ 下一步

回到 §17 第 14 步：**PID 树清理**（§8.1，Job Object 实测失效后的替代方案）。

依据：§21.3 实测 —— 宿主已把进程树放进 Job 时，内层 Job 的
`TerminateJobObject` 与 `KILL_ON_JOB_CLOSE` **返回成功但杀不掉**。
所以要用 PID 树兜底（`execConfined` 已经这么做了，但沙箱侧还没有）。
