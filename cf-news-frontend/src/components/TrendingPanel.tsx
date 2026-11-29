import { useState, useEffect, useRef } from 'react';
import type { NewsItem } from '../types';
import type { TrendingWord, Topic, CategoryInfo, CompareSeries, HourlySource, HourlyCat, TrendTheme, TrendingOverview, ThemePerspective } from './trending/types';
import { KEYWORD_ARTICLES_LIMIT, MAX_COMPARE_KWS, MAX_RISING_TOPICS } from './trending/types';
import {
    getNews, getRadarRanks, getThemePerspectives, getTrendingCategories, getTrendingCompare,
    getTrendingHourly, getTrendingInsight, getTrendingKeywords, getTrendingOverview, getTrendingThemes, getTrendingTopics,
} from '../api/client';
import PeriodSelector from './trending/PeriodSelector';
import TrendingThemesTab from './trending/TrendingThemesTab';
import TrendingHotKeywords from './trending/TrendingHotKeywords';
import TrendingRisingTopics from './trending/TrendingRisingTopics';
import TrendingChartTab from './trending/TrendingChartTab';
import TrendingInsightTooltip from './trending/TrendingInsightTooltip';
import TrendingOverviewCard from './trending/TrendingOverviewCard';
import { Icon } from './trending/icons';
import type { IconName } from './trending/icons';
import TrendingHourlyChart from './TrendingHourlyChart';

type TabKey = 'themes' | 'hot' | 'rise' | 'chart' | 'sources' | 'cats';

const TABS: { key: TabKey; label: string; icon: IconName; aria: string }[] = [
    { key: 'themes', label: '主题', icon: 'tag', aria: '趋势主题' },
    { key: 'hot', label: '热词', icon: 'fire', aria: '热门关键词' },
    { key: 'rise', label: '上升', icon: 'trending', aria: '上升趋势' },
    { key: 'chart', label: '对比', icon: 'chart', aria: '关键词对比' },
    { key: 'sources', label: '来源', icon: 'newspaper', aria: '来源分布' },
    { key: 'cats', label: '分类', icon: 'grid', aria: '分类分布' },
];

const EMPTY: never[] = [];

