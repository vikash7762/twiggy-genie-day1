import assert from "node:assert/strict";
import { test } from "node:test";
import { isOpen } from "../src/delivery.js";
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
