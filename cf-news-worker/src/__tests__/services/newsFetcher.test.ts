import { beforeAll, describe, expect, it, vi } from 'vitest';
import { fetchSourceNews, normalizePublishedAt, readFetchStats, sanitizeDescription, isNoiseTitle } from '../../services/newsFetcher';
import { getScraper } from '../../services/scraper';
import { needsBrowser } from '../../services/browserFetcher';
import { buildTestApp, MOCK_ENV } from '../helpers';
import { resetDb } from '../../db';

const source = (feed_url: string, language: string, url = feed_url) => ({ feed_url, url, language });

const rss = (items: string) =>
    `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>t</title>${items}</channel></rss>`;

const rssResponse = (items: string) => new Response(rss(items), {
    status: 200,
    headers: { 'Content-Type': 'application/rss+xml' },
});

describe('newsFetcher date normalization', () => {
    it('treats confirmed Chinese GMT-labeled feeds as China-local wall-clock time', () => {
        expect(normalizePublishedAt(
            'Wed, 24 Jun 2026 17:39:00 GMT',
            source('https://www.infoq.cn/feed', 'zh'),
        )).toBe('2026-06-24T09:39:00.000Z');

        expect(normalizePublishedAt(
            'Wed, 24 Jun 2026 12:21:21 GMT',
            source('https://www.ithome.com/rss/', 'zh'),
        )).toBe('2026-06-24T04:21:21.000Z');
    });

    it('keeps real GMT for unlisted Chinese-language feeds', () => {
        expect(normalizePublishedAt(
            'Wed, 24 Jun 2026 17:39:00 GMT',
            source('https://cn.nytimes.com/rss/', 'zh'),
        )).toBe('2026-06-24T17:39:00.000Z');
    });

    it('treats timezone-less Chinese feed dates as China-local time', () => {
        expect(normalizePublishedAt(
            '2026-06-24 18:35:25',
            source('https://example.cn/feed', 'zh'),
        )).toBe('2026-06-24T10:35:25.000Z');
    });

    it('does not assume CST for timezone-less English feed dates', () => {
        expect(normalizePublishedAt(
            '2026-06-24 18:35:25',
            source('https://example.com/feed', 'en'),
        )).toBe('2026-06-24T18:35:25.000Z');
    });

    it('returns null for missing or invalid dates', () => {
        expect(normalizePublishedAt(undefined, source('https://example.com/feed', 'en'))).toBeNull();
        expect(normalizePublishedAt('not a date', source('https://example.com/feed', 'en'))).toBeNull();
    });
});

describe('feed source routing', () => {
    it('routes 36kr / sspai to browser rendering by host (www included)', () => {
        expect(needsBrowser('https://36kr.com/feed')).toBe(true);
        expect(needsBrowser('https://www.36kr.com/feed')).toBe(true);
        expect(needsBrowser('https://sspai.com/feed')).toBe(true);
        expect(needsBrowser('https://www.ithome.com/rss/')).toBe(false);
        expect(needsBrowser('not a url')).toBe(false);
    });

    it('does not let the site scraper hijack a third-party RSS bridge', () => {
        expect(typeof getScraper('https://www.thepaper.cn/rss_newsDetail_wap.jsp')).toBe('function');
        // 澎湃实际订阅的是 decemberpei 镜像；站点主页仍是 thepaper.cn，但 feed 不在该域
        expect(getScraper('https://decemberpei.cyou/rssbox/wechat-pengpaixinwen.xml')).toBeNull();
    });
});