/** 面板级数据：visible / 周期变化或 reload 时重新拉取 */
function usePeriodResource<T>(load: (hours: number) => Promise<T>, hours: number, enabled: boolean) {
    const [tick, setTick] = useState(0);
    const [state, setState] = useState<{ data: T | null; loading: boolean; failed: boolean }>({ data: null, loading: true, failed: false });
    useEffect(() => {
        if (!enabled) return;
        let cancelled = false;
        setState(s => ({ ...s, loading: true, failed: false }));
        load(hours)
            .then(data => { if (!cancelled) setState({ data, loading: false, failed: false }); })
            .catch(() => { if (!cancelled) setState(s => ({ ...s, loading: false, failed: true })); });
        return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [hours, enabled, tick]);
    return { data: state.data, loading: state.loading, failed: state.failed, reload: () => setTick(t => t + 1) };
}

/** 关键词级数据：按关键词缓存，重复点同一个词不重拉 */
function useKeywordResource<T>(load: (keyword: string) => Promise<T>) {
    const [state, setState] = useState<{ keyword: string; data: T | null; loading: boolean } | null>(null);
    const seq = useRef(0);
    function fetchFor(keyword: string) {
        if (state?.keyword === keyword && !state.loading) return;
        const n = ++seq.current;
        setState({ keyword, data: null, loading: true });
        load(keyword)
            .then(data => { if (n === seq.current) setState({ keyword, data, loading: false }); })
            .catch(() => { if (n === seq.current) setState({ keyword, data: null, loading: false }); });
    }
    function reset() { seq.current++; setState(null); }
    return { state, fetchFor, reset };
}

export default function TrendingPanel({ visible, onClose, onSearch, onSelectArticle }: { visible: boolean; onClose: () => void; onSearch: (keyword: string) => void; onSelectArticle?: (item: NewsItem) => void }) {
    const [tab, setTab] = useState<TabKey>('themes');
    const [period, setPeriod] = useState(24);
    const [activeTopic, setActiveTopic] = useState<string | null>(null);
    const [compareKws, setCompareKws] = useState<string[]>([]);
    const [compareSeries, setCompareSeries] = useState<CompareSeries[]>([]);
    const [compareLoading, setCompareLoading] = useState(false);
    const [radarRanks, setRadarRanks] = useState<{ rank: number; service: string }[]>([]);

    const themesRes = usePeriodResource(h => getTrendingThemes(h).then(d => d.themes || EMPTY as TrendTheme[]), period, visible);
    const keywordsRes = usePeriodResource(async h => {
        const d = await getTrendingKeywords(h);
        return { words: d.trending || EMPTY as TrendingWord[], dropped: d.dropped || [] };
    }, period, visible);
    const topicsRes = usePeriodResource(h => getTrendingTopics(h).then(d => d.topics || EMPTY as Topic[]), period, visible);
    const categoriesRes = usePeriodResource(h => getTrendingCategories(h).then(d => d.categories || EMPTY as CategoryInfo[]), period, visible);
    const hourlyRes = usePeriodResource(async h => {
        const d = await getTrendingHourly(h);
        return { sources: d.sources || EMPTY as HourlySource[], categories: d.categories || EMPTY as HourlyCat[] };
    }, period, visible);
    const overviewRes = usePeriodResource(async h => {
        const d = await getTrendingOverview(h);
        if (d.overview === undefined && d.keywords === undefined) return null;
        return { overview: d.overview ?? null, keywords: d.keywords || [], generated_at: d.generated_at || '' } as TrendingOverview;
    }, period, visible);

    const kwArticlesRes = useKeywordResource<NewsItem[]>(async keyword => (await getNews({ search: keyword, limit: KEYWORD_ARTICLES_LIMIT })).news || EMPTY);
    const insightRes = useKeywordResource<string>(async keyword => {
        try {
            const d = await getTrendingInsight(keyword, period);
            return d.insight || d.error || '无法生成分析';
        } catch { return '分析失败'; }
    });
    const perspectiveRes = useKeywordResource<ThemePerspective | null>(async keyword => {
        const d = await getThemePerspectives(keyword, period);
        return d.perspective
            ? { keyword, perspective: d.perspective, related: d.related || [], generated_at: d.generated_at || '' }
            : null;
    });

    useEffect(() => {
        if (!visible) return;
        let cancelled = false;
        getRadarRanks()
            .then(d => { if (!cancelled && d.ranks) setRadarRanks(d.ranks); })
            .catch(() => {});
        return () => { cancelled = true; };
    }, [visible]);

    // 切周期时收起上次的关键词文章面板
    useEffect(() => { kwArticlesRes.reset(); }, [visible, period]); // eslint-disable-line react-hooks/exhaustive-deps

    const keywords = keywordsRes.data?.words ?? EMPTY as TrendingWord[];
    const dropped = keywordsRes.data?.dropped ?? EMPTY;
    const topics = topicsRes.data ?? EMPTY as Topic[];
    const categories = categoriesRes.data ?? EMPTY as CategoryInfo[];
    const themes = themesRes.data ?? EMPTY as TrendTheme[];
    const hourlySrc = hourlyRes.data?.sources ?? EMPTY as HourlySource[];
    const hourlyCat = hourlyRes.data?.categories ?? EMPTY as HourlyCat[];
    const error = keywordsRes.failed ? '加载趋势数据失败' : null;

    const [activity, setActivity] = useState<{ hour: string; count: number }[]>([]);
    useEffect(() => {
        if (topics.length === 0) return;
        const hourTotals: Record<string, number> = {};
        for (const t of topics) {
            for (const p of t.points) {
                hourTotals[p.date_hour] = (hourTotals[p.date_hour] || 0) + p.count;
            }
        }
        setActivity(
            Object.entries(hourTotals)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([hour, count]) => ({ hour, count }))
        );
    }, [topics]);

    useEffect(() => {
        if (compareKws.length < 2) { setCompareSeries([]); return; }
        let cancelled = false;
        setCompareLoading(true);
        getTrendingCompare(compareKws, period)
            .then(data => { if (!cancelled && data.series) setCompareSeries(data.series); })
            .catch(() => {})
            .finally(() => { if (!cancelled) setCompareLoading(false); });
        return () => { cancelled = true; };
    }, [compareKws, period]);

    if (!visible) return null;

    const maxWordCount = Math.max(...keywords.map(k => k.count), 1);

    const risingTopics = topics
        .map(t => {
            const sortedPts = [...t.points].sort((a, b) => a.date_hour.localeCompare(b.date_hour));
            if (sortedPts.length < 2) return null;
            const last = sortedPts[sortedPts.length - 1].count;
            const prev = sortedPts[sortedPts.length - 2].count;
            const change = last - prev;
            const pct = prev > 0 ? Math.round((change / prev) * 100) : (change > 0 ? 100 : 0);
            const found = keywords.find(k => k.word === t.keyword);
            return { keyword: t.keyword, current: last, previous: prev, change, pct, burst: found?.burst || false };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null)
        .sort((a, b) => b.pct - a.pct)
        .slice(0, MAX_RISING_TOPICS);

    function toggleCompareKw(kw: string) {
        setCompareKws(prev =>
            prev.includes(kw) ? prev.filter(k => k !== kw) : [...prev, kw]
        );
    }

    // 热词 → 对比联动：不在对比页时跳转过去并加入关键词（最多 4 个，超出丢最旧）
    function handleCompareKeyword(kw: string) {
        if (tab !== 'chart') {
            setTab('chart');
            setCompareKws(prev => {
                if (prev.includes(kw)) return prev;
                return prev.length >= MAX_COMPARE_KWS ? [...prev.slice(1), kw] : [...prev, kw];
            });
        } else {
            toggleCompareKw(kw);
        }
    }

    const handlePeriodChange = (p: number) => { setPeriod(p); setCompareKws([]); };

    return (
        <div className="fixed inset-0 z-50 flex justify-end">
            <div className="absolute inset-0 bg-black/30 animate-fadeIn" onClick={onClose} />
            <div className="relative w-full max-w-lg bg-white shadow-2xl h-full overflow-y-auto animate-slideIn">
                <div className="sticky top-0 bg-white/95 backdrop-blur-sm z-10 border-b border-gray-200">
                    <div className="flex items-center justify-between px-5 py-3">
                        <div className="flex gap-1.5 overflow-x-auto scrollbar-none flex-nowrap">
                            {TABS.map(t => (
                                <button key={t.key} className={`shrink-0 px-3 py-1.5 rounded-lg text-[13px] font-medium transition cursor-pointer flex items-center gap-1 ${tab === t.key ? 'bg-indigo-500 text-white shadow-sm' : 'text-gray-700 hover:bg-gray-100'}`} onClick={() => setTab(t.key)} aria-label={t.aria}>
                                    <Icon name={t.icon} className="w-3.5 h-3.5" />
                                    {t.label}
                                </button>
                            ))}
                        </div>
                        <button className="shrink-0 ml-2 text-gray-400 hover:text-gray-700 text-xl leading-none cursor-pointer" onClick={onClose} aria-label="关闭面板">&times;</button>
                    </div>
                </div>

                <PeriodSelector period={period} onChange={handlePeriodChange} />

                <div className="p-4 pt-2">
                    {error && (
                        <div className="mx-4 mb-2 px-3 py-2 bg-red-50 border border-red-200 rounded-lg flex items-center justify-between">
                            <span className="text-[12px] text-red-600">{error}</span>
                            <button className="text-[12px] text-red-500 font-medium cursor-pointer hover:text-red-700" onClick={() => window.location.reload()}>重试</button>
                        </div>
                    )}

                    <TrendingOverviewCard
                        overview={overviewRes.data}
                        loading={overviewRes.loading}
                        onRefresh={overviewRes.reload}
                        onKeywordClick={handleCompareKeyword}
                    />

                    {radarRanks.length > 0 && (
                        <div className="rounded-lg border border-gray-200 bg-white p-3 mb-3">
                            <div className="flex items-center gap-1.5 mb-2">
                                <Icon name="trending" className="w-3.5 h-3.5 text-gray-400" />
                                <span className="text-[11px] font-semibold text-gray-400 uppercase tracking-wider">全球服务排行 · Cloudflare Radar</span>
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                                {radarRanks.slice(0, 10).map(r => (
                                    <span key={r.service} className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${r.rank <= 3 ? 'bg-indigo-50 text-indigo-600 font-semibold' : 'bg-gray-50 text-gray-500'}`}>
                                        <span className="text-[10px] opacity-70">#{r.rank}</span>{r.service}
                                    </span>
                                ))}
                            </div>
                        </div>
                    )}

                    {tab === 'themes' && <TrendingThemesTab themes={themes} themeLoading={themesRes.loading} fetchKeywordArticles={kwArticlesRes.fetchFor} fetchInsight={insightRes.fetchFor} perspective={perspectiveRes.state ? { keyword: perspectiveRes.state.keyword, data: perspectiveRes.state.data, loading: perspectiveRes.state.loading } : null} fetchPerspective={perspectiveRes.fetchFor} onSearch={onSearch} onSelectArticle={onSelectArticle} onClose={onClose} />}

                    {tab === 'hot' && <TrendingHotKeywords keywords={keywords} kwLoading={keywordsRes.loading} error={error} maxWordCount={maxWordCount} topics={topics} kwArticles={kwArticlesRes.state ? { keyword: kwArticlesRes.state.keyword, items: kwArticlesRes.state.data ?? EMPTY, loading: kwArticlesRes.state.loading } : null} setKwArticles={v => { if (!v) kwArticlesRes.reset(); }} dropped={dropped} fetchKeywordArticles={kwArticlesRes.fetchFor} fetchInsight={insightRes.fetchFor} handleCompareKeyword={handleCompareKeyword} onSearch={onSearch} onSelectArticle={onSelectArticle} onClose={onClose} compareKws={compareKws} compareSeries={compareSeries} compareLoading={compareLoading} />}

                    {tab === 'rise' && <TrendingRisingTopics risingTopics={risingTopics} tpLoading={topicsRes.loading} keywords={keywords} onSearch={onSearch} onClose={onClose} />}

                    {tab === 'chart' && <TrendingChartTab tpLoading={topicsRes.loading} topics={topics} activeTopic={activeTopic} setActiveTopic={setActiveTopic} categories={categories} catLoading={categoriesRes.loading} keywords={keywords} compareKws={compareKws} setCompareKws={setCompareKws} compareSeries={compareSeries} compareLoading={compareLoading} activity={activity} />}

                    {tab === 'sources' && <TrendingHourlyChart mode="sources" sources={hourlySrc} categories={hourlyCat} loading={hourlyRes.loading} />}
                    {tab === 'cats' && <TrendingHourlyChart mode="cats" sources={hourlySrc} categories={hourlyCat} loading={hourlyRes.loading} />}
                </div>

                <TrendingInsightTooltip insight={insightRes.state ? { keyword: insightRes.state.keyword, text: insightRes.state.data ?? '', loading: insightRes.state.loading } : null} setInsight={v => { if (!v) insightRes.reset(); }} />
            </div>
        </div>
    );
}
