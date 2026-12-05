/**
 * Client for the PropertyBoss / Parking Attendant API (api.propertyboss.io/v1).
 *
 * Every endpoint here was taken from the public parkingattendant.com web app
 * and from its live network calls. See docs/API.md for the full map.
 */

export const API_BASE = "https://api.propertyboss.io/v1/";

// The API sits behind a firewall that rejects requests without a normal
// browser User-Agent. We send the same headers the web app sends.
export const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public data?: unknown,
  ) {
    super(message);
  }
}

export interface SiteConfig {
  /** Site slug, e.g. "somont" (from somont.parkingattendant.com). */
  slug: string;
  /** Public site origin, used for Origin/Referer headers and links. */
  origin: string;
}

export interface Location {
  id: string;
  name: string;
  timezone: string;
  guestPolicy: GuestPolicy;
  /** unit key -> display, e.g. BLD14UNIT20 -> "BLD14 UNIT#20" */
  units: Record<string, string>;
}

export interface GuestPolicy {
  id: string; // policy "subject" id
  title: string;
  space: string; // e.g. "GUEST"
  minDuration: string; // ISO-8601 duration
  maxDuration: string;
  futureMax: string; // how far ahead a start may be
  instructions?: string;
  rules?: string;
  raw: any;
}

export interface TenantToken {
  token: string;
  tenantId: string;
  display: string;
  expires: string;
}

const viewpoint = () => new Date().toISOString();

function headers(site: SiteConfig, extra: Record<string, string> = {}) {
  return {
    "User-Agent": BROWSER_UA,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    Origin: site.origin,
    Referer: site.origin + "/",
    ...extra,
  };
}

function qs(params: Record<string, string | undefined>) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.append(k, v);
  return u.toString();
}

async function process(res: Response): Promise<any> {
  const text = await res.text();
  let data: any = undefined;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    // The firewall answers with HTML.
  }
  if (!res.ok) {
    const msg =
      (data && (data.message || data.error)) ||
      (res.status === 403 ? "Blocked by the API firewall (403)" : `HTTP ${res.status}`);
    throw new ApiError(msg, res.status, data);
  }
  return data;
}

