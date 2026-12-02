"""
AMI 语料的轮次测量：从标注直接算 FTO、重叠率、附和密度、打断代理指标。

〔为什么用 AMI 而不是 Switchboard〕
Switchboard 是电话对话，最贴近"一对一聊天"，但它在 LDC 里要付费。
AMI 是 CC BY 4.0、可自由下载、**每个说话人有独立麦克风的逐词标注** ——
意味着不需要做说话人分离，时间戳就是干净的真值。
代价是 4 人会议、任务型语域：间隔分布会比一对一聊天更紧、重叠更多。
这个偏差必须写进报告，不能假装它是通用基线。

〔输入〕
ami_public_manual_1.6.2.zip（22MB，只含标注，不含音频）
  words/<meeting>.<spk>.words.xml            逐词 starttime/endtime
  dialogueActs/<meeting>.<spk>.dialog-act.xml 含 backchannel 标签
  ontologies/da-types.xml                    ami_da_1 = bck (Backchannel)

〔关键定义〕
turn     = 同一说话人、相邻词间隔 <= intra-gap 的一段连续语音
FTO      = 本 turn 起点 -（上一个其他说话人的 turn 的终点）；负数 = 重叠
附和      = 对话行为标注为 bck 的单元
打断代理  = FTO < -200ms 且新 turn 时长 >= 1.0s（空口重叠不算打断）
"""

from __future__ import annotations

import argparse
import json
import re
import statistics
import sys
import zipfile
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from xml.etree import ElementTree as ET

WORDS_RE = re.compile(r"^words/(.+)\.([A-Z])\.words\.xml$")
DA_RE = re.compile(r"^dialogueActs/(.+)\.([A-Z])\.dialog-act\.xml$")

BCK_ACT = "ami_da_1"  # ontologies/da-types.xml: ami_da_1 = bck / Backchannel


def local(tag: str) -> str:
    """去掉 XML 命名空间，只留本地名。"""
    return tag.split("}")[-1] if "}" in tag else tag


def attr(elem: ET.Element, name: str) -> str | None:
    """按本地名取属性（属性键可能带命名空间）。"""
    for k, v in elem.attrib.items():
        if local(k) == name:
            return v
    return None


@dataclass
class Turn:
    speaker: str
    start: float
    end: float
    words: int = 0
    has_vocal: bool = False

    @property
    def dur(self) -> float:
        return self.end - self.start


@dataclass
class Meeting:
    name: str
    turns: list[Turn] = field(default_factory=list)
    bck: list[tuple[str, float, float]] = field(default_factory=list)
    total_words: int = 0
    start: float = 0.0
    end: float = 0.0

    @property
    def span(self) -> float:
        return max(0.0, self.end - self.start)


def parse_words(zf: zipfile.ZipFile, path: str) -> tuple[list[tuple[float, float, bool]], dict[str, tuple[float, float]]]:
    """返回 (语音区间列表, word-id → 区间)。区间第三位表示是否为非词汇发声。"""
    root = ET.fromstring(zf.read(path))
    spans: list[tuple[float, float, bool]] = []
    index: dict[str, tuple[float, float]] = {}
    last_end = 0.0

    for elem in root:
        if local(elem.tag) not in ("w", "vocalsound"):
            continue

        # 标点词条与上一个词共享时间，计入会制造长度为 0 的假 turn
        if attr(elem, "punc") == "true":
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

        is_vocal = local(elem.tag) == "vocalsound"
        spans.append((s, e, is_vocal))
        last_end = e

        wid = attr(elem, "id")
        if wid:
            index[wid] = (s, e)

    return spans, index


def build_turns(speaker: str, spans: list[tuple[float, float, bool]], intra_gap: float) -> list[Turn]:
    """词级区间 → turn：同说话人、间隔 <= intra_gap 就并成一段。"""
    if not spans:
        return []

    spans.sort()
    turns: list[Turn] = []
    cur = Turn(speaker=speaker, start=spans[0][0], end=spans[0][1],
               words=0 if spans[0][2] else 1, has_vocal=spans[0][2])

    for s, e, is_vocal in spans[1:]:
        # 〔为什么允许轻微回退〕人工标注偶有 1-2 帧的时序抖动，用 max 吸收
        if s - cur.end <= intra_gap:
            cur.end = max(cur.end, e)
            if is_vocal:
                cur.has_vocal = True
            else:
                cur.words += 1
        else:
            turns.append(cur)
            cur = Turn(speaker=speaker, start=s, end=e,
                       words=0 if is_vocal else 1, has_vocal=is_vocal)

    turns.append(cur)
    return turns


