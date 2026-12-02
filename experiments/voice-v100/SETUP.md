# 在 8×V100 上跑 MiniCPM-o 4.5（配置清单）

目标：先用**一张 V100 32GB** 跑通中文全双工对话，听效果；不追求并发。

## 一、硬指标（官方口径）

| 项 | 要求 | 我们这边 |
|---|---|---|
| 参数 | 9.4B dense（SigLip2 + Whisper-medium + CosyVoice2 + Qwen3-8B） | — |
| 精度 | bf16 权重 18.7GB / 完整 Demo 实测峰值 ~21.5GB | **V100 不支持 bf16 → 必须 fp16** |
| 官方推荐显存 | **完整 PyTorch Demo ≥ 28GB** | V100 32GB ✅（余量约 6–10GB） |
| Python | **3.10** | 需建 conda 环境 |
| transformers | **== 4.51.0**（写死，别升） | 按此装 |
| torch | **>=2.3.0, <=2.8.0**；torchaudio <=2.8.0 | 装 cu126 wheel（含 sm_70） |
| 依赖包 | `minicpmo-utils[all]>=1.0.2`（TTS/流式必需） | 必须带 `[all]` |
| 磁盘 | 权重 ~19GB + 环境 ~8GB + 临时 | 预留 **60GB** |
| 许可 | Apache-2.0 | 可商用 |

## 二、V100 的三个特殊约束（决定能不能成）

1. **必须 fp16。** V100 没有 bf16 单元（需要 sm_80+）。加载时要显式 `torch_dtype=torch.float16`，
   而模型默认多半是 bfloat16——这是第一个要改的地方。
2. **量化路径基本全废。** AWQ 要 sm_75+、GPTQ/Marlin 要 sm_80+、FP8 要 sm_89+。
   V100 只能跑 **fp16 全精度**，显存 19–22GB，一张卡刚好。
3. **没有 FlashAttention 2。** 会回退到 SDPA/xformers，长上下文慢，但对话是短上下文，影响有限。

**预期性能（必须实测，不保证实时）**：9.4B fp16 在 V100 上单流大概 15–25 tok/s。
全双工语音要持续出音频 token，这个吞吐**可能不够实时**——这是第一个要测出来的数。

## 三、命令（复制到服务器上跑）

```bash
# 0) 先探底（把输出贴回来）
nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv
nvcc --version | tail -2
python3 -V; df -h . | tail -1; free -g | head -2

# 1) 环境
conda create -n minicpm python=3.10 -y && conda activate minicpm
pip install torch==2.8.0 torchaudio==2.8.0 --index-url https://download.pytorch.org/whl/cu126
pip install "transformers==4.51.0" accelerate "minicpmo-utils[all]>=1.0.2"

# 2) 权重（约 19GB，走魔搭）
pip install modelscope
modelscope download --model OpenBMB/MiniCPM-o-4_5 --local_dir ./MiniCPM-o-4_5

# 3) 官方 demo（脚本名以仓库 README 为准）
git clone https://github.com/OpenBMB/MiniCPM-o && cd MiniCPM-o
CUDA_VISIBLE_DEVICES=0 python web_demo.py   # 浏览器打开，用网页麦克风说话
```

## 四、验收顺序（每一步都可能卡住）

| 步 | 做什么 | 通过标准 |
|---|---|---|
| 1 | 只加载模型（不跑推理） | 显存占用 < 26GB，不 OOM |
| 2 | 纯文本一轮对话 | 能出中文，速度 > 10 tok/s |
| 3 | 语音进 → 语音出（单轮） | 能听到声音，延迟可接受 |
| 4 | 全双工（边听边说 + 插话） | 插话后 1 秒内停声 |
| 5 | 实测三项指标 | 首音、打断停声、附和误判 |

## 五、失败预案

| 卡在哪 | 换什么 |
|---|---|
| fp16 加载报错（模型内部写死 bf16） | 只改 dtype 不动结构；不行就换 Moshi 7B 验证链路 |
| 显存不够（含图像编码器） | 关掉视频/图像模态，只留音频+文本 |
| 速度不到实时 | 退到"级联 + Smart Turn v3"（8MB，CPU 跑） |
| 中文效果差 | 换 Sophon 4B Tag（情绪最好，但要自己编服务栈） |
