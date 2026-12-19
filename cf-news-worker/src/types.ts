export interface Bindings {
    DB: D1Database;
    /** 冷热分库归档库（可选：缺失时所有归档路由降级为仅主库） */
    DB_ARCHIVE?: D1Database;
    KV: KVNamespace;
    AI: any;
    VECTORIZE: VectorizeIndex;
    CLIPBOARD: DurableObjectNamespace;
    /** 一次性取件码：全局单实例，存密文（见 durable-objects/secretRoom.ts） */
    CLIPBOARD_SECRETS: DurableObjectNamespace;
    COMMENTS: DurableObjectNamespace;
    PIPING: DurableObjectNamespace;
    EMAIL: SendEmail;
    R2_IMAGES: R2Bucket;
    BACKFILL_WORKFLOW: Workflow;
    ANALYTICS: AnalyticsEngineDataset;
    JWT_SECRET: string;
    NEWS_FETCH_INTERVAL: string;
    OPENROUTER_API_KEY: string;
    NVIDIA_API_KEY: string;
    MANGO_API_KEY: string;
    BROWSER: Fetcher;
    NEWS_QUEUE: Queue<NewsQueueMessage>;
    GLOBAL_RATE_LIMITER: RateLimit;
    AI_SEARCH?: Fetcher;
    TURNSTILE_SECRET: string;
    TURNSTILE_SITE_KEY: string;
    // Web Push VAPID 密钥（hex 编码原始 P-256 密钥，通过 wrangler secret put 注入）
    VAPID_PRIVATE_KEY: string;
    VAPID_PUBLIC_KEY: string;
    // Pixabay 免费图库 API key（无图新闻自动配图，通过 wrangler secret put 注入）
    PIXABAY_API_KEY?: string;
}

export interface NewsQueueMessage {
    type: 'fetch_source' | 'generate_summary' | 'index_news' | 'illustrate_stock' | 'generate_take' | 'generate_entities';
    sourceId?: number;
    // 随消息携带源配置：queue consumer 不必再读 news_sources——D1 读配额耗尽时
    // 抓取链唯一还能走通的路（写入不受限）。由 fetchNews 入队时填充。
    source?: NewsSource;
    skipSummary?: boolean;
    newsId?: number;
    title?: string;
    description?: string;
    content?: string;
    url?: string;
    category?: string;
}

export interface User {
    id: number;
    email: string;
    password_hash: string;
    username?: string;
    role: string;
    created_at: string;
    updated_at: string;
}

export interface JWTPayload {
    sub: number;
    email: string;
    role: string;
    exp: number;
}

export interface NewsSource {
    id: number;
    name: string;
    url: string;
    feed_url: string;
    category: string;
    language: string;
    source_type: string;
    enabled: number;
    sort_order?: number;
    last_fetched_at?: string;
    created_at: string;
}

export interface NewsItem {
    id: number;
    source_id: number;
    title: string;
    url: string;
    description?: string;
    content?: string;
    image_url?: string;
    category: string;
    published_at?: string;
    created_at: string;
    source_name?: string;
}



export interface JWTPayload {
    sub: number;
    email: string;
    exp: number;
}
