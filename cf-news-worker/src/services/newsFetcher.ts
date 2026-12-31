import { Bindings, NewsSource } from '../types';
import { indexNewsItem } from './tokenizer';
import { checkByHash, checkByVector, dedupText, storeDedupHash } from './dedup';
import { existsArchivedUrl, describeError } from './archive';
import { uploadNewsItem } from './aiSearch';
import { getCache, incrementCache, setCache, NEWS_ACTIVE_COUNT_KEY } from './cache';
import { fetchWithBrowser, needsBrowser } from './browserFetcher';
import { getScraper } from './scraper';
import { eq, sql } from 'drizzle-orm';
import { getDb } from '../db';
import { getConfigInt } from './aiProvider';
import { newsSources } from '../db/schema';

interface RSSItem {
    title: string;
    link: string;
    description?: string;
    content?: string;
    pubDate?: string;
    image?: string;
}

/**
 * 单次抓取的入库拆解。
 *
 * 为什么需要：源"在跑但永远 0 条"这类静默故障（2026-08 起的 36氪/澎湃等）在
 * last_fetched_count=0 上和"源确实没更新"完全无法区分，也没有任何日志留存
 * （Workers Logs 只在实时 tail 可见）。统计落 kv_cache，管理端可直接看到
 * items（feed 里解析到几条）/ saved / skippedDedup / skippedArchived / failed。
 */
export interface FetchStats {
    /** feed 解析出的条目数——0 表示抓取或解析阶段就失败了 */
    items: number;
    /** 新插入条数 */
    saved: number;
    /** 被标题/向量去重跳过 */
    skippedDedup: number;
    /** 归档库已有同 URL 跳过 */
    skippedArchived: number;
    /** 逐条入库异常（含 D1 写入受限） */
    failed: number;
    error: string | null;
}

/** 抓取统计的 kv_cache 前缀；保留 7 天，源长时间不跑也能看到最后一次的结论 */
export const FETCH_STATS_PREFIX = 'fetch:last:';
export const FETCH_STATS_TTL_SECONDS = 7 * 24 * 3600;

export function fetchStatsKey(sourceId: number): string {
    return `${FETCH_STATS_PREFIX}${sourceId}`;
}

/** 落盘一次抓取统计；本身失败绝不能影响抓取主流程 */
export async function recordFetchStats(env: Bindings, sourceId: number, stats: FetchStats): Promise<void> {
    try {
        const payload = JSON.stringify({ at: new Date().toISOString(), ...stats });
        await setCache(getDb(env), fetchStatsKey(sourceId), payload, FETCH_STATS_TTL_SECONDS);
    } catch (e) {
        console.error(`Failed to record fetch stats for source ${sourceId}:`, e);
    }
}

/** 读取最近一次抓取统计（管理端诊断用） */
export async function readFetchStats(env: Bindings, sourceId: number): Promise<(FetchStats & { at: string }) | null> {
    try {
        const raw = await getCache(getDb(env), fetchStatsKey(sourceId));
        return raw ? JSON.parse(raw) : null;
    } catch {
        return null;
    }
}

const CLASSIFY_BATCH = 30;
const CST_OFFSET_MS = 8 * 3600 * 1000;
const GMT_AS_LOCAL_FEED_HOSTS = new Set([
    'www.infoq.cn',
    'infoq.cn',
    'www.ithome.com',
    'ithome.com',
]);

function hasExplicitTimezone(dateStr: string): boolean {
    return /[+-]\d{2}:?\d{2}\s*$|Z\s*$|GMT|UTC/i.test(dateStr.trim());
}

function shouldTreatGMTAsLocal(source: Pick<NewsSource, 'feed_url' | 'url'>): boolean {
    for (const url of [source.feed_url, source.url]) {
        if (!url) continue;
        try {
            if (GMT_AS_LOCAL_FEED_HOSTS.has(new URL(url).hostname.toLowerCase())) return true;
        } catch {
            continue;
        }
    }
    return false;
}

