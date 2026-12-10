/**
 * The OAuth sign-in page. A resident proves who they are with their unit and
 * passcode, which we check live against PropertyBoss. No other login exists.
 */
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { ApiError, PropertyBoss } from "./propertyboss";
import { makeUserId, seal, UserStore, type UserRecord } from "./store";
import { resolveUnit } from "./util";

export interface Env {
  OAUTH_KV: KVNamespace;
  USERS: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  ENCRYPTION_KEY: string;
  SITE_SLUG: string;
  SITE_ORIGIN: string;
  /** Public URL of this Worker, e.g. https://somont-parking-mcp.example.workers.dev */
  PUBLIC_URL: string;
}

export interface Props extends Record<string, unknown> {
  userId: string;
}

export const site = (env: Env) => ({ slug: env.SITE_SLUG || "somont", origin: env.SITE_ORIGIN || "https://somont.parkingattendant.com" });

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function page(body: string, headers?: Headers, status = 200) {
  const h = new Headers(headers);
  h.set("Content-Type", "text/html; charset=utf-8");
  h.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'");
  h.set("X-Frame-Options", "DENY");
  h.set("Referrer-Policy", "no-referrer");
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Guest Parking MCP – Sign in</title>
<style>
:root{color-scheme:light dark;font-family:system-ui,-apple-system,sans-serif}
body{max-width:28rem;margin:2rem auto;padding:0 1rem;line-height:1.45}
h1{font-size:1.35rem;margin-bottom:.25rem}
label{display:block;margin:.8rem 0 .2rem;font-weight:600}
input,select{width:100%;box-sizing:border-box;padding:.6rem;font-size:1rem;border:1px solid #8888;border-radius:.4rem}
.row{display:flex;gap:.6rem}.row>*{flex:1}
button{margin-top:1.2rem;padding:.7rem 1rem;font-size:1rem;border-radius:.4rem;border:0;background:#2563eb;color:#fff;width:100%}
button.secondary{background:transparent;color:inherit;border:1px solid #8888}
.err{background:#fee2e2;color:#7f1d1d;padding:.6rem;border-radius:.4rem}
.note{font-size:.85rem;opacity:.75}
.box{border:1px solid #8884;border-radius:.5rem;padding:.6rem .8rem;margin:.8rem 0;font-size:.9rem}
</style></head><body>${body}</body></html>`,
    { status, headers: h },
  );
}

/** Units sorted by building and number, with a group (building) and label. */
export function unitOptions(units: Record<string, string>) {
  const parse = (k: string) => {
    const m = k.match(/^BLD(\d+)UNIT(\d+)(.*)$/i);
    return m
      ? { key: k, b: +m[1], u: +m[2], rest: m[3], group: `Building ${m[1]}`, label: `Building ${m[1]}, unit ${m[2]}${m[3]}` }
      : { key: k, b: Infinity, u: 0, rest: k, group: "Other", label: units[k] || k };
  };
  return Object.keys(units)
    .map(parse)
    .sort((a, b) => a.b - b.b || a.u - b.u || a.rest.localeCompare(b.rest))
    .map(({ key, group, label }) => ({ key, group, label }));
}

/** Units grouped by building, in number order. Falls back to a text field. */
function unitField(units: Record<string, string>, selected = ""): string {
  const opts = unitOptions(units);
  if (!opts.length) return `<input id="unit" name="unit" required placeholder="Building 14 unit 20" value="${esc(selected)}" autocomplete="off">`;
  const groups = new Map<string, string[]>();
  for (const o of opts) {
    const sel = o.key === selected ? " selected" : "";
    (groups.get(o.group) ?? groups.set(o.group, []).get(o.group)!).push(`<option value="${esc(o.key)}"${sel}>${esc(o.label)}</option>`);
  }
  const html = [...groups].map(([g, o]) => `<optgroup label="${esc(g)}">${o.join("")}</optgroup>`).join("");
  return `<select id="unit" name="unit" required><option value="" disabled${selected ? "" : " selected"}>Choose your unit</option>${html}</select>`;
}

async function renderForm(env: Env, request: Request, error?: string, values: Record<string, string> = {}) {
  const authReq = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  const consent = await env.OAUTH_PROVIDER.describeConsent(authReq);
  const tx = await env.OAUTH_PROVIDER.beginConsent(authReq);
  const url = new URL(request.url);
  const s = site(env);
  let units: Record<string, string> = {};
  try {
    units = (await new PropertyBoss(s).location()).units;
  } catch (e) {
    console.error("unit list failed", e); // fall back to a text field
  }
  return page(
    `<h1>Guest Parking for ${esc(s.slug.toUpperCase())}</h1>
<p class="note">Sign in with your unit and resident passcode from ${esc(s.origin.replace(/^https?:\/\//, ""))}.</p>
<div class="box"><b>${esc(consent.clientName)}</b>${consent.clientDomain ? ` (${esc(consent.clientDomain)})` : ""} wants to book, list and cancel guest parking for your unit.
<br><span class="note">Tokens go to: <b>${esc(consent.redirectHost)}</b>${consent.redirectIsLoopback ? " — a local app on this computer" : ""}</span></div>
${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="post" action="/authorize${esc(url.search)}">
<input type="hidden" name="handle" value="${esc(tx.handle)}">
<label for="unit">Unit</label>
${unitField(units, values.unit)}
<label for="passcode">Resident passcode</label>
<input id="passcode" name="passcode" type="password" required inputmode="numeric" autocomplete="current-password">
<label for="name">Your name</label>
<input id="name" name="name" value="${esc(values.name)}" autocomplete="name">
<label for="email">Email</label>
<input id="email" name="email" type="email" required value="${esc(values.email)}" autocomplete="email">
<label for="phone">Mobile phone</label>
<input id="phone" name="phone" type="tel" value="${esc(values.phone)}" autocomplete="tel">
<p class="note">Name and phone are needed on first sign-in. Your account is your unit + email. The passcode is checked with the parking site, then stored encrypted.</p>
<div class="row"><button name="action" value="deny" class="secondary" formnovalidate>Cancel</button><button name="action" value="approve">Sign in</button></div>
</form>`,
    tx.headers,
  );
}

export const authHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      return page(`<h1>Guest Parking MCP</h1>
<p>An MCP server that books, lists and cancels guest parking on ${esc(site(env).origin)}.</p>
<p>Add <code>${esc(url.origin)}/mcp</code> to your MCP client as a remote server. It will open a sign-in page.</p>
<p class="note">Unofficial. Not affiliated with Parking Attendant or PropertyBoss.</p>`);
    }

    if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });

    if (request.method === "GET") {
      try {
        return await renderForm(env, request);
      } catch (e) {
        return page(`<p class="err">Invalid authorization request: ${esc((e as Error).message)}</p>`, undefined, 400);
      }
    }

    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

    const form = await request.formData();
    const get = (k: string) => String(form.get(k) ?? "").trim();
    const handle = get("handle");
    const values = { unit: get("unit"), name: get("name"), email: get("email"), phone: get("phone") };

    if (get("action") === "deny") {
      const d = await env.OAUTH_PROVIDER.denyConsent(request, handle);
      const h = new Headers(d.headers);
      h.set("Location", d.redirectTo);
      return new Response(null, { status: 302, headers: h });
    }

    const fail = (msg: string) =>
      renderForm(env, request, msg, values).catch((e) =>
        page(`<p class="err">Invalid authorization request: ${esc((e as Error).message)}</p>`, undefined, 400),
      );

    const res = await signInResident(env, { ...values, passcode: String(form.get("passcode") ?? "").trim() }, async () => {
      try {
        return await env.OAUTH_PROVIDER.approveConsent(request, handle);
      } catch {
        return null;
      }
    });
    if (!res.ok) return fail(res.error);
    const { rec, approved } = res;
    const userId = rec.userId;
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: approved.request,
      userId,
      metadata: { label: `${rec.unitDisplay} – ${rec.email}` },
      scope: approved.request.scope,
      props: { userId } satisfies Props,
    });
    const h = new Headers(approved.headers);
    h.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: h });
  },
};

const MAX_FAILS = 10; // wrong passcodes per unit per hour

/**
 * Check a resident's unit and passcode with the parking site and save their
 * profile. Used by the OAuth sign-in page and the web app. `beforeSave` runs
 * after the passcode is verified and before anything is stored; if it returns
 * null the sign-in stops.
 */
export async function signInResident<T>(
  env: Env,
  v: { unit: string; passcode: string; email: string; name?: string; phone?: string },
  beforeSave: () => Promise<T | null> = async () => true as T,
): Promise<{ ok: true; rec: UserRecord; approved: T } | { ok: false; error: string }> {
  const bad = (error: string) => ({ ok: false as const, error });
  const pb = new PropertyBoss(site(env));
  let loc;
  try {
    loc = await pb.location();
  } catch (e) {
    console.error("location lookup failed", e);
    return bad(`The parking site did not answer (${(e as Error).message}). Try again in a minute.`);
  }
  const unit = resolveUnit(v.unit, loc.units);
  if (!unit) return bad(`"${v.unit}" is not a unit at this property.`);
  const email = v.email.trim();
  if (!/^\S+@\S+\.\S+$/.test(email)) return bad("Enter a valid email.");
  if (!v.passcode) return bad("Enter your resident passcode.");

  const failKey = `fail:${site(env).slug}:${unit.key}`;
  const fails = Number((await env.USERS.get(failKey)) || 0);
  if (fails >= MAX_FAILS) return bad("Too many wrong passcodes for this unit. Try again in an hour.");

  let tenant;
  try {
    tenant = await pb.tenantLogin(loc.id, unit.key, v.passcode);
  } catch (e) {
    const st = e instanceof ApiError ? e.status : 0;
    if (st === 401 || st === 400) {
      await env.USERS.put(failKey, String(fails + 1), { expirationTtl: 3600 });
      return bad("That unit and passcode do not match.");
    }
    return bad("Could not check your passcode: " + (e as Error).message);
  }

  const store = new UserStore(env.USERS);
  const userId = await makeUserId(site(env).slug, unit.key, email);
  const existing = await store.get(userId);
  const name = v.name?.trim() || existing?.name || "";
  const phone = v.phone?.trim() || existing?.phone || "";
  if (!name || !phone) return bad("First sign-in: enter your name and phone. The parking site requires both on every permit.");

  const approved = await beforeSave();
  if (approved === null) return bad("This sign-in form expired. Please submit again.");

  const now = new Date().toISOString();
  const rec: UserRecord = {
    userId,
    site: site(env).slug,
    locationId: loc.id,
    unitKey: unit.key,
    unitDisplay: tenant.display || unit.display,
    tenantId: tenant.tenantId,
    name,
    email,
    phone,
    passcode: await seal(env.ENCRYPTION_KEY, userId, v.passcode),
    vehicles: [], // vehicles live in the unit record
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };
  await store.put(rec);
  return { ok: true, rec, approved };
}
