import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type ErrorRequestHandler } from "express";
import { z } from "zod";
import { runGenie } from "./genie/agent.js";
import { buildMcpServer } from "./mcp.js";
import { checkPassword, hashPassword, newToken, requireUser, sha256 } from "./auth.js";
import { db } from "./db.js";
import { AppError, addItemSchema, addToCart, cancelOrder, clearCart, getMenu, listOrders, placeOrder, previewOrder, trackOrder, viewCart } from "./commerce.js";
import { search, searchRestaurants, searchSchema } from "./search.js";
import { createUser, location, profileSchema } from "./users.js";

const app = express();
// The Genie web app runs on another origin and sends a bearer token (no cookies), so any origin may call the API.
app.use((req, res, next) => {
  res.set({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS" });
  if (req.method === "OPTIONS") return void res.sendStatus(204);
  next();
});
app.use(express.json());

const credentials = z.object({ email: z.string().email().toLowerCase(), password: z.string().min(8) });

app.get("/health", async (_req, res) => {
  const { rows } = await db.query("select count(*)::int as dishes from dishes");
  res.json({ ok: true, ...rows[0] });
});

app.post("/api/signup", async (req, res) => {
  const { email, password } = credentials.parse(req.body);
  const profile = profileSchema.parse(req.body);
  const token = newToken();
  await createUser(profile, { email, passwordHash: await hashPassword(password), tokenHash: sha256(token) });
  res.status(201).json({ token });
});

app.post("/api/login", async (req, res) => {
  const { email, password } = credentials.parse(req.body);
  const { rows } = await db.query("select id, password_hash from users where email = $1", [email]);
  if (!rows[0] || !(await checkPassword(password, rows[0].password_hash)))
    return void res.status(401).json({ error: "Wrong email or password" });
  const token = newToken(); // a new login replaces the old token
  await db.query("update users set token_hash = $1 where id = $2", [sha256(token), rows[0].id]);
  res.json({ token });
});

app.post("/api/eval/token", async (req, res) => {
  const profile = profileSchema.parse(req.body);
  const token = newToken();
  await createUser(profile, { tokenHash: sha256(token) });
  res.json({ token });
});

app.get("/api/profile", requireUser, (_req, res) => void res.json(res.locals.user));

app.put("/api/profile", requireUser, async (req, res) => {
  const p = profileSchema.parse(req.body);
  const { lat, lng } = await location(p);
  await db.query(
    "update users set diet=$1, allergens=$2, city=$3, address=$4, lat=$5, lng=$6, budget=$7 where id=$8",
    [p.diet, p.allergens, p.city, p.address, lat, lng, p.budget, res.locals.user.id],
  );
  res.json({ ok: true });
});

app.get("/api/search", requireUser, async (req, res) => {
  res.json(await search(res.locals.user, searchSchema.parse(req.query)));
});

app.get("/api/restaurants", requireUser, async (req, res) => {
  res.json(await searchRestaurants(res.locals.user, searchSchema.parse(req.query)));
});
app.get("/api/restaurants/:id/menu", requireUser, async (req, res) => {
  res.json(await getMenu(res.locals.user, String(req.params.id)));
});

app.get("/api/cart", requireUser, async (_req, res) => void res.json(await viewCart(res.locals.user)));
app.delete("/api/cart", requireUser, async (_req, res) => void res.json(await clearCart(res.locals.user)));
app.post("/api/cart/items", requireUser, async (req, res) => {
  res.json(await addToCart(res.locals.user, addItemSchema.parse(req.body)));
});

const previewSchema = z.object({ exclude_allergens: z.array(z.string()).default([]) });
const placeSchema = z.object({ confirmation_id: z.string().uuid(), acknowledge_high_value: z.boolean().default(false) });
app.post("/api/orders/preview", requireUser, async (req, res) => {
  res.json(await previewOrder(res.locals.user, previewSchema.parse(req.body ?? {}).exclude_allergens));
});
app.post("/api/orders", requireUser, async (req, res) => {
  const p = placeSchema.parse(req.body);
  res.status(201).json(await placeOrder(res.locals.user, p.confirmation_id, p.acknowledge_high_value));
});
app.get("/api/orders", requireUser, async (_req, res) => void res.json(await listOrders(res.locals.user)));
app.get("/api/orders/:id", requireUser, async (req, res) => void res.json(await trackOrder(res.locals.user, String(req.params.id))));
app.post("/api/orders/:id/cancel", requireUser, async (req, res) => void res.json(await cancelOrder(res.locals.user, String(req.params.id))));

// MCP over Streamable HTTP, stateless: every request gets its own server bound to the bearer token's user.
app.post("/mcp", requireUser, async (req, res) => {
  const server = buildMcpServer(res.locals.user);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => void transport.close().then(() => server.close()));
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});
app.all("/mcp", (_req, res) => {
  res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
});

// Genie: streaming chat. The client keeps the history and sends it back with each message.
const chatSchema = z.object({
  messages: z.array(z.object({ role: z.enum(["user", "assistant", "tool"]), content: z.any() }).passthrough()).min(1).max(200),
});
app.post("/api/genie/chat", requireUser, async (req, res) => {
  const { messages } = chatSchema.parse(req.body);
  if (messages[messages.length - 1].role !== "user") throw new AppError(400, "bad_input", "The last message must be from the person");
  res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" }).flushHeaders();
  const emit = (e: unknown) => void res.write(`data: ${JSON.stringify(e)}\n\n`);
  try {
    await runGenie({ token: req.headers.authorization!.slice(7), user: res.locals.user, messages: messages as any, emit });
  } catch (e) {
    console.error(e);
    emit({ type: "error", message: "Genie is unavailable right now. Please try again.", detail: String((e as any)?.message ?? e).slice(0, 400) });
  }
  res.end();
});

const onError: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof AppError) return void res.status(err.status).json({ error: err.code, message: err.message });
  if (err instanceof z.ZodError) return void res.status(400).json({ error: err.issues });
  if (err.code === "23505") return void res.status(409).json({ error: "Email already registered" });
  if (err.status < 500) return void res.status(err.status).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: "Server error" });
};
app.use(onError);

const port = Number(process.env.PORT ?? 4000);
app.listen(port, () => console.log(`Twiggy API on http://localhost:${port}`));
