# voice-turn-taking：轮次交接的实测

测一个问题：**真实对话里，一个人说完到另一个人开口，中间隔多久？**

这个数字决定了语音系统"接话"该多快、多慢、允许多少重叠。

- 结论与分析：**[`REPORT.md`](./REPORT.md)**
- 方法、口径、踩过的坑：见下

---

## 为什么用 AMI，不用 Switchboard

| 语料 | 语域 | 许可 | 逐词时间戳 | 能否下载 |
|---|---|---|---|---|
| **AMI** | 4 人会议 | **CC BY 4.0** | ✅ 每人独立麦克风 | ✅ 22MB 直接下 |
| Switchboard | 电话对话 | LDC 付费 | ✅ | ❌ 要买 |
| CALLHOME | 电话对话 | LDC 付费 | ✅ | ❌ 要买 |

AMI 的额外好处：**每个说话人独立通道**，时间戳就是干净真值，不需要做说话人分离——而分离错误是这类测量最大的噪声源。

代价是语域：会议 ≠ 聊天。这个偏差在报告里写明了。

## 运行

```bash
cd experiments/voice-turn-taking
# 1. 下载标注（22MB，只需要一次）
mkdir -p data && cd data
curl -O https://groups.inf.ed.ac.uk/ami/AMICorpusAnnotations/ami_public_manual_1.6.2.zip
cd ..
# 2. 测量
python ami_measure.py --intra-gap 0.2
```

输出：

| 文件 | 内容 |
|---|---|
| `data/ami_metrics.json` | 全部数字，含每场会议、每个说话人 |
| `data/auto_report.md` | 自动生成的表格（每次运行覆盖） |
| `REPORT.md` | **人工写的分析**（结论、推论、局限） |

## 口径（重要）

**FTO（floor transfer offset）= 本 turn 起点 − 上一个其他说话人 turn 终点**
负数 = 重叠（抢在对方说完前开口）。

但**不能把每一段都当成交接**，必须分三类：

| 类型 | 判据 | 处置 |
|---|---|---|
| 干净交接 | `prev.end <= t.end` 且 `\|offset\| <= 2s` | 计入 FTO |
| 插话 | `t.end <= prev.end`（整段被包住） | 单列 |
| 深度重叠 | `offset < −2s` | 单列 |

不分的后果：第一版得到「中位 −872ms、重叠 65%」，因为把 4 人会议里嵌在别人长句中的附和当成了"交接"。

## 已知的坑

1. **标点词条**（`punc="true"`）与上一个词共享时间，计入会制造零长度假 turn → 已跳过。
2. **`<vocalsound>`**（笑/咳）算活动但不算词 → 已单列，避免污染词数统计。
3. **多人会议的地板持有者**不是"排序后的前一个"，而是"结束时间最晚的其他人" → 已按说话人维护最大 end。
4. **`--intra-gap` 会改变 turn 切分** → 已做 200/350/500ms 敏感性测试，结果稳定（中位差 10ms）。

## 许可

AMI 语料与标注为 **CC BY 4.0**（见包内 `LICENCE.txt`）。
本目录不提交语料包（22MB），见仓库 `.gitignore`。
