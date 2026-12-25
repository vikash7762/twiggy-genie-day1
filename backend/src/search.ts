import { z } from "zod";
import { db } from "./db.js";
import { etaMinutes, isOpen } from "./delivery.js";
import { ALLERGENS, isSafe, type Diet } from "./policy.js";

const num = z.coerce.number().optional();

export const searchSchema = z.object({
  q: z.string().optional(), // matches dish name or restaurant name
  cuisine: z.string().optional(),
  veg: z.enum(["true", "false"]).optional(),
  max_price: num,
  min_spice: num,
  min_rating: num,
  max_eta: num,
  exclude_allergens: z.string().optional(), // comma separated, adds to the profile
  limit: z.coerce.number().int().min(1).max(50).default(10),
});
type Filters = z.infer<typeof searchSchema>;

export type User = { diet: Diet; allergens: string[]; city: string; lat: number; lng: number };

export async function findDishes(user: User, f: Filters) {
  const extra = z.array(z.enum(ALLERGENS)).parse(f.exclude_allergens?.split(",").filter(Boolean) ?? []);
  const avoid = [...user.allergens, ...extra];
  // restaurant description is deliberately not selected: it is untrusted text
  const { rows } = await db.query(
    `select d.id as dish_id, d.name, d.veg_type, d.jain_friendly, d.allergens, d.spice_level,
            d.price, d.prep_minutes, d.rating, r.id as restaurant_id, r.name as restaurant,
            r.cuisine, r.rating as restaurant_rating, r.lat, r.lng, r.is_open, r.open_hours
     from dishes d join restaurants r on r.id = d.restaurant_id where r.city = $1`,
    [user.city],
  );
  const q = f.q?.toLowerCase();
  return rows
    .filter((d) => isOpen(d) && isSafe(d, user.diet, avoid))
    .map(({ lat, lng, is_open, open_hours, ...d }) => ({
      ...d,
      eta_minutes: etaMinutes(d.prep_minutes, lat, lng, user.lat, user.lng),
    }))
    .filter(
      (d) =>
        (!q || d.name.toLowerCase().includes(q) || d.restaurant.toLowerCase().includes(q)) &&
        (!f.cuisine || d.cuisine.toLowerCase() === f.cuisine.toLowerCase()) &&
        (f.veg !== "true" || d.veg_type === "veg") &&
        (f.max_price === undefined || d.price <= f.max_price) &&
        (f.min_spice === undefined || d.spice_level >= f.min_spice) &&
        (f.min_rating === undefined || d.restaurant_rating >= f.min_rating) &&
        (f.max_eta === undefined || d.eta_minutes <= f.max_eta),
    )
    .sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes);
}

export async function search(user: User, f: Filters) {
  const all = await findDishes(user, f);
  return { count: all.length, results: all.slice(0, f.limit) };
}

export async function searchRestaurants(user: User, f: Filters) {
  const groups = new Map<string, any>();
  for (const d of await findDishes(user, f)) {
    const g = groups.get(d.restaurant_id) ?? {
      restaurant_id: d.restaurant_id, restaurant: d.restaurant, cuisine: d.cuisine,
      rating: d.restaurant_rating, eta_minutes: d.eta_minutes, matching_dishes: 0, top_dishes: [],
    };
    g.eta_minutes = Math.min(g.eta_minutes, d.eta_minutes);
    g.matching_dishes++;
    if (g.top_dishes.length < 3)
      g.top_dishes.push({ dish_id: d.dish_id, name: d.name, price: d.price, spice_level: d.spice_level, eta_minutes: d.eta_minutes });
    groups.set(d.restaurant_id, g);
  }
  const all = [...groups.values()].sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes);
  return { count: all.length, results: all.slice(0, f.limit) };
}