describe('newsFetcher ingestion telemetry', () => {
    let db: ReturnType<typeof buildTestApp>['db'];
    let archive: ReturnType<typeof buildTestApp>['archive'];
    let env: any;

    beforeAll(() => {
        resetDb();
        vi.stubGlobal('caches', { default: { match: async () => null, put: async () => {}, delete: async () => {} } });
        const built = buildTestApp();
        db = built.db;
        archive = built.archive;
        env = { ...MOCK_ENV, DB: db, DB_ARCHIVE: archive };
    });

    it('handles redirect + non-feed content-type by parsing feed markers (OpenAI Blog case)', async () => {
        await db.seed('news_sources', [
            { id: 999, name: 'OpenAI Blog', feed_url: 'https://openai.com/blog/rss.xml', category: 'tech', language: 'en' },
        ]);
        vi.stubGlobal('fetch', async (url: string) => {
            // 模拟 307 重定向 → 最终页面内容为 text/plain 但包含 RSS 标记（CF 改写 content-type 场景）
            if (String(url).includes('openai.com/blog/rss.xml')) {
                const xml = '<?xml version="1.0"?><rss><channel><item><title>AI Update</title><link>https://openai.com/news/1</link></item></channel></rss>';
                return new Response(xml, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
            }
            return new Response('<rss/>', { status: 200, headers: { 'Content-Type': 'application/rss+xml' } });
        });
        const saved = await fetchSourceNews(env, 999);
        expect(saved).toBeGreaterThan(0);
    });

    it('saves items, falls back to fetch time when the feed has no pubDate, and records stats', async () => {
        await db.seed('news_sources', [
            { id: 101, name: 'DateSrc', feed_url: 'https://date.test/rss', category: 'news', language: 'en' },
        ]);
        vi.stubGlobal('fetch', async () => rssResponse(
            '<item><title>Dated</title><link>https://date.test/a</link><description>da</description><pubDate>Fri, 30 Oct 2026 08:00:00 GMT</pubDate></item>'
            + '<item><title>Undated</title><link>https://date.test/b</link><description>db</description></item>',
        ));

        const before = Date.now();
        const saved = await fetchSourceNews(env, 101);
        expect(saved).toBe(2);

        const rows = (await db.prepare(
            'SELECT url, published_at FROM news_items WHERE source_id = 101 ORDER BY url',
        ).all()).results as { url: string; published_at: string | null }[];
        expect(rows).toHaveLength(2);

        const dated = rows.find(r => r.url === 'https://date.test/a');
        expect(dated?.published_at).toBe('2026-10-30T08:00:00.000Z');

        // 无 pubDate 的条目不能留 NULL（否则日报/时间线/趋势全部看不到）
        const undated = rows.find(r => r.url === 'https://date.test/b');
        expect(undated?.published_at).toBeTruthy();
        const fallbackMs = new Date(undated!.published_at!).getTime();
        expect(fallbackMs).toBeGreaterThanOrEqual(before - 1000);
        expect(fallbackMs).toBeLessThanOrEqual(Date.now() + 60_000);

        const stats = await readFetchStats(env, 101);
        expect(stats).toMatchObject({ items: 2, saved: 2, skippedDedup: 0, skippedArchived: 0, failed: 0, error: null });
        expect(typeof stats?.at).toBe('string');

        const src = await db.prepare('SELECT last_fetched_count FROM news_sources WHERE id = 101').first() as { last_fetched_count: number };
        expect(src.last_fetched_count).toBe(2);
    });

    it('counts archived-URL skips instead of silently saving nothing', async () => {
        await db.seed('news_sources', [
            { id: 102, name: 'ArchSrc', feed_url: 'https://arch.test/rss', category: 'news', language: 'en' },
        ]);
        await archive.seed('news_items', [
            { id: 9001, source_id: 102, title: 'Old copy', url: 'https://arch.test/dup', is_deleted: 0 },
        ]);
        vi.stubGlobal('fetch', async () => rssResponse(
            '<item><title>Already archived</title><link>https://arch.test/dup</link><description>d</description></item>',
        ));

        const saved = await fetchSourceNews(env, 102);
        expect(saved).toBe(0);

        const stats = await readFetchStats(env, 102);
        expect(stats).toMatchObject({ items: 1, saved: 0, skippedArchived: 1, skippedDedup: 0, failed: 0 });
    });

    it('records items=0 when the feed is not parseable (HTML instead of RSS)', async () => {
        await db.seed('news_sources', [
            { id: 103, name: 'HtmlSrc', feed_url: 'https://html.test/feed', category: 'tech', language: 'en' },
        ]);
        vi.stubGlobal('fetch', async () => new Response('<!DOCTYPE html><html><body>not a feed</body></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
        }));

        const saved = await fetchSourceNews(env, 103);
        expect(saved).toBe(0);

        const stats = await readFetchStats(env, 103);
        expect(stats).toMatchObject({ items: 0, saved: 0, failed: 0 });
        // 静默失败修复：非 feed 响应必须留下原因，不能看起来"源没更新"
        expect(stats?.error).toBeTruthy();
    });

    it('records the failure reason when fetch throws', async () => {
        await db.seed('news_sources', [
            { id: 106, name: 'BoomSrc', feed_url: 'https://boom.test/feed', category: 'news', language: 'en' },
        ]);
        vi.stubGlobal('fetch', async () => { throw new Error('connect timeout'); });

        const saved = await fetchSourceNews(env, 106);
        expect(saved).toBe(0);

        const stats = await readFetchStats(env, 106);
        expect(stats?.error).toContain('connect timeout');
    });

    it('records the HTTP status when the feed returns 429', async () => {
        await db.seed('news_sources', [
            { id: 107, name: 'RateLimited', feed_url: 'https://429.test/feed', category: 'news', language: 'en' },
        ]);
        vi.stubGlobal('fetch', async () => new Response('too many requests', {
            status: 429,
            headers: { 'Content-Type': 'text/plain' },
        }));

        const saved = await fetchSourceNews(env, 107);
        expect(saved).toBe(0);

        const stats = await readFetchStats(env, 107);
        expect(stats?.error).toContain('429');
    });

    it('cancels the browser response body when rendering fails, then falls back to direct fetch', async () => {
        await db.seed('news_sources', [
            { id: 108, name: 'Sspai', feed_url: 'https://sspai.com/feed', category: 'tech', language: 'zh' },
        ]);
        // 线上 2026-12-31：浏览器渲染 404 的响应体没人读，队列 invocation 返回后仍被挂了
        // 15 分钟（exceededWallTime），期间整条队列不派发。必须显式取消未读的绑定响应体。
        const browserResp = new Response('not found', { status: 404 });
        const cancel = vi.spyOn(browserResp.body!, 'cancel');
        const browserEnv = { ...env, BROWSER: { fetch: async () => browserResp } };
        vi.stubGlobal('fetch', async () => rssResponse(
            '<item><title>Sspai post</title><link>https://sspai.com/1</link><description>d</description></item>',
        ));

        const saved = await fetchSourceNews(browserEnv, 108);
        expect(saved).toBe(1);
        expect(cancel).toHaveBeenCalledTimes(1);
    });

    it('ingests via the RSS bridge even when the site url matches a scraper', async () => {
        await db.seed('news_sources', [{
            id: 105, name: '澎湃新闻', url: 'https://www.thepaper.cn',
            feed_url: 'https://bridge.test/pengpai.xml', category: 'news', language: 'zh',
        }]);
        vi.stubGlobal('fetch', async () => rssResponse(
            '<item><title>桥梁条目</title><link>https://mp.weixin.qq.com/s/bridge-1</link><description>d</description></item>',
        ));

        const saved = await fetchSourceNews(env, 105);
        expect(saved).toBe(1);
        const stats = await readFetchStats(env, 105);
        expect(stats).toMatchObject({ items: 1, saved: 1 });
    });

    it('does not bump published_at when an existing item is re-fetched', async () => {
        await db.seed('news_sources', [
            { id: 104, name: 'RefetchSrc', feed_url: 'https://refetch.test/rss', category: 'news', language: 'en' },
        ]);
        await db.seed('news_items', [
            {
                id: 9101, source_id: 104, title: 'Refetched', url: 'https://refetch.test/a',
                description: 'd', published_at: '2026-01-02T03:04:05.000Z', is_deleted: 0,
            },
        ]);
        vi.stubGlobal('fetch', async () => rssResponse(
            '<item><title>Refetched</title><link>https://refetch.test/a</link><description>d</description><pubDate>Fri, 30 Oct 2026 08:00:00 GMT</pubDate></item>',
        ));

        await fetchSourceNews(env, 104);

        const row = await db.prepare('SELECT published_at FROM news_items WHERE url = ?').bind('https://refetch.test/a').first() as { published_at: string };
        expect(row.published_at).toBe('2026-01-02T03:04:05.000Z');
    });

    it('caps new items per run so one invocation stays under the internal API request limit', async () => {
        // "Too many API requests by single Worker invocation"：全新文章每条要 ~15 次
        // 绑定请求（去重/归档查重/入库/索引/向量/AI Search），大 feed 一轮抓完必超 1000
        await db.seed('news_sources', [
            { id: 135, name: 'BigFeed', feed_url: 'https://big.test/rss', category: 'news', language: 'en' },
        ]);
        await db.prepare("INSERT OR REPLACE INTO app_config (key, value) VALUES ('fetch.max_new_per_run', '2')").run();
        const feed = [1, 2, 3, 4]
            .map(n => `<item><title>Big story ${n}</title><link>https://big.test/${n}</link><description>d</description></item>`)
            .join('');
        vi.stubGlobal('fetch', async () => rssResponse(feed));

        await fetchSourceNews(env, 135);
        expect(await db.prepare('SELECT COUNT(*) AS n FROM news_items WHERE source_id = 135').first()).toEqual({ n: 2 });
        expect(await readFetchStats(env, 135)).toMatchObject({ items: 4, saved: 2, failed: 0 });

        // 下一轮接着收剩下的（已入库的按 hash 判重，各 1 次请求）
        await fetchSourceNews(env, 135);
        expect(await db.prepare('SELECT COUNT(*) AS n FROM news_items WHERE source_id = 135').first()).toEqual({ n: 4 });
        expect(await readFetchStats(env, 135)).toMatchObject({ items: 4, saved: 2, skippedDedup: 2, failed: 0 });
    });

    it('stops classifying after the first failed batch', async () => {
        // 每批 AI 调用都占一个子请求：首批就失败（配额/超限）时其余批只会烧光 invocation 额度
        await db.seed('news_sources', [
            { id: 136, name: 'ClassifySrc', feed_url: 'https://classify.test/rss', category: 'news', language: 'en' },
        ]);
        await db.prepare("INSERT OR REPLACE INTO app_config (key, value) VALUES ('fetch.max_new_per_run', '50')").run();
        const classifyCalls: string[] = [];
        const run = env.AI.run;
        env.AI.run = async (model: string, input?: any) => {
            if (input?.prompt) { classifyCalls.push(model); throw new Error('4006: used up your daily free allocation'); }
            return run(model, input);
        };
        vi.stubGlobal('fetch', async () => rssResponse([1, 2, 3]
            .map(n => `<item><title>Classify story ${n}</title><link>https://classify.test/${n}</link><description>d</description></item>`)
            .join('')));

        await fetchSourceNews(env, 136);
        expect(classifyCalls).toHaveLength(1);
        expect(await readFetchStats(env, 136)).toMatchObject({ items: 3, saved: 3, failed: 0 });
    });

    it('only processes the newest fetch.max_items_per_run feed entries', async () => {
        await db.seed('news_sources', [
            { id: 137, name: 'IndexFeed', feed_url: 'https://index.test/rss', category: 'news', language: 'en' },
        ]);
        await db.prepare("INSERT OR REPLACE INTO app_config (key, value) VALUES ('fetch.max_new_per_run', '50')").run();
        await db.prepare("INSERT OR REPLACE INTO app_config (key, value) VALUES ('fetch.max_items_per_run', '3')").run();
        vi.stubGlobal('fetch', async () => rssResponse([1, 2, 3, 4, 5]
            .map(n => `<item><title>Index story ${n}</title><link>https://index.test/${n}</link><description>d</description></item>`)
            .join('')));

        await fetchSourceNews(env, 137);
        expect(await readFetchStats(env, 137)).toMatchObject({ items: 3, saved: 3, failed: 0 });
        expect(await db.prepare('SELECT COUNT(*) AS n FROM news_items WHERE source_id = 137').first()).toEqual({ n: 3 });
    });

    it('classifies only the new items and stores the model categories', async () => {
        await db.seed('news_sources', [
            { id: 138, name: 'CatSrc', feed_url: 'https://cat.test/rss', category: 'news', language: 'en' },
        ]);
        const run = env.AI.run;
        const classifyPrompts: string[] = [];
        env.AI.run = async (model: string, input?: any) => {
            if (input?.prompt) {
                // 推理型模型的真实返回形态：分析文字在前、OpenAI 兼容结构
                classifyPrompts.push(input.prompt);
                return { choices: [{ message: { content: 'Let me think. ["ai","stocks"]' } }] };
            }
            return run(model, input);
        };
        const feed = () => rssResponse(['Model launch', 'Index rallies']
            .map(n => `<item><title>${n}</title><link>https://cat.test/${encodeURIComponent(n)}</link><description>d</description></item>`)
            .join(''));
        vi.stubGlobal('fetch', async () => feed());

        await fetchSourceNews(env, 138);
        const rows = (await db.prepare('SELECT category FROM news_items WHERE source_id = 138 ORDER BY id').all<{ category: string }>()).results;
        expect(rows.map(r => r.category)).toEqual(['ai', 'stocks']);
        expect(classifyPrompts).toHaveLength(1);
        expect(classifyPrompts[0]).toContain('1. Model launch');

        // 第二轮：条目都已入库 → 只做 hash/URL 判重，不再调用分类模型
        await fetchSourceNews(env, 138);
        expect(classifyPrompts).toHaveLength(1);
        expect(await readFetchStats(env, 138)).toMatchObject({ items: 2, saved: 0, skippedDedup: 2, failed: 0 });
    });

    it('skips the vector check for stored items that lack a dedup hash, then backfills it', async () => {
        await db.seed('news_sources', [
            { id: 139, name: 'HashlessSrc', feed_url: 'https://hashless.test/rss', category: 'news', language: 'en' },
        ]);
        // "消失条目"：入库了但去重 hash 没写成（当时 invocation 的 D1 请求额度超限）
        await db.seed('news_items', [
            { id: 9201, source_id: 139, title: 'Hashless', url: 'https://hashless.test/a', description: 'd', published_at: '2026-01-02T03:04:05.000Z', is_deleted: 0 },
        ]);
        const run = env.AI.run;
        let aiCalls = 0;
        env.AI.run = async (model: string, input?: any) => { aiCalls++; return run(model, input); };
        vi.stubGlobal('fetch', async () => rssResponse(
            '<item><title>Hashless</title><link>https://hashless.test/a</link><description>d</description><pubDate>Fri, 30 Oct 2026 08:00:00 GMT</pubDate></item>',
        ));

        await fetchSourceNews(env, 139);

        // 只有回填 hash 的那一次 embedding：没有分类调用，也没有向量查重
        expect(aiCalls).toBe(1);
        const row = await db.prepare('SELECT dedup_hash FROM news_items WHERE id = 9201').first() as { dedup_hash: string | null };
        expect(row.dedup_hash).toBeTruthy();
        expect(await readFetchStats(env, 139)).toMatchObject({ items: 1, saved: 0, skippedDedup: 1, failed: 0 });
    });
});

