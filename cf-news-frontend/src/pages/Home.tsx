import { useEffect, useState, useCallback, useRef, lazy, Suspense } from 'react';
import type { NewsItem, NewsSource, User, Pagination } from '../types';
import {
  getNews, getSources, triggerFetch, getMe, triggerSummarize, getNewsItem,
  regenerateDigest, getUserDigest, toggleUserDigest, unsubscribePush, subscribePush, getConfig, getRecommendations,
} from '../api/client';
import { CATEGORIES } from '../utils/newsFormat';
import Header from '../components/Header';
import Sidebar from '../components/Sidebar';
import NewsCard from '../components/NewsCard';
import TrendingPanel from '../components/TrendingPanel';
import AuthModal from '../components/AuthModal';
import NewsDetailModal from '../components/NewsDetailModal';
import SourceManager from '../components/SourceManager';
import Footer from '../components/Footer';

import { useClipboardWS, jwtUserId } from '../hooks/useClipboardWS';
import { getDailyDigest, getDigestDates } from '../api/client';

const ClipboardShare = lazy(() => import('../components/ClipboardShare'));
const DailyDigest = lazy(() => import('../components/DailyDigest'));
const NewsQA = lazy(() => import('../components/NewsQA'));
const ExplorePanel = lazy(() => import('../components/ExplorePanel'));

