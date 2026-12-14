// Internal embedding entry. Public SDK compatibility is tracked separately in task 20.3.
export { PluginRuntime, type PluginRuntimeOptions, type PluginReview } from "./runtime.ts";
export { createPluginBroker, type PluginBrokerOptions } from "./broker.ts";
export { PluginCapabilities, capabilityDiff, type PluginRoots } from "./capabilities.ts";
export type { PluginBroker, PluginOperation } from "./host.ts";
export { Sandbox } from "@mermaide/sandbox";
