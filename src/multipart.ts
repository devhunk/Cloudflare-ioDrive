import type { Env, UploadPart, UploadLogEntry } from './types';
import type { S3Config } from './s3-upload';
import { s3AbortMultipart, s3CompleteMultipart, s3CreateMultipart, s3UploadPart } from './s3-upload';
import type { StorageEngine } from './storage-engine';
import { CATEGORY, createMetadataStore, type MetadataStore } from './metadata-store';
import { getAllS3ConfigsAsync } from './storage';
import { assertSafeStorageKey } from './storage-path';
import { errorMessage } from './errors';

const MULTIPART_PREFIX = '_multipart/';
export const MULTIPART_PART_SIZE = 20 * 1024 * 1024;
export const MULTIPART_MAX_PARTS = 10_000;
const MULTIPART_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
// 单轮最多成功清理的过期会话数（真正的清理工作配额，保持不变）
const EXPIRED_MULTIPART_CLEANUP_LIMIT = 4;
// 单轮扫描窗口：比成功配额大，避免少数永远无法 abort 的会话（例如 R2 / S3 上
// uploadId 已不存在）长期占满配额，把排在后面的可清理会话永久挡住。
// listExpired 内部把 limit 夹到 100，这里用满，让"被跳过的毒行"上限尽可能大。
const EXPIRED_MULTIPART_SCAN_LIMIT = 100;
// 单轮 abort 尝试的 fetch 预算（免费的 50 subrequest/次调用中留给 S3 的额度）。
// 一次 abort 会为每个"实际有同步上传"的后端各发 1 次 fetch（S3 主后端另有 1 次），
// 所以不能按"尝试次数"封顶，而要把每次尝试的真实 fetch 成本记进预算，
// 保证每轮 fetch 总数 ≤ 8、与配置的后端数量无关。
// 不涉及 fetch 时（纯 R2 binding）abort 不计 subrequest，可尝试完整个扫描窗口。
const EXPIRED_MULTIPART_FETCH_BUDGET = 8;
// 单轮 abort 尝试上限（含失败，不占成功配额），仅用于纯 R2 路径的有界保证；
// 一旦涉及 S3 fetch，真正的约束是下面的 fetch 预算。
const EXPIRED_MULTIPART_ATTEMPT_LIMIT = EXPIRED_MULTIPART_SCAN_LIMIT;
// 轮转指针的存放位置（单个 D1 行，每轮 1 次读 + 1 次写）。listExpired 固定按
// expires_at ASC 返回；如果一轮的 fetch 预算只够尝试 1 条（例如每条成本 5、预算 8），
// 排在第二位的会话在任何一轮都轮不到（skip 只能救成本为 0 的会话）。因此每轮从
// 上一轮"最后一个被尝试的位置之后"开始扫：每轮推进一段，任何一条最终都会轮到。
const MULTIPART_ROTATION_KEY = '_config/multipart-rotation';

export interface MultipartAccess {
  token?: string;
  requireCapability?: boolean;
}

export interface MultipartMetadata {
  key: string;
  filename: string;
  created: string;
  syncUploadIds: Record<string, string>;
  // Compatibility with sessions created by older releases.
  s3UploadIds?: Record<string, string>;
  source?: UploadLogEntry['source'];
  uploadKeyId?: string;
  uploadKeyLabel?: string;
  expectedSize?: number;
  expires?: string;
  capabilityHash?: string;
}

function metadataKey(uploadId: string): string {
  return MULTIPART_PREFIX + uploadId;
}

function partPrefix(uploadId: string): string {
  return metadataKey(uploadId) + '/parts/';
}

function syncPartKey(uploadId: string, config: S3Config, partNumber: number): string {
  return `${partPrefix(uploadId)}${encodeURIComponent(backendId(config))}/${partNumber}`;
}

function backendId(config: S3Config): string {
  return `${config.endpoint}/${config.bucket}`;
}

async function getSyncConfigs(env: Env, engine: StorageEngine): Promise<S3Config[]> {
  const configs = await getAllS3ConfigsAsync(env);
  return engine.kind === 'r2' ? configs : configs.slice(1);
}

