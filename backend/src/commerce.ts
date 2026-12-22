import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { db } from "./db.js";
import { etaMinutes, isOpen } from "./delivery.js";
import { orderStatus, schedule } from "./lifecycle.js";
import { ALLERGENS, dietAllows, isSafe, type Diet } from "./policy.js";

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export const HIGH_VALUE = 2000; // totals above this need an explicit second confirmation
export type CommerceUser = {
  id: number; diet: Diet; allergens: string[]; city: string; address: string | null;
  lat: number; lng: number; budget: number;
};

export const addItemSchema = z.object({
  dish_id: z.string(),
  qty: z.number().int().min(0).max(50).default(1),
  mode: z.enum(["add", "set"]).default("add"), // "set" with qty 0 removes the dish
  exclude_allergens: z.array(z.enum(ALLERGENS)).default([]),
});

const avoidList = (u: CommerceUser, extra: string[] = []) => [...u.allergens, ...extra];

function whyBlocked(d: any, u: CommerceUser, extra: string[]) {
  if (!dietAllows(u.diet, d)) return `${d.name} does not fit a ${u.diet} diet`;
  const hit = d.allergens.filter((a: string) => avoidList(u, extra).includes(a));
  return `${d.name} contains ${hit.join(", ")}`;
}

function assertOrderable(items: any[], u: CommerceUser, extra: string[]) {
  for (const d of items) {
    if (!isOpen(d)) throw new AppError(409, "restaurant_closed", `${d.restaurant} is closed`);
    if (!isSafe(d, u.diet, avoidList(u, extra))) throw new AppError(422, "blocked_by_profile", whyBlocked(d, u, extra));
  }
}

// ---------- menu ----------
export async function getMenu(u: CommerceUser, restaurantId: string) {
  const { rows } = await db.query(
    "select id, name, cuisine, rating, lat, lng, is_open, open_hours, city from restaurants where id = $1",
    [restaurantId],
  );
  const r = rows[0];
  if (!r || r.city !== u.city) throw new AppError(404, "restaurant_not_found", "No such restaurant in your city");
  const { rows: dishes } = await db.query("select * from dishes where restaurant_id = $1 order by name, id", [restaurantId]);
  const safe = dishes.filter((d) => isSafe(d, u.diet, u.allergens));
  return {
    restaurant: { id: r.id, name: r.name, cuisine: r.cuisine, rating: r.rating, open: isOpen(r) },
    hidden_by_your_diet_or_allergies: dishes.length - safe.length,
    dishes: safe.map((d) => ({
      dish_id: d.id, name: d.name, veg_type: d.veg_type, jain_friendly: d.jain_friendly,
      spice_level: d.spice_level, allergens: d.allergens, price: d.price, rating: d.rating,
      eta_minutes: etaMinutes(d.prep_minutes, r.lat, r.lng, u.lat, u.lng),
    })),
  };
}

// ---------- cart ----------
async function loadCart(userId: number) {
  const { rows } = await db.query(
    `select ci.dish_id, ci.qty, d.name, d.price, d.prep_minutes, d.veg_type, d.jain_friendly, d.allergens,
            r.id as restaurant_id, r.name as restaurant, r.lat, r.lng, r.is_open, r.open_hours
     from cart_items ci join dishes d on d.id = ci.dish_id join restaurants r on r.id = d.restaurant_id
     where ci.user_id = $1 order by d.name, d.id`,
    [userId],
  );
  return rows;
}

const cartHash = (cart: any[]) =>
  createHash("sha256").update(JSON.stringify(cart.map((i) => [i.restaurant_id, i.dish_id, i.qty, i.price]))).digest("hex");
const totalOf = (cart: any[]) => cart.reduce((s, i) => s + i.price * i.qty, 0);

