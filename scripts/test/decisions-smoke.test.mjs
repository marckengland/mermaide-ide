import assert from "node:assert/strict";
import test from "node:test";
import { withRestores } from "../../build/scripts/decisions-smoke.mjs";

test("packaged Decisions attempts each independent restore and retains all errors in order", async () => {
  const primary = new Error("fixture failed"), first = new Error("point restore failed"), second = new Error("routing restore failed");
  const attempts = [];
  await assert.rejects(withRestores(async () => { throw primary; }, [
    () => { attempts.push("point"); throw first; },
    async () => { attempts.push("routing"); throw second; },
    () => attempts.push("roles"),
  ]), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [primary, first, second]);
    return true;
  });
  assert.deepEqual(attempts, ["point", "routing", "roles"]);
});
