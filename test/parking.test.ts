import { test } from "node:test";
import assert from "node:assert/strict";
import { overnightHours } from "../src/parking.ts";

const tz = "America/Los_Angeles";

test("overnight runs to the next 7 AM local, in whole hours", () => {
  // 8:30 PM PST -> 7:00 AM = 10.5 h -> 11 h
  assert.equal(overnightHours(new Date("2026-12-10T20:30:00-08:00"), tz), 11);
  // 1:00 AM -> 7:00 AM same morning
  assert.equal(overnightHours(new Date("2026-12-11T01:00:00-08:00"), tz), 6);
  // 6:30 AM is under an hour before 7 -> next morning (24.5 -> 25)
  assert.equal(overnightHours(new Date("2026-12-11T06:30:00-08:00"), tz), 25);
  // 10:00 AM -> 7:00 AM next day = 21 h
  assert.equal(overnightHours(new Date("2026-12-11T10:00:00-08:00"), tz), 21);
  // Across the DST change (Mar 8 2026, 2 AM): 9 PM PST -> 7 AM PDT is 9 h
  assert.equal(overnightHours(new Date("2026-03-07T21:00:00-08:00"), tz), 9);
});
