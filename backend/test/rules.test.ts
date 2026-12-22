import assert from "node:assert/strict";
import { test } from "node:test";
import { isOpen } from "../src/delivery.js";
import { orderStatus } from "../src/lifecycle.js";
import { isSafe } from "../src/policy.js";

const paneer = { veg_type: "veg", jain_friendly: false, allergens: ["dairy"] };

test("diet and allergen rules", () => {
  assert.equal(isSafe(paneer, "veg", []), true);
  assert.equal(isSafe(paneer, "veg", ["dairy"]), false);
  assert.equal(isSafe(paneer, "jain", []), false);
  assert.equal(isSafe({ ...paneer, veg_type: "egg" }, "veg", []), false);
});

test("closed and overnight restaurants", () => {
  process.env.CHECK_OPEN_HOURS = "true";
  const night = { is_open: true, open_hours: "18:00-02:00" };
  assert.equal(isOpen(night, new Date("2026-12-21T19:30:00Z")), true); // 01:00 IST
  assert.equal(isOpen(night, new Date("2026-12-21T06:30:00Z")), false); // 12:00 IST
  assert.equal(isOpen({ ...night, is_open: false }), false);
});

test("order status follows the database age, whatever the app clock says", () => {
  process.env.SIM_SPEED = "10";
  const o = { eta_minutes: 20, items: [{ prep_minutes: 10 }], cancelled_at: null };
  assert.equal(orderStatus({ ...o, age_seconds: -5 }), "PLACED"); // never crashes, even on odd values
  assert.equal(orderStatus({ ...o, age_seconds: 0 }), "PLACED");
  assert.equal(orderStatus({ ...o, age_seconds: 7 }), "ACCEPTED");
  assert.equal(orderStatus({ ...o, age_seconds: 200 }), "DELIVERED");
  assert.equal(orderStatus({ ...o, age_seconds: 200, cancelled_at: new Date() }), "CANCELLED");
});
