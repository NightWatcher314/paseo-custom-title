import type { PluginClientContext } from "@getpaseo/plugin/client";
import { CustomTitleSettings } from "./client/settings-screen";
import { retitleWorkspaceRpc, workspaceWatchSub } from "./shared/contracts";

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

  // Keep a lightweight watch subscription so the server-side workspace watcher starts
  // immediately on client load (enabling `/ai` rename triggers and metadata soft-links).
  const watchHandle = client.subscribe(workspaceWatchSub, {}, () => {});

  return () => {
    watchHandle();
  };
}
