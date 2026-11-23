import type { AssetKey, BackgroundAsset } from '../types/app';

export const assetOptions: Record<AssetKey, BackgroundAsset> = {
  wave: { key: 'wave', label: '液态虹彩', src: '/assets/liquid-wave.mp4', poster: '/assets/liquid-wave-frame.jpg', title: '液态虹彩 · 本地视频', detail: '1600×1080 · 12 秒 · H.264 · 4.86 MB', source: null, recommendation: '当前方案：作为整个应用的最底层动态环境，悬浮胶囊和卡片只透出、模糊并轻度折射它，而不是把素材直接贴在卡片上。' },
  orange: { key: 'orange', label: '暖橙流体', src: '/assets/orange-gradient-anim.mp4', poster: '/assets/orange-gradient-poster.jpg', title: '暖橙流体 · 本地视频', detail: '4096×2490 · 4.58 秒 · H.264 · 含音轨 · 2.19 MB', source: null, recommendation: '适合作为登录、切换过场或低强度应用底层；暖色较强，进入邮件正文等阅读区域时应提高雾化遮罩。' },
  ink: { key: 'ink', label: '粉蓝墨水', src: '/assets/fluid-ink.mp4', poster: '/assets/fluid-ink-poster.jpg', title: '粉蓝墨水 · Mixkit 44827', detail: '1280×720 · 11.72 秒 · H.264 · 4.37 MB · Free License', source: 'https://mixkit.co/free-stock-video/abstract-video-of-moving-pink-and-blue-inks-in-a-44827/', recommendation: '可作应用底层候选；真实墨水纹理明显，卡片表面应只保留低强度透射，避免纹理压过信息层级。' },
};
