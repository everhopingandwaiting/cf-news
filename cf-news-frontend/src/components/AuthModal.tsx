import { useState, useEffect, useRef, type FormEvent } from 'react';
import { login, register, getConfig } from '../api/client';

interface Props {
  visible: boolean;
  onClose: () => void;
  onLoginSuccess: (token: string) => void;
}

type Mode = 'login' | 'register';

// 轮询等待 index.html 异步加载的 Turnstile 脚本就绪；超时静默返回（由调用方按
// best-effort 降级），避免弱网/广告拦截下 window.turnstile 永远 undefined。
function waitForTurnstileScript(timeoutMs: number): Promise<void> {
  return new Promise(resolve => {
    const start = Date.now();
    const tick = () => {
      const ts = (window as any).turnstile;
      if (ts && typeof ts.render === 'function') return resolve();
      if (Date.now() - start >= timeoutMs) return resolve();
      setTimeout(tick, 100);
    };
    tick();
  });
}

export default function AuthModal({ visible, onClose, onLoginSuccess }: Props) {
  const [mode, setMode] = useState<Mode>('login');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const turnstileRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);
  const turnstileTokenRef = useRef('');
  const turnstileTokenAtRef = useRef(0);
  const turnstileResolveRef = useRef<((token: string) => void) | null>(null);
  const challengeRef = useRef<Promise<string> | null>(null);
  const challengeSeqRef = useRef(0);

  // Render Turnstile widget after we have the site key AND the async script is
  // ready. 之前直接 `window.turnstile?.render`：脚本未就绪时静默跳过、永不重试，
  // 提交必然失败。现在脚本与 /api/config 并行等待（各 8s 上限），渲染加 try/catch。
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    const setup = async () => {
      const [cfg] = await Promise.all([
        getConfig().catch(() => null),
        waitForTurnstileScript(8000),
      ]);
      const ts = (window as any).turnstile;
      if (cancelled || !cfg?.turnstileSiteKey || !ts || !turnstileRef.current || widgetIdRef.current) return;
      try {
        widgetIdRef.current = ts.render(turnstileRef.current, {
          sitekey: cfg.turnstileSiteKey,
          callback: (token: string) => {
            turnstileTokenRef.current = token;
            turnstileTokenAtRef.current = Date.now();
            if (turnstileResolveRef.current) {
              turnstileResolveRef.current(token);
              turnstileResolveRef.current = null;
            }
          },
        }) || null;
        if (widgetIdRef.current) startChallenge(); // 预热：用户还在输密码时就把 token 拿到
      } catch {
        widgetIdRef.current = null;
      }
    };
    setup();
    return () => {
      cancelled = true;
      challengeSeqRef.current++; // 作废仍在跑的挑战，别让它的超时回调清掉下一次弹窗的状态
      challengeRef.current = null;
      turnstileResolveRef.current = null;
      if (widgetIdRef.current) {
        try { (window as any).turnstile?.remove(widgetIdRef.current); } catch {}
        widgetIdRef.current = null;
      }
      turnstileTokenRef.current = '';
    };
  }, [visible]);

  if (!visible) return null;

  // Turnstile token 单次有效且 300s 过期：之前把 render 时拿到的 token 一直复用，
  // 填密码慢一点或第一次密码输错再点，第二次必然 siteverify 失败 → 用户只看到
  // "验证失败，请重试"。现在超过 90s 即作废、提交后也清空，每次新 execute 前 reset。
  // 挑战在弹窗打开时预热（execute 一次），提交只等 3s，拿不到就按 best-effort 放行。
  const TOKEN_MAX_AGE_MS = 90_000;
  const SUBMIT_WAIT_MS = 3000;

  function dropTurnstileToken() {
    turnstileTokenRef.current = '';
    turnstileTokenAtRef.current = 0;
  }

  function startChallenge(): Promise<string> {
    const ts = (window as any).turnstile;
    if (!ts || !widgetIdRef.current) return Promise.resolve('');
    // 上一轮 token 已被 siteverify 消费，必须 reset 才会重新签发
    try { ts.reset(widgetIdRef.current); } catch {}
    // seq 保证"上一轮挑战的 15s 超时"不会把这一轮的 resolver/ref 清掉（弹窗关掉再打开
    // 时旧 timer 仍在跑，否则新挑战的 promise 永远不 resolve，Turnstile 静默失效）
    const seq = ++challengeSeqRef.current;
    let settled = false;
    const pending = new Promise<string>(resolve => {
      const finish = (token: string) => {
        settled = true;
        clearTimeout(timer);
        if (challengeSeqRef.current === seq) {
          challengeRef.current = null;
          turnstileResolveRef.current = null;
        }
        resolve(token);
      };
      const timer = setTimeout(() => finish(''), 15000);
      turnstileResolveRef.current = (token: string) => finish(token);
      try { ts.execute(widgetIdRef.current); } catch { finish(''); }
    });
    // execute() 同步抛错时 finish 已经跑过，这里再赋值会把已 settle 的 promise 塞回去，
    // 之后 ensureTurnstileToken 永远复用它、不再发新挑战 → Turnstile 静默失效。
    if (!settled) challengeRef.current = pending;
    return pending;
  }

  async function ensureTurnstileToken(): Promise<string> {
    if (turnstileTokenRef.current && Date.now() - turnstileTokenAtRef.current < TOKEN_MAX_AGE_MS) {
      return turnstileTokenRef.current;
    }
    dropTurnstileToken();
    if (!(window as any).turnstile) return ''; // 脚本未加载（弱网/广告拦截）：直接降级，不白等
    const pending = challengeRef.current ?? startChallenge();
    return await Promise.race([
      pending,
      new Promise<string>(r => setTimeout(() => r(''), SUBMIT_WAIT_MS)),
    ]);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);
    const token = await ensureTurnstileToken();
    // 校验过就作废（Turnstile token 单次有效），下次提交重新 execute
    if (token) dropTurnstileToken();
    // Turnstile best-effort（与 auth.ts 登录/注册语义一致）：拿得到 token 就带上、
    // 由后端强校验 siteverify；拿不到不阻塞——验证服务弱网/被拦截时不应锁死用户。
    try {
      if (mode === 'register') {
        await register(username, email, password, token || undefined);
        setMode('login'); setUsername(''); setPassword('');
      } else {
        const data = await login(email, password, token || undefined);
        localStorage.setItem('token', data.token);
        onLoginSuccess(data.token);
        onClose();
      }
    } catch (err: any) { setError(err.response?.data?.error || '操作失败'); }
    setLoading(false);
  }

  return (
    <div className="fixed inset-0 bg-black/40 backdrop-blur-sm z-50 flex items-center justify-center" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="bg-white rounded-lg p-8 w-full max-w-sm border border-gray-200 shadow-xl animate-[slideUp_0.25s_ease]">
        <h2 className="text-xl font-semibold mb-6 text-center text-gray-900">{mode === 'login' ? '用户登录' : '用户注册'}</h2>
        <form onSubmit={handleSubmit}>
          {mode === 'register' && (
            <div className="mb-4">
              <label className="block mb-1.5 text-gray-400 text-[13px]">用户名</label>
              <input className="w-full px-3.5 py-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm text-gray-900 outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/20" value={username} onChange={e => setUsername(e.target.value)} placeholder="你的昵称" required />
            </div>
          )}
          <div className="mb-4">
            <label className="block mb-1.5 text-gray-400 text-[13px]">邮箱地址</label>
            <input type="email" className="w-full px-3.5 py-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm text-gray-900 outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/20" value={email} onChange={e => setEmail(e.target.value)} placeholder="your@email.com" required />
          </div>
          <div className="mb-4">
            <label className="block mb-1.5 text-gray-400 text-[13px]">密码</label>
            <input type="password" className="w-full px-3.5 py-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm text-gray-900 outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/20" value={password} onChange={e => setPassword(e.target.value)} placeholder="输入密码" required />
          </div>
          {error && <div className="text-red-500 text-[13px] text-center mb-3">{error}</div>}
          <div ref={turnstileRef} className="mb-3 flex justify-center" />
          <button type="submit" disabled={loading} className="w-full py-3 rounded-lg bg-indigo-500 text-white font-medium text-sm hover:bg-indigo-600 transition disabled:opacity-50">{loading ? '处理中...' : mode === 'login' ? '登录' : '注册'}</button>
        </form>
        <div className="text-center mt-4 text-gray-400 text-[13px]">
          {mode === 'login' ? <>还没有账号？ <a className="text-indigo-500 cursor-pointer font-medium" onClick={() => { setMode('register'); setError(''); }}>立即注册</a></>
            : <>已有账号？ <a className="text-indigo-500 cursor-pointer font-medium" onClick={() => { setMode('login'); setError(''); }}>去登录</a></>}
        </div>
      </div>
    </div>
  );
}
