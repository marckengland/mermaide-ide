export interface ExtensionAvailability { readonly id: string; readonly available: boolean; readonly version?: string; readonly reason?: "policy_blocked" | "platform_variants_require_review" | "dependencies_require_review" | "invalid_dependency_metadata" | "unverified_namespace" | "unavailable" }
type Request = (url: string) => Promise<unknown>;
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
/** Match the existing recommended-extension policy: verified namespace and exact identity. */
export async function checkExtension(id: string, get: Request, mayRequest: () => boolean = () => true): Promise<ExtensionAvailability> {
  if (!/^[a-z0-9][a-z0-9-]*[.][a-z0-9][a-z0-9-]*$/i.test(id)) return { id, available: false };
  const [namespace, name] = id.toLowerCase().split(".");
  try {
    if (!mayRequest()) return { id, available: false, reason: "policy_blocked" };
    const publisher = await get(`https://open-vsx.org/api/${namespace}`);
    if (!object(publisher) || publisher.verified !== true) return { id, available: false, reason: "unverified_namespace" };
    if (!mayRequest()) return { id, available: false, reason: "policy_blocked" };
    const entry = await get(`https://open-vsx.org/api/${namespace}/${name}`);
    if (!object(entry) || entry.namespace !== namespace || entry.name !== name || typeof entry.version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?$/i.test(entry.version)) return { id, available: false };
    // Open VSX omits these lists for extensions without dependencies. Any declared closure
    // needs manual review: the public native install command cannot suppress its expansion.
    for (const [field, value] of Object.entries(entry)) {
      if (["dependencies", "bundledextensions", "extensiondependencies", "extensionpack"].includes(field.toLowerCase())) {
        if (!Array.isArray(value)) return { id, available: false, reason: "invalid_dependency_metadata" };
        if (value.length) return { id, available: false, reason: "dependencies_require_review" };
      }
      if (["hasdependencies", "hasextensiondependencies", "hasextensionpack", "hasbundledextensions"].includes(field.toLowerCase()) && value !== false) return { id, available: false, reason: "invalid_dependency_metadata" };
    }
    // Field shapes are recorded against Open VSX 39abcf8af7c612d062ed563c9431de9fd1cef3d5.
    // Native gallery selection may choose a different platform artifact than this lookup.
    const downloads = entry.downloads;
    const variants = entry.allTargetPlatformVersions;
    const onlyUniversalVariants = variants === undefined || Array.isArray(variants) && variants.length > 0 && variants.every((group) => object(group) && typeof group.version === "string" && Array.isArray(group.targetPlatforms) && group.targetPlatforms.length > 0 && group.targetPlatforms.every((target: unknown) => object(target) && target.targetPlatform === "universal"));
    if (entry.targetPlatform !== "universal" || !object(downloads) || Object.keys(downloads).length !== 1 || typeof downloads.universal !== "string" || downloads.universal.length === 0 || !onlyUniversalVariants) return { id, available: false, reason: "platform_variants_require_review" };
    return { id, available: true, version: entry.version };
  } catch { return { id, available: false, reason: "unavailable" }; }
}
