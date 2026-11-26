import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const RETITLE_REQUEST_META_KEY = "paseo-custom-title.retitleRequest";
export const RETITLE_TRIGGER_KEYWORD = "/ai";

export const retitleWorkspaceRpc = defineRpc({
  name: "custom-title.retitle",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1).optional(),
    hint: z.string().optional(),
  }),
  output: z.object({
    title: z.string().nullable(),
    provider: z.string().nullable(),
    error: z.string().nullable(),
  }),
});

export const modelStatusRpc = defineRpc({
  name: "custom-title.model-status",
  input: z.object({
    cwd: z.string().optional(),
  }),
  output: z.object({
    mode: z.enum(["manual", "automatic"]),
    candidates: z.array(
      z.object({
        provider: z.string(),
        model: z.string(),
        thinkingOptionId: z.string().nullable(),
      }),
    ),
    error: z.string().nullable(),
  }),
});

export const workspaceWatchEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("snapshot"),
    workspaceIds: z.array(z.string()),
    inFlightIds: z.array(z.string()),
  }),
  z.object({
    type: z.literal("upsert"),
    workspaceId: z.string(),
  }),
  z.object({
    type: z.literal("remove"),
    workspaceId: z.string(),
  }),
  z.object({
    type: z.literal("status"),
    workspaceId: z.string(),
    inFlight: z.boolean(),
  }),
]);

export type WorkspaceWatchEvent = z.output<typeof workspaceWatchEventSchema>;

export const workspaceWatchSub = defineSubscription({
  name: "custom-title.watch-workspaces",
  input: z.object({}),
  event: workspaceWatchEventSchema,
});