export function normalizePublishedAt(pubDate: string | undefined, source: Pick<NewsSource, 'feed_url' | 'url' | 'language'>): string | null {
    if (!pubDate) return null;
    const d = new Date(pubDate);
    if (isNaN(d.getTime())) return null;

    const pubStr = pubDate.trim();
    const isGMT = /GMT|UTC/i.test(pubStr);
    // Only confirmed feeds get this correction. Some Chinese feeds label Beijing-local
    // wall-clock times as GMT, but many Chinese-language feeds use real UTC/GMT.
    if (isGMT && shouldTreatGMTAsLocal(source)) {
        return new Date(d.getTime() - CST_OFFSET_MS).toISOString();
    }

    // For timezone-less Chinese feeds, treat the wall-clock as China Standard Time.
    // For non-Chinese feeds, keep the runtime parse result instead of assuming CST.
    if (!hasExplicitTimezone(pubStr) && source.language === 'zh') {
        return new Date(d.getTime() - CST_OFFSET_MS).toISOString();
    }

    return d.toISOString();
}

function parseRSSFeed(xml: string): RSSItem[] {
    const items: RSSItem[] = [];
    const itemMatches = xml.match(/<item[^>]*>[\s\S]*?<\/item>/gi) || [];
    const entryMatches = xml.match(/<entry[^>]*>[\s\S]*?<\/entry>/gi) || [];
    const allItems = [...itemMatches, ...entryMatches];
    for (const item of allItems) {
        const title = extractTag(item, 'title');
        const link = extractLink(item);
        const description = extractTag(item, 'description') || extractTag(item, 'summary');
        const content = extractTag(item, 'content:encoded') || extractTag(item, 'content');
        const pubDate = extractTag(item, 'pubDate') || extractTag(item, 'published') || extractTag(item, 'updated');
        const image = extractImage(item);
        if (title && link) {
            items.push({
                title: cleanHTML(title),
                link,
                description: sanitizeDescription(description),
                content: content ? cleanHTML(content).substring(0, 8000) : undefined,
                pubDate: pubDate || undefined,
                image: image || undefined,
            });
        }
    }
    return items;
}

/** Parse JSON Feed format (https://www.jsonfeed.org/version/1.1/) */
function parseJSONFeed(jsonStr: string): RSSItem[] {
    try {
        const feed = JSON.parse(jsonStr);
        // Accept both {items: [...]} and plain [...] arrays (Hugo etc.)
        let items: Record<string, unknown>[];
        if (Array.isArray(feed)) {
            items = feed;
        } else if (feed && Array.isArray(feed.items)) {
            items = feed.items;
        } else {
            return [];
        }
        return items.map((item: Record<string, unknown>) => {
            const id = item.id ? String(item.id) : '';
            const url = item.url ? String(item.url) : item.link ? String(item.link) : item.external_url ? String(item.external_url) : id || '';
            const title = item.title ? String(item.title) : '';
            const contentHtml = item.content_html ? String(item.content_html) : '';
            const contentText = item.content_text ? String(item.content_text) : '';
            const summary = item.summary ? String(item.summary) : item.description ? String(item.description) : '';
            const datePublished = item.date_published ? String(item.date_published) : item.date_modified ? String(item.date_modified) : item.pubDate ? String(item.pubDate) : '';
            const image = item.image ? String(item.image) : item.banner_image ? String(item.banner_image) : item.thumbnail ? String(item.thumbnail) : '';
            return {
                title: title ? stripHTML(title) : (url ? extractTitleFromUrl(url) : ''),
                link: url,
                description: (summary || contentText || contentHtml).substring(0, 2000),
                content: (contentHtml || contentText).substring(0, 8000),
                pubDate: datePublished || undefined,
                image: image || undefined,
            };
        }).filter((item: RSSItem) => item.title && item.link);
    } catch (e) {
        console.error('Failed to parse JSON Feed:', e);
        return [];
    }
}

function stripHTML(html: string): string {
    return html.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
}

function extractTitleFromUrl(url: string): string {
    try {
        const path = new URL(url).pathname.replace(/\/$/, '').split('/').pop() || '';
        return decodeURIComponent(path).replace(/[-_]/g, ' ').replace(/\.[a-z]+$/, '').trim() || url;
    } catch {
        return url;
    }
}

