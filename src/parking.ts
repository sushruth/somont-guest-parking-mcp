/**
 * Booking, cancelling and listing guest permits. Shared by the MCP tools and
 * the web app, so both follow the same rules.
 */
import type { Session } from "./tools";
import { summarizePermits, summarizeUsage, type PermitSummary } from "./propertyboss";
import { normalizePlate, type UserRecord, type Vehicle } from "./store";
import { ceilQuarter, dateToLocalParts, fmt, hoursToIso, isoHours, localToDate, maskPhone } from "./util";

const fail = (error: string) => ({ ok: false as const, error });

export interface BookingInput {
  plate: string;
  vehicle?: Vehicle;
  hours: number;
  /** Local 'YYYY-MM-DDTHH:MM'. Omit to start now. */
  start?: string;
  guest_name?: string;
  email?: string;
  phone?: string;
}

export interface Booked {
  permit_id: string;
  start: string;
  end: string;
  url?: string;
  status: string;
}

export async function prepareBooking(s: Session, u: UserRecord, a: BookingInput) {
  const loc = await s.location();
  const tz = loc.timezone;
  const maxH = isoHours(loc.guestPolicy.maxDuration) || 48;
  if (!Number.isInteger(a.hours) || a.hours < 1) return fail("Hours must be a whole number, at least 1.");
  if (a.hours > maxH) return fail(`Max is ${maxH} hours.`);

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
    if (ahead > maxAhead) return fail(`Start can be at most ${maxAhead} hours ahead.`);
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
    vehicle: a.vehicle ? `${a.vehicle.nickname} (${a.plate})` : a.plate,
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

  const submit = async (): Promise<Booked> => {
    const pt = await s.pb.permitToken(u.locationId, loc.guestPolicy.id, u.unitKey, await s.passcode(u));
    const d = await s.pb.createGuestPermit({
      location: loc,
      permitToken: pt.token,
      plate: a.plate,
      duration: hoursToIso(a.hours),
      startDate,
      startTime,
      name,
      email,
      tel,
      unitDisplay: u.unitDisplay,
    });
    const [p] = summarizePermits(d);
    if (!p) throw new Error("The site did not return a permit. Check the permit list before retrying.");
    return { permit_id: p.id, start: fmt(p.start, tz), end: fmt(p.end, tz), url: p.url, status: p.status };
  };

  return { ok: true as const, preview, submit };
}

export async function prepareCancel(s: Session, u: UserRecord, permitId: string) {
  const loc = await s.location();
  const d = await s.pb.permit(permitId);
  const [p] = summarizePermits(d);
  if (!p) return fail("Permit not found.");
  const raw = d?.permits?.items?.[permitId];
  if (raw?.tenant && raw.tenant !== u.tenantId) return fail("That permit is not for your unit.");
  if (p.status === "ended" || p.status === "cancelled") return fail(`Permit is already ${p.status}.`);
  const info = { permit_id: p.id, plate: p.plate, start: fmt(p.start, loc.timezone), end: p.end && fmt(p.end, loc.timezone), status: p.status };
  const submit = async (notify?: string) => {
    const res = await s.pb.cancelPermit(permitId, notify || u.email, await s.token(u));
    const [after] = summarizePermits(res);
    return after ? { status: after.status, end: after.end && fmt(after.end, loc.timezone) } : undefined;
  };
  return { ok: true as const, info, submit };
}

/** The unit's active and upcoming guest permits. */
export async function currentGuestPermits(s: Session, u: UserRecord): Promise<PermitSummary[]> {
  const loc = await s.location();
  const now = new Date();
  const d = await s.pb.tenantPermits(u.locationId, await s.token(u), new Date(now.getTime() - 864e5), new Date(now.getTime() + 30 * 864e5));
  return summarizePermits(d, now).filter(
    (p) => p.policy === loc.guestPolicy.title && (p.status === "active" || p.status === "upcoming"),
  );
}

/** Whole hours from `now` until the next 7:00 local time at least an hour away (an overnight permit). */
export function overnightHours(now: Date, tz: string, endHour = 7): number {
  const local = dateToLocalParts(now, tz); // { date: 'YYYY-MM-DD', time: 'HH:MM' }
  let target = localToDate(`${local.date}T${String(endHour).padStart(2, "0")}:00`, tz);
  while (target.getTime() - now.getTime() < 3.6e6) target = localToDate(nextDay(target, tz, endHour), tz);
  return Math.ceil((target.getTime() - now.getTime()) / 3.6e6);
}

function nextDay(d: Date, tz: string, hour: number) {
  const { date } = dateToLocalParts(new Date(d.getTime() + 26 * 3.6e6), tz);
  return `${date}T${String(hour).padStart(2, "0")}:00`;
}

export { normalizePlate };
