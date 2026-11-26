import type {
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import { CustomTitleSettings } from "./client/settings-screen";
import { retitleWorkspaceRpc, workspaceWatchSub } from "./shared/contracts";

const HEADER_BUTTON_ID = "retitle-workspace";

export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({
    id: "custom-title",
    title: "Custom Title",
    icon: "Sparkles",
    Component: CustomTitleSettings,
  });

  client.addSlashCommand({
    name: "retitle",
    description: "Regenerate the current workspace title using your custom prompt",
    argumentHint: "[optional hint]",
    context: "agent",
    async onSubmit({ args, workspace, agent, rpc }) {
      const result = await rpc(retitleWorkspaceRpc, {
        workspaceId: workspace.id,
        agentId: agent.id,
        ...(args.trim() ? { hint: args.trim() } : {}),
      });
      if (result.error) {
        throw new Error(result.error);
      }
    },
  });

  client.addCommandCenterItem({
    id: "retitle-workspace",
    title: "Regenerate custom workspace title",
    icon: "Sparkles",
    keywords: ["title", "rename", "retitle", "标题", "中文标题"],
    context: "workspace",
    async onSelect({ workspace, rpc }) {
      const result = await rpc(retitleWorkspaceRpc, {
        workspaceId: workspace.id,
      });
      if (result.error) {
        throw new Error(result.error);
      }
    },
  });

  client.addCommandCenterItem({
    id: "open-custom-title-settings",
    title: "Custom Title settings",
    icon: "Settings",
    keywords: ["title", "prompt", "metadata", "标题", "提示词"],
    context: "global",
    onSelect({ openSettings }) {
      openSettings("custom-title");
    },
  });

  const headerButtons = new Map<string, PluginButtonRegistration>();
  const inFlightIds = new Set<string>();

  function updateButtonState(workspaceId: string): void {
    const registration = headerButtons.get(workspaceId);
    if (!registration) {
      return;
    }
    const busy = inFlightIds.has(workspaceId);
    registration.update({
      title: busy ? "Generating custom title..." : "Regenerate custom title",
      disabled: busy,
    });
  }

  function ensureHeaderButton(workspaceId: string): void {
    if (headerButtons.has(workspaceId)) {
      updateButtonState(workspaceId);
      return;
    }
    const busy = inFlightIds.has(workspaceId);
    const registration = client.addHeaderButton({
      id: HEADER_BUTTON_ID,
      workspaceId,
      button: {
        title: busy ? "Generating custom title..." : "Regenerate custom title",
        icon: "Sparkles",
        disabled: busy,
        behavior: {
          kind: "action",
          async onPress() {
            if (inFlightIds.has(workspaceId)) {
              return;
            }
            inFlightIds.add(workspaceId);
            updateButtonState(workspaceId);
            try {
              const result = await client.rpc(retitleWorkspaceRpc, { workspaceId });
              if (result.error) {
                throw new Error(result.error);
              }
            } finally {
              inFlightIds.delete(workspaceId);
              updateButtonState(workspaceId);
            }
          },
        },
      },
    });
    headerButtons.set(workspaceId, registration);
  }

  function removeHeaderButton(workspaceId: string): void {
    const registration = headerButtons.get(workspaceId);
    if (registration) {
      registration.remove();
      headerButtons.delete(workspaceId);
    }
    inFlightIds.delete(workspaceId);
  }

  const watchHandle = client.subscribe(workspaceWatchSub, {}, (event) => {
    if (event.type === "snapshot") {
      inFlightIds.clear();
      for (const id of event.inFlightIds) {
        inFlightIds.add(id);
      }
      const nextSet = new Set(event.workspaceIds);
      for (const existingId of [...headerButtons.keys()]) {
        if (!nextSet.has(existingId)) {
          removeHeaderButton(existingId);
        }
      }
      for (const id of event.workspaceIds) {
        ensureHeaderButton(id);
      }
      return;
    }

    if (event.type === "upsert") {
      ensureHeaderButton(event.workspaceId);
      return;
    }

    if (event.type === "remove") {
      removeHeaderButton(event.workspaceId);
      return;
    }

    if (event.type === "status") {
      if (event.inFlight) {
        inFlightIds.add(event.workspaceId);
      } else {
        inFlightIds.delete(event.workspaceId);
      }
      updateButtonState(event.workspaceId);
    }
  });

  return () => {
    watchHandle();
    for (const registration of headerButtons.values()) {
      registration.remove();
    }
    headerButtons.clear();
    inFlightIds.clear();
  };
}
