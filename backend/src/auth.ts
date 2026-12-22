import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { RequestHandler } from "express";
import { db } from "./db.js";

const derive = promisify(scrypt) as (password: string, salt: string, length: number) => Promise<Buffer>;
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const newToken = () => randomBytes(32).toString("hex");

export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${(await derive(password, salt, 64)).toString("hex")}`;
}

export async function checkPassword(password: string, stored: string) {
  const [salt, hash] = stored.split(":");
  return timingSafeEqual(await derive(password, salt, 64), Buffer.from(hash, "hex"));
}

// Only the hash of a token is stored.
export const requireUser: RequestHandler = async (req, res, next) => {
  const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  const { rows } = token
    ? await db.query(
        "select id, email, diet, allergens, city, address, lat, lng, budget from users where token_hash = $1",
        [sha256(token)],
      )
    : { rows: [] };
  if (!rows[0]) return void res.status(401).set("WWW-Authenticate", "Bearer").json({ error: "Invalid or missing token" });
  res.locals.user = rows[0];
  next();
};
