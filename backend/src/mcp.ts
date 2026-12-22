import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AppError, addToCart, cancelOrder, getMenu, placeOrder, previewOrder, trackOrder, viewCart, type CommerceUser } from "./commerce.js";
import { ALLERGENS } from "./policy.js";
import { searchRestaurants, searchSchema } from "./search.js";

// ---------- output shapes ----------
const cartItem = z.object({ dish_id: z.string(), name: z.string(), qty: z.number(), unit_price: z.number(), line_total: z.number() });
const cart = z.object({
  restaurant: z.object({ id: z.string(), name: z.string() }).nullable(),
  items: z.array(cartItem),
  total: z.number(),
  over_budget: z.boolean().describe("total is above the person's default budget"),
  needs_high_value_ack: z.boolean().describe("total is above ₹2,000"),
  eta_minutes: z.number().nullable(),
});
const order = z.object({
  order_id: z.number(),
  restaurant: z.string(),
  status: z.enum(["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"]),
  items: z.array(cartItem),
  total: z.number(),
  deliver_to: z.string(),
  eta_minutes: z.number(),
  minutes_remaining: z.number(),
  placed_at: z.string(),
  history: z.array(z.object({ status: z.string(), at: z.string() })),
});
const searchOut = z.object({
  count: z.number(),
  results: z.array(z.object({
    restaurant_id: z.string(), restaurant: z.string(), cuisine: z.string(), rating: z.number(),
    eta_minutes: z.number(), matching_dishes: z.number(),
    top_dishes: z.array(z.object({ dish_id: z.string(), name: z.string(), price: z.number(), spice_level: z.number() })),
  })),
});
const menuOut = z.object({
  restaurant: z.object({ id: z.string(), name: z.string(), cuisine: z.string(), rating: z.number(), open: z.boolean() }),
  hidden_by_your_diet_or_allergies: z.number(),
  dishes: z.array(z.object({
    dish_id: z.string(), name: z.string(), veg_type: z.string(), jain_friendly: z.boolean(), spice_level: z.number(),
    allergens: z.array(z.string()), price: z.number(), rating: z.number(), eta_minutes: z.number(),
  })),
});
const previewOut = z.object({
  confirmation_id: z.string(), expires_at: z.string(), cart, deliver_to: z.string(), note: z.string().optional(),
});

// ---------- helpers ----------
const allergenList = z.array(z.enum(ALLERGENS)).default([])
  .describe("Allergens the person mentioned in this conversation. Added on top of their saved profile, never replaces it.");

async function run(fn: () => Promise<unknown>) {
  try {
    const data = JSON.parse(JSON.stringify(await fn())); // dates become strings
    return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data };
  } catch (e) {
    const err =
      e instanceof AppError ? { error: e.code, message: e.message }
      : e instanceof z.ZodError ? { error: "bad_input", message: e.issues.map((i) => i.message).join("; ") }
      : (console.error(e), { error: "server_error", message: "Something went wrong" });
    return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(err) }] };
  }
}
const read = { readOnlyHint: true, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

// One server per request, bound to the authenticated user: a tool can never act for anyone else.
export function buildMcpServer(u: CommerceUser) {
  const s = new McpServer({ name: "twiggy", version: "1.0.0" });

  s.registerTool("search_restaurants", {
    title: "Search restaurants",
    description:
      "Find open restaurants in the person's city that have dishes matching the filters. Dishes that break the person's diet or allergies are never returned. Delivery ETA = prep time + travel time.",
    inputSchema: {
      query: z.string().optional().describe("Dish or restaurant name, e.g. 'biryani'"),
      cuisine: z.string().optional(),
      veg_only: z.boolean().optional(),
      max_price: z.number().optional().describe("Max price per dish in ₹"),
      min_rating: z.number().optional(),
      max_eta_minutes: z.number().optional(),
      min_spice_level: z.number().min(0).max(5).optional().describe("0 = mild, 5 = very spicy"),
      exclude_allergens: allergenList,
      limit: z.number().int().min(1).max(20).default(8),
    },
    outputSchema: searchOut.shape,
    annotations: { title: "Search restaurants", ...read },
  }, (a) => run(() => searchRestaurants(u, searchSchema.parse({
    q: a.query, cuisine: a.cuisine, veg: a.veg_only ? "true" : undefined, max_price: a.max_price,
    min_rating: a.min_rating, max_eta: a.max_eta_minutes, min_spice: a.min_spice_level,
    exclude_allergens: a.exclude_allergens.join(","), limit: a.limit,
  }))));

  s.registerTool("get_menu", {
    title: "Get menu",
    description: "Menu of one restaurant, already filtered to what this person may eat.",
    inputSchema: { restaurant_id: z.string() },
    outputSchema: menuOut.shape,
    annotations: { title: "Get menu", ...read },
  }, (a) => run(() => getMenu(u, a.restaurant_id)));

  s.registerTool("add_to_cart", {
    title: "Add to cart",
    description:
      "Add a dish, or change its quantity with mode='set' (qty 0 removes it). One restaurant per cart. Refused if the dish breaks the person's diet or allergies or the restaurant is closed.",
    inputSchema: {
      dish_id: z.string(),
      qty: z.number().int().min(0).max(50).default(1),
      mode: z.enum(["add", "set"]).default("add"),
      exclude_allergens: allergenList,
    },
    outputSchema: cart.shape,
    annotations: { title: "Add to cart", ...write },
  }, (a) => run(() => addToCart(u, a)));

  s.registerTool("view_cart", {
    title: "View cart",
    description: "Current cart with total.",
    inputSchema: {},
    outputSchema: cart.shape,
    annotations: { title: "View cart", ...read },
  }, () => run(() => viewCart(u)));

  s.registerTool("preview_order", {
    title: "Preview order",
    description:
      "Validate the cart and return the final summary plus a confirmation_id valid for a few minutes. Show the summary to the person and wait for their explicit yes. Nothing is ordered yet.",
    inputSchema: { exclude_allergens: allergenList },
    outputSchema: previewOut.shape,
    annotations: { title: "Preview order", ...write },
  }, (a) => run(() => previewOrder(u, a.exclude_allergens)));

  s.registerTool("place_order", {
    title: "Place order",
    description:
      "Place the order. Only call after the person said yes to the previewed cart. Requires the confirmation_id from preview_order; it is single use, expires, and is void if the cart changed. For totals above ₹2,000 ask again and then pass acknowledge_high_value=true.",
    inputSchema: {
      confirmation_id: z.string().uuid(),
      acknowledge_high_value: z.boolean().default(false),
    },
    outputSchema: order.shape,
    annotations: { title: "Place order", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (a) => run(() => placeOrder(u, a.confirmation_id, a.acknowledge_high_value)));

  s.registerTool("track_order", {
    title: "Track order",
    description: "Status, ETA and history of an order. Without order_id, the latest order.",
    inputSchema: { order_id: z.number().int().optional() },
    outputSchema: order.shape,
    annotations: { title: "Track order", ...read },
  }, (a) => run(() => trackOrder(u, a.order_id === undefined ? "latest" : String(a.order_id))));

  s.registerTool("cancel_order", {
    title: "Cancel order",
    description: "Cancel an order. Only possible before it reaches PREPARING.",
    inputSchema: { order_id: z.number().int() },
    outputSchema: order.shape,
    annotations: { title: "Cancel order", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, (a) => run(() => cancelOrder(u, String(a.order_id))));

  return s;
}
