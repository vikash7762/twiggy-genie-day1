import { z } from "zod";
import { db } from "./db.js";
import { ALLERGENS, DIETS } from "./policy.js";

const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"] as const;

export const profileSchema = z.object({
  diet: z.enum(DIETS),
  allergens: z.array(z.enum(ALLERGENS)).default([]),
  city: z.enum(CITIES),
  budget: z.number().int().positive().default(500),
  address: z.string().max(300).optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
});

// Without coordinates, deliver to the centre of the city's restaurants.
export async function location(p: z.infer<typeof profileSchema>) {
  if (p.lat !== undefined && p.lng !== undefined) return { lat: p.lat, lng: p.lng };
  const { rows } = await db.query("select avg(lat) as lat, avg(lng) as lng from restaurants where city = $1", [p.city]);
  return rows[0] as { lat: number; lng: number };
}

export async function createUser(
  p: z.infer<typeof profileSchema>,
  login: { email?: string; passwordHash?: string; tokenHash: string },
) {
  const { lat, lng } = await location(p);
  await db.query(
    `insert into users (email, password_hash, token_hash, diet, allergens, city, address, lat, lng, budget)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [login.email, login.passwordHash, login.tokenHash, p.diet, p.allergens, p.city, p.address, lat, lng, p.budget],
  );
}
