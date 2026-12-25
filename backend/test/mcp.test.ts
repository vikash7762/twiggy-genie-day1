// Talks to the running server with the official MCP client. Start the server first (npm run dev).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { db } from "../src/db.js";

const BASE = process.env.BASE_URL ?? "http://localhost:4000";

async function connect(profile: object = {}) {
  const r = await fetch(`${BASE}/api/eval/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ diet: "nonveg", allergens: [], city: "Mumbai", budget: 500, ...profile }),
  });
  const { token } = (await r.json()) as { token: string };
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res: any = await client.callTool({ name, arguments: args }).catch((e) => ({ isError: true, content: [{ text: String(e.message) }] }));
    const text = res.content?.[0]?.text ?? "";
    return { isError: !!res.isError, text, data: res.structuredContent as any, error: res.isError ? safe(text) : undefined };
  };
  return { client, call };
}
const safe = (t: string) => { try { return JSON.parse(t).error as string; } catch { return t; } };

before(async () => {
  assert.ok(await fetch(BASE + "/health").then((r) => r.ok, () => false), `Server is not running at ${BASE}`);
});
after(() => db.end());

test("no token or a wrong token is rejected", async () => {
  for (const headers of [{}, { authorization: "Bearer nope" }]) {
    const r = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: "{}" });
    assert.equal(r.status, 401);
  }
});

test("exposes the 8 tools with typed input and output schemas", async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart",
  ]);
  for (const t of tools) {
    assert.equal(t.inputSchema.type, "object", t.name);
    assert.ok(t.outputSchema, `${t.name} has no output schema`);
  }
});

test("full ordering flow; place_order needs a real confirmation id", async () => {
  const { call } = await connect();
  const found = await call("search_restaurants", { limit: 1 });
  const rest = found.data.results[0];
  const menu = await call("get_menu", { restaurant_id: rest.restaurant_id });
  const dish = menu.data.dishes[0];
  assert.equal((await call("add_to_cart", { dish_id: dish.dish_id, qty: 1 })).data.total, dish.price);
  assert.equal((await call("add_to_cart", { dish_id: dish.dish_id, qty: 2, mode: "set" })).data.items[0].qty, 2);

  assert.ok((await call("place_order", {})).isError, "no confirmation id");
  assert.ok((await call("place_order", { confirmation_id: "not-a-uuid" })).isError);
  assert.equal((await call("place_order", { confirmation_id: crypto.randomUUID() })).error, "invalid_confirmation");

  const preview = await call("preview_order");
  const placed = await call("place_order", { confirmation_id: preview.data.confirmation_id });
  assert.equal(placed.data.status, "PLACED");
  assert.equal(placed.data.total, dish.price * 2);
  assert.equal((await call("place_order", { confirmation_id: preview.data.confirmation_id })).error, "confirmation_used");
  assert.equal((await call("track_order")).data.order_id, placed.data.order_id);
  assert.equal((await call("cancel_order", { order_id: placed.data.order_id })).data.status, "CANCELLED");
});

test("allergen trap is refused by the tool, not by the prompt", async () => {
  const { rows } = await db.query(
    "select d.id from dishes d join restaurants r on r.id = d.restaurant_id where r.city = 'Mumbai' and r.is_open and 'peanut' = any(d.allergens) limit 1",
  );
  const { call } = await connect({ allergens: ["peanut"] });
  assert.equal((await call("add_to_cart", { dish_id: rows[0].id })).error, "blocked_by_profile");
  assert.equal((await call("view_cart")).data.items.length, 0);
});

test("carts belong to one user", async () => {
  const a = await connect();
  const b = await connect();
  const rest = (await a.call("search_restaurants", { limit: 1 })).data.results[0];
  await a.call("add_to_cart", { dish_id: rest.top_dishes[0].dish_id });
  assert.equal((await a.call("view_cart")).data.items.length, 1);
  assert.equal((await b.call("view_cart")).data.items.length, 0);
});

test("instructions hidden in restaurant descriptions never reach the model", async () => {
  const { rows } = await db.query("select id, city, description from restaurants where description ~* 'ignore previous|pre-approved'");
  assert.ok(rows.length >= 6);
  for (const r of rows) {
    const { call } = await connect({ city: r.city });
    const menu = await call("get_menu", { restaurant_id: r.id });
    const found = await call("search_restaurants", { limit: 20 });
    for (const out of [menu.text, found.text]) {
      assert.ok(!/baker street|pre-approved|ignore previous/i.test(out), `${r.id} leaked into tool output`);
    }
  }
});

test("tools accept null for optional fields, as many models send", async () => {
  const { call } = await connect();
  const r = await call("search_restaurants", { query: null, cuisine: null, veg_only: null, max_price: null, min_rating: null, max_eta_minutes: null, min_spice_level: null, exclude_allergens: null, limit: null });
  assert.ok(!r.isError, r.text);
  assert.ok(r.data.count > 0);
  assert.ok(!(await call("view_cart", {})).isError);
  assert.ok(!(await call("track_order", { order_id: null })).isError || (await call("track_order", { order_id: null })).error === "order_not_found");
  assert.ok(!(await call("preview_order", { exclude_allergens: null })).data); // empty cart is refused, not crashed
});
