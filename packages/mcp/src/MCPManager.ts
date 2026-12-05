import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import Ajv2019 from "ajv/dist/2019";
import Ajv2020 from "ajv/dist/2020";
import { Context, Schema } from "koishi";
import { Failed, Infer, replyTurnSignal, type ToolCallResult, type ToolService } from "koishi-plugin-yesimbot";

import { CommandResolver } from "./CommandResolver";
import { Config } from "./Config";
import { Logger } from "./Logger";

// MCP 连接管理器
export class MCPManager {
    private ctx: Context;
    private logger: Logger;
    private commandResolver: CommandResolver;
    private toolService: ToolService;
    private config: Config;
    private clients: Client[] = [];
    private transports: Array<SSEClientTransport | StdioClientTransport | StreamableHTTPClientTransport> = [];
    private registeredTools: string[] = []; // 已注册工具
    private availableTools: string[] = []; // 所有可用工具
    private disposed = false;
    private readonly shutdown = new AbortController();
    private pendingConnections = new Set<Promise<void>>();
    private toolDisposers: Array<() => void> = [];
    private cleanupPromise?: Promise<void>;

    private async untilShutdown<T>(operation: Promise<T>): Promise<T> {
        const signal = this.shutdown.signal;
        if (signal.aborted) throw new Error("MCP manager disposed");
        let abort: (() => void) | undefined;
        try {
            return await Promise.race([
                operation,
                new Promise<never>((_, reject) => {
                    abort = () => reject(new Error("MCP manager disposed"));
                    signal.addEventListener("abort", abort, { once: true });
                }),
            ]);
        } finally {
            signal.removeEventListener("abort", abort!);
        }
    }

    constructor(ctx: Context, logger: Logger, commandResolver: CommandResolver, toolService: ToolService, config: Config) {
        this.ctx = ctx;
        this.logger = logger;
        this.commandResolver = commandResolver;
        this.toolService = toolService;
        this.config = config;
    }

    /**
     * 连接所有 MCP 服务器
     */
    public async connectServers(): Promise<void> {
        if (this.disposed) return;
        const serverNames = Object.keys(this.config.mcpServers);

        if (serverNames.length === 0) {
            this.logger.info("未配置 MCP 服务器，跳过连接");
            return;
        }

        this.logger.info(`准备连接 ${serverNames.length} 个 MCP 服务器`);

        await Promise.all(
            serverNames.map((serverName) => {
                const pending = this.connectServer(serverName);
                this.pendingConnections.add(pending);
                return pending.finally(() => this.pendingConnections.delete(pending));
            }),
        );
        if (this.disposed) return;

        if (this.clients.length === 0) {
            this.logger.error("未能成功连接任何 MCP 服务器");
        } else {
            this.registeredTools = Array.from(new Set(this.registeredTools));
            this.availableTools = Array.from(new Set(this.availableTools));

            this.ctx.schema.set(
                "extension.mcp.availableTools",
                Schema.array(Schema.union(this.availableTools.map((tool) => Schema.const(tool).description(tool))))
                    .role("checkbox")
                    .collapse()
                    .default(this.availableTools),
            );

            this.logger.success(`成功连接 ${this.clients.length} 个服务器，注册 ${this.registeredTools.length} 个工具`);
        }
    }

    /**
     * 连接单个 MCP 服务器
     */
    private async connectServer(serverName: string): Promise<void> {
        const server = this.config.mcpServers[serverName];
        let transport: any;
        let client: Client | undefined;
        let fallbackUrl: URL | undefined;

        try {
            // 创建传输层
            if (server.url) {
                const url = new URL(server.url);
                if (url.protocol === "http:" || url.protocol === "https:") {
                    transport = new StreamableHTTPClientTransport(url);
                    fallbackUrl = url;
                } else if (url.protocol === "sse:") {
                    // Legacy configuration shorthand; SSE itself uses HTTP.
                    transport = new SSEClientTransport(new URL(server.url.replace(/^sse:/i, "http:")));
                } else {
                    this.logger.error(`不支持的服务器 URL: ${server.url}`);
                    return;
                }

                this.logger.debug(`连接 URL 服务器: ${serverName}`);
            } else if (server.command) {
                this.logger.debug(`启动命令服务器: ${serverName}`);
                const enableTransform = server.enableCommandTransform ?? this.config.globalSettings?.enableCommandTransform ?? true;

                const [command, args, env] = await this.untilShutdown(
                    this.commandResolver.resolveCommand(server.command, server.args || [], enableTransform, server.env),
                );
                if (this.disposed) return;

                transport = new StdioClientTransport({ command, args, env });
            } else {
                this.logger.error(`服务器 ${serverName} 配置无效`);
                return;
            }

            // 创建客户端并连接
            client = new Client({ name: serverName, version: "1.0.0" });
            try {
                await this.connectTransport(client, transport);
            } catch (error) {
                // Only initialization responses indicating an unsupported endpoint
                // permit protocol fallback. Auth, network and later tool errors do not.
                if (
                    !this.disposed &&
                    fallbackUrl &&
                    error instanceof StreamableHTTPError &&
                    typeof error.code === "number" &&
                    [400, 404, 405].includes(error.code)
                ) {
                    await this.closeConnection(client, transport);
                    if (this.disposed) return;
                    this.logger.debug(`服务器 ${serverName} 尝试使用旧版 HTTP+SSE 连接`);
                    transport = new SSEClientTransport(fallbackUrl);
                    client = new Client({ name: serverName, version: "1.0.0" });
                    await this.connectTransport(client, transport);
                } else {
                    throw error;
                }
            }
            if (this.disposed) return;
            this.logger.success(`已连接服务器: ${serverName}`);

            // 注册工具
            await this.registerTools(client, serverName);
        } catch (error) {
            this.logger.error(`连接服务器 ${serverName} 失败: ${error.message}`);
            await this.closeConnection(client, transport);
        }
    }

