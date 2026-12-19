import { sql } from 'drizzle-orm';
import type { DbClient } from '../db';

/**
 * Minimal KV-style cache backed by the D1 `kv_cache` table.
 * Used to cap expensive full-table computations (COUNTs, trending aggregations)
 * to at most one run per TTL window per key.
 *
 * Uses Drizzle `sql` templates (db.get / db.run), matching the codebase style.
 */

export async function getCache(db: DbClient, key: string): Promise<string | null> {
    const row = await db.get<{ value: string }>(
        sql`SELECT value FROM kv_cache WHERE cache_key = ${key} AND expires_at > ${Math.floor(Date.now() / 1000)}`
    );
    return row ? row.value : null;
}

export async function setCache(db: DbClient, key: string, value: string, ttlSeconds: number): Promise<void> {
    const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
    await db.run(
        sql`INSERT INTO kv_cache (cache_key, value, expires_at) VALUES (${key}, ${value}, ${expires})
            ON CONFLICT(cache_key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`
    );
}

/** 读 kv_cache 原始行（不过滤过期）——stale-while-revalidate 需要旧值 */
async function getCacheRaw(db: DbClient, key: string): Promise<{ value: string; expires: number } | null> {
    const row = await db.get<{ value: string; expires_at: number }>(
        sql`SELECT value, expires_at FROM kv_cache WHERE cache_key = ${key}`
    );
    return row ? { value: row.value, expires: Number(row.expires_at) } : null;
}

/*
 * 重建租约：TTL 到期那一刻同一 key 会被所有 colo × 所有 isolate 同时重算。
 * 2026-11-29 00:00 归档 COUNT（10 万行/次）并发重算，10 分钟内烧掉 5500 万行读，
 * 5M/日配额瞬间打穿。租约写入是原子的：抢不到的那方直接吃旧值。
 * shortcut: 租约只跨 isolate 去重，不保证 exactly-once；stale 上限 7 天，超龄照常重算。
 */
const REBUILD_LEASE_SECONDS = 120;
const MAX_STALE_SECONDS = 7 * 24 * 3600;

async function claimRebuild(db: DbClient, key: string): Promise<boolean> {
    const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    const nowSec = Math.floor(Date.now() / 1000);
    try {
        await db.run(
            sql`INSERT INTO kv_cache (cache_key, value, expires_at) VALUES (${key + ':rebuild'}, ${token}, ${nowSec + REBUILD_LEASE_SECONDS})
                ON CONFLICT(cache_key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at
                WHERE kv_cache.expires_at < ${nowSec}`
        );
        return (await getCacheRaw(db, key + ':rebuild'))?.value === token;
    } catch (e) {
        // 租约不可用（写配额耗尽等）→ 认为别人正在重建，吃旧值；退化为「抢到」会让
        // 所有并发请求一起重算全表 COUNT，2026-11-29/30 就是这样打穿日读配额的
        console.error(`remember: rebuild lease skipped (${key}):`, e);
        return false;
    }
}

export async function remember<T>(db: DbClient, key: string, ttlSeconds: number, compute: () => Promise<T>): Promise<T> {
    // 同进程内存层：① 常态省掉一次 kv_cache 往返；② D1 写配额耗尽(kv 写不进)时
    // 兜底——否则缓存永远冷、每个请求都全表 COUNT，把 5M/日读配额几小时内打爆
    //（2026-09-26 双配额耗尽事故的读侧放大器）。只在本地 compute 后写入（值必然新鲜，
    // 滞后 ≤ TTL，与 kv_cache 语义一致）；kv 命中路径不回填内存（避免叠加剩余 TTL）。
    const now = Date.now();
    const hit = memCache.get(key);
    if (hit && hit.exp > now) {
        try {
            return JSON.parse(hit.v) as T;
        } catch {
            memCache.delete(key);
        }
    }

    try {
        const row = await getCacheRaw(db, key);
        if (row) {
            let parsed: T | undefined;
            try {
                parsed = JSON.parse(row.value) as T;
            } catch {
                parsed = undefined;
            }
            const ageSeconds = Math.floor(now / 1000) - row.expires;
            if (ageSeconds <= 0 && parsed !== undefined) return parsed;
            // 已过期：旧值还够新、又抢不到重建租约 → 直接吃旧值（跨 colo 单飞）
            if (parsed !== undefined && ageSeconds < MAX_STALE_SECONDS && !(await claimRebuild(db, key))) {
                return parsed;
            }
        }
    } catch (e) {
        // D1 读配额耗尽时 kv_cache 读不到；有内存旧值就吃旧值，避免每个请求都
        // 重试全表 COUNT（2026-11-30 连续打穿日读配额的放大器）
        console.error(`remember: cache read skipped (${key}):`, e);
        if (hit) {
            try { return JSON.parse(hit.v) as T; } catch { /* 落到重算 */ }
        }
    }
    const value = await compute();
    const payload = JSON.stringify(value);
    // TTL 抖动 ±10%：避免大量 key 在同一秒过期后一起重算
    const ttl = Math.max(1, Math.round(ttlSeconds * (0.9 + Math.random() * 0.2)));
    if (memCache.size >= MEM_CACHE_CAP) {
        const oldest = memCache.keys().next();
        if (!oldest.done) memCache.delete(oldest.value);
    }
    memCache.set(key, { v: payload, exp: now + ttl * 1000 });
    try {
        await setCache(db, key, payload, ttl);
    } catch (e) {
        // 缓存写失败（D1 日写配额耗尽/存储触顶等平台错误）绝不能把只读端点打成 500：
        // 本次照常返回计算值，内存层承接后续请求，下次到期重算——2026-09-26
        // 免费档写配额被打爆时 /api/news 与 /categories/list 连续 500 的教训。
        console.error(`remember: cache write skipped (${key}):`, e);
    }
    return value;
}

