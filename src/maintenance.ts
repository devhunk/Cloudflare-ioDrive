// 定时维护任务（Cron Trigger）
//
// Cloudflare Cron 每 30 分钟触发一次 scheduled()，这里集中处理所有"过期即垃圾"
// 的元数据，避免它们永久占用 R2 存储与 D1 行数：
//
//   1. 过期分片上传会话 —— 调用 multipart.ts 的 cleanupExpiredMultipartUploads，
//      它会 abort 掉 R2 / S3 上未完成的分片上传并删除会话及其分片元数据。
//   2. 无法完成的 `_multipart/` 残留 —— 会话记录已损坏（缺少 key / expires）时
//      永远无法 abort，属于死记录，直接清掉；同时清理父会话已不存在的孤儿分片行。
//      仍然可用的会话不会被删除，交给下一轮重试。
//   3. 过期日志 —— `_ul_logs/`、`_dl_logs/`、`_moderation_logs/` 中 expires_at
//      已到期的行（写入时带 expires 字段，见 upload-logs.ts / download.ts）。
//
// 约束：单次运行最多删除固定数量的行（D1 每次调用有 subrequest 预算），
// 所有循环都是有界的，绝不 while 全表扫描。

import type { Env } from './types';
import { createStorageEngine, type StorageEngine } from './storage-engine';
import { cleanupExpiredMultipartUploads } from './multipart';
import { CATEGORY, createMetadataStore, type Category, type MetadataStore } from './metadata-store';

const MULTIPART_PREFIX = '_multipart/';
const PART_SEGMENT = '/parts/';

// 单次运行最多删除的过期日志行数（跨类别共享总预算）
const MAX_EXPIRED_LOG_DELETIONS = 300;
// listExpired 单页大小（metadata-store 内部夹到 100）
const EXPIRED_LOG_BATCH = 100;
// 轮询轮数上限：每轮每个类别最多删一页（100 行）。
// 300 的预算下 3 轮就能用满，给 1 轮余量；轮数固定 → 绝不随表内行数增长。
const EXPIRED_LOG_MAX_PASSES = 4;
// 每轮最多删除的损坏分片会话行数
const LEFTOVER_MULTIPART_LIMIT = 20;
// 每轮扫描的分片元数据行数上限（一页）
const ORPHAN_PART_SCAN_LIMIT = 200;
// 每轮最多扫描的页数：有界，不随表增长（2 × 200 = 400 行/轮）
const ORPHAN_PART_SCAN_PAGES = 2;
// 每轮最多清理的孤儿分片行数
const ORPHAN_PART_DELETION_BUDGET = 100;

// 带 TTL 的日志类别（写入时设置了 expires 字段）
const EXPIRED_LOG_CATEGORIES: Array<[Category, string]> = [
  [CATEGORY.UL_LOGS, '_ul_logs'],
  [CATEGORY.DL_LOGS, '_dl_logs'],
  [CATEGORY.MODERATION_LOGS, '_moderation_logs'],
];

