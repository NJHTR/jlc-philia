// ★★★★★ 破坏验证的共享配置（第 97 项）。
//
// 〔★★★★★ 为什么需要这个文件〕
// 实测发现：`cargo test --release` 时 rustc 会在**改动源码后**频繁 ICE
// （`STATUS_ACCESS_VIOLATION` / internal compiler error）：
//   · 不改源码，连续 6 次 -> ICE **0/6**
//   · 每轮改一行注释，连续 6 次 -> ICE **2/6**（另一组实验 3/4）
// 根因是 `Cargo.toml` 的 `[profile.release]` 有 `lto = true` + `codegen-units = 1`。
//
// 破坏脚本**每个场景都改源码** -> 约 1/3 ~ 3/4 的场景运行无效 ->
// **结论不可信**。
//
// 〔★★★★ 五种方案的实测对比（每组 4 轮）〕
//   baseline (release + LTO)   ICE=3/4
//   CARGO_INCREMENTAL=0        ICE=1/4
//   --test-threads=1           ICE=2/4
//   两者结合                    ICE=1/4
//   **dev profile（无 LTO）    ICE=0/4**   ← 最佳
//   进一步验证：dev profile 跑 8 轮 -> **8/8 ok, ICE=0**。
//
// **-> 所有破坏验证必须用 dev profile + CARGO_INCREMENTAL=0。**

const { spawnSync } = require('child_process');

/// ★★★★★ 跑 `cargo test` 的标准参数（dev profile + 不用增量编译）。
///
/// 〔★★★★ 注意 **没有** `--release`〕这是本模块存在的**唯一理由**。
/// 〔★★★ `CARGO_INCREMENTAL=0` 进一步降低 ICE 概率（实测 3/4 -> 1/4）。〕
function cargoTestArgs(filter) {
  const args = ["test", "--lib"];
  if (filter) args.push(filter);
  return args;
}

/// ★★★★★ 标准环境变量。
function cargoTestEnv() {
  return { ...process.env, CARGO_INCREMENTAL: "0" };
}

/// ★★★★★ 判定一次 cargo 运行的**失败类型**。
///
/// 〔★★★★★ 关键区分（第 96 项）〕
/// · `test_fail`     —— 测试失败 -> **这是「破坏被抓到」**
/// · `crashed`       —— 进程崩溃 -> 也算「被抓到」（测试跑不了）
/// · `compile_error` —— **不算「被抓到」**！它是「代码编不过」，语义不同
/// · `ice`           —— rustc 内部崩溃 -> **这次运行无效**，必须重试
/// · `pass`          —— 全部通过
///
/// 〔★★★ 为什么 `compile_error` 不算捕获〕
/// 破坏场景故意改坏代码会导致编译失败 -> 但那**不证明测试有效**，
/// 只证明代码坏了。更危险的是 `compile_error` 会**偶发**（ICE 引起）->
/// 若算作捕获 -> **会掩盖真实的测试缺口**（假 PASS）。
function classifyRun(result) {
  const out = (result.stdout || "") + (result.stderr || "");

  /* ★ 先判 ICE（最优先：这次运行无效） */
  if (/STATUS_ACCESS_VIOLATION/.test(out) || /internal compiler error/i.test(out)) {
    return { kind: "ice", passed: 0, failed: 0, names: [] };
  }

  /* ★ 收集测试结果 */
  let passed = 0, failed = 0, found = false;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    found = true;
    passed += Number(m[2]);
    failed += Number(m[3]);
  }

  const names = out.split("\n")
    .filter((l) => /^test .* \.\.\. FAILED/.test(l.trim()))
    .map((l) => l.trim().replace(/^test /, "").replace(/ \.\.\. FAILED$/, ""));

  /* ★ 真实编译错误（有 `error[E####]:`） */
  const realCompileError = /error\[E\d+\]:/.test(out);
  if (realCompileError && !found) {
    return { kind: "compile_error", passed: 0, failed: 0, names: [], realCompileError: true };
  }

  if (!found) return { kind: "crashed", passed: 0, failed: 0, names: [] };
  return { kind: failed === 0 ? "pass" : "test_fail", passed, failed, names };
}

/// ★★★★★ 跑一次 cargo test（**带 ICE 重试**）。
///
/// 〔★★★★ 为什么重试〕ICE 是**非确定性**的 -> 同一次破坏重跑可能成功。
/// 〔★★★ 但只对 `ice` 重试 —— `compile_error`（真实）不重试（它是确定性的）。〕
function runCargoTest(cwd, filter, maxIceRetries) {
  const retries = maxIceRetries === undefined ? 3 : maxIceRetries;
  let last = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const r = spawnSync("cargo", cargoTestArgs(filter), {
      cwd, encoding: "utf8", timeout: 900000, killSignal: "SIGKILL",
      env: cargoTestEnv(),
    });
    last = classifyRun(r);
    if (last.kind !== "ice") return last;
    if (attempt < retries) {
      console.log("    [ice-retry] attempt " + (attempt + 1) + " hit ICE -> retry");
    }
  }
  return last;
}

/// ★★★★★ 一次「破坏是否被抓到」的判定。
///
/// 〔★★★★★ `compile_error` 不算捕获 —— 这是第 96 项修的核心判据。〕
function isCaught(run) {
  return run.kind === "test_fail" || run.kind === "crashed";
}

module.exports = {
  cargoTestArgs,
  cargoTestEnv,
  classifyRun,
  runCargoTest,
  isCaught,
};
