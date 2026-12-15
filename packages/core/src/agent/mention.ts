import type { Session } from "koishi";

import { readOneBotMarkdownMention } from "../shared/utils/onebot-markdown";

export interface SessionMentions {
    hasAny: boolean;
    mentionsSelf: boolean;
    mentionsOther: boolean;
    mentionsAll: boolean;
    targetIds: string[];
}

/**
 * Extract normalized mention targets across standard Koishi `<at>` elements
 * and OneBot Markdown mention segments while preserving `@all` semantics.
 */
export function extractSessionMentions(session?: Session | null): SessionMentions {
    const selfIds = new Set([session?.bot?.selfId, session?.selfId].filter((id) => id != null && String(id) !== "").map((id) => String(id)));
    const targetIds: string[] = [];
    const seenTargets = new Set<string>();
    let hasAny = false;
    let mentionsSelf = Boolean(session?.stripped?.atSelf);
    let mentionsOther = false;
    let mentionsAll = false;

    if (mentionsSelf) hasAny = true;

    const recordTarget = (rawId: unknown) => {
        if (rawId == null) return;
        const id = String(rawId);
        if (!id) return;
        hasAny = true;
        if (id === "all") {
            mentionsAll = true;
            return;
        }
        if (!seenTargets.has(id)) {
            seenTargets.add(id);
            targetIds.push(id);
        }
        if (selfIds.has(id)) mentionsSelf = true;
        else mentionsOther = true;
    };

    for (const element of session?.elements ?? []) {
        if (element.type === "at") {
            hasAny = true;
            if (element.attrs?.type === "all" || String(element.attrs?.id ?? "") === "all") {
                mentionsAll = true;
            } else if (element.attrs?.id != null && String(element.attrs.id) !== "") {
                recordTarget(element.attrs.id);
            } else if (element.attrs?.role != null || element.attrs?.type != null) {
                mentionsOther = true;
            }
            continue;
        }
        if (session?.platform === "onebot" && element.type === "markdown") {
            const mention = readOneBotMarkdownMention(element.attrs?.content);
            if (mention) recordTarget(mention[1]);
        }
    }

    return { hasAny, mentionsSelf, mentionsOther, mentionsAll, targetIds };
}

/** Matches an explicit mention of this bot, without treating other users or @all as the bot. */
export function isBotMention(session?: Session | null): boolean {
    return extractSessionMentions(session).mentionsSelf;
}
