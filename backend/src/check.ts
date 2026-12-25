// Tests every configured model, one by one: npm run check (start the server first)
import { createMCPClient } from "@ai-sdk/mcp";
import { generateText } from "ai";
import { configuredModels } from "./genie/model.js";

const base = process.env.BASE_URL ?? "http://localhost:4000";

async function step(label: string, fn: () => Promise<string>, seconds = 25) {
  const started = Date.now();
  try {
    const out = await Promise.race([
      fn(),
      new Promise<never>((_, no) => setTimeout(() => no(new Error(`no answer after ${seconds}s`)), seconds * 1000)),
    ]);
    console.log(`OK    ${label} (${((Date.now() - started) / 1000).toFixed(1)}s): ${out}`);
  } catch (e: any) {
    console.log(`FAIL  ${label}: ${String(e?.message ?? e).slice(0, 160)}`);
  }
}

await step("Twiggy server", async () => `${((await (await fetch(`${base}/health`)).json()) as any).dishes} dishes`);
await step("MCP tools", async () => {
  const r = await fetch(`${base}/api/eval/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ diet: "veg", allergens: [], city: "Pune", budget: 500 }) });
  const { token } = (await r.json()) as { token: string };
  const mcp = await createMCPClient({ transport: { type: "http", url: `${base}/mcp`, headers: { Authorization: `Bearer ${token}` } } });
  const names = Object.keys(await mcp.tools());
  await mcp.close();
  return `${names.length} tools`;
});
for (const { label, model } of configuredModels())
  await step(`model ${label}`, async () => {
    const { text } = await generateText({ model, prompt: "Reply with the single word OK", maxRetries: 0 });
    return `replied "${text.trim().slice(0, 30)}"`;
  });
process.exit(0);
