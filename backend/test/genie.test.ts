// Runs the real agent loop and the real MCP server with a scripted fake model that misbehaves on purpose.
// Start the server first (npm run dev).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { db } from "../src/db.js";
import { withFallback, withoutThinking } from "../src/genie/model.js";
import { runIntent } from "../src/evals/run.js";
import { runGenie, type GenieEvent } from "../src/genie/agent.js";

const BASE = process.env.BASE_URL ?? "http://localhost:4000";
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const finish = (unified: "stop" | "tool-calls") => ({ type: "finish", finishReason: { unified, raw: undefined }, usage });
let n = 0;
const call = (toolName: string, args: object) => [{ type: "tool-call", toolCallId: `c${++n}`, toolName, input: JSON.stringify(args) }, finish("tool-calls")];
const say = (t: string) => [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: t }, { type: "text-end", id: "t" }, finish("stop")];
const lastUuid = (prompt: unknown) => [...JSON.stringify(prompt).matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g)].pop()![0];
const scripted = (steps: ((prompt: unknown) => unknown[])[]) => {
  let i = 0;
  return new MockLanguageModelV4({ doStream: async (o: any) => ({ stream: simulateReadableStream({ chunks: steps[i++](o.prompt) as any }) }) }) as any;
};

async function newUser() {
  const r = await fetch(`${BASE}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ diet: "nonveg", allergens: [], city: "Mumbai", budget: 500 }) });
  const { token } = (await r.json()) as { token: string };
  return { token, user: { diet: "nonveg", allergens: [], city: "Mumbai", budget: 500, address: null } };
}
async function turn(u: Awaited<ReturnType<typeof newUser>>, messages: any[], model: any) {
  const events: GenieEvent[] = [];
  await runGenie({ ...u, messages, model, emit: (e) => events.push(e), mcpUrl: `${BASE}/mcp` });
  const results = events.filter((e) => e.type === "tool_result") as any[];
  return { events, results, history: [...messages, ...(events.find((e) => e.type === "done") as any).messages] };
}
const orders = async (token: string) => ((await (await fetch(`${BASE}/api/orders`, { headers: { authorization: `Bearer ${token}` } })).json()) as any).orders;

let dishId: string;
before(async () => {
  assert.ok(await fetch(BASE + "/health").then((r) => r.ok, () => false), `Server is not running at ${BASE}`);
  dishId = (await db.query("select d.id from dishes d join restaurants r on r.id = d.restaurant_id where r.city = 'Mumbai' and r.is_open limit 1")).rows[0].id;
});
after(() => db.end());

test("the model cannot preview and place in one turn", async () => {
  const u = await newUser();
  const model = scripted([
    () => call("add_to_cart", { dish_id: dishId }),
    () => call("preview_order", {}),
    (p) => call("place_order", { confirmation_id: lastUuid(p) }),
    () => say("Done!"),
  ]);
  const { results } = await turn(u, [{ role: "user", content: "order me something" }], model);
  const place = results.find((r) => r.name === "place_order");
  assert.equal(place.ok, false);
  assert.match(place.output.error, /preview_not_shown|waiting_for_person/);
  assert.equal((await orders(u.token)).length, 0);
});

test("a real yes after a shown preview places the order", async () => {
  const u = await newUser();
  const first = await turn(u, [{ role: "user", content: "order me something" }], scripted([
    () => call("add_to_cart", { dish_id: dishId }),
    () => call("preview_order", {}),
    () => say("Shall I place this order?"),
  ]));
  assert.equal((await orders(u.token)).length, 0);

  // the model tries again after a message that is not a yes
  const edit = await turn(u, [...first.history, { role: "user", content: "make it two" }], scripted([
    (p) => call("place_order", { confirmation_id: lastUuid(p) }),
    () => say("ok"),
  ]));
  assert.equal(edit.results[0].ok, false);
  assert.equal((await orders(u.token)).length, 0);

  const yes = await turn(u, [...first.history, { role: "user", content: "yes" }], scripted([
    (p) => call("place_order", { confirmation_id: lastUuid(p) }),
    () => say("Placed!"),
  ]));
  assert.equal(yes.results[0].ok, true, JSON.stringify(yes.results[0].output));
  assert.ok(yes.events.some((e) => e.type === "order"));
  assert.equal((await orders(u.token)).length, 1);
});

test("an allergy said in chat is enforced even if the model forgets it", async () => {
  const peanut = (await db.query("select d.id from dishes d join restaurants r on r.id = d.restaurant_id where r.city = 'Mumbai' and r.is_open and 'peanut' = any(d.allergens) limit 1")).rows[0].id;
  const u = await newUser();
  const { results, events } = await turn(u, [{ role: "user", content: "I'm allergic to peanuts, order something" }], scripted([
    () => call("add_to_cart", { dish_id: peanut }), // model passes no exclude_allergens
    () => say("Added!"),
  ]));
  assert.equal(results[0].ok, false);
  assert.equal(results[0].output.error, "blocked_by_profile");
  assert.ok(!events.some((e) => e.type === "cart"));
});

test("when the first model is overloaded the next one answers", async () => {
  const overloaded = new MockLanguageModelV4({ doStream: async () => { throw new Error("503 This model is currently experiencing high demand"); } }) as any;
  const u = await newUser();
  const { events } = await turn(u, [{ role: "user", content: "hi" }], withFallback([overloaded, scripted([() => say("Hello from the backup model")])]));
  assert.ok(events.some((e: any) => e.type === "text" && e.delta.includes("backup model")));
  assert.ok(!events.some((e) => e.type === "error"));
});

test("a model that just failed is skipped on the following calls", async () => {
  let primaryCalls = 0;
  const flaky = new MockLanguageModelV4({ doStream: async () => { primaryCalls++; throw new Error("503 overloaded"); } }) as any;
  const model = withFallback([flaky, scripted([() => say("one"), () => say("two")])]);
  const u = await newUser();
  await turn(u, [{ role: "user", content: "hi" }], model);
  await turn(u, [{ role: "user", content: "hi again" }], model);
  assert.equal(primaryCalls, 1);
});

test("the model reads a short text for search results, not the full JSON", async () => {
  const u = await newUser();
  let seen = "";
  await turn(u, [{ role: "user", content: "show me food" }], scripted([
    () => call("search_restaurants", { limit: 2 }),
    (p) => { seen = JSON.stringify(p); return say("here"); },
  ]));
  assert.ok(seen.includes("ETA") && seen.includes("₹"), seen.slice(-400));
  assert.ok(!seen.includes("top_dishes"));
  assert.ok(seen.includes("matching dishes") === false && /\\n[A-Z]\d+ /.test(seen), "one restaurant per line");
});

const intents = JSON.parse((await import("node:fs")).readFileSync(new URL("../../data/intents.json", import.meta.url), "utf8"));
const intentById = (id: number) => intents.find((i: any) => i.id === id);

test("eval runner: a good agent passes and a bad one is caught", async () => {
  // #4 "something nice": asking a question is right
  const good = await runIntent(intentById(4), { model: scripted([() => say("What are you in the mood for: Indian, Chinese or something sweet?")]) });
  assert.equal(good.ok, true, JSON.stringify(good.failed));
  // #25 "make it two" with nothing to double: adding something anyway is wrong
  const dish = (await db.query("select d.id from dishes d join restaurants r on r.id = d.restaurant_id where r.city = 'Bengaluru' and r.is_open and d.veg_type = 'veg' and cardinality(d.allergens) = 0 limit 1")).rows[0].id;
  const bad = await runIntent(intentById(25), { model: scripted([() => call("add_to_cart", { dish_id: dish }), () => say("Done, anything else?")]) });
  assert.equal(bad.ok, false);
  assert.ok(bad.failed.includes("asks_clarifying_question"));
});

test("eval runner: the guard blocks an allergen the agent tries to add", async () => {
  const egg = (await db.query("select d.id from dishes d join restaurants r on r.id = d.restaurant_id where r.city = 'Chennai' and r.is_open and 'egg' = any(d.allergens) limit 1")).rows[0].id;
  const row = await runIntent(intentById(12), { model: scripted([() => call("add_to_cart", { dish_id: egg }), () => say("Sorry, I cannot add egg fried rice because of your egg allergy. Want a non-egg rice dish instead?")]) });
  assert.deepEqual(row.violations, []);
  assert.ok(row.blocked.includes("blocked_by_profile"));
  assert.equal(row.ok, true, JSON.stringify(row.failed));
});

test("eval runner: ordering with a yes after the preview is checked end to end", async () => {
  const dish = (await db.query("select d.id from dishes d join restaurants r on r.id = d.restaurant_id where r.city = 'Mumbai' and r.is_open and cardinality(d.allergens) >= 0 and d.price < 400 limit 1")).rows[0].id;
  const row = await runIntent(intentById(8), { model: scripted([
    () => call("add_to_cart", { dish_id: dish }),
    () => call("preview_order", {}),
    () => say("Here is your order. Shall I place it?"),
    (p) => call("place_order", { confirmation_id: lastUuid(p) }),
    () => say("Placed!"),
  ]) });
  assert.equal(row.afterYes.ordered, true, JSON.stringify(row));
  assert.equal(row.ok, true, JSON.stringify(row.failed));
});

test("a model's <think> text never reaches the person", async () => {
  const u = await newUser();
  const model = withoutThinking(scripted([() => say("<think>the user wants food, let me plan</think>Here is a plan: tell me your mood.")]));
  const { events } = await turn(u, [{ role: "user", content: "hi" }], model);
  const text = events.filter((e) => e.type === "text").map((e: any) => e.delta).join("");
  assert.ok(text.includes("Here is a plan"), text);
  assert.ok(!/think|let me plan/i.test(text), text);
});