export interface MaintenanceResult {
  /** cleanupExpiredMultipartUploads 成功清理的会话数 */
  multipartCleaned: number;
  /** 损坏/无法重试的分片会话被删除数 */
  multipartLeftoversPurged: number;
  /** 父会话已不存在的孤儿分片行被删除数 */
  orphanPartsPurged: number;
  /** 过期日志删除数（按类别统计） */
  logsPurged: Record<string, number>;
  /** 过期日志删除总数 */
  logDeletions: number;
  /** 实际使用的存储后端 */
  storage: 'r2' | 's3' | 'unavailable';
  /** 本轮遇到的错误（不会中断其他清理步骤） */
  errors: string[];
  durationMs: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 会话记录是否还可以交给 retry 处理（有 key 和 expires 才能 abort 存储端） */
function isRetryableSession(metadata: unknown): boolean {
  if (typeof metadata !== 'object' || metadata === null) return false;
  const record = metadata as Record<string, unknown>;
  const key = typeof record.key === 'string' ? record.key.trim() : '';
  if (!key) return false;
  return typeof record.expires === 'string' && Number.isFinite(Date.parse(record.expires));
}

/**
 * 清理 `cleanupExpiredMultipartUploads` 无法完成的 `_multipart/` 残留：
 *   - 会话行损坏（缺 key / expires，或 JSON 无法解析）→ 永远无法 abort 存储端，属于
 *     死记录，直接删；
 *   - 分片行的父会话不存在或已损坏 → 孤儿，永远不会被 abort 流程触及，直接删。
 * 可重试的会话（有 key + expires）保持原样，交给 cleanupExpiredMultipartUploads
 * 或下一轮重试，绝不在此处删掉尚未 abort 的存储分片。
 *
 * 注意：不能用 listExpired 找损坏会话 —— 缺 expires 的记录 expires_at 为 NULL，
 * 而 listExpired 只返回 expires_at IS NOT NULL 的行。因此按前缀有界扫描一页，
 * 再用 getMany 一次取回候选会话行，判断哪些仍可重试。
 */
async function purgeMultipartLeftovers(meta: MetadataStore): Promise<{
  corruptSessions: number;
  orphanParts: number;
}> {
  const sessionKeys: string[] = [];
  const partKeys: string[] = [];

  // 按 id 分页扫描，页数有界；分片行排在各自会话行之后，单页容易被大量存活
  // 会话行稀释，所以用固定页数预算（而不是 while 到底）。
  let cursor: string | undefined;
  for (let page = 0; page < ORPHAN_PART_SCAN_PAGES; page++) {
    const result = await meta.list(MULTIPART_PREFIX, { limit: ORPHAN_PART_SCAN_LIMIT, cursor });
    for (const key of result.keys) {
      const uploadId = key.slice(MULTIPART_PREFIX.length);
      // 分片行形如 _multipart/<uploadId>/parts/...，其余为会话行
      if (key.includes(PART_SEGMENT) || uploadId.includes('/')) partKeys.push(key);
      else sessionKeys.push(key);
    }
    cursor = result.cursor;
    if (!cursor) break;
  }

  // 需要判定存活状态的会话：本页出现的会话行 + 分片行所属的父会话
  // （父会话可能落在扫描区间之外，必须显式查，不能只凭扫描结果推断，
  //  否则会误删存活会话的分片）
  const parentKeys = partKeys.map(key => key.slice(0, key.indexOf(PART_SEGMENT)));
  const candidates = Array.from(new Set([...sessionKeys, ...parentKeys]));

  const liveSessions = new Set<string>();
  if (candidates.length > 0) {
    const records = await meta.getMany<unknown>(candidates);
    records.forEach((record, index) => {
      if (isRetryableSession(record)) liveSessions.add(candidates[index]);
    });
  }

  // 损坏会话：扫描到的、不可重试的会话行
  const corruptSessions = sessionKeys
    .filter(key => !liveSessions.has(key))
    .slice(0, LEFTOVER_MULTIPART_LIMIT);

  // 孤儿分片行：父会话不可重试（不存在 / 损坏 / 已被上面选中删除）
  const orphanParts = partKeys
    .filter(key => !liveSessions.has(key.slice(0, key.indexOf(PART_SEGMENT))))
    .slice(0, ORPHAN_PART_DELETION_BUDGET);

  const toDelete = [...corruptSessions, ...orphanParts];
  if (toDelete.length > 0) await meta.delete(toDelete);

  return { corruptSessions: corruptSessions.length, orphanParts: orphanParts.length };
}

/**
 * 有界地删除过期日志行，总量不超过 MAX_EXPIRED_LOG_DELETIONS。
 *
 * 按类别轮询（round-robin）而不是把一个类别抽干再下一个：每轮每个类别最多取一页
 * （EXPIRED_LOG_BATCH）。否则持续的上传会把 `_ul_logs/` 永远排在前面，把 300 的
 * 全局预算全部吃掉，`_dl_logs/` 与 `_moderation_logs/` 永远不会被清理。
 * 轮数固定（EXPIRED_LOG_MAX_PASSES），每轮请求数 = 类别数，总量仍 ≤ 300。
 */
async function purgeExpiredLogs(
  meta: MetadataStore,
  nowSeconds: number,
  result: MaintenanceResult,
): Promise<void> {
  let remaining = MAX_EXPIRED_LOG_DELETIONS;
  for (const [, label] of EXPIRED_LOG_CATEGORIES) result.logsPurged[label] = 0;

  for (let pass = 0; pass < EXPIRED_LOG_MAX_PASSES && remaining > 0; pass++) {
    let progressed = false;
    for (const [category, label] of EXPIRED_LOG_CATEGORIES) {
      if (remaining <= 0) break;
      const limit = Math.min(EXPIRED_LOG_BATCH, remaining);
      const keys = await meta.listExpired(category, nowSeconds, limit);
      if (keys.length === 0) continue;
      await meta.delete(keys);
      result.logsPurged[label] += keys.length;
      result.logDeletions += keys.length;
      remaining -= keys.length;
      progressed = true;
    }
    // 一轮下来三个类别都空了 → 提前结束（不是终止条件，只是省查询）
    if (!progressed) break;
  }
}

/**
 * Cron 入口：一次运行完成所有过期数据清理，返回计数并以单行结构化 JSON 记录。
 * 任何单个步骤失败都只记录错误，不影响其他步骤，也不向 Worker 抛出。
 */
export async function runMaintenance(env: Env): Promise<MaintenanceResult> {
  const startedAt = Date.now();
  const nowSeconds = Math.floor(startedAt / 1000);
  const result: MaintenanceResult = {
    multipartCleaned: 0,
    multipartLeftoversPurged: 0,
    orphanPartsPurged: 0,
    logsPurged: {},
    logDeletions: 0,
    storage: 'unavailable',
    errors: [],
    durationMs: 0,
  };

  let meta: MetadataStore | null = null;
  try {
    meta = createMetadataStore(env);
  } catch (error) {
    result.errors.push(`metadata-store: ${errorMessage(error)}`);
  }

  if (meta) {
    // 1. 过期分片上传会话（需要存储后端才能 abort）
    let engine: StorageEngine | null = null;
    try {
      engine = await createStorageEngine(env);
      result.storage = engine.kind;
    } catch (error) {
      result.errors.push(`storage-engine: ${errorMessage(error)}`);
    }

    if (engine) {
      try {
        // 传入同一个数组：单个会话 abort 失败会带 uploadId 进 errors[]，
        // 不再只写 console.error（否则卡住的 abort 在定时任务日志里不可见）
        result.multipartCleaned = await cleanupExpiredMultipartUploads(env, engine, {
          errors: result.errors,
        });
      } catch (error) {
        result.errors.push(`multipart-cleanup: ${errorMessage(error)}`);
      }
    }

    // 2. `_multipart/` 残留：损坏的会话行 + 孤儿分片行
    try {
      const leftovers = await purgeMultipartLeftovers(meta);
      result.multipartLeftoversPurged = leftovers.corruptSessions;
      result.orphanPartsPurged = leftovers.orphanParts;
    } catch (error) {
      result.errors.push(`multipart-leftovers: ${errorMessage(error)}`);
    }

    // 3. 过期日志
    try {
      await purgeExpiredLogs(meta, nowSeconds, result);
    } catch (error) {
      result.errors.push(`log-cleanup: ${errorMessage(error)}`);
    }
  }

  result.durationMs = Date.now() - startedAt;

  console.log(JSON.stringify({
    message: 'maintenance run',
    multipartCleaned: result.multipartCleaned,
    multipartLeftoversPurged: result.multipartLeftoversPurged,
    orphanPartsPurged: result.orphanPartsPurged,
    logDeletions: result.logDeletions,
    logsPurged: result.logsPurged,
    storage: result.storage,
    errors: result.errors,
    durationMs: result.durationMs,
  }));

  return result;
}
