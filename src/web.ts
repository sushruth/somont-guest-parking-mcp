/**
 * JSON API for the web app (public/). A resident signs in once with unit,
 * passcode and email; the browser then keeps an HttpOnly session cookie.
 *
 *   GET    /api/units            unit list for the sign-in form (public)
 *   POST   /api/login            { unit, passcode, email, name?, phone? }
 *   POST   /api/logout
 *   GET    /api/state            cars with their current permit, hours left
 *   POST   /api/park             { car, option: "1" | "2" | "3" | "5" | "night" }
 *   POST   /api/cancel           { permit }
 *   PUT    /api/cars             { id?, nickname, plate, aliases? }
 *   DELETE /api/cars/{id}
 */
import { signInResident, unitOptions, type Env } from "./auth";
import { currentGuestPermits, overnightHours, prepareBooking, prepareCancel } from "./parking";
import { summarizeUsage } from "./propertyboss";
import { normalizePlate, type UserRecord } from "./store";
import { Session } from "./tools";

const COOKIE = "pk_session";
const SESSION_TTL = 400 * 86400; // the longest a browser keeps a cookie
const REFRESH_AFTER = 30 * 86400 * 1000;

interface SessionRecord {
  userId: string;
  created: number;
  refreshed: number;
}

const json = (data: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
const fail = (error: string, status = 400) => json({ error }, status);

async function sha256(s: string) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, "0")).join("");
}

