/**
 * MCP tools. Every API the parking web app uses is exposed here.
 *
 * Safety: tools that create, cancel or send (book_guest_parking,
 * cancel_permit, send_permit_link, email_passcode_link, create_guest_link)
 * take `confirm`. Without `confirm: true` they only return a preview, so the
 * assistant must show the user what will happen and ask first.
 */
import type { McpServer, ToolResult } from "./mcp";
import { z } from "./schema";
import { site, type Env } from "./auth";
import {
  ApiError,
  PropertyBoss,
  summarizePermits,
  summarizeUsage,
  type Location,
  type TenantToken,
} from "./propertyboss";
import { matchVehicle, normalizePlate, seal, unseal, UserStore, type UserRecord, type Vehicle } from "./store";
import { ceilQuarter, dateToLocalParts, fmt, hoursToIso, isoHours, localToDate, maskPhone } from "./util";

type Result = ToolResult;
const ok = (text: string, data?: unknown): Result => ({
  content: [{ type: "text", text: data === undefined ? text : `${text}\n\n${JSON.stringify(data, null, 2)}` }],
});
const err = (text: string): Result => ({ content: [{ type: "text", text }], isError: true });

const LOC_TTL = 10 * 60 * 1000;
let locCache: { at: number; value: Location } | undefined;
const tokenCache = new Map<string, TenantToken>();

export class Session {
  readonly pb: PropertyBoss;
  readonly store: UserStore;

  constructor(
    private env: Env,
    private userId: string | undefined,
  ) {
    this.pb = new PropertyBoss(site(env));
    this.store = new UserStore(env.USERS);
  }

  async user(): Promise<UserRecord> {
    const id = this.userId;
    if (!id) throw new Error("Not signed in.");
    const u = await this.store.get(id);
    if (!u) throw new Error("No profile found. Reconnect the MCP server to sign in again.");
    return u;
  }

  async location(): Promise<Location> {
    if (!locCache || Date.now() - locCache.at > LOC_TTL) locCache = { at: Date.now(), value: await this.pb.location() };
    return locCache.value;
  }

  async passcode(u: UserRecord) {
    return unseal(this.env.ENCRYPTION_KEY, u.userId, u.passcode);
  }

  async token(u: UserRecord, force = false): Promise<TenantToken> {
    const cached = tokenCache.get(u.userId);
    if (!force && cached && Date.parse(cached.expires) - Date.now() > 5 * 60000) return cached;
    let tok: TenantToken;
    try {
      tok = await this.pb.tenantLogin(u.locationId, u.unitKey, await this.passcode(u));
    } catch (e) {
      if (e instanceof ApiError && (e.status === 401 || e.status === 400))
        throw new Error("The stored passcode no longer works. Ask the user for the new passcode and call update_profile.");
      throw e;
    }
    tokenCache.set(u.userId, tok);
    return tok;
  }

  async sealPasscode(u: UserRecord, passcode: string) {
    u.passcode = await seal(this.env.ENCRYPTION_KEY, u.userId, passcode);
    tokenCache.delete(u.userId);
  }
}

function wrap<A>(fn: (a: A) => Promise<Result>) {
  return async (a: A): Promise<Result> => {
    try {
      return await fn(a);
    } catch (e) {
      const m = e instanceof ApiError ? `Parking API error (${e.status}): ${e.message}` : (e as Error).message;
      return err(m);
    }
  };
}

function publicProfile(u: UserRecord) {
  return {
    unit: u.unitDisplay,
    name: u.name,
    email: u.email,
    phone: u.phone,
    passcode: "stored encrypted (never shown)",
    vehicles: u.vehicles.map(({ id, ...v }) => v),
  };
}

function resolveVehicleOrPlate(u: UserRecord, ref: string): { plate: string; vehicle?: Vehicle } | { error: string } {
  const m = matchVehicle(u.vehicles, ref);
  if (m.match) return { plate: m.match.plate, vehicle: m.match };
  if (m.candidates.length > 1)
    return {
      error: `"${ref}" matches several saved vehicles: ${m.candidates.map((v) => `${v.nickname} (${v.plate})`).join(", ")}. Ask the user which one.`,
    };
  const plate = normalizePlate(ref);
  if (/^[A-Z0-9]{2,8}$/.test(plate) && /\d/.test(plate) && !/\s/.test(ref.trim()))
    return { plate };
  const saved = u.vehicles.length ? u.vehicles.map((v) => `${v.nickname} (${v.plate})`).join(", ") : "none";
  return { error: `No saved vehicle matches "${ref}". Saved vehicles: ${saved}. Ask the user for the plate, or save it with save_vehicle.` };
}