export default function Home() {
  const [news, setNews] = useState<NewsItem[]>([]);
  const [sources, setSources] = useState<NewsSource[]>([]);
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(localStorage.getItem('token'));
  const [category, setCategory] = useState('all');
  const [sourceId, setSourceId] = useState<number | null>(null);
  // 默认中文优先；用户切换后记住选择
  const [lang, setLang] = useState<string>(() => localStorage.getItem('news_lang') ?? 'zh');
  const [filterSummary, setFilterSummary] = useState<string | undefined>(undefined);
  const [search, setSearch] = useState('');
  // 防抖后的已应用搜索词：停止输入 400ms 后才生效，避免每个按键都触发一次搜索请求（CJK LIKE 全表扫描）
  const [searchQuery, setSearchQuery] = useState('');
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState<Pagination | null>(null);
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState<{ msg: string; type: string } | null>(null);
  const [selectedNews, setSelectedNews] = useState<NewsItem | null>(null);
  const [showAuth, setShowAuth] = useState(false);
  const [hasNewNews, setHasNewNews] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [showManager, setShowManager] = useState(false);
  const [showClipboard, setShowClipboard] = useState(() => { try { return localStorage.getItem('cb_panel_open') === '1'; } catch { return false; } });
  const [digestEnabled, setDigestEnabled] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [digestData, setDigestData] = useState<import('../types').DailyDigest | null>(null);
  const [digestLoading, setDigestLoading] = useState(true);
  const [digestCollapsed, setDigestCollapsed] = useState(true);
  const [digestRegenerating, setDigestRegenerating] = useState(false);
  const [digestDates, setDigestDates] = useState<string[]>([]);
  const [showQA, setShowQA] = useState(false);
  const [showExplore, setShowExplore] = useState(false);
  const [showTrending, setShowTrending] = useState(false);
  const [loginToast, setLoginToast] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const latestIdRef = useRef(0);
  const digestRef = useRef<HTMLDivElement>(null);
  const cooldownTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const clipboard = useClipboardWS(token || '', showClipboard);

  useEffect(() => {
    if (clipboard.hasNewData) {
      setShowClipboard(true);
    }
  }, [clipboard.hasNewData]);

  const showToast = (msg: string, type = 'success') => { setToast({ msg, type }); setTimeout(() => setToast(null), 3000); };

  useEffect(() => { try { localStorage.setItem('cb_panel_open', showClipboard ? '1' : '0'); } catch {} }, [showClipboard]);

  // 扫码配对链接：#clipjoin=<10 分钟 token>，落地即登录并清理 hash
  useEffect(() => {
    const hash = window.location.hash;
    if (!hash.startsWith('#clipjoin=')) return;
    try {
      localStorage.setItem('token', decodeURIComponent(hash.substring('#clipjoin='.length)));
      window.history.replaceState({}, '', window.location.pathname + window.location.search);
      window.location.reload();
    } catch {}
  }, []);

  useEffect(() => {
    const hash = window.location.hash;
    if (!hash.startsWith('#clip=')) return;
    try {
      const raw = hash.substring('#clip='.length).replace(/-/g, '+').replace(/_/g, '/');
      const padded = raw + '='.repeat((4 - raw.length % 4) % 4);
      const content = decodeURIComponent(escape(atob(padded)));
      if (content && token) {
        clipboard.sendText(content);
        setShowClipboard(true);
        showToast('已接收临时投递文本');
        window.history.replaceState({}, '', window.location.pathname + window.location.search);
      }
    } catch {}
  }, [token, clipboard.sendText]);

  // Load daily digest
  useEffect(() => {
    getDailyDigest().then(data => {
      setDigestData(data.digest || null);
      setDigestLoading(false);
    }).catch(() => {
      setDigestLoading(false);
    });
    getDigestDates().then(setDigestDates).catch(() => {});
  }, []);

  async function handleDigestDateChange(date: string) {
    setDigestLoading(true);
    try {
      const data = await getDailyDigest(date);
      setDigestData(data.digest || null);
      setDigestCollapsed(false);
    } catch {}
    setDigestLoading(false);
  }

  async function handleRegenerateDigest() {
    setDigestRegenerating(true);
    try {
      const data = await regenerateDigest();
      if (data.digest) {
        setDigestData(data.digest);
        setDigestCollapsed(false);
      }
    } catch {}
    setDigestRegenerating(false);
  }

  useEffect(() => { if (token) { getMe().then(setUser).catch(() => { localStorage.removeItem('token'); setToken(null); }); } }, [token]);
  useEffect(() => { getSources().then(setSources).catch(() => {}); }, []);

  // On mount, check URL for shared news ID
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const id = params.get('id') || window.location.pathname.match(/^\/share\/(\d+)/)?.[1];
    if (id) {
      getNewsItem(parseInt(id)).then(item => {
        if (item) {
          setSelectedNews(item);
          document.title = `${item.title} - News`;
        }
      }).catch(() => {});
    }
  }, []);

  // 搜索防抖：输入停止 400ms 后才把 search 应用为 searchQuery（回车/面板搜索会立即应用，见 onSearch）
  useEffect(() => {
    const t = setTimeout(() => setSearchQuery(search), 400);
    return () => clearTimeout(t);
  }, [search]);

  // Load news when filters change（searchQuery = 防抖后的搜索词）
  useEffect(() => { (async () => {
    const items = await loadNews();
    if (items.length > 0 && page === 1) latestIdRef.current = Math.max(...items.map(n => n.id));
  })(); }, [category, sourceId, searchQuery, filterSummary, page, lang]);

  function selectNews(item: NewsItem) {
    setSelectedNews(item);
    document.title = `${item.title} - News`;
    getNewsItem(item.id).then(full => setSelectedNews(full)).catch(() => {});
    window.history.replaceState({}, '', `/share/${item.id}`);
  }
  function closeNews() {
    setSelectedNews(null);
    document.title = 'News - 每日新闻聚合';
    window.history.replaceState({}, '', '/');
  }

  // 侧栏「每日要闻」：要闻是信息流里的内联块，展开并滚过去即可（不新增视图状态）
  function openDigest() {
    setDigestCollapsed(false);
    setSidebarOpen(false);
    requestAnimationFrame(() => digestRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }

  function openClipboard() {
    setSidebarOpen(false);
    if (!token) {
      setLoginToast('请先登录以使用共享粘贴板');
      setTimeout(() => setLoginToast(null), 2500);
      return;
    }
    setShowClipboard(true);
  }

  const loadNews = useCallback(async (pg?: number): Promise<NewsItem[]> => {
    setLoading(true);
    try {
      const data = await getNews({ category: category === 'all' ? undefined : category, source_id: sourceId ?? undefined, search: searchQuery || undefined, lang, has_summary: filterSummary, page: pg || page, limit: 20 });
      setNews(data.news); setPagination(data.pagination); return data.news;
    } catch (err: any) {
      const status = err?.response?.status;
      const message = status === 429
        ? '请求过快，请稍后再试'
        : status
          ? `加载新闻失败 (${status})`
          : err?.code === 'ECONNABORTED'
            ? '加载新闻超时'
            : '加载新闻失败，请刷新重试';
      showToast(message, 'error');
      return [];
    } finally { setLoading(false); }
  }, [category, sourceId, searchQuery, filterSummary, page, lang]);

  useEffect(() => {
    const interval = setInterval(async () => {
      try {
        const data = await getNews({ category: category === 'all' ? undefined : category, lang, limit: 1 });
        if (data.news.length > 0 && data.news[0].id > latestIdRef.current && latestIdRef.current > 0) {
          setHasNewNews(true);
          if (page === 1) {
            const full = await getNews({ category: category === 'all' ? undefined : category, lang, limit: 20, page: 1 });
            if (full.news.length > 0) {
              setNews(full.news); setPagination(full.pagination);
              latestIdRef.current = Math.max(...full.news.map(n => n.id));
              setHasNewNews(false);
            }
          }
        }
      } catch {}
    }, 60000);
    return () => clearInterval(interval);
  }, [category, lang, page]);

  function goPage(p: number) { setPage(p); window.scrollTo(0, 0); }

  async function handleRefresh() {
    if (refreshing || cooldown > 0) return;
    setRefreshing(true);
    try {
      await triggerFetch(); showToast('✅ 新闻抓取完成，5 分钟后再试', 'success');
      const items = await loadNews(); if (items.length > 0) latestIdRef.current = Math.max(...items.map(n => n.id));
      setHasNewNews(false); setCooldown(300);
      if (cooldownTimerRef.current) clearInterval(cooldownTimerRef.current);
      cooldownTimerRef.current = setInterval(() => { setCooldown(c => { if (c <= 1) { if (cooldownTimerRef.current) clearInterval(cooldownTimerRef.current); return 0; } return c - 1; }); }, 1000);
    } catch { showToast('抓取失败', 'error'); } finally { setRefreshing(false); }
  }

  async function handleSummarize() {
    if (summarizing) return;
    const ids = news.filter(n => !n.ai_summary).map(n => n.id);
    if (ids.length === 0) { showToast('没有需要摘要的新闻', 'error'); return; }
    setSummarizing(true);
    try {
      const result = await triggerSummarize(ids);
      if (result.generated > 0) {
        const items = await loadNews();
        if (items.length > 0) setNews(items);
        showToast(`✅ 共生成 ${result.generated}/${ids.length} 条摘要`, 'success');
      } else {
        showToast('摘要生成失败', 'error');
      }
    } catch {
      showToast('摘要生成失败', 'error');
    }
    setSummarizing(false);
  }

  function handleLoginSuccess(t: string) { setToken(t); setShowAuth(false); }
  function handleLogout() { localStorage.removeItem('token'); setToken(null); setUser(null); }

  useEffect(() => {
    if (!token) return;
    getUserDigest()
      .then(d => setDigestEnabled(!!d.receive_digest)).catch(() => {});
  }, [token]);

  async function handleToggleDigest() {
    if (!token) return;
    try {
      const data = await toggleUserDigest();
      setDigestEnabled(!!data.receive_digest);
      showToast(data.receive_digest ? '✅ 已订阅每日摘要' : '已取消订阅');
    } catch { showToast('操作失败', 'error'); }
  }

  // 浏览器推送订阅：雷达关键词命中时接收通知。依赖 sw.js 的 push handler。
  async function handleTogglePush() {
    if (!token) return;
    try {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        showToast('当前浏览器不支持推送通知', 'error');
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      if (existing) {
        await existing.unsubscribe();
        await unsubscribePush(existing.endpoint);
        showToast('已关闭推送通知');
        return;
      }
      // VAPID 公钥（hex 未压缩点 → base64url）由后端配置，这里直接发订阅
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: await (async () => {
          // 从 /api/config 获取 VAPID 公钥（base64url）
          const cfg = await getConfig().catch(() => ({} as { vapidPublicKey?: string }));
          if (cfg.vapidPublicKey) return cfg.vapidPublicKey;
          // 兜底：内置公钥
          return 'BOPQpi7uMY/cbrennPLwpoY8GZxbbLuZu9902p2vuCMw7gsLBpG2Gh6KE09eZ6xepgfH0OywUwoXgC4FZQXFo';
        })(),
      });
      await subscribePush({ endpoint: sub.endpoint, keys: { p256dh: btoa(String.fromCharCode(...new Uint8Array(sub.getKey('p256dh')!))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''), auth: btoa(String.fromCharCode(...new Uint8Array(sub.getKey('auth')!))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') } });
      showToast('✅ 已开启推送通知（雷达命中时提醒）');
    } catch { showToast('推送订阅失败，请检查浏览器权限', 'error'); }
  }

  async function handleExport() {
    if (!token) return;
    try {
      const res = await fetch('/api/user/favorites/export', { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: '导出失败' }));
        showToast(err.error || '导出失败', 'error');
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `favorites-${new Date().toISOString().split('T')[0]}.md`;
      a.click(); URL.revokeObjectURL(url);
      showToast('✅ 导出成功');
    } catch { showToast('导出失败', 'error'); }
  }

  async function handleRecommendations() {
    if (!token) { showToast('请先登录', 'error'); return; }
    try {
      const data = await getRecommendations(20);
      const items = data.recommendations ?? [];
      if (items.length > 0) {
        setNews(items);
        showToast(`✅ 为你推荐 ${items.length} 条`);
      } else { showToast('暂无推荐'); }
    } catch { showToast('获取推荐失败', 'error'); }
  }

  // 生成页码窗口：保留首页/末页，中间显示当前页附近的 5 页
  function getPageNumbers(current: number, total: number): (number | '...')[] {
    const nums: (number | '...')[] = [1];
    const start = Math.max(2, current - 2);
    const end = Math.min(total - 1, current + 2);
    if (start > 2) nums.push('...');
    for (let i = start; i <= end; i++) nums.push(i);
    if (end < total - 1) nums.push('...');
    if (total > 1) nums.push(total);
    return nums;
  }

  return (
    <div className="min-h-screen bg-app text-fg">
      <Sidebar
        categories={CATEGORIES.filter(c => c.key !== 'general')}
        active={category}
        onSelectCategory={k => { setCategory(k); setPage(1); }}
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        showTrending={showTrending}
        showExplore={showExplore}
        showClipboard={showClipboard}
        onTrending={() => setShowTrending(true)}
        onExplore={() => setShowExplore(true)}
        onDigest={openDigest}
        onClipboard={openClipboard}
        onQA={() => setShowQA(true)}
      />
      <div className="md:pl-60">
      <div className="mx-auto w-full max-w-[1000px] px-4 pb-12 md:px-8">
      <Header
        user={user} refreshing={refreshing} cooldown={cooldown}
        search={search} lang={lang}
        sourceCount={sources.length}
        totalNews={pagination?.total ?? 0}
        lastFetchedAt={sources.reduce((latest, s) => s.last_fetched_at && s.last_fetched_at > latest ? s.last_fetched_at : latest, '')}
        sources={sources} sourceId={sourceId}
        digestEnabled={digestEnabled}
        onToggleDigest={handleToggleDigest}
        onExport={handleExport} onRecommendations={handleRecommendations} onTogglePush={handleTogglePush}
        onQA={() => setShowQA(true)}
        onLogin={() => setShowAuth(true)} onRegister={() => setShowAuth(true)}
        onRefresh={handleRefresh} onLogout={handleLogout}
        onSearchChange={setSearch} onSearch={() => { setSearchQuery(search); setPage(1); }}
        onLangChange={v => { setLang(v); localStorage.setItem('news_lang', v); setPage(1); }}
        onSourceChange={id => { setSourceId(id); setPage(1); }}
        showManager={showManager} onManageSources={() => setShowManager(!showManager)}
        showClipboard={showClipboard} onToggleClipboard={() => {
          if (!token) {
            setLoginToast('请先登录以使用共享粘贴板');
            setTimeout(() => setLoginToast(null), 2500);
            return;
          }
          setShowClipboard(!showClipboard);
        }}
        clipboardHasNew={clipboard.hasNewData}
        onClearClipboardFlag={clipboard.clearNewDataFlag}
        onToggleSidebar={() => setSidebarOpen(true)}
      />
      {hasNewNews && (
        <button type="button" className="mt-3 flex w-full items-center justify-center gap-2 rounded-md border border-accent/30 bg-accent-soft px-4 py-2 text-[12px] font-medium text-accent transition-colors duration-150 hover:border-accent/60" onClick={() => { setHasNewNews(false); setPage(1); loadNews(1); }}>
          <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3.75 13.5l10.5-11.25L12 10.5h8.25L9.75 21.75 12 13.5H3.75z" /></svg>
          有新新闻，点击刷新
        </button>
      )}
      <div ref={digestRef} className="scroll-mt-28 pt-4">
        <Suspense fallback={null}><DailyDigest digest={digestData} loading={digestLoading} collapsed={digestCollapsed} regenerating={digestRegenerating} dates={digestDates} onToggle={() => setDigestCollapsed(!digestCollapsed)} onRegenerate={handleRegenerateDigest} onDateChange={handleDigestDateChange} /></Suspense>
      </div>
      <div className="flex flex-wrap items-end justify-between gap-3 pb-2 pt-5">
        <div className="min-w-0">
          <h2 className="text-[17px] font-semibold tracking-tight text-fg">{CATEGORIES.find(c => c.key === category)?.label || '全部'}</h2>
          <p className="mt-0.5 text-[11px] leading-4 text-muted">
            {searchQuery ? `“${searchQuery}” · ` : ''}{pagination ? `${pagination.total.toLocaleString()} 条` : ''}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <button className="btn-filter" onClick={handleSummarize} disabled={summarizing}>{summarizing ? '生成中...' : 'AI 摘要'}</button>
          <button className={`btn-filter ${filterSummary ? 'border-accent/40 bg-accent-soft text-accent' : ''}`} aria-pressed={!!filterSummary} onClick={() => { setFilterSummary(filterSummary ? undefined : '1'); setPage(1); }}>有摘要</button>
        </div>
      </div>
      {showManager && token && <SourceManager token={token} onClose={() => setShowManager(false)} />}
      {showClipboard && token && <Suspense fallback={null}><ClipboardShare
        visible={showClipboard}
        onClose={() => setShowClipboard(false)}
        userId={jwtUserId(token)}
        text={clipboard.text}
        images={clipboard.images}
        connected={clipboard.connected}
        connecting={clipboard.connecting}
        pendingCount={clipboard.pendingCount}
        deviceName={clipboard.deviceName}
        onSendText={clipboard.sendText}
        onSendTextDirect={(content, deviceId) => clipboard.sendText(content, deviceId)}
        onSendImage={clipboard.sendImage}
        onSyncClipboard={clipboard.syncClipboard}
        onClearImages={clipboard.clearImages}
        incomingOffers={clipboard.incomingOffers}
        fileTransfers={clipboard.fileTransfers}
        devices={clipboard.devices}
        currentDeviceId={clipboard.currentDeviceId}
        onSendFile={clipboard.sendFile}
        onAcceptFile={clipboard.acceptFileOffer}
        onRejectFile={clipboard.rejectFileOffer}
        onCancelFile={clipboard.cancelFileTransfer}
        onRetryFile={clipboard.retryFileTransfer}
      /></Suspense>}
      {loading ? (
        <div className="mt-1 flex flex-col gap-2.5" aria-busy="true" aria-label="加载中">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="flex animate-pulse gap-4 rounded-xl border border-line bg-surface px-4 py-4 shadow-card">
              <div className="min-w-0 flex-1 space-y-2">
                <div className="h-2.5 w-36 rounded bg-elevated" />
                <div className="h-3.5 w-4/5 rounded bg-elevated" />
                <div className="h-3 w-full rounded bg-elevated/70" />
                <div className="h-3 w-1/2 rounded bg-elevated/70" />
              </div>
              <div className="h-[72px] w-24 shrink-0 rounded-lg bg-elevated" />
            </div>
          ))}
        </div>
      ) : (
        <>
          <div className="mt-1 flex flex-col gap-2.5">
            {news.length === 0 && (
              <div className="flex flex-col items-center justify-center py-24 text-center">
                <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full border border-line bg-surface">
                  <svg className="h-6 w-6 text-muted/60" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M6 3h9l5 5v13a1 1 0 0 1-1 1H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
                    <polyline points="15 3 15 8 20 8" />
                    <line x1="8" y1="13" x2="16" y2="13" />
                    <line x1="8" y1="17" x2="13" y2="17" />
                  </svg>
                </div>
                <p className="text-[14px] font-medium text-fg">暂无新闻</p>
                <p className="mt-1 text-[12px] text-muted">换个分类或刷新试试</p>
              </div>
            )}
            {news.map(item => <NewsCard key={item.id} item={item} token={token} onAuthRequired={() => setShowAuth(true)} onSelect={selectNews} />)}
          </div>
          {pagination && pagination.totalPages > 1 && (
            <div className="mt-6 flex flex-wrap items-center justify-center gap-1">
              <button className="btn-icon" disabled={page <= 1} onClick={() => goPage(page - 1)} aria-label="上一页">
                <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6" /></svg>
              </button>
              {getPageNumbers(page, pagination.totalPages).map((p, idx) =>
                p === '...' ? (
                  <span key={`ellipsis-${idx}`} className="flex h-7 w-7 select-none items-center justify-center text-[12px] text-muted">…</span>
                ) : (
                  <button key={p} className={`inline-flex h-7 min-w-7 items-center justify-center rounded-md px-1.5 text-[12px] font-medium transition-colors duration-150 ${p === page ? 'bg-accent text-on-accent' : 'text-muted hover:bg-elevated hover:text-fg'}`} onClick={() => goPage(p)} aria-current={p === page ? 'page' : undefined}>{p}</button>
                )
              )}
              <button className="btn-icon" disabled={page >= pagination.totalPages} onClick={() => goPage(page + 1)} aria-label="下一页">
                <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6" /></svg>
              </button>
            </div>
          )}
        </>
      )}
      <AuthModal visible={showAuth} onClose={() => setShowAuth(false)} onLoginSuccess={handleLoginSuccess} />
      <Suspense fallback={null}><NewsQA visible={showQA} onClose={() => setShowQA(false)} token={token} /></Suspense>
      <Suspense fallback={null}><ExplorePanel visible={showExplore} token={token} search={search} activeCategory={category} onClose={() => setShowExplore(false)} onSelectArticle={selectNews} onSearch={keyword => { setSearch(keyword); setSearchQuery(keyword); setPage(1); }} onAuthRequired={() => setShowAuth(true)} /></Suspense>
      <TrendingPanel visible={showTrending} onClose={() => setShowTrending(false)} onSearch={keyword => { setSearch(keyword); setSearchQuery(keyword); setPage(1); }} onSelectArticle={selectNews} />
      <NewsDetailModal item={selectedNews} token={token} onClose={closeNews} onOpenUrl={url => window.open(url, '_blank')} onSummaryGenerated={() => { loadNews(); }} />
      <Footer />
      {toast && <div role="status" className="fixed bottom-5 right-5 z-50 flex animate-slideIn items-center gap-2 rounded-lg border border-line bg-surface px-3.5 py-2 text-[13px] font-medium text-fg shadow-pop">
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${toast.type === 'success' ? 'bg-emerald-500' : 'bg-red-500'}`} />
        {toast.msg}
      </div>}
      {loginToast && <div role="status" className="fixed top-4 right-4 z-50 flex animate-slideIn items-center gap-2 rounded-lg border border-line bg-surface px-3.5 py-2 text-[13px] font-medium text-fg shadow-pop">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" />
        {loginToast}
      </div>}
      </div>
      </div>
    </div>
  );
}
