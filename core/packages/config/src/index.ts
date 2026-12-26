export * from "./agents-md.ts";
export * from "./aliases.ts";
export * from "./compile.ts";
export * from "./custom-agents.ts";
export * from "./custom-commands.ts";
export * from "./pearl-bundle.ts";
export * from "./pearl-namespaces.ts";
export * from "./pearl-registry.ts";
export * from "./connectors.ts";
export * from "./external-connectors.ts";
export * from "./skill-compat.ts";
export * from "./skill-registry.ts";
export * from "./diff3.ts";
export * from "./kiro.ts";
export * from "./lock.ts";
export * from "./mermaide.ts";
export * from "./migrations/index.ts";
export * from "./model.ts";
export * from "./modes.ts";
export * from "./service.ts";
export * from "./safety-scanner.ts";
export { reviewedFileMode } from "./safety-files.ts";
export * from "./safety.ts";
export * from "./reviewed-transactions.ts";
export * from "./osv.ts";
export { checkText, schemaIssues, splitFrontMatter, type Checked, type Issue } from "./validate.ts";
export * from "./view.ts";

import { AgentsMdConnector } from "./agents-md.ts";
import { KiroConnector } from "./kiro.ts";
import { remainingConnectors } from "./external-connectors.ts";
import type { Connector } from "./model.ts";

/** The connectors the Core ships (task 4.2; the rest are task 10.5). */
export const builtInConnectors = (): Connector[] => [new KiroConnector(), new AgentsMdConnector(), ...remainingConnectors()];
