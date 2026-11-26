import { RETITLE_TRIGGER_KEYWORD } from "../shared/contracts";

export interface RenameTriggerMatch {
  matched: boolean;
  hint: string | null;
}

export interface RetitleRequestSignal {
  nonce: string;
  hint: string | null;
  agentId: string | null;
}

export interface AgentCandidate {
  id: string;
  workspaceId?: string | null;
  background?: boolean;
  archivedAt?: string | null;
  parentAgentId?: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
  title?: string | null;
  metadata?: Record<string, unknown> | null;
}

/**
 * Matches a workspace rename command such as `/ai` or `/ai focus on auth`.
 * Requires exact match or whitespace after the keyword so unrelated paths
 * (e.g. `/airbnb`) never trigger retitling.
 */
export function parseRenameTrigger(
  title: string | null | undefined,
  keyword: string = RETITLE_TRIGGER_KEYWORD,
): RenameTriggerMatch {
  if (typeof title !== "string") {
    return { matched: false, hint: null };
  }
  const trimmed = title.trim();
  const normalizedKeyword = keyword.trim().toLowerCase();
  if (!trimmed || !normalizedKeyword) {
    return { matched: false, hint: null };
  }
  const lower = trimmed.toLowerCase();
  if (lower === normalizedKeyword) {
    return { matched: true, hint: null };
  }
  if (
    lower.startsWith(normalizedKeyword) &&
    trimmed.length > normalizedKeyword.length &&
    /\s/.test(trimmed.charAt(normalizedKeyword.length))
  ) {
    const rest = trimmed.slice(normalizedKeyword.length).trim();
    return { matched: true, hint: rest.length > 0 ? rest : null };
  }
  return { matched: false, hint: null };
}

/**
 * Parses a zero-dependency external retitle request written to workspace metadata
 * under `paseo-custom-title.retitleRequest`.
 *
 * Accepts either `{ at: number | string, hint?: string, agentId?: string }`
 * or a plain non-empty string/number timestamp/nonce.
 */
export function parseRetitleRequestMetadata(value: unknown): RetitleRequestSignal | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return { nonce: String(value), hint: null, agentId: null };
  }
  if (typeof value === "string" && value.trim().length > 0) {
    return { nonce: value.trim(), hint: null, agentId: null };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const rawAt = record.at ?? record.nonce ?? record.requestedAt;
  let nonce: string | null = null;
  if (typeof rawAt === "number" && Number.isFinite(rawAt)) {
    nonce = String(rawAt);
  } else if (typeof rawAt === "string" && rawAt.trim().length > 0) {
    nonce = rawAt.trim();
  }
  if (!nonce) {
    return null;
  }
  const hint =
    typeof record.hint === "string" && record.hint.trim().length > 0 ? record.hint.trim() : null;
  const agentId =
    typeof record.agentId === "string" && record.agentId.trim().length > 0
      ? record.agentId.trim()
      : null;
  return { nonce, hint, agentId };
}

function parseTimestamp(value: string | null | undefined): number {
  if (!value) {
    return 0;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Selects non-background, non-internal agents belonging to `workspaceId` and orders them
 * so the best context source comes first:
 * 1. Active (non-archived) before archived
 * 2. Root agents (no parentAgentId) before sub-agents
 * 3. Most recently active/created first
 */
export function pickPreferredWorkspaceAgents<T extends AgentCandidate>(
  agents: readonly T[],
  workspaceId: string,
  internalMetaKey: string,
): T[] {
  return agents
    .filter((agent) => {
      if (agent.workspaceId !== workspaceId) {
        return false;
      }
      if (agent.background) {
        return false;
      }
      if (agent.metadata?.[internalMetaKey]) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const aArchived = a.archivedAt ? 1 : 0;
      const bArchived = b.archivedAt ? 1 : 0;
      if (aArchived !== bArchived) {
        return aArchived - bArchived;
      }
      const aSub = a.parentAgentId ? 1 : 0;
      const bSub = b.parentAgentId ? 1 : 0;
      if (aSub !== bSub) {
        return aSub - bSub;
      }
      const bTime = Math.max(parseTimestamp(b.updatedAt), parseTimestamp(b.createdAt));
      const aTime = Math.max(parseTimestamp(a.updatedAt), parseTimestamp(a.createdAt));
      return bTime - aTime;
    });
}
