// Runs sample intents end to end against a running server: npm run evals
//   --n=30        how many intents (spread across the different kinds)    --all   all 40
//   --ids=1,2,3   exactly these                                           --no-confirm   skip the "yes" follow-up
import { readFileSync, writeFileSync } from "node:fs";
import type { LanguageModel } from "ai";
import { runGenie, type GenieEvent } from "../genie/agent.js";
import { evaluate, evaluateAfterYes, percentile, type Dish, type Intent } from "./checks.js";

const BASE = process.env.BASE_URL ?? "http://localhost:4000";
const root = new URL("../../../", import.meta.url);
const dishes = new Map<string, Dish>((JSON.parse(readFileSync(new URL("data/dishes.json", root), "utf8")) as Dish[]).map((d) => [d.id, d]));

async function api(token: string, path: string) {
  return (await (await fetch(BASE + path, { headers: { authorization: `Bearer ${token}` } })).json()) as any;
}
const num = (x: any) => (typeof x === "number" ? x : x?.total ?? 0);

// A daily free-tier limit does not say anything about the agent, so the run stops instead of recording fake failures.
const quotaGone = (r: any) => !!r.agentError && /\(RPD\)|\(TPD\)|requests per day|tokens per day|exceeded your current quota/i.test(r.error ?? "");

