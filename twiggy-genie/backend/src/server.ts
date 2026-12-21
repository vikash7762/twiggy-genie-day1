import express from "express";
import { db } from "./db.js";

const app = express();
app.use(express.json());

app.get("/health", async (_req, res) => {
  const { rows } = await db.query("select count(*)::int as dishes from dishes");
  res.json({ ok: true, ...rows[0] });
});

const port = Number(process.env.PORT ?? 4000);
app.listen(port, () => console.log(`Twiggy API on http://localhost:${port}`));
