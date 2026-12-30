export function stripHtml(text: string): string {
  return text.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
}

export function estimateReadingTime(html: string): number {
    const text = stripHtml(html);
    const zhChars = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    const enWords = (text.match(/\b[a-z]+\b/gi) || []).length;
    return Math.max(1, Math.ceil(zhChars / 300 + enWords / 200));
}

const EVIL_ATTR_RE = /on\w+\s*=\s*["'][^"']*["']/gi;
export function sanitizeHtml(html: string): string {
  let safe = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object[\s\S]*?<\/object>/gi, '')
    .replace(/<embed[\s\S]*?\/?>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<link[\s\S]*?\/?>/gi, '')
    .replace(/<form[\s\S]*?<\/form>/gi, '')
    .replace(/<input[\s\S]*?\/?>/gi, '')
    .replace(/<textarea[\s\S]*?<\/textarea>/gi, '')
    .replace(EVIL_ATTR_RE, '');
  safe = safe.replace(/<img\s/gi, '<img referrerpolicy="no-referrer" ');
  safe = safe.replace(/<img\s[^>]*src="(https?:\/\/[^"]+)"[^>]*>/gi, (match, src) => {
    if (src.startsWith(window.location.origin)) return match;
    return match.replace(src, `/api/image?url=${encodeURIComponent(src)}`);
  });
  return safe;
}

/* 分类唯一来源：Home 的筛选条与各处徽章共用（badge 用于徽章文案，缺省取 label）。
   tone 对应下面 TONE_* 两张色表的键；徽章只用 *-50/*-700 组合，深色主题有整体重映射（index.css） */
export const CATEGORIES: { key: string; label: string; badge?: string; tone: string }[] = [
  { key: 'all', label: '全部', tone: 'gray' },
  { key: 'ai', label: 'AI 动态', badge: 'AI', tone: 'purple' },
  { key: 'tech', label: '科技', tone: 'blue' },
  { key: 'energy', label: '新能源', tone: 'emerald' },
  { key: 'stocks', label: '股票', tone: 'amber' },
  { key: 'funds', label: '基金', tone: 'teal' },
  { key: 'science', label: '科学', tone: 'rose' },
  { key: 'health', label: '健康', tone: 'emerald' },
  { key: 'news', label: '新闻', tone: 'orange' },
  { key: 'finance', label: '财经', tone: 'amber' },
  { key: 'auto', label: '汽车', tone: 'blue' },
  { key: 'sports', label: '体育', tone: 'orange' },
  { key: 'military', label: '军事', tone: 'rose' },
  { key: 'entertainment', label: '娱乐', tone: 'purple' },
  { key: 'general', label: '综合', tone: 'gray' },
];

export const CAT_NAMES: Record<string, string> = Object.fromEntries(CATEGORIES.map(c => [c.key, c.badge || c.label]));
export const CAT_TONE: Record<string, string> = Object.fromEntries(CATEGORIES.map(c => [c.key, c.tone]));

/* 徽章底色 / 侧栏圆点：圆点用 *-400 原色（深浅主题都可读），徽章靠深色重映射换肤 */
export const TONE_CHIP: Record<string, string> = {
  purple: 'bg-purple-50 text-purple-700', blue: 'bg-blue-50 text-blue-700',
  emerald: 'bg-emerald-50 text-emerald-700', amber: 'bg-amber-50 text-amber-700',
  teal: 'bg-teal-50 text-teal-700', rose: 'bg-rose-50 text-rose-700',
  orange: 'bg-orange-50 text-orange-700', gray: 'bg-gray-100 text-gray-600',
};
export const TONE_DOT: Record<string, string> = {
  purple: 'bg-purple-400', blue: 'bg-blue-400', emerald: 'bg-emerald-400',
  amber: 'bg-amber-400', teal: 'bg-teal-400', rose: 'bg-rose-400',
  orange: 'bg-orange-400', gray: 'bg-gray-300',
};

import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
dayjs.extend(utc);
dayjs.extend(timezone);

const TZ = 'Asia/Shanghai';

export function formatTime(dateStr: string): string {
  if (!dateStr) return '';
  if (dateStr.includes('T') || dateStr.includes('Z')) {
    const d = dayjs.utc(dateStr);
    if (d.isValid()) return d.tz(TZ).format('YYYY-MM-DD HH:mm');
  }
  const d = dayjs.tz(dateStr, TZ);
  if (d.isValid()) return d.format('YYYY-MM-DD HH:mm');
  return dateStr.substring(0, 16).replace('T', ' ');
}
