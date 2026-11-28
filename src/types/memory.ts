/**
 * 记忆视图的类型——与服务端 `MemoryOverview` 同形。
 *
 * 〔为什么单独一个文件而不是塞进 chat.ts〕记忆不是会话的一部分，
 * 它是 agent 的私有状态。混在一起会让"删除会话"和"删除记忆"看起来像同一件事。
 */

export type MemoryCategory = 'preference' | 'rule' | 'self';

export type MemoryStatus = 'CANDIDATE' | 'ACTIVE' | 'SUPERSEDED' | 'ARCHIVED' | 'EXPIRED';

export interface MemoryView {
  key: string;
  category: MemoryCategory;
  layer: string;
  scope: string;
  scopeRef: string;
  text: string;
  status: MemoryStatus;
  /** 状态的中文说法，服务端给，前端不再自己映射。 */
  statusLabel: string;
  confidence: number;
  importance: number;
  strength: number;
  evidence: string;
  evidenceState: 'LIVE' | 'EXCERPT_ONLY' | 'BROKEN';
  /** 是否正在影响行为（= ACTIVE）。 */
  inPrompt: boolean;
  createdAt: string;
  expiresAt: string | null;
  supersedesId: string | null;
  provenance: {
    from: string;
    via: string;
    at: string;
    confidence: number;
  };
}

export interface MemoryGroup {
  category: MemoryCategory;
  label: string;
  items: MemoryView[];
}

export interface MemoryOverview {
  agentId: string;
  groups: MemoryGroup[];
  counts: {
    total: number;
    active: number;
    candidate: number;
    archived: number;
    expired: number;
    superseded: number;
  };
  level: { level: number; band: string };
  /** BROKEN 证据数——应该恒为 0，非零说明删除闸门有 bug。 */
  brokenEvidence: number;
}
