import { Hono } from 'hono';
import { Bindings } from '../types';
import { fetchSourceNews, readFetchStats, FETCH_STATS_PREFIX } from '../services/newsFetcher';
import { storeDedupHash } from '../services/dedup';
import { extractEntities } from '../services/entityExtractor';
import { refreshModelCatalog } from '../services/modelRefresher';
import { evictBatch, describeError } from '../services/archive';
import { runDailyMaintenance } from '../services/maintenance';
import { eq, desc, sql, and, ne } from 'drizzle-orm';
import { getDb, getArchiveDb } from '../db';
import { newsSources, newsItems, newsFts } from '../db/schema';

const admin = new Hono<{ Bindings: Bindings }>();

admin.get('/sources', async (c) => {
    const db = getDb(c.env);
    const sources = await db.select({
        id: newsSources.id,
        name: newsSources.name,
        url: newsSources.url,
        feed_url: newsSources.feed_url,
        category: newsSources.category,
        language: newsSources.language,
        source_type: newsSources.source_type,
        enabled: newsSources.enabled,
        sort_order: newsSources.sort_order,
        last_fetched_at: newsSources.last_fetched_at,
        last_fetched_count: newsSources.last_fetched_count,
        error_count: newsSources.error_count,
        today_count: sql<number>`(
            SELECT COUNT(*) FROM news_items ni
            WHERE ni.source_id = news_sources.id
              AND ni.created_at >= datetime('now', '+8 hours', 'start of day')
        )`,
    }).from(newsSources)
        .orderBy(newsSources.sort_order, newsSources.language, newsSources.name)
        .all();

    const todayStart = sql`datetime('now', '+8 hours', 'start of day')`;
    const countResult = await db.select({
        today_count: sql<number>`COUNT(*)`,
    }).from(newsItems)
        .where(sql`created_at >= ${todayStart}`)
        .get();

    const lastCountResult = await db.select({
        last_count: sql<number>`COALESCE(SUM(last_fetched_count), 0)`,
    }).from(newsSources)
        .get();

    // 最近一次抓取的入库拆解（items/saved/skipped*/failed）：一次查询拿全部源，
    // 让"源在跑但 0 条"能直接看出是 feed 空、去重、归档 URL，还是入库报错
    const statsBySource = new Map<number, unknown>();
    try {
        const rows = await db.all<{ cache_key: string; value: string }>(
            sql`SELECT cache_key, value FROM kv_cache WHERE cache_key LIKE ${`${FETCH_STATS_PREFIX}%`}`
        );
        for (const row of rows) {
            const id = Number(row.cache_key.slice(FETCH_STATS_PREFIX.length));
            if (!Number.isFinite(id)) continue;
            try {
                statsBySource.set(id, JSON.parse(row.value));
            } catch { /* 坏值忽略，前端按未知处理 */ }
        }
    } catch (e) {
        console.error('Failed to load fetch stats:', e);
    }

    return c.json({
        sources: sources.map(s => ({ ...s, last_fetch: statsBySource.get(s.id) ?? null })),
        overall_today_count: countResult?.today_count ?? 0,
        overall_today_last_count: lastCountResult?.last_count ?? 0,
    });
});

admin.post('/sources', async (c) => {
    const { name, url, feed_url, category, language } = await c.req.json();
    if (!name || !feed_url) {
        return c.json({ error: '名称和订阅地址必填' }, 400);
    }
    const db = getDb(c.env);
    const [created] = await db.insert(newsSources).values({
        name, url: url || '', feed_url,
        category: category || 'news', language: language || 'zh',
    }).returning({ id: newsSources.id });
    return c.json({ success: true, id: created?.id }, 201);
});

