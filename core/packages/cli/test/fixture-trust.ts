import { createClient, SkillInventory, SkillUpdatePlan } from "@mermaide/protocol";

/** Exercise the same review API as the IDE; test mode never bypasses production admission. */
export async function approveFixtureTrust(baseUrl: string, token: string): Promise<void> {
  const client = createClient({ baseUrl, token });
  const inventory = await client.call("listSkills", {});
  if (!inventory.ok) throw new Error(inventory.error.message);
  if (SkillInventory.parse(inventory.value).workspaceTrusted) return;
  const prepared = await client.call("prepareSkillUpdate", { body: { operation: "review", reviewId: "workspace-trust" } });
  if (!prepared.ok) throw new Error(prepared.error.message);
  const plan = SkillUpdatePlan.parse(prepared.value);
  if (plan.findings.some((finding) => finding.severity === "block")) throw new Error("The fixture requires explicit review of blocked configuration findings.");
  const applied = await client.call("applySkillUpdate", { params: { id: plan.id }, body: { approvalHash: plan.approvalHash, reviewed: true } });
  if (!applied.ok) throw new Error(applied.error.message);
}
