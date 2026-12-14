import test from "node:test";
import assert from "node:assert/strict";

test("staging retains complementary JS and native notices for one component without accepting conflicts", async () => {
  const { mergeNativeNoticeEntries } = await import("../../build/scripts/native-licenses.mjs");
  const base = { identity: "watcher@2.6.0", license: "MIT", documents: [{ name: "LICENSE", text: "Original MIT terms" }] };
  const native = { ...base, documents: [...base.documents, { name: "source copyright", text: "Original source attribution" }] };
  assert.deepEqual(mergeNativeNoticeEntries([base, native]), [native]);
  assert.deepEqual(base.documents, [{ name: "LICENSE", text: "Original MIT terms" }]);
  assert.throws(() => mergeNativeNoticeEntries([base, { ...base, license: "ISC" }]), /conflicting/i);
  assert.throws(() => mergeNativeNoticeEntries([base, { ...base, documents: [{ name: "LICENSE", text: "Different terms" }] }]), /conflicting/i);
});
