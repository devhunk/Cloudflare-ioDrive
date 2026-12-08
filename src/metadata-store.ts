// MetadataStore 抽象层
//
// 统一管理 ioDrive 的所有元数据（_config/、_shares/、_dl_logs/、_ul_logs/、
// _upload_keys/、_multipart/、_moderation_logs/），对上层代码屏蔽底层存储实现。
//
// 工厂函数 createMetadataStore(env) 要求 env.META_DB 存在：
//   - 有 META_DB -> D1MetadataStore
//   - 无 META_DB -> 抛出错误

import type { Env } from './types';

// 类别常量
export const CATEGORY = {
  CONFIG: 'config',
  SHARES: 'shares',
  DL_LOGS: 'dl_logs',
  UL_LOGS: 'ul_logs',
  UPLOAD_KEYS: 'upload_keys',
  MULTIPART: 'multipart',
  MODERATION_LOGS: 'moderation_logs',
} as const;

export type Category = typeof CATEGORY[keyof typeof CATEGORY];

// key 前缀到 category 的映射（用于 D1 索引）
const PREFIX_TO_CATEGORY: Array<[string, Category]> = [
  ['_config/', CATEGORY.CONFIG],
  ['_shares/', CATEGORY.SHARES],
  ['_dl_logs/', CATEGORY.DL_LOGS],
  ['_ul_logs/', CATEGORY.UL_LOGS],
  ['_upload_keys/', CATEGORY.UPLOAD_KEYS],
  ['_multipart/', CATEGORY.MULTIPART],
  ['_moderation_logs/', CATEGORY.MODERATION_LOGS],
];

export function deriveCategory(key: string): Category {
  for (const [prefix, cat] of PREFIX_TO_CATEGORY) {
    if (key.startsWith(prefix)) return cat;
  }
  return CATEGORY.CONFIG; // fallback
}

/**
 * 把前缀转成等价的索引范围 [lower, upper)。
 * 不使用 LIKE 'prefix%'：分片上传的 uploadId 很长，SQLite 会报
 * "LIKE or GLOB pattern too complex"；范围比较没有长度上限。
 */
export function prefixRange(prefix: string): { lower: string; upper: string } {
  if (prefix.length === 0) return { lower: '', upper: '\uffff' };
  const lastCode = prefix.charCodeAt(prefix.length - 1);
  // 末位已是最大码位时无法 +1，退化为 prefix + 最大字符
  if (lastCode >= 0xffff) return { lower: prefix, upper: prefix + '\uffff' };
  const upper = prefix.slice(0, -1) + String.fromCharCode(lastCode + 1);
  return { lower: prefix, upper };
}

// 抽取可索引字段
function extractIndexedFields(key: string, value: unknown): {
  category: Category;
  expires_at: number | null;
  key_path: string | null;
  time_ms: number | null;
  ip: string | null;
  label: string | null;
} {
  const category = deriveCategory(key);
  const record = typeof value === 'object' && value !== null
    ? value as Record<string, unknown>
    : {};
  const expiresAt = typeof record.expires === 'string' ? Date.parse(record.expires) : NaN;
  const timeMs = typeof record.time === 'string' ? Date.parse(record.time) : NaN;
  return {
    category,
    expires_at: Number.isFinite(expiresAt) ? Math.floor(expiresAt / 1000) : null,
    key_path: record.key ? String(record.key) : null,
    time_ms: Number.isFinite(timeMs) ? Math.floor(timeMs / 1000) : null,
    ip: record.ip ? String(record.ip) : null,
    label: record.label ? String(record.label) : null,
  };
}

// 读取存值时的统一解析策略：坏行（JSON 损坏）不再抛异常，而是返回 null 并告警一次。
// 旧实现在每个调用点各自 try/catch + console.warn；集中到这里，任何走 store 的
// 路由（含 /logs 列表、分片元数据、分享记录）都遵循同一 fail-soft 规则，
// 一条损坏行不会让整个请求 500。
function parseStoredValue<T>(key: string, raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    console.warn('metadata-store: 跳过无法解析的记录', key);
    return null;
  }
}

// ── 接口定义 ─────────────────────────────

export interface ListOptions {
  limit?: number;
  cursor?: string;
}

export interface ListResult {
  keys: string[];
  cursor?: string;
}

export interface MetadataStore {
  get<T = unknown>(key: string): Promise<T | null>;
  /**
   * 批量读取：一次 SELECT ... WHERE id IN (...) 取回多条记录，
   * 顺序与入参一致，不存在的 key 与解析失败的值返回 null。
   * 用于避免 list() 后逐 key get() 的 N+1（D1 subrequest 预算）。
   */
  getMany<T = unknown>(keys: string[]): Promise<Array<T | null>>;
  put(key: string, value: unknown): Promise<void>;
  incrementCounter<T = unknown>(key: string, field: string): Promise<T | null>;
  delete(key: string | string[]): Promise<void>;
  list(prefix: string, options?: ListOptions): Promise<ListResult>;
  listExpired(category: Category, nowSeconds: number, limit?: number): Promise<string[]>;
  /** 返回底层实现标识 */
  readonly kind: 'd1';
}



// ── D1 实现 ─────────────────────────────

interface KvRow {
  id: string;
  category: string;
  value: string;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  key_path: string | null;
  time_ms: number | null;
  ip: string | null;
  label: string | null;
}

export class D1MetadataStore implements MetadataStore {
  readonly kind = 'd1' as const;

  constructor(private db: D1Database) {}