function readCookie(req: Request, name: string) {
  for (const part of (req.headers.get("Cookie") || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

const sessionCookie = (value: string, maxAge: number) =>
  `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;

/**
 * The signed-in user. Sessions never expire while used: at most every 30 days
 * both the stored session and the browser cookie are renewed for 400 more
 * days. Only "Sign out" ends a session.
 */
async function currentUser(req: Request, env: Env): Promise<{ userId: string; renew?: string } | null> {
  const token = readCookie(req, COOKIE);
  if (!token) return null;
  const key = "session:" + (await sha256(token));
  const rec = await env.USERS.get<SessionRecord>(key, "json");
  if (!rec) return null;
  if (Date.now() - rec.refreshed > REFRESH_AFTER) {
    await env.USERS.put(key, JSON.stringify({ ...rec, refreshed: Date.now() }), { expirationTtl: SESSION_TTL });
    return { userId: rec.userId, renew: sessionCookie(token, SESSION_TTL) };
  }
  return { userId: rec.userId };
}

/** Short local time: "9:06 PM" today, else "Tue 7:00 AM". */
function shortTime(iso: string, tz: string, now = new Date()) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  const day = (x: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, dateStyle: "short" }).format(x);
  const time = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(d);
  if (day(d) === day(now)) return time;
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(d) + " " + time;
}

async function state(s: Session, u: UserRecord) {
  const loc = await s.location();
  const tz = loc.timezone;
  const token = await s.token(u);
  const [permits, usage] = await Promise.all([
    currentGuestPermits(s, u),
    s.pb.tenantUsage(u.locationId, token).then(summarizeUsage).catch(() => []),
  ]);
  const now = new Date();
  const view = (p: (typeof permits)[number]) => ({
    id: p.id,
    status: p.status,
    start: shortTime(p.start, tz, now),
    end: shortTime(p.end, tz, now),
    url: p.url,
  });
  const cars = u.vehicles.map((v) => {
    const p = permits.find((x) => normalizePlate(x.plate) === normalizePlate(v.plate));
    return { id: v.id, nickname: v.nickname, plate: v.plate, aliases: v.aliases || [], permit: p ? view(p) : null };
  });
  const others = permits
    .filter((p) => !u.vehicles.some((v) => normalizePlate(v.plate) === normalizePlate(p.plate)))
    .map((p) => ({ plate: p.plate, permit: view(p) }));
  const week = usage.find((w) => /week/i.test(w.limit));
  return { unit: u.unitDisplay, name: u.name, cars, others, hoursLeft: week ? Math.floor(week.availableHours) : null };
}

async function body(req: Request): Promise<Record<string, any>> {
  try {
    const b = await req.json();
    return b && typeof b === "object" ? (b as Record<string, any>) : {};
  } catch {
    return {};
  }
}

export async function handleApi(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/?/, "");

  // Writes must come from this site (SameSite=Strict cookies plus an Origin check).
  if (req.method !== "GET") {
    const origin = req.headers.get("Origin");
    if (origin !== url.origin) return fail("Bad origin.", 403);
  }

  try {
    if (req.method === "GET" && path === "units") {
      const s = new Session(env, undefined);
      return json(unitOptions((await s.location()).units), 200, { "Cache-Control": "public, max-age=3600" });
    }

    if (req.method === "POST" && path === "login") {
      const b = await body(req);
      const res = await signInResident(env, {
        unit: String(b.unit || ""),
        passcode: String(b.passcode || "").trim(),
        email: String(b.email || ""),
        name: b.name ? String(b.name) : undefined,
        phone: b.phone ? String(b.phone) : undefined,
      });
      if (!res.ok) return fail(res.error, 400);
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      const token = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const rec: SessionRecord = { userId: res.rec.userId, created: Date.now(), refreshed: Date.now() };
      await env.USERS.put("session:" + (await sha256(token)), JSON.stringify(rec), { expirationTtl: SESSION_TTL });
      return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(token, SESSION_TTL) });
    }

    if (req.method === "POST" && path === "logout") {
      const token = readCookie(req, COOKIE);
      if (token) await env.USERS.delete("session:" + (await sha256(token)));
      return json({ ok: true }, 200, { "Set-Cookie": sessionCookie("", 0) });
    }

    const who = await currentUser(req, env);
    if (!who) return fail("Sign in first.", 401);
    const s = new Session(env, who.userId);
    const u = await s.user().catch(() => null);
    if (!u) return fail("Sign in first.", 401);
    const res = await signedIn(req, s, u);
    if (who.renew) res.headers.append("Set-Cookie", who.renew);
    return res;
  } catch (e) {
    console.error("api error", e);
    return fail((e as Error).message || "Something went wrong.", 500);
  }
}

async function signedIn(req: Request, s: Session, u: UserRecord): Promise<Response> {
  const path = new URL(req.url).pathname.replace(/^\/api\/?/, "");
  try {

    if (req.method === "GET" && path === "state") return json(await state(s, u));

    if (req.method === "POST" && path === "park") {
      const b = await body(req);
      const car = u.vehicles.find((v) => v.id === b.car);
      if (!car) return fail("Unknown car.");
      const loc = await s.location();
      const fixed: Record<string, number> = { "1": 1, "2": 2, "3": 3, "5": 5 };
      const hours = b.option === "night" ? overnightHours(new Date(), loc.timezone) : fixed[String(b.option)] || 0;
      if (!hours) return fail("Choose 1, 2, 3 or 5 hours, or overnight.");
      const plan = await prepareBooking(s, u, { plate: car.plate, vehicle: car, hours });
      if (!plan.ok) return fail(plan.error);
      await plan.submit();
      return json(await state(s, u));
    }

    if (req.method === "POST" && path === "cancel") {
      const b = await body(req);
      const c = await prepareCancel(s, u, String(b.permit || ""));
      if (!c.ok) return fail(c.error);
      await c.submit();
      return json(await state(s, u));
    }

    if (req.method === "PUT" && path === "cars") {
      const b = await body(req);
      const nickname = String(b.nickname || "").trim();
      const plate = normalizePlate(String(b.plate || ""));
      const aliases: string[] = (Array.isArray(b.aliases) ? b.aliases : String(b.aliases || "").split(","))
        .map((a: unknown) => String(a).trim())
        .filter(Boolean)
        .slice(0, 10);
      if (!nickname || nickname.length > 40) return fail("Give the car a name.");
      if (!/^[A-Z0-9]{2,10}$/.test(plate)) return fail("Enter a valid plate.");
      if (u.vehicles.some((v) => v.plate === plate && v.id !== b.id)) return fail("That plate is already saved.");
      const existing = b.id ? u.vehicles.find((v) => v.id === b.id) : undefined;
      if (b.id && !existing) return fail("Unknown car.");
      if (existing) Object.assign(existing, { nickname, plate, aliases });
      else u.vehicles.push({ id: crypto.randomUUID(), nickname, plate, aliases });
      await s.store.putVehicles(u);
      return json({ ok: true });
    }

    if (req.method === "DELETE" && path.startsWith("cars/")) {
      const id = decodeURIComponent(path.slice(5));
      if (!u.vehicles.some((v) => v.id === id)) return fail("Unknown car.", 404);
      u.vehicles = u.vehicles.filter((v) => v.id !== id);
      await s.store.putVehicles(u);
      return json({ ok: true });
    }

    return fail("Not found.", 404);
  } catch (e) {
    console.error("api error", e);
    return fail((e as Error).message || "Something went wrong.", 500);
  }
}
