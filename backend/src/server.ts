import express, { type ErrorRequestHandler } from "express";
import { z } from "zod";
import { checkPassword, hashPassword, newToken, requireUser, sha256 } from "./auth.js";
import { db } from "./db.js";
import { search, searchSchema } from "./search.js";
import { createUser, location, profileSchema } from "./users.js";

const app = express();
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

const onError: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof z.ZodError) return void res.status(400).json({ error: err.issues });
  if (err.code === "23505") return void res.status(409).json({ error: "Email already registered" });
  if (err.status < 500) return void res.status(err.status).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: "Server error" });
};
app.use(onError);

const port = Number(process.env.PORT ?? 4000);
app.listen(port, () => console.log(`Twiggy API on http://localhost:${port}`));
