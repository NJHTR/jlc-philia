/**
 * 字典：所有"类别/状态"的定义源。
 *
 * 设计文档 §11：
 * - 三级标识：id（关联）/ code（机器码，不可变）/ name（展示，可改）
 * - 命名空间前缀用于多模块扩展
 * - 排序必须 (sortOrder, id) 才是稳定的
 * - 启动时校验：代码里声明的 (typeCode, itemCode) 缺失即**拒绝启动**
 *
 * 为什么 fail-fast 而不是告警：
 * 字典缺失会导致业务写入脏数据（比如写入一个不存在的状态码）。
 * 运行时拼写错误的排查成本远高于启动失败。
 */

import { readTextFile } from './fsx.js';

export interface DictItem {
  /** 类型内唯一，发布后不可改 */
  code: string;
  /** 展示名，可改 */
  displayName: string;
  /** 稳定排序的关键字；并列时用序号决胜 */
  sortOrder: number;
  enabled: boolean;
  /** 颜色/图标/严重度等，替代前端硬编码 */
  attributes?: Record<string, unknown>;
}

export interface DictType {
  /** 全局唯一，如 agent.disposition */
  code: string;
  /** 命名空间前缀，如 agent */
  namespace: string;
  displayName: string;
  sortOrder: number;
  extensible: boolean;
  items: DictItem[];
}

export interface Dictionary {
  version: number;
  types: DictType[];
}

export interface DictIndex {
  /** typeCode → itemCode → item */
  byType: Map<string, Map<string, DictItem>>;
  /** typeCode → 按 (sortOrder, 原序) 排好的项 */
  ordered: Map<string, DictItem[]>;
}

export class DictionaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DictionaryError';
  }
}

export function parseDictionary(raw: string, source = '<inline>'): Dictionary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DictionaryError(`字典不是合法 JSON：${source}`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new DictionaryError(`字典结构非法：${source}`);
  }
  const record = parsed as Record<string, unknown>;
  const types = record['types'];
  if (!Array.isArray(types)) {
    throw new DictionaryError(`字典缺少 types 数组：${source}`);
  }

  const seenTypes = new Set<string>();
  const parsedTypes: DictType[] = types.map((item, index) => {
    if (typeof item !== 'object' || item === null) {
      throw new DictionaryError(`types[${index}] 不是对象：${source}`);
    }
    const t = item as Record<string, unknown>;
    const code = requireString(t['code'], `types[${index}].code`, source);
    const namespace = requireString(t['namespace'], `types[${index}].namespace`, source);
    if (seenTypes.has(code)) {
      throw new DictionaryError(`字典类型 code 重复：${code}（${source}）`);
    }
    // 前缀必须与命名空间一致，否则"命名空间"就只是个装饰字段
    if (!code.startsWith(`${namespace}.`)) {
      throw new DictionaryError(
        `类型 ${code} 的 code 必须以命名空间前缀「${namespace}.」开头（${source}）`,
      );
    }
    seenTypes.add(code);

    const rawItems = t['items'];
    if (!Array.isArray(rawItems)) {
      throw new DictionaryError(`类型 ${code} 缺少 items 数组（${source}）`);
    }
    const seenItems = new Set<string>();
    const items: DictItem[] = rawItems.map((rawItem, itemIndex) => {
      if (typeof rawItem !== 'object' || rawItem === null) {
        throw new DictionaryError(`类型 ${code} 的 items[${itemIndex}] 不是对象（${source}）`);
      }
      const i = rawItem as Record<string, unknown>;
      const itemCode = requireString(i['code'], `${code}.items[${itemIndex}].code`, source);
      if (seenItems.has(itemCode)) {
        throw new DictionaryError(`类型 ${code} 的 item code 重复：${itemCode}（${source}）`);
      }
      seenItems.add(itemCode);
      const parsedItem: DictItem = {
        code: itemCode,
        displayName: requireString(i['displayName'], `${code}.${itemCode}.displayName`, source),
        sortOrder: typeof i['sortOrder'] === 'number' ? (i['sortOrder'] as number) : 0,
        enabled: i['enabled'] === undefined ? true : Boolean(i['enabled']),
      };
      const attributes = i['attributes'];
      if (typeof attributes === 'object' && attributes !== null && !Array.isArray(attributes)) {
        parsedItem.attributes = attributes as Record<string, unknown>;
      }
      return parsedItem;
    });

    return {
      code,
      namespace,
      displayName: requireString(t['displayName'], `types[${index}].displayName`, source),
      sortOrder: typeof t['sortOrder'] === 'number' ? (t['sortOrder'] as number) : 0,
      extensible: t['extensible'] === undefined ? true : Boolean(t['extensible']),
      items,
    };
  });

  return {
    version: typeof record['version'] === 'number' ? (record['version'] as number) : 1,
    types: parsedTypes,
  };
}

