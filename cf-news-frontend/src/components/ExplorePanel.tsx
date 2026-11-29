import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { NewsItem, NewsRegion, RadarAlert, TimelineEvent } from '../types';
import {
  addRadarKeyword,
  getFreshView,
  getNewsMap,
  getRadar,
  getReadLater,
  getTimeline,
  removeRadarKeyword,
  removeReadLater,
} from '../api/client';
import { formatTime } from '../utils/newsFormat';
import { Icon, type IconName } from './trending/icons';

type Tab = 'timeline' | 'map' | 'radar' | 'later' | 'fresh';

interface Props {
  visible: boolean;
  token: string | null;
  search: string;
  activeCategory: string;
  onClose: () => void;
  onSelectArticle: (item: NewsItem) => void;
  onSearch: (keyword: string) => void;
  onAuthRequired: () => void;
}

/* ═══════════════════════════════════════════════════════
   Skeleton / EmptyState / ArticleRow / TabBody
   ═══════════════════════════════════════════════════════ */

function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`animate-pulse bg-gray-200 ${className}`} aria-hidden="true" />;
}

function TimelineSkeleton() {
  return (
    <div className="space-y-2">
      {Array.from({ length: 3 }).map((_, i) => (
        <div key={i} className="rounded-lg border border-gray-100 bg-white p-3">
          <Skeleton className="h-3 w-1/4 rounded-full" />
          <Skeleton className="mt-2 h-4 w-full rounded-md" />
          <Skeleton className="mt-2 h-4 w-5/6 rounded-md" />
          <Skeleton className="mt-2 h-3 w-1/3 rounded-full" />
        </div>
      ))}
    </div>
  );
}

function MapSkeleton() {
  return (
    <div className="space-y-3">
      {Array.from({ length: 2 }).map((_, i) => (
        <div key={i} className="rounded-lg border border-gray-100 bg-white p-3">
          <div className="flex items-center justify-between">
            <Skeleton className="h-4 w-20 rounded-md" />
            <Skeleton className="h-3 w-10 rounded-full" />
          </div>
          <Skeleton className="mt-2 h-1.5 w-full rounded-full" />
          <Skeleton className="mt-2 h-3 w-full rounded-md" />
          <Skeleton className="mt-1.5 h-3 w-3/4 rounded-md" />
        </div>
      ))}
    </div>
  );
}

function ListSkeleton({ count = 3 }: { count?: number }) {
  return (
    <div className="space-y-2">
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="rounded-lg border border-gray-100 bg-white p-3">
          <Skeleton className="h-4 w-full rounded-md" />
          <Skeleton className="mt-2 h-3 w-1/3 rounded-full" />
        </div>
      ))}
    </div>
  );
}

function EmptyState({ icon, title, hint }: { icon: IconName; title: string; hint?: string }) {
  return (
    <div className="flex flex-col items-center justify-center py-12 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-indigo-50 text-indigo-400">
        <Icon name={icon} className="h-6 w-6" />
      </div>
      <div className="mt-3 text-sm font-medium text-gray-700">{title}</div>
      {hint && <div className="mt-1 max-w-xs text-[12px] leading-relaxed text-gray-400">{hint}</div>}
    </div>
  );
}

function ArticleRow({ item, onSelect, action }: { item: NewsItem; onSelect: (item: NewsItem) => void; action?: ReactNode }) {
  const displayTime = formatTime(item.published_at || item.created_at || '');
  return (
    <div className="flex items-start gap-2 rounded-lg border border-gray-100 bg-white px-3 py-2 hover:border-indigo-200">
      <button className="min-w-0 flex-1 text-left" onClick={() => onSelect(item)}>
        <div className="line-clamp-2 text-[13px] font-medium leading-snug text-gray-900">{item.title}</div>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-gray-400">
          <span>{item.source_name || '未知来源'}</span>
          {item.category && <span>{item.category}</span>}
          {displayTime && <span>{displayTime}</span>}
        </div>
      </button>
      {action}
    </div>
  );
}