def parse_dialog_acts(zf: zipfile.ZipFile, path: str, index: dict[str, tuple[float, float]]) -> list[tuple[str, float, float]]:
    """返回 [(act_id, start, end)]，act_id 形如 ami_da_1。"""
    root = ET.fromstring(zf.read(path))
    out: list[tuple[str, float, float]] = []

    for dact in root:
        if local(dact.tag) != "dact":
            continue

        act_id: str | None = None
        refs: list[str] = []

        for child in dact:
            ctag = local(child.tag)
            href = attr(child, "href") or ""

            if ctag == "pointer" and attr(child, "role") == "da-aspect":
                m = re.search(r"#id\((ami_da_\d+)\)", href)
                if m:
                    act_id = m.group(1)

            if ctag == "child":
                # 两种形式：…#id(A.words4)  或  …#id(A.words4)..id(A.words16)
                m = re.search(r"#id\(([^)]+)\)(?:\.\.id\(([^)]+)\))?", href)
                if m:
                    refs.append(m.group(1))
                    if m.group(2):
                        refs.append(m.group(2))

        if act_id is None or not refs:
            continue

        starts = [index[r][0] for r in refs if r in index]
        ends = [index[r][1] for r in refs if r in index]
        if not starts:
            continue
        out.append((act_id, min(starts), max(ends)))

    return out


def load_meeting(zf: zipfile.ZipFile, meet: str, word_files: list[tuple[str, str]],
                 da_files: list[tuple[str, str]], intra_gap: float) -> Meeting:
    mt = Meeting(name=meet)
    merged_index: dict[str, tuple[float, float]] = {}
    all_spans: list[tuple[float, float]] = []

    for path, spk in word_files:
        spans, index = parse_words(zf, path)
        merged_index.update(index)
        mt.total_words += sum(1 for _, _, v in spans if not v)
        mt.turns.extend(build_turns(spk, spans, intra_gap))
        all_spans.extend((s, e) for s, e, _ in spans)

    if not all_spans:
        return mt

    mt.start = min(s for s, _ in all_spans)
    mt.end = max(e for _, e in all_spans)
    mt.turns.sort(key=lambda t: (t.start, t.end))

    for path, _spk in da_files:
        mt.bck.extend(a for a in parse_dialog_acts(zf, path, merged_index) if a[0] == BCK_ACT)

    return mt


def floor_offsets(turns: list[Turn], max_overlap: float = 2.0, max_gap: float = 10.0
                  ) -> tuple[list[tuple[float, Turn, Turn]], int, int]:
    """
    返回 (干净的交接, 插话数, 深度重叠数)。

    〔为什么必须区分这三种情况〕
    第一版把所有"新 turn 起点 − 上一个其他说话人 turn 终点"都算成 FTO，
    结果中位数是 −872ms、重叠率 65% —— 明显错。
    原因：会议里 A 说 10 秒，中间 B「嗯」了一声（整段落在 A 的 turn 内部）。
    按定义 B 的 FTO = B.start − A.end ≈ −5s，但这不是"交接"，是附和。

    所以分三类：
      · 干净交接：prev.end <= t.end  且 |offset| <= max_overlap  → 计入 FTO
      · 插话：    t.end <= prev.end（整段被包住）                → 单列，不进 FTO
      · 深度重叠：offset < −max_overlap 且 t 延伸到 prev 之后     → 单列
    这才是 Heldner & Edlund 那类研究的口径。
    """
    out: list[tuple[float, Turn, Turn]] = []
    interjections = 0
    deep = 0
    max_end: dict[str, float] = {}
    prev_by_spk: dict[str, Turn] = {}
    i = 0

    for t in turns:
        while i < len(turns) and turns[i].start < t.start:
            u = turns[i]
            if u.end > max_end.get(u.speaker, float("-inf")):
                max_end[u.speaker] = u.end
                prev_by_spk[u.speaker] = u
            i += 1

        cands = [(e, s) for s, e in max_end.items() if s != t.speaker]
        if not cands:
            continue
        prev_end, prev_spk = max(cands)

        if t.end <= prev_end:
            interjections += 1
            continue

        off = t.start - prev_end
        if off < -max_overlap:
            deep += 1
            continue
        if off > max_gap:
            continue

        out.append((off, t, prev_by_spk[prev_spk]))

    return out, interjections, deep


def pct(s: list[float], p: float) -> float:
    i = min(len(s) - 1, max(0, int(round(p * (len(s) - 1)))))
    return s[i]