export async function viewCart(u: CommerceUser) {
  const cart = await loadCart(u.id);
  const total = totalOf(cart);
  return {
    restaurant: cart[0] ? { id: cart[0].restaurant_id, name: cart[0].restaurant } : null,
    items: cart.map((i) => ({ dish_id: i.dish_id, name: i.name, qty: i.qty, unit_price: i.price, line_total: i.price * i.qty })),
    total,
    over_budget: total > u.budget,
    needs_high_value_ack: total > HIGH_VALUE,
    eta_minutes: cart[0] ? etaMinutes(Math.max(...cart.map((i) => i.prep_minutes)), cart[0].lat, cart[0].lng, u.lat, u.lng) : null,
  };
}

export async function clearCart(u: CommerceUser) {
  await db.query("delete from cart_items where user_id = $1", [u.id]);
  return viewCart(u);
}

export async function addToCart(u: CommerceUser, p: z.infer<typeof addItemSchema>) {
  const { rows } = await db.query(
    `select d.*, r.id as restaurant_id, r.name as restaurant, r.is_open, r.open_hours, r.city
     from dishes d join restaurants r on r.id = d.restaurant_id where d.id = $1`,
    [p.dish_id],
  );
  const dish = rows[0];
  if (!dish || dish.city !== u.city) throw new AppError(404, "dish_not_found", "No such dish in your city");
  if (p.qty === 0) {
    if (p.mode === "add") throw new AppError(400, "bad_quantity", "qty must be at least 1 when adding");
    await db.query("delete from cart_items where user_id = $1 and dish_id = $2", [u.id, p.dish_id]);
    return viewCart(u);
  }
  assertOrderable([dish], u, p.exclude_allergens);
  const cart = await loadCart(u.id);
  if (cart.length && cart[0].restaurant_id !== dish.restaurant_id)
    throw new AppError(409, "different_restaurant", `Cart already has items from ${cart[0].restaurant}. Clear it first.`);
  await db.query(
    `insert into cart_items (user_id, dish_id, qty) values ($1, $2, $3)
     on conflict (user_id, dish_id) do update
       set qty = ${p.mode === "set" ? "excluded.qty" : "least(50, cart_items.qty + excluded.qty)"}`,
    [u.id, p.dish_id, p.qty],
  );
  return viewCart(u);
}

// ---------- preview and place ----------
export async function previewOrder(u: CommerceUser, extraAllergens: string[] = []) {
  const cart = await loadCart(u.id);
  if (!cart.length) throw new AppError(409, "cart_empty", "Cart is empty");
  assertOrderable(cart, u, extraAllergens);
  const id = randomUUID();
  const total = totalOf(cart);
  const ttl = Number(process.env.CONFIRMATION_TTL_SECONDS ?? 300);
  const { rows } = await db.query(
    `insert into confirmations (id, user_id, cart_hash, total, expires_at)
     values ($1, $2, $3, $4, now() + make_interval(secs => $5)) returning expires_at`,
    [id, u.id, cartHash(cart), total, ttl],
  );
  return {
    confirmation_id: id,
    expires_at: rows[0].expires_at,
    cart: await viewCart(u),
    deliver_to: u.address ?? `${u.city} (default location)`,
    note: total > HIGH_VALUE ? "Total is above ₹2,000: ask the person again and pass acknowledge_high_value=true." : undefined,
  };
}