async function getPrimaryUploadId(
  env: Env,
  engine: StorageEngine,
  metadata: MultipartMetadata,
  uploadId: string,
  knownPrimary?: S3Config,
): Promise<string> {
  if (engine.kind !== 's3' || !metadata.s3UploadIds) return uploadId;
  const primary = knownPrimary ?? (await getAllS3ConfigsAsync(env))[0];
  return primary ? metadata.s3UploadIds[primary.bucket] || uploadId : uploadId;
}

function getSyncUploadId(metadata: MultipartMetadata, config: S3Config): string | undefined {
  return metadata.syncUploadIds?.[backendId(config)] || metadata.s3UploadIds?.[config.bucket];
}

/**
 * 估算一次 abort 会发出的 fetch 数量（只有 fetch 才计 subrequest，R2 binding 不计）：
 *   - S3 主后端：1 次（uploadId 与主后端记录的 id 不同时再 +1）；
 *   - 每个真正有同步上传 id 的后端：1 次。
 * 用于把"每轮 fetch 总数 ≤ 预算"变成可计算的算术，而不是按尝试次数拍脑袋封顶。
 */
function fetchCostOf(
  engine: StorageEngine,
  uploadId: string,
  metadata: MultipartMetadata,
  primary: S3Config | undefined,
  syncConfigs: S3Config[],
): number {
  let cost = 0;
  if (engine.kind === 's3') {
    cost = 1;
    const primaryUploadId = primary ? metadata.s3UploadIds?.[primary.bucket] || uploadId : uploadId;
    if (primaryUploadId !== uploadId) cost++;
  }
  for (const config of syncConfigs) {
    if (getSyncUploadId(metadata, config)) cost++;
  }
  return cost;
}

