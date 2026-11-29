import { Bindings } from '../types';

/**
 * Handle GET /api/screenshot?url= — page screenshot via Browser Rendering.
 * Returns a Response directly.
 */
export async function handleScreenshot(request: Request, env: Bindings): Promise<Response | null> {
    const url = new URL(request.url);
    const ssUrl = url.searchParams.get('url');
    if (!ssUrl) return null;

    try {
        // 旧的 chrome-screenshot REST 路径已下线（返回 404），改走 quickAction
        const browser = env.BROWSER as unknown as {
            quickAction?: (action: string, opts: unknown) => Promise<Response>;
        };
        if (!browser.quickAction) return new Response('Browser Rendering 不可用', { status: 502 });
        const resp = await browser.quickAction('screenshot', {
            url: ssUrl,
            viewport: { width: 1280, height: 720 },
        });
        if (!resp.ok) return new Response(await resp.text() || 'Failed', { status: 502 });
        return new Response(resp.body, {
            headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' },
        });
    } catch (e: any) {
        return new Response(e.message || 'Error', { status: 502 });
    }
}
