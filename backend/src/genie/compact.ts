// What the model reads for the two biggest tool results. The full data still goes to the screen and to the guards.
export function forModel(tool: string, o: any): string | undefined {
  if (!o || o.error) return undefined;
  if (tool === "search_restaurants" && Array.isArray(o.results))
    return [
      `${o.count} restaurants match (showing ${o.results.length})`,
      ...o.results.map(
        (r: any) =>
          `${r.restaurant_id} ${r.restaurant} | ${r.cuisine} | ${r.rating}* | ` +
          r.top_dishes.map((d: any) => `${d.dish_id} ${d.name} ₹${d.price} spice${d.spice_level} ETA ${d.eta_minutes}m`).join("; "),
      ),
    ].join("\n");
  if (tool === "get_menu" && o.restaurant)
    return [
      `${o.restaurant.id} ${o.restaurant.name} | ${o.restaurant.cuisine} | ${o.restaurant.rating}* | ${o.restaurant.open ? "open" : "CLOSED"} | ${o.hidden_by_your_diet_or_allergies} dishes hidden by profile`,
      ...o.dishes.map(
        (d: any) => `${d.dish_id} ${d.name} | ${d.veg_type} | spice${d.spice_level} | ₹${d.price} | ${d.rating}* | ETA ${d.eta_minutes}m${d.allergens.length ? ` | allergens: ${d.allergens.join(",")}` : ""}`,
      ),
    ].join("\n");
  return undefined;
}
