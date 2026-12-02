"""
轮次决策的量化模型：从 AMI 标注估参数，再按代价函数解最优策略。

〔这一版要解决的问题〕
上一轮只给了统计量（中位 290ms、重叠 36%），然后跳到"目标 200-300ms"——
那是从数据到建议的跳跃，不是推导。

本脚本做三件事：
  1. 从语料估出模型的输入参数（拖尾静默分布 σ、停顿的两类分布、附和率 λ）
  2. 用闭式解算最优提前量 δ*、最优阈值 θ*、最小期望代价 C*
  3. 输出"如果要把代价降到 X，需要把 σ 或 L 压到多少"的反解

〔模型〕
用户在 T 时刻结束话轮，T 未知。我们把"最后一个词结束"当作观测点 t0，
则 ε = T - t0 是残余静默，用实测分布（近似正态，报告里给实测偏度）。
系统在 t0 之后 δ 秒提交，出声再晚 L 秒。
  重叠 O = max(0, δ - L - ε)      （早了：压到对方话上）
  空档 G = max(0, ε + L - δ)      （晚了：让对话出现空白）
代价 C = b·O + a·G，a=每分钟空档的代价，b=每毫秒重叠的代价。

对 C 求期望并对 δ 求导，得闭式解（见 docs/voice-turn-taking-model.md §3）。
"""

from __future__ import annotations

import json
import math
import re
import statistics
import sys
import zipfile
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from ami_measure import WORDS_RE, attr, local, parse_words  # noqa: E402

from xml.etree import ElementTree as ET

PAUSE_MIN = 0.05   # 小于 50ms 的间隙是标注抖动，不是停顿；--pause-min 可覆盖
PAUSE_MAX = 3.0    # 超过 3s 视为"话轮已自由"，不属于交接竞争


def norm_cdf(x: float) -> float:
    return 0.5 * (1 + math.erf(x / math.sqrt(2)))


def norm_pdf(x: float) -> float:
    return math.exp(-0.5 * x * x) / math.sqrt(2 * math.pi)


def norm_ppf(p: float) -> float:
    """标准正态分位数（二分法，够用）。"""
    lo, hi = -10.0, 10.0
    for _ in range(200):
        mid = (lo + hi) / 2
        if norm_cdf(mid) < p:
            lo = mid
        else:
            hi = mid
    return (lo + hi) / 2


def auc(pos: list[float], neg: list[float]) -> float:
    """P(pos > neg) + 0.5·P(相等)，用秩和算，O((n+m) log(n+m))。"""
    if not pos or not neg:
        return float("nan")
    all_v = sorted([(v, 1) for v in pos] + [(v, 0) for v in neg])
    rank = 0.0
    sum_pos = 0.0
    i = 0
    n = len(all_v)
    while i < n:
        j = i
        while j + 1 < n and all_v[j + 1][0] == all_v[i][0]:
            j += 1
        avg_rank = (i + j) / 2 + 1  # 1-based 平均秩
        for k in range(i, j + 1):
            if all_v[k][1] == 1:
                sum_pos += avg_rank
        i = j + 1
    n_pos, n_neg = len(pos), len(neg)
    return (sum_pos - n_pos * (n_pos + 1) / 2) / (n_pos * n_neg)