function isJSONContentType(contentType: string | null): boolean {
    if (!contentType) return false;
    return contentType.startsWith('application/json') || contentType.startsWith('application/feed+json');
}

function isXMLContentType(contentType: string | null): boolean {
    if (!contentType) return false;
    return contentType.startsWith('text/xml') || contentType.startsWith('application/xml')
        || contentType.startsWith('application/rss+xml') || contentType.startsWith('application/atom+xml');
}

function parseFeedContent(content: string): RSSItem[] {
    const trimmed = content.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        return parseJSONFeed(content);
    }
    return parseRSSFeed(content);
}

function extractTag(xml: string, tag: string): string | undefined {
    const cdataRegex = new RegExp(`<${tag}[^>]*>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*</${tag}>`, 'i');
    const cdataMatch = xml.match(cdataRegex);
    if (cdataMatch) return cdataMatch[1].trim();
    const regex = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i');
    const match = xml.match(regex);
    return match ? match[1].trim() : undefined;
}

function extractLink(xml: string): string | undefined {
    const linkTag = extractTag(xml, 'link');
    if (linkTag && !linkTag.includes('<')) return linkTag;
    const atomLinkMatch = xml.match(/<link[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
    if (atomLinkMatch) return atomLinkMatch[1];
    const linkContentMatch = xml.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
    if (linkContentMatch) return linkContentMatch[1].trim();
    return undefined;
}

function extractImage(xml: string): string | undefined {
    const mediaMatch = xml.match(/<media:content[^>]*url=["']([^"']+)["'][^>]*\/?>/i);
    if (mediaMatch) return mediaMatch[1];
    const enclosureMatch = xml.match(/<enclosure[^>]*url=["']([^"']+)["'][^>]*\/?>/i);
    if (enclosureMatch) return enclosureMatch[1];
    const imgMatch = xml.match(/<img[^>]*src=["']([^"']+)["'][^>]*\/?>/i);
    if (imgMatch) return imgMatch[1];
    return undefined;
}

function cleanHTML(html: string): string {
    return html
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * 有些站点把整页导航/版权条塞进 <description>（实测中新网财经：2000 字符的
 * "即时 时政 财经 … 安徽 | 北京 | 重庆"，2356 行）。中文正文几乎不用空格，
 * 空格分隔片段 ≥20 段即可判定为导航块，直接丢掉，别让它进摘要和列表。
 */
/**
 * 论坛源（V2EX）的节点标签：[问与答]/[推广]/[二手] 这类没有新闻价值，
 * 实测占 V2EX 日入库的 ~40%，还挤占 D1 写入与摘要配额。
 */
const NOISE_TITLE_TAGS = ['[问与答]', '[推广]', '[二手]', '[求职]', '[生活]', '[酷工作]', '[职场话题]', '[投资]', '[交易]', '[买房]', '[汽车]', '[宠物]'];

export function isNoiseTitle(title: string): boolean {
    const t = (title || '').trim();
    return NOISE_TITLE_TAGS.some(tag => t.startsWith(tag));
}

export function sanitizeDescription(desc: string | undefined): string | undefined {
    if (!desc) return undefined;
    const text = cleanHTML(desc);
    if (!text) return undefined;
    if (text.split(/\s+/).filter(Boolean).length >= 20) return undefined;
    return text.substring(0, 2000);
}

const classifyCache = new Map<string, string>();
const CLASSIFY_MODEL = '@cf/zai-org/glm-4.7-flash';
const CLASSIFY_CATEGORIES = ['tech', 'ai', 'news', 'finance', 'entertainment', 'stocks', 'funds'];

async function batchClassifyCategories(
    env: Bindings,
    source: NewsSource,
    items: RSSItem[]
): Promise<string[]> {
    const categories = new Array<string>(items.length).fill(source.category);

    for (let start = 0; start < items.length; start += CLASSIFY_BATCH) {
        const end = Math.min(start + CLASSIFY_BATCH, items.length);
        const batch = items.slice(start, end);

        const uncached: number[] = [];
        for (let j = 0; j < batch.length; j++) {
            const text = `${batch[j].title} ${batch[j].description || ''}`;
            const cached = classifyCache.get(text);
            if (cached) {
                categories[start + j] = cached;
            } else {
                uncached.push(j);
            }
        }
        if (uncached.length === 0) continue;

        try {
            // 模型必须还在 Workers AI 目录里：上一代写死的 llama-3.1-8b 2026-05 下线后
            // 每批都 5028 失败，且旧 prompt 是个没拼标题的残缺模板，分类从未生效过
            const lines = uncached.map(j => `${batch[j].title} — ${(batch[j].description || '').slice(0, 120)}`.slice(0, 200));
            const prompt = `Classify each news item into exactly one category: ${CLASSIFY_CATEGORIES.join(', ')}.\n\n`
                + lines.map((line, i) => `${i + 1}. ${line}`).join('\n')
                + `\n\nReturn only a JSON array of ${uncached.length} lowercase category strings in the same order, e.g. ["tech","ai","news"].`;
            const result = await env.AI.run(CLASSIFY_MODEL, {
                prompt, max_tokens: 400 + uncached.length * 8, temperature: 0.1,
                gateway: { id: 'default', cacheTtl: 86400, skipCache: false },
            }) as { response?: string; output_text?: string; choices?: { message?: { content?: string } }[] } | string;

            const text = (typeof result === 'string' ? result : result.response ?? result.choices?.[0]?.message?.content ?? result.output_text ?? '').trim();
            // 取最后一个不含嵌套括号的 [...]：推理型模型可能先输出一段分析文字
            const arrays = text.match(/\[[^\[\]]*\]/g);
            if (!arrays) {
                console.error(`Classify parse failed for ${source.name} batch ${start}: ${text.slice(0, 200)}`);
                continue;
            }
            const parsed = JSON.parse(arrays[arrays.length - 1]);
            if (!Array.isArray(parsed)) continue;
            for (let k = 0; k < parsed.length && k < uncached.length; k++) {
                const cat = String(parsed[k]).toLowerCase();
                const matched = CLASSIFY_CATEGORIES.find(v => cat.includes(v));
                const finalCat = matched || source.category;
                categories[start + uncached[k]] = finalCat;
                const cacheText = `${batch[uncached[k]].title} ${batch[uncached[k]].description || ''}`;
                classifyCache.set(cacheText, finalCat);
            }
        } catch (e) {
            console.error(`Batch classify failed for ${source.name} batch ${start}: ${describeError(e)}`);
            // 配额用完 / 子请求超限不会只坏一批：继续跑只会把 invocation 剩余的子请求
            // 额度烧光（1492 条的 feed 要 50 批，之后的入库/摘要入队全部被拒）
            break;
        }
    }
    return categories;
}
/**
 * 抓取结果。error 为"抓取/解析阶段失败的原因"——以前所有失败都 return []，
 * processSource 只能记 error: null，和"源确实没有新条目"无法区分。
 * 只有拿到可用 feed 时 error 才为空（HTTP 非 2xx 但浏览器兜底成功也算成功）。
 */
interface FeedFetchResult {
    items: RSSItem[];
    error?: string;
}

function looksLikeFeed(raw: string): boolean {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) return true;
    return /<\?xml|<rss|<feed|<item|<entry/i.test(raw);
}

async function fetchFeed(env: Bindings, source: NewsSource): Promise<FeedFetchResult> {
    try {
        // Check if a scraper is available for this source (by feed_url or url)
        const scraper = getScraper(source.feed_url);
        if (scraper) {
            console.log(`Scraping ${source.name} via scraper...`);
            const scraped = await scraper(env);
            return { items: scraped.map(item => ({ title: item.title, link: item.link, description: item.description, pubDate: item.pubDate })) };
        }

        // 非 2xx 时的失败原因：浏览器兜底成功则丢弃，仍是空内容就带上
        let failure: string | null = null;
        let raw: string | null = null;
        if (needsBrowser(source.feed_url)) {
            console.log(`Using browser rendering for ${source.name}`);
            raw = await fetchWithBrowser(env, source.feed_url);
            if (raw) {
                const trimmed = raw.trim();
                if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
                    // JSON Feed - use as-is
                } else {
                    const rssMatch = raw.match(/<rss[\s\S]*<\/rss>/i) || raw.match(/<feed[\s\S]*<\/feed>/i);
                    if (rssMatch) raw = rssMatch[0];
                }
            }
            if (!raw) failure = 'browser rendering returned no content';
        }
        if (!raw) {
            const response = await fetch(source.feed_url, {
                headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' },
                signal: AbortSignal.timeout(20_000),
            });
            if (!response.ok) {
                console.error(`Failed to fetch ${source.name}: ${response.status}`);
                failure = `HTTP ${response.status}`;
                const body = await response.text().catch(() => '');
                if (body.length > 0 && !/<\?xml|<rss|<feed/i.test(body) && !body.trim().startsWith('{')) {
                    console.log(`Retrying ${source.name} via browser rendering (HTTP ${response.status})...`);
                    const browserRaw = await fetchWithBrowser(env, source.feed_url);
                    if (browserRaw && looksLikeFeed(browserRaw)) raw = browserRaw;
                }
            } else {
                const contentType = response.headers.get('content-type') || '';
                raw = await response.text();
                // 方案 A：重定向或内容类型不匹配时，先检查内容是否包含 feed 标记
                const hasFeedMarkers = /<\?xml[^>]*>|<rss[\s\S]*?<\/rss>|<feed[\s\S]*?<\/feed>/i.test(raw);
                if (isJSONContentType(contentType) || isXMLContentType(contentType) || hasFeedMarkers) {
                    // Content-Type 确认为 feed，或内容中直接包含 feed 标记（重定向后内容类型可能被 CF 改写为 text/plain）
                    if (hasFeedMarkers && !isXMLContentType(contentType) && !isJSONContentType(contentType)) {
                        console.log(`[${source.name}] redirect/final response has feed markers but non-feed content-type (${contentType}) — parsing anyway`);
                    }
                } else if (raw.length > 0) {
                    console.log(`Direct fetch returned HTML/non-feed (${contentType}) for ${source.name}, retrying via browser...`);
                    const browserRaw = await fetchWithBrowser(env, source.feed_url);
                    if (browserRaw && looksLikeFeed(browserRaw)) raw = browserRaw;
                    else failure = `non-feed response (content-type ${contentType || 'unknown'})`;
                }
            }
        }
        if (!raw) return { items: [], error: failure ?? 'empty response' };
        const items = parseFeedContent(raw);
        // 非 feed（HTML 登陆页/反爬页）会被解析成 0 条——必须记成错误而不是"源没更新"
        if (items.length === 0 && !looksLikeFeed(raw)) {
            return { items, error: failure ? `${failure}, unparseable content` : 'response is not a feed' };
        }
        return { items };
    } catch (error) {
        console.error(`Error fetching ${source.name}:`, error);
        return { items: [], error: describeError(error) };
    }
}

type ExistingRow = {
    id: number; dedup_hash: string | null; category: string; title: string;
    description: string | null; content: string | null; image_url: string | null; published_at: string | null;
};

async function saveNewsItems(
    env: Bindings, source: NewsSource, items: RSSItem[], skipSummary = false,
): Promise<FetchStats> {
    const stats: FetchStats = {
        items: items.length, saved: 0, skippedDedup: 0, skippedArchived: 0, failed: 0, error: null,
    };
    const db = getDb(env);
    // 免费档每个 invocation 只有 50 个子请求（AI / Vectorize / AI Search / 队列投递
    // 都算，D1 另计 1000 次）。一条全新文章要向量查重 2 + 写去重向量 2 + AI Search
    // 上传 1 + 摘要/配图入队 2 ≈ 7 个，超限后上传与入队被静默拒绝、整轮快照被冲掉
    //（OpenAI Blog 2026-12 实测）。每轮只收前 N 条新的，其余留给后续轮次 ——
    // 已入库的按 hash/URL 判重只花 D1，所以积压会自然排空。
    const maxNew = await getConfigInt(env, 'fetch.max_new_per_run', 6);

    // 第一遍只做查重，筛出真正要写的条目：hash 命中只花 D1；按 URL 已在主库的
    //（含入库了但去重向量没写成的"消失条目"）不再花 AI/Vectorize 子请求重复判定
    const fresh: RSSItem[] = [];
    const existing: { item: RSSItem; row: ExistingRow }[] = [];
    for (const item of items) {
        if (fresh.length >= maxNew) {
            console.log(`Reached fetch.max_new_per_run=${maxNew}, leaving the rest for the next run`);
            break;
        }
        try {
            const text = dedupText(item.title, item.description);
            if (await checkByHash(env, text)) {
                stats.skippedDedup++;
                continue;
            }
            const found = await db.all<ExistingRow>(sql`
                SELECT id, dedup_hash, category, title, description, content, image_url, published_at
                FROM news_items WHERE url = ${item.link} LIMIT 1
            `);
            if (found.length > 0) {
                stats.skippedDedup++;
                existing.push({ item, row: found[0] });
                continue;
            }
            if (await checkByVector(env, text)) {
                stats.skippedDedup++;
                continue;
            }
            // 冷热分库：URL 最终防线——归档侧已有同 URL 时跳过（主库 UNIQUE(url) 只
            // 保护单侧，改写过标题的旧文若重生会造成同 URL 双份）
            if (await existsArchivedUrl(env, item.link)) {
                stats.skippedArchived++;
                continue;
            }
            fresh.push(item);
        } catch (error) {
            stats.failed++;
            stats.error = describeError(error);
            console.error(`Error checking item: ${describeError(error)}`);
        }
    }

    // 只对要入库的新条目分类：一批 1 个 AI 子请求（以前对 feed 前 100 条每轮都分
    // 类，模型下线后每轮白烧 1–4 个子请求）
    const categories = await batchClassifyCategories(env, source, fresh);
    const writes: { item: RSSItem; category: string; prev: ExistingRow | null }[] = [
        ...existing.map(e => ({ item: e.item, category: e.row.category, prev: e.row })),
        ...fresh.map((item, i) => ({ item, category: categories[i] || source.category, prev: null })),
    ];

    const newItems: { id: number; title: string; description?: string; content?: string; url?: string }[] = [];
    const imageLessItems: { id: number; title: string; category: string }[] = [];
    let backfilled = 0;
    for (const { item, category, prev } of writes) {
        try {
            if (prev) {
                // 已入库且内容没变的条目不再写：以前每轮对 feed 里每条老文章各发一次
                // UPDATE，一天上万次空写，占的是 D1 写入配额
                const unchanged = prev.title === item.title
                    && (prev.description ?? null) === (item.description ?? null)
                    && (prev.content ?? null) === (item.content ?? null)
                    && (prev.image_url ?? null) === (item.image ?? null)
                    && !!prev.published_at;
                if (unchanged) {
                    // "消失条目"回填去重 hash（每轮最多 5 条），之后每轮只花一次 hash 查询
                    if (!prev.dedup_hash && backfilled < 5) {
                        backfilled++;
                        storeDedupHash(env, prev.id, item.title, item.description).catch(e => console.error(`Dedup failed:`, e));
                    }
                    continue;
                }
            }

            // 无 pubDate 的源（澎湃/知乎这类第三方 RSS 桥）以前会得到 NULL，导致文章
            // 不进日报、时间线、趋势——统一用抓取时刻兜底。重抓已有行时不覆盖原值
            // （见下方 ON CONFLICT），避免老文章被"顶"到今天。
            const publishedAt = normalizePublishedAt(item.pubDate, source) ?? new Date().toISOString();
            // RETURNING 一次往返拿回 id + created_at：DO UPDATE 分支不改 created_at，
            // 因此 created_at 与本次写入值相同才是真正的新插入（last_row_id 在 upsert
            // 下恒 > 0，会把老文章重抓也算成新增）
            const createdAt = new Date().toISOString();
            const rows = await db.all<{ id: number; created_at: string }>(sql`
                INSERT INTO news_items
                (source_id, title, url, description, content, image_url, category, published_at, created_at)
                VALUES (${source.id}, ${item.title}, ${item.link}, ${item.description || null}, ${item.content || null}, ${item.image || null}, ${category}, ${publishedAt}, ${createdAt})
                ON CONFLICT(url) DO UPDATE SET
                    title = excluded.title, description = excluded.description,
                    content = excluded.content, category = excluded.category,
                    -- 保留已有发布时间（老文章不会被抓取时刻顶到最新），仅当原行为空时补上
                    published_at = COALESCE(news_items.published_at, excluded.published_at),
                    image_url = COALESCE(excluded.image_url, news_items.image_url)
                RETURNING id, created_at
            `);
            const row = rows[0];

            // 后续索引/上传只对新行做：老行早已建过 FTS/去重向量/AI Search
            if (row && row.id > 0 && row.created_at === createdAt) {
                stats.saved++;
                newItems.push({ id: row.id, title: item.title, description: item.description, content: item.content, url: item.link });
                if (!item.image) {
                    imageLessItems.push({ id: row.id, title: item.title, category });
                }
                indexNewsItem(env, row.id, item.title, item.description).catch(e => console.error(`Index failed:`, e));
                storeDedupHash(env, row.id, item.title, item.description).catch(e => console.error(`Dedup failed:`, e));
                uploadNewsItem(env, { id: row.id, title: item.title, description: item.description, content: item.content, category, published_at: publishedAt || undefined }).catch(e => console.error(`AI Search upload failed:`, e));
            }
        } catch (error) {
            stats.failed++;
            stats.error = describeError(error);
            // 原因必须进日志：Workers Logs 对 Error 对象只留栈不留 message（2026-12 排障时看不到 D1 错误文本）
            if (!String(error).includes('UNIQUE')) console.error(`Error saving item: ${describeError(error)}`);
        }
    }

    if (stats.saved > 0) {
        // 维护新闻总数计数器（kv_cache）：默认列表页 total 在 TTL 内免于全表 COUNT；
        // 增量只加值不动 TTL，过期后由路由侧 remember() 自动重算真实值
        incrementCache(getDb(env), NEWS_ACTIVE_COUNT_KEY, stats.saved)
            .catch(e => console.error('Counter increment failed:', e));
    }

    if (newItems.length > 0 && !skipSummary) {
        // Enqueue one summary job per item so AI calls run in their own queue
        // invocation — keeps the fetch invocation under the Workers subrequest
        // cap (a single source can hold 50-100 articles × 10 provider/model
        // attempts = far beyond the 50/1000 subrequest limit).
        console.log(`Enqueueing ${newItems.length} summary jobs...`);
        for (const item of newItems.slice(0, 50)) {
            await env.NEWS_QUEUE.send({
                type: 'generate_summary', newsId: item.id, title: item.title,
                description: item.description, content: item.content, url: item.url,
            });
        }
    }
    // Image-less new items get a Pixabay stock illustration via the queue —
    // independent of skipSummary (unlike AI summaries, it is cheap and free).
    if (imageLessItems.length > 0) {
        console.log(`Enqueueing ${imageLessItems.length} stock illustration jobs...`);
        for (const item of imageLessItems.slice(0, 20)) {
            await env.NEWS_QUEUE.send({
                type: 'illustrate_stock', newsId: item.id, title: item.title, category: item.category,
            });
        }
    }
    return stats;
}
async function processSource(env: Bindings, source: NewsSource, skipSummary: boolean): Promise<number> {
    const t0 = Date.now();
    const db = getDb(env);
    try {
        console.log(`Fetching ${source.name}...`);
        const { items: rawItems, error: feedError } = await fetchFeed(env, source);
        // 整站索引型 feed（OpenAI Blog 1492 条）每轮只看最新的 N 条：每条的查重/分类
        // 都要花 invocation 的请求额度，老条目本来也早已入库
        const maxItems = await getConfigInt(env, 'fetch.max_items_per_run', 100);
        const items = rawItems.filter(it => !isNoiseTitle(it.title)).slice(0, maxItems);
        const fetchMs = Date.now() - t0;
        console.log(`[${fetchMs}ms] Got ${items.length} items from ${source.name}`);

        const stats = await saveNewsItems(env, source, items, skipSummary);
        if (feedError) stats.error = feedError;
        console.log(
            `[${Date.now() - t0}ms] Saved ${stats.saved}/${stats.items} from ${source.name}`
            + ` (dedup=${stats.skippedDedup}, archived=${stats.skippedArchived}, failed=${stats.failed})`,
        );
        await recordFetchStats(env, source.id, stats);

        await db.update(newsSources)
            .set({ last_fetched_at: sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`, last_fetched_count: stats.saved })
            .where(eq(newsSources.id, source.id));
        return stats.saved;
    } catch (e) {
        console.error(`Error processing ${source.name}:`, e);
        await recordFetchStats(env, source.id, {
            items: 0, saved: 0, skippedDedup: 0, skippedArchived: 0, failed: 1, error: describeError(e),
        });
        return 0;
    }
}

const SOURCES_CACHE_KEY = 'fetch:sources';

export async function fetchNews(env: Bindings, skipSummary = false): Promise<void> {
    console.log('Starting news fetch enqueue...');
    const db = getDb(env);
    let rows: NewsSource[];
    try {
        rows = await db.select({
            id: newsSources.id,
            name: newsSources.name,
            url: newsSources.url,
            feed_url: newsSources.feed_url,
            category: newsSources.category,
            language: newsSources.language,
            source_type: newsSources.source_type,
            enabled: newsSources.enabled,
            sort_order: newsSources.sort_order,
        })
            .from(newsSources)
            .where(sql`enabled = 1`)
            .orderBy(newsSources.sort_order)
            .all() as unknown as NewsSource[];
        // 成功读取后写 KV 快照：读配额耗尽时抓取靠它继续入队（见下方 catch）
        await env.KV.put(SOURCES_CACHE_KEY, JSON.stringify(rows), { expirationTtl: 7 * 24 * 3600 })
            .catch(e => console.error('Failed to cache source list:', e));
    } catch (e) {
        // 读配额耗尽：退回 KV 快照。news_sources 变更低频，7 天 TTL 内的漂移可接受；
        // 快照也没有就只剩放弃本轮（写侧 INSERT/UPDATE 一直可用）。
        const cached = await env.KV.get(SOURCES_CACHE_KEY, 'json').catch(() => null) as NewsSource[] | null;
        if (!cached || cached.length === 0) {
            console.error('fetchNews: source list read failed and no KV snapshot:', e);
            return;
        }
        rows = cached;
        console.log(`fetchNews: using KV snapshot of ${rows.length} sources (D1 read failed)`);
    }

    console.log(`Found ${rows.length} enabled sources`);

    let enqueued = 0;
    for (const source of rows) {
        // 源配置随消息走：queue consumer 不再读 news_sources（读配额耗尽时唯一通路）
        await env.NEWS_QUEUE.send({ type: 'fetch_source', sourceId: source.id, skipSummary, source });
        enqueued++;
    }

    console.log(`News fetch enqueued ${enqueued} sources`);
}

export async function fetchSourceNews(
    env: Bindings, sourceId: number, skipSummary = false, preloaded?: NewsSource,
): Promise<number> {
    let source = preloaded;
    if (!source) {
        const db = getDb(env);
        const rows = await db.select({
            id: newsSources.id,
            name: newsSources.name,
            url: newsSources.url,
            feed_url: newsSources.feed_url,
            category: newsSources.category,
            language: newsSources.language,
            source_type: newsSources.source_type,
            enabled: newsSources.enabled,
            sort_order: newsSources.sort_order,
        })
            .from(newsSources)
            .where(eq(newsSources.id, sourceId))
            .all() as unknown as NewsSource[];

        source = rows[0];
    }
    if (!source) throw new Error('Source not found');

    const saved = await processSource(env, source, skipSummary);
    if (saved > 0) {
        await env.KV.put('news_cache_ver', String(Date.now())).catch(e => console.error('Failed to bump cache version:', e));
    }
    return saved;
}
