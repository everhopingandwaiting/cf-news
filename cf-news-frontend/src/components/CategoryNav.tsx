import { CAT_TONE, TONE_DOT } from '../utils/newsFormat';

interface Props {
  categories: { key: string; label: string }[];
  active: string;
  onSelect: (key: string) => void;
  /** 移动端抽屉里选中后收起 */
  onNavigate?: () => void;
}

export default function CategoryNav({ categories, active, onSelect, onNavigate }: Props) {
  return (
    <nav className="flex flex-col gap-0.5" aria-label="新闻分类">
      {categories.map((cat) => {
        const isActive = active === cat.key;
        return (
          <button
            key={cat.key}
            aria-current={isActive ? 'page' : undefined}
            className={`nav-row ${isActive ? 'bg-accent-soft font-medium text-accent' : ''}`}
            onClick={() => { onSelect(cat.key); onNavigate?.(); }}
          >
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${isActive ? 'bg-accent' : `${TONE_DOT[CAT_TONE[cat.key]] || TONE_DOT.gray} opacity-80`}`} aria-hidden="true" />
            <span className="truncate">{cat.label}</span>
          </button>
        );
      })}
    </nav>
  );
}