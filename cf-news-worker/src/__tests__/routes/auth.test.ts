import { describe, it, expect, vi, beforeAll } from 'vitest';
import { buildTestApp, request, MOCK_ENV } from '../helpers';

describe('Auth API', () => {
  beforeAll(() => {
    // Turnstile siteverify is called on every register/login; stub it to pass.
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ success: true })));
  });

  const { app, db } = buildTestApp();

  it('POST /api/auth/register - creates a new user', async () => {
    const { status, body } = await request(app, db, '/api/auth/register', {
      method: 'POST',
      body: { email: 'newuser@test.com', password: 'password123', username: 'newuser' },
    });
    expect(status).toBe(201);
    expect(body.token).toBeTruthy();
    expect(body.user.email).toBe('newuser@test.com');
    expect(body.user.id).toBeGreaterThan(0);
    expect(body.user.username).toBe('newuser');
  });

  it('POST /api/auth/register - rejects missing fields', async () => {
    const { status } = await request(app, db, '/api/auth/register', {
      method: 'POST',
      body: { email: 'test@test.com' },
    });
    expect(status).toBe(400);
  });

  it('POST /api/auth/register - allows missing turnstile token (best-effort)', async () => {
    // Turnstile is best-effort: a missing token must not block registration
    // (the invisible widget occasionally fails to produce one). Brute force is
    // handled separately by login rate limiting.
    const res = await app.fetch(new Request('http://localhost/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'noturnstile@test.com', password: 'pass123' }),
    }), { ...MOCK_ENV, DB: db }, { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as any);
    expect(res.status).toBe(201);
  });

  it('POST /api/auth/register - rejects invalid turnstile token', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;
    const res = await app.fetch(new Request('http://localhost/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'badtoken@test.com', password: 'pass123', turnstileToken: 'invalid-token' }),
    }), { ...MOCK_ENV, DB: db }, { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as any);
    expect(res.status).toBe(403);
    globalThis.fetch = origFetch;
  });

  it('POST /api/auth/login - tolerates timeout-or-duplicate turnstile token (stale client token)', async () => {
    // 客户端复用已消费的 token 时 siteverify 返回 timeout-or-duplicate；这与「不带
    // token」等价，不能让用户看到「验证失败，请重试」。
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ success: false, 'error-codes': ['timeout-or-duplicate'] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;
    const { status, body } = await request(app, db, '/api/auth/login', {
      method: 'POST',
      body: { email: 'nobody@test.com', password: 'pass123', turnstileToken: 'used-token' },
    });
    globalThis.fetch = origFetch;
    expect(status).toBe(401);
    expect(body.error).toBe('邮箱或密码错误');
  });

  it('POST /api/auth/register - rejects duplicate email', async () => {
    await request(app, db, '/api/auth/register', {
      method: 'POST',
      body: { email: 'dup@test.com', password: 'pass123' },
    });
    const { status } = await request(app, db, '/api/auth/register', {
      method: 'POST',
      body: { email: 'dup@test.com', password: 'pass123' },
    });
    expect(status).toBe(409);
  });

  it('POST /api/auth/login - succeeds with valid credentials', async () => {
    await request(app, db, '/api/auth/register', {
      method: 'POST',
      body: { email: 'login@test.com', password: 'password123' },
    });
    const { status, body } = await request(app, db, '/api/auth/login', {
      method: 'POST',
      body: { email: 'login@test.com', password: 'password123' },
    });
    expect(status).toBe(200);
    expect(body.token).toBeTruthy();
  });

  it('POST /api/auth/login - fails with wrong password', async () => {
    await request(app, db, '/api/auth/register', {
      method: 'POST',
      body: { email: 'wrongpw@test.com', password: 'password123' },
    });
    const { status } = await request(app, db, '/api/auth/login', {
      method: 'POST',
      body: { email: 'wrongpw@test.com', password: 'wrongpassword' },
    });
    expect(status).toBe(401);
  });

  it('POST /api/auth/login - 凭证从 KV 读取，D1 读配额耗尽也不 500', async () => {
    // 生产 7500 会拒绝 `users WHERE email`，登录必须能只靠 KV 完成
    const kvRow = {
      id: 4242, email: 'kvcache@test.com', password_hash: 'not-the-right-hash',
      username: 'kvcache', role: 'user', created_at: '', updated_at: '',
    };
    const get = vi.fn(async (key: string) => (key === 'user:kvcache@test.com' ? kvRow : null));
    const put = vi.fn(async () => {});
    const env = { ...MOCK_ENV, DB: db, KV: { get, put, delete: async () => {} } };
    const res = await app.fetch(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'kvcache@test.com', password: 'whatever' }),
    }), env, { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as any);
    expect(res.status).toBe(401);
    expect(get).toHaveBeenCalledWith('user:kvcache@test.com', 'json');
    expect(put).not.toHaveBeenCalled();
  });

  it('POST /api/auth/login - locks account after repeated failures', async () => {
    await request(app, db, '/api/auth/register', {
      method: 'POST',
      body: { email: 'locked@test.com', password: 'password123' },
    });

    for (let i = 0; i < 5; i++) {
      const { status } = await request(app, db, '/api/auth/login', {
        method: 'POST',
        body: { email: 'locked@test.com', password: 'wrongpassword' },
      });
      expect(status).toBe(401);
    }

    const { status, body } = await request(app, db, '/api/auth/login', {
      method: 'POST',
      body: { email: 'locked@test.com', password: 'password123' },
    });
    expect(status).toBe(429);
    expect(body.error).toContain('登录失败次数过多');
  });

  it('POST /api/auth/login - clears failure counter after successful login', async () => {
    await request(app, db, '/api/auth/register', {
      method: 'POST',
      body: { email: 'clearfail@test.com', password: 'password123' },
    });

    await request(app, db, '/api/auth/login', {
      method: 'POST',
      body: { email: 'clearfail@test.com', password: 'wrongpassword' },
    });

    const ok = await request(app, db, '/api/auth/login', {
      method: 'POST',
      body: { email: 'clearfail@test.com', password: 'password123' },
    });
    expect(ok.status).toBe(200);

    for (let i = 0; i < 4; i++) {
      const { status } = await request(app, db, '/api/auth/login', {
        method: 'POST',
        body: { email: 'clearfail@test.com', password: 'wrongpassword' },
      });
      expect(status).toBe(401);
    }

    const stillAllowed = await request(app, db, '/api/auth/login', {
      method: 'POST',
      body: { email: 'clearfail@test.com', password: 'password123' },
    });
    expect(stillAllowed.status).toBe(200);
  });

  it('GET /api/auth/me - returns user info with valid token', async () => {
    const { body: regBody } = await request(app, db, '/api/auth/register', {
      method: 'POST',
      body: { email: 'me@test.com', password: 'password123' },
    });
    const { status, body } = await request(app, db, '/api/auth/me', {
      headers: { 'Authorization': `Bearer ${regBody.token}` },
    });
    expect(status).toBe(200);
    expect(body.user.email).toBe('me@test.com');
  });

  it('GET /api/auth/me - rejects invalid token', async () => {
    const invalidToken = `${btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${btoa(JSON.stringify({
      sub: 1,
      email: 'me@test.com',
      role: 'user',
      exp: Math.floor(Date.now() / 1000) + 3600,
    }))}.${btoa('bad-signature')}`;
    const { status } = await request(app, db, '/api/auth/me', {
      headers: { 'Authorization': `Bearer ${invalidToken}` },
    });
    expect(status).toBe(401);
  });
});