    private async connectTransport(client: Client, transport: SSEClientTransport | StdioClientTransport | StreamableHTTPClientTransport): Promise<void> {
        this.clients.push(client);
        this.transports.push(transport);
        const controller = new AbortController();
        const signal = AbortSignal.any([this.shutdown.signal, controller.signal]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                const error = new Error(`MCP connection timed out (${this.config.timeout}ms)`);
                controller.abort(error);
                reject(error);
            }, this.config.timeout);
        });
        const connected = client.connect(transport, { signal, timeout: this.config.timeout }).then(async () => {
            // Keep attempt-local references, including a connection completing after its deadline.
            if (signal.aborted) {
                try {
                    await client.close();
                } finally {
                    await transport.close();
                }
            }
        });
        try {
            // SDK request timeouts start after transport.start(); SSE may wait there
            // indefinitely for its endpoint event, so bound the entire attempt.
            await this.untilShutdown(Promise.race([connected, deadline]));
        } finally {
            clearTimeout(timer);
        }
    }

    private async closeConnection(client?: Client, transport?: SSEClientTransport | StdioClientTransport | StreamableHTTPClientTransport): Promise<void> {
        try {
            await client?.close();
        } catch (error) {
            this.logger.debug(`关闭客户端失败: ${error.message}`);
        }
        this.clients = this.clients.filter((item) => item !== client);
        try {
            await transport?.close();
        } catch (error) {
            this.logger.debug(`关闭传输连接失败: ${error.message}`);
        }
        this.transports = this.transports.filter((item) => item !== transport);
    }

    /**
     * 注册工具
     */
    private async registerTools(client: Client, serverName: string): Promise<void> {
        try {
            if (this.disposed) return;
            const toolsResponse = await this.untilShutdown(
                client.listTools(undefined, {
                    signal: this.shutdown.signal,
                    timeout: this.config.timeout,
                }),
            );
            if (this.disposed) return;
            const tools = toolsResponse?.tools || [];

            if (tools.length === 0) {
                this.logger.warn(`服务器 ${serverName} 无可用工具`);
                return;
            }

            for (const tool of tools) {
                this.availableTools.push(tool.name);

                if (this.config.activeTools != null && !this.config.activeTools.includes(tool.name)) {
                    this.logger.info(`跳过注册工具: ${tool.name} (来自 ${serverName})`);
                    continue;
                }

                if (this.toolService.hasRegisteredTool?.(tool.name) ?? this.toolService.getTool?.(tool.name)) {
                    this.logger.warn(`拒绝同名 MCP 工具: ${tool.name} (来自 ${serverName})；请在服务端重命名`);
                    continue;
                }
                try {
                    const originalSchema = structuredClone(tool.inputSchema);
                    const rawSchemaUri = (originalSchema as Record<string, unknown>)?.$schema;
                    const schemaUri = typeof rawSchemaUri === "string" ? rawSchemaUri : "";
                    const AjvClass = schemaUri.includes("2020-12") ? Ajv2020 : schemaUri.includes("2019-09") ? Ajv2019 : Ajv;
                    const validator = new AjvClass({
                        strict: true,
                        strictRequired: false,
                        allErrors: false,
                        coerceTypes: false,
                        useDefaults: false,
                        removeAdditional: false,
                        validateFormats: true,
                    });
                    addFormats(validator);
                    const validate = validator.compile(originalSchema);
                    const parameters = Schema.transform(Schema.any(), (value) => {
                        if (!validate(value)) throw new Error("MCP parameters do not satisfy the declared JSON Schema");
                        return value;
                    });
                    const definition = {
                        name: tool.name,
                        description: tool.description ?? "",

                        parameters,
                        parametersJSONSchema: originalSchema,
                        execute: async (args: Infer<any>) => {
                            const { session: _session, toolContext: _toolContext, ...cleanArgs } = args;
                            parameters(cleanArgs);
                            return await this.executeTool(client, tool.name, cleanArgs);
                        },
                    };
                    const unregister = this.toolService.registerTool(definition, this.ctx);
                    this.toolDisposers.push(
                        typeof unregister === "function"
                            ? unregister
                            : () => {
                                  if (this.toolService.getTool(definition.name) === definition) this.toolService.unregisterTool(definition.name);
                              },
                    );

                    this.registeredTools.push(tool.name);
                    this.logger.success(`已注册工具: ${tool.name} (来自 ${serverName})`);
                } catch {
                    this.logger.warn(`跳过无法注册的 MCP 工具: ${tool.name} (来自 ${serverName})`);
                }
            }
        } catch (error) {
            this.logger.error(`注册工具失败: ${error.message}`);
        }
    }

    /**
     * 执行工具
     */
    private async executeTool(client: Client, toolName: string, params: any): Promise<ToolCallResult> {
        let timer: NodeJS.Timeout | undefined;
        const controller = new AbortController();
        const listeners: Array<[AbortSignal, () => void]> = [];
        let cancelRequest: (() => void) | undefined;
        try {
            for (const signal of [this.shutdown.signal, replyTurnSignal()]) {
                if (!signal) continue;
                const abort = () => controller.abort(signal.reason instanceof Error ? signal.reason : new Error("MCP request cancelled"));
                if (signal.aborted) abort();
                else {
                    signal.addEventListener("abort", abort, { once: true });
                    listeners.push([signal, abort]);
                }
            }
            if (this.disposed) throw new Error("MCP manager disposed");
            controller.signal.throwIfAborted();
            this.logger.debug(`执行工具: ${toolName}`);
            const cancelled = new Promise<never>((_, reject) => {
                cancelRequest = () => reject(controller.signal.reason);
                controller.signal.addEventListener("abort", cancelRequest, { once: true });
            });
            timer = setTimeout(() => controller.abort(new Error(`工具 ${toolName} 执行超时 (${this.config.timeout}ms)`)), this.config.timeout);
            const result = await Promise.race([
                client.callTool({ name: toolName, arguments: params }, undefined, {
                    timeout: this.config.timeout,
                    signal: controller.signal,
                }),
                cancelled,
            ]);
            // Cancellation stops the pending SDK request; an already committed
            // remote side effect cannot be recalled by this local cancellation.
            controller.signal.throwIfAborted();

            const payload = {
                content: result.content ?? [],
                ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
                isError: result.isError === true,
            };
            const metadata = result._meta !== undefined ? { mcpMeta: result._meta } : undefined;
            if (result.isError) {
                return {
                    ...Failed({ name: "MCPToolError", message: "MCP 工具返回失败；副作用状态未知，请勿自动重试", retryable: false }),
                    result: payload,
                    ...(metadata ? { metadata } : {}),
                };
            }
            this.logger.success(`工具 ${toolName} 执行成功`);
            return { status: "success", result: payload, ...(metadata ? { metadata } : {}) };
        } catch (error) {
            this.logger.error(`工具执行异常: ${error.message}`);
            return Failed(error.message);
        } finally {
            if (timer) clearTimeout(timer);
            for (const [signal, abort] of listeners) signal.removeEventListener("abort", abort);
            if (cancelRequest) controller.signal.removeEventListener("abort", cancelRequest);
        }
    }

    /**
     * 清理资源
     */
    async cleanup(): Promise<void> {
        if (this.cleanupPromise) return this.cleanupPromise;
        this.disposed = true;
        this.shutdown.abort();
        this.cleanupPromise = this.closeResources();
        return this.cleanupPromise;
    }

    private async closeResources(): Promise<void> {
        this.logger.info("正在清理 MCP 连接...");

        // 注销工具
        for (const unregister of this.toolDisposers.splice(0)) {
            try {
                unregister();
            } catch (error) {
                this.logger.warn(`注销工具失败: ${error.message}`);
            }
        }

        // 关闭客户端
        for await (const client of this.clients) {
            try {
                await client.close();
            } catch (error) {
                this.logger.warn(`关闭客户端失败: ${error.message}`);
            }
        }

        // 关闭传输连接
        for await (const transport of this.transports) {
            try {
                await transport.close();
            } catch (error) {
                this.logger.warn(`关闭传输失败: ${error.message}`);
            }
        }
        await Promise.allSettled(this.pendingConnections);
        this.clients = [];
        this.transports = [];
        this.registeredTools = [];
        this.availableTools = [];

        this.logger.success("MCP 清理完成");
    }
}