admin.put('/sources/:id', async (c) => {
    const id = parseInt(c.req.param('id'));
    const { name, url, feed_url, category, language, enabled, sort_order } = await c.req.json();
    const db = getDb(c.env);
    // 只更新传入字段：以前缺省 enabled/sort_order 会写成 1/99，静默把已禁用的源重新启用
    const patch: Partial<typeof newsSources.$inferInsert> = {};
    if (name !== undefined) patch.name = name;
    if (url !== undefined) patch.url = url;
    if (feed_url !== undefined) patch.feed_url = feed_url;
    if (category !== undefined) patch.category = category || 'news';
    if (language !== undefined) patch.language = language || 'zh';
    if (enabled !== undefined) patch.enabled = enabled ? 1 : 0;
    if (sort_order !== undefined) patch.sort_order = sort_order;
    if (Object.keys(patch).length > 0) {
        await db.update(newsSources).set(patch).where(eq(newsSources.id, id));
    }
    return c.json({ success: true });
});

admin.delete('/sources/:id', async (c) => {
    const id = parseInt(c.req.param('id'));
    const db = getDb(c.env);
    await db.delete(newsSources).where(eq(newsSources.id, id));
    return c.json({ success: true });
});

admin.post('/sources/:id/test', async (c) => {
    const id = parseInt(c.req.param('id'));
    const db = getDb(c.env);
    const source = await db.select({ feed_url: newsSources.feed_url })
        .from(newsSources)
        .where(eq(newsSources.id, id))
        .get();
    if (!source) return c.json({ error: '源不存在' }, 404);
    try {
        const res = await fetch(source.feed_url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CFNewsTest/1.0)' } });
        const text = await res.text();
        const items = (text.match(/<item[^>]*>[\s\S]*?<\/item>/gi) || []).length;
        return c.json({ success: true, status: res.status, items, feed_type: text.includes('<rss') ? 'RSS' : text.includes('<feed') ? 'Atom' : 'Unknown' });
    } catch (e: any) {
        return c.json({ success: false, error: String(e) }, 500);
    }
});

