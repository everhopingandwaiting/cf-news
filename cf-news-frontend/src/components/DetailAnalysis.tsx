import type { ReactNode } from 'react';
import type { CredibilityReport, NewsEntity, PerspectiveReport } from '../types';
import { stripHtml } from '../utils/newsFormat';
import { Icon, type IconName } from './trending/icons';
import { SkeletonBlock } from './DetailUi';
import type { AnalysisTab, LazyReport } from './useAnalysisTabs';

const TABS: { key: AnalysisTab; label: string; icon: IconName; active: string }[] = [
  { key: 'credibility', label: '可信度', icon: 'shield', active: 'text-emerald-700 bg-white border-b-2 border-emerald-500' },
  { key: 'perspectives', label: '观点光谱', icon: 'signal', active: 'text-indigo-700 bg-white border-b-2 border-indigo-500' },
  { key: 'entities', label: '关键实体', icon: 'tag', active: 'text-cyan-700 bg-white border-b-2 border-cyan-500' },
];

const ENTITY_LABELS: Record<string, string> = { person: '人物', organization: '组织', location: '地点', number: '数字', event: '事件' };
const ENTITY_ICONS: Record<string, IconName> = { person: 'person', organization: 'building', location: 'pin', number: 'hashes', event: 'calendar' };
const ENTITY_COLORS: Record<string, string> = { person: 'bg-blue-100 text-blue-700', organization: 'bg-purple-100 text-purple-700', location: 'bg-green-100 text-green-700', number: 'bg-amber-100 text-amber-700', event: 'bg-red-100 text-red-700' };

/** 骨架 / 错误 / 加载按钮 / 内容，四态一致 */
function ReportSection<T>({ report, children }: { report: LazyReport<T>; children: (data: T) => ReactNode }) {
  return (
    <>
      {!report.data && report.loading && (
        <div className="px-4 py-3 flex justify-center"><SkeletonBlock lines={3} /></div>
      )}
      {report.error && (
        <div className="p-4 text-[13px] text-red-500 text-center">{report.error}</div>
      )}
      {!report.data && !report.loading && (
        <div className="p-4 flex justify-center">
          <button className="btn-mini" onClick={report.load}>加载</button>
        </div>
      )}
      {report.data && (
        <div className="p-4" style={{ animation: 'fadeSlideIn 0.15s ease-out' }}>{children(report.data)}</div>
      )}
    </>
  );
}

interface Props {
  tab: AnalysisTab;
  setTab: (tab: AnalysisTab) => void;
  reports: { credibility: LazyReport<CredibilityReport>; perspectives: LazyReport<PerspectiveReport>; entities: LazyReport<NewsEntity[]> };
  onRelatedSelect: (newsId: number) => void;
}

export default function DetailAnalysis({ tab, setTab, reports, onRelatedSelect }: Props) {
  const { credibility, perspectives, entities } = reports;
  if (!(credibility.loading || perspectives.loading || entities.loading || credibility.data || perspectives.data || entities.data)) return null;

  return (
    <div className="mb-3 rounded-lg border border-gray-200 overflow-hidden">
      <div className="flex border-b border-gray-100 bg-gray-50/60">
        {TABS.map(t => (
          <button
            key={t.key}
            className={`flex-1 px-3 py-2.5 text-[12px] font-medium transition-all active:scale-[0.97] inline-flex items-center justify-center gap-1.5 ${
              tab === t.key ? t.active : 'text-gray-500 hover:text-gray-700 hover:bg-white/60'
            }`}
            onClick={() => {
              setTab(t.key);
              const r = reports[t.key];
              if (!r.data && !r.loading) r.load();
            }}
          >
            <Icon name={t.icon} className="w-3.5 h-3.5" />
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'credibility' && (
        <ReportSection report={credibility}>
          {cred => (
            <>
              <div className="mb-2 flex items-center justify-between gap-3">
                <div className="text-[13px] font-semibold text-emerald-700">可信度参考</div>
                <div className="text-[12px] font-semibold text-emerald-700">{cred.score}/100</div>
              </div>
              <div className="flex flex-wrap gap-1.5 mb-3">
                {cred.signals.map(signal => (
                  <span key={signal} className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] text-emerald-700">{signal}</span>
                ))}
              </div>
              {cred.articles.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium text-gray-400 uppercase tracking-wider">相关报道</div>
                  {cred.articles.slice(0, 3).map(article => (
                    <button
                      key={article.id}
                      className="block w-full rounded-md bg-emerald-50 px-2.5 py-2 text-left text-[12px] text-gray-700 hover:bg-emerald-100 active:scale-[0.98] transition-all min-h-[36px]"
                      onClick={() => onRelatedSelect(article.id)}
                    >
                      <span className="line-clamp-1">{article.title}</span>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </ReportSection>
      )}

      {tab === 'perspectives' && (
        <ReportSection report={perspectives}>
          {persp => (
            <>
              <div className="mb-2 text-[13px] font-semibold text-indigo-700">观点光谱</div>
              <p className="text-[13px] leading-relaxed text-gray-700 mb-3">{stripHtml(persp.perspective)}</p>
              {persp.related.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium text-gray-400 uppercase tracking-wider">相关来源</div>
                  {persp.related.slice(0, 4).map(article => (
                    <button
                      key={article.id}
                      className="block w-full rounded-md bg-indigo-50 px-2.5 py-2 text-left text-[12px] text-gray-700 hover:bg-indigo-100 active:scale-[0.98] transition-all min-h-[36px]"
                      onClick={() => onRelatedSelect(article.id)}
                    >
                      <span className="mr-2 text-gray-400">{article.source || '未知来源'}</span>
                      <span className="line-clamp-1">{article.title}</span>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </ReportSection>
      )}

      {tab === 'entities' && (
        <ReportSection report={entities}>
          {list => (
            <div className="space-y-2">
              {(['person', 'organization', 'location', 'number', 'event'] as const).map(type => {
                const items = list.filter(e => e.type === type);
                if (items.length === 0) return null;
                return (
                  <div key={type}>
                    <div className="flex items-center gap-1.5 text-[11px] font-medium text-cyan-600 mb-1"><Icon name={ENTITY_ICONS[type]} className="w-3 h-3" />{ENTITY_LABELS[type]}</div>
                    <div className="flex flex-wrap gap-1.5">
                      {items.map(ent => (
                        <span key={ent.type + ent.value} className={`inline-flex items-center rounded-full px-2.5 py-1 text-[12px] ${ENTITY_COLORS[type]}`} title={ent.context || ent.value}>
                          {ent.value}
                          {ent.context && <span className="ml-1 opacity-60">· {ent.context}</span>}
                        </span>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </ReportSection>
      )}
    </div>
  );
}
