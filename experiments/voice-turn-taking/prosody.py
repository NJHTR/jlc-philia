"""
声学增量实验：给 A 加上 F0 斜率与能量衰减，看 AUC 从 0.770 推到多少。

〔为什么要分段下载〕
整场音频 40MB × N 场，在当前的网络条件下不现实。
WAV 是定长 PCM，时间戳能直接换算成字节偏移，所以只取每个候选项之前的 0.6 秒
（约 19KB），几百个候选点一共十来 MB。

〔口径〕
· 用 Mix-Headset 通道，并**排除窗口内有别人说话的候选**（否则 F0/能量被别人污染）
· 候选点 = 本说话人下一个词间隔 >0.3s 的词尾；标签 = 3 秒内是否换人
· 5 折交叉验证报 AUC，避免"加了三个参数就一定涨"的自欺

〔已知偏差〕
单场会议、样本几百，只能当"方向性证据"，不能当结论。样本量写在输出里。
"""

from __future__ import annotations

import http.client
import json
import math
import statistics
import sys
import zipfile
from array import array
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from ami_measure import WORDS_RE  # noqa: E402
from quantify import fit_logistic, parse_words_text  # noqa: E402
from model import auc  # noqa: E402

HOST = "groups.inf.ed.ac.uk"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
WINDOW_S = 0.6


