import pg from "pg";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is missing in .env");
export const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, idleTimeoutMillis: 60_000, keepAlive: true });
