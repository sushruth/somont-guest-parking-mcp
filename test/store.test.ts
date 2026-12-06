import { test } from "node:test";
import assert from "node:assert/strict";
import { UserStore, type UserRecord } from "../src/store.ts";

function fakeKV() {
  const m = new Map<string, string>();
  return {
    m,
    kv: {
      get: async (k: string, t?: string) => (m.has(k) ? (t === "json" ? JSON.parse(m.get(k)!) : m.get(k)) : null),
      put: async (k: string, v: string) => void m.set(k, v),
      delete: async (k: string) => void m.delete(k),
    } as unknown as KVNamespace,
  };
}

const user = (id: string, email: string, vehicles: UserRecord["vehicles"] = []): UserRecord => ({
  userId: id, site: "somont", locationId: "L", unitKey: "BLD14UNIT20", unitDisplay: "BLD14 UNIT#20", tenantId: "T",
  name: "N", email, phone: "1", passcode: { v: 1, iv: "", ct: "" }, vehicles, createdAt: "", updatedAt: "",
});

test("vehicles are shared by the unit, old per-user vehicles move over once", async () => {
  const { m, kv } = fakeKV();
  const s = new UserStore(kv);
  // Legacy record with its own vehicles.
  m.set("user:a", JSON.stringify(user("a", "a@x", [{ id: "1", nickname: "mustang", plate: "9XUV459" }])));
  m.set("user:b", JSON.stringify(user("b", "b@x")));
  const a = await s.get("a");
  assert.deepEqual(a!.vehicles.map((v) => v.plate), ["9XUV459"]);
  assert.deepEqual(JSON.parse(m.get("user:a")!).vehicles, [], "moved out of the user record");
  // Another resident of the same unit sees it and adds one.
  const b = (await s.get("b"))!;
  assert.deepEqual(b.vehicles.map((v) => v.plate), ["9XUV459"]);
  b.vehicles.push({ id: "2", nickname: "ioniq", plate: "CTB2322" });
  await s.putVehicles(b);
  assert.deepEqual((await s.get("a"))!.vehicles.map((v) => v.plate), ["9XUV459", "CTB2322"]);
  // Profile save does not wipe the unit list; deleting a user keeps it.
  await s.put(user("c", "c@x"));
  await s.delete("a");
  assert.equal((await s.get("c"))!.vehicles.length, 2);
});
