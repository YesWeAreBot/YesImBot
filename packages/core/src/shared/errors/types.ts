import type { ErrorCategory } from "./definitions";

export type ConversationIdentityKind = "user" | "channel" | "message" | "bot";
export type ConversationIdentity = { id: string; kind: ConversationIdentityKind };
export interface DiagnosticEventEnvelope {
    timestamp: string;
    kind: string;
    turnId?: string;
    messageId?: string;
}

export type ConversationReportEntry = DiagnosticEventEnvelope & {
    data: unknown;
};
export type ConversationReport = {
    entries: ConversationReportEntry[];
    identities: ConversationIdentity[];
    omitted: number;
};

export interface ToolError {
    name: string;
    message: string;
    code?: string;
    category?: ErrorCategory;
    retryable?: boolean;
    stack?: string;
    [key: string]: unknown;
}