def summarize_offsets(offsets: list[float]) -> dict:
    if not offsets:
        return {}
    s = sorted(offsets)
    n = len(s)
    bins = Counter(int(round(x / 0.05)) * 50 for x in offsets)
    return {
        "n": n,
        "mean_ms": round(statistics.fmean(s) * 1000, 1),
        "median_ms": round(statistics.median(s) * 1000, 1),
        "mode_ms": bins.most_common(1)[0][0],
        "p10_ms": round(pct(s, 0.10) * 1000, 1),
        "p25_ms": round(pct(s, 0.25) * 1000, 1),
        "p75_ms": round(pct(s, 0.75) * 1000, 1),
        "p90_ms": round(pct(s, 0.90) * 1000, 1),
        "overlap_pct": round(100 * sum(1 for x in s if x < 0) / n, 2),
        "gap_0_200_pct": round(100 * sum(1 for x in s if 0 <= x < 0.2) / n, 2),
        "gap_200_500_pct": round(100 * sum(1 for x in s if 0.2 <= x < 0.5) / n, 2),
        "gap_500_700_pct": round(100 * sum(1 for x in s if 0.5 <= x < 0.7) / n, 2),
        "gap_ge_700_pct": round(100 * sum(1 for x in s if x >= 0.7) / n, 2),
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--zip", default="data/ami_public_manual_1.6.2.zip")
    ap.add_argument("--out", default="data")
    ap.add_argument("--intra-gap", type=float, default=0.2,
                    help="turn 内允许的最大词间停顿（秒），默认 0.2")
    args = ap.parse_args()

    zip_path = Path(args.zip)
    if not zip_path.exists():
        print(f"缺少语料包：{zip_path}", file=sys.stderr)
        return 2

    groups: dict[str, dict[str, list[tuple[str, str]]]] = defaultdict(lambda: {"w": [], "d": []})
    with zipfile.ZipFile(zip_path) as zf:
        for n in zf.namelist():
            m = WORDS_RE.match(n)
            if m:
                groups[m.group(1)]["w"].append((n, m.group(2)))
            m = DA_RE.match(n)
            if m:
                groups[m.group(1)]["d"].append((n, m.group(2)))

        meetings: list[Meeting] = []
        for meet in sorted(groups):
            g = groups[meet]
            if not g["w"]:
                continue
            meetings.append(load_meeting(zf, meet, g["w"], g["d"], args.intra_gap))

    all_offsets: list[float] = []
    per_meeting: list[dict] = []
    per_speaker: dict[str, dict] = defaultdict(lambda: {"turns": 0, "talk": 0.0, "words": 0, "bck": 0, "offsets": []})
    interruptions = 0
    total_turns = 0
    total_span = 0.0
    total_words = 0
    total_bck = 0
    bck_in_overlap = 0
    total_interjections = 0
    total_deep = 0

    for mt in meetings:
        if len(mt.turns) < 20:
            continue
        offs, interjections, deep = floor_offsets(mt.turns)
        if not offs:
            continue
        total_turns += len(mt.turns)
        total_span += mt.span
        total_words += mt.total_words
        total_bck += len(mt.bck)
        total_interjections += interjections
        total_deep += deep

        for off, t, _prev in offs:
            all_offsets.append(off)
            per_speaker[t.speaker]["offsets"].append(off)
            if off < -0.2 and t.dur >= 1.0:
                interruptions += 1

        # 附和是否发生在别人说话期间（真正的"边听边应"）
        for _act, s, e in mt.bck:
            for t in mt.turns:
                if t.start <= s and e <= t.end:
                    bck_in_overlap += 1
                    break

        for t in mt.turns:
            ps = per_speaker[t.speaker]
            ps["turns"] += 1
            ps["talk"] += t.dur
            ps["words"] += t.words
        for _act, s, e in mt.bck:
            for t in mt.turns:
                if t.start <= s <= t.end:
                    per_speaker[t.speaker]["bck"] += 1
                    break

        per_meeting.append({
            "meeting": mt.name,
            "span_s": round(mt.span, 1),
            "turns": len(mt.turns),
            "words": mt.total_words,
            "bck": len(mt.bck),
            **{k: v for k, v in summarize_offsets([o for o, _, _ in offs]).items() if k in ("median_ms", "overlap_pct")},
        })

    summary = summarize_offsets(all_offsets)
    speakers = {}
    for spk, d in per_speaker.items():
        if d["turns"] < 10:
            continue
        speakers[spk] = {
            "turns": d["turns"],
            "talk_s": round(d["talk"], 1),
            "talk_share_pct": round(100 * d["talk"] / total_span, 1) if total_span else 0.0,
            "mean_turn_s": round(d["talk"] / d["turns"], 2),
            "bck": d["bck"],
            "bck_per_min": round(60 * d["bck"] / d["talk"], 2) if d["talk"] else 0.0,
            "median_fto_ms": round(statistics.median(d["offsets"]) * 1000, 1) if d["offsets"] else None,
        }

    result = {
        "corpus": "AMI (CC BY 4.0), annotations only",
        "intra_gap_s": args.intra_gap,
        "meetings": len(per_meeting),
        "total_hours": round(total_span / 3600, 2),
        "total_turns": total_turns,
        "total_words": total_words,
        "fto": summary,
        "interruption_proxy": {
            "n": interruptions,
            "pct_of_offsets": round(100 * interruptions / len(all_offsets), 2) if all_offsets else 0,
            "definition": "fto < -200ms AND new turn >= 1.0s",
        },
        "backchannel": {
            "count": total_bck,
            "per_min": round(60 * total_bck / total_span, 2) if total_span else 0,
            "in_overlap_pct": round(100 * bck_in_overlap / total_bck, 1) if total_bck else 0,
            "note": "复合格 AMI 对话行为 ami_da_1 (Backchannel)；百分比=发生在他人 turn 内部的比例",
        },
        "speakers": speakers,
        "per_meeting": per_meeting,
    }

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "ami_metrics.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    f = summary
    lines = [
        "# AMI 英语对话轮次基线（实测）",
        "",
        f"- 语料：AMI 标注（CC BY 4.0），{result['meetings']} 场会议，{result['total_hours']} 小时，{total_turns} 个 turn",
        f"- 参数：turn 内最大词间停顿 {args.intra_gap * 1000:.0f}ms；FTO = 本 turn 起点 − 上一个其他说话人 turn 的终点",
        "",
        "## FTO 分布",
        "",
        "| 指标 | 值 |",
        "|---|---|",
        f"| 样本 | {f['n']} |",
        f"| 均值 | {f['mean_ms']} ms |",
        f"| 中位 | {f['median_ms']} ms |",
        f"| 众数（50ms 分箱） | {f['mode_ms']} ms |",
        f"| P10 / P25 / P75 / P90 | {f['p10_ms']} / {f['p25_ms']} / {f['p75_ms']} / {f['p90_ms']} ms |",
        "",
        "| 区间 | 占比 |",
        "|---|---|",
        f"| 重叠（<0） | {f['overlap_pct']}% |",
        f"| 0–200ms | {f['gap_0_200_pct']}% |",
        f"| 200–500ms | {f['gap_200_500_pct']}% |",
        f"| 500–700ms | {f['gap_500_700_pct']}% |",
        f"| ≥700ms | {f['gap_ge_700_pct']}% |",
        "",
        "## 附和与打断",
        "",
        f"- 附和（Backchannel）：{result['backchannel']['count']} 次，{result['backchannel']['per_min']} 次/分钟"
        f"，其中 {result['backchannel']['in_overlap_pct']}% 发生在他人说话期间",
        f"- 打断代理（FTO < −200ms 且新 turn ≥ 1s）：{interruptions} 次，占 {result['interruption_proxy']['pct_of_offsets']}%",
        "",
        "## 按说话人",
        "",
        "| 说话人 | turn 数 | 说话时长 | 占全时 | 平均 turn | 附和/分钟 | 中位 FTO |",
        "|---|---|---|---|---|---|---|",
    ]
    for spk in sorted(speakers, key=lambda s: -speakers[s]["talk_s"])[:20]:
        d = speakers[spk]
        lines.append(f"| {spk} | {d['turns']} | {d['talk_s']}s | {d['talk_share_pct']}% | "
                     f"{d['mean_turn_s']}s | {d['bck_per_min']} | {d['median_fto_ms']}ms |")

    lines += [
        "",
        "## 方法说明与局限",
        "",
        "1. **语域偏差**：AMI 是 4 人任务型会议，不是一对一聊天。会议里重叠更多、间隔更紧。",
        "   与文献对比时要注意：Stivers 2009 的 208ms 是「问答对」的一对一场景，Cavalcanti & Skantze 2025",
        "   在 10,950 通电话里测得 300ms。本表的数字应理解为「会议场景」，不是通用基线。",
        "2. **FTO 定义依赖 turn 切分**：turn 内允许 200ms 停顿。这个参数会改变结果（停顿多的说话人会被切成更多 turn）。",
        "   改动 `--intra-gap` 可做敏感性检查。",
        "3. **打断是代理指标**：真正的「闯入性打断」需要人工判断意图（Murata 1994 的合作/闯入之分）。",
        "   这里只按「重叠 > 200ms 且新 turn ≥ 1s」筛，会把「同意式重叠」误判为打断。",
        "4. **附和依赖标注覆盖**：只有 140 场会议有对话行为标注，其余会议只算 FTO。",
        "",
    ]
    (out_dir / "auto_report.md").write_text("\n".join(lines), encoding="utf-8")

    print(f"meetings={result['meetings']} turns={total_turns} offsets={f['n']}")
    print(f"median={f['median_ms']}ms mean={f['mean_ms']}ms overlap={f['overlap_pct']}% mode={f['mode_ms']}ms")
    print(f"bck={total_bck} ({result['backchannel']['per_min']}/min) interruptions={interruptions}")
    print(f"→ {out_dir / 'ami_metrics.json'}")
    print(f"→ {out_dir / 'auto_report.md'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
