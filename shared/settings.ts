import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const DEFAULT_TITLE_INSTRUCTIONS =
  "Write a concise, actionable task title in the same language as the user's prompt (under 15 words or 15 CJK characters). Preserve explicit identifiers such as Issue/PR numbers, file names, or key technical terms.";

export const DEFAULT_MAX_LENGTH = 40;

export const titleSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  promptInstructions: z
    .string()
    .trim()
    .min(1, "Enter custom title instructions")
    .max(2000, "Instructions must be at most 2000 characters")
    .default(DEFAULT_TITLE_INSTRUCTIONS),
  maxLength: z
    .number()
    .int("Max length must be an integer")
    .min(8, "Max length must be at least 8 characters")
    .max(80, "Max length must be at most 80 characters")
    .default(DEFAULT_MAX_LENGTH),
  respectRepoPaseoJson: z.boolean().default(true),
  autoNameEmptyWorkspace: z.boolean().default(true),
  retitleFocusRecent: z.boolean().default(true),
});

export type TitleSettingsValues = z.output<typeof titleSettingsSchema>;

export const titleSettings = defineSettings({
  id: "title-generation",
  scope: "host",
  version: 1,
  schema: titleSettingsSchema,
});

export function defaultTitleSettings(): TitleSettingsValues {
  return titleSettingsSchema.parse({});
}
