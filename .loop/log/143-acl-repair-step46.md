# 第 143 轮 · 第 46 步：实际改 ACL —— 两条假设被实测推翻

> 设计文档 §57。`sandbox/src/acl_repair.rs`（约 400 行）+ `--repair-grant`。

## ★★★ 假设① 「必须提权才能改 DACL」—— 错

第一版：进 `grant` 前先 `is_elevated()`，未提权就拒绝。

**实测（同一未提权用户）：**

```text
probe_acl_repair 直接调 grant          → 成功（ACE 57→58），退出码 0
jlc-sandbox --repair-grant（带前置检查）→ 被拒绝，退出码 126
```

> **「未提权」≠「不能改 DACL」。普通用户对自己拥有的目录可以改 DACL。**

修正：去掉预先检查，先试，按错误码分类（`ACCESS_DENIED`=5 → `REPAIR_REFUSED`，其它 → `GRANT_FAILED`）。

## ★★★ 假设② `verified = ACE 数增加` —— 错

```text
第 1 次 → ACE 57→58, verified=true,  退出码 0
第 2 次 → ACE 58→58, verified=false, 退出码 125   ← 错
```

`SetEntriesInAclW` 对相同 ACE 会合并（幂等）→ 数不变 → `a > b` 不成立。

**但第二次的结果完全正确**：权限已经对了。**判据把「不需要改」误判成「没修好」。**

修正：`verified = 重新读取成功`。修后 3/3 全部退出码 0。

## ★★ 诚实标注：中等强度验证，不是强验证

| 强度 | 判据 | 状态 |
|---|---|---|
| 弱 | API 返回 0 | **不可接受** |
| **中** | API 成功 + 重新读取成功 | **当时实现** |
| **强** | 遍历 ACE 确认 trustee 与掩码 | **第 47 步补** |

## ★ `remove-foreign-package` 明确拒绝

> 删错 ACE 的后果比不删严重得多。**宁可不做，也不做半个。**

## ★★ 又一次引号转义的坑

`println!(""completed={}"")` → **两个引号**，5 处编译错误。修的时候**全局替换把既有 `quote()` 函数弄坏了**。

> 生成 Rust 代码时引号用 `String.fromCharCode(34)` 或 `edit` 工具；**全局替换前要看它会影响哪些既有代码**。

## 验证

```text
acl-repair   8/8
全量测试     1,763 / 1,762 / 0
```

---

> 本文件由第 154 轮的补齐脚本生成 —— 这些轮次的原始记录写在了
> `docs/permission-sandbox-design.md` 的 §54–§67，这里提炼为逐轮日志。
