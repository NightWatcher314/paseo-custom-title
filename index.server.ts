import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  modelStatusRpc,
  RETITLE_REQUEST_META_KEY,
  retitleWorkspaceRpc,
  workspaceWatchSub,
  type WorkspaceWatchEvent,
} from "./shared/contracts";
import { defaultTitleSettings, titleSettings, type TitleSettingsValues } from "./shared/settings";
import { resolveMetadataModels } from "./server/model-resolver";
import {
  buildRecentFocusSource,
  buildSourceText,
  deriveProvisionalTitle,
  expandUserMessage,
  hasRepoTitleInstructions,
  isPlaceholderTitle,
  ZERO_WIDTH_GUARD,
} from "./server/prompt";
import {
  parseRenameTrigger,
  parseRetitleRequestMetadata,
  pickPreferredWorkspaceAgents,
} from "./server/retitle-trigger";
import { generateCustomTitle, INTERNAL_META_KEY } from "./server/title-generator";

type PaseoApi = PluginHandlerContext["paseo"];

const PENDING_META_KEY = "paseo-custom-title.pending";
const GENERATED_AT_META_KEY = "paseo-custom-title.generatedAt";

interface PendingTitlePayload {
  sourceText: string;
  placeholderTitle: string | null;
  cwd: string;
}

interface WorkspaceLike {
  id: string;
  title?: string | null;
  name?: string | null;
  workspaceDirectory?: string | null;
  archivedAt?: string | null;
  background?: boolean;
  metadata?: Record<string, unknown> | null;
}

function parsePendingPayload(value: unknown): PendingTitlePayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.sourceText !== "string" || !record.sourceText.trim()) {
    return null;
  }
  if (typeof record.cwd !== "string" || !record.cwd.trim()) {
    return null;
  }
  const placeholderTitle =
    typeof record.placeholderTitle === "string" ? record.placeholderTitle : null;
  return {
    sourceText: record.sourceText,
    placeholderTitle,
    cwd: record.cwd,
  };
}

function extractAttachmentNames(firstAgentContext: unknown): string[] {
  if (!firstAgentContext || typeof firstAgentContext !== "object") {
    return [];
  }
  const ctx = firstAgentContext as {
    attachments?: Array<{ name?: string; filename?: string; path?: string }>;
  };
  if (!Array.isArray(ctx.attachments)) {
    return [];
  }
  return ctx.attachments
    .map((item) => item?.name ?? item?.filename ?? item?.path ?? "")
    .filter((name): name is string => typeof name === "string" && name.trim().length > 0);
}

function stripGuardAndTrim(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const cleaned = value.replace(/​/g, "").trim();
  return cleaned.length > 0 ? cleaned : null;
}

function extractUserMessagesFromTimeline(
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
    // tool_call entries with agentMessage carry the prompt a parent agent sent to this one.
    if (item.type === "user_message" && typeof item.text === "string") {
      promptMessages.push(...expandUserMessage(item.text));
    } else if (item.type === "tool_call" && typeof item.agentMessage?.text === "string") {
      promptMessages.push(...expandUserMessage(item.agentMessage.text));
    }
  }
  return promptMessages;
}

async function readUserPromptFromAgent(paseo: PaseoApi, agentId: string): Promise<string | null> {
  const timelineHandle = paseo.agents.ref(agentId).timeline;
  // Prefer the start of the conversation so long old sessions keep their original topic;
  // fall back to tail if the leading slice has no user prompt items.
  const attempts: Array<{ direction: "after" | "tail"; limit: number; wholeTurns?: boolean }> = [
    { direction: "after", limit: 30 },
    { direction: "tail", limit: 30, wholeTurns: true },
  ];

  for (const options of attempts) {
    try {
      const timeline = await timelineHandle.refetch(options);
      const messages = extractUserMessagesFromTimeline(timeline.entries);
      if (messages.length > 0) {
        return messages.slice(0, 3).join("\n\n").slice(0, 3000);
      }
    } catch (error) {
      console.warn(
        `[paseo-custom-title] failed to read agent timeline (${options.direction}):`,
        error,
      );
    }
  }
  return null;
}

/**
 * Retitle source that favors where the conversation is now: the first user message
 * as background plus the latest user messages from the tail turns.
 */