export function registerTools(server: McpServer, s: Session) {
  // ---------------- Profile ----------------

  server.registerTool(
    "get_profile",
    {
      title: "Get my parking profile",
      description: "Show the signed-in resident's unit, contact details and saved vehicles. The passcode is never returned.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    wrap(async () => ok("Profile:", publicProfile(await s.user()))),
  );

  server.registerTool(
    "update_profile",
    {
      title: "Update my profile",
      description:
        "Change the name, email, phone or resident passcode used on permits. A new passcode is checked with the parking site before it is stored (encrypted).",
      inputSchema: {
        name: z.string().min(1).optional(),
        email: z.string().email().optional(),
        phone: z.string().min(7).optional(),
        passcode: z.string().min(1).optional().describe("New resident passcode, only if the user gave one."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    wrap(async (a) => {
      const u = await s.user();
      if (a.passcode) {
        await s.pb.tenantLogin(u.locationId, u.unitKey, a.passcode).catch(() => {
          throw new Error("That passcode was rejected by the parking site. Nothing was changed.");
        });
        await s.sealPasscode(u, a.passcode);
      }
      if (a.name) u.name = a.name;
      if (a.email) u.email = a.email;
      if (a.phone) u.phone = a.phone;
      await s.store.put(u);
      return ok("Profile updated.", publicProfile(u));
    }),
  );

  server.registerTool(
    "sync_passcode",
    {
      title: "Refresh stored passcode",
      description:
        "Read the unit's current passcode from the parking site (GET accounts/{tenant}/auth/code) and re-store it encrypted. Use if management rotated it while the old one still works. Never shows the passcode.",
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    wrap(async () => {
      const u = await s.user();
      const code = await s.pb.currentPasscode(await s.token(u));
      if (!code) return err("The site returned no passcode.");
      const same = code === (await s.passcode(u));
      if (!same) {
        await s.sealPasscode(u, code);
        await s.store.put(u);
      }
      return ok(same ? "Stored passcode is already current." : "Stored passcode updated to the site's current one.");
    }),
  );

  server.registerTool(
    "delete_my_account",
    {
      title: "Delete my data",
      description: "Delete this resident's profile and encrypted passcode from this MCP server. The unit's shared vehicles stay. Requires confirm: true.",
      inputSchema: { confirm: z.boolean().default(false) },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    wrap(async (a) => {
      const u = await s.user();
      if (!a.confirm) return ok(`This deletes all stored data for ${u.unitDisplay} / ${u.email}. Ask the user, then call again with confirm: true.`);
      await s.store.delete(u.userId);
      return ok("Deleted. The user must sign in again to use this server.");
    }),
  );

  // ---------------- Vehicles ----------------

  server.registerTool(
    "list_vehicles",
    {
      title: "List saved vehicles",
      description: "List the unit's saved guest vehicles (shared by everyone signed in to this unit) with nicknames, plates and descriptions.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    wrap(async () => {
      const u = await s.user();
      return ok(u.vehicles.length ? "Saved vehicles:" : "No saved vehicles yet.", u.vehicles.map(({ id, ...v }) => v));
    }),
  );

  server.registerTool(
    "save_vehicle",
    {
      title: "Save a vehicle",
      description:
        'Save or update a vehicle with a nickname, e.g. nickname "my mustang", plate "7ABC123", description "red Ford Mustang". Description words (color, make) help match phrases like "yellow car". If the plate or nickname already exists, it is updated. Vehicles are shared by everyone signed in to the same unit.',
      inputSchema: {
        nickname: z.string().min(1),
        plate: z.string().min(2).max(10),
        description: z.string().optional().describe("Color, make, model, owner, e.g. 'yellow Honda Fit, mom's car'"),
        aliases: z.array(z.string()).optional().describe("Other names, e.g. ['mom's car']"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    wrap(async (a) => {
      const u = await s.user();
      const plate = normalizePlate(a.plate);
      const nick = a.nickname.trim();
      let v = u.vehicles.find((x) => x.plate === plate || x.nickname.toLowerCase() === nick.toLowerCase());
      if (v) Object.assign(v, { nickname: nick, plate, description: a.description ?? v.description, aliases: a.aliases ?? v.aliases });
      else {
        v = { id: crypto.randomUUID(), nickname: nick, plate, description: a.description, aliases: a.aliases };
        u.vehicles.push(v);
      }
      await s.store.putVehicles(u);
      return ok(`Saved "${v.nickname}" (${v.plate}).`);
    }),
  );

  server.registerTool(
    "remove_vehicle",
    {
      title: "Remove a saved vehicle",
      description: "Remove a saved vehicle by nickname or plate.",
      inputSchema: { vehicle: z.string().describe("Nickname or plate") },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    wrap(async (a) => {
      const u = await s.user();
      const m = matchVehicle(u.vehicles, a.vehicle);
      if (!m.match) return err(m.candidates.length ? `Ambiguous: ${m.candidates.map((v) => v.nickname).join(", ")}` : "No such vehicle.");
      u.vehicles = u.vehicles.filter((v) => v.id !== m.match!.id);
      await s.store.putVehicles(u);
      return ok(`Removed "${m.match.nickname}" (${m.match.plate}).`);
    }),
  );

  // ---------------- Read: site & account ----------------

  server.registerTool(
    "get_parking_rules",
    {
      title: "Guest parking rules",
      description: "Guest parking rules for the property: when permits are required, allowed durations, how far ahead you can book, and limits.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    wrap(async () => {
      const loc = await s.location();
      const p = loc.guestPolicy;
      return ok(`${loc.name} – ${p.title}`, {
        instructions: p.instructions,
        rules: p.rules,
        duration: `${isoHours(p.minDuration)}–${isoHours(p.maxDuration)} hours, in 1-hour steps`,
        bookAhead: `up to ${isoHours(p.futureMax)} hours ahead; start times in 15-minute steps`,
        space: p.space,
        timezone: loc.timezone,
      });
    }),
  );

  server.registerTool(
    "get_usage",
    {
      title: "Guest parking usage",
      description: "Hours of guest parking used and still available for the unit this calendar week and month.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    wrap(async () => {
      const u = await s.user();
      const d = await s.pb.tenantUsage(u.locationId, await s.token(u));
      return ok(`Usage for ${u.unitDisplay}:`, summarizeUsage(d));
    }),
  );

  server.registerTool(
    "list_permits",
    {
      title: "List my permits",
      description:
        "List the unit's parking permits. By default shows active and upcoming guest permits. Set include_past to see recent history, and all_types to include resident permits.",
      inputSchema: {
        include_past: z.boolean().default(false),
        days_back: z.number().int().min(1).max(365).default(14),
        all_types: z.boolean().default(false),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    wrap(async (a) => {
      const u = await s.user();
      const loc = await s.location();
      const now = new Date();
      const from = new Date(now.getTime() - (a.include_past ? a.days_back : 1) * 864e5);
      const to = new Date(now.getTime() + 30 * 864e5);
      const d = await s.pb.tenantPermits(u.locationId, await s.token(u), from, to);
      let list = summarizePermits(d, now);
      if (!a.all_types) list = list.filter((p) => p.policy === loc.guestPolicy.title);
      if (!a.include_past) list = list.filter((p) => p.status === "active" || p.status === "upcoming");
      const tz = loc.timezone;
      const out = list.map((p) => ({
        ...p,
        vehicle: u.vehicles.find((v) => v.plate === normalizePlate(p.plate))?.nickname,
        start: p.start && fmt(p.start, tz),
        end: p.end ? fmt(p.end, tz) : "no end",
      }));
      return ok(out.length ? `${out.length} permit(s):` : "No matching permits.", out);
    }),
  );

  server.registerTool(
    "get_permit",
    {
      title: "Get a permit",
      description: "Full details of one permit by id (GET permits/{id}).",
      inputSchema: { permit_id: z.string().min(4) },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    wrap(async (a) => {
      const loc = await s.location();
      const d = await s.pb.permit(a.permit_id);
      const [p] = summarizePermits(d);
      if (!p) return err("Permit not found.");
      return ok("Permit:", { ...p, start: fmt(p.start, loc.timezone), end: p.end ? fmt(p.end, loc.timezone) : "no end" });
    }),
  );

  server.registerTool(
    "list_violations",
    {
      title: "List violations",
      description: "Parking violations recorded for the unit in the last N days.",
      inputSchema: { days_back: z.number().int().min(1).max(730).default(365) },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    wrap(async (a) => {
      const u = await s.user();
      const loc = await s.location();
      const d = await s.pb.tenantViolations(u.locationId, await s.token(u), a.days_back);
      const items = Object.values<any>(d?.violations?.items || {}).map((v) => ({
        id: v.id,
        issued: v.issued?.utc ? fmt(v.issued.utc, loc.timezone) : v.issued,
        title: v.title,
        reason: v.reason || v.description,
        vehicle: d?.vehicles?.items?.[v.vehicle]?.display || v.vehicle,
        url: v.url,
      }));
      return ok(items.length ? `${items.length} violation(s):` : "No violations.", items);
    }),
  );

  server.registerTool(
    "check_vehicle",
    {
      title: "Check a vehicle",
      description: "Check whether a plate (or saved nickname) has a valid permit at the property right now, and which kind (public plate lookup).",
      inputSchema: { vehicle: z.string() },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    wrap(async (a) => {
      const u = await s.user();
      const r = resolveVehicleOrPlate(u, a.vehicle);
      if ("error" in r) return err(r.error);
      const loc = await s.location();
      const d = await s.pb.vehicleStatus(loc.id, r.plate).catch((e) => {
        if (e instanceof ApiError && e.status === 404) return null;
        throw e;
      });
      const items: Record<string, string> = d?.vehicles?.items || {};
      const now = Object.values(items);
      return ok(
        now.length ? `Plate ${r.plate} is currently permitted: ${now.join(", ")}.` : `Plate ${r.plate} has no valid permit right now.`,
      );
    }),
  );

  server.registerTool(
    "get_safelist",
    {
      title: "Current safelist",
      description: "Plates with a currently valid temporary permit at the property (the site's public 'Current Safelist'). Optionally filter by plate.",
      inputSchema: { plate: z.string().optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    wrap(async (a) => {
      const loc = await s.location();
      const d = await s.pb.safelist(loc.id);
      let list = summarizePermits(d).filter((p) => p.status === "active");
      if (a.plate) list = list.filter((p) => normalizePlate(p.plate) === normalizePlate(a.plate!));
      return ok(`${list.length} vehicle(s) on the safelist:`, list.map((p) => ({ plate: p.plate, until: p.end && fmt(p.end, loc.timezone) })));
    }),
  );

  server.registerTool(
    "api_get",
    {
      title: "Raw API GET",
      description:
        "Advanced: read-only GET of any api.propertyboss.io/v1 path with the resident's token, e.g. 'locations/{location}/tenants/{tenant}/permits'. Use {location} and {tenant} placeholders. Returns raw JSON (truncated).",
      inputSchema: {
        path: z.string(),
        query: z.string().optional().describe("URL query string, e.g. 'days=30&type=guest'"),
        authenticated: z.boolean().default(true),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    wrap(async (a) => {
      const u = await s.user();
      const path = a.path.replaceAll("{location}", u.locationId).replaceAll("{tenant}", u.tenantId);
      const d = await s.pb.rawGet(path, Object.fromEntries(new URLSearchParams(a.query || "")), a.authenticated ? await s.token(u) : undefined);
      const text = JSON.stringify(d);
      return ok(text.length > 20000 ? text.slice(0, 20000) + "…(truncated)" : text);
    }),
  );

  // ---------------- Writes (confirm-gated) ----------------

  server.registerTool(
    "book_guest_parking",
    {
      title: "Book guest parking",
      description:
        "Register a guest parking permit. `vehicle` may be a saved nickname ('my mustang', 'yellow car') or a plate. " +
        "Name, email and phone come from the profile unless given. " +
        "ALWAYS get a preview first with preview_booking (or confirm=false), show it to the user, and only call this with confirm=true after the user says yes.",
      inputSchema: {
        vehicle: z.string().describe("Saved nickname, description words, or plate"),
        hours: z.number().int().min(1).max(48),
        start: z
          .string()
          .optional()
          .describe("Local start time 'YYYY-MM-DDTHH:MM' in the property's time zone. Omit to start now. Rounded up to 15 minutes."),
        guest_name: z.string().optional().describe("Name on the permit; defaults to the resident's name"),
        email: z.string().email().optional(),
        phone: z.string().optional(),
        confirm: z.boolean().default(false).describe("false = preview only. true = submit (only after the user agreed)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    wrap(async (a) => {
      const u = await s.user();
      const loc = await s.location();
      const tz = loc.timezone;
      const r = resolveVehicleOrPlate(u, a.vehicle);
      if ("error" in r) return err(r.error);

      const maxH = isoHours(loc.guestPolicy.maxDuration) || 48;
      if (a.hours > maxH) return err(`Max is ${maxH} hours.`);

      const now = new Date();
      let start: Date | undefined;
      let startDate: string | undefined;
      let startTime: string | undefined;
      if (a.start) {
        start = ceilQuarter(localToDate(a.start, tz));
        if (start.getTime() <= now.getTime() + 60000) start = undefined; // treat as "now"
      }
      if (start) {
        const ahead = (start.getTime() - now.getTime()) / 3.6e6;
        const maxAhead = isoHours(loc.guestPolicy.futureMax) || 168;
        if (ahead > maxAhead) return err(`Start can be at most ${maxAhead} hours ahead.`);
        ({ date: startDate, time: startTime } = dateToLocalParts(start, tz));
      }
      const begin = start ?? now;
      const end = new Date(begin.getTime() + a.hours * 3.6e6);

      const name = a.guest_name || u.name;
      const email = a.email || u.email;
      const tel = (a.phone || u.phone).replace(/[^\d+]/g, "");

      const token = await s.token(u);
      const usage = summarizeUsage(await s.pb.tenantUsage(u.locationId, token).catch(() => null));
      const warnings = usage.filter((w) => w.availableHours < a.hours).map((w) => `Only ${w.availableHours} h left for "${w.limit}".`);

      const preview = {
        unit: u.unitDisplay,
        vehicle: r.vehicle ? `${r.vehicle.nickname} (${r.plate})` : r.plate,
        start: start ? fmt(start, tz) : `now (${fmt(now, tz)})`,
        end: fmt(end, tz),
        hours: a.hours,
        name,
        email,
        phone: maskPhone(tel),
        space: loc.guestPolicy.space,
        usage: usage.map((w) => `${w.limit}: ${w.usedDisplay} used, ${w.availableHours} h left`),
        warnings,
      };

      if (!a.confirm) {
        return ok(
          "PREVIEW ONLY – nothing was booked. Show this to the user and ask them to confirm. Then call again with the same arguments and confirm: true.",
          preview,
        );
      }

      const pt = await s.pb.permitToken(u.locationId, loc.guestPolicy.id, u.unitKey, await s.passcode(u));
      const d = await s.pb.createGuestPermit({
        location: loc,
        permitToken: pt.token,
        plate: r.plate,
        duration: hoursToIso(a.hours),
        startDate,
        startTime,
        name,
        email,
        tel,
        unitDisplay: u.unitDisplay,
      });
      const [p] = summarizePermits(d);
      if (!p) return err("The site did not return a permit. Check list_permits before retrying.");
      return ok("Booked.", { ...preview, permit_id: p.id, start: fmt(p.start, tz), end: fmt(p.end, tz), url: p.url, status: p.status });
    }),
  );

  server.registerTool(
    "cancel_permit",
    {
      title: "Cancel a guest permit",
      description:
        "Cancel (end now) an active or upcoming permit (PUT permits/{id}/expires). Get the id from list_permits. " +
        "First get a preview with preview_cancel (or confirm=false), show the user which permit will end, then call this with confirm=true after they agree.",
      inputSchema: {
        permit_id: z.string().min(4),
        notify: z.string().optional().describe("Email or phone for the cancellation confirmation; defaults to profile email"),
        confirm: z.boolean().default(false),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    wrap(async (a) => {
      const u = await s.user();
      const loc = await s.location();
      const [p] = summarizePermits(await s.pb.permit(a.permit_id));
      if (!p) return err("Permit not found.");
      const d = await s.pb.permit(a.permit_id);
      const raw = d?.permits?.items?.[a.permit_id];
      if (raw?.tenant && raw.tenant !== u.tenantId) return err("That permit is not for your unit.");
      if (p.status === "ended" || p.status === "cancelled") return err(`Permit is already ${p.status}.`);
      const info = { permit_id: p.id, plate: p.plate, start: fmt(p.start, loc.timezone), end: p.end && fmt(p.end, loc.timezone), status: p.status };
      if (!a.confirm) return ok("PREVIEW ONLY – nothing was cancelled. Ask the user to confirm, then call again with confirm: true.", info);
      const res = await s.pb.cancelPermit(a.permit_id, a.notify || u.email, await s.token(u));
      const [after] = summarizePermits(res);
      return ok("Cancelled.", { ...info, now: after ? { status: after.status, end: after.end && fmt(after.end, loc.timezone) } : undefined });
    }),
  );

  server.registerTool(
    "send_permit_link",
    {
      title: "Send a permit link",
      description: "Send a permit's link to an email or phone (POST send), e.g. to the guest. Requires confirm: true after the user agrees.",
      inputSchema: { permit_id: z.string().min(4), to: z.string().min(5), confirm: z.boolean().default(false) },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    wrap(async (a) => {
      if (!a.confirm) return ok(`PREVIEW ONLY – would send permit ${a.permit_id} to ${a.to}. Ask the user, then confirm: true.`);
      await s.pb.sendPermit(a.permit_id, a.to);
      return ok(`Sent permit ${a.permit_id} to ${a.to}.`);
    }),
  );

  server.registerTool(
    "create_guest_link",
    {
      title: "Create a guest self-registration link",
      description:
        "Create a private link a guest can use to register their own car for this unit without the passcode (the site's 'Preauthorize'). Anyone with the link can register until it expires. Requires confirm: true.",
      inputSchema: {
        lifetime_hours: z.oneOf([4, 12, 24, 48, 72, 168] as const).default(24),
        confirm: z.boolean().default(false),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    wrap(async (a) => {
      const u = await s.user();
      const loc = await s.location();
      if (!a.confirm)
        return ok(`PREVIEW ONLY – would create a ${a.lifetime_hours}-hour guest link for ${u.unitDisplay}. Anyone with it can register guests. Ask the user, then confirm: true.`);
      const t = await s.pb.permitToken(u.locationId, loc.guestPolicy.id, u.unitKey, await s.passcode(u), `PT${a.lifetime_hours}H`);
      const link = `${s.pb.site.origin}/${loc.id}/permits/temporary/new?policy=${loc.guestPolicy.id}#${new URLSearchParams({ Authorization: "bearer " + t.token })}`;
      return ok("Guest link (share only with the guest):", { link, expires: fmt(t.expires, loc.timezone) });
    }),
  );

  server.registerTool(
    "email_passcode_link",
    {
      title: "Email passcode recovery link",
      description: "Ask the parking site to email a temporary access link for the unit (the site's 'Forgot Passcode'). Requires confirm: true.",
      inputSchema: { email: z.string().email().optional(), confirm: z.boolean().default(false) },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    wrap(async (a) => {
      const u = await s.user();
      const to = a.email || u.email;
      if (!a.confirm) return ok(`PREVIEW ONLY – would ask the site to email ${to} an access link for ${u.unitDisplay}. Ask the user, then confirm: true.`);
      await s.pb.emailPasscodeLink(u.unitDisplay, to);
      return ok(`Requested. The site sends the link to ${to} if that email is on file for the unit.`);
    }),
  );

  // Read-only previews, so clients that prompt before every write do not prompt for a preview.
  server.registerPreview("preview_booking", "book_guest_parking", {
    title: "Preview a guest parking booking",
    description:
      "Show what book_guest_parking would book (vehicle, times, contact, hours left). Books nothing. Show it to the user; if they say yes, call book_guest_parking with the same arguments and confirm=true.",
  });
  server.registerPreview("preview_cancel", "cancel_permit", {
    title: "Preview cancelling a permit",
    description:
      "Show which permit cancel_permit would end. Cancels nothing. Show it to the user; if they say yes, call cancel_permit with confirm=true.",
  });
}
