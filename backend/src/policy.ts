// Food safety rules. Search uses them now; cart and order must use the same functions.
export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;
export type Diet = (typeof DIETS)[number];

export type DishFacts = { veg_type: string; jain_friendly: boolean; allergens: string[] };

export function dietAllows(diet: Diet, dish: DishFacts): boolean {
  if (diet === "nonveg") return true;
  if (diet === "eggetarian") return dish.veg_type !== "nonveg";
  if (diet === "jain") return dish.veg_type === "veg" && dish.jain_friendly;
  return dish.veg_type === "veg";
}

export function isSafe(dish: DishFacts, diet: Diet, allergens: string[]): boolean {
  return dietAllows(diet, dish) && !dish.allergens.some((a) => allergens.includes(a));
}
export const HIGH_VALUE = 2000; // totals above this need an explicit second confirmation