/** 各 Tab 共用的「加载中 / 空 / 列表」三态 */
function TabBody({ loading, isEmpty, skeleton, empty, children }: { loading: boolean; isEmpty: boolean; skeleton: ReactNode; empty: ReactNode; children: ReactNode }) {
  if (loading) return <>{skeleton}</>;
  if (isEmpty) return <>{empty}</>;
  return <>{children}</>;
}

/** 加载 / 提示文案状态，5 个 Tab 共用（同屏只显示一个 Tab） */
function useTabResource() {
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');
  async function load<T>(fetcher: () => Promise<T>, errorMsg: string, apply: (data: T) => void) {
    setLoading(true);
    try {
      apply(await fetcher());
    } catch {
      setMessage(errorMsg);
    } finally {
      setLoading(false);
    }
  }
  return { loading, message, setMessage, load };
}

/* ═══════════════════════════════════════════════════════
   Tab 配置 / 阶段辅助函数
   ═══════════════════════════════════════════════════════ */

const TABS = [
  { key: 'timeline', label: '时间线', icon: 'clock' },
  { key: 'map', label: '地图', icon: 'pin' },
  { key: 'radar', label: '雷达', icon: 'signal' },
  { key: 'later', label: '稍后读', icon: 'bookmark' },
  { key: 'fresh', label: '跳出舒适区', icon: 'sparkle' },
] as const;

function stageColor(stage: string) {
  if (stage === 'first') return 'bg-emerald-500';
  if (stage === 'latest') return 'bg-indigo-500';
  return 'bg-gray-300';
}

function stageLabel(stage: string) {
  if (stage === 'first') return '最早';
  if (stage === 'latest') return '最新';
  return '进展';
}

/* ═══════════════════════════════════════════════════════
   主组件
   ═══════════════════════════════════════════════════════ */