async function readRecentFocusSourceFromAgent(
  paseo: PaseoApi,
  agentId: string,
): Promise<string | null> {
  const timelineHandle = paseo.agents.ref(agentId).timeline;
  const readMessages = async (options: {
    direction: "after" | "tail";
    limit: number;
    wholeTurns?: boolean;
  }): Promise<string[]> => {
    try {
      const timeline = await timelineHandle.refetch(options);
      return extractUserMessagesFromTimeline(timeline.entries);
    } catch (error) {
      console.warn(
        `[paseo-custom-title] failed to read agent timeline (${options.direction}):`,
        error,
      );
      return [];
    }
  };

  const [head, tail] = await Promise.all([
    readMessages({ direction: "after", limit: 30 }),
    readMessages({ direction: "tail", limit: 12, wholeTurns: true }),
  ]);
  const first = head[0] ?? tail[0];
  if (!first) {
    return null;
  }
  // Drop the tail copy of the first message when the conversation is short.
  const recent = tail[0] === first ? tail.slice(1) : tail;
  return buildRecentFocusSource([first, ...recent]);
}

async function resolveSourceTextForWorkspace(options: {
  paseo: PaseoApi;
  workspace: WorkspaceLike;
  agentId?: string | null;
  hint?: string | null;
  fallbackTitle?: string | null;
  focusRecent?: boolean;
}): Promise<string | null> {
  const { paseo, workspace, agentId, hint, fallbackTitle, focusRecent = false } = options;
  const readAgentSource = focusRecent ? readRecentFocusSourceFromAgent : readUserPromptFromAgent;

  if (agentId) {
    const direct = await readAgentSource(paseo, agentId);
    if (direct) {
      return direct;
    }
  }

  const agentsResult = await paseo.agents
    .list({ filter: { includeArchived: true }, page: { limit: 200 } })
    .catch(() => paseo.agents.list().catch(() => null));

  const rankedAgents = pickPreferredWorkspaceAgents(
    (agentsResult?.entries ?? []).map((entry) => entry.agent),
    workspace.id,
    INTERNAL_META_KEY,
  );

  for (const candidate of rankedAgents) {
    if (candidate.id === agentId) {
      continue;
    }
    const text = await readAgentSource(paseo, candidate.id);
    if (text) {
      return text;
    }
  }

  for (const candidate of rankedAgents) {
    const candidateTitle = stripGuardAndTrim(candidate.title);
    if (candidateTitle && !parseRenameTrigger(candidateTitle).matched && !isPlaceholderTitle(candidateTitle)) {
      return candidateTitle;
    }
  }

  const trimmedHint = hint?.trim();
  if (trimmedHint) {
    return trimmedHint;
  }

  const cleanFallback = stripGuardAndTrim(fallbackTitle);
  if (cleanFallback && !parseRenameTrigger(cleanFallback).matched && !isPlaceholderTitle(cleanFallback)) {
    return cleanFallback;
  }

  const cleanWorkspaceTitle = stripGuardAndTrim(workspace.title);
  if (cleanWorkspaceTitle && !parseRenameTrigger(cleanWorkspaceTitle).matched && !isPlaceholderTitle(cleanWorkspaceTitle)) {
    return cleanWorkspaceTitle;
  }

  const cleanWorkspaceName = stripGuardAndTrim(workspace.name);
  if (cleanWorkspaceName && !parseRenameTrigger(cleanWorkspaceName).matched && !isPlaceholderTitle(cleanWorkspaceName)) {
    return cleanWorkspaceName;
  }

  return null;
}

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(titleSettings);
  const inFlightWorkspaces = new Set<string>();
  const knownWorkspaceIds = new Set<string>();
  const lastNonTriggerTitle = new Map<string, string | null>();
  const handledRequestNonces = new Map<string, string>();
  const subscribers = new Set<(event: WorkspaceWatchEvent) => void>();

  let watcherStartPromise: Promise<void> | null = null;
  let releaseWorkspaceWatcher: (() => Promise<void>) | null = null;
  let disposed = false;

  function broadcast(event: WorkspaceWatchEvent): void {
    for (const push of subscribers) {
      try {
        push(event);
      } catch {
        // Ignore closed subscriber errors
      }
    }
  }

  function setInFlight(workspaceId: string, active: boolean): void {
    if (active) {
      inFlightWorkspaces.add(workspaceId);
    } else {
      inFlightWorkspaces.delete(workspaceId);
    }
    broadcast({ type: "status", workspaceId, inFlight: active });
  }

  async function readCurrentSettings(): Promise<TitleSettingsValues> {
    try {
      const state = await settingsHandle.read();
      if (state.status === "ready") {
        return state.values;
      }
    } catch {
      // fall back to defaults
    }
    return defaultTitleSettings();
  }

  async function runAndApplyTitle(options: {
    paseo: PaseoApi;
    workspaceId: string;
    cwd: string;
    sourceText: string;
    placeholderTitle?: string | null;
    restoreTitleOnError?: string | null;
    forceOverwrite?: boolean;
    hint?: string | null;
    clearPending?: boolean;
  }): Promise<{ title: string | null; provider: string | null; error: string | null }> {
    const {
      paseo,
      workspaceId,
      cwd,
      sourceText,
      placeholderTitle = null,
      restoreTitleOnError = undefined,
      forceOverwrite = false,
      hint = null,
      clearPending = false,
    } = options;

    if (inFlightWorkspaces.has(workspaceId)) {
      return { title: null, provider: null, error: "Title generation already in progress." };
    }
    setInFlight(workspaceId, true);

    try {
      const cfg = await readCurrentSettings();
      const result = await generateCustomTitle({
        paseo,
        cwd,
        sourceText,
        settings: cfg,
        hint,
      });

      const wsRef = paseo.workspaces.ref(workspaceId);

      if (!result.title) {
        if (restoreTitleOnError !== undefined) {
          await wsRef.setTitle(restoreTitleOnError).catch(() => {});
        } else if (placeholderTitle && placeholderTitle.endsWith(ZERO_WIDTH_GUARD)) {
          const current = await wsRef.refresh().catch(() => null);
          if ((current?.title ?? current?.name) === placeholderTitle) {
            const cleanFallback = stripGuardAndTrim(placeholderTitle);
            if (cleanFallback) {
              await wsRef.setTitle(cleanFallback).catch(() => {});
            }
          }
        }
        if (clearPending) {
          await wsRef.setMetadata({ [PENDING_META_KEY]: null }).catch(() => {});
        }
        console.warn("[paseo-custom-title] generation failed:", result.error);
        return result;
      }

      if (!forceOverwrite) {
        const current = await wsRef.refresh().catch(() => null);
        const currentTitle = current?.title ?? null;
        // Skip only if user manually renamed the workspace to something else while generating
        const stillMatchesPlaceholder =
          !currentTitle ||
          (placeholderTitle !== null && currentTitle === placeholderTitle) ||
          currentTitle.endsWith(ZERO_WIDTH_GUARD);

        if (!stillMatchesPlaceholder) {
          if (clearPending) {
            await wsRef.setMetadata({ [PENDING_META_KEY]: null }).catch(() => {});
          }
          return { title: currentTitle, provider: result.provider, error: null };
        }
      }

      await wsRef.setTitle(result.title);
      lastNonTriggerTitle.set(workspaceId, result.title);
      await wsRef
        .setMetadata({
          ...(clearPending ? { [PENDING_META_KEY]: null } : {}),
          [GENERATED_AT_META_KEY]: new Date().toISOString(),
        })
        .catch(() => {});

      console.log(
        `[paseo-custom-title] workspace=${workspaceId} provider=${result.provider} title=${JSON.stringify(result.title)}`,
      );
      return result;
    } finally {
      setInFlight(workspaceId, false);
    }
  }

  async function retitleWorkspaceById(options: {
    paseo: PaseoApi;
    workspaceId: string;
    agentId?: string | null;
    hint?: string | null;
    restoreTitleOnError?: string | null;
  }): Promise<{ title: string | null; provider: string | null; error: string | null }> {
    const { paseo, workspaceId, agentId, hint, restoreTitleOnError } = options;
    const wsRef = paseo.workspaces.ref(workspaceId);
    const workspace = await wsRef.refresh().catch(() => null);
    if (!workspace) {
      return { title: null, provider: null, error: "Workspace not found." };
    }

    const cwd = workspace.workspaceDirectory;
    if (!cwd) {
      if (restoreTitleOnError !== undefined) {
        await wsRef.setTitle(restoreTitleOnError).catch(() => {});
      }
      return { title: null, provider: null, error: "Workspace directory is unavailable." };
    }

    const cfg = await readCurrentSettings();
    const sourceText = await resolveSourceTextForWorkspace({
      paseo,
      workspace,
      agentId,
      hint,
      fallbackTitle: restoreTitleOnError ?? lastNonTriggerTitle.get(workspaceId) ?? null,
      focusRecent: cfg.retitleFocusRecent,
    });

    if (!sourceText) {
      if (restoreTitleOnError !== undefined) {
        await wsRef.setTitle(restoreTitleOnError).catch(() => {});
      }
      return {
        title: null,
        provider: null,
        error: "No conversation message found in this workspace. Pass a hint like: /retitle 修复鉴权",
      };
    }

    return runAndApplyTitle({
      paseo,
      workspaceId,
      cwd,
      sourceText,
      restoreTitleOnError,
      forceOverwrite: true,
      hint: hint ?? null,
    });
  }

  function handleWorkspaceUpsert(
    paseo: PaseoApi,
    workspace: WorkspaceLike,
    isSnapshot: boolean,
  ): void {
    if (workspace.background || workspace.metadata?.[INTERNAL_META_KEY]) {
      return;
    }

    if (workspace.archivedAt) {
      if (knownWorkspaceIds.delete(workspace.id)) {
        broadcast({ type: "remove", workspaceId: workspace.id });
      }
      lastNonTriggerTitle.delete(workspace.id);
      handledRequestNonces.delete(workspace.id);
      return;
    }

    const wasKnown = knownWorkspaceIds.has(workspace.id);
    knownWorkspaceIds.add(workspace.id);
    if (!wasKnown && !isSnapshot) {
      broadcast({ type: "upsert", workspaceId: workspace.id });
    }

    const reqSignal = parseRetitleRequestMetadata(workspace.metadata?.[RETITLE_REQUEST_META_KEY]);
    const renameTrigger = parseRenameTrigger(workspace.title);

    if (isSnapshot) {
      // Seed state on initial snapshot so stale metadata/titles from before restart never auto-fire.
      if (reqSignal) {
        handledRequestNonces.set(workspace.id, reqSignal.nonce);
      }
      if (!renameTrigger.matched) {
        lastNonTriggerTitle.set(workspace.id, stripGuardAndTrim(workspace.title));
      }
      return;
    }

    if (!renameTrigger.matched) {
      lastNonTriggerTitle.set(workspace.id, stripGuardAndTrim(workspace.title));
    }

    // Trigger 1: Zero-dependency soft-link via workspace.metadata["paseo-custom-title.retitleRequest"]
    if (reqSignal && handledRequestNonces.get(workspace.id) !== reqSignal.nonce) {
      handledRequestNonces.set(workspace.id, reqSignal.nonce);
      void paseo.workspaces
        .ref(workspace.id)
        .setMetadata({ [RETITLE_REQUEST_META_KEY]: null })
        .catch(() => {});
      void retitleWorkspaceById({
        paseo,
        workspaceId: workspace.id,
        agentId: reqSignal.agentId,
        hint: reqSignal.hint,
      }).catch((error) => {
        console.error("[paseo-custom-title] metadata retitleRequest error:", error);
      });
      return;
    }

    // Trigger 2: Universal rename-dialog trigger (`/ai` or `/ai <hint>`)
    if (renameTrigger.matched && !inFlightWorkspaces.has(workspace.id)) {
      const previousTitle = lastNonTriggerTitle.get(workspace.id) ?? null;
      void retitleWorkspaceById({
        paseo,
        workspaceId: workspace.id,
        hint: renameTrigger.hint,
        restoreTitleOnError: previousTitle,
      }).catch((error) => {
        console.error("[paseo-custom-title] rename trigger error:", error);
      });
    }
  }

  async function ensureWorkspaceWatcher(paseo: PaseoApi): Promise<void> {
    if (disposed) {
      return;
    }
    if (watcherStartPromise) {
      return watcherStartPromise;
    }

    watcherStartPromise = (async () => {
      try {
        const result = await paseo.workspaces.list({
          page: { limit: 200 },
          subscribe: {},
        });
        for (const ws of result.entries ?? []) {
          handleWorkspaceUpsert(paseo, ws, true);
        }

        const subscription = result.subscription;
        if (subscription) {
          subscription.subscribe({
            snapshot: (snap) => {
              knownWorkspaceIds.clear();
              for (const ws of snap.entries ?? []) {
                handleWorkspaceUpsert(paseo, ws, true);
              }
              broadcast({
                type: "snapshot",
                workspaceIds: [...knownWorkspaceIds],
                inFlightIds: [...inFlightWorkspaces],
              });
            },
            update: (message) => {
              if (message.type !== "workspace_update") {
                return;
              }
              if (message.payload.kind === "remove") {
                const removedId = message.payload.id;
                knownWorkspaceIds.delete(removedId);
                lastNonTriggerTitle.delete(removedId);
                handledRequestNonces.delete(removedId);
                broadcast({ type: "remove", workspaceId: removedId });
              } else if (message.payload.kind === "upsert") {
                handleWorkspaceUpsert(paseo, message.payload.workspace, false);
              }
            },
          });
          releaseWorkspaceWatcher = () => subscription.release();
        }
        console.log(
          `[paseo-custom-title] workspace watcher ready (${knownWorkspaceIds.size} workspaces)`,
        );
      } catch (error) {
        console.warn("[paseo-custom-title] failed to start workspace watcher:", error);
        watcherStartPromise = null;
      }
    })();

    return watcherStartPromise;
  }

  // Must stay synchronous (returning void, not a Promise): Paseo closes a plugin
  // subscription as soon as a returned Promise settles.
  server.handle(workspaceWatchSub, (_input, { paseo, push, signal }) => {
    const safePush = (event: WorkspaceWatchEvent) => {
      if (signal.aborted) {
        return;
      }
      void push(event).catch(() => {});
    };

    subscribers.add(safePush);
    signal.addEventListener(
      "abort",
      () => {
        subscribers.delete(safePush);
      },
      { once: true },
    );

    void ensureWorkspaceWatcher(paseo).then(() => {
      safePush({
        type: "snapshot",
        workspaceIds: [...knownWorkspaceIds],
        inFlightIds: [...inFlightWorkspaces],
      });
    });
  });

  server.addHook("workspace.create.before", async ({ request }) => {
    const cfg = await readCurrentSettings();
    if (!cfg.enabled) {
      return request;
    }
    if (request.background) {
      return request;
    }
    if (request.metadata?.[INTERNAL_META_KEY]) {
      return request;
    }
    if (typeof request.title === "string" && request.title.trim().length > 0) {
      return request;
    }

    const promptMessages = expandUserMessage(request.firstAgentContext?.prompt ?? "");
    // A handoff block expands into several messages: title where it is heading now.
    const firstPrompt =
      promptMessages.length > 1 ? buildRecentFocusSource(promptMessages) : (promptMessages[0] ?? null);
    const attachmentNames = extractAttachmentNames(request.firstAgentContext);
    const sourceText = buildSourceText({ prompt: firstPrompt, attachmentNames });
    if (!sourceText) {
      return request;
    }

    const targetCwd =
      request.source.kind === "directory" ? request.source.path : (request.source.cwd ?? "");

    if (cfg.respectRepoPaseoJson && targetCwd && (await hasRepoTitleInstructions(targetCwd))) {
      return request;
    }

    const latestPrompt = promptMessages.at(-1);
    const provisional = latestPrompt ? deriveProvisionalTitle(latestPrompt) : null;
    // Append a zero-width space so current.title !== promptTitle, preventing Paseo's
    // built-in WorkspaceAutoName from overwriting our custom title while still allowing
    // worktrees to auto-name their English git branch.
    const guardedTitle = provisional ? `${provisional}${ZERO_WIDTH_GUARD}` : undefined;

    return {
      ...request,
      ...(guardedTitle ? { title: guardedTitle } : {}),
      metadata: {
        ...(request.metadata ?? {}),
        [PENDING_META_KEY]: {
          sourceText,
          placeholderTitle: guardedTitle ?? null,
          cwd: targetCwd,
        },
      },
    };
  });

  server.addHook("workspace.create.after", async ({ workspace }, { paseo }) => {
    void ensureWorkspaceWatcher(paseo);
    if (workspace.metadata?.[INTERNAL_META_KEY]) {
      return;
    }
    const pending = parsePendingPayload(workspace.metadata?.[PENDING_META_KEY]);
    if (!pending) {
      return;
    }
    const cwd = workspace.cwd || pending.cwd;
    if (!cwd) {
      return;
    }

    void runAndApplyTitle({
      paseo,
      workspaceId: workspace.id,
      cwd,
      sourceText: pending.sourceText,
      placeholderTitle: pending.placeholderTitle,
      clearPending: true,
    }).catch((error) => {
      console.error("[paseo-custom-title] workspace.create.after error:", error);
    });
  });

  server.addHook("agent.turn.after", async ({ agent }, { paseo }) => {
    void ensureWorkspaceWatcher(paseo);
    const cfg = await readCurrentSettings();
    if (!cfg.enabled || !cfg.autoNameEmptyWorkspace) {
      return;
    }
    if (agent.background || agent.metadata?.[INTERNAL_META_KEY]) {
      return;
    }
    const workspaceId =
      agent.workspaceId ??
      (await paseo.agents.ref(agent.id).refresh().catch(() => null))?.agent?.workspaceId ??
      null;
    if (!workspaceId || inFlightWorkspaces.has(workspaceId)) {
      return;
    }

    const wsRef = paseo.workspaces.ref(workspaceId);
    const workspace = await wsRef.refresh().catch(() => null);
    if (!workspace) {
      return;
    }
    if (
      workspace.metadata?.[INTERNAL_META_KEY] ||
      workspace.metadata?.[PENDING_META_KEY] ||
      workspace.metadata?.[GENERATED_AT_META_KEY]
    ) {
      return;
    }

    const cwd = workspace.workspaceDirectory || agent.cwd;
    if (!cwd) {
      return;
    }

    if (cfg.respectRepoPaseoJson && (await hasRepoTitleInstructions(cwd))) {
      return;
    }

    const agentTitle = stripGuardAndTrim(agent.title);
    const promptText =
      (await readUserPromptFromAgent(paseo, agent.id)) ??
      (agentTitle && !isPlaceholderTitle(agentTitle) ? agentTitle : null);
    if (!promptText) {
      return;
    }

    const provisional = deriveProvisionalTitle(promptText);
    const currentTitle = workspace.title?.trim() || null;
    // Only auto-name untitled workspaces: no title, the raw first-line prompt, or a placeholder
    // echo such as a slash command or handoff block. Leave rename triggers to their own path.
    const untitled =
      !currentTitle ||
      currentTitle === provisional ||
      (isPlaceholderTitle(currentTitle) && !parseRenameTrigger(currentTitle).matched);
    if (!untitled) {
      return;
    }

    void runAndApplyTitle({
      paseo,
      workspaceId,
      cwd,
      sourceText: promptText,
      placeholderTitle: currentTitle,
    }).catch((error) => {
      console.error("[paseo-custom-title] agent.turn.after error:", error);
    });
  });

  server.handle(retitleWorkspaceRpc, async (input, { paseo }) => {
    void ensureWorkspaceWatcher(paseo);
    return retitleWorkspaceById({
      paseo,
      workspaceId: input.workspaceId,
      agentId: input.agentId ?? null,
      hint: input.hint ?? null,
    });
  });

  server.handle(modelStatusRpc, async (input, { paseo }) => {
    void ensureWorkspaceWatcher(paseo);
    try {
      const resolved = await resolveMetadataModels(paseo, input.cwd);
      return {
        mode: resolved.mode,
        candidates: resolved.candidates.map((c) => ({
          provider: c.provider,
          model: c.model,
          thinkingOptionId: c.thinkingOptionId ?? null,
        })),
        error: null,
      };
    } catch (error) {
      return {
        mode: "automatic" as const,
        candidates: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  return async () => {
    disposed = true;
    subscribers.clear();
    inFlightWorkspaces.clear();
    knownWorkspaceIds.clear();
    lastNonTriggerTitle.clear();
    handledRequestNonces.clear();
    await releaseWorkspaceWatcher?.().catch(() => {});
  };
}