def sweep(zip_path: Path, pause_min: float = PAUSE_MIN):
    """遍历语料，收集：同说话人停顿 / 跨说话人停顿 / 附和率。"""
    groups: dict[str, list[tuple[str, str]]] = defaultdict(list)
    with zipfile.ZipFile(zip_path) as zf:
        for n in zf.namelist():
            m = WORDS_RE.match(n)
            if m:
                groups[m.group(1)].append((n, m.group(2)))

        intra: list[float] = []      # 同一说话人、下一词仍是他
        final: list[float] = []      # 跨说话人
        bck_events: list[float] = []  # 附和发生时刻的相对位置（占 turn 的进度）
        talk_seconds = 0.0
        n_meet = 0
        n_bck = 0

        for meet in sorted(groups):
            per_spk: dict[str, list[tuple[float, float]]] = {}
            for path, spk in groups[meet]:
                spans, _idx = parse_words(zf, path)
                per_spk[spk] = sorted((s, e) for s, e, is_v in spans if not is_v)
            if not per_spk:
                continue
            n_meet += 1

            stream = sorted(((s, e, spk) for spk, ws in per_spk.items() for s, e in ws))
            starts = [x[0] for x in stream]

            def others_active(t0: float, t1: float, me: str) -> bool:
                """(t0,t1) 期间是否有别人在说话。"""
                import bisect
                i = bisect.bisect_left(starts, t0) - 1
                i = max(0, i)
                while i < len(stream) and stream[i][0] < t1:
                    s, e, spk = stream[i]
                    if spk != me and e > t0:
                        return True
                    i += 1
                return False

            # ① 同说话人停顿：同一人相邻词之间，且**期间没有别人在说话**
            #    〔为什么必须加这个条件〕
            #    不加的话，A 说→B 说→A 再说，A 的词间间隙会把 B 的整段算成"停顿"，
            #    结果同人停顿中位数虚高到 1680ms，整个分布没有意义。
            for spk, words in per_spk.items():
                talk_seconds += sum(e - s for s, e in words)
                for (s1, e1), (s2, e2) in zip(words, words[1:]):
                    g = s2 - e1
                    if pause_min < g <= PAUSE_MAX and not others_active(e1, s2, spk):
                        intra.append(g)

            # ② 跨说话人停顿：全局按开始时间排序，相邻两个词属不同人
            for (s1, e1, spk1), (s2, e2, spk2) in zip(stream, stream[1:]):
                if spk1 == spk2:
                    continue
                g = s2 - e1
                if PAUSE_MIN < g <= PAUSE_MAX:
                    final.append(g)

        # ③ 附和：对话行为标注 ami_da_1
        import json as _json
        # 复用 ami_measure 的解析（需要索引）
        from ami_measure import BCK_ACT, parse_dialog_acts
        da_groups: dict[str, list[str]] = defaultdict(list)
        for n in zf.namelist():
            m = re.match(r"^dialogueActs/(.+)\.([A-Z])\.dialog-act\.xml$", n)
            if m:
                da_groups[m.group(1)].append(n)

        for meet, files in da_groups.items():
            idx: dict[str, tuple[float, float]] = {}
            for path, spk in groups.get(meet, []):
                _spans, index = parse_words(zf, path)
                idx.update(index)
            for path in files:
                for act, s, e in parse_dialog_acts(zf, path, idx):
                    if act == BCK_ACT:
                        n_bck += 1

        bck_per_min = 60 * n_bck / talk_seconds if talk_seconds else 0.0

    return {
        "meetings": n_meet,
        "talk_hours": round(talk_seconds / 3600, 2),
        "intra_pauses": intra,
        "final_pauses": final,
        "bck_count": n_bck,
        "bck_per_min": round(bck_per_min, 2),
    }


def summarize(xs: list[float]) -> dict:
    s = sorted(xs)
    n = len(s)
    mean = statistics.fmean(s)
    sd = statistics.pstdev(s)
    return {
        "n": n,
        "mean_ms": round(mean * 1000, 1),
        "sd_ms": round(sd * 1000, 1),
        "median_ms": round(statistics.median(s) * 1000, 1),
        "p90_ms": round(s[int(0.9 * (n - 1))] * 1000, 1),
        "p99_ms": round(s[int(0.99 * (n - 1))] * 1000, 1),
    }


def bayes_threshold(intra: list[float], final: list[float], a: float, b: float) -> dict:
    """
    给定代价比，求"只看停顿长度"的最优判据。

    两种方向都要试：
      · 规则 A：停顿 ≥ θ 判"交接"
      · 规则 B：停顿 ≤ θ 判"交接"（当两类分布反向时，这才是对的）
    代价 = a·漏判 + b·误判，a 是漏掉交接的代价，b 是误判成交接的代价。
    """
    bin_w = 0.05
    nb = int(PAUSE_MAX / bin_w) + 1
    hist_i = [1.0] * nb
    hist_f = [1.0] * nb
    for x in intra:
        hist_i[min(nb - 1, int(x / bin_w))] += 1
    for x in final:
        hist_f[min(nb - 1, int(x / bin_w))] += 1

    n_i, n_f = sum(hist_i), sum(hist_f)
    best = None
    for k in range(1, nb):
        for direction in ("ge", "le"):
            if direction == "ge":   # 停顿 >= θ 判交接
                fn = sum(hist_f[:k]) / n_f
                fp = sum(hist_i[k:]) / n_i
            else:                   # 停顿 <= θ 判交接
                fn = sum(hist_f[k:]) / n_f
                fp = sum(hist_i[:k]) / n_i
            cost = a * fn + b * fp
            if best is None or cost < best["cost"]:
                best = {"theta_ms": round((k + 0.5) * bin_w * 1000), "rule": direction,
                        "cost": cost, "fn": fn, "fp": fp}
    best["accuracy"] = round(1 - (best["fn"] * n_f + best["fp"] * n_i) / (n_f + n_i), 4)
    return best


