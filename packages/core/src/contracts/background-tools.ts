export const DEFAULT_BACKGROUND_TOOLS = ["web_search", "fetch_webpage", "get_image_description"];

export interface BackgroundToolsConfig {
    enabled: boolean;
    allowedTools?: string[];
    maxConcurrent: number;
    maxRetained: number;
    completionQueueCapacity?: number;
    timeoutMs: number;
}
