import { useState, useRef, useEffect } from 'react';
import type { DailyDigest as DailyDigestType } from '../types';

const COPY_MAX_LEN = 3000;

interface Props {
  digest: DailyDigestType | null;
  loading: boolean;
  collapsed: boolean;
  regenerating: boolean;
  dates: string[];
  onToggle: () => void;
  onRegenerate: () => void;
  onDateChange: (date: string) => void;
}

export default function DailyDigest({ digest, loading, collapsed, regenerating, dates, onToggle, onRegenerate, onDateChange }: Props) {
  const [copied, setCopied] = useState(false);
  const [showDates, setShowDates] = useState(false);
  const dateRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!showDates) return;
    function handleClick(e: MouseEvent) {
      if (dateRef.current && !dateRef.current.contains(e.target as Node)) {
        setShowDates(false);
      }
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [showDates]);

  if (!digest && !loading) return null;

  async function handleCopy() {
    if (!digest) return;
    try {
      let content = digest.content;
      const truncated = content.length > COPY_MAX_LEN;
      if (truncated) {
        content = content.slice(0, content.lastIndexOf('\n', COPY_MAX_LEN));
      }
      const footer = truncated
        ? `\n\n…… 内容较长已截断，查看完整全文请访问:\n📡 ${location.origin}`
        : `\n\n——\n📡 CF News: ${location.origin}`;
      await navigator.clipboard.writeText(`📰 今日要闻 ${digest.date}\n\n${content}${footer}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  }

  function handleSelectDate(date: string) {
    setShowDates(false);
    onDateChange(date);
  }

  if (loading) {
    return (
      <div className="rounded-lg border border-line bg-surface p-4">
        <div className="mb-3 flex items-center gap-2">
          <div className="h-4 w-4 animate-pulse rounded bg-elevated" />
          <div className="h-3 w-24 animate-pulse rounded bg-elevated" />
        </div>
        <div className="space-y-2">
          <div className="h-2.5 w-full animate-pulse rounded bg-elevated/70" />
          <div className="h-2.5 w-3/4 animate-pulse rounded bg-elevated/70" />
          <div className="h-2.5 w-5/6 animate-pulse rounded bg-elevated/70" />
          <div className="h-2.5 w-2/3 animate-pulse rounded bg-elevated/70" />
        </div>
      </div>
    );
  }

  if (!digest) return null;

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-card">
      <button
        className="flex w-full cursor-pointer items-center justify-between bg-gradient-to-r from-accent-soft/70 via-transparent to-transparent px-4 py-2.5 transition-colors duration-150 hover:bg-elevated/50"
        onClick={onToggle}
        aria-expanded={!collapsed}
      >
        <div className="flex items-center gap-2">
          <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />
          <span className="text-[13px] font-semibold text-fg">今日要闻</span>
          <span className="text-[11px] font-normal text-muted">{digest.date}</span>
        </div>
        <div className="flex items-center gap-1">
          <div className="relative" ref={dateRef}>
            <span
              className="cursor-pointer rounded px-1.5 py-0.5 text-[11px] text-muted transition-colors hover:bg-elevated hover:text-fg"
              onClick={e => { e.stopPropagation(); setShowDates(!showDates); }}
              title="查看历史要闻"
            >历史</span>
            {showDates && dates.length > 0 && (
              <div className="absolute right-0 top-full z-10 mt-1 min-w-[120px] animate-slideUp rounded-md border border-line bg-surface py-1 shadow-pop">
                {dates.map(d => (
                  <button
                    key={d}
                    className={`block w-full px-3 py-1.5 text-left text-[12px] transition-colors hover:bg-elevated ${d === digest.date ? 'font-medium text-accent' : 'text-muted'}`}
                    onClick={() => handleSelectDate(d)}
                  >
                    {d}
                  </button>
                ))}
              </div>
            )}
          </div>
          <span className={`text-[11px] text-muted transition-transform duration-200 ${collapsed ? '' : 'rotate-180'}`} aria-hidden="true">
            ▾
          </span>
        </div>
      </button>
      <div
        className={`transition-all duration-300 ease-in-out overflow-hidden ${
          collapsed ? 'max-h-0 opacity-0' : 'max-h-[600px] opacity-100'
        }`}
      >
        <div className="border-t border-line">
          <div className="max-h-[400px] overflow-y-auto whitespace-pre-wrap px-4 py-3.5 text-[13px] leading-relaxed text-muted">
            {digest.content}
          </div>
          <div className="flex gap-2 border-t border-line px-4 py-2.5">
            <button
              className="rounded-md border border-line px-2.5 py-1 text-[11px] font-medium text-muted transition-colors hover:bg-elevated hover:text-fg"
              onClick={handleCopy}
            >
              {copied ? '✓ 已复制' : '⇋ 复制'}
            </button>
            <button
              className="rounded-md border border-line px-2.5 py-1 text-[11px] font-medium text-muted transition-colors hover:bg-elevated hover:text-fg disabled:opacity-40"
              onClick={onRegenerate}
              disabled={regenerating}
            >
              {regenerating ? '生成中...' : '重新生成'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
