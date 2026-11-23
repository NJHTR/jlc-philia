/**
 * 代码侧对字典的引用声明。
 *
 * 设计文档 §11.5：常量只做引用，不做定义；真相源是字典文件。
 * startup 时用 assertDictionaryContract 校验，缺失即拒绝启动。
 *
 * 注意：这里刻意用 `as const` 的元组而不是 TS enum——
 * enum 会在编译期把取值固化进代码，正好是我们要避免的"硬编码"。
 */

import type { DeclaredCode } from './dict.js';

export const DictCodes = {
  CONVERSATION_VISIBILITY: 'im.conversation.visibility',
  MEMBER_ROLE: 'im.member.role',
  MESSAGE_KIND: 'im.message.kind',
  AGENT_DISPOSITION: 'agent.disposition',
  AGENT_WAKE_DECISION: 'agent.wake.decision',
  MEMORY_LAYER: 'agent.memory.layer',
  MEMORY_SCOPE: 'agent.memory.scope',
  MEMORY_STATUS: 'agent.memory.status',
  GRANT_MODE: 'grant.mode',
} as const;

/** 启动时必须存在的项。任何一项缺失都会让进程拒绝启动。 */
export const DECLARED_CODES: readonly DeclaredCode[] = [
  { typeCode: DictCodes.CONVERSATION_VISIBILITY, itemCode: 'PRIVATE', from: 'CONVERSATION_VISIBILITY.PRIVATE' },
  { typeCode: DictCodes.CONVERSATION_VISIBILITY, itemCode: 'OBSERVABLE', from: 'CONVERSATION_VISIBILITY.OBSERVABLE' },

  { typeCode: DictCodes.MEMBER_ROLE, itemCode: 'OWNER', from: 'MEMBER_ROLE.OWNER' },
  { typeCode: DictCodes.MEMBER_ROLE, itemCode: 'MEMBER', from: 'MEMBER_ROLE.MEMBER' },
  { typeCode: DictCodes.MEMBER_ROLE, itemCode: 'SPECTATOR', from: 'MEMBER_ROLE.SPECTATOR' },

  { typeCode: DictCodes.MESSAGE_KIND, itemCode: 'TEXT', from: 'MESSAGE_KIND.TEXT' },
  { typeCode: DictCodes.MESSAGE_KIND, itemCode: 'BURST', from: 'MESSAGE_KIND.BURST' },
  { typeCode: DictCodes.MESSAGE_KIND, itemCode: 'MEDIA', from: 'MESSAGE_KIND.MEDIA' },
  { typeCode: DictCodes.MESSAGE_KIND, itemCode: 'SYSTEM', from: 'MESSAGE_KIND.SYSTEM' },

  { typeCode: DictCodes.AGENT_DISPOSITION, itemCode: 'PENDING', from: 'AGENT_DISPOSITION.PENDING' },
  { typeCode: DictCodes.AGENT_DISPOSITION, itemCode: 'ACCEPTED', from: 'AGENT_DISPOSITION.ACCEPTED' },
  { typeCode: DictCodes.AGENT_DISPOSITION, itemCode: 'AGGREGATED', from: 'AGENT_DISPOSITION.AGGREGATED' },
  { typeCode: DictCodes.AGENT_DISPOSITION, itemCode: 'DECLINED', from: 'AGENT_DISPOSITION.DECLINED' },

  { typeCode: DictCodes.AGENT_WAKE_DECISION, itemCode: 'SPEAK', from: 'AGENT_WAKE_DECISION.SPEAK' },
  { typeCode: DictCodes.AGENT_WAKE_DECISION, itemCode: 'BURST', from: 'AGENT_WAKE_DECISION.BURST' },
  { typeCode: DictCodes.AGENT_WAKE_DECISION, itemCode: 'WAIT', from: 'AGENT_WAKE_DECISION.WAIT' },
  { typeCode: DictCodes.AGENT_WAKE_DECISION, itemCode: 'WATCH', from: 'AGENT_WAKE_DECISION.WATCH' },
  { typeCode: DictCodes.AGENT_WAKE_DECISION, itemCode: 'CLAIM', from: 'AGENT_WAKE_DECISION.CLAIM' },
  { typeCode: DictCodes.AGENT_WAKE_DECISION, itemCode: 'SLEEP', from: 'AGENT_WAKE_DECISION.SLEEP' },

  { typeCode: DictCodes.MEMORY_LAYER, itemCode: 'EPISODIC', from: 'MEMORY_LAYER.EPISODIC' },
  { typeCode: DictCodes.MEMORY_LAYER, itemCode: 'SEMANTIC', from: 'MEMORY_LAYER.SEMANTIC' },
  { typeCode: DictCodes.MEMORY_LAYER, itemCode: 'PROCEDURAL', from: 'MEMORY_LAYER.PROCEDURAL' },
  { typeCode: DictCodes.MEMORY_LAYER, itemCode: 'RELATION', from: 'MEMORY_LAYER.RELATION' },

  { typeCode: DictCodes.MEMORY_SCOPE, itemCode: 'SELF', from: 'MEMORY_SCOPE.SELF' },
  { typeCode: DictCodes.MEMORY_SCOPE, itemCode: 'CONVERSATION', from: 'MEMORY_SCOPE.CONVERSATION' },
  { typeCode: DictCodes.MEMORY_SCOPE, itemCode: 'PERSON', from: 'MEMORY_SCOPE.PERSON' },
  { typeCode: DictCodes.MEMORY_SCOPE, itemCode: 'TEAM', from: 'MEMORY_SCOPE.TEAM' },
  { typeCode: DictCodes.MEMORY_SCOPE, itemCode: 'PROJECT', from: 'MEMORY_SCOPE.PROJECT' },
  { typeCode: DictCodes.MEMORY_SCOPE, itemCode: 'PROJECT_USER', from: 'MEMORY_SCOPE.PROJECT_USER' },

  { typeCode: DictCodes.MEMORY_STATUS, itemCode: 'CANDIDATE', from: 'MEMORY_STATUS.CANDIDATE' },
  { typeCode: DictCodes.MEMORY_STATUS, itemCode: 'ACTIVE', from: 'MEMORY_STATUS.ACTIVE' },
  { typeCode: DictCodes.MEMORY_STATUS, itemCode: 'SUPERSEDED', from: 'MEMORY_STATUS.SUPERSEDED' },
  { typeCode: DictCodes.MEMORY_STATUS, itemCode: 'ARCHIVED', from: 'MEMORY_STATUS.ARCHIVED' },
  { typeCode: DictCodes.MEMORY_STATUS, itemCode: 'EXPIRED', from: 'MEMORY_STATUS.EXPIRED' },

  { typeCode: DictCodes.GRANT_MODE, itemCode: 'READ_ONLY', from: 'GRANT_MODE.READ_ONLY' },
  { typeCode: DictCodes.GRANT_MODE, itemCode: 'WRITE_ASK', from: 'GRANT_MODE.WRITE_ASK' },
  { typeCode: DictCodes.GRANT_MODE, itemCode: 'WRITE_AUTO', from: 'GRANT_MODE.WRITE_AUTO' },
  { typeCode: DictCodes.GRANT_MODE, itemCode: 'FULL_FS_READ', from: 'GRANT_MODE.FULL_FS_READ' },
];
