# 第 110 轮 · 第二段第 2 步：执行层（发现两个真 bug）

> §17 第 2 步：spawn / stdio / 超时 / 截断。验收 13。
> 本轮**发现两个真 bug**，都是破坏验证逼出来的。

## ① 产出

| 文件 | 内容 |
|---|---|
| `local/src/sandbox-exec.ts` | **341 行**，零依赖 |
| `local/test/sandbox-exec.test.ts` | **21 条测试**（真的 spawn 进程，不是 mock） |
| `.loop/destroy-exec.cjs` | 破坏验证（8 条，支持 `edits[]` 多编辑） |

## ② ★★ 真 bug 1：先缓全量再截（违反 §13.2）

### 原实现

```ts
const collect = (chunk, chunks, bytesSoFar, limit) => {
  if (bytesSoFar >= limit) return { bytes: bytesSoFar, truncated: true };
  chunks.push(chunk);                    // ← 无条件 push 整个 chunk
  const next = bytesSoFar + chunk.length;
  if (next > limit) return { bytes: next, truncated: true };
  return { bytes: next, truncated: false };
};
```

**问题**：`limit` 只用来**标记**，不用来**丢弃**。
缓冲区照样完整增长，真正的截断靠最后 `truncate()` 兜住。

**这是"先缓全量再截"** —— 设计 §13.2 明确禁止：

> 输出流式截断 —— **不用缓全量再截**

**后果**：`cat 500MB-file` 会先把 500MB 读进内存。

### 修法

```ts
const room = limit - bytesSoFar;
if (chunk.length <= room) { chunks.push(chunk); ... }
chunks.push(chunk.subarray(0, room));    // 只保留装得下的部分
return { bytes: limit, truncated: true };
```

### 〔这个 bug 怎么被发现的〕

破坏验证 ⑥（"stderr 不截断"）**抓不到回归**。查为什么 →
发现 `collect` 的 limit 根本没生效，真正起作用的是最后的 `truncate`。
**两条保险，破坏一条另一条顶上** → 破坏抓不到 → 追问 → 找到真 bug。

**如果没做破坏验证，这个 bug 会一直藏着**，
直到有人 `cat` 一个大文件时 OOM。

## ③ ★★ 真 bug 2：killTree 失效时 Promise 永远挂住

### 原实现

只靠 `child.on('close')` 来 `finish()`。

**问题**：如果杀进程失败（taskkill 不可用 / 权限不足 / 进程脱离进程树），
子进程永远不死 → `close` 永不触发 → **Promise 永远不 resolve**。

**挂住的 Promise 比抛错更糟**：调用方既拿不到结果，也没有错误可处理。

### 修法：杀后兜底

```ts
const scheduleSettleAfterKill = () => {
  settleTimer = setTimeout(() => finish(null, null), 2000);
};
```

**★ 关键细节：兜底必须独立于 killTree。**

第一次我把它写在 `killTree` 内部 → 破坏验证删掉 `killTree()` 调用后
兜底也一起消失 → 仍然挂住。

正确做法：在**决定要杀的那一刻**（timer 回调 / onAbort）就安排兜底：

```ts
const timer = setTimeout(() => {
  timedOut = true;
  scheduleSettleAfterKill();   // ← 先安排
  killTree();                  // ← 再尝试杀
}, timeoutMs);
```

**原则：兜底的目的就是"杀不掉也别挂住"，所以它不能依赖"去杀"那段代码。**

## ④ ★ 一次严重的排查弯路（值得记）

破坏验证跑到第 ③④ 条时挂住，我手动杀了脚本。
**于是"最后的统一还原"没执行 → 坏代码留在了工作区。**

而我后来在那份**坏文件**上继续"加 settle fallback"——
所以 `killTree()` 一直缺失，超时路径永远不杀进程，我排查了很久。

### 怎么发现

用最小复现脚本（`diag-min.cjs`）分三步测：
A 立即退出 ✅ / B 慢但会退 ✅ / **C 超时 ❌ 挂住**
→ 缩小到超时路径，再读代码发现 `timer` 里 `killTree()` 不见了。

### 两个改进

**① 破坏脚本改成"每条破坏后立刻还原"（try/finally）**

```ts
try {
  fs.writeFileSync(SRC, broken);
  r = buildAndTest();
} finally {
  fs.writeFileSync(SRC, original);   // 无论如何都还原
}
```

**② 破坏验证失败时先怀疑自己** —— 用最小复现而不是继续猜。

## ⑤ ★★ 新加一条测试：内存被硬性限制

原来只断言"返回的字符串不超过上限" —— **那测不出内存问题**
（最后的 truncate 会把输出截到上限，"先缓全量"也能通过）。

新增测试：输出 **4 MB**，断言 **RSS 增长 < 32 MB**。

这条测试正是真 bug 1 的回归防线。

## ⑥ ★ 一个正面发现：输出截断有双层保险

```text
① collect() 里按 limit 丢弃（边读边截）
② 最后 truncate(buf, limit) 再截一次
```

**只破坏 ① 时 ② 仍生效** → 输出不超上限 → 断言照过。

这不是测试弱，是**实现有冗余保护**（好事）。
所以破坏 ⑥ 改成**同时打两层**，验证"20 KB / 8 KB"这个契约确实被守住。

## ⑦ 破坏验证：8 条全部抓到

| # | 破坏 | 抓到 |
|---|---|---|
| ① | 上限放宽到 1MB | 2 条 |
| ② | 截断不回退字符边界 | 1 条 |
| ③ | 超时不杀进程 | 1 条 |
| ④ | 超时不设 timedOut | 1 条 |
| ⑤ | 二进制检测失效 | 2 条 |
| ⑥ | 上限失效（打两层） | **2 条** |
| ⑦ | stderr 截断标记丢失 | 1 条 |
| ⑧ | abort 不标记不杀 | 1 条 |

**还原后编译成功、0 失败。**

## ⑧ 其他设计决策

| 决策 | 理由 |
|---|---|
| 用 `spawn` 不用 `exec` | `exec` 会缓全量到内存 —— 正是 §13.2 禁止的 |
| stdio 只开标准三句柄 | 不开额外管道（减少注入面） |
| 退出码**原样带出**，不改判 | 三路判定属于上层（§9.1） |
| taskkill `/T /F` 而非 `child.kill()` | 只杀直接子进程会留下孙进程 |
| 不用 Job Object 杀 | §21.3 实测嵌套下失效 |
| 截断按**字节**不按字符 | 上限是字节定的；按字符会把中文算成 1 字节 |

## ⑨ 验证

```text
local 测试        1,208 tests / 1,207 pass / 0 fail（+21）
verify-perm* 等   六脚本全绿（503 条断言）
破坏验证          8/8 抓到，还原干净
```

## ⑩ 下一步

§17 第 3 步：**权限五维判定**（§5.2 七步），验收 4、6、7、14。
它接第 1 步的 `SandboxPolicy` 与 `FileFence` 接口。
