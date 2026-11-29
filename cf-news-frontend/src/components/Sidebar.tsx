import { useEffect } from 'react';
import type { ReactNode } from 'react';
import CategoryNav from './CategoryNav';

interface Props {
  categories: { key: string; label: string }[];
  active: string;
  onSelectCategory: (key: string) => void;
  open: boolean;
  onClose: () => void;
  showTrending: boolean;
  showExplore: boolean;
  showClipboard: boolean;
  onTrending: () => void;
  onExplore: () => void;
  onDigest: () => void;
  onClipboard: () => void;
  onQA: () => void;
}

const icon = 'w-4 h-4 shrink-0';

function ToolIcon({ name }: { name: 'trend' | 'compass' | 'calendar' | 'clipboard' | 'sparkle' }) {
  const paths: Record<string, ReactNode> = {
    trend: <><polyline points="3 17 9 11 13 15 21 7" /><polyline points="15 7 21 7 21 13" /></>,
    compass: <><circle cx="12" cy="12" r="9" /><polygon points="15.5 8.5 13.5 13.5 8.5 15.5 10.5 10.5" /></>,
    calendar: <><rect x="3" y="5" width="18" height="16" rx="2" /><line x1="3" y1="10" x2="21" y2="10" /><line x1="8" y1="3" x2="8" y2="7" /><line x1="16" y1="3" x2="16" y2="7" /></>,
    clipboard: <><rect x="7" y="4" width="10" height="17" rx="2" /><path d="M9 4a3 3 0 0 1 6 0" /></>,
    sparkle: <><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" /></>,
  };
  return (
    <svg className={icon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  );
}

export default function Sidebar({
  categories, active, onSelectCategory, open, onClose,
  showTrending, showExplore, showClipboard,
  onTrending, onExplore, onDigest, onClipboard, onQA,
}: Props) {
  const tools: { key: string; label: string; icon: 'trend' | 'compass' | 'calendar' | 'clipboard' | 'sparkle'; active: boolean; onClick: () => void }[] = [
    { key: 'trending', label: '趋势', icon: 'trend', active: showTrending, onClick: onTrending },
    { key: 'explore', label: '探索', icon: 'compass', active: showExplore, onClick: onExplore },
    { key: 'digest', label: '每日要闻', icon: 'calendar', active: false, onClick: onDigest },
    { key: 'clipboard', label: '粘贴板', icon: 'clipboard', active: showClipboard, onClick: onClipboard },
    { key: 'qa', label: 'AI 问答', icon: 'sparkle', active: false, onClick: onQA },
  ];

  // 移动端抽屉：Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  return (
    <>
      {open && <div className="fixed inset-0 z-40 bg-black/50 md:hidden" onClick={onClose} aria-hidden="true" />}
      <aside
        className={`fixed inset-y-0 left-0 z-50 flex w-60 flex-col border-r border-line bg-app transition-transform duration-200 ease-out md:translate-x-0 ${open ? 'translate-x-0' : '-translate-x-full'}`}
        aria-label="主导航"
      >
        <div className="flex h-14 shrink-0 items-center gap-2 px-4">
          <button className="flex min-w-0 items-center gap-2.5" onClick={onQA} title="AI 问答">
            <span className="grid h-6 w-6 place-items-center rounded-md bg-accent text-[11px] font-bold text-on-accent">N</span>
            <span className="truncate text-[14px] font-semibold tracking-tight text-fg">AI News Hub</span>
          </button>
          <button className="btn-icon ml-auto h-7 w-7 md:hidden" onClick={onClose} aria-label="收起导航">
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
          </button>
        </div>
        <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-6">
          <p className="px-2 pb-1.5 pt-2 text-[11px] font-medium tracking-wider text-muted/70">分类</p>
          <CategoryNav categories={categories} active={active} onSelect={onSelectCategory} onNavigate={onClose} />
          <p className="px-2 pb-1.5 pt-5 text-[11px] font-medium tracking-wider text-muted/70">工具</p>
          <div className="flex flex-col gap-0.5">
            {tools.map(t => (
              <button
                key={t.key}
                className={`nav-row ${t.active ? 'bg-elevated font-medium text-fg' : ''}`}
                onClick={() => { t.onClick(); onClose(); }}
              >
                <ToolIcon name={t.icon} />
                <span>{t.label}</span>
              </button>
            ))}
          </div>
        </nav>
      </aside>
    </>
  );
}