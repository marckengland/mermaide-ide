import type { Catalog } from "@mermaide/catalog";
import { BuiltinDecisionBackend, type DecisionContext, type ModelClient } from "@mermaide/engine";
import { FallbackModelClient, type ModelClientFactory } from "@mermaide/providers";

function local(catalog: Catalog, id: string): boolean {
  const provider = catalog.provider(id.slice(0, id.indexOf("/")));
  return catalog.model(id)?.local === true || provider?.local === true || provider?.sdk === "ollama" || provider?.sdk === "lmstudio";
}

/** Resolve the auxiliary chain independently of the Router to avoid recursive decisions. */
export function createDecisionBackend(options: {
  readonly catalog: () => Catalog;
  readonly chain: () => readonly string[];
  readonly localOnly: () => boolean;
  readonly factory: ModelClientFactory;
}): (context: DecisionContext) => BuiltinDecisionBackend {
  return context => {
    const catalog = options.catalog(), localOnly = context.localOnly || options.localOnly();
    const chain = options.chain().filter(id => !localOnly || local(catalog, id));
    const identity = JSON.stringify({ version: 1, chain: chain.map(id => ({ id, model: catalog.model(id), provider: catalog.provider(id.slice(0, id.indexOf("/"))) })) });
    return new BuiltinDecisionBackend({ identity, local: chain.every(id => local(catalog, id)), open: async signal => {
      const usable: { id: string; client: ModelClient }[] = [];
      for (const id of chain) {
        signal.throwIfAborted();
        const result = await options.factory.client(id);
        signal.throwIfAborted();
        if (result.ok) usable.push({ id, client: result.value });
      }
      if (!usable.length) throw new Error("No usable model is configured for decision calls");
      let selected = usable[0]!.id;
      const client = new FallbackModelClient(usable, decision => { selected = decision.to; });
      return { client, model: () => selected };
    } });
  };
}
