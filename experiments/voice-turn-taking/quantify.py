"""
四元组 A / Y / O / W 的操作化：每个量都必须能从信号算出来，且带拟合出的系数。

〔这一版要交付什么〕
不是"句法闭合、末音节延长"这种词，而是：
  A：logit P(交接) = β0 + Σ βi·xi       系数由 AMI 词级特征拟合，报 AUC 与校准
  Y：P(交接 | 标记) / 基率              每个让出标记的实测提升倍数
  O：P(1 秒内有人接 | 问句) vs 陈述句     实测反应率与起音时延
  W：P(插话 | 话轮开始) 的按人分布        实测均值/方差/与话量占比的相关

〔为什么 A 要换特征〕
上一版已证明"只看停顿时长"的 AUC 只有 0.141（近乎无用）。
这里换成"词身份 + 时长 + 句法位置 + 标点"看能推到多少：
推得动 → A 可由信号算；推不动 → 必须上声学（F0/能量），那是另一个结论。
"""

from __future__ import annotations

import bisect
import json
import math
import random
import statistics
import sys
import zipfile
from collections import defaultdict
from pathlib import Path
from xml.etree import ElementTree as ET

sys.path.insert(0, str(Path(__file__).parent))
from ami_measure import WORDS_RE, attr, local  # noqa: E402
from model import auc  # noqa: E402

FUNC_WORDS = {
    "the", "a", "an", "and", "or", "but", "so", "because", "if", "when", "while",
    "that", "which", "who", "whom", "whose", "where", "why", "how", "what",
    "to", "of", "in", "on", "at", "for", "with", "from", "by", "about", "as",
    "is", "am", "are", "was", "were", "be", "been", "being",
    "do", "does", "did", "have", "has", "had",
    "will", "would", "can", "could", "shall", "should", "may", "might", "must",
    "not", "no", "yes", "yeah", "okay", "ok", "right",
    "i", "you", "he", "she", "it", "we", "they", "me", "him", "her", "us", "them",
    "my", "your", "his", "its", "our", "their", "this", "these", "those", "there",
}
CONT_MARKERS = {
    "and", "or", "but", "so", "because", "if", "when", "that", "which", "to",
    "of", "in", "on", "at", "for", "with", "the", "a", "an", "as", "than",
}
YIELD_WORDS = {"okay", "ok", "right", "yeah", "yes", "huh", "alright", "fine"}
# 填充词：转写里就是独立的词，ASR 能给出 —— 这是"填充停顿"的文本等价物
FILLERS = {"uh", "um", "er", "erm", "ah", "eh", "hmm", "mm", "uh-huh", "mhm", "uhhuh"}

FEATURES = ["intercept", "gap_before_s", "dur_ratio", "is_func_word",
            "is_cont_marker", "log1p_run_len", "ends_with_question", "filler_last3"]


def parse_words_text(zf: zipfile.ZipFile, path: str):
    root = ET.fromstring(zf.read(path))
    toks = []
    last_end = 0.0
    for elem in root:
        if local(elem.tag) != "w":
            continue
        raw_s = attr(elem, "starttime")
        raw_e = attr(elem, "endtime")
        if raw_s is None:
            raw_s = str(last_end)
        if raw_e is None:
            raw_e = raw_s
        try:
            s, e = float(raw_s), float(raw_e)
        except ValueError:
            continue
        if e < s:
            s, e = e, s
        last_end = max(last_end, e)
        toks.append((s, e, (elem.text or "").strip(), attr(elem, "punc") == "true"))
    return toks


def solve_linear(A: list[list[float]], b: list[float]) -> list[float]:
    m = len(A)
    M = [A[i][:] + [b[i]] for i in range(m)]
    for c in range(m):
        p = max(range(c, m), key=lambda r: abs(M[r][c]))
        if abs(M[p][c]) < 1e-12:
            continue
        M[c], M[p] = M[p], M[c]
        piv = M[c][c]
        M[c] = [v / piv for v in M[c]]
        for r in range(m):
            if r != c and M[r][c] != 0.0:
                f = M[r][c]
                M[r] = [v - f * M[c][k] for k, v in enumerate(M[r])]
    return [M[i][m] for i in range(m)]


def fit_logistic(X, y, l2=1e-3, iters=10):
    """IRLS + L2，纯 Python。矩阵只有 7×7。"""
    n, d = len(X), len(X[0])
    beta = [0.0] * d
    for _ in range(iters):
        XtWX = [[0.0] * d for _ in range(d)]
        Xtr = [0.0] * d
        for i in range(n):
            xi = X[i]
            z = 0.0
            for b, v in zip(beta, xi):
                z += b * v
            z = max(-30.0, min(30.0, z))
            p = 1.0 / (1.0 + math.exp(-z))
            w = p * (1 - p) + 1e-9
            r = y[i] - p
            for a in range(d):
                xa = xi[a]
                if xa == 0.0:
                    continue
                Xtr[a] += xa * r
                wa = w * xa
                row = XtWX[a]
                for b2 in range(d):
                    row[b2] += wa * xi[b2]
        for a in range(1, d):
            XtWX[a][a] += l2 * n
        delta = solve_linear(XtWX, Xtr)
        beta = [b + dv for b, dv in zip(beta, delta)]
        if max(abs(v) for v in delta) < 1e-6:
            break
    return beta