  async get<T = unknown>(key: string): Promise<T | null> {
    const row = await this.db
      .prepare('SELECT value FROM kv WHERE id = ?')
      .bind(key)
      .first<{ value: string }>();
    if (!row) return null;
    return parseStoredValue<T>(key, row.value);
  }

  async getMany<T = unknown>(keys: string[]): Promise<Array<T | null>> {
    const unique = Array.from(new Set(keys));
    if (unique.length === 0) return [];

    // 每 50 个 key 合并成一条 IN 查询，把 subrequest 数量从 N 降到 ceil(N/50)，
    // 避免超出 D1 单次调用的 subrequest 预算
    const values = new Map<string, string>();
    for (let i = 0; i < unique.length; i += 50) {
      const batch = unique.slice(i, i + 50);
      const placeholders = batch.map(() => '?').join(',');
      const rows = await this.db
        .prepare(`SELECT id, value FROM kv WHERE id IN (${placeholders})`)
        .bind(...batch)
        .all<{ id: string; value: string }>()
        .then(result => result.results);
      for (const row of rows) values.set(row.id, row.value);
    }

    return keys.map(key => {
      const value = values.get(key);
      if (value === undefined) return null;
      return parseStoredValue<T>(key, value);
    });
  }

  async put(key: string, value: unknown): Promise<void> {
    const idx = extractIndexedFields(key, value);
    const json = JSON.stringify(value);
    await this.db
      .prepare(
        `INSERT INTO kv (id, category, value, expires_at, key_path, time_ms, ip, label)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           category = excluded.category,
           value = excluded.value,
           expires_at = excluded.expires_at,
           key_path = excluded.key_path,
           time_ms = excluded.time_ms,
           ip = excluded.ip,
           label = excluded.label,
           updated_at = unixepoch()`
      )
      .bind(
        key,
        idx.category,
        json,
        idx.expires_at,
        idx.key_path,
        idx.time_ms,
        idx.ip,
        idx.label
      )
      .run();
  }

  async incrementCounter<T = unknown>(key: string, field: string): Promise<T | null> {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(field)) throw new Error('Invalid counter field');
    const path = `$.${field}`;
    const row = await this.db
      .prepare(
        `UPDATE kv
         SET value = json_set(value, ?, COALESCE(json_extract(value, ?), 0) + 1),
             updated_at = unixepoch()
         WHERE id = ?
         RETURNING value`
      )
      .bind(path, path, key)
      .first<{ value: string }>();
    // 与 get / getMany 同一 fail-soft 规则：坏 JSON 返回 null 并告警，不抛给调用方
    return row ? parseStoredValue<T>(key, row.value) : null;
  }

  async delete(key: string | string[]): Promise<void> {
    const keys = Array.isArray(key) ? key : [key];
    if (keys.length === 0) return;
    // 分批删除，每批最多 100 个
    for (let i = 0; i < keys.length; i += 100) {
      const batch = keys.slice(i, i + 100);
      const placeholders = batch.map(() => '?').join(',');
      await this.db
        .prepare(`DELETE FROM kv WHERE id IN (${placeholders})`)
        .bind(...batch)
        .run();
    }
  }

  async list(prefix: string, options: ListOptions = {}): Promise<ListResult> {
    const limit = options.limit ?? 1000;
    const cursor = options.cursor; // 上次返回的最大 id
    const range = prefixRange(prefix);

    // 用范围查询而不是 LIKE 'prefix%'：分片上传的 uploadId 很长（R2 生成的
    // uploadId 可达 180+ 字符，加上 '/parts/' 后 prefix 超过 45 字符），SQLite 的
    // LIKE 会报 "LIKE or GLOB pattern too complex: SQLITE_ERROR"，导致分片元数据
    // 永远删不掉。id >= prefix AND id < upper 与其语义等价且无长度上限。
    let rows: Array<{ id: string }>;
    if (cursor) {
      rows = await this.db
        .prepare(
          `SELECT id FROM kv WHERE id >= ? AND id < ? AND id > ?
           ORDER BY id LIMIT ?`
        )
        .bind(range.lower, range.upper, cursor, limit)
        .all<{ id: string }>()
        .then(r => r.results);
    } else {
      rows = await this.db
        .prepare(
          `SELECT id FROM kv WHERE id >= ? AND id < ?
           ORDER BY id LIMIT ?`
        )
        .bind(range.lower, range.upper, limit)
        .all<{ id: string }>()
        .then(r => r.results);
    }

    const keys = rows.map(r => r.id);
    const nextCursor = keys.length === limit ? keys[keys.length - 1] : undefined;
    return { keys, cursor: nextCursor };
  }

  async listExpired(category: Category, nowSeconds: number, limit = 10): Promise<string[]> {
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), 100));
    const rows = await this.db
      .prepare(
        `SELECT id FROM kv
         WHERE category = ? AND expires_at IS NOT NULL AND expires_at <= ?
         ORDER BY expires_at ASC LIMIT ?`
      )
      .bind(category, Math.floor(nowSeconds), safeLimit)
      .all<{ id: string }>()
      .then(result => result.results);
    return rows.map(row => row.id);
  }
}

// ── 工厂函数 ─────────────────────────────

export function createMetadataStore(env: Env): MetadataStore {
  if (!env.META_DB) {
    throw new Error('META_DB (D1) binding is required. Please configure [[d1_databases]] in wrangler.toml.');
  }
  return new D1MetadataStore(env.META_DB);
}
