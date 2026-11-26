import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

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
