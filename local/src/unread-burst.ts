/**
 * 「未读 burst」计数（P1）。
 *
 * ══════════════════════════════════════════════════
 * 为什么以 burst 为单位，不以「条」为单位
 * ══════════════════════════════════════════════════
 *
 * agent 的一轮回答会被拆成多条消息（`burstId` 相同）。实测：
 * `mirror/c1/messages.ndjson` 里 seq 445–449 是同一轮的 5 条碎片。
 *
 * 如果按条计数，界面会说「5 条新消息」——**但实际上只有 1 个回答**。
 * 那个数字会骗人，而且会让人以为有 5 件事要处理。
 *
 * 所以：
 *   未读计数 = 离开底部之后**新出现的 burst 数**（不是消息数）
 *   同一个 burst 的后续碎片 → **不增加计数、也不重新提示**
 *
 * ══════════════════════════════════════════════════
 * 为什么用「观测到的 burst 键集合」而不是「未读标记」
 * ══════════════════════════════════════════════════
 *
 * 因为消息可能被整体刷新（`refreshDetail` 拉全量），
 * 我们没有"已读游标"这种服务端状态。
 *
 * 做法：维护一个「已经见过的 burst 键」集合。
 * 每次消息列表变化时，把新出现的键挑出来：
 *   · 在底部 → 直接标记为见过（不计数）
 *   · 不在底部 → 计数 + 标记为见过
 *
 * 这样"同一条消息重复刷新"不会重复计数，而"新 burst"只会算一次。
 */

/** 一条消息用来算 burst 键的最小形状。 */
export interface BurstLike {
  id: string;
  burstId?: string | null;
  senderId?: string;
}

/**
 * 取一条消息所属的 burst 键。
 *
 * 〔为什么没有 burstId 时用消息 id〕单条消息也是一个独立的"回复"。
 * 如果用固定值（比如 `''`），所有无 burstId 的消息会被算成一个，
 * 计数会严重偏小。
 */
export function burstKeyOf(message: BurstLike): string {
  const b = message.burstId;
  if (typeof b === 'string' && b !== '') return 'b:' + b;
  return 'm:' + message.id;
}

export interface UnreadState {
  /** 已见过的 burst 键。 */
  seen: Set<string>;
  /** 在底部之外新出现的 burst 数。 */
  unread: number;
}

export function createUnreadState(): UnreadState {
  return { seen: new Set(), unread: 0 };
}

/**
 * 用当前消息列表更新状态。
 *
 * 返回新状态（不修改入参，方便在 Vue 里当不可变值用）。
 *
 * @param atBottom 用户是否在底部
 */
export function updateUnread(
  state: UnreadState,
  messages: BurstLike[],
  atBottom: boolean,
): UnreadState {
  const seen = new Set(state.seen);
  let unread = state.unread;
  let changed = false;

  for (const m of messages) {
    const key = burstKeyOf(m);
    if (seen.has(key)) continue;
    seen.add(key);
    changed = true;
    /*
     * 在底部 → 这条回复"正在被看到"，不计未读。
     * 不在底部 → 这是一条用户还没看到的回复。
     */
    if (!atBottom) unread += 1;
  }

  // 在底部时，之前的未读自动清零（用户已经滚回来了）
  if (atBottom && unread !== 0) {
    unread = 0;
    changed = true;
  }

  if (!changed && unread === state.unread) return state;
  return { seen, unread };
}

/**
 * 重置（切换会话时）。
 */
export function resetUnread(): UnreadState {
  return createUnreadState();
}