def empirical_policy(final: list[float], L: float, a: float, b: float) -> dict:
    """
    不假设正态：直接取经验分位数。

    F(k*) = b/(a+b)  ⇒ k* = 样本在 b/(a+b) 处的分位数
    E[O]、E[G]、C* 都用样本直接算，避免"重尾被正态近似吃掉"。
    """
    s = sorted(final)
    q = s[min(len(s) - 1, int(round(b / (a + b) * (len(s) - 1))))]
    eo = sum(max(0.0, x - q) for x in s) / len(s)
    eg = sum(max(0.0, q - x) for x in s) / len(s)
    cost = b * eo + a * eg
    return {
        "k_star_ms": round(q * 1000, 1),
        "delta_ms": round((q - L) * 1000, 1),
        "E_overlap_ms": round(eo * 1000, 1),
        "E_gap_ms": round(eg * 1000, 1),
        "C_star_ms": round(cost * 1000, 1),
    }


def optimal_policy(mu: float, sigma: float, L: float, a: float, b: float) -> dict:
    """
    可听时点 k = δ + L（最后一个词结束之后多久出声）。
      最小化 E[C] = b·E[(ε-k)+] + a·E[(k-ε)+]
      dE/dk = -b(1-F(k)) + aF(k) = 0  →  F(k*) = b/(a+b)
      k* = μ + σ·z*,  z* = Φ⁻¹(b/(a+b))
      δ* = k* - L                     （提交时刻相对最后一个词结束的偏移）
      C* = (a+b)·σ·φ(z*)
    """
    p = b / (a + b)
    z = norm_ppf(p)
    k = mu + sigma * z
    delta = k - L
    eo = sigma * norm_pdf(z) - sigma * z * (1 - norm_cdf(z))
    eg = sigma * norm_pdf(z) + sigma * z * norm_cdf(z)
    c = (a + b) * sigma * norm_pdf(z)
    return {
        "z_star": round(z, 3),
        "k_star_ms": round(k * 1000, 1),
        "delta_ms": round(delta * 1000, 1),
        "predictive": delta < 0,          # 必须早于"最后一个词结束"开口 → 只能靠预测
        "E_overlap_ms": round(eo * 1000, 1),
        "E_gap_ms": round(eg * 1000, 1),
        "C_star_ms": round(c * 1000, 1),
    }


