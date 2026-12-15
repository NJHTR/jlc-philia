# 阶段二第 7 步：A45–A49 配置分层 + 严格校验 + 原子写

**日期**：2026-12-16
**轮次**：19（阶段二第 7 步）
**采纳点**：A45（分层配置栈）+ A46（需求层优先，带来源）+ A47（hooks 冲突 fail closed）+ A48（严格校验）+ A49（原子写）
**依据**：`docs/replication/11-k2-config.md`

---

## 一、做了什么

### `local/src/config-layers.ts`（新建 ~300 行）

**★ 本模块的核心洞察：层性质决定能不能被覆盖，优先级只决定同性质内谁赢。**

| 层性质 | 权力 | 谁能改 |
|---|---|---|
| `default` | 0 | 代码给的默认值 |
| `preference` | 1 | 用户 / 项目 |
| `requirement` | 2 | **管理方强制，用户无权覆盖** |

**照 codex 的 `config_requirements.rs:1`** —— 需求约束的对象是
`ForcedLoginMethod` / `ResidencyRequirement` / `WebSearchMode` / `AskForApproval` 这类
「谁能改什么」，不是「改什么」。

### 关键机制

| 机制 | 作用 | codex 依据 |
|---|---|---|
| **权力表**（`RANK`） | 低权力不能覆盖高权力 | `config_requirements.rs:1` |
| **`overridden`** | 记录被否决的偏好值 | —— |
| **`traced`** | 每个值带来源（`ConstrainedWithSource`） | `config/mod.rs:1` |
| **`findUnknownFields`** / `assertStrict` | 未知字段报错 | `strict_config.rs:1` |
| **`findHookConflicts`** | 跨层占同一受管目录 → 冲突 | `requirements_layers/stack.rs:1` |

---

## 二、★★★ 实测发现两个真实缺陷

### 缺陷 1：先按 `kind` 排序会让 `overridden` 永远为空

**初版实现**：按 `default → preference → requirement` 排序后处理。

**后果**：`requirement` **永远在** `preference` 之前处理，于是「偏好试图覆盖需求」那条分支**永远走不到** —— `overridden` 永远为空。

**那就无法回答「我设的值为什么没生效」** —— 而这正是这个字段存在的理由。

**修正**：**不重排**，按调用方给的顺序处理，用**权力表**判断能不能覆盖。

```typescript
const RANK = { default: 0, preference: 1, requirement: 2 };
if (prev !== undefined && RANK[layer.kind] < RANK[prev.kind]) {
  overridden.push({ path, layer: layer.name, value: v, by: prev.source });
  continue;
}
```

**最终值与顺序无关**（权力判断），但 `overridden` 能如实记录**每一次被拒的尝试**。

### 缺陷 2：不排序后 `default` 层能覆盖 `preference`

去掉排序的第一个后果：`default` 若在后面就会覆盖 `preference`。

**这不是「排序 vs 不排序」的二选一** —— 权力表本来就该管这件事。
把 `RANK` 用在所有性质上（不只是 requirement），两个问题一起解决。

---

## 三、★ I32 已答复：原子写已存在

实测 `fsx.ts:64` 已有 `writeFileAtomic`：
- 第 68 行 `mkdir(dirname, {recursive:true})` —— **自动建父目录**
- 第 71-78 行：写临时文件 → `renameWithRetry` → 失败时删临时文件

**不需要新写，复用即可。** A49 达成。

---

## 四、★ 我的测试写错了两处（都已修正）

### 错误 1：假设「写不存在的目录会抛错」

**实测**：`writeFileAtomic` 会 `mkdir(dirname, {recursive:true})` —— **自动建目录**。
这是合理设计（配置目录首次写入本就不存在）。

**改成测真正的「不留半截」语义**：目标是已存在的目录 → `rename` 必失败 → 检查没有残留 `.tmp-` 文件。

### 错误 2：`overridden` 测试的两种顺序

初版测试只测了「user 先、requirements 后」，那走不到 `overridden` 分支。
补上反向顺序（requirements 先、user 后）才真正测到。

---

## 五、实测数据

| 指标 | 值 |
|---|---|
| 新增测试 | **30 个** |
| 测试总数 | 2022 → **2052** |
| 通过 | **2051** |
| 失败 | **0** |
| 破坏验证 | **11 条全部抓到**（分两批确认），0 漏，0 编译错 |
| 无害改动 | 2 条，**0 误报** |
| 产物检查 | **29 项全过** |

---

## 六、★ 工具缺陷：破坏验证被中断会残留破坏

**实测事故**：第二次跑破坏验证时，后台任务被中断（`exit=1`），
`restore()` 没跑完 —— 源码里留下我注入的破坏（`config-layers.ts:136` 的
`if ((true as boolean)) return out;`）。

**后果**：下一次跑基线不绿（`pass=2047 fail=4`），一度以为实现坏了。

**处理**：手工清理残留，确认 `tsc=0` 与 `pass=2051 fail=0`。

**这是工具的缺陷，不是实现的缺陷** —— 记录如下：

| 问题 | 影响 | 建议修法 |
|---|---|---|
| 脚本 `restore()` 在中断时不执行 | 破坏残留，污染工作区 | 在脚本开头先把原始内容写到备份文件；每次启动先检查备份 |

**本轮未修**（不在本步范围），记为待办。

---

## 七、留下什么

| 文件 | 变化 |
|---|---|
| `local/src/config-layers.ts` | **新建**（约 300 行） |
| `local/test/config-layers.test.ts` | **新建**（30 个测试） |
| `.loop/fusion/break-config-layers.cjs` | **新建**（11 条破坏 + 2 条无害） |
| `.loop/fusion/verify-config-layers-artifacts.cjs` | **新建**（29 项检查） |

### 未做（记录）

| 项 | 为什么 | 何时 |
|---|---|---|
| 让 `config.ts` 的 `loadConfig` 用分层栈 | 改 `loadConfig` 会动所有调用方 | 后续，先让新模块可用 |
| 让钩子注册表从配置读 | 第 2 步留的缺口 | 下一步 |
| `Config` 的 `[key: string]: unknown` 去掉 | 与严格校验冲突；去掉会影响既有透传 | **I43** |
| 破坏验证脚本的备份机制 | 工具缺陷（见 §6） | 待办 |

---

## 八、INCONCLUSIVE

| # | 项 | 为什么推不出 | 需要什么 | 本轮处理 |
|---|---|---|---|---|
| **I43** | 是否去掉 `Config` 的 `[key: string]: unknown` 透传 | 它与严格校验直接冲突（透传 = 允许未知键），但去掉会破坏既有向前兼容 | 先清点哪些地方依赖透传 | 保留透传，严格校验**另有入口**（`assertStrict`）供 CI 用 |
| **I44** | `loadConfig` 何时切到分层栈 | 切会动所有调用方 | 需要一次迁移评估 | 本轮只交付新模块，不改 `loadConfig` |

---

## 九、验证命令

```powershell
npm run local:test                                     # 2051 pass / 0 fail
node .loop/fusion/break-config-layers.cjs              # BREAK-TEST OK（11/11）
node .loop/fusion/verify-config-layers-artifacts.cjs   # ARTIFACT-CHECK OK（29/29）
```
