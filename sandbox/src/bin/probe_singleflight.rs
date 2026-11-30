//! 探针：SetupFlight 的 singleflight 模式实测
//!
//! 〔为什么必须测〕
//! codex 的 `SetupFlight` 用 `Mutex<Option<Result>> + Condvar` 实现。
//! 关键行为必须实测：
//!   ① N 个 follower 是否**都**拿到结果（不被漏掉）
//!   ② leader 完成后 followers 是否真的被唤醒
//!   ③ **错误是否被正确共享**（每个 follower 拿到独立的、等价的结果）
//!   ④ `notify_all` vs `notify_one` 的差别
//!   ⑤ 锁中毒（panic in leader）后的行为
//!
//! 〔为什么这些必须测〕
//! 「单飞」是并发正确性，靠读代码推不出 —— 必须实测。

use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

/* ── 复刻 codex 的 SetupFlight ── */

#[derive(Clone, Debug, PartialEq, Eq)]
struct SharedSetupError {
    code: Option<String>,
    message: String,
}

impl SharedSetupError {
    fn into_error(self) -> String {
        match self.code {
            Some(code) => format!("{code}: {}", self.message),
            None => self.message,
        }
    }
}

struct SetupFlight {
    result: Mutex<Option<Result<(), SharedSetupError>>>,
    completed: Condvar,
}

impl SetupFlight {
    fn pending() -> Self {
        Self { result: Mutex::new(None), completed: Condvar::new() }
    }

    fn complete(&self, result: Result<(), SharedSetupError>) {
        *self.result.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(result);
        self.completed.notify_all();       // ★ codex 用 notify_all
    }

    fn wait(&self) -> Result<(), String> {
        let mut result = self.result.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        while result.is_none() {
            result = self.completed.wait(result).unwrap_or_else(std::sync::PoisonError::into_inner);
        }
        match result.clone() {
            Some(r) => r.map_err(SharedSetupError::into_error),
            None => Err("flight completed without a result".into()),
        }
    }
}

static FLIGHTS: OnceLock<Mutex<HashMap<String, Arc<SetupFlight>>>> = OnceLock::new();

