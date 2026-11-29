import { useCallback, useEffect, useState } from 'react';
import type { CredibilityReport, NewsEntity, PerspectiveReport } from '../types';
import { getCredibility, getEntities, getPerspectives } from '../api/client';

export type AnalysisTab = 'credibility' | 'perspectives' | 'entities';

export interface LazyReport<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  load: () => void;
}

/** 按需加载一份分析报告；换文章时自动清空 */
export function useLazyReport<T>(fetcher: (id: number) => Promise<T>, itemId: number | null, errorMsg: string): LazyReport<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { setData(null); setError(null); setLoading(false); }, [itemId]);

  const load = useCallback(async () => {
    if (itemId == null) return;
    setLoading(true);
    setError(null);
    try {
      setData(await fetcher(itemId));
    } catch {
      setError(errorMsg);
    }
    setLoading(false);
  }, [itemId, fetcher, errorMsg]);

  return { data, loading, error, load };
}

export function useAnalysisTabs(itemId: number | null) {
  const [tab, setTab] = useState<AnalysisTab>('credibility');
  const credibility = useLazyReport<CredibilityReport>(getCredibility, itemId, '可信度分析加载失败');
  const perspectives = useLazyReport<PerspectiveReport>(getPerspectives, itemId, '暂无多视角数据：同一事件需要有多个来源报道');
  const entities = useLazyReport<NewsEntity[]>(getEntities, itemId, '实体提取加载失败');
  const reports = { credibility, perspectives, entities };

  const loadAll = useCallback(() => {
    credibility.load();
    perspectives.load();
    entities.load();
  }, [credibility.load, perspectives.load, entities.load]);

  return { tab, setTab, reports, loadAll };
}
