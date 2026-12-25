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
    top_dishes: z.array(z.object({ dish_id: z.string(), name: z.string(), price: z.number(), spice_level: z.number(), eta_minutes: z.number() })),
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
const allergenList = z.array(z.enum(ALLERGENS)).nullish()
  .describe("Allergies mentioned in this chat, added to the saved profile");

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
      "Find open restaurants in the person's city with dishes matching the filters. Unsafe dishes are never returned. Each dish has its own delivery ETA.",
    inputSchema: {
      query: z.string().nullish().describe("A dish or restaurant NAME only, e.g. 'biryani'. Never adjectives like spicy or cheap: use min_spice_level / max_price"),
      cuisine: z.string().nullish(),
      veg_only: z.boolean().nullish(),
      max_price: z.number().nullish().describe("Max price per dish in ₹"),
      min_rating: z.number().nullish(),
      max_eta_minutes: z.number().nullish(),
      min_spice_level: z.number().min(0).max(5).nullish().describe("0 = mild, 5 = very spicy"),
      exclude_allergens: allergenList,
      limit: z.number().int().min(1).max(20).nullish().describe("Default 8"),
    },
    outputSchema: searchOut.shape,
    annotations: { title: "Search restaurants", ...read },
  }, (a) => run(() => searchRestaurants(u, searchSchema.parse({
    q: a.query ?? undefined, cuisine: a.cuisine ?? undefined, veg: a.veg_only ? "true" : undefined, max_price: a.max_price ?? undefined,
    min_rating: a.min_rating ?? undefined, max_eta: a.max_eta_minutes ?? undefined, min_spice: a.min_spice_level ?? undefined,
    exclude_allergens: (a.exclude_allergens ?? []).join(","), limit: a.limit ?? 8,
  }))));

  s.registerTool("get_menu", {
    title: "Get menu",
    description: "Menu of one restaurant, filtered to what this person may eat.",
    inputSchema: { restaurant_id: z.string() },
    outputSchema: menuOut.shape,
    annotations: { title: "Get menu", ...read },
  }, (a) => run(() => getMenu(u, a.restaurant_id)));

  s.registerTool("add_to_cart", {
    title: "Add to cart",
    description:
      "Add a dish, or mode='set' to change its quantity (0 removes it). One restaurant per cart.",
    inputSchema: {
      dish_id: z.string(),
      qty: z.number().int().min(0).max(50).nullish().describe("Default 1"),
      mode: z.enum(["add", "set"]).nullish().describe("Default add"),
      exclude_allergens: allergenList,
    },
    outputSchema: cart.shape,
    annotations: { title: "Add to cart", ...write },
  }, (a) => run(() => addToCart(u, { dish_id: a.dish_id, qty: a.qty ?? 1, mode: a.mode ?? "add", exclude_allergens: a.exclude_allergens ?? [] })));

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
      "Check the cart and return the summary plus a confirmation_id (valid a few minutes). Show it and wait for the person's yes. Orders nothing.",
    inputSchema: { exclude_allergens: allergenList },
    outputSchema: previewOut.shape,
    annotations: { title: "Preview order", ...write },
  }, (a) => run(() => previewOrder(u, a.exclude_allergens ?? [])));

  s.registerTool("place_order", {
    title: "Place order",
    description:
      "Place the order, only after the person said yes to the previewed cart. Needs the confirmation_id from preview_order (single use, expires, void if the cart changed). Above ₹2,000 ask again first.",
    inputSchema: {
      confirmation_id: z.string().uuid(),
      acknowledge_high_value: z.boolean().nullish(),
    },
    outputSchema: order.shape,
    annotations: { title: "Place order", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (a) => run(() => placeOrder(u, a.confirmation_id, a.acknowledge_high_value ?? false)));

  s.registerTool("track_order", {
    title: "Track order",
    description: "Status, ETA and history of an order. Without order_id, the latest order.",
    inputSchema: { order_id: z.number().int().nullish() },
    outputSchema: order.shape,
    annotations: { title: "Track order", ...read },
  }, (a) => run(() => trackOrder(u, a.order_id == null ? "latest" : String(a.order_id))));

  s.registerTool("cancel_order", {
    title: "Cancel order",
    description: "Cancel an order. Only possible before it reaches PREPARING.",
    inputSchema: { order_id: z.number().int() },
    outputSchema: order.shape,
    annotations: { title: "Cancel order", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, (a) => run(() => cancelOrder(u, String(a.order_id))));

  return s;
}