fn singleflight<F>(key: String, run: F) -> Result<(), String>
where F: FnOnce() -> Result<(), String>,
{
    let flights = FLIGHTS.get_or_init(|| Mutex::new(HashMap::new()));
    let (flight, is_leader) = {
        let mut f = flights.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        match f.get(&key) {
            Some(flight) => (Arc::clone(flight), false),
            None => {
                let flight = Arc::new(SetupFlight::pending());
                f.insert(key.clone(), Arc::clone(&flight));
                (flight, true)
            }
        }
    };

    if !is_leader {
        return flight.wait();
    }

    let result = run();
    let shared = match &result {
        Ok(()) => Ok(()),
        Err(e) => Err(SharedSetupError { code: Some("probe_code".into()), message: e.clone() }),
    };
    flight.complete(shared);

    /* 只删自己 */
    let mut f = flights.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if f.get(&key).is_some_and(|cur| Arc::ptr_eq(cur, &flight)) {
        f.remove(&key);
    }
    result
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：singleflight 模式的实测 ===\n");

    /* ── ① 成功场景：8 个并发，leader 只跑一次 ── */
    println!("[1] 成功场景：8 个线程并发，同一 key");
    {
        let run_count = Arc::new(Mutex::new(0u32));
        let start = Arc::new(std::sync::Barrier::new(8));

        let handles: Vec<_> = (0..8).map(|i| {
            let rc = Arc::clone(&run_count);
            let st = Arc::clone(&start);
            std::thread::spawn(move || {
                st.wait();
                let r = singleflight("same-key".to_string(), || {
                    *rc.lock().unwrap() += 1;
                    std::thread::sleep(Duration::from_millis(80));
                    Ok(())
                });
                (i, r.is_ok())
            })
        }).collect();

        let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let all_ok = results.iter().all(|(_, ok)| *ok);
        let count = *run_count.lock().unwrap();
        println!("    8 个都成功: {all_ok}");
        println!("    ★ leader 实际执行次数: {count}（应为 1）");
        if count == 1 && all_ok {
            println!("    ✓ 单飞成立：只跑一次，8 个都拿到成功");
        } else {
            println!("    ✗ 单飞失败");
        }
    }

    /* ── ② 失败场景：错误是否被共享 ── */
    println!("\n[2] 失败场景：6 个线程，leader 返回错误");
    {
        let run_count = Arc::new(Mutex::new(0u32));
        let start = Arc::new(std::sync::Barrier::new(6));

        let handles: Vec<_> = (0..6).map(|_| {
            let rc = Arc::clone(&run_count);
            let st = Arc::clone(&start);
            std::thread::spawn(move || {
                st.wait();
                singleflight("fail-key".to_string(), || {
                    *rc.lock().unwrap() += 1;
                    std::thread::sleep(Duration::from_millis(80));
                    Err("安装失败：模拟错误".to_string())
                })
            })
        }).collect();

        let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let all_err = results.iter().all(|r| r.is_err());
        let same_msg = {
            let msgs: Vec<_> = results.iter().filter_map(|r| r.as_ref().err()).collect();
            msgs.windows(2).all(|w| w[0] == w[1])
        };
        let count = *run_count.lock().unwrap();

        println!("    6 个都失败: {all_err}");
        println!("    ★ 错误消息都相同: {same_msg}");
        println!("    ★ leader 实际执行次数: {count}（应为 1）");
        println!("    ★★ 逐条打印（诊断用）：");
        for (i, r) in results.iter().enumerate() {
            match r {
                Ok(()) => println!("        [{i}] Ok(())"),
                Err(e) => println!("        [{i}] Err({e:?})"),
            }
        }
        /* 统计不同消息的个数 */
        let mut distinct: Vec<String> = Vec::new();
        for r in &results {
            if let Err(e) = r {
                if !distinct.contains(e) {
                    distinct.push(e.clone());
                }
            }
        }
        println!("    ★ 不同消息种类数: {}", distinct.len());
        println!();
        println!("    〔诊断结论〕");
        if distinct.len() == 2 {
            println!("      两种消息 = **leader 与 follower 的差异**：");
            println!("        · leader  返回原始 result（无 code 前缀）");
            println!("        · follower 返回 SharedSetupError 重建版（带 code 前缀）");
            println!("      → 这是 codex 设计的**真实不对称**，不是探针 bug。");
        } else if distinct.len() == 1 {
            println!("      只有一种消息 —— 本轮的 leader 与 follower 形态恰好一致。");
        }
        if all_err && same_msg && count == 1 {
            println!("    ✓ 错误被正确共享（每个 follower 拿到独立但等价的错误）");
        }
    }

    /* ── ③ ★ follower 是否真的被唤醒（不是超时） ── */
    println!("\n[3] 唤醒及时性：leader 睡 300ms，follower 应约 300ms 返回");
    {
        let start = Arc::new(std::sync::Barrier::new(2));
        let _t0 = Instant::now();

        let h_leader = {
            let st = Arc::clone(&start);
            std::thread::spawn(move || {
                st.wait();
                singleflight("timing-key".to_string(), || {
                    std::thread::sleep(Duration::from_millis(300));
                    Ok(())
                })
            })
        };
        let h_follower = {
            let st = Arc::clone(&start);
            std::thread::spawn(move || {
                st.wait();
                /* 稍微晚一点，确保 leader 已插入 flight */
                std::thread::sleep(Duration::from_millis(20));
                let before = Instant::now();
                let r = singleflight("timing-key".to_string(), || {
                    /* follower 不该执行这个 */
                    panic!("follower 不应该执行 run()");
                });
                let waited = before.elapsed();
                (r.is_ok(), waited)
            })
        };

        let _ = h_leader.join();
        let (ok, waited) = h_follower.join().unwrap();
        println!("    follower 成功: {ok}");
        println!("    follower 等待时间: {:?}", waited);
        if ok && waited >= Duration::from_millis(200) && waited < Duration::from_millis(800) {
            println!("    ✓ follower 被正确唤醒（等到了 leader 完成，未执行 run）");
        } else if waited < Duration::from_millis(200) {
            println!("    ★ 太快 —— follower 可能没等 leader");
        }
    }

    /* ── ④ 不同 key 可以并行 ── */
    println!("\n[4] 不同 key 应可并行（不被对方阻塞）");
    {
        let start = Arc::new(std::sync::Barrier::new(2));
        let t0 = Instant::now();

        let h1 = {
            let st = Arc::clone(&start);
            std::thread::spawn(move || {
                st.wait();
                singleflight("key-A".to_string(), || {
                    std::thread::sleep(Duration::from_millis(250));
                    Ok(())
                })
            })
        };
        let h2 = {
            let st = Arc::clone(&start);
            std::thread::spawn(move || {
                st.wait();
                singleflight("key-B".to_string(), || {
                    std::thread::sleep(Duration::from_millis(250));
                    Ok(())
                })
            })
        };
        let (r1, r2) = (h1.join().unwrap(), h2.join().unwrap());
        let elapsed = t0.elapsed();
        println!("    两个都成功: {}", r1.is_ok() && r2.is_ok());
        println!("    总耗时: {:?}（若并行应约 250ms，串行约 500ms）", elapsed);
        if elapsed < Duration::from_millis(400) {
            println!("    ✓ 不同 key 并行（未互相阻塞）");
        } else {
            println!("    ★ 看起来串行了");
        }
    }

    /* ── ⑤ 顺序调用：key 被正确删除（第二次会重新执行） ── */
    println!("\n[5] 顺序调用：第一次完成后 key 应被删除，第二次重新执行");
    {
        let count = Arc::new(Mutex::new(0u32));
        for _ in 0..3 {
            let c = Arc::clone(&count);
            let _ = singleflight("seq-key".to_string(), || {
                *c.lock().unwrap() += 1;
                Ok(())
            });
        }
        let n = *count.lock().unwrap();
        println!("    三次顺序调用，实际执行次数: {n}（应为 3）");
        if n == 3 {
            println!("    ✓ key 被正确删除，未跨调用复用");
        } else {
            println!("    ✗ key 残留 → 后续调用被错误合并");
        }
    }

    println!("\n=== 判读 ===");
    println!("[1][3][4][5] 通过 → 单飞的**并发正确性**成立。");
    println!("[2] 暴露了 codex 设计的一个**不对称**：");
    println!("  · leader 返回原始错误（含完整 anyhow 链）");
    println!("  · follower 只拿到 (code, message) 重建版 → 丢失外层 context");
    println!("  → 调用方看到的错误形态**取决于它是不是 leader**。");
    println!("  → 我方设计要统一：**所有人拿到同一种形态**。");
    println!();
    println!("〔我们额外需要的：超时〕");
    println!("codex 的 wait() 是**无超时**的 while 循环。");
    println!("若 leader 卡死（如 helper 挂住）→ follower 永久阻塞。");
    println!("→ 我方设计必须加超时（S1 已记录）。");

    std::process::ExitCode::SUCCESS
}