export class PropertyBoss {
  constructor(
    public site: SiteConfig,
    private fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  private async call(method: string, path: string, query: Record<string, string | undefined> = {}, body?: BodyInit) {
    const url = API_BASE + path + (Object.keys(query).length ? "?" + qs(query) : "");
    const res = await this.fetcher(url, { method, headers: headers(this.site), body });
    return process(res);
  }

  // ---------- Public (no auth) ----------

  /** GET locations/{slug}/attendant — location, policies, units, limits. */
  async attendant() {
    return this.call("GET", `locations/${this.site.slug}/attendant`, { viewpoint: viewpoint() });
  }

  async location(): Promise<Location> {
    const d = await this.attendant();
    const policies = Object.values<any>(d.items || {}).filter((p) => p?.type === "policy");
    const guest =
      policies.find((p) => p.permit?.temporary && /guest/i.test(p.title || "")) ||
      policies.find((p) => p.permit?.temporary);
    if (!guest) throw new Error("No temporary guest policy found for this site");
    const loc = d.locations?.items?.[guest.location] || {};
    return {
      id: guest.location,
      name: loc.name || this.site.slug,
      timezone: guest.timezone || loc.timezone || "America/Los_Angeles",
      units: d.tenants?.items || d.units?.items || {},
      guestPolicy: {
        id: guest.subject,
        title: guest.title,
        space: guest.space?.item || Object.keys(guest.space?.items || {})[0] || "GUEST",
        minDuration: guest.duration?.min || guest.valid?.duration?.min || "PT1H",
        maxDuration: guest.valid?.duration?.candidates?.at(-1) || guest.valid?.duration?.max || guest.duration?.max || "PT48H",
        futureMax: guest.start?.future || guest.valid?.min?.future?.max || "PT168H",
        instructions: guest.instructions,
        rules: [guest.rules?.summary, guest.rules?.custom].filter(Boolean).join("\n"),
        raw: guest,
      },
    };
  }

  /** GET locations/{id}/permits/vehicles/temporary — the public safelist. */
  async safelist(locationId: string) {
    return this.call("GET", `locations/${locationId}/permits/vehicles/temporary`, { viewpoint: viewpoint() });
  }

  /** GET locations/{id}/vehicles/{plate} — public: what currently permits this plate. */
  async vehicleStatus(locationId: string, plate: string) {
    return this.call("GET", `locations/${locationId}/vehicles/${encodeURIComponent(plate)}`, { viewpoint: viewpoint() });
  }

  /** GET permits/{id} — public permit detail. */
  async permit(permitId: string) {
    return this.call("GET", `permits/${encodeURIComponent(permitId)}`, { viewpoint: viewpoint() });
  }

  // ---------- Auth ----------

  /**
   * POST accounts/auth/tokens — full resident token (read access to the
   * unit's permits, usage, violations). Same call as "Check Your Usage".
   */
  async tenantLogin(locationId: string, unitKey: string, passcode: string): Promise<TenantToken> {
    const d = await this.call("POST", "accounts/auth/tokens", {
      viewpoint: viewpoint(),
      location: locationId,
      tenant: unitKey,
      password: passcode,
    });
    if (!d?.token) throw new ApiError("No token returned", 500, d);
    const acct = d.accounts?.items?.[d.subject] || {};
    return { token: d.token, tenantId: d.subject, display: acct.display || unitKey, expires: d.expires };
  }

  /**
   * POST accounts/auth/tokens with limit=permits — a token that may only
   * issue permits. Same call the registration form makes. A longer
   * `lifetime` gives a shareable guest self-registration link.
   */
  async permitToken(locationId: string, policyId: string, unitKey: string, passcode: string, lifetime?: string) {
    const body = new URLSearchParams({ location: locationId, tenant: unitKey, password: passcode, limit: "permits", context: policyId });
    if (lifetime) body.set("lifetime", lifetime);
    const d = await this.call(
      "POST",
      "accounts/auth/tokens",
      {
        viewpoint: viewpoint(),
        operation: "exchange",
        for: "issue",
        auth_method: "resident",
        "log.client": "parkingattendant-v1",
        "log.limit": "permits",
      },
      body,
    );
    if (!d?.token) throw new ApiError("No permit token returned", 500, d);
    return { token: d.token as string, expires: d.expires as string };
  }

  /** POST account/auth/tokens/email — email the unit a passcode-recovery link. */
  async emailPasscodeLink(unitKey: string, email: string) {
    return this.call("POST", "account/auth/tokens/email", {
      viewpoint: viewpoint(),
      scope: this.site.slug,
      subject: unitKey,
      email,
    });
  }

  // ---------- Resident (token) ----------

  private auth(t: TenantToken) {
    return "bearer " + t.token;
  }

  /** GET locations/{id}/tenants/{tenant}/permits */
  async tenantPermits(locationId: string, t: TenantToken, from: Date, to: Date) {
    return this.call("GET", `locations/${locationId}/tenants/${t.tenantId}/permits`, {
      viewpoint: viewpoint(),
      valid: from.toISOString() + "/" + to.toISOString(),
      Authorization: this.auth(t),
    });
  }

  /** GET locations/{id}/tenants/{tenant}/permits/temporary/usage */
  async tenantUsage(locationId: string, t: TenantToken) {
    return this.call("GET", `locations/${locationId}/tenants/${t.tenantId}/permits/temporary/usage`, {
      sample: "PT24H",
      viewpoint: viewpoint(),
      Authorization: this.auth(t),
    });
  }

  /** GET locations/{id}/tenants/{tenant}/violations */
  async tenantViolations(locationId: string, t: TenantToken, days = 365) {
    const now = Date.now();
    return this.call("GET", `locations/${locationId}/tenants/${t.tenantId}/violations`, {
      viewpoint: viewpoint(),
      valid: new Date(now - days * 864e5).toISOString() + "/" + new Date(now).toISOString(),
      Authorization: this.auth(t),
    });
  }

  /** GET accounts/{tenant}/auth/code — the unit's current passcode. */
  async currentPasscode(t: TenantToken): Promise<string | undefined> {
    const d = await this.call("GET", `accounts/${t.tenantId}/auth/code`, {
      viewpoint: viewpoint(),
      Authorization: this.auth(t),
    });
    const codes = d?.authentication?.items?.[t.tenantId];
    return codes ? (Object.values(codes)[0] as string) : undefined;
  }

  /** Read-only GET of any v1 path with the resident token. */
  async rawGet(path: string, query: Record<string, string>, t?: TenantToken) {
    const clean = path.replace(/^\/?(v1\/)?/, "");
    if (!/^[\w\-./%]+$/.test(clean) || clean.includes("..")) throw new Error("Invalid path");
    return this.call("GET", clean, {
      viewpoint: viewpoint(),
      ...query,
      ...(t ? { Authorization: this.auth(t) } : {}),
    });
  }

  // ---------- Writes ----------

  /**
   * POST permits/temporary — issue a guest permit. Mirrors the web form:
   * multipart body; query string repeats the visible fields.
   * `operation: "quote"` (issue=false) asks for a price/validity quote.
   */
  async createGuestPermit(args: {
    location: Location;
    permitToken: string;
    plate: string;
    duration: string; // ISO-8601, e.g. PT4H
    startDate?: string; // local YYYY-MM-DD; omit = now
    startTime?: string; // local HH:MM (15-minute steps)
    name: string;
    email: string;
    tel: string;
    unitDisplay: string;
    quote?: boolean;
  }) {
    const { location: loc } = args;
    const issue = args.quote ? "false" : "true";
    const query: Record<string, string | undefined> = {
      location: loc.id,
      policy: loc.guestPolicy.id,
      issue,
      vehicle: args.plate,
      space: loc.guestPolicy.space,
      "log.tenant": args.unitDisplay,
      tel: args.tel,
      email: args.email,
      name: args.name,
      viewpoint: viewpoint(),
      operation: args.quote ? "quote" : "issue",
      auth_method: "resident",
      "log.client": "parkingattendant-v1",
      "log.startDate": args.startDate ?? "",
      "log.valid.min.time": args.startTime,
      duration: args.duration,
    };
    const form = new FormData();
    form.set("location", loc.id);
    form.set("policy", loc.guestPolicy.id);
    if (args.quote) form.set("issue", "false");
    form.set("vehicle", args.plate);
    form.set("tenant", args.permitToken);
    form.set("space", loc.guestPolicy.space);
    form.set("startDate", args.startDate ?? "");
    if (args.startTime) form.set("valid.min.time", args.startTime);
    form.set("duration", args.duration);
    form.set("name", args.name);
    form.set("email", args.email);
    form.set("tel", args.tel);
    return this.call("POST", "permits/temporary", query, form);
  }

  /**
   * PUT permits/{id}/expires — "Cancel Parking". The web app sends the
   * permit id and a confirmation address (`to`, email or phone).
   */
  async cancelPermit(permitId: string, to: string, t?: TenantToken) {
    return this.call("PUT", `permits/${encodeURIComponent(permitId)}/expires`, {
      viewpoint: viewpoint(),
      _method: "PUT",
      permit: permitId,
      to,
      ...(t ? { Authorization: this.auth(t) } : {}),
    });
  }

  /** POST send — send a permit link to an email address or phone number. */
  async sendPermit(permitId: string, to: string) {
    return this.call("POST", "send", { viewpoint: viewpoint(), container: permitId, to });
  }
}

// ---------- Response helpers ----------

export interface PermitSummary {
  id: string;
  policy: string;
  plate: string;
  status: "active" | "upcoming" | "ended" | "cancelled";
  start: string;
  end: string;
  name?: string;
  description?: string;
  url: string;
}

export function summarizePermits(d: any, now = new Date()): PermitSummary[] {
  const items = Object.values<any>(d?.permits?.items || {});
  const vehicles = d?.vehicles?.items || {};
  return items
    .map((p) => {
      const from = p.valid?.from || p.valid?.interval?.split("/")[0] || "";
      const to = p.valid?.to || p.valid?.interval?.split("/")[1] || "";
      const v = vehicles[p.vehicle];
      const plate = (v && (v.display || v.key)) || (typeof p.vehicle === "object" ? p.vehicle?.display : p.vehicle) || "";
      let status: PermitSummary["status"] = "active";
      if (p.revoked || p.cancelled) status = "cancelled";
      else if (to && Date.parse(to) <= now.getTime()) status = "ended";
      else if (from && Date.parse(from) > now.getTime()) status = "upcoming";
      return {
        id: p.id,
        policy: p.title,
        plate,
        status,
        start: from,
        end: to,
        name: p.name || undefined,
        description: p.description || undefined,
        url: p.url,
      } as PermitSummary;
    })
    .sort((a, b) => (b.start || "").localeCompare(a.start || ""));
}

export function summarizeUsage(d: any) {
  const limits = d?.limits?.items || {};
  return Object.values<any>(d?.usage?.items || {}).flatMap((u) =>
    Object.values<any>(u.used || {}).map((w) => ({
      limit: limits[u.limit]?.display || u.limit,
      window: w.interval,
      used: w.used,
      usedDisplay: w.display,
      available: w.available,
      availableHours: isoDurationToHours(w.available),
    })),
  );
}

export function isoDurationToHours(d: string | undefined): number {
  if (!d) return 0;
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(d);
  if (!m) return 0;
  const [, D, H, M, S] = m.map((x) => (x ? parseFloat(x) : 0)) as number[];
  return Math.round((D * 24 + H + M / 60 + S / 3600) * 100) / 100;
}
