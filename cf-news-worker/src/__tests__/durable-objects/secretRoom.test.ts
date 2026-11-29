import { describe, it, expect, vi, afterEach } from 'vitest';
import { SecretRoom, normalizeCode } from '../../durable-objects/secretRoom';

function makeRoom() {
    const data = new Map<string, any>();
    let alarm: number | null = null;
    const storage = {
        put: async (k: string, v: any) => { data.set(k, v); },
        get: async (k: string) => (data.has(k) ? data.get(k) : null),
        delete: async (k: string) => { data.delete(k); },
        list: async (opts: { prefix?: string } = {}) =>
            new Map(Array.from(data.entries()).filter(([k]) => k.startsWith(opts.prefix ?? ''))),
        setAlarm: async (t: number) => { alarm = t; },
        getAlarm: async () => alarm,
    };
    const room = new SecretRoom({ storage } as any, {});
    return { room, data, getAlarm: () => alarm };
}

function post(room: SecretRoom, path: string, body: unknown) {
    return room.fetch(new Request(`https://secret${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    }));
}

const PAYLOAD = { salt: 'c2FsdA==', iv: 'aXY=', ct: 'Y2lwaGVy' };

afterEach(() => {
    vi.restoreAllMocks();
});

describe('SecretRoom 一次性取件码', () => {
    it('存密文返回分组取件码，取一次后即焚', async () => {
        const { room, data } = makeRoom();
        const putRes = await post(room, '/put', { payload: PAYLOAD, hint: '给同事' });
        expect(putRes.status).toBe(200);
        const put = await putRes.json() as any;
        expect(put.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
        expect(put.expiresAt).toBeGreaterThan(Date.now());

        // 服务端只存密文，不存明文
        expect(JSON.stringify(Array.from(data.values()))).not.toContain('明文');

        const takeRes = await post(room, '/take', { code: put.code.toLowerCase() });
        expect(takeRes.status).toBe(200);
        const take = await takeRes.json() as any;
        expect(take.payload).toEqual(PAYLOAD);
        expect(take.hint).toBe('给同事');

        const again = await post(room, '/take', { code: put.code });
        expect(again.status).toBe(404);
    });

    it('过期取件码返回 410，且取出即删（不再留到 alarm）', async () => {
        const { room, data } = makeRoom();
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now);
        const put = await (await post(room, '/put', { payload: PAYLOAD, ttlMs: 60_000 })).json() as any;
        vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);

        const res = await post(room, '/take', { code: put.code });
        expect(res.status).toBe(410);
        expect(data.size).toBe(0);
    });

    it('拒绝缺字段、超大密文与非法码', async () => {
        const { room } = makeRoom();
        expect((await post(room, '/put', { payload: { ct: 'x' } })).status).toBe(400);
        expect((await post(room, '/put', { payload: { ...PAYLOAD, ct: 'x'.repeat(400_001) } })).status).toBe(413);
        expect((await post(room, '/take', { code: 'ABC' })).status).toBe(400);
        expect((await post(room, '/take', { code: 'ABCD-EFGH' })).status).toBe(404);
    });

    it('ttl 被夹在 1 分钟到 60 分钟之间', async () => {
        const { room } = makeRoom();
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now);
        const short = await (await post(room, '/put', { payload: PAYLOAD, ttlMs: 1 })).json() as any;
        const long = await (await post(room, '/put', { payload: PAYLOAD, ttlMs: 9 * 60 * 60_000 })).json() as any;
        expect(short.expiresAt - now).toBe(60_000);
        expect(long.expiresAt - now).toBe(60 * 60_000);
    });

    it('alarm 清掉过期记录，保留未过期的并重新定时', async () => {
        const { room, data, getAlarm } = makeRoom();
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now);
        await post(room, '/put', { payload: PAYLOAD, ttlMs: 60_000 });
        vi.spyOn(Date, 'now').mockReturnValue(now + 30_000);
        const live = await (await post(room, '/put', { payload: PAYLOAD, ttlMs: 60 * 60_000 })).json() as any;

        vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);
        await room.alarm();

        const keys = Array.from(data.keys());
        expect(keys).toHaveLength(1);
        expect(keys[0]).toBe(`s:${normalizeCode(live.code)}`);
        expect(getAlarm()).toBeGreaterThan(now + 61_000);
    });
});

describe('normalizeCode', () => {
    it('统一大小写并去掉分隔符与非字母数字', () => {
        expect(normalizeCode(' abcd-efgh ')).toBe('ABCDEFGH');
        expect(normalizeCode('ABCD_EFGH!')).toBe('ABCDEFGH');
        expect(normalizeCode(undefined)).toBe('');
        expect(normalizeCode(123)).toBe('');
    });
});
