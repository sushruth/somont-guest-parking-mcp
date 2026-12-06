/**
 * Per-resident storage in Workers KV.
 *
 * Key `user:<userId>` holds one JSON record per resident. Saved vehicles are
 * shared by everyone signed in to the same unit: key `unit:<site>:<unitKey>`.
 * The passcode is never stored in
 * plain text: it is sealed with AES-256-GCM using a key derived (HKDF-SHA256)
 * from the ENCRYPTION_KEY Worker secret plus the user id, so each user has a
 * distinct key and a leaked KV dump is useless without the secret.
 */

export interface Vehicle {
  id: string;
  nickname: string;
  plate: string;
  description?: string;
  aliases?: string[];
}

export interface UserRecord {
  userId: string;
  site: string;
  locationId: string;
  unitKey: string; // e.g. BLD14UNIT20
  unitDisplay: string; // e.g. BLD14 UNIT#20
  tenantId: string;
  name: string;
  email: string;
  phone: string;
  passcode: Sealed;
  /** The unit's shared vehicles (stored under the unit key, not in the user record). */
  vehicles: Vehicle[];
  createdAt: string;
  updatedAt: string;
}

export interface Sealed {
  v: 1;
  iv: string; // base64
  ct: string; // base64
}

const enc = new TextEncoder();
const dec = new TextDecoder();

const b64 = (u: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(u)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function userKey(secret: string, userId: string) {
  if (!secret || secret.length < 32) throw new Error("ENCRYPTION_KEY secret is missing or too short");
  const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("somont-parking-mcp/v1"), info: enc.encode("passcode:" + userId) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function seal(secret: string, userId: string, plain: string): Promise<Sealed> {
  const key = await userKey(secret, userId);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(userId) }, key, enc.encode(plain));
  return { v: 1, iv: b64(iv), ct: b64(ct) };
}

export async function unseal(secret: string, userId: string, s: Sealed): Promise<string> {
  const key = await userKey(secret, userId);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64(s.iv), additionalData: enc.encode(userId) },
    key,
    unb64(s.ct),
  );
  return dec.decode(pt);
}

export async function makeUserId(site: string, unitKey: string, email: string) {
  const h = await crypto.subtle.digest("SHA-256", enc.encode(`${site}|${unitKey}|${email.trim().toLowerCase()}`));
  return Array.from(new Uint8Array(h).slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

export class UserStore {
  constructor(private kv: KVNamespace) {}

  private unitKey = (u: Pick<UserRecord, "site" | "unitKey">) => `unit:${u.site}:${u.unitKey}`;

  /** The user record, with the unit's shared vehicles in `vehicles`. */
  async get(userId: string): Promise<UserRecord | null> {
    const u = await this.kv.get<UserRecord>("user:" + userId, "json");
    if (!u) return null;
    const shared = (await this.kv.get<{ vehicles: Vehicle[] }>(this.unitKey(u), "json"))?.vehicles ?? [];
    const own = u.vehicles ?? [];
    u.vehicles = mergeVehicles(shared, own);
    if (own.length) {
      // One-time move of vehicles saved before they were shared by the unit.
      await this.putVehicles(u);
      await this.put(u);
    }
    return u;
  }

  /** Save the user's profile. Vehicles are not touched: use putVehicles. */
  async put(u: UserRecord) {
    u.updatedAt = new Date().toISOString();
    await this.kv.put("user:" + u.userId, JSON.stringify({ ...u, vehicles: [] }));
  }

  /** Save `u.vehicles` as the unit's shared vehicle list. */
  async putVehicles(u: UserRecord) {
    await this.kv.put(this.unitKey(u), JSON.stringify({ vehicles: u.vehicles, updatedAt: new Date().toISOString() }));
  }

  /** Delete the user's profile. The unit's shared vehicles stay. */
  async delete(userId: string) {
    await this.kv.delete("user:" + userId);
  }
}

/** Add vehicles from `extra` whose plate is not already in `base`. */
export function mergeVehicles(base: Vehicle[], extra: Vehicle[]): Vehicle[] {
  const out = [...base];
  for (const v of extra) if (!out.some((x) => normalizePlate(x.plate) === normalizePlate(v.plate))) out.push(v);
  return out;
}

// ---------- Vehicles ----------

export function normalizePlate(p: string) {
  return p.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

const STOP = new Set(["my", "the", "a", "an", "our", "car", "vehicle", "truck", "suv", "plate", "for", "guest", "s"]);
const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .split(/\s+/)
    .filter((w) => w && !STOP.has(w));

/**
 * Resolve a free-text reference ("my mustang", "yellow car", "7ABC123")
 * to a saved vehicle. Returns the best match, or candidates if ambiguous.
 */
export function matchVehicle(vehicles: Vehicle[], query: string): { match?: Vehicle; candidates: Vehicle[] } {
  const q = query.trim();
  const qPlate = normalizePlate(q);
  const qLower = q.toLowerCase().replace(/^(my|the|our)\s+/, "");
  const qWords = words(q);

  const scored = vehicles.map((v) => {
    let score = 0;
    if (normalizePlate(v.plate) === qPlate && qPlate.length >= 2) score = 100;
    const names = [v.nickname, ...(v.aliases || [])].map((n) => n.toLowerCase().replace(/^(my|the|our)\s+/, ""));
    if (names.includes(qLower)) score = Math.max(score, 90);
    const hay = new Set(words([v.nickname, ...(v.aliases || []), v.description || ""].join(" ")));
    if (qWords.length) {
      const hits = qWords.filter((w) => hay.has(w)).length;
      if (hits) score = Math.max(score, 40 + Math.round((hits / qWords.length) * 40));
    } else if (names.some((n) => n.includes(qLower) || qLower.includes(n))) {
      score = Math.max(score, 50);
    }
    return { v, score };
  });
  const top = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score);
  if (!top.length) return { candidates: [] };
  const best = top[0];
  const ties = top.filter((s) => s.score === best.score);
  if (ties.length > 1) return { candidates: ties.map((t) => t.v) };
  return { match: best.v, candidates: top.map((t) => t.v) };
}