class Fetcher:
    """带 keep-alive 的分段下载器。服务端对默认 curl UA 返回 503，必须伪装。"""

    def __init__(self, meeting: str, channel: str = "Mix-Headset"):
        self.path = f"/ami/AMICorpusMirror/amicorpus/{meeting}/audio/{meeting}.{channel}.wav"
        self.conn = http.client.HTTPConnection(HOST, timeout=40)
        self.rate = None
        self.data_off = None
        self.bytes_per_s = 32000  # 16kHz × 2B，读头之后再校正

    def _get(self, start: int, end: int) -> bytes:
        for attempt in range(4):
            try:
                self.conn.request("GET", self.path, headers={
                    "Range": f"bytes={start}-{end}", "User-Agent": UA})
                r = self.conn.getresponse()
                body = r.read()
                if r.status in (200, 206):
                    return body
                if r.status == 503:
                    self.conn.close()
                    self.conn = http.client.HTTPConnection(HOST, timeout=40)
                    continue
                raise RuntimeError(f"HTTP {r.status}")
            except Exception:
                self.conn.close()
                self.conn = http.client.HTTPConnection(HOST, timeout=40)
        raise RuntimeError("连续失败")

    def header(self):
        b = self._get(0, 2047)
        if b[:4] != b"RIFF":
            raise RuntimeError("不是 WAV")
        pos = 12
        while pos + 8 <= len(b):
            cid = b[pos:pos + 4]
            size = int.from_bytes(b[pos + 4:pos + 8], "little")
            if cid == b"fmt ":
                self.channels = int.from_bytes(b[pos + 10:pos + 12], "little")
                self.rate = int.from_bytes(b[pos + 12:pos + 16], "little")
                self.bits = int.from_bytes(b[pos + 22:pos + 24], "little")
            if cid == b"data":
                self.data_off = pos + 8
                break
            pos += 8 + size + (size & 1)
        if self.data_off is None:
            raise RuntimeError("找不到 data 块")
        self.bytes_per_s = self.rate * (self.bits // 8) * self.channels
        return self

    def at(self, t_center: float, before: float = WINDOW_S):
        """取 [t-center-before, t_center] 的 PCM16 单声道样本。"""
        b0 = self.data_off + int(max(0, t_center - before) * self.bytes_per_s)
        b1 = self.data_off + int(t_center * self.bytes_per_s) - 1
        raw = self._get(b0, b1)
        a = array("h")
        a.frombytes(raw[:len(raw) // 2 * 2])
        if sys.byteorder == "big":
            a.byteswap()
        if self.channels > 1:
            a = a[::self.channels]
        return a


class LocalWav:
    """读本地 WAV，接口与 Fetcher 一致。"""

    def __init__(self, path: Path):
        self.buf = path.read_bytes()
        if self.buf[:4] != b"RIFF":
            raise RuntimeError("不是 WAV")
        pos = 12
        self.data_off = None
        while pos + 8 <= len(self.buf):
            cid = self.buf[pos:pos + 4]
            size = int.from_bytes(self.buf[pos + 4:pos + 8], "little")
            if cid == b"fmt ":
                self.channels = int.from_bytes(self.buf[pos + 10:pos + 12], "little")
                self.rate = int.from_bytes(self.buf[pos + 12:pos + 16], "little")
                self.bits = int.from_bytes(self.buf[pos + 22:pos + 24], "little")
            if cid == b"data":
                self.data_off = pos + 8
                break
            pos += 8 + size + (size & 1)
        self.bytes_per_s = self.rate * (self.bits // 8) * self.channels

    def at(self, t_center: float, before: float = WINDOW_S):
        b0 = self.data_off + int(max(0, t_center - before) * self.bytes_per_s)
        b1 = self.data_off + int(t_center * self.bytes_per_s)
        a = array("h")
        raw = self.buf[b0:b1]
        a.frombytes(raw[:len(raw) // 2 * 2])
        if sys.byteorder == "big":
            a.byteswap()
        if self.channels > 1:
            a = a[::self.channels]
        return a


def frame_features(samples, sr=16000, win=0.025, hop=0.010, f0_last=12):
    """返回 [(t_center, db, f0_or_None)]。F0 只算最后 f0_last 帧，控制耗时。"""
    w = int(win * sr)
    h = int(hop * sr)
    starts = list(range(0, max(0, len(samples) - w), h))
    f0_from = max(0, len(starts) - f0_last)
    out = []
    for fi, start in enumerate(starts):
        seg = samples[start:start + w]
        if not seg:
            continue
        rms = math.sqrt(sum(s * s for s in seg) / len(seg)) or 1e-9
        db = 20 * math.log10(rms / 32768.0)
        f0 = None
        if fi >= f0_from and db > -50:  # 太安静就不做基频估计
            mean = sum(seg) / len(seg)
            x = [s - mean for s in seg]
            e0 = sum(v * v for v in x) or 1e-9
            lo, hi = int(sr / 300), int(sr / 60)
            best_lag, best_r = 0, 0.0
            for lag in range(lo, min(hi, len(x) - 1)):
                num = sum(x[i] * x[i + lag] for i in range(len(x) - lag))
                r = num / (e0 * (1 - lag / len(x)))
                if r > best_r:
                    best_r, best_lag = r, lag
            if best_r > 0.3 and best_lag:
                f0 = sr / best_lag
        out.append((start / sr, db, f0))
    return out


def slope(xs, ys):
    n = len(xs)
    if n < 3:
        return 0.0
    mx, my = sum(xs) / n, sum(ys) / n
    den = sum((x - mx) ** 2 for x in xs)
    if den == 0:
        return 0.0
    return sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / den


def main() -> int:
    meeting = sys.argv[1] if len(sys.argv) > 1 else "ES2002a"
    limit = int(sys.argv[2]) if len(sys.argv) > 2 else 260
    local_arg = Path(sys.argv[3]) if len(sys.argv) > 3 else None

    zip_path = Path("data/ami_public_manual_1.6.2.zip")
    with zipfile.ZipFile(zip_path) as zf:
        files = [(n, m.group(2)) for n in zf.namelist()
                 if (m := WORDS_RE.match(n)) and m.group(1) == meeting]
        per_spk = {spk: sorted(parse_words_text(zf, n)) for n, spk in files}

    words = {s: [t for t in ts if not t[3]] for s, ts in per_spk.items()}
    stream = sorted(((t[0], t[1], s, i) for s, ts in words.items() for i, t in enumerate(ts)))

    # 候选点 + 标签 + 污染判定
    cands = []
    for idx, (s0, e0, spk, wi) in enumerate(stream):
        ts = words[spk]
        w = ts[wi]
        nxt_same = ts[wi + 1] if wi + 1 < len(ts) else None
        if nxt_same is not None and nxt_same[0] - e0 <= 0.3:
            continue
        nxt_o = None
        for j in range(idx + 1, len(stream)):
            if stream[j][2] != spk:
                off = stream[j][0] - e0
                nxt_o = off if -0.001 <= off <= 3.0 else None
                break
        if nxt_o is None:
            continue
        # 窗口内不能有别人说话
        dirty = any(spk1 != spk and e1 > e0 - WINDOW_S and s1 < e0
                    for s1, e1, spk1, _ in stream)
        if dirty:
            continue
        prev = ts[wi - 1] if wi > 0 else None
        gap_before = min(1.5, e0 - prev[1]) if prev else 1.5
        full = per_spk[spk]
        pos = next((k for k, t in enumerate(full) if t[0] == w[0] and t[1] == w[1]), -1)
        nxt = full[pos + 1] if 0 <= pos + 1 < len(full) else None
        is_q = bool(nxt and nxt[3] and "?" in nxt[2])
        text = w[2].lower().strip(".,?!\"'")
        med = statistics.median(max(0.01, t[1] - t[0]) for t in ts) or 0.05
        cands.append({
            "t": e0, "label": 1 if (nxt_same is None or nxt_o < (nxt_same[0] - e0)) else 0,
            "base": [gap_before, max(0.01, e0 - s0) / med, 1.0 if text in
                     {"the", "a", "an", "and", "or", "but", "to", "of", "in", "that", "so"} else 0.0,
                     1.0 if text in {"and", "or", "but", "so", "to", "of", "the", "a", "as"} else 0.0,
                     math.log1p(1), 1.0 if is_q else 0.0],
        })
    print(f"候选（窗口干净）: {len(cands)}，交接占比 {sum(c['label'] for c in cands)/max(1,len(cands)):.3f}")

    # 采样并取音频
    step = max(1, len(cands) // limit)
    sample = cands[::step][:limit]
    local = local_arg or Path(f"data/{meeting}.Mix-Headset.wav")
    if local.exists():
        f = LocalWav(local)
        print(f"本地音频 {local.name}: {f.rate}Hz {f.channels}ch {f.bits}bit")
    else:
        f = Fetcher(meeting).header()
        print(f"远端音频 {f.rate}Hz {f.channels}ch {f.bits}bit, data@ {f.data_off}")

    rows, ys = [], []
    for i, c in enumerate(sample):
        try:
            pcm = f.at(c["t"])
        except Exception as e:
            print("  取音失败:", e)
            continue
        frames = frame_features(pcm)
        if len(frames) < 8:
            continue
        tail = frames[-int(0.4 / 0.01):]                     # 最后 400ms
        e_slope = slope([x[0] for x in tail], [x[1] for x in tail])
        voiced = [(x[0], x[2]) for x in frames[-int(0.3 / 0.01):] if x[2]]
        f_slope = slope([v[0] for v in voiced], [v[1] for v in voiced]) if len(voiced) >= 3 else 0.0
        rows.append(c["base"] + [e_slope, f_slope, statistics.fmean(x[1] for x in tail)])
        ys.append(c["label"])
        if (i + 1) % 40 == 0:
            print(f"  {i+1}/{len(sample)}")

    print(f"可算特征样本: {len(rows)}  正例率 {sum(ys)/max(1,len(ys)):.3f}")
    if len(rows) < 60:
        print("样本太少，放弃拟合")
        return 1

    def cv_auc(X, y, k=5, seed=11):
        import random
        idx = list(range(len(X)))
        random.Random(seed).shuffle(idx)
        scores = [0.0] * len(X)
        for fold in range(k):
            te = set(idx[fold::k])
            tr = [i for i in idx if i not in te]
            beta = fit_logistic([X[i] for i in tr], [y[i] for i in tr], l2=1e-2, iters=10)
            for i in te:
                z = sum(b * v for b, v in zip(beta, X[i]))
                scores[i] = 1 / (1 + math.exp(-max(-30, min(30, z))))
        pos = [s for s, t in zip(scores, y) if t == 1]
        neg = [s for s, t in zip(scores, y) if t == 0]
        return auc(pos, neg), scores

    base_rows = [r[:6] for r in rows]
    auc_base, _ = cv_auc(base_rows, ys)
    auc_all, _ = cv_auc(rows, ys)
    print(f"\nAUC(5折) 仅文本特征  = {auc_base:.3f}")
    print(f"AUC(5折) 文本+声学   = {auc_all:.3f}   Δ = {auc_all - auc_base:+.3f}")

    beta = fit_logistic(rows, ys, l2=1e-2, iters=12)
    names = ["gap_before", "dur_ratio", "func", "cont", "run", "question",
             "energy_slope_db_s", "f0_slope_hz_s", "mean_db"]
    print("\n全量拟合系数：")
    for n, b in zip(names, beta):
        print(f"  {n:<18} β={b:+.4f}")

    Path("data").mkdir(exist_ok=True)
    Path("data/prosody.json").write_text(json.dumps({
        "meeting": meeting, "n": len(rows), "pos_rate": round(sum(ys) / len(ys), 3),
        "auc_text_only": round(auc_base, 4), "auc_text_plus_prosody": round(auc_all, 4),
        "beta": {n: round(b, 4) for n, b in zip(names, beta)},
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\n→ data/prosody.json")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
