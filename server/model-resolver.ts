import type { PluginHandlerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];

export interface ResolvedModelCandidate {
  provider: string;
  model: string;
  thinkingOptionId?: string;
}

export interface MetadataModelResolution {
  mode: "manual" | "automatic";
  candidates: ResolvedModelCandidate[];
}

export interface ProviderModelLike {
  id: string;
  label?: string;
  isDefault?: boolean;
  defaultThinkingOptionId?: string;
  thinkingOptions?: ReadonlyArray<{ id: string }>;
}

export interface ProviderEntryLike {
  provider: string;
  enabled: boolean;
  models?: readonly ProviderModelLike[];
}

export interface ConfiguredMetadataProviderLike {
  provider: string;
  model?: string;
  thinkingOptionId?: string;
}

const DEFAULT_AUTOMATIC_SUBSTRINGS: ReadonlyArray<{
  substring: string;
  thinkingOptionId?: string;
}> = [
  { substring: "haiku" },
  { substring: "gpt-5.4-mini", thinkingOptionId: "low" },
  { substring: "minimax-m3" },
  { substring: "nemotron-3-super" },
];

function selectDefaultModel(models: readonly ProviderModelLike[] | undefined): ProviderModelLike | null {
  if (!models || models.length === 0) {
    return null;
  }
  return models.find((m) => m.isDefault) ?? models[0] ?? null;
}

function resolveThinking(
  model: ProviderModelLike | null | undefined,
  preferred?: string,
): string | undefined {
  if (!preferred) {
    return model?.defaultThinkingOptionId;
  }
  if (!model?.thinkingOptions) {
    return preferred;
  }
  return model.thinkingOptions.some((opt) => opt.id === preferred)
    ? preferred
    : model.defaultThinkingOptionId;
}

function dedupeCandidates(candidates: readonly ResolvedModelCandidate[]): ResolvedModelCandidate[] {
  const seen = new Set<string>();
  const out: ResolvedModelCandidate[] = [];
  for (const item of candidates) {
    const key = `${item.provider}\0${item.model}\0${item.thinkingOptionId ?? ""}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function resolveMetadataCandidatesFromData(options: {
  configuredProviders: readonly ConfiguredMetadataProviderLike[];
  providerEntries: readonly ProviderEntryLike[];
}): MetadataModelResolution {
  const enabledEntries = options.providerEntries.filter((entry) => entry.enabled);
  const byProvider = new Map(enabledEntries.map((entry) => [entry.provider, entry]));

  if (options.configuredProviders.length > 0) {
    const manual: ResolvedModelCandidate[] = [];
    for (const configured of options.configuredProviders) {
      const providerId = configured.provider?.trim();
      if (!providerId) {
        continue;
      }
      const entry = byProvider.get(providerId);
      const explicitModel = configured.model?.trim();
      if (explicitModel) {
        const matchedModel = entry?.models?.find((m) => m.id === explicitModel);
        const thinkingOptionId = resolveThinking(matchedModel, configured.thinkingOptionId?.trim());
        manual.push({
          provider: providerId,
          model: explicitModel,
          ...(thinkingOptionId ? { thinkingOptionId } : {}),
        });
        continue;
      }
      const defaultModel = selectDefaultModel(entry?.models);
      if (defaultModel) {
        const thinkingOptionId = resolveThinking(defaultModel, configured.thinkingOptionId?.trim());
        manual.push({
          provider: providerId,
          model: defaultModel.id,
          ...(thinkingOptionId ? { thinkingOptionId } : {}),
        });
      }
    }
    return { mode: "manual", candidates: dedupeCandidates(manual) };
  }

  const automatic: ResolvedModelCandidate[] = [];
  const entriesWithModels = enabledEntries.filter((e) => (e.models?.length ?? 0) > 0);

  for (const target of DEFAULT_AUTOMATIC_SUBSTRINGS) {
    const needle = target.substring.toLowerCase();
    for (const entry of entriesWithModels) {
      const matched = entry.models?.find(
        (m) =>
          m.id.toLowerCase().includes(needle) ||
          (typeof m.label === "string" && m.label.toLowerCase().includes(needle)),
      );
      if (matched) {
        const thinkingOptionId = resolveThinking(matched, target.thinkingOptionId);
        automatic.push({
          provider: entry.provider,
          model: matched.id,
          ...(thinkingOptionId ? { thinkingOptionId } : {}),
        });
        break;
      }
    }
  }

  // Fallback to first enabled provider's default model if no built-in fast model matched
  if (automatic.length === 0) {
    for (const entry of entriesWithModels) {
      const defaultModel = selectDefaultModel(entry.models);
      if (defaultModel) {
        automatic.push({
          provider: entry.provider,
          model: defaultModel.id,
          ...(defaultModel.defaultThinkingOptionId
            ? { thinkingOptionId: defaultModel.defaultThinkingOptionId }
            : {}),
        });
        break;
      }
    }
  }

  return { mode: "automatic", candidates: dedupeCandidates(automatic) };
}

export async function resolveMetadataModels(
  paseo: PaseoApi,
  cwd?: string,
): Promise<MetadataModelResolution> {
  const [{ config }, snapshotResult] = await Promise.all([
    paseo.config.get(),
    paseo.providers.snapshot(cwd ? { cwd } : undefined).catch(async () => {
      return paseo.providers.waitForReady({ timeoutMs: 10_000, ...(cwd ? { cwd } : {}) });
    }),
  ]);

  const configuredProviders = config.metadataGeneration?.providers ?? [];
  const providerEntries: ProviderEntryLike[] = (snapshotResult.entries ?? []).map((entry) => ({
    provider: entry.provider,
    enabled: entry.enabled,
    models: entry.models?.map((m) => ({
      id: m.id,
      label: m.label,
      isDefault: m.isDefault,
      defaultThinkingOptionId: m.defaultThinkingOptionId,
      thinkingOptions: m.thinkingOptions,
    })),
  }));

  return resolveMetadataCandidatesFromData({
    configuredProviders,
    providerEntries,
  });
}