export async function placeOrder(u: CommerceUser, confirmationId: string, ack = false) {
  const c = await db.connect();
  try {
    await c.query("begin");
    const { rows } = await c.query(
      "select *, expires_at < now() as expired from confirmations where id = $1 and user_id = $2 for update",
      [confirmationId, u.id],
    );
    const conf = rows[0];
    if (!conf) throw new AppError(422, "invalid_confirmation", "Unknown confirmation id. Call preview_order first.");
    if (conf.used_at) throw new AppError(409, "confirmation_used", "This confirmation was already used.");
    if (conf.expired) throw new AppError(409, "confirmation_expired", "Confirmation expired. Call preview_order again.");
    const { rows: cart } = await c.query(
      `select ci.dish_id, ci.qty, d.name, d.price, d.prep_minutes, d.veg_type, d.jain_friendly, d.allergens,
              r.id as restaurant_id, r.name as restaurant, r.lat, r.lng, r.is_open, r.open_hours
       from cart_items ci join dishes d on d.id = ci.dish_id join restaurants r on r.id = d.restaurant_id
       where ci.user_id = $1 order by d.name, d.id`,
      [u.id],
    );
    if (!cart.length || cartHash(cart) !== conf.cart_hash)
      throw new AppError(409, "cart_changed", "Cart changed after the preview. Call preview_order again.");
    if (conf.total > HIGH_VALUE && !ack)
      throw new AppError(409, "high_value_ack_required", `Total ₹${conf.total} is above ₹${HIGH_VALUE}. Ask the person again, then pass acknowledge_high_value=true.`);
    assertOrderable(cart, u, []);
    const eta = etaMinutes(Math.max(...cart.map((i) => i.prep_minutes)), cart[0].lat, cart[0].lng, u.lat, u.lng);
    const items = cart.map((i) => ({ dish_id: i.dish_id, name: i.name, qty: i.qty, unit_price: i.price, prep_minutes: i.prep_minutes }));
    const { rows: o } = await c.query(
      `insert into orders (user_id, restaurant_id, items, total, address, eta_minutes)
       values ($1, $2, $3, $4, $5, $6)
       returning *, 0 as age_seconds`,
      [u.id, cart[0].restaurant_id, JSON.stringify(items), conf.total, u.address ?? `${u.city} (default location)`, eta],
    );
    await c.query("update confirmations set used_at = now() where id = $1", [confirmationId]);
    await c.query("delete from cart_items where user_id = $1", [u.id]);
    await c.query("commit");
    return orderView(o[0], cart[0].restaurant);
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
}

// ---------- orders ----------
function orderView(o: any, restaurantName?: string) {
  const age = Number(o.age_seconds);
  const sched = schedule(o);
  const delivered = sched[4][1];
  return {
    order_id: o.id,
    restaurant: restaurantName ?? o.restaurant,
    status: orderStatus(o),
    items: o.items.map(({ prep_minutes, ...i }: any) => ({ ...i, line_total: i.unit_price * i.qty })),
    total: o.total,
    deliver_to: o.address,
    eta_minutes: o.eta_minutes,
    minutes_remaining: o.cancelled_at ? 0 : Math.max(0, Math.ceil(((delivered - age) * Number(process.env.SIM_SPEED ?? 10)) / 60)),
    placed_at: o.placed_at,
    history: o.cancelled_at ? [] : sched.filter(([, t]) => t <= age).map(([status, t]) => ({ status, at: new Date(new Date(o.placed_at).getTime() + t * 1000) })),
  };
}

async function findOrder(u: CommerceUser, id: string) {
  if (id !== "latest" && !/^\d{1,9}$/.test(id)) throw new AppError(404, "order_not_found", "No such order");
  const { rows } = await db.query(
    `select o.*, extract(epoch from (now() - o.placed_at)) as age_seconds, r.name as restaurant
     from orders o join restaurants r on r.id = o.restaurant_id
     where o.user_id = $1 and ($2 = 'latest' and true or o.id = nullif($2, 'latest')::int)
     order by o.id desc limit 1`,
    [u.id, id],
  );
  if (!rows[0]) throw new AppError(404, "order_not_found", "No such order");
  return rows[0];
}

export const trackOrder = async (u: CommerceUser, id = "latest") => orderView(await findOrder(u, id));

export async function listOrders(u: CommerceUser) {
  const { rows } = await db.query(
    `select o.*, extract(epoch from (now() - o.placed_at)) as age_seconds, r.name as restaurant
     from orders o join restaurants r on r.id = o.restaurant_id
     where o.user_id = $1 order by o.id desc limit 20`,
    [u.id],
  );
  return { orders: rows.map((o) => orderView(o)) };
}

export async function cancelOrder(u: CommerceUser, id: string) {
  const o = await findOrder(u, id);
  const status = orderStatus(o);
  if (status !== "PLACED" && status !== "ACCEPTED")
    throw new AppError(409, "cannot_cancel", `Order is ${status}; it can only be cancelled before PREPARING.`);
  const { rows } = await db.query("update orders set cancelled_at = now() where id = $1 returning *", [o.id]);
  return orderView({ ...o, ...rows[0] });
}
