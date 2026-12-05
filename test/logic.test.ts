import { test } from "node:test";
import assert from "node:assert/strict";
import { matchVehicle } from "../src/store.ts";
import { resolveUnit, localToDate, dateToLocalParts, ceilQuarter } from "../src/util.ts";
import { summarizePermits, isoDurationToHours } from "../src/propertyboss.ts";

const V = [
  { id: "1", nickname: "my mustang", plate: "7ABC123", description: "red Ford Mustang" },
  { id: "2", nickname: "mom's car", plate: "8XYZ999", description: "yellow Honda Fit" },
  { id: "3", nickname: "work truck", plate: "5TRK001", description: "white Ford F-150" },
];

test("nickname, description and plate matching", () => {
  assert.equal(matchVehicle(V, "my mustang").match?.plate, "7ABC123");
  assert.equal(matchVehicle(V, "the Mustang").match?.plate, "7ABC123");
  assert.equal(matchVehicle(V, "yellow car").match?.plate, "8XYZ999");
  assert.equal(matchVehicle(V, "7abc 123").match?.plate, "7ABC123");
  assert.equal(matchVehicle(V, "mom's car").match?.plate, "8XYZ999");
  const ford = matchVehicle(V, "the ford");
  assert.equal(ford.match, undefined);
  assert.equal(ford.candidates.length, 2);
  assert.equal(matchVehicle(V, "blue tesla").candidates.length, 0);
});

test("unit parsing", () => {
  const units = { BLD14UNIT20: "BLD14 UNIT#20", BLD4UNIT10: "BLD4 UNIT#10", OFFICE: "OFFICE" };
  assert.equal(resolveUnit("Building 14 unit 20", units)?.key, "BLD14UNIT20");
  assert.equal(resolveUnit("bld14 unit#20", units)?.key, "BLD14UNIT20");
  assert.equal(resolveUnit("14-20", units)?.key, "BLD14UNIT20");
  assert.equal(resolveUnit("office", units)?.key, "OFFICE");
  assert.equal(resolveUnit("Building 99 unit 1", units), null);
});

test("Pacific time conversion across DST", () => {
  const tz = "America/Los_Angeles";
  assert.equal(localToDate("2026-12-06T19:00", tz).toISOString(), "2026-12-07T03:00:00.000Z");
  assert.equal(localToDate("2026-07-04T09:30", tz).toISOString(), "2026-07-04T16:30:00.000Z");
  assert.deepEqual(dateToLocalParts(new Date("2026-12-07T03:00:00Z"), tz), { date: "2026-12-06", time: "19:00" });
  assert.equal(ceilQuarter(new Date("2026-12-07T03:01:00Z")).toISOString(), "2026-12-07T03:15:00.000Z");
});

test("permit summaries and durations", () => {
  const now = new Date("2026-12-05T20:00:00Z");
  const d = {
    vehicles: { items: { v1: { display: "7ABC123" } } },
    permits: {
      items: {
        a: { id: "a", title: "Guest Parking", vehicle: "v1", valid: { from: "2026-12-05T19:00:00Z", to: "2026-12-05T23:00:00Z" }, url: "u" },
        b: { id: "b", title: "Guest Parking", vehicle: "v1", valid: { from: "2026-12-06T19:00:00Z", to: "2026-12-06T23:00:00Z" }, url: "u" },
        c: { id: "c", title: "Guest Parking", vehicle: "v1", revoked: { title: "Revoked" }, valid: { from: "2026-12-05T10:00:00Z", to: "2026-12-05T11:00:00Z" }, url: "u" },
      },
    },
  };
  const s = Object.fromEntries(summarizePermits(d, now).map((p) => [p.id, p.status]));
  assert.deepEqual(s, { a: "active", b: "upcoming", c: "cancelled" });
  assert.equal(isoDurationToHours("P1DT6H54.277S"), 30.02);
  assert.equal(isoDurationToHours("PT19H59M5.723S"), 19.98);
});

import { z, objectSchema, parseObject } from "../src/schema.ts";

test("schema helper validates and emits JSON Schema", () => {
  const shape = {
    vehicle: z.string(),
    hours: z.number().int().min(1).max(48),
    email: z.string().email().optional(),
    life: z.oneOf([4, 24] as const).default(24),
    confirm: z.boolean().default(false),
  };
  assert.deepEqual(objectSchema(shape).required, ["vehicle", "hours"]);
  assert.deepEqual(parseObject(shape, { vehicle: " my mustang ", hours: 3 }), { vehicle: "my mustang", hours: 3, email: undefined, life: 24, confirm: false });
  assert.throws(() => parseObject(shape, { vehicle: "x", hours: 49 }), /<= 48/);
  assert.throws(() => parseObject(shape, { vehicle: "x", hours: 2.5 }), /whole number/);
  assert.throws(() => parseObject(shape, { hours: 2 }), /vehicle is required/);
  assert.throws(() => parseObject(shape, { vehicle: "x", hours: 2, email: "nope" }), /email/);
  assert.throws(() => parseObject(shape, { vehicle: "x", hours: 2, extra: 1 }), /unknown argument/);
});
