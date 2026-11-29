/* ─── AI 趋势总览卡片（渐变横幅风格，与 Home banner 一致） ─── */
import { useState } from 'react';
import { Icon } from './icons';
import type { TrendingOverview } from './types';
import { displayWord, isBigram } from './types';

export default function TrendingOverviewCard({ overview, loading, onRefresh, onKeywordClick }: {
    overview: TrendingOverview | null;
    loading: boolean;
    onRefresh: () => void;
    onKeywordClick: (word: string) => void;
}) {
    const [refreshing, setRefreshing] = useState(false);

    const handleRefresh = async () => {
        if (refreshing) return;
        setRefreshing(true);
        try { await onRefresh(); } finally { setRefreshing(false); }
    };

    const text = overview?.overview || '';
    const keywords = overview?.keywords || [];
    const hasOverview = text.length > 0;
    const hasKeywords = keywords.length > 0;

    // 无总览也无关键词时整卡隐藏
    if (!loading && !hasOverview && !hasKeywords) return null;

    return (
        <div className="mb-4 rounded-xl border border-accent/25 bg-accent-soft p-4">
            <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-accent">
                    <Icon name="sparkle" className="w-4 h-4" />
                    <span className="text-[13px] font-semibold tracking-wide">AI 趋势总览</span>
                </div>
                <div className="flex items-center gap-2">
                    {overview?.generated_at && (
                        <span className="text-[10px] text-muted">
                            {new Date(overview.generated_at).toLocaleString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
                        </span>
                    )}
                    <button
                        className="cursor-pointer rounded-full bg-fg/5 p-1 transition hover:bg-fg/10 disabled:opacity-50"
                        onClick={handleRefresh}
                        disabled={refreshing}
                        aria-label="刷新总览"
                        title="刷新总览"
                    >
                        <Icon name="refresh" className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                    </button>
                </div>
            </div>

            {loading ? (
                <div className="mt-3 space-y-2">
                    <div className="h-2.5 w-full animate-pulse rounded bg-fg/10" />
                    <div className="h-2.5 w-11/12 animate-pulse rounded bg-fg/10" />
                    <div className="h-2.5 w-4/5 animate-pulse rounded bg-fg/10" />
                </div>
            ) : hasOverview ? (
                <p className="mt-3 text-[12.5px] leading-relaxed text-fg/85">{text}</p>
            ) : null}

            {!loading && !hasOverview && hasKeywords && (
                <p className="mt-3 text-[11.5px] text-muted">本次未生成总览，热门关键词如下：</p>
            )}

            {!loading && hasKeywords && (
                <div className="mt-3 flex flex-wrap gap-1.5">
                    {keywords.slice(0, 10).map(kw => {
                        const word = displayWord(kw.word);
                        return (
                            <button
                                key={kw.word}
                                className={`cursor-pointer rounded-full border border-line bg-surface px-2.5 py-1 text-[12px] font-medium text-fg transition hover:border-accent/40 hover:text-accent ${isBigram(kw.word) ? 'font-semibold' : ''}`}
                                onClick={() => onKeywordClick(kw.word)}
                                title={`查看「${word}」`}
                            >
                                {word}
                                <span className="ml-1 text-[10px] text-muted">{kw.count}</span>
                            </button>
                        );
                    })}
                </div>
            )}
        </div>
    );
}