/** 测试/失效场景清空内存层（kv_cache 行级失效无法触达其他 colo 的内存，最长滞后 = TTL） */
export function clearMemCache(): void {
    memCache.clear();
}

/** 新闻总数计数器：默认新闻列表 total 的缓存键（TTL 过期后由路由侧重算真实 COUNT） */
export const NEWS_ACTIVE_COUNT_KEY = 'news_items_active_count';

// 进程内缓存（Map 按插入序淘汰，封顶防无界增长）：见 remember() 注释
const memCache = new Map<string, { v: string; exp: number }>();
const MEM_CACHE_CAP = 500;
/** 计数器 TTL：6 小时——由 saveNewsItems 增量维护 + TTL 到期重算，避免长窗口内总数失真。
 *  （1 小时 = 24 次全表 COUNT ≈ 100 万行/天，纯粹浪费日读配额） */
export const NEWS_ACTIVE_COUNT_TTL = 21600;

/** 过滤列表 COUNT 记忆化 TTL：48 小时——category/source/lang/has_summary 组合键空间有界。
 *  每次 COUNT 需扫主库全表（实测 LEFT JOIN news_sources 后 6.9 万行/次），是 2026-11-27
 *  D1 日读 5M 配额被打满的主因之一。驱逐/清理不再 blanket 失效 news_count:%（否则每个
 *  组合每天都要重扫一次），只靠 TTL 到期重算：每个组合一周最多 3 次全扫，配 ±10% 抖动
 *  避免整点风暴；代价是总数最多滞后 48h（约 2000 行漂移），可接受。 */
export const NEWS_FILTERED_COUNT_TTL = 172800;
/** 分类聚合缓存键：categories/list 的 GROUP BY 结果（固定键，跨 colo 全局去重） */
export const NEWS_CATEGORIES_KEY = 'news_categories_list';
/** 分类聚合缓存 TTL：6 小时——GROUP BY 全表扫描，与过滤计数同理 */
export const NEWS_CATEGORIES_TTL = 21600;
/** 冷热分库归档侧新闻计数键（NEWS_ACTIVE_COUNT_KEY 只计主库热行，两者求和 = 全量） */
export const NEWS_ARCHIVE_COUNT_KEY = 'news_archive_count';
/** 归档侧计数 TTL：24 小时——由 evictBatch/pruneArchive 增量维护（+moved / -pruned），
 *  重算只是漂移自愈，每次要全扫归档 10 万行，且 2026-11-29 00:00 全键同时过期引发过
 *  并发重算风暴（10 分钟烧掉 5593 万行读，占满当日 5M 配额） */
export const NEWS_ARCHIVE_COUNT_TTL = 86400;

/**
 * 原子递增缓存值（整数语义，允许负数递减）。
 * 首次插入时 expires_at=0（视为已过期，getCache/remember 会重算真实值）；
 * 传入 ttlSeconds 则首次插入即为"已知新鲜"值（增量维护的计数器无需重算兜底）。
 * 命中已有行时只加值、不动 expires_at，保留原 TTL 的自愈窗口。
 */
export async function incrementCache(
    db: DbClient,
    key: string,
    amount = 1,
    ttlSeconds = 0,
): Promise<void> {
    if (amount === 0) return;
    const expires = ttlSeconds > 0 ? Math.floor(Date.now() / 1000) + ttlSeconds : 0;
    // 递减时 key 可能已被清掉（新库/缓存失效）：INSERT 也要 clamp 到 0，
    // 否则会写入负数并在 TTL 内一直展示为负的归档总数
    await db.run(
        sql`INSERT INTO kv_cache (cache_key, value, expires_at) VALUES (${key}, CAST(${String(Math.max(0, amount))} AS TEXT), ${expires})
            ON CONFLICT(cache_key) DO UPDATE SET value = CAST(MAX(0, CAST(value AS INTEGER) + ${amount}) AS TEXT)`
    );
}