async function loadMultipartMetadata(env: Env, uploadId: string): Promise<MultipartMetadata> {
  const metadata = await createMetadataStore(env).get<MultipartMetadata>(metadataKey(uploadId));
  if (!metadata) throw new Error('分片上传会话不存在或已过期');
  return metadata;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function createMultipartCapability(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export async function hashMultipartCapability(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return bytesToHex(new Uint8Array(digest));
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

async function assertMultipartAccess(
  metadata: MultipartMetadata,
  access: MultipartAccess = {},
  allowExpired = false,
): Promise<void> {
  if (!metadata.capabilityHash) {
    if (access.requireCapability) throw new Error('分片上传会话凭证无效');
  } else {
    if (!access.token) throw new Error('缺少分片上传会话凭证');
    const actualHash = await hashMultipartCapability(access.token);
    if (!constantTimeEqual(metadata.capabilityHash, actualHash)) {
      throw new Error('分片上传会话凭证无效');
    }
  }
  if (!allowExpired && metadata.expires && Date.parse(metadata.expires) <= Date.now()) {
    throw new Error('分片上传会话已过期');
  }
}

function expectedPartCount(expectedSize: number): number {
  return Math.ceil(expectedSize / MULTIPART_PART_SIZE);
}

function assertExpectedPart(metadata: MultipartMetadata, partNumber: number, byteLength: number): void {
  if (!metadata.expectedSize) return;
  const count = expectedPartCount(metadata.expectedSize);
  if (partNumber > count) throw new Error('分片编号超出文件范围');
  const expectedBytes = partNumber === count
    ? metadata.expectedSize - (count - 1) * MULTIPART_PART_SIZE
    : MULTIPART_PART_SIZE;
  if (byteLength !== expectedBytes) throw new Error('分片大小与声明的文件大小不匹配');
}

function assertExpectedParts(metadata: MultipartMetadata, parts: UploadPart[]): void {
  if (!metadata.expectedSize) return;
  const count = expectedPartCount(metadata.expectedSize);
  if (parts.length !== count || parts.some((part, index) => part.partNumber !== index + 1)) {
    throw new Error('分片列表与声明的文件大小不匹配');
  }
}

async function deleteMultipartState(env: Env, uploadId: string): Promise<void> {
  const meta = createMetadataStore(env);
  const prefix = partPrefix(uploadId);
  let cursor: string | undefined;
  do {
    const page = await meta.list(prefix, { limit: 1000, cursor });
    if (page.keys.length) await meta.delete(page.keys);
    cursor = page.cursor;
  } while (cursor);
  await meta.delete(metadataKey(uploadId));
}

function validateParts(parts: UploadPart[]): UploadPart[] {
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > MULTIPART_MAX_PARTS) {
    throw new Error('分片列表无效');
  }
  const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  const seen = new Set<number>();
  for (const part of sorted) {
    if (!Number.isInteger(part.partNumber) || part.partNumber < 1 || part.partNumber > MULTIPART_MAX_PARTS || typeof part.etag !== 'string' || !part.etag || seen.has(part.partNumber)) {
      throw new Error('分片列表无效');
    }
    seen.add(part.partNumber);
  }
  return sorted;
}

export async function startMultipartUpload(
  env: Env,
  engine: StorageEngine,
  key: string,
  filename: string,
  contentType: string,
  extra: Pick<MultipartMetadata, 'source' | 'uploadKeyId' | 'uploadKeyLabel' | 'expectedSize' | 'capabilityHash'> = {},
): Promise<string> {
  assertSafeStorageKey(key);
  const primary = await engine.createMultipartUpload(key, { contentType });
  const createdSync: Array<{ config: S3Config; uploadId: string }> = [];

  try {
    for (const config of await getSyncConfigs(env, engine)) {
      const uploadId = await s3CreateMultipart(config, key, contentType);
      if (!uploadId) throw new Error(`无法初始化同步存储 ${config.bucket}`);
      createdSync.push({ config, uploadId });
    }

    const syncUploadIds = Object.fromEntries(
      createdSync.map(({ config, uploadId }) => [backendId(config), uploadId]),
    );
    await createMetadataStore(env).put(metadataKey(primary.uploadId), {
      key,
      filename,
      created: new Date().toISOString(),
      expires: new Date(Date.now() + MULTIPART_SESSION_TTL_MS).toISOString(),
      syncUploadIds,
      ...extra,
    } satisfies MultipartMetadata);
    return primary.uploadId;
  } catch (error) {
    await Promise.allSettled([
      primary.abort(),
      ...createdSync.map(({ config, uploadId }) => s3AbortMultipart(config, key, uploadId)),
    ]);
    throw error;
  }
}

export async function uploadMultipartPart(
  env: Env,
  engine: StorageEngine,
  uploadId: string,
  key: string,
  partNumber: number,
  data: ArrayBuffer,
  access: MultipartAccess = {},
): Promise<UploadPart> {
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MULTIPART_MAX_PARTS) {
    throw new Error('分片编号无效');
  }
  if (data.byteLength === 0 || data.byteLength > MULTIPART_PART_SIZE) {
    throw new Error('分片大小无效');
  }

  const metadata = await loadMultipartMetadata(env, uploadId);
  if (metadata.key !== key) throw new Error('分片上传路径不匹配');
  await assertMultipartAccess(metadata, access);
  assertExpectedPart(metadata, partNumber, data.byteLength);
  assertSafeStorageKey(metadata.key);

  const primaryUploadId = await getPrimaryUploadId(env, engine, metadata, uploadId);
  const primaryPart = await engine.resumeMultipartUpload(metadata.key, primaryUploadId).uploadPart(partNumber, data);
  const meta = createMetadataStore(env);
  for (const config of await getSyncConfigs(env, engine)) {
    const syncUploadId = getSyncUploadId(metadata, config);
    if (!syncUploadId) continue;
    const etag = await s3UploadPart(config, metadata.key, syncUploadId, partNumber, data);
    if (!etag) throw new Error(`同步存储 ${config.bucket} 的分片上传失败`);
    await meta.put(syncPartKey(uploadId, config, partNumber), { partNumber, etag } satisfies UploadPart);
  }
  return primaryPart;
}

export async function completeMultipartUpload(
  env: Env,
  engine: StorageEngine,
  uploadId: string,
  key: string,
  parts: UploadPart[],
  access: MultipartAccess = {},
): Promise<{ object: { key: string; size: number }; metadata: MultipartMetadata; syncFailures: string[] }> {
  const metadata = await loadMultipartMetadata(env, uploadId);
  if (metadata.key !== key) throw new Error('分片上传路径不匹配');
  await assertMultipartAccess(metadata, access);
  assertSafeStorageKey(metadata.key);
  const validatedParts = validateParts(parts);
  assertExpectedParts(metadata, validatedParts);

  const primaryUploadId = await getPrimaryUploadId(env, engine, metadata, uploadId);
  const object = await engine.resumeMultipartUpload(metadata.key, primaryUploadId).complete(validatedParts);
  const syncFailures: string[] = [];
  const meta = createMetadataStore(env);
  for (const config of await getSyncConfigs(env, engine)) {
    const syncUploadId = getSyncUploadId(metadata, config);
    if (!syncUploadId) continue;
    try {
      const syncParts = await Promise.all(
        validatedParts.map(part => meta.get<UploadPart>(syncPartKey(uploadId, config, part.partNumber))),
      );
      if (metadata.syncUploadIds?.[backendId(config)] && syncParts.some(part => !part)) {
        throw new Error(`同步存储 ${config.bucket} 缺少分片元数据`);
      }
      const completedParts = syncParts.map((part, index) => part || validatedParts[index]);
      const completed = await s3CompleteMultipart(config, metadata.key, syncUploadId, completedParts);
      if (!completed) throw new Error(`同步存储 ${config.bucket} 合并失败`);
    } catch {
      syncFailures.push(config.bucket);
      await s3AbortMultipart(config, metadata.key, syncUploadId).catch(() => false);
    }
  }

  // Older S3 sessions created an unused primary upload before recording the
  // actual primary S3 upload ID. Abort that orphan after the real upload ends.
  if (primaryUploadId !== uploadId) {
    await engine.resumeMultipartUpload(metadata.key, uploadId).abort().catch(() => undefined);
  }

  await deleteMultipartState(env, uploadId);
  return { object, metadata, syncFailures };
}

async function abortMultipartResources(
  env: Env,
  engine: StorageEngine,
  uploadId: string,
  metadata: MultipartMetadata,
  preloaded?: { syncConfigs: S3Config[]; primary?: S3Config },
): Promise<void> {
  const primaryUploadId = await getPrimaryUploadId(env, engine, metadata, uploadId, preloaded?.primary);
  const tasks: Array<Promise<unknown>> = [engine.resumeMultipartUpload(metadata.key, primaryUploadId).abort()];
  if (primaryUploadId !== uploadId) {
    tasks.push(engine.resumeMultipartUpload(metadata.key, uploadId).abort());
  }
  // 批量清理时由调用方传入已读取的存储配置，避免每次 abort 都重复查一次 D1
  const syncConfigs = preloaded?.syncConfigs ?? await getSyncConfigs(env, engine);
  for (const config of syncConfigs) {
    const syncUploadId = getSyncUploadId(metadata, config);
    if (syncUploadId) tasks.push(s3AbortMultipart(config, metadata.key, syncUploadId));
  }
  const results = await Promise.allSettled(tasks);
  const failed = results.some(result =>
    result.status === 'rejected' || (result.status === 'fulfilled' && result.value === false)
  );
  if (failed) throw new Error('部分存储后端未能取消分片上传，状态已保留以便重试');
  await deleteMultipartState(env, uploadId);
}

export async function abortMultipartUpload(
  env: Env,
  engine: StorageEngine,
  uploadId: string,
  key: string,
  access: MultipartAccess = {},
): Promise<void> {
  const metadata = await createMetadataStore(env).get<MultipartMetadata>(metadataKey(uploadId));
  if (!metadata) return;
  if (metadata.key !== key) throw new Error('分片上传路径不匹配');
  await assertMultipartAccess(metadata, access, true);
  await abortMultipartResources(env, engine, uploadId, metadata);
}

export interface MultipartCleanupOptions {
  /**
   * 可选：把 abort 失败的会话（含 uploadId）收集到这里。
   * 不传时行为与以前完全一致（返回值仍是成功清理数，失败只写 console.error）。
   */
  errors?: string[];
}

/**
 * 清理已过期的分片上传会话。
 *
 * 扫描窗口（EXPIRED_MULTIPART_SCAN_LIMIT = 100）比单轮成功配额
 * （EXPIRED_MULTIPART_CLEANUP_LIMIT = 4）大：listExpired 按 expires_at ASC 排序，
 * 如果几个会话因为存储端 uploadId 已不存在而永远 abort 不掉，旧实现里它们会
 * 永久占满 4 个配额，把排在后面的、真正可以清理的会话永远挡住（R2 一直留垃圾）。
 * 现在每轮会顺带尝试它们（固定开销，不占成功配额），从而不漏掉后面的会话。
 *
 * 每轮的存储操作是常数上界（免费额度：每 invocation 50 个 subrequest，D1 查询计入）：
 *   1 次 listExpired + ≤2 次 getMany（100 条/50）+ 1 次 _config/storage 读取 + ≤2 次轮转指针
 *   (读+写) + ≤4 次成功清理 + abort 尝试。abort 的成本分两种：
 *     - R2 binding 调用（env.DRIVE.*）：不计 subrequest，纯 R2 时最多尝试完 100 条的扫描窗口；
 *     - S3 fetch：每条 abort 为每个"真有同步上传 id"的后端发 1 次，所以这里按
 *       fetchCostOf() 的预估值累加，硬性保证 每轮 fetch 总数 ≤ EXPIRED_MULTIPART_FETCH_BUDGET(8)
 *       —— 与配置了几个后端无关（5 个后端 → 每条 5 fetch，只尝试 1 条，而不是 40 fetch）。
 *   D1 查询数两边都约 12，加上 fetch 预算后仍远低于 50。
 *
 * 两个饥饿问题各有一个明确的解：
 *   1. 预算只够尝试队头那几条时（例如每条成本 5、预算 8），排在后面的会话永远轮不到 ——
 *      用 _config/multipart-rotation 里的"上一轮最后被尝试的会话"作起点，每轮向后推进，
 *      扫完 n 条最多 n 轮。指针失效（对应行已被清掉）时回退到 0，不会报错。
 *   2. 单条会话的 fetch 成本超过整轮预算（例如 9 个后端 = 9 > 8）时，它在任何位置都
 *      不可能被尝试 —— 这种情况不能静默：进 errors[] 报 multipart-skip[<uploadId>]。
 */
export async function cleanupExpiredMultipartUploads(
  env: Env,
  engine: StorageEngine,
  options: MultipartCleanupOptions = {},
): Promise<number> {
  const meta = createMetadataStore(env);
  const expiredKeys = await meta.listExpired(
    CATEGORY.MULTIPART,
    Math.floor(Date.now() / 1000),
    EXPIRED_MULTIPART_SCAN_LIMIT,
  );
  if (expiredKeys.length === 0) return 0;

  // 存储配置本轮只读一次（此前每次 abort 都查一次 _config/storage）
  const allConfigs = await getAllS3ConfigsAsync(env);
  const preloaded = {
    syncConfigs: engine.kind === 'r2' ? allConfigs : allConfigs.slice(1),
    primary: engine.kind === 's3' ? allConfigs[0] : undefined,
  };
  // 每轮的 fetch 预算：与配置的后端数量无关，无论几个后端，总 fetch ≤ 8
  let fetchesUsed = 0;

  // 一次批量读取（getMany 内部每 50 条一个查询），避免每条会话一次 get()
  const records = await meta.getMany<MultipartMetadata>(expiredKeys);

  // 轮转起点：上一轮最后一个被尝试会话的下一位。
  // listExpired 固定按 expires_at ASC 返回，而一轮的 fetch 预算可能只够尝试 1 条；
  // 没有指针时，同样贵的会话会永远被队头那条挡住（skip 只能救成本 0 的）。
  const rotation = await meta.get<{ next?: string }>(MULTIPART_ROTATION_KEY);
  const afterIndex = rotation?.next ? expiredKeys.indexOf(rotation.next) : -1;
  const startIndex = afterIndex >= 0 ? afterIndex : 0;

  let cleaned = 0;
  let attempted = 0;
  let lastAttemptedIndex = -1;
  let unaffordable = 0;
  const firstUnaffordable: string[] = [];
  for (let step = 0; step < expiredKeys.length; step++) {
    // 成功配额用完即停：失败尝试不会继续消耗真正的清理预算
    if (cleaned >= EXPIRED_MULTIPART_CLEANUP_LIMIT) break;
    if (attempted >= EXPIRED_MULTIPART_ATTEMPT_LIMIT) break;
    const index = (startIndex + step) % expiredKeys.length;
    const key = expiredKeys[index];
    const uploadId = key.startsWith(MULTIPART_PREFIX) ? key.slice(MULTIPART_PREFIX.length) : '';
    if (!uploadId || uploadId.includes('/')) continue;
    const metadata = records[index];
    if (!metadata?.expires || Date.parse(metadata.expires) > Date.now()) continue;

    // 这次 abort 会发多少 fetch：超过剩余预算就跳过这一条（后面可能有只走
    // R2 binding 的会话，成本为 0，不能被前面的多后端会话堵住）。
    // 纯计算、不发请求，即使整窗口都跳过也是常数上限。
    const fetchCost = fetchCostOf(engine, uploadId, metadata, preloaded.primary, preloaded.syncConfigs);
    const remainingFetchBudget = EXPIRED_MULTIPART_FETCH_BUDGET - fetchesUsed;
    if (fetchCost > remainingFetchBudget) {
      // 本轮剩余预算不够 → 静默跳过，交给下一轮（轮转指针会让它下次排到前面）。
      // 但如果一整轮的预算都装不下它，它在任何位置都不可能被尝试 —— 必须进
      // errors[]，否则又是一种“静默卡住”的会话。
      if (fetchesUsed === 0 && fetchCost > EXPIRED_MULTIPART_FETCH_BUDGET) {
        unaffordable++;
        if (firstUnaffordable.length < 3) firstUnaffordable.push(`${uploadId}(${fetchCost})`);
      }
      continue;
    }

    fetchesUsed += fetchCost;
    attempted++;
    lastAttemptedIndex = index;
    try {
      await abortMultipartResources(env, engine, uploadId, metadata, preloaded);
      cleaned++;
    } catch (error) {
      console.error('Expired multipart cleanup retry failed:', error);
      // 失败原因要能进入定时任务的 errors[]，否则卡住的 abort 在日志里看不到
      options.errors?.push(`multipart-abort[${uploadId}]: ${errorMessage(error)}`);
    }
  }

  if (unaffordable > 0) {
    const extra = unaffordable > firstUnaffordable.length ? ` (另有 ${unaffordable - firstUnaffordable.length} 条同类)` : '';
    options.errors?.push(
      `multipart-skip[${firstUnaffordable[0]}]: fetch 成本超过单轮预算 ${EXPIRED_MULTIPART_FETCH_BUDGET}，本轮无法尝试${extra}`,
    );
  }

  // 存轮转指针：指向本轮最后一条"真正被尝试"的会话之后。
  // 不能指向"最后扫描"位置之后：本轮末尾因为预算不够被跳过的会话，正是下一轮
  // 该优先处理的；若按扫描位置推进，指针会绕回头部，饥饿依旧（实测 sta 永远第一）。
  // 指针指向的 key 可能已被成功清理删掉，那时 indexOf 为 -1 → 回退从 0 开始。
  if (lastAttemptedIndex >= 0) {
    const nextKey = expiredKeys[(lastAttemptedIndex + 1) % expiredKeys.length];
    if (nextKey !== rotation?.next) await meta.put(MULTIPART_ROTATION_KEY, { next: nextKey });
  }
  return cleaned;
}
