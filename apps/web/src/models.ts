import type { CatalogModel, ModelList } from "@ca/contracts";

/** A run without a model predates per-run models and used the deployment default. */
export function modelLabel(models: ModelList | undefined, id: string | null): string {
  const effective = id ?? models?.configuredDefault;
  return models?.items.find((model) => model.id === effective)?.label ?? effective ?? "Default model";
}

export function formatPrice(usdPerMTok: number): string {
  return `$${usdPerMTok.toFixed(usdPerMTok < 0.1 ? 3 : 2)}`;
}

export function priceHint(model: CatalogModel): string {
  return `${formatPrice(model.inputPerMTok)} in, ${formatPrice(model.outputPerMTok)} out`;
}
