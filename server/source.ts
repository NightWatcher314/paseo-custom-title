import { buildRecentFocusSource, expandUserMessage, isLowSignalMessage } from "./prompt";

export interface TimelineFetchOptions {
  direction: "after" | "tail";
  limit: number;
  wholeTurns?: boolean;
}

export type TimelineFetch = (
  options: TimelineFetchOptions,
) => Promise<{ entries?: ReadonlyArray<{ item?: unknown }> }>;

/** Tail windows tried in order; tool-heavy turns can push the latest request far back. */
export const RECENT_TAIL_WINDOWS = [20, 80, 200] as const;

/** Topic-bearing user messages in chronological order, noise removed. */
export function extractUserMessagesFromTimeline(
  entries: ReadonlyArray<{ item?: unknown }> | undefined,
): string[] {
  const promptMessages: string[] = [];
  for (const entry of entries ?? []) {
    const item = entry.item as
      | { type?: string; text?: string; agentMessage?: { text?: string } }
      | undefined;
    if (!item) {
      continue;
    }
    // tool_call entries with agentMessage carry a prompt another agent sent to this one.
    if (item.type === "user_message" && typeof item.text === "string") {
      promptMessages.push(...expandUserMessage(item.text));
    } else if (item.type === "tool_call" && typeof item.agentMessage?.text === "string") {
      promptMessages.push(...expandUserMessage(item.agentMessage.text));
    }
  }
  return promptMessages;
}

async function readMessages(fetch: TimelineFetch, options: TimelineFetchOptions): Promise<string[]> {
  try {
    const timeline = await fetch(options);
    return extractUserMessagesFromTimeline(timeline.entries);
  } catch (error) {
    console.warn(`[paseo-custom-title] failed to read agent timeline (${options.direction}):`, error);
    return [];
  }
}

/**
 * Retitle source that favors where the conversation is now: the first user message
 * as background plus the latest user messages. Widens the tail window until it finds
 * a message with signal beyond the first one.
 */
export async function readRecentFocusSource(fetch: TimelineFetch): Promise<string | null> {
  const head = await readMessages(fetch, { direction: "after", limit: 30 });
  let tail: string[] = [];
  for (const limit of RECENT_TAIL_WINDOWS) {
    tail = await readMessages(fetch, { direction: "tail", limit, wholeTurns: true });
    if (tail.some((message) => message !== head[0] && !isLowSignalMessage(message))) {
      break;
    }
  }
  const first = head[0] ?? tail[0];
  if (!first) {
    return null;
  }
  // Drop the tail copy of the first message when the conversation is short.
  const recent = tail[0] === first ? tail.slice(1) : tail;
  return buildRecentFocusSource([first, ...recent]);
}

/** Legacy source: the first few user messages from the start of the conversation. */
export async function readLeadingUserPrompt(fetch: TimelineFetch): Promise<string | null> {
  // Prefer the start so long sessions keep their original topic; fall back to the tail.
  const attempts: TimelineFetchOptions[] = [
    { direction: "after", limit: 30 },
    { direction: "tail", limit: 30, wholeTurns: true },
  ];
  for (const options of attempts) {
    const messages = await readMessages(fetch, options);
    if (messages.length > 0) {
      return messages.slice(0, 3).join("\n\n").slice(0, 3000);
    }
  }
  return null;
}