admin.post('/sources/dedup', async (c) => {
    const db = getDb(c.env);
    try {
        // Find duplicate feed_urls — keep the lowest id
        const dupes = await db.select({
            feed_url: newsSources.feed_url,
            keepId: sql<number>`MIN(id)`,
        }).from(newsSources)
            .groupBy(newsSources.feed_url)
            .having(sql`COUNT(*) > 1`)
            .all();

        let totalDeleted = 0;
        for (const row of dupes) {
            const dupRows = await db.select({ id: newsSources.id })
                .from(newsSources)
                .where(and(
                    eq(newsSources.feed_url, row.feed_url),
                    ne(newsSources.id, row.keepId),
                ))
                .all();
            for (const dup of dupRows) {
                await db.update(newsItems)
                    .set({ source_id: row.keepId })
                    .where(eq(newsItems.source_id, dup.id));
                await db.delete(newsSources).where(eq(newsSources.id, dup.id));
                totalDeleted++;
            }
        }
        try {
            await db.run(sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_sources_feed_url ON news_sources(feed_url)`);
        } catch {}
        return c.json({ success: true, deleted: totalDeleted });
    } catch (e: any) {
        return c.json({ success: false, error: String(e) }, 500);
    }
});

// Fetch a single source immediately
admin.post('/sources/:id/fetch', async (c) => {
    const id = parseInt(c.req.param('id'));
    try {
        const saved = await fetchSourceNews(c.env, id);
        // 回传本次的入库拆解，便于判断 "saved:0" 是没抓到、被判重，还是写库失败
        const stats = await readFetchStats(c.env, id);
        return c.json({ success: true, saved, stats });
    } catch (e: any) {
        return c.json({ success: false, error: String(e) }, 500);
    }
});

/**
 * 手动触发冷热归档驱逐（admin only）。
 *
 * 驱逐平时只挂在每日 08:00 retention 链上，出问题时既看不到 error 也没法立刻
 * 补跑——2026-10 连续三日静默返回 0 正是因此无法定位。本端点回传 evictBatch
 * 的完整结果（含 error），供主库逼近 500MB 时手动腾空间；仍受 archive.enabled
 * 与当日 evict_max_rows 双重约束，不会突破写配额。
 */
admin.post('/archive/evict', async (c) => {
    try {
        const result = await evictBatch(c.env);
        // 归档库存是辅助信息：查不到也不能盖掉 evictBatch 本身的 error
        let archiveItems: number | null = null;
        try {
            const arch = getArchiveDb(c.env);
            const counts = arch
                ? await arch.all<{ items: number }>(sql`SELECT (SELECT COUNT(*) FROM news_items) AS items`)
                : [];
            archiveItems = counts[0]?.items ?? null;
        } catch { /* 归档侧不可读时留空 */ }
        return c.json({ success: !result.error, ...result, archiveItems });
    } catch (e: any) {
        return c.json({ success: false, error: describeError(e) }, 500);
    }
});

/**
 * 手动执行每日维护链（retention → evict），供 08:00 链被掐断后补跑。
 * 与每 5 分钟 summary cron 的自愈链共用 runDailyMaintenance（含 09:00 窗口
 * 与当日完成标记），因此重复调用不会放大当日驱逐额度。
 */
admin.post('/maintenance/run', async (c) => {
    try {
        const result = await runDailyMaintenance(c.env, { force: true });
        return c.json({ success: true, ...result });
    } catch (e: any) {
        return c.json({ success: false, error: describeError(e) }, 500);
    }
});

// Debug: fetch any URL from Workers network (admin only)
admin.get('/debug/fetch', async (c) => {
    const targetUrl = c.req.query('url');
    if (!targetUrl) return c.json({ error: 'Missing ?url=' }, 400);

    let parsed: URL;
    try { parsed = new URL(targetUrl); } catch {
        return c.json({ error: 'Invalid URL' }, 400);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return c.json({ error: 'Only http/https supported' }, 400);
    }

    try {
        const t0 = Date.now();
        const res = await fetch(targetUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CFNewsDebug/1.0)' },
            signal: AbortSignal.timeout(15_000),
        });
        const ms = Date.now() - t0;
        const text = await res.text();
        const items = (text.match(/<item[^>]*>[\s\S]*?<\/item>/gi) || []).length;
        return c.json({
            url: targetUrl,
            status: res.status,
            ms,
            bytes: text.length,
            content_type: res.headers.get('Content-Type') || '',
            feed_type: text.includes('<rss') ? 'RSS' : text.includes('<feed') ? 'Atom' : 'Unknown',
            item_count: items,
            body_preview: text.slice(0, 300),
        });
    } catch (e: any) {
        return c.json({ url: targetUrl, error: e.message }, 502);
    }
});

// Rebuild FTS5 search index from all existing news items (async, runs in background)
// 冷热分库：主库与归档库各自重建（两侧 news_fts 独立，rowid 都对齐本侧 news_items）
admin.post('/rebuild-index', async (c) => {
    const db = getDb(c.env);
    c.executionCtx.waitUntil((async () => {
        try {
            await db.run(sql`DELETE FROM news_fts`);
            const result = await db.run(sql`
                INSERT INTO news_fts(rowid, title, description)
                SELECT id, title, COALESCE(description, '') FROM news_items WHERE is_deleted = 0
            `);
            console.log(`FTS5 index rebuild complete (main): ${result.meta.changes || 0} items`);
            const arch = getArchiveDb(c.env);
            if (arch) {
                await arch.run(sql`DELETE FROM news_fts`);
                const archResult = await arch.run(sql`
                    INSERT INTO news_fts(rowid, title, description)
                    SELECT id, title, COALESCE(description, '') FROM news_items WHERE is_deleted = 0
                `);
                console.log(`FTS5 index rebuild complete (archive): ${archResult.meta.changes || 0} items`);
            }
        } catch (e) {
            console.error('FTS5 index rebuild failed:', e);
        }
    })());
    return c.json({ success: true, message: 'FTS5 index rebuild started in background' });
});

// Backfill Vectorize embeddings for existing news items
// 优先调度到 durable Workflow（自动重试、可跨请求存活）；
// 测试环境没有 BACKFILL_WORKFLOW 绑定时回退到旧的 waitUntil 后台循环
admin.post('/backfill-vectors', async (c) => {
    if (!c.env.BACKFILL_WORKFLOW) {
        const db = getDb(c.env);
        c.executionCtx.waitUntil((async () => {
            try {
                const items = await db.select({
                    id: newsItems.id, title: newsItems.title, description: newsItems.description,
                }).from(newsItems)
                    .where(eq(newsItems.is_deleted, 0))
                    .orderBy(desc(newsItems.id))
                    .limit(500)
                    .all();
                let stored = 0;
                let failed = 0;
                for (const item of items) {
                    try {
                        await storeDedupHash(c.env, item.id, item.title, item.description || undefined);
                        stored++;
                    } catch (e) {
                        failed++;
                        console.error(`Vector store failed for id=${item.id}:`, e);
                    }
                }
                console.log(`Vector backfill complete: ${stored} stored, ${failed} failed`);
            } catch (e) {
                console.error('Vector backfill failed:', e);
            }
        })());
        return c.json({ success: true, message: 'Vector backfill started in background (500 items)' });
    }
    // 调度 durable Workflow：逐批游标扫描全部未删除条目，单条失败自动跳过，批次失败自动重试
    await c.env.BACKFILL_WORKFLOW.create({ params: { type: 'vectors', batchSize: 500 } });
    return c.json({ success: true, message: 'Vector backfill scheduled via Workflow' });
});

// Backfill entities for existing news items that have content but no extracted
// entities yet. 调度到 durable Workflow；测试环境无绑定时回退到 waitUntil 循环。
admin.post('/backfill-entities', async (c) => {
    if (!c.env.BACKFILL_WORKFLOW) {
        const db = getDb(c.env);
        c.executionCtx.waitUntil((async () => {
            try {
                const items = await db.all<{ id: number; title: string; description: string | null; content: string | null }>(sql`
                    SELECT n.id, n.title, n.description, n.content
                    FROM news_items n
                    LEFT JOIN news_entities ne ON ne.news_id = n.id
                    WHERE n.is_deleted = 0 AND ne.id IS NULL
                      AND (n.content IS NOT NULL OR n.description IS NOT NULL)
                    ORDER BY n.id DESC
                    LIMIT 50
                `);
                let done = 0;
                for (const item of items) {
                    try {
                        await extractEntities(c.env, item.id, {
                            title: item.title,
                            description: item.description ?? undefined,
                            content: item.content ?? undefined,
                        });
                        done++;
                    } catch (e) {
                        console.error(`Entity extraction failed for id=${item.id}:`, e);
                    }
                }
                console.log(`Entity backfill complete: ${done}/${items.length}`);
            } catch (e) {
                console.error('Entity backfill failed:', e);
            }
        })());
        return c.json({ success: true, message: 'Entity backfill started in background (50 items)' });
    }
    // 调度 durable Workflow：游标升序扫描缺失实体的条目，单条失败在 step 内捕获不重试整批
    await c.env.BACKFILL_WORKFLOW.create({ params: { type: 'entities', batchSize: 50 } });
    return c.json({ success: true, message: 'Entity backfill scheduled via Workflow' });
});

// Manually trigger a model-catalog refresh (reconcile + quality probe + evidence pruning).
// Runs in the background via waitUntil — model sync does live /models + chat probes and
// must not block the HTTP request.
admin.post('/refresh-models', async (c) => {
    c.executionCtx.waitUntil((async () => {
        try {
            const r = await refreshModelCatalog(c.env);
            console.log(`[admin] model refresh complete: ${r.reconciled.length} reconciled, ${r.probed.length} probed, ${r.pruned.length} pruned`);
        } catch (e) {
            console.error('[admin] model refresh failed:', e);
        }
    })());
    return c.json({ success: true, message: 'Model catalog refresh started in background' });
});

export default admin;
