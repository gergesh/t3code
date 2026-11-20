import { rankModelPickerSearch } from "@t3tools/client-runtime/model-search";
import type { ModelOption, ProviderGroup } from "../../lib/modelOptions";
import type { AgentRole, ModelSelection, ProviderInstanceId } from "@t3tools/contracts";

export function modelFavoriteKey(provider: ProviderInstanceId, model: string): string {
  return `${provider}:${model}`;
}

export function isCatalogModelVisible(model: ModelOption): boolean {
  return !model.isRetired || model.isUnavailable === true;
}

export function searchCatalogModels(
  groups: ReadonlyArray<ProviderGroup>,
  query: string,
  favoriteKeys: ReadonlySet<string>,
) {
  return rankModelPickerSearch(
    groups.flatMap((group) => group.models),
    query,
    (option) => ({
      driverKind: option.providerDriver,
      providerDisplayName: option.providerLabel,
      name: option.label,
      slug: option.selection.model,
      shortName: option.shortName ?? "",
      subProvider: option.subtitle,
      isFavorite: favoriteKeys.has(option.key),
    }),
  ).filter(isCatalogModelVisible);
}

export function favoriteCatalogModels(
  providerGroups: ReadonlyArray<ProviderGroup>,
  favoriteKeys: ReadonlySet<string>,
): ReadonlyArray<ModelOption> {
  if (favoriteKeys.size === 0) {
    return [];
  }
  return providerGroups.flatMap((group) =>
    group.models.filter(
      (model) =>
        favoriteKeys.has(model.key) &&
        isCatalogModelVisible(model) &&
        !group.subProviders?.some(
          (subProvider) =>
            subProvider.name === model.subtitle && subProvider.unavailableReason !== undefined,
        ),
    ),
  );
}

export function pendingModelAfterPress(input: {
  readonly pressed: ModelOption;
  readonly pressedIsApplied: boolean;
  readonly restoreSelection?: (selection: ModelSelection) => ModelSelection;
}): ModelOption | null {
  if (input.pressedIsApplied) {
    return null;
  }
  return input.restoreSelection
    ? { ...input.pressed, selection: input.restoreSelection(input.pressed.selection) }
    : input.pressed;
}

export function canCommitPendingModel(
  pending: ModelOption,
  groups: ReadonlyArray<ProviderGroup>,
): boolean {
  return groups.some((group) =>
    group.models.some(
      (model) => model.key === pending.key && !model.isUnavailable && !model.isHidden,
    ),
  );
}

export function providerSectionIsCollapsed(input: {
  readonly defaultExpanded: boolean;
  readonly hasExpansionOverride: boolean;
}): boolean {
  return input.defaultExpanded ? input.hasExpansionOverride : !input.hasExpansionOverride;
}

/**
 * The model a role names, when the picker offers it. `provider` matches an instance id first,
 * then a driver kind, so `provider: codex` still finds a renamed Codex instance.
 */
export function agentRoleModelOption(
  role: Pick<AgentRole, "provider" | "model">,
  modelOptions: ReadonlyArray<ModelOption>,
): ModelOption | null {
  if (role.model === undefined) return null;
  const candidates = modelOptions.filter(
    (option) => option.selection.model === role.model && option.isUnavailable !== true,
  );
  const provider = role.provider;
  if (provider === undefined) return candidates[0] ?? null;
  return (
    candidates.find((option) => option.selection.instanceId === provider) ??
    candidates.find((option) => option.providerDriver === provider) ??
    null
  );
}