def main() -> int:
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--zip", default="data/ami_public_manual_1.6.2.zip")
    ap.add_argument("--pause-min", type=float, default=PAUSE_MIN)
    ap.add_argument("--out", default="data")
    args = ap.parse_args()

    ap_zip = Path(args.zip)
    if not ap_zip.exists():
        print("缺少语料包", file=sys.stderr)
        return 2

    raw = sweep(ap_zip, args.pause_min)
    intra, final = raw["intra_pauses"], raw["final_pauses"]

    # 拖尾静默 = 跨说话人停顿（这是"最后一个词结束到对方开口"的实测分布）
    sig = summarize(final)
    # 用标准差作为 σ；用均值做偏置校正（模型假设 ε~N(μ,σ²)）
    sigma = sig["sd_ms"] / 1000
    mu = sig["mean_ms"] / 1000

    base = len(final) / (len(final) + len(intra))
    a_auc = auc(final, intra)

    out = {
        "corpus": {"meetings": raw["meetings"], "talk_hours": raw["talk_hours"],
                   "bck_per_min": raw["bck_per_min"]},
        "pause_min_ms": round(args.pause_min * 1000, 1),
        "pause_distributions": {
            "intra_same_speaker": summarize(intra),
            "cross_speaker": sig,
            "base_rate_cross": round(base, 4),
            "AUC_pause_only": round(a_auc, 4),
        },
        "thresholds": {},
        "policies": {},
    }

    for a, b, name in [(1, 1, "1:1"), (1, 2, "1:2"), (1, 4, "1:4")]:
        out["thresholds"][name] = bayes_threshold(intra, final, a, b)
        out["policies"][f"{name}_empirical"] = empirical_policy(final, 0.0, a, b)
        for L in (0.0, 0.1, 0.2, 0.3):
            out["policies"][f"{name}@L{int(L*1000)}"] = optimal_policy(mu, sigma, L, a, b)

    # ── 反解：要把代价压到目标值，需要多大的预测精度 ──
    # E[O] = σφ(z*) - σz*(1-Φ(z*))，在对称代价下退化为 σφ(0) = 0.3989σ
    z1 = norm_ppf(0.5)
    phi_z = norm_pdf(z1)
    k_human = 0.290  # ami_measure 实测：跨说话人 FTO 中位 290ms
    out["derived"] = {
        "k_human_median_ms": round(k_human * 1000, 1),
        "mu_measured_ms": round(mu * 1000, 1),
        "k_star_1to1_empirical_ms": out["policies"]["1:1_empirical"]["k_star_ms"],
        "required_anticipation_ms": round((out["policies"]["1:1_empirical"]["k_star_ms"] / 1000 - k_human) * 1000, 1),
        "note_anticipation": "k*(无信息最优) − k_human：人类做到 290ms，"
                            "而只有词尾信息时最优是 k*，差值就是预测器必须提前的量",
        "sigma_for_overlap": {
            f"{int(t*1000)}ms": round(t / phi_z * 1000, 1) for t in (0.05, 0.1, 0.2, 0.3)
        },
        "note_sigma": "给定 E[O] 目标，σ 上限 = 目标/φ(0)，对称代价下",
        "cost_scales_with_sigma": "C* ∝ σ；σ 减半，期望代价减半",
    }

    out_dir = Path(args.out); out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "model_params.json").write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"语料: {raw['meetings']} 场 / {raw['talk_hours']}h   附和 {raw['bck_per_min']}/min")
    print(f"同人停顿 n={len(intra)} 中位 {summarize(intra)['median_ms']}ms")
    print(f"跨人停顿 n={len(final)} 中位 {sig['median_ms']}ms sd={sig['sd_ms']}ms 均值 {sig['mean_ms']}ms")
    print(f"只看停顿的 AUC = {a_auc:.3f}   基率 = {base:.3f}")
    print()
    for name, th in out["thresholds"].items():
        print(f"[{name}] 规则 停顿{'>=' if th['rule']=='ge' else '<='}{th['theta_ms']}ms 判交接  "
              f"漏 {th['fn']*100:.1f}% 误 {th['fp']*100:.1f}% acc={th['accuracy']*100:.1f}%")
    print()
    for k, v in out["policies"].items():
        if "z_star" in v:
            print(f"[{k}] 正态解 z*={v['z_star']} k*={v['k_star_ms']}ms δ*={v['delta_ms']}ms "
                  f"E[O]={v['E_overlap_ms']} E[G]={v['E_gap_ms']} C*={v['C_star_ms']}")
        else:
            print(f"[{k}] 经验解 k*={v['k_star_ms']}ms δ*={v['delta_ms']}ms "
                  f"E[O]={v['E_overlap_ms']} E[G]={v['E_gap_ms']} C*={v['C_star_ms']}")
    d = out["derived"]
    print()
    print(f"人类中位 k = {d['k_human_median_ms']}ms；无信息最优 k*(经验) = {d['k_star_1to1_empirical_ms']}ms"
          f"（正态近似 {d['mu_measured_ms']}ms）")
    print(f"→ 预测器必须提前 {d['required_anticipation_ms']}ms")
    for tgt, sg in d["sigma_for_overlap"].items():
        print(f"   E[O] ≤ {tgt} 需要 σ ≤ {sg}ms")
    print(f"\n→ {out_dir / 'model_params.json'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
