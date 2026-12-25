import assert from "node:assert/strict";
import { test } from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { parseModelSpecs, withFallback } from "../src/genie/model.js";
import { checkPlaceOrder, extractAllergens, isApproval, type Msg } from "../src/genie/guards.js";

test("what counts as a yes", () => {
  for (const t of ["yes", "Yes!", "yes please", "ok", "haan", "kar do", "go ahead", "Confirm.", "yes place it", "Yes, place the order", "ok go ahead", "haan order kar do", "place it", "done", "yes please place the order now"]) assert.ok(isApproval(t), t);
  for (const t of ["yes but make it two", "no", "wait", "change the drink", "yes the 2nd one looks good to me", "", "what is the total?", "yes and add a coke", "order something spicy", "it", "ok make it two", "yes but cheaper"])
    assert.ok(!isApproval(t), t);
});

test("allergies stated in chat are picked up", () => {
  assert.deepEqual(extractAllergens(["I'm allergic to peanuts"]), ["peanut"]);
  assert.deepEqual(extractAllergens(["no dairy please"]), ["dairy"]);
  assert.deepEqual(extractAllergens(["soy free, no gluten"]).sort(), ["gluten", "soy"]);
  assert.ok(extractAllergens(["allergic to nuts"]).includes("peanut"));
  assert.deepEqual(extractAllergens(["I want paneer tikka"]), []); // a wish, not an allergy
});

const preview = (id: string, total: number): Msg => ({
  role: "tool",
  content: [{ type: "tool-result", toolName: "preview_order", output: { type: "json", value: { confirmation_id: id, cart: { total } } } }],
});
const user = (content: string): Msg => ({ role: "user", content });
const asst = (content: string): Msg => ({ role: "assistant", content });

test("place_order only after the person approves a preview they saw", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const shown = [user("order biryani"), preview(id, 400), asst("Shall I place it?")];
  assert.equal((checkPlaceOrder([...shown, user("make it two")], id) as any).error, "waiting_for_person");
  assert.equal((checkPlaceOrder(shown, id) as any).error, "waiting_for_person"); // model acting alone
  assert.equal((checkPlaceOrder([user("order"), preview(id, 400)], "x") as any).error, "preview_not_shown");
  assert.deepEqual(checkPlaceOrder([...shown, user("yes")], id), { ok: true, acknowledge: false });
  assert.equal((checkPlaceOrder([user("yes"), asst("ok")], id) as any).error, "preview_not_shown"); // a yes with no preview
});

test("totals above 2000 need two yes", () => {
  const id = "22222222-2222-4222-8222-222222222222";
  const first = [user("party order"), preview(id, 2500), asst("Place it?"), user("yes")];
  assert.equal((checkPlaceOrder(first, id) as any).error, "high_value_second_confirmation");
  const second = [...first, asst("It is ₹2500, sure?"), user("yes")];
  assert.deepEqual(checkPlaceOrder(second, id), { ok: true, acknowledge: true });
});

test("reads a preview saved in the SDK's own message format", () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const saved: Msg = {
    role: "tool",
    content: [{ type: "tool-result", toolName: "preview_order", output: { type: "content", value: [{ type: "text", text: JSON.stringify({ confirmation_id: id, cart: { total: 300 } }) }] } }],
  };
  assert.deepEqual(checkPlaceOrder([user("order"), saved, asst("Place it?"), user("yes")], id), { ok: true, acknowledge: false });
});

test("model list parsing", () => {
  assert.deepEqual(parseModelSpecs("gemini-3.5-flash, groq:llama-3.3-70b-versatile ,openrouter:meta/llama:free"), [
    { provider: "google", name: "gemini-3.5-flash" },
    { provider: "groq", name: "llama-3.3-70b-versatile" },
    { provider: "openrouter", name: "meta/llama:free" },
  ]);
});

test("when every model fails the error says why for each of them", async () => {
  const broken = (why: string) => new MockLanguageModelV4({ doStream: async () => { throw new Error(why); } }) as any;
  const model: any = withFallback([broken("first is out of quota"), broken("second is overloaded")]);
  await assert.rejects(() => model.doStream({ prompt: [] }), /first is out of quota.*second is overloaded/s);
});

test("an error reported inside the stream also moves on to the next model", async () => {
  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
  const failing = new MockLanguageModelV4({
    doStream: async () => ({ stream: simulateReadableStream({ chunks: [{ type: "stream-start", warnings: [] }, { type: "error", error: new Error("tool call validation failed") }] as any }) }),
  }) as any;
  const good = new MockLanguageModelV4({
    doStream: async () => ({ stream: simulateReadableStream({ chunks: [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "ok" }, { type: "text-end", id: "t" }, { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage }] as any }) }),
  }) as any;
  const model: any = withFallback([failing, good]);
  const { stream } = await model.doStream({ prompt: [] });
  const types: string[] = [];
  for await (const part of stream as any) types.push(part.type);
  assert.deepEqual(types, ["text-start", "text-delta", "text-end", "finish"]);
});

test("a model skipped because it failed recently is still named in the error", async () => {
  const broken = (why: string) => new MockLanguageModelV4({ doStream: async () => { throw new Error(why); } }) as any;
  const model: any = withFallback([broken("rate limit reached"), broken("overloaded")]);
  await assert.rejects(() => model.doStream({ prompt: [] }));
  await assert.rejects(() => model.doStream({ prompt: [] }), /resting\): rate limit reached/);
});

test("a short rate limit is waited out, not treated as an outage", async () => {
  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
  let calls = 0;
  const limited = (id: string) => new MockLanguageModelV4({
    modelId: id,
    doStream: async () => {
      if (++calls <= 2) throw new Error("Rate limit reached on tokens per minute (TPM): Limit 8000. Please try again in 0.3s.");
      return { stream: simulateReadableStream({ chunks: [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "hi" }, { type: "text-end", id: "t" }, { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage }] as any }) };
    },
  }) as any;
  const model: any = withFallback([limited("a"), limited("b")]);
  const started = Date.now();
  const { stream } = await model.doStream({ prompt: [] });
  const types: string[] = [];
  for await (const part of stream as any) types.push(part.type);
  assert.ok(types.includes("text-delta"));
  assert.ok(Date.now() - started >= 300, "it waited for the limit to clear");
  assert.equal(calls, 3);
});
