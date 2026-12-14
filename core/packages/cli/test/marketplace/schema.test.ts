import { expect, it } from "vitest";
import { PackageCapabilities } from "@mermaide/protocol";
it("preserves the published package capability string bounds in the review contract", () => {
 const caps = { fs: { read: ["${workspace}/" + "a".repeat(700)] }, shell: ["a".repeat(1500)], network: ["a".repeat(500)], secrets: ["a".repeat(500)] };
 expect(PackageCapabilities.parse(caps)).toEqual(caps);
});
