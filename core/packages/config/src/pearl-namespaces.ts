export interface PearlNamespace { readonly name: string; readonly servers: readonly string[] }
const overlaps = (first: string, second: string): boolean => first === second || first.startsWith(`${second}.`) || second.startsWith(`${first}.`);

/** Dotted policy targets must not transfer one owner's wildcard allowance to another owner. */
export function pearlNamespaceConflict(selected: PearlNamespace, peers: readonly PearlNamespace[], nativeNames: readonly string[]): string | undefined {
  if (!selected.servers.length) return undefined;
  const capability = `pearl.${selected.name}`;
  const native = nativeNames.find(name => overlaps(capability, name));
  if (native) return `Pearl MCP namespace ${capability} overlaps native MCP server ${native}. Rename the conflicting server before activation.`;
  const peer = peers.find(peer => peer.name !== selected.name && peer.servers.length > 0 && overlaps(capability, `pearl.${peer.name}`));
  if (peer) return `Pearl MCP namespace ${capability} overlaps bundle pearl.${peer.name}. Rename or disable one bundle before activation. Guidance remains readable.`;
  for (let index = 0; index < selected.servers.length; index++) {
    const first = selected.servers[index]!;
    const other = selected.servers.slice(index + 1).find(name => overlaps(first, name));
    if (other) return `Ambiguous Pearl MCP server namespaces ${first} and ${other}. Rename or disable one server before activation.`;
  }
  return undefined;
}
