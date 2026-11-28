/**
 * agent 之间自动传播的开关（协作 §18.2「人可随时叫停」）。
 *
 * 〔为什么单独一个文件〕它管的不是记忆也不是会话，而是"agent 之间能不能
 * 互相触发"。放进 chat.ts 会让人误以为它是会话属性。
 */

export interface PauseState {
  paused: boolean;
}

/** 读当前是否暂停。失败返回 null（界面显示"未知"，不假装没暂停）。 */
export async function getPeerPause(accessToken: string): Promise<PauseState | null> {
  try {
    const res = await fetch('/api/v1/peers/pause', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return null;
    return (await res.json()) as PauseState;
  } catch {
    return null;
  }
}

/** 设置暂停。返回设置后的实际状态（服务端说了算）。 */
export async function setPeerPause(
  paused: boolean,
  accessToken: string,
): Promise<PauseState | null> {
  try {
    const res = await fetch('/api/v1/peers/pause', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ paused }),
    });
    if (!res.ok) return null;
    return (await res.json()) as PauseState;
  } catch {
    return null;
  }
}
