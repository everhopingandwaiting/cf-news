import { describe, it, expect } from 'vitest';
import { saveSnapshot, readSnapshot } from '../../services/edgeCache';

/** 只需 c.req.url / c.env.KV / c.executionCtx.waitUntil，够 snapshot 两条路径用 */
function makeCtx(url: string) {
    const store = new Map<string, string>();
    const pending: Promise<unknown>[] = [];
    const ctx = {
        req: { url },
        env: {
            KV: {
                get: async (key: string) => store.get(key) ?? null,
                put: async (key: string, value: string) => void store.set(key, value),
            },
        },
        executionCtx: { waitUntil: (p: Promise<unknown>) => void pending.push(p) },
    } as unknown as Parameters<typeof saveSnapshot>[0];
    return { ctx, store, pending };
}

const flush = (pending: Promise<unknown>[]) => Promise.all(pending);

describe('edgeCache snapshot', () => {
    it('saveSnapshot 只缓存默认首屏，可被 readSnapshot 读回', async () => {
        const { ctx, pending } = makeCtx('https://news.slivermoss.site/api/news?lang=zh&page=1&limit=20');
        saveSnapshot(ctx, Response.json({ news: [{ id: 1 }], total: 1 }), 1);
        await flush(pending);

        const res = await readSnapshot(ctx, 1);
        expect(res?.headers.get('X-Stale')).toBe('1');
        expect(await res?.json()).toEqual({ news: [{ id: 1 }], total: 1 });

        // 翻页不写快照
        saveSnapshot(ctx, Response.json({ news: [] }), 2);
        await flush(pending);
        expect(await readSnapshot(ctx, 2)).toBeNull();
    });

    it('带过滤（search/source_id/has_summary/category/未知 lang）的请求不存也不读', async () => {
        const filtered = [
            'https://news.slivermoss.site/api/news?lang=zh&page=1&search=byd',
            'https://news.slivermoss.site/api/news?lang=zh&page=1&source_id=4',
            'https://news.slivermoss.site/api/news?lang=zh&page=1&has_summary=1',
            'https://news.slivermoss.site/api/news?lang=zh&page=1&category=tech',
            // 任意 lang 会无限扩 key → 匿名请求刷一次就白写 2 次 KV
            'https://news.slivermoss.site/api/news?lang=zz&page=1',
        ];
        for (const url of filtered) {
            const { ctx, store, pending } = makeCtx(url);
            saveSnapshot(ctx, Response.json({ news: [1] }), 1);
            await flush(pending);
            expect(store.size).toBe(0);
            expect(await readSnapshot(ctx, 1)).toBeNull();
        }
    });

    it('节流窗口内重复保存只写一次，KV 读为空时 readSnapshot 返回 null', async () => {
        const { ctx, store, pending } = makeCtx('https://news.slivermoss.site/api/news?page=1');
        expect(await readSnapshot(ctx, 1)).toBeNull();

        saveSnapshot(ctx, Response.json({ news: [1] }), 1);
        await flush(pending);
        const firstAt = store.get('news:snap:all:all:at');
        expect(firstAt).toBeTruthy();

        // 第二次内容不同但仍在窗口内 → 不覆盖
        saveSnapshot(ctx, Response.json({ news: [2] }), 1);
        await flush(pending);
        expect(store.get('news:snap:all:all:at')).toBe(firstAt);
        expect(await (await readSnapshot(ctx, 1))!.json()).toEqual({ news: [1] });
    });
});