export default function ExplorePanel({ visible, token, search, activeCategory, onClose, onSelectArticle, onSearch, onAuthRequired }: Props) {
  const [tab, setTab] = useState<Tab>('timeline');
  const [keyword, setKeyword] = useState(search);
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);
  const [regions, setRegions] = useState<NewsRegion[]>([]);
  const [radarInput, setRadarInput] = useState('');
  const [radarAlerts, setRadarAlerts] = useState<RadarAlert[]>([]);
  const [radarKeywords, setRadarKeywords] = useState<{ id: number; keyword: string; created_at: string }[]>([]);
  const [laterItems, setLaterItems] = useState<NewsItem[]>([]);
  const [freshItems, setFreshItems] = useState<NewsItem[]>([]);
  const { loading, message, setMessage, load } = useTabResource();

  const excludedCategories = useMemo(() => activeCategory && activeCategory !== 'all' ? [activeCategory] : ['tech', 'ai'], [activeCategory]);

  const loadTimeline = (kw = keyword) => load(
    () => getTimeline(kw || undefined, kw ? 168 : 48),
    '时间线加载失败',
    d => setTimeline(d.events || []),
  );
  const loadMap = () => load(() => getNewsMap(48), '新闻地图加载失败', d => setRegions(d.regions || []));
  const loadFresh = () => load(() => getFreshView(excludedCategories, 8), '推荐加载失败', d => setFreshItems(d.recommendations || []));
  const loadRadar = () => {
    if (!token) { setMessage('登录后可使用新闻雷达'); return; }
    return load(() => getRadar(48), '新闻雷达加载失败', d => { setRadarKeywords(d.keywords || []); setRadarAlerts(d.alerts || []); });
  };
  const loadLater = () => {
    if (!token) { setMessage('登录后可使用稍后读'); return; }
    return load(() => getReadLater(), '稍后读加载失败', setLaterItems);
  };

  /* 打开面板 / 切换 Tab / 搜索词变化时自动加载；
     搜索非空时同步关键词，时间线按 search || keyword 生成 */
  useEffect(() => {
    if (!visible) return;
    setMessage('');
    if (search) setKeyword(search);
    if (tab === 'timeline') loadTimeline(search || keyword);
    if (tab === 'map') loadMap();
    if (tab === 'fresh') loadFresh();
    if (tab === 'radar') loadRadar();
    if (tab === 'later') loadLater();
  }, [visible, tab, search]); // eslint-disable-line react-hooks/exhaustive-deps

  async function handleAddRadar() {
    const value = radarInput.trim();
    if (!value) return;
    if (!token) { onAuthRequired(); return; }
    try {
      await addRadarKeyword(value);
      setRadarInput('');
      await loadRadar();
    } catch {
      setMessage('添加关键词失败');
    }
  }

  async function handleRemoveRadar(value: string) {
    try {
      await removeRadarKeyword(value);
      await loadRadar();
    } catch {
      setMessage('删除关键词失败');
    }
  }

  async function handleRemoveLater(id: number) {
    try {
      await removeReadLater(id);
      setLaterItems(items => items.filter(item => item.id !== id));
    } catch {
      setMessage('移出稍后读失败');
    }
  }

  function handleArticleSelect(item: NewsItem) {
    onSelectArticle(item);
  }

  /* ─── 计算：时间线热力条（按时间升序） / 地图热力条（按数量降序） ─── */
  const heatEvents = useMemo(() => {
    return [...timeline].sort((a, b) => {
      const ta = new Date(a.time || a.published_at || a.created_at || '').getTime();
      const tb = new Date(b.time || b.published_at || b.created_at || '').getTime();
      return (Number.isNaN(ta) ? 0 : ta) - (Number.isNaN(tb) ? 0 : tb);
    });
  }, [timeline]);

  const sortedRegions = useMemo(() => [...regions].sort((a, b) => b.count - a.count), [regions]);
  const maxCount = sortedRegions.length > 0 ? sortedRegions[0].count : 0;

  if (!visible) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div className="absolute inset-0 bg-black/30" onClick={onClose} />
      <div className="relative h-full w-full max-w-xl overflow-y-auto bg-gray-50 shadow-2xl">
        {/* ─── Sticky Header ─── */}
        <div className="sticky top-0 z-10 border-b border-gray-200 bg-white/95 px-4 pb-3 pt-4 backdrop-blur">
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-sm font-semibold text-gray-900">新闻探索</div>
              <div className="text-[11px] text-gray-400">时间线、地图、雷达和稍后读</div>
            </div>
            <button className="flex h-8 w-8 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-100 hover:text-gray-700" onClick={onClose} aria-label="关闭">
              <Icon name="close" className="h-4 w-4" />
            </button>
          </div>
          <div className="mt-3 flex gap-1 overflow-x-auto">
            {TABS.map(t => (
              <button
                key={t.key}
                className={`flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors ${tab === t.key ? 'bg-indigo-500 text-white shadow-sm' : 'text-gray-500 hover:bg-gray-100'}`}
                onClick={() => setTab(t.key)}
              >
                <Icon name={t.icon} className="h-3.5 w-3.5" />
                {t.label}
              </button>
            ))}
          </div>
        </div>

        {/* ─── Content（key=tab 触发切换动画） ─── */}
        <div className="p-4">
          <div key={tab} className="space-y-3 animate-slideUp">
            {message && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-700">{message}</div>
            )}

            {/* ─── 时间线 ─── */}
            {tab === 'timeline' && (
              <div className="space-y-3">
                <div className="flex gap-2">
                  <div className="relative min-w-0 flex-1">
                    <Icon name="search" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-300" />
                    <input
                      className="w-full rounded-lg border border-gray-200 bg-white py-2 pl-9 pr-3 text-sm outline-none focus:border-indigo-500"
                      value={keyword}
                      onChange={e => setKeyword(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') loadTimeline(keyword); }}
                      placeholder="输入事件关键词"
                    />
                  </div>
                  <button className="rounded-lg bg-indigo-500 px-4 py-2 text-[13px] font-medium text-white hover:bg-indigo-600 active:scale-[0.97] transition-all" onClick={() => loadTimeline(keyword)}>生成</button>
                </div>

                {/* 热力条：事件按时间升序排列，颜色表示阶段 */}
                {timeline.length > 0 && (
                  <div className="rounded-lg border border-gray-200 bg-white p-3">
                    <div className="flex items-end gap-0.5">
                      {heatEvents.map((event, i) => (
                        <div
                          key={i}
                          title={`${formatTime(event.time || event.published_at || event.created_at || '')} · ${stageLabel(event.stage)}`}
                          className={`h-6 flex-1 rounded-sm ${stageColor(event.stage)}`}
                        />
                      ))}
                    </div>
                    <div className="mt-2 flex items-center gap-4 text-[11px] text-gray-400">
                      <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-emerald-500" />最早</span>
                      <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-indigo-500" />最新</span>
                      <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-gray-300" />进展</span>
                    </div>
                  </div>
                )}

                <div className="text-[11px] text-gray-400">按发布时间倒序排列；没有发布时间时使用抓取时间。</div>

                <TabBody
                  loading={loading}
                  isEmpty={timeline.length === 0}
                  skeleton={<TimelineSkeleton />}
                  empty={<EmptyState icon="search" title="暂无时间线" hint="输入关键词并点击生成，或在页面搜索后打开本面板自动生成" />}
                >
                  <div className="space-y-2">
                    {timeline.map((event, index) => (
                      <div key={event.id} className="flex gap-3">
                        <div className="flex w-14 shrink-0 flex-col items-center">
                          <div className={`h-2.5 w-2.5 rounded-full ${stageColor(event.stage)}`} />
                          {index < timeline.length - 1 && <div className="mt-1 h-full min-h-10 w-px bg-gray-200" />}
                        </div>
                        <button className="min-w-0 flex-1 rounded-lg border border-gray-200 bg-white p-3 text-left hover:border-indigo-200" onClick={() => handleArticleSelect(event)}>
                          <div className="text-[11px] text-gray-400">{formatTime(event.time || event.published_at || event.created_at || '')} · 北京时间 · {stageLabel(event.stage)}</div>
                          <div className="mt-1 line-clamp-2 text-sm font-medium text-gray-900">{event.title}</div>
                          <div className="mt-1 text-[11px] text-gray-400">{event.source_name || '未知来源'}</div>
                        </button>
                      </div>
                    ))}
                  </div>
                </TabBody>
              </div>
            )}

            {/* ─── 地图 ─── */}
            {tab === 'map' && (
              <TabBody
                loading={loading}
                isEmpty={regions.length === 0}
                skeleton={<MapSkeleton />}
                empty={<EmptyState icon="pin" title="暂无地图数据" hint="最近 48 小时没有识别到地区分布，稍后再来看看" />}
              >
                <div className="space-y-3">
                  {sortedRegions.map(region => (
                    <div key={region.code} className="rounded-lg border border-gray-200 bg-white p-3">
                      <div className="mb-2 flex items-center justify-between">
                        <div className="text-sm font-semibold text-gray-900">{region.name}</div>
                        <button className="text-[12px] text-indigo-500 hover:text-indigo-700" onClick={() => { onSearch(region.name); onClose(); }}>{region.count} 条</button>
                      </div>
                      {/* 热力条：数量相对最大值 */}
                      <div className="h-1.5 overflow-hidden rounded-full bg-gray-100">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-indigo-100 to-indigo-500"
                          style={{ width: maxCount > 0 ? `${(region.count / maxCount) * 100}%` : '0%' }}
                        />
                      </div>
                      <div className="mt-2 space-y-1.5">
                        {region.articles.slice(0, 3).map(article => <ArticleRow key={article.id} item={article} onSelect={handleArticleSelect} />)}
                      </div>
                    </div>
                  ))}
                </div>
              </TabBody>
            )}

            {/* ─── 雷达 ─── */}
            {tab === 'radar' && (
              <div className="space-y-3">
                <div className="flex gap-2">
                  <input
                    className="min-w-0 flex-1 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm outline-none focus:border-indigo-500"
                    value={radarInput}
                    onChange={e => setRadarInput(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') handleAddRadar(); }}
                    placeholder="关注关键词，如 Cloudflare"
                  />
                  <button className="rounded-lg bg-indigo-500 px-4 py-2 text-[13px] font-medium text-white hover:bg-indigo-600 active:scale-[0.97] transition-all" onClick={handleAddRadar}>添加</button>
                </div>

                {token ? (
                  <div className="flex items-center gap-1.5 rounded-lg bg-indigo-50 px-3 py-2 text-[12px] text-indigo-600">
                    <Icon name="bell" className="h-3.5 w-3.5" />
                    命中会推送浏览器通知
                  </div>
                ) : (
                  <button className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-[13px] text-gray-600 hover:border-indigo-200 hover:text-indigo-500" onClick={onAuthRequired}>登录后使用雷达</button>
                )}

                {radarKeywords.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {radarKeywords.map(kw => (
                      <button
                        key={kw.id}
                        className="flex items-center gap-1 rounded-full bg-white px-2.5 py-1 text-[12px] text-gray-600 ring-1 ring-gray-200 hover:text-red-500"
                        onClick={() => handleRemoveRadar(kw.keyword)}
                        title="点击删除"
                      >
                        {kw.keyword}
                        <Icon name="close" className="h-3 w-3" />
                      </button>
                    ))}
                  </div>
                )}

                <TabBody
                  loading={loading}
                  isEmpty={radarAlerts.length === 0}
                  skeleton={<ListSkeleton count={3} />}
                  empty={<EmptyState icon="signal" title="暂无命中" hint="添加关注关键词后，这里会显示匹配的最新新闻" />}
                >
                  {radarAlerts.map(alert => (
                    <div key={alert.keyword} className="rounded-lg border border-gray-200 bg-white p-3">
                      <div className="mb-2 flex items-center justify-between">
                        <div className="text-sm font-semibold text-gray-900">{alert.keyword}</div>
                        <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-600 ring-1 ring-indigo-100">{alert.count} 条</span>
                      </div>
                      <div className="space-y-1.5">{alert.articles.map(article => <ArticleRow key={article.id} item={article} onSelect={handleArticleSelect} />)}</div>
                    </div>
                  ))}
                </TabBody>
              </div>
            )}

            {/* ─── 稍后读 ─── */}
            {tab === 'later' && (
              !token ? (
                <button className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-[13px] text-gray-600 hover:border-indigo-200 hover:text-indigo-500" onClick={onAuthRequired}>登录后查看稍后读</button>
              ) : (
                <TabBody
                  loading={loading}
                  isEmpty={laterItems.length === 0}
                  skeleton={<ListSkeleton count={3} />}
                  empty={<EmptyState icon="folder" title="暂无稍后读" hint="在文章详情页点击收藏，稍后读文章会出现在这里" />}
                >
                  <div className="space-y-2">
                    {laterItems.map(item => (
                      <ArticleRow
                        key={item.id}
                        item={item}
                        onSelect={handleArticleSelect}
                        action={<button className="shrink-0 rounded-md px-2 py-1 text-[11px] text-gray-400 hover:bg-gray-100 hover:text-red-500" onClick={() => handleRemoveLater(item.id)}>移出</button>}
                      />
                    ))}
                  </div>
                </TabBody>
              )
            )}

            {/* ─── 跳出舒适区 ─── */}
            {tab === 'fresh' && (
              <TabBody
                loading={loading}
                isEmpty={freshItems.length === 0}
                skeleton={<ListSkeleton count={3} />}
                empty={<EmptyState icon="sparkle" title="暂无推荐" hint="尝试切换分类后重新打开，或稍后再来看看" />}
              >
                <div className="space-y-2">
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-[12px] text-emerald-700">
                    <div className="flex items-center gap-1.5">
                      <Icon name="sparkle" className="h-3.5 w-3.5" />
                      当前避开：{excludedCategories.join(', ')}
                    </div>
                    <div className="mt-1 text-[11px] text-emerald-600/80">新颖度 = 来源(2) + 时效(1) + 分类(1)，满分 4，按分数排序</div>
                  </div>
                  {freshItems.map(item => (
                    <ArticleRow
                      key={item.id}
                      item={item}
                      onSelect={handleArticleSelect}
                      action={typeof item.novelty_score === 'number' ? (
                        <span
                          className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${item.novelty_score >= 3 ? 'bg-emerald-100 text-emerald-700' : item.novelty_score >= 2 ? 'bg-indigo-100 text-indigo-600' : 'bg-gray-100 text-gray-500'}`}
                          title="新颖度评分：来源新颖(2) + 24h时效(1) + 分类新颖(1)，最高 4 分"
                        >
                          ✦ {item.novelty_score.toFixed(1)}
                        </span>
                      ) : undefined}
                    />
                  ))}
                </div>
              </TabBody>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