function requireString(value: unknown, field: string, source: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new DictionaryError(`字段 ${field} 必须是非空字符串（${source}）`);
  }
  return value.trim();
}

export async function loadDictionary(filePath: string): Promise<Dictionary> {
  const raw = await readTextFile(filePath);
  if (raw === null) throw new DictionaryError(`字典文件不存在：${filePath}`);
  return parseDictionary(raw, filePath);
}

/**
 * 建索引。
 * 排序用 (sortOrder, 原始下标)：显式带上决胜项，否则同序号时顺序不确定，
 * 列表每次刷新都会抖动（设计文档 §11.4）。
 */
export function buildIndex(dict: Dictionary): DictIndex {
  const byType = new Map<string, Map<string, DictItem>>();
  const ordered = new Map<string, DictItem[]>();
  for (const type of dict.types) {
    const items = new Map<string, DictItem>();
    for (const item of type.items) items.set(item.code, item);
    byType.set(type.code, items);

    const stable = type.items
      .map((item, index) => ({ item, index }))
      .sort((a, b) => a.item.sortOrder - b.item.sortOrder || a.index - b.index)
      .map((entry) => entry.item);
    ordered.set(type.code, stable);
  }
  return { byType, ordered };
}

/** 取某类型的项，按稳定顺序。类型不存在直接抛错。 */
export function itemsOf(index: DictIndex, typeCode: string): DictItem[] {
  const items = index.ordered.get(typeCode);
  if (!items) throw new DictionaryError(`未知字典类型：${typeCode}`);
  return items;
}

/** 取单个项。缺失即抛错，不返回 undefined。 */
export function itemOf(index: DictIndex, typeCode: string, itemCode: string): DictItem {
  const items = index.byType.get(typeCode);
  if (!items) throw new DictionaryError(`未知字典类型：${typeCode}`);
  const item = items.get(itemCode);
  if (!item) {
    throw new DictionaryError(`字典类型 ${typeCode} 中不存在项：${itemCode}`);
  }
  return item;
}

export interface DeclaredCode {
  typeCode: string;
  itemCode: string;
  /** 声明来源，用于报错定位，如 "DictCodes.AGENT_DISPOSITION_PENDING" */
  from: string;
}

export interface ValidationReport {
  checked: number;
  missing: DeclaredCode[];
  unknownTypes: string[];
}

/**
 * 校验代码里声明的字典项全部存在。
 * 返回报告；调用方决定是拒绝启动还是仅告警（默认拒绝，见 assertDictionaryContract）。
 */
export function validateDeclared(index: DictIndex, declared: readonly DeclaredCode[]): ValidationReport {
  const missing: DeclaredCode[] = [];
  const unknownTypes = new Set<string>();
  for (const entry of declared) {
    const items = index.byType.get(entry.typeCode);
    if (!items) {
      unknownTypes.add(entry.typeCode);
      missing.push(entry);
      continue;
    }
    if (!items.has(entry.itemCode)) missing.push(entry);
  }
  return { checked: declared.length, missing, unknownTypes: [...unknownTypes] };
}

/**
 * 启动校验：缺失即抛错，拒绝启动。
 * 错误信息聚合全部缺失项，避免"改一个报一个"的低效排查。
 */
export function assertDictionaryContract(
  dict: Dictionary,
  declared: readonly DeclaredCode[],
): DictIndex {
  const index = buildIndex(dict);
  const report = validateDeclared(index, declared);
  if (report.missing.length === 0) return index;

  const lines = report.missing.map((m) => `  - ${m.typeCode} / ${m.itemCode}  （声明于 ${m.from}）`);
  const typeHint =
    report.unknownTypes.length > 0
      ? `\n未知类型：${report.unknownTypes.join(', ')}`
      : '';
  throw new DictionaryError(
    `字典契约校验失败（共 ${report.missing.length} 项缺失，已检查 ${report.checked} 项）：` +
      `${typeHint}\n${lines.join('\n')}\n` +
      '请先在字典中补齐这些项，或在代码中移除对应声明。',
  );
}
