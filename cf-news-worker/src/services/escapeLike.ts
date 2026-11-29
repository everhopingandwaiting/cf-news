/**
 * SQL LIKE 转义：转义通配符 % _ 和转义符自身，调用方统一写 ESCAPE '\\'。
 * 以前各路由三套写法（'\\' / '=' / 漏写 ESCAPE），用户搜 `%`、`_` 时结果随实现漂移。
 */
export function escapeLike(value: string): string {
    return value.replace(/[%_\\]/g, '\\$&');
}