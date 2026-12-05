/** Unit names, time zones and durations. */

/**
 * Turn "Building 14 unit 20", "bld14 unit#20", "14-20" or "BLD14UNIT20"
 * into the site's unit key, checked against the site's unit list.
 */
export function resolveUnit(input: string, units: Record<string, string>): { key: string; display: string } | null {
  const raw = input.trim();
  const compact = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  for (const [k, d] of Object.entries(units)) {
    if (k.toUpperCase() === compact || d.toUpperCase().replace(/[^A-Z0-9]/g, "") === compact) return { key: k, display: d };
  }
  const nums = raw.match(/\d+/g);
  if (nums && nums.length === 2) {
    const key = `BLD${parseInt(nums[0], 10)}UNIT${nums[1]}`;
    if (units[key]) return { key, display: units[key] };
  }
  return null;
}

/** Minutes east of UTC for a zone at an instant (e.g. -480 for PST). */
export function tzOffsetMinutes(tz: string, at: Date): number {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60000);
}

/** Local wall time "YYYY-MM-DDTHH:MM" in `tz` -> Date. */
export function localToDate(local: string, tz: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})/.exec(local.trim());
  if (!m) throw new Error(`Start must look like 2026-12-06T19:00 (local time). Got "${local}".`);
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  let off = tzOffsetMinutes(tz, new Date(guess));
  let t = guess - off * 60000;
  off = tzOffsetMinutes(tz, new Date(t));
  t = guess - off * 60000;
  return new Date(t);
}

/** Date -> { date: "YYYY-MM-DD", time: "HH:MM" } in `tz`. */
export function dateToLocalParts(d: Date, tz: string) {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

export function fmt(d: Date | string, tz: string) {
  const x = typeof d === "string" ? new Date(d) : d;
  if (isNaN(x.getTime())) return String(d);
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(x);
}

/** Round up to the next 15-minute step (the web form only offers those). */
export function ceilQuarter(d: Date) {
  const q = 15 * 60000;
  return new Date(Math.ceil(d.getTime() / q) * q);
}

export function hoursToIso(h: number) {
  return `PT${h}H`;
}

export function isoHours(iso: string) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?)?/.exec(iso || "");
  return m ? (+(m[1] || 0)) * 24 + +(m[2] || 0) : 0;
}

export function maskPhone(p: string) {
  return p.replace(/\d(?=\d{4})/g, "•");
}
