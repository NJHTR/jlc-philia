export type RouteName = 'messages' | 'mail' | 'workbench';
export type AssetKey = 'wave' | 'orange' | 'ink';
export type BackgroundPlacement = 'full' | 'hero' | 'off';

export interface BackgroundAsset {
  key: AssetKey;
  label: string;
  src: string;
  poster: string;
  title: string;
  detail: string;
  source: string | null;
  recommendation: string;
}

export interface LiquidGlassElement extends HTMLElement {
  setState?: (patch: Record<string, unknown>) => void;
  setTabs?: (tabs: { icon: string; label: string }[][]) => void;
  setSurfaces?: (surfaces: Record<string, unknown>[]) => void;
  setWallpaperSource?: (source: CanvasImageSource) => void;
}
