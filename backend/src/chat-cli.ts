// Talk to Genie from the terminal: npm run chat -- veg Bengaluru peanut
import readline from "node:readline/promises";

const [diet = "veg", city = "Bengaluru", allergens = ""] = process.argv.slice(2);
const base = process.env.BASE_URL ?? "http://localhost:4000";
const { token } = (await (await fetch(`${base}/api/eval/token`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ diet, city, allergens: allergens.split(",").filter(Boolean), budget: 500 }),
})).json()) as { token: string };
console.log(`Genie (${diet}, ${city}, allergies: ${allergens || "none"}). Type your order, Ctrl+C to quit.\n`);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
let history: unknown[] = [];
for (;;) {
  const line = await rl.question("you> ");
  if (!line.trim()) continue;
  const sent = [...history, { role: "user", content: line }];
  const res = await fetch(`${base}/api/genie/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ messages: sent }),
  });
  const t0 = Date.now();
  const at = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;
  let firstText = true;
  process.stdout.write("genie> ");
  let buffer = "";
  try {
  for await (const chunk of res.body as any) {
    buffer += Buffer.from(chunk).toString();
    const frames = buffer.split("\n\n");
    buffer = frames.pop()!;
    for (const f of frames) {
      const e = JSON.parse(f.replace(/^data: /, ""));
      if (e.type === "text") {
        if (firstText) process.stdout.write(`\n  [${at()} model starts answering]\n`);
        firstText = false;
        process.stdout.write(e.delta);
      }
      else if (e.type === "tool_call") console.log(`\n  [${at()}] [tool] ${e.name}(${JSON.stringify(e.args)})`);
      else if (e.type === "tool_result") console.log(`  [${at()}] [${e.ok ? "ok" : "blocked"}] tool took ${e.ms} ms ${e.ok ? "" : JSON.stringify(e.output)}`);
      else if (e.type === "cart") console.log(`  [cart] ${e.cart.items.length} item(s), total ₹${e.cart.total}`);
      else if (e.type === "error") console.log(`\n  [error] ${e.message}${e.detail ? `\n  reason: ${e.detail}` : ""}`);
      else if (e.type === "done") {
        history = [...sent, ...e.messages];
        console.log(`\n  [${at()}] done`);
      }
    }
  }
  } catch (err: any) {
    console.log(`\n  [connection lost] ${err?.cause?.message ?? err?.message}. Look at the server terminal for the reason.`);
  }
  console.log("\n");
}
