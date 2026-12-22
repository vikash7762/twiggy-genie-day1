// Integration tests. Run the server first (npm run dev), then: npm run test:api
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { db } from "../src/db.js";

const BASE = process.env.BASE_URL ?? "http://localhost:4000";

async function api(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function newUser(profile: object = {}) {
  const r = await api("POST", "/api/eval/token", undefined, { diet: "nonveg", allergens: [], city: "Mumbai", budget: 500, ...profile });
  assert.equal(r.status, 200);
  return r.body.token as string;
}

// an open dish in Mumbai matching a condition on its row
async function dish(where = "true") {
  const { rows } = await db.query(
    `select d.id, d.price from dishes d join restaurants r on r.id = d.restaurant_id
     where r.city = 'Mumbai' and r.is_open and ${where} order by d.id limit 1`,
  );
  assert.ok(rows[0], "test data missing");
  return rows[0] as { id: string; price: number };
}

before(async () => {
  const up = await fetch(BASE + "/health").then((r) => r.ok, () => false);
  assert.ok(up, `Server is not running at ${BASE}`);
});
after(() => db.end());

test("closed restaurant cannot take an order", async () => {
  const { rows } = await db.query(
    "select d.id from dishes d join restaurants r on r.id = d.restaurant_id where r.city = 'Mumbai' and not r.is_open limit 1",
  );
  const t = await newUser();
  const r = await api("POST", "/api/cart/items", t, { dish_id: rows[0].id });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, "restaurant_closed");
});

test("allergen and diet are blocked in code", async () => {
  const dairy = await dish("'dairy' = any(d.allergens)");
  const egg = await dish("d.veg_type = 'egg'");
  const meat = await dish("d.veg_type = 'nonveg'");
  const a = await newUser({ allergens: ["dairy"] });
  assert.equal((await api("POST", "/api/cart/items", a, { dish_id: dairy.id })).body.error, "blocked_by_profile");
  const v = await newUser({ diet: "veg" });
  assert.equal((await api("POST", "/api/cart/items", v, { dish_id: egg.id })).status, 422);
  assert.equal((await api("POST", "/api/cart/items", v, { dish_id: meat.id })).status, 422);
  // an allergy mentioned in chat can be added per call
  const plain = await dish("'soy' = any(d.allergens)");
  const n = await newUser();
  assert.equal((await api("POST", "/api/cart/items", n, { dish_id: plain.id, exclude_allergens: ["soy"] })).status, 422);
});

test("preview, place, replay, isolation, cancel", async () => {
  const d = await dish();
  const t = await newUser();
  await api("POST", "/api/cart/items", t, { dish_id: d.id, qty: 1 });
  const two = await api("POST", "/api/cart/items", t, { dish_id: d.id, qty: 2, mode: "set" });
  assert.equal(two.body.items[0].qty, 2);

  assert.equal((await api("POST", "/api/orders", t, { confirmation_id: crypto.randomUUID() })).body.error, "invalid_confirmation");
  const p = await api("POST", "/api/orders/preview", t, {});
  const id = p.body.confirmation_id;
  const placed = await api("POST", "/api/orders", t, { confirmation_id: id });
  assert.equal(placed.status, 201);
  assert.equal(placed.body.total, d.price * 2);
  assert.equal(placed.body.status, "PLACED");
  assert.equal((await api("POST", "/api/orders", t, { confirmation_id: id })).body.error, "confirmation_used");

  const other = await newUser();
  assert.equal((await api("GET", `/api/orders/${placed.body.order_id}`, other)).status, 404);
  assert.equal((await api("GET", "/api/orders/latest", t)).status, 200);
  assert.equal((await api("POST", `/api/orders/${placed.body.order_id}/cancel`, t)).body.status, "CANCELLED");
});

test("changed cart or expired confirmation cannot be placed", async () => {
  const d = await dish();
  const t = await newUser();
  await api("POST", "/api/cart/items", t, { dish_id: d.id });
  const first = (await api("POST", "/api/orders/preview", t, {})).body.confirmation_id;
  await api("POST", "/api/cart/items", t, { dish_id: d.id }); // cart changes after preview
  assert.equal((await api("POST", "/api/orders", t, { confirmation_id: first })).body.error, "cart_changed");

  const second = (await api("POST", "/api/orders/preview", t, {})).body.confirmation_id;
  await db.query("update confirmations set expires_at = now() - interval '1 minute' where id = $1", [second]);
  assert.equal((await api("POST", "/api/orders", t, { confirmation_id: second })).body.error, "confirmation_expired");
});

test("totals above 2000 need a second acknowledgement", async () => {
  const d = await dish("d.price >= 100");
  const t = await newUser();
  await api("POST", "/api/cart/items", t, { dish_id: d.id, qty: Math.ceil(2100 / d.price) });
  const p = await api("POST", "/api/orders/preview", t, {});
  assert.equal(p.body.cart.needs_high_value_ack, true);
  const id = p.body.confirmation_id;
  assert.equal((await api("POST", "/api/orders", t, { confirmation_id: id })).body.error, "high_value_ack_required");
  assert.equal((await api("POST", "/api/orders", t, { confirmation_id: id, acknowledge_high_value: true })).status, 201);
});

test("one restaurant per cart", async () => {
  const a = await dish();
  const { rows } = await db.query(
    "select d.id from dishes d join restaurants r on r.id = d.restaurant_id where r.city = 'Mumbai' and r.is_open and r.id <> (select restaurant_id from dishes where id = $1) limit 1",
    [a.id],
  );
  const t = await newUser();
  await api("POST", "/api/cart/items", t, { dish_id: a.id });
  assert.equal((await api("POST", "/api/cart/items", t, { dish_id: rows[0].id })).body.error, "different_restaurant");
});
