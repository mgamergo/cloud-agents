import type { CatalogModel } from "@ca/contracts";

export function toggleModelSelection(selected: string[], id: string, max = 4): string[] {
  if (selected.includes(id)) return selected.filter((model) => model !== id);
  if (selected.length >= max) return selected;
  return [...selected, id];
}

export function modelById(models: readonly CatalogModel[] | undefined, id: string | null | undefined) {
  if (!models) return undefined;
  if (id) return models.find((model) => model.id === id);
  return models.find((model) => model.isDefault) ?? models[0];
}
