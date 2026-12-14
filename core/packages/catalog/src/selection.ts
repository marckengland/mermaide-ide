import type { Catalog } from "./catalog.ts";

/**
 * Whether a session may use this model and reasoning effort (R2.10). The model must be in the
 * catalog, and an effort must be one the catalog lists for it (`capabilities.reasoning`). With
 * no model (the default role's chain), an effort applies to the models that support it and is
 * ignored by the rest. With `images`, the model must be able to read them. Returns why the
 * choice is refused, or null. Credentials are checked
 * when the model is called, not here.
 */
export function checkModelSelection(catalog: Catalog, selection: { readonly model: string | null; readonly effort: string | null; readonly images?: boolean }): string | null {
  if (selection.model === null) return null;
  const entry = catalog.model(selection.model);
  if (!entry) return `model: ${selection.model} isn't in the model catalog`;
  // Only a model the catalog says can't see images is refused; "unknown" gets the benefit of the doubt.
  if (selection.images && entry.capabilities?.vision === false) return `images: ${selection.model} can't read images. Pick a model that can, or remove the images.`;
  const levels: readonly string[] = entry.capabilities?.reasoning ?? [];
  if (selection.effort !== null && !levels.includes(selection.effort)) {
    return `effort: ${selection.model} ${levels.length > 0 ? `supports ${levels.join(", ")}` : "has no reasoning effort setting"}, not ${selection.effort}`;
  }
  return null;
}
