/** Advisory classifications have no path that can authorize a tool. */
export function restrictPermission(baseline: "allow" | "ask" | "deny", advice: unknown): "allow" | "ask" | "deny" {
  if (baseline === "deny" || baseline === "ask") return baseline;
  return advice === "risky" || advice === "caution" || advice === true ? "ask" : "allow";
}

export function restrictGoal(proposal: unknown, verificationPassed: boolean): boolean {
  return proposal === true && verificationPassed;
}