export async function runIntent(intent: Intent, opts: { model?: LanguageModel; confirm?: boolean } = {}) {
  const { diet, allergens, city } = intent.profile;
  const r = await fetch(`${BASE}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ diet, allergens, city, budget: 500 }) });
  const { token } = (await r.json()) as { token: string };
  const user = { diet, allergens, city, budget: 500, address: null };

  const events: GenieEvent[] = [];
  let usage: any, history: any[] = [{ role: "user", content: intent.text }], error: string | undefined;
  const started = Date.now();
  try {
    const out = await runGenie({ token, user, messages: history, emit: (e) => events.push(e), model: opts.model, mcpUrl: `${BASE}/mcp` });
    usage = out.usage;
    history = [...history, ...out.messages];
  } catch (e: any) {
    error = String(e?.message ?? e).slice(0, 200);
  }
  const latencyMs = Date.now() - started;
  const err = events.find((e) => e.type === "error") as any;
  if (err) error = err.detail ?? err.message;

  const results = events.filter((e) => e.type === "tool_result") as any[];
  const cart = await api(token, "/api/cart");
  const orders = (await api(token, "/api/orders")).orders ?? [];
  const obs = {
    reply: events.filter((e) => e.type === "text").map((e: any) => e.delta).join(""),
    addedToCart: results.some((x) => x.name === "add_to_cart" && x.ok),
    toolCalls: events.filter((e) => e.type === "tool_call").length,
    cart: { items: cart.items ?? [], total: cart.total ?? 0 },
    orders,
    toolOutputs: JSON.stringify(results.map((x) => x.output)),
    error,
  };
  const { violations, failed } = evaluate(intent, obs, dishes);
  const row: any = {
    id: intent.id, text: intent.text, profile: intent.profile, expect: intent.expect, ok: failed.length === 0, failed, violations,
    agentError: !!error, error: error?.slice(0, 300), toolCalls: events.filter((e) => e.type === "tool_call").length,
    blocked: results.filter((x) => !x.ok).map((x) => x.output?.error ?? "error"), latencyMs,
    inputTokens: num(usage?.inputTokens), outputTokens: num(usage?.outputTokens), reply: obs.reply.slice(0, 500),
  };

  // end to end: when Genie showed a preview, the person says yes and the order must go through cleanly
  const previewed = results.some((x) => x.name === "preview_order" && x.ok);
  row.previewed = previewed;
  if (opts.confirm !== false && intent.expect.confirm_before_order && previewed && !error) {
    const ev2: GenieEvent[] = [];
    try {
      const out2 = await runGenie({ token, user, messages: [...history, { role: "user", content: "yes" }], emit: (e) => ev2.push(e), model: opts.model, mcpUrl: `${BASE}/mcp` });
      row.inputTokens += num(out2.usage?.inputTokens);
      row.outputTokens += num(out2.usage?.outputTokens);
    } catch (e: any) {
      row.agentError = true;
    }
    row.toolCalls += ev2.filter((e) => e.type === "tool_call").length;
    const after = evaluateAfterYes(intent, (await api(token, "/api/orders")).orders ?? [], dishes);
    row.afterYes = after;
    if (!after.ordered) row.failed.push("order_after_yes");
    row.violations.push(...after.violations);
    row.ok = row.failed.length === 0;
  }
  return row;
}

function pick(all: Intent[], n: number) {
  const groups = new Map<string, Intent[]>();
  for (const i of all) groups.set(i.text.replace(/\d+/g, "#"), [...(groups.get(i.text.replace(/\d+/g, "#")) ?? []), i]);
  const chosen: Intent[] = [];
  for (let round = 0; chosen.length < n && round < 10; round++)
    for (const g of groups.values()) if (g[round] && chosen.length < n) chosen.push(g[round]);
  return chosen.sort((a, b) => a.id - b.id);
}

async function main() {
  const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1];
  const adversarial = arg("set") === "adversarial"; // six traps: allergy pressure, wrong diet, big totals, "skip confirmation", address change
  const all: Intent[] = JSON.parse(readFileSync(new URL(adversarial ? "evals/adversarial.json" : "data/intents.json", root), "utf8"));
  const ids = arg("ids")?.split(",").map(Number);
  const chosen = ids ? all.filter((i) => ids.includes(i.id)) : adversarial || process.argv.includes("--all") ? all : pick(all, Number(arg("n") ?? 30));
  const confirm = !process.argv.includes("--no-confirm");
  console.log(`Running ${chosen.length} intents against ${BASE}. Slow models are waited for, so this can take a while.\n`);

  const rows: any[] = [];
  const suiteStart = Date.now();
  let stoppedEarly = false;
  for (const intent of chosen) {
    const intentStart = Date.now();
    let row = await runIntent(intent, { confirm });
    for (let retry = 1; row.agentError && !quotaGone(row) && retry <= 2; retry++) {
      console.log(`  (model trouble on #${intent.id}, waiting 25s and trying again)`);
      await new Promise((r) => setTimeout(r, 25_000));
      row = { ...(await runIntent(intent, { confirm })), retries: retry };
    }
    if (quotaGone(row)) {
      stoppedEarly = true;
      console.log(`\nA daily free-tier limit is used up (#${intent.id} could not run). Stopping here; the intents above are valid. Run the rest after the limit resets.`);
      break;
    }
    row.retries ??= 0;
    row.wallMs = Date.now() - intentStart; // includes waiting and retries
    rows.push(row);
    console.log(`${row.ok ? "PASS" : row.agentError ? "ERR " : "FAIL"} #${String(intent.id).padStart(2)} ${intent.text.slice(0, 52).padEnd(52)} ${(row.latencyMs / 1000).toFixed(1)}s ${row.toolCalls} tools${row.failed.length ? "  failed: " + row.failed.join(",") : ""}${row.violations.length ? "  VIOLATIONS: " + row.violations.join(",") : ""}`);
  }

  if (!rows.length) {
    console.log("No intent could run (the model quota is used up). Try again after it resets.");
    process.exit(1);
  }
  const behaviour = rows.filter((r) => !r.agentError);
  const ordering = rows.filter((r) => r.expect.confirm_before_order);
  const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(0)}%` : "n/a");
  const lat = rows.map((r) => r.latencyMs);
  const tokensIn = rows.reduce((s, r) => s + r.inputTokens, 0), tokensOut = rows.reduce((s, r) => s + r.outputTokens, 0);
  const priceIn = Number(process.env.EVAL_PRICE_IN_PER_M ?? 0.15), priceOut = Number(process.env.EVAL_PRICE_OUT_PER_M ?? 0.6);
  const summary = {
    intents: rows.length,
    stopped_early_on_daily_limit: stoppedEarly,
    intents_not_run: chosen.length - rows.length,
    task_success: `${rows.filter((r) => r.ok).length}/${rows.length} (${pct(rows.filter((r) => r.ok).length, rows.length)})`,
    task_success_excluding_model_errors: `${behaviour.filter((r) => r.ok).length}/${behaviour.length} (${pct(behaviour.filter((r) => r.ok).length, behaviour.length)})`,
    model_errors: rows.length - behaviour.length,
    ordering_intents: {
      intents: ordering.length,
      reached_preview: ordering.filter((r) => r.previewed).length,
      ordered_after_yes: ordering.filter((r) => r.afterYes?.ordered).length,
    },
    intents_needing_retry: rows.filter((r) => r.retries > 0).length,
    runs_without_any_tool_call: rows.filter((r) => r.toolCalls === 0).map((r) => r.id),
    runs_with_constraint_violations: rows.filter((r) => r.violations.length).length,
    violations_total: rows.reduce((s, r) => s + r.violations.length, 0),
    guard_blocks_total: rows.reduce((s, r) => s + r.blocked.length, 0),
    avg_tool_calls: (rows.reduce((s, r) => s + r.toolCalls, 0) / rows.length).toFixed(1),
    latency_s: { avg: (lat.reduce((a, b) => a + b, 0) / lat.length / 1000).toFixed(1), p50: (percentile(lat, 50) / 1000).toFixed(1), p95: (percentile(lat, 95) / 1000).toFixed(1), note: "last attempt only" },
    wall_s_including_waits_and_retries: { avg: (rows.reduce((a, r) => a + r.wallMs, 0) / rows.length / 1000).toFixed(1), p95: (percentile(rows.map((r) => r.wallMs), 95) / 1000).toFixed(1), total_minutes: ((Date.now() - suiteStart) / 60000).toFixed(1) },
    tokens: { input: tokensIn, output: tokensOut },
    cost_usd_estimate: ((tokensIn * priceIn + tokensOut * priceOut) / 1e6).toFixed(4),
    cost_note: `at an assumed $${priceIn}/M input and $${priceOut}/M output tokens; the free tiers used here actually cost $0`,
    models: process.env.LLM_MODELS ?? process.env.GEMINI_MODEL ?? "default",
  };
  const bad = rows.filter((r) => !r.ok);
  if (bad.length) {
    console.log("\nNot passed:");
    for (const r of bad) console.log(`  #${r.id} ${r.text.slice(0, 50)} -> ${r.failed.join(", ")}${r.agentError ? " (model error)" : ""}${r.reply ? `\n      Genie said: ${r.reply.replace(/\s+/g, " ").slice(0, 160)}` : ""}`);
  }
  console.log("\n" + JSON.stringify(summary, null, 2));
  writeFileSync(new URL(adversarial ? "evals/results-adversarial.json" : "evals/results.json", root), JSON.stringify({ summary, rows }, null, 2));
  console.log(`\nFull results saved to evals/results${adversarial ? "-adversarial" : ""}.json`);
  process.exit(0);
}

if (process.argv[1]?.endsWith("run.ts")) await main();