describe('sanitizeDescription', () => {
    it('drops site navigation blobs', () => {
        const nav = '即时 时政 财经 同心 东西问 国际 社会 理论·评论 中国侨网 大湾区 文娱 体育 教育 法治 健康 生活 宗教 一带一路 创意 直播 视频 图片 专栏 各地 安徽 | 北京 | 重庆';
        expect(sanitizeDescription(nav)).toBeUndefined();
    });

    it('keeps normal chinese paragraphs', () => {
        const text = '中新网北京11月27日电 (记者 陈杭)北京市十六届人大常委会第二十七次会议27日表决通过《北京市民营经济促进条例》。';
        expect(sanitizeDescription(text)).toBe(text);
    });

    it('returns undefined for empty input', () => {
        expect(sanitizeDescription('')).toBeUndefined();
        expect(sanitizeDescription(undefined)).toBeUndefined();
    });
});

describe('isNoiseTitle', () => {
    it('drops forum chatter nodes', () => {
        expect(isNoiseTitle('[问与答] 有大哥知道壁挂炉风压开关吗')).toBe(true);
        expect(isNoiseTitle('[推广] 学生发来课件截图')).toBe(true);
        expect(isNoiseTitle('[二手] 出个显示器')).toBe(true);
    });

    it('keeps news-like titles', () => {
        expect(isNoiseTitle('[Claude] 进来说说哪些任务是你非交给 Claude 不可的')).toBe(false);
        expect(isNoiseTitle('央行发布存款利率新规')).toBe(false);
    });
});