def main() -> int:
    zip_path = Path("data/ami_public_manual_1.6.2.zip")
    if not zip_path.exists():
        print("缺少语料包", file=sys.stderr)
        return 2

    groups = defaultdict(list)
    with zipfile.ZipFile(zip_path) as zf:
        for n in zf.namelist():
            m = WORDS_RE.match(n)
            if m:
                groups[m.group(1)].append((n, m.group(2)))

        X, y = [], []
        yield_hit = defaultdict(int)
        yield_tot = defaultdict(int)
        cand_n = 0
        cand_hit = 0
        q_n = {"question": 0, "statement": 0}
        q_hit = {"question": 0, "statement": 0}
        q_lat = {"question": [], "statement": []}
        spk_turns = defaultdict(int)
        spk_barge = defaultdict(int)
        spk_talk = defaultdict(float)

        for meet in sorted(groups):
            per_spk = {}
            for path, spk in groups[meet]:
                per_spk[spk] = sorted(parse_words_text(zf, path))
            words = {s: [t for t in ts if not t[3]] for s, ts in per_spk.items()}
            if sum(len(v) for v in words.values()) < 50:
                continue

            pos_map = {s: {id(t): i for i, t in enumerate(ts)} for s, ts in per_spk.items()}
            stream = sorted(((t[0], t[1], s, i) for s, ts in words.items() for i, t in enumerate(ts)))
            starts = [x[0] for x in stream]
            med_dur = {s: (statistics.median(max(0.01, t[1] - t[0]) for t in ts) or 0.05)
                       for s, ts in words.items() if ts}

            # ── A / Y / O ──
            for idx, (s0, e0, spk, wi) in enumerate(stream):
                ts = words[spk]
                w = ts[wi]
                full = per_spk[spk]
                p = pos_map[spk][id(w)]
                nxt = full[p + 1] if p + 1 < len(full) else None
                is_q = bool(nxt and nxt[3] and "?" in nxt[2])

                nxt_same = ts[wi + 1] if wi + 1 < len(ts) else None
                nxt_o = None
                for j in range(idx + 1, len(stream)):
                    if stream[j][2] != spk:
                        off = stream[j][0] - e0
                        nxt_o = (stream[j][0], off) if -0.001 <= off <= 3.0 else None
                        break
                if nxt_o is None:
                    continue
                handoff = 1 if (nxt_same is None or nxt_o[0] < nxt_same[0]) else 0

                prev_same = ts[wi - 1] if wi > 0 else None
                gap_before = min(1.5, max(0.0, w[0] - prev_same[1])) if prev_same else 1.5
                dur = max(0.01, e0 - s0)
                text = w[2].lower().strip(".,?!\"'")
                filler_last3 = 0.0
                for back in range(1, 4):
                    if wi - back < 0:
                        break
                    if ts[wi - back][2].lower().strip(".,?!") in FILLERS:
                        filler_last3 = 1.0
                        break
                run = 0
                j = wi - 1
                while j >= 0 and (ts[j + 1][0] - ts[j][1]) <= 0.3:
                    run += 1
                    j -= 1

                X.append([
                    1.0,
                    gap_before,
                    min(5.0, dur / med_dur.get(spk, 0.05)),
                    1.0 if text in FUNC_WORDS else 0.0,
                    1.0 if text in CONT_MARKERS else 0.0,
                    math.log1p(run),
                    1.0 if is_q else 0.0,
                    filler_last3,
                ])
                y.append(handoff)

                # Y / O 只在"候选轮次终点"上统计：本词之后本说话人停了 >0.3s
                is_candidate = nxt_same is None or (nxt_same[0] - e0 > 0.3)
                if is_candidate:
                    cand_n += 1
                    if handoff and nxt_o[1] <= 1.0:
                        cand_hit += 1
                    off = nxt_o[1]
                    key = "question" if is_q else "statement"
                    q_n[key] += 1
                    if handoff:
                        q_lat[key].append(off)
                    if handoff and off <= 1.0:
                        q_hit[key] += 1
                    marker = "question" if is_q else (text if text in YIELD_WORDS else "none")
                    yield_tot[marker] += 1
                    if handoff and off <= 1.0:
                        yield_hit[marker] += 1

            # ── W：按人的插话率 ──
            for spk, ts in words.items():
                if len(ts) < 40:
                    continue
                who = f"{meet}:{spk}"
                spk_talk[who] += sum(max(0.0, t[1] - t[0]) for t in ts)
                for i, t in enumerate(ts):
                    is_start = i == 0 or (t[0] - ts[i - 1][1] > 0.3)
                    if not is_start:
                        continue
                    spk_turns[who] += 1
                    k = bisect.bisect_left(starts, t[0]) - 1
                    if k >= 0:
                        s1, e1, spk1, _ = stream[k]
                        if spk1 != spk and e1 > t[0] + 0.2:
                            spk_barge[who] += 1

        # 拟合（降采样，保证 30 秒内跑完）
        if len(X) > 60000:
            rnd = random.Random(7)
            idxs = rnd.sample(range(len(X)), 60000)
            Xs = [X[i] for i in idxs]
            ys = [y[i] for i in idxs]
        else:
            Xs, ys = X, y

        beta = fit_logistic(Xs, ys)
        scores = [1 / (1 + math.exp(-max(-30, min(30, sum(b * v for b, v in zip(beta, xi)))))) for xi in Xs]
        pos = [s for s, t in zip(scores, ys) if t == 1]
        neg = [s for s, t in zip(scores, ys) if t == 0]
        a_auc = auc(pos, neg)

        order = sorted(range(len(Xs)), key=lambda i: scores[i])
        calib = []
        for k in range(10):
            seg = order[k * len(order) // 10:(k + 1) * len(order) // 10]
            if seg:
                calib.append({"decile": k + 1,
                              "pred": round(sum(scores[i] for i in seg) / len(seg), 3),
                              "obs": round(sum(ys[i] for i in seg) / len(seg), 3)})

        base_all = sum(ys) / len(ys)
        out = {
            "n_samples": len(ys),
            "n_all": len(y),
            "base_rate": round(base_all, 4),
            "A": {
                "features": FEATURES,
                "beta": [round(b, 4) for b in beta],
                "odds_ratio": [round(math.exp(b), 3) for b in beta],
                "auc_train": round(a_auc, 4),
                "calibration": calib,
            },
            "candidate_base_rate_1s": round(cand_hit / cand_n, 4) if cand_n else None,
            "Y": {m: {"n": yield_tot[m], "hit": yield_hit[m],
                      "rate_1s": round(yield_hit[m] / yield_tot[m], 4) if yield_tot[m] else None,
                      "lift": round((yield_hit[m] / yield_tot[m]) / (cand_hit / cand_n), 3)
                              if yield_tot[m] and cand_n else None}
                  for m in sorted(yield_tot, key=lambda k: -yield_tot[k])[:8]},
            "O": {k: {"n": q_n[k], "hit_1s": q_hit[k],
                      "rate_1s": round(q_hit[k] / q_n[k], 4) if q_n[k] else None,
                      "median_onset_ms": round(statistics.median(q_lat[k]) * 1000, 1) if q_lat[k] else None}
                  for k in ("question", "statement")},
        }

        # W：分布 + 与话量占比的相关
        total_talk = sum(spk_talk.values()) or 1.0
        rows = []
        for spk in spk_turns:
            if spk_turns[spk] < 40:
                continue
            rows.append({
                "turns": spk_turns[spk],
                "barge": spk_barge[spk],
                "rate": spk_barge[spk] / spk_turns[spk],
                "talk_share": spk_talk[spk] / total_talk,
            })
        if rows:
            rates = [r["rate"] for r in rows]
            shares = [r["talk_share"] for r in rows]
            mr, ms = statistics.fmean(rates), statistics.fmean(shares)
            num = sum((a - mr) * (b - ms) for a, b in zip(rates, shares))
            den = math.sqrt(sum((a - mr) ** 2 for a in rates) * sum((b - ms) ** 2 for b in shares)) or 1.0
            out["W"] = {
                "speakers": len(rows),
                "barge_rate_mean": round(mr, 4),
                "barge_rate_sd": round(statistics.pstdev(rates), 4),
                "barge_rate_min": round(min(rates), 4),
                "barge_rate_max": round(max(rates), 4),
                "corr_barge_vs_talkshare": round(num / den, 3),
                "definition": "插话率 = 与上一位说话人重叠 >200ms 的话轮起点 / 该说话人的全部话轮起点",
            }

        Path("data").mkdir(exist_ok=True)
        Path("data/quant.json").write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")

        print(f"样本 {len(ys)}（全量 {len(y)}）  基率 {base_all:.3f}")
        print(f"A  AUC = {a_auc:.3f}（停顿单特征的参照值 0.141）")
        for nm, b, orr in zip(FEATURES, beta, out["A"]["odds_ratio"]):
            print(f"   {nm:<20} β={b:+.4f}  OR={orr:.3f}")
        print("   校准：", " ".join(f"{c['pred']:.2f}/{c['obs']:.2f}" for c in calib))
        print("Y  标记 → 1 秒内交接率")
        for m, v in out["Y"].items():
            print(f"   {m:<10} n={v['n']:<7} rate={v['rate_1s']}  lift={v['lift']}")
        print("O  问句 vs 陈述句")
        for k, v in out["O"].items():
            print(f"   {k:<10} n={v['n']:<7} 1s 内接={v['rate_1s']}  中位起音={v['median_onset_ms']}ms")
        if "W" in out:
            w = out["W"]
            print(f"W  插话率 均值 {w['barge_rate_mean']}  sd {w['barge_rate_sd']}  "
                  f"范围 [{w['barge_rate_min']}, {w['barge_rate_max']}]  r(与话量)={w['corr_barge_vs_talkshare']}")
        print("\n→ data/quant.json")
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
