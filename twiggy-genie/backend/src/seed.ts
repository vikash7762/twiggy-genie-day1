import { readFile } from "node:fs/promises";
import { db } from "./db.js";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");

await db.query(await read("./schema.sql"));

for (const table of ["restaurants", "dishes"]) {
  const json = await read(`../../data/${table}.json`);
  // jsonb_populate_recordset maps JSON keys to columns, including text[] arrays
  await db.query(
    `insert into ${table} select * from jsonb_populate_recordset(null::${table}, $1::jsonb)
     on conflict (id) do nothing`,
    [json],
  );
  const { rows } = await db.query(`select count(*)::int as n from ${table}`);
  console.log(table, rows[0].n);
}
await db.end();
