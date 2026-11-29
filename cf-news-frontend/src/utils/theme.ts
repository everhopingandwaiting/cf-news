/** 主题：light 默认；localStorage['theme'] 持久化，index.html 首屏脚本负责避免闪烁 */
export function isDark(): boolean {
  return document.documentElement.classList.contains('dark');
}

export function toggleTheme(): boolean {
  const dark = !isDark();
  document.documentElement.classList.toggle('dark', dark);
  try { localStorage.setItem('theme', dark ? 'dark' : 'light'); } catch {}
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0b0c0e' : '#ffffff');
  return dark;
}