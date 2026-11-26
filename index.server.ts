import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { modelStatusRpc, retitleWorkspaceRpc } from "./shared/contracts";
import { defaultTitleSettings, titleSettings, type TitleSettingsValues } from "./shared/settings";
import { resolveMetadataModels } from "./server/model-resolver";
import {
  buildSourceText,
  deriveProvisionalTitle,
  hasRepoTitleInstructions,
  ZERO_WIDTH_GUARD,
} from "./server/prompt";
import { generateCustomTitle, INTERNAL_META_KEY } from "./server/title-generator";

type PaseoApi = PluginHandlerContext["paseo"];

const PENDING_META_KEY = "paseo-custom-title.pending";
const GENERATED_AT_META_KEY = "paseo-custom-title.generatedAt";

interface PendingTitlePayload {
  sourceText: string;
  placeholderTitle: string | null;
  cwd: string;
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

async function readUserPromptFromAgent(paseo: PaseoApi, agentId: string): Promise<string | null> {
  try {
    const timeline = await paseo.agents.ref(agentId).timeline.refetch({
      direction: "tail",
      limit: 25,
      wholeTurns: true,
    });
    const promptMessages: string[] = [];
    for (const entry of timeline.entries ?? []) {
      const item = entry.item as
        | { type?: string; text?: string; agentMessage?: { text?: string } }
        | undefined;
      if (!item) {
        continue;
      }
      if (item.type === "user_message" && typeof item.text === "string" && item.text.trim()) {
        promptMessages.push(item.text.trim());
      } else if (
        item.type === "tool_call" &&
        typeof item.agentMessage?.text === "string" &&
        item.agentMessage.text.trim()
      ) {
        promptMessages.push(item.agentMessage.text.trim());
      }
    }
    if (promptMessages.length === 0) {
      return null;
    }
    return promptMessages.slice(0, 3).join("\n\n").slice(0, 3000);
  } catch (error) {
    console.warn("[paseo-custom-title] failed to read agent timeline:", error);
    return null;
  }
}

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(titleSettings);
  const inFlightWorkspaces = new Set<string>();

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
      forceOverwrite = false,
      hint = null,
      clearPending = false,
    } = options;

    if (inFlightWorkspaces.has(workspaceId)) {
      return { title: null, provider: null, error: "Title generation already in progress." };
    }
    inFlightWorkspaces.add(workspaceId);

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
        // Restore readable title if we had appended ZERO_WIDTH_GUARD
        if (placeholderTitle && placeholderTitle.endsWith(ZERO_WIDTH_GUARD)) {
          const current = await wsRef.refresh().catch(() => null);
          if ((current?.title ?? current?.name) === placeholderTitle) {
            const cleanFallback = placeholderTitle.replace(/​/g, "").trim();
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
      inFlightWorkspaces.delete(workspaceId);
    }
  }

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

    const firstPrompt = request.firstAgentContext?.prompt;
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

    const provisional = firstPrompt ? deriveProvisionalTitle(firstPrompt) : null;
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
          sourceText: sourceText.slice(0, 2000),
          placeholderTitle: guardedTitle ?? null,
          cwd: targetCwd,
        },
      },
    };
  });

  server.addHook("workspace.create.after", async ({ workspace }, { paseo }) => {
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

    const promptText =
      (await readUserPromptFromAgent(paseo, agent.id)) ?? agent.title?.trim() ?? null;
    if (!promptText) {
      return;
    }

    const provisional = deriveProvisionalTitle(promptText);
    const currentTitle = workspace.title?.trim() || null;
    // Only auto-name empty/untitled workspaces (title is null, or still equal to raw first-line prompt)
    if (currentTitle && currentTitle !== provisional) {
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
    const wsRef = paseo.workspaces.ref(input.workspaceId);
    const workspace = await wsRef.refresh().catch(() => null);
    if (!workspace) {
      return { title: null, provider: null, error: "Workspace not found." };
    }

    const cwd = workspace.workspaceDirectory;
    if (!cwd) {
      return { title: null, provider: null, error: "Workspace directory is unavailable." };
    }

    let sourceText: string | null = null;
    if (input.agentId) {
      sourceText = await readUserPromptFromAgent(paseo, input.agentId);
    }

    if (!sourceText) {
      const agentsResult = await paseo.agents.list().catch(() => null);
      const workspaceAgents = (agentsResult?.entries ?? [])
        .map((entry) => entry.agent)
        .filter((a) => a.workspaceId === input.workspaceId && !a.background);
      for (const candidate of workspaceAgents) {
        const text = await readUserPromptFromAgent(paseo, candidate.id);
        if (text) {
          sourceText = text;
          break;
        }
      }
    }

    if (!sourceText && input.hint?.trim()) {
      sourceText = input.hint.trim();
    } else if (!sourceText && workspace.name?.trim()) {
      sourceText = workspace.name.trim();
    }

    if (!sourceText) {
      return {
        title: null,
        provider: null,
        error: "No conversation message found in this workspace. Pass a hint like: /retitle 修复鉴权",
      };
    }

    return runAndApplyTitle({
      paseo,
      workspaceId: input.workspaceId,
      cwd,
      sourceText,
      forceOverwrite: true,
      hint: input.hint ?? null,
    });
  });

  server.handle(modelStatusRpc, async (input, { paseo }) => {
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

  return () => {
    inFlightWorkspaces.clear();
  };
}
