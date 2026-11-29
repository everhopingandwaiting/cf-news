import { useState, useRef, useEffect } from 'react';
import { formatTime } from '../utils/newsFormat';
import { isDark, toggleTheme } from '../utils/theme';

interface Props {
  user: { username: string } | null;
  refreshing: boolean;
  cooldown: number;
  search: string;
  lang: string;
  sourceCount: number;
  totalNews: number;
  lastFetchedAt: string;
  showManager: boolean;
  showClipboard: boolean;
  sources: { id: number; name: string; language: string }[];
  sourceId: number | null;
  digestEnabled: boolean;
  clipboardHasNew?: boolean;
  onClearClipboardFlag?: () => void;
  onToggleDigest: () => void;
  onExport: () => void;
  onRecommendations: () => void;
  onTogglePush: () => void;
  onQA: () => void;
  onLogin: () => void;
  onRegister: () => void;
  onRefresh: () => void;
  onLogout: () => void;
  onSearchChange: (val: string) => void;
  onSearch: () => void;
  onLangChange: (val: string) => void;
  onSourceChange: (id: number | null) => void;
  onManageSources: () => void;
  onToggleClipboard: () => void;
  onToggleSidebar: () => void;
}

const iconBtn = 'btn-icon relative shrink-0';

export default function Header(props: Props) {
  const {
    user, refreshing, cooldown, search, lang, sourceCount, totalNews, lastFetchedAt, showManager, showClipboard,
    sources, sourceId, digestEnabled, clipboardHasNew, onClearClipboardFlag, onToggleDigest, onExport,
    onRecommendations, onTogglePush, onQA, onLogin, onRegister, onRefresh, onLogout, onSearchChange, onSearch,
    onLangChange, onSourceChange, onManageSources, onToggleClipboard, onToggleSidebar,
  } = props;

  const [showMenu, setShowMenu] = useState(false);
  const [dark, setDark] = useState(isDark);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const disabled = refreshing || cooldown > 0;
  const grouped: Record<string, typeof sources> = {};
  sources.forEach(s => { if (!grouped[s.language]) grouped[s.language] = []; grouped[s.language].push(s); });

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setShowMenu(false);
    }
    if (showMenu) document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [showMenu]);

  // ⌘K / Ctrl+K 聚焦搜索
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchRef.current?.focus();
      }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  return (
    <header className="sticky top-0 z-30 -mx-4 border-b border-line bg-app/85 px-4 backdrop-blur-md md:-mx-8 md:px-8">
      <div className="flex h-14 items-center gap-2">
        <button className={`${iconBtn} md:hidden`} onClick={onToggleSidebar} aria-label="打开导航">
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><line x1="4" y1="7" x2="20" y2="7" /><line x1="4" y1="12" x2="20" y2="12" /><line x1="4" y1="17" x2="20" y2="17" /></svg>
        </button>

        <div className="relative min-w-0 flex-1 sm:max-w-[400px]">
          <button className="absolute left-0 top-0 grid h-9 w-9 place-items-center text-muted transition-colors hover:text-fg" onClick={onSearch} aria-label="搜索">
            <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><line x1="21" y1="21" x2="16.5" y2="16.5" /></svg>
          </button>
          <input
            ref={searchRef}
            className="h-9 w-full rounded-md border border-line bg-elevated pl-9 pr-14 text-[13px] text-fg outline-none transition placeholder:text-muted/70 focus:border-accent/60 focus:bg-surface focus:ring-2 focus:ring-accent/15"
            placeholder="搜索新闻..."
            value={search}
            onChange={e => onSearchChange(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && onSearch()}
          />
          <kbd className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border border-line px-1.5 py-0.5 font-mono text-[10px] text-muted">⌘K</kbd>
        </div>

        <div className="ml-auto flex items-center gap-1">
          <button className={iconBtn} onClick={onRefresh} disabled={disabled} title={refreshing ? '刷新中' : cooldown > 0 ? `${Math.ceil(cooldown / 60)} 分钟后可刷新` : '刷新新闻'}>
            <svg className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.6 5.9" /><polyline points="20 4 20 11 13 11" /></svg>
            {cooldown > 0 && !refreshing && <span className="absolute -bottom-1 -right-1 rounded bg-elevated px-1 font-mono text-[9px] text-muted">{Math.ceil(cooldown / 60)}m</span>}
          </button>
          <button
            className={iconBtn}
            onClick={() => setDark(toggleTheme())}
            aria-label={dark ? '切换到浅色模式' : '切换到深色模式'}
            title={dark ? '浅色模式' : '深色模式'}
          >
            {dark ? (
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4" /><line x1="12" y1="2" x2="12" y2="4" /><line x1="12" y1="20" x2="12" y2="22" /><line x1="4.9" y1="4.9" x2="6.3" y2="6.3" /><line x1="17.7" y1="17.7" x2="19.1" y2="19.1" /><line x1="2" y1="12" x2="4" y2="12" /><line x1="20" y1="12" x2="22" y2="12" /><line x1="4.9" y1="19.1" x2="6.3" y2="17.7" /><line x1="17.7" y1="6.3" x2="19.1" y2="4.9" /></svg>
            ) : (
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" /></svg>
            )}
          </button>
          <button className={iconBtn} onClick={onToggleClipboard} title="共享粘贴板" aria-label="共享粘贴板">
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="7" y="4" width="10" height="17" rx="2" /><path d="M9 4a3 3 0 0 1 6 0" /></svg>
            {clipboardHasNew && <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-red-500 ring-2 ring-app" />}
          </button>

          {user ? (
            <div className="relative" ref={menuRef}>
              <button
                className="flex h-9 items-center gap-1.5 rounded-md pl-1 pr-2 text-[12px] text-muted transition-colors hover:bg-elevated hover:text-fg"
                onClick={() => { const next = !showMenu; setShowMenu(next); if (next) onClearClipboardFlag?.(); }}
                aria-expanded={showMenu}
              >
                <span className="grid h-6 w-6 place-items-center rounded-full bg-accent-soft text-[11px] font-semibold text-accent">{user.username.slice(0, 1).toUpperCase()}</span>
                <span className="hidden max-w-[80px] truncate font-medium sm:inline">{user.username}</span>
                <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><polyline points="6 9 12 15 18 9" /></svg>
              </button>
              {showMenu && (
                <div className="absolute right-0 top-full z-50 mt-1.5 w-48 rounded-lg border border-line bg-surface py-1 shadow-pop animate-slideUp">
                  {[
                    { label: '为你推荐', action: onRecommendations },
                    { label: 'AI 问答', action: onQA },
                    { label: digestEnabled ? '取消每日摘要' : '订阅每日摘要', action: onToggleDigest, tone: digestEnabled ? 'text-emerald-500' : '' },
                    { label: '导出收藏', action: onExport },
                    { label: '推送通知', action: onTogglePush },
                    { label: '共享粘贴板', action: onToggleClipboard, tone: showClipboard ? 'text-accent' : '' },
                    { label: showManager ? '关闭源管理' : '源管理', action: onManageSources },
                  ].map(item => (
                    <button
                      key={item.label}
                      className={`flex w-full items-center gap-2 px-3.5 py-1.5 text-left text-[13px] hover:bg-elevated ${item.tone || 'text-fg/90'}`}
                      onClick={() => { item.action(); setShowMenu(false); }}
                    >{item.label}</button>
                  ))}
                  <div className="my-1 border-t border-line" />
                  <button className="flex w-full items-center gap-2 px-3.5 py-1.5 text-left text-[13px] text-muted hover:bg-elevated" onClick={() => { onLogout(); setShowMenu(false); }}>退出登录</button>
                </div>
              )}
            </div>
          ) : (
            <>
              <button className="btn-ghost" onClick={onLogin}>登录</button>
              <button className="btn-primary" onClick={onRegister}>注册</button>
            </>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 pb-2">
        <div className="hidden items-center gap-2 sm:flex">
          <button
            className={`text-[11px] transition-colors ${user ? 'text-muted hover:text-accent' : 'text-muted/60'}`}
            onClick={user ? onManageSources : undefined}
            title={user ? (showManager ? '关闭源管理' : '源管理') : undefined}
          >
            {sourceCount > 0 ? `${sourceCount} 源 · ${totalNews > 0 ? totalNews.toLocaleString() : '-'} 条` : ''}
          </button>
          {lastFetchedAt && <span className="text-[11px] text-muted/60">更新 {formatTime(lastFetchedAt)}</span>}
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          <select
            className="h-7 cursor-pointer rounded-md border border-line bg-elevated px-2 text-[11px] text-muted outline-none transition hover:text-fg focus:border-accent/60"
            value={lang} onChange={e => onLangChange(e.target.value)} aria-label="语言">
            <option value="zh">中文</option>
            <option value="ja">日本語</option>
            <option value="ko">한국어</option>
            <option value="en">EN</option>
            <option value="">所有语言</option>
          </select>
          <select
            className="h-7 max-w-[130px] cursor-pointer rounded-md border border-line bg-elevated px-2 text-[11px] text-muted outline-none transition hover:text-fg focus:border-accent/60"
            value={sourceId ?? ''} onChange={e => onSourceChange(e.target.value ? Number(e.target.value) : null)} aria-label="来源">
            <option value="">全部来源</option>
            {Object.entries(grouped).map(([l, list]) => (
              <optgroup key={l} label={l === 'zh' ? '中文' : l === 'ja' ? '日本語' : l === 'ko' ? '한국어' : '英文'}>
                {list.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </optgroup>
            ))}
          </select>
        </div>
      </div>
    </header>
  );
}