/* 详情弹窗共用的小组件 */
import { Icon, type IconName } from './trending/icons';

const TONES: Record<string, string> = {
  indigo: 'hover:border-indigo-500 hover:text-indigo-500',
  amber: 'hover:border-amber-500 hover:text-amber-500',
  emerald: 'hover:border-emerald-500 hover:text-emerald-500',
  purple: 'hover:border-purple-500 hover:text-purple-500',
};

/** AI 摘要 / 吐槽 / 翻译 / 插画 共用的按钮 */
export function ActionTile({ icon, label, loading, loadingText = '生成中...', tone = 'indigo', onClick, disabled }: {
  icon: IconName; label: string; loading?: boolean; loadingText?: string; tone?: 'indigo' | 'amber' | 'emerald' | 'purple'; onClick: () => void; disabled?: boolean;
}) {
  return (
    <button type="button" className={`btn-detail news-detail-btn ${TONES[tone]}`} onClick={onClick} disabled={disabled}>
      {loading ? <span className="inline-flex items-center gap-1.5"><Spinner size={12} /> {loadingText}</span> : <span className="inline-flex items-center gap-1.5"><Icon name={icon} className="w-3.5 h-3.5" /> {label}</span>}
    </button>
  );
}


export function Spinner({ size = 14 }: { size?: number }) {
  return (
    <svg className="animate-spin inline-block" width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v3a5 5 0 00-5 5H4z" />
    </svg>
  );
}

export function SkeletonBlock({ lines = 3, className = '' }: { lines?: number; className?: string }) {
  return (
    <div className={`space-y-2.5 py-1 ${className}`} aria-hidden="true">
      {Array.from({ length: lines }).map((_, i) => (
        <div
          key={i}
          className="h-3 rounded-full bg-gradient-to-r from-gray-200 via-gray-100 to-gray-200 bg-[length:200%_100%]"
          style={{ width: i === 0 ? '75%' : i === lines - 1 ? '55%' : '100%', animation: `shimmer 1.5s ease-in-out ${i * 80}ms infinite` }}
        />
      ))}
    </div>
  );
}
