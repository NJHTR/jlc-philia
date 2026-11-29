# 第 113 轮 · 第二段第 5 步：环境变量策略（并修设计文档的 PCRE 语法错）

> §17 第 5 步，验收 8。
> 本轮发现**设计文档里一个会让策略完全跑不起来的错**。

## ① 产出

| 文件 | 内容 |
|---|---|
| `docs/permission-sandbox-design.md` §11.3 | **修正**（PCRE 语法错） |
| `local/src/env-policy.ts` | **295 行**，零依赖 |
| `local/test/env-policy.test.ts` | **27 条测试** |
| `.loop/destroy-env.cjs` | 破坏验证（8 条） |

## ② ★★ 设计文档的真错：`(?i)` 是 PCRE 语法，JS 不支持

### 设计原文（v1.5）

```ts
const DEFAULT_ENV_EXCLUDE = [
  '(?i)key', '(?i)token', ... '(?i)^AWS_', ...
];
```

### 实测

```text
new RegExp('(?i)key')  →  Invalid regular expression: Invalid group
```

**JavaScript 的 RegExp 不支持内联标志** —— 只有 `/i` 后缀。

### 后果

如果照抄，`compilePatterns` 会在**第一条规则**就抛错 →
**整个环境变量策略跑不起来**。

而这是安全策略 —— "跑不起来"最坏的情况是有人为了让它跑而注释掉排除规则，
于是凭证全部漏出。

### 修法（已写入文档 §11.3）

```ts
const DEFAULT_ENV_EXCLUDE = [
  'key', 'token', 'secret', 'password', 'passwd',
  'credential', 'auth', 'private', 'session',
  '^AWS_', '^AZURE_', '^GCP_', '^GITHUB_', '^GITLAB_',
];
// 编译时统一加 i 标志
```

**为什么统一加 `i` 而不是逐条决定**：
环境变量名在 Windows 上不区分大小写；凭证变量的实际写法
（`AWS_KEY` / `aws_key` / `Aws_Key`）都可能出现。
**统一不区分大小写是安全方向的选择** —— 宁可多排除，不可漏排除。

**测试 `★★ 默认排除规则全部能被编译` 钉住这条** ——
它直接验证"默认规则不会让策略在第一条就崩"。

## ③ 威胁是真实的，不是假想

```text
agent 跑 `env` → 打印 ANTHROPIC_AUTH_TOKEN → speak 发到会话
```

**本机 `~/.claude/settings.json` 里就有明文 `ANTHROPIC_AUTH_TOKEN`。**
任何 agent 跑 `env` 都能拿到。

## ④ ★★ 顺序不能变：exclude 在 inherit 之后

```text
1 inherit（按模式挑初选）
2 exclude（在初选之上排除）
3 includeOnly（再收一层）
4 set（显式设置，不受前面任何过滤影响）
```

**如果 exclude 在 inherit 之前应用**，白名单会把变量加回来 →
"白名单里有个名叫 TOKEN 的变量"就漏了。

**破坏 ③（顺序错）抓到 3 条** —— 这条被充分覆盖。

**`set` 放最后且不受过滤**：它是调用方**明确要求**注入的值。
若也被 exclude 拦掉，"我想给命令一个 NODE_OPTIONS"会因名字里有敏感词被误杀。
**显式 > 隐式。**

## ⑤ ★ core 模式的真实代价

**测试里我一开始断言 `HARMLESS_VAR` 被保留 —— 那是测试前提错。**

core 模式下**只有白名单里的才保留**：
`HARMLESS_VAR` 不在白名单 → 被排除是**正确行为**。

**白名单策略的代价就是"有用的非标准变量也被排除"**，
换来的是"不需要逐条判断哪个是凭证"。

## ⑥ ★★ 破坏验证三次才抓到 ⑥（很有价值）

破坏 ⑥（`excluded` 里带上值）**前两次都没抓到**。

### 第一次：破坏无效

我破坏的是 `exclude` 那一路的 `excluded.push(name)`，
但默认策略走的是**白名单**那一路 —— 破坏毫无影响。

### 第二次：还是无效

片段写多了几行（含 `continue` 与 `chosen[name] = value`），
而源码里 `excluded.push(name);` 出现**三处**：

```text
· 白名单不命中
· exclude 命中
· includeOnly 不命中
```

多行片段只匹配一处，其余两处没打。

### 第三次：成功

```ts
all: true,
from: 'excluded.push(name);',
to: "excluded.push(name + '=' + value);",
```

三处全打 → 抓到 **4 条**。

### ★ 教训

**"破坏无效"比"测试太弱"更常见。**
判断方法：手动做一次破坏，直接看运行时数据。

我用诊断脚本跑了一次：

```text
破坏前 excluded = ["ANTHROPIC_AUTH_TOKEN","HARMLESS"]
破坏后 excluded = ["ANTHROPIC_AUTH_TOKEN","HARMLESS"]   ← 完全一样
```

**一眼看出破坏没生效** —— 比读代码猜快得多。

## ⑦ ★ 补强了一个真测试缺口

破坏 ⑥ 还暴露出：原来"excluded 不带值"的断言**太弱**。

补强为三条：

```text
① 每一项都不含 '='（不是 NAME=value 形态）
② 每一项都不含任何凭证值
③ 整个 excluded 的 JSON 里没有任何 'sk-' 前缀
```

**现在的破坏能抓到 4 条**，说明覆盖充分。

## ⑧ 破坏验证：8 条全部抓到

| # | 破坏 | 抓到 |
|---|---|---|
| ① | 默认排除清单清空 | 3 条 |
| ② | exclude 改区分大小写 | 4 条 |
| ③ | exclude 在 inherit 之前 | 3 条 |
| ④ | core 白名单大小写敏感 | 1 条 |
| ⑤ | set 也走过滤 | 1 条 |
| ⑥ | excluded 带值 | **4 条** |
| ⑦ | 非法正则静默跳过 | 1 条 |
| ⑧ | inherit=none 仍继承 | 1 条 |

**⑦ 一开始编译失败**（`return` 插到 catch 开头让后面的 `throw` 成不可达代码，
TS 对不可达代码里的 `unknown` 更严格）→ 改成替换整个 catch 体。

## ⑨ 验证

```text
env-policy 测试   27/27
全量             1,305 tests / 1,303 pass / 1 fail
```

**那 1 条失败是既有的 `fsx-race.test.ts`「并发写同一路径 200 次」，1/3 概率偶发。**
第 99 轮就见过同样的偶发；本轮只改了 `env-policy`，与此无关。
按协议记为 **FLAKY**，不是回归。

六脚本全绿。

## ⑩ 下一步

§17 第 6 步：**三路退出码判定**（§9.1），验收 20、21。

这两条是"沙箱坏了"与"命令失败"必须可分 ——
实测支撑是 `sandbox/src/main.rs` 的 125/126。
