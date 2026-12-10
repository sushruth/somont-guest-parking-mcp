import { test } from "node:test";
import assert from "node:assert/strict";
import { handleApi } from "../src/web.ts";

function fakeKV() {
  const m = new Map<string, string>();
  const ttl = new Map<string, number | undefined>();
  return {
    m, ttl,
    kv: {
      get: async (k: string, t?: string) => (m.has(k) ? (t === "json" ? JSON.parse(m.get(k)!) : m.get(k)) : null),
      put: async (k: string, v: string, o?: { expirationTtl?: number }) => void (m.set(k, v), ttl.set(k, o?.expirationTtl)),
      delete: async (k: string) => void m.delete(k),
    } as unknown as KVNamespace,
  };
}
const sha = async (s: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))), (b) => b.toString(16).padStart(2, "0")).join("");

test("web sessions: no cookie is 401, old session is renewed, sign out ends it, foreign origin is refused", async () => {
  const { m, ttl, kv } = fakeKV();
  const env = { USERS: kv, SITE_SLUG: "somont", SITE_ORIGIN: "https://somont.parkingattendant.com" } as any;
  m.set("user:u1", JSON.stringify({ userId: "u1", site: "somont", unitKey: "BLD14UNIT20", vehicles: [] }));
  const old = Date.now() - 200 * 86400e3;
  m.set("session:" + (await sha("tok")), JSON.stringify({ userId: "u1", created: old, refreshed: old }));
  const B = "https://parking.example";

  assert.equal((await handleApi(new Request(B + "/api/state"), env)).status, 401);

  const r = await handleApi(new Request(B + "/api/nope", { headers: { Cookie: "pk_session=tok" } }), env);
  assert.equal(r.status, 404, "signed in, unknown route");
  assert.match(r.headers.get("Set-Cookie") || "", /pk_session=tok; Path=\/; Max-Age=34560000; HttpOnly; Secure; SameSite=Strict/);
  const rec = JSON.parse(m.get("session:" + (await sha("tok")))!);
  assert.ok(Date.now() - rec.refreshed < 5000, "session refreshed");
  assert.equal(ttl.get("session:" + (await sha("tok"))), 34560000);

  const again = await handleApi(new Request(B + "/api/nope", { headers: { Cookie: "pk_session=tok" } }), env);
  assert.equal(again.headers.get("Set-Cookie"), null, "no renewal right after one");

  const evil = await handleApi(new Request(B + "/api/logout", { method: "POST", headers: { Cookie: "pk_session=tok", Origin: "https://evil.example" } }), env);
  assert.equal(evil.status, 403);

  const out = await handleApi(new Request(B + "/api/logout", { method: "POST", headers: { Cookie: "pk_session=tok", Origin: B } }), env);
  assert.equal(out.status, 200);
  assert.equal((await handleApi(new Request(B + "/api/nope", { headers: { Cookie: "pk_session=tok" } }), env)).status, 401);
});
