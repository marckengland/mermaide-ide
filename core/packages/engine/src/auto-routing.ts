export interface AutoRoutingEstimate {
  readonly cost: number | null;
  readonly coldCost: number | null;
  readonly success: number;
  readonly cliff: boolean;
  readonly contextFits?: boolean;
}
export interface AutoRoutingCandidate extends AutoRoutingEstimate { readonly model: string }

/** Compare one request's expected cost per success, including the cold cost of switching. */
export function chooseExpectedModel(current: string, candidates: readonly AutoRoutingCandidate[], cacheAware: boolean): { model: string; reason: string } {
  const before = candidates.find(candidate => candidate.model === current);
  if (!before) return { model: current, reason: "role-first" };
  const cost = (candidate: AutoRoutingCandidate) => candidate.model === current && cacheAware ? candidate.cost : candidate.coldCost;
  const eligible = candidates.filter(candidate => {
    const amount = cost(candidate);
    return candidate.contextFits !== false && amount !== null && Number.isFinite(amount) && amount >= 0 && Number.isFinite(candidate.success) && candidate.success > 0 && candidate.success <= 1;
  });
  const withoutCliff = eligible.filter(candidate => !candidate.cliff);
  if (!before.cliff && before.contextFits !== false && (cost(before) === null || !eligible.includes(before))) return { model: current, reason: "role-first" };
  const pool = before.cliff && withoutCliff.length ? withoutCliff : eligible;
  let chosen = pool.find(candidate => candidate.model === current) ?? pool[0];
  for (const candidate of pool) if (!chosen || cost(candidate)! / candidate.success < cost(chosen)! / chosen.success) chosen = candidate;
  if (!chosen) return { model: current, reason: "role-first" };
  if (before.contextFits === false && chosen.contextFits !== false) return { model: chosen.model, reason: "context-avoid" };
  if (before.cliff && !chosen.cliff) return { model: chosen.model, reason: "cliff-avoid" };
  const keepsWarm = chosen.model === current && cacheAware && before.cost !== null && before.coldCost !== null && before.cost < before.coldCost && pool.some(candidate => candidate.model !== current && candidate.coldCost !== null && candidate.coldCost / candidate.success < before.coldCost! / before.success);
  return { model: chosen.model, reason: keepsWarm ? "cache-keep" : "cheapest-expected" };
}
