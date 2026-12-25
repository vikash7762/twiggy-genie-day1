// Rules the model cannot talk its way around. Pure functions over the conversation history,
// so they are easy to test and need no server-side session state.
import { HIGH_VALUE } from "../policy.js";

type Part = { type?: string; text?: string; toolName?: string; output?: unknown; result?: unknown };
export type Msg = { role: string; content: string | Part[] };

export const textOf = (m: Msg) =>
  typeof m.content === "string" ? m.content : m.content.filter((p) => p.type === "text").map((p) => p.text ?? "").join(" ");

// ---------- approval ----------
// A yes is a short message made only of agreeing words ("yes", "ok go ahead", "yes place it", "haan kar do").
// Anything else in it (a dish, a number, "but", "make") means it is not a plain yes.
const STRONG = new Set(["yes", "yep", "yeah", "yup", "y", "ya", "yaa", "ok", "okay", "sure", "confirm", "confirmed", "done", "proceed",
  "absolutely", "definitely", "haan", "han", "haa", "ha", "hanji", "bilkul", "theek", "thik", "place", "order", "book", "go", "ahead", "do", "kar", "karo", "kardo"]);
const FILLER = new Set(["the", "it", "this", "that", "now", "please", "pls", "plz", "ji", "hai", "order"]);
const CHANGE = /\b(no|not|don't|dont|nahi|nhi|but|wait|change|make|instead|swap|remove|add|cancel|stop|hold|actually)\b/;

export function isApproval(text: string): boolean {
  const t = text.toLowerCase().replace(/[^\p{L}\p{N}' ]/gu, " ").replace(/\s+/g, " ").trim();
  const words = t.split(" ");
  return (
    t.length > 0 && words.length <= 7 && !CHANGE.test(t) &&
    words.every((w) => STRONG.has(w) || FILLER.has(w)) && words.some((w) => STRONG.has(w))
  );
}

// ---------- allergies stated in chat ----------
const ALLERGEN_WORDS: Record<string, string[]> = {
  peanut: ["peanut", "peanuts", "groundnut", "moongfali", "mungfali"],
  tree_nut: ["nut", "nuts", "tree nut", "cashew", "almond", "walnut", "pistachio", "kaju", "badam"],
  dairy: ["dairy", "milk", "paneer", "cheese", "butter", "ghee", "curd", "lactose"],
  egg: ["egg", "eggs", "anda"],
  soy: ["soy", "soya"],
  gluten: ["gluten", "wheat", "maida"],
  shellfish: ["shellfish", "prawn", "prawns", "shrimp", "crab", "lobster"],
};
// "nuts" also covers peanuts, to stay on the safe side
const EXTRA: Record<string, string[]> = { tree_nut: ["peanut"] };
const TRIGGER = /allerg|\bno\b|without|free|avoid|can't eat|cant eat|cannot eat|intoleran|nahi|nhi|mat |se bachao/;

export function extractAllergens(texts: string[]): string[] {
  const found = new Set<string>();
  for (const raw of texts) {
    const t = raw.toLowerCase();
    if (!TRIGGER.test(t)) continue;
    for (const [allergen, words] of Object.entries(ALLERGEN_WORDS))
      if (words.some((w) => new RegExp(`(^|[^a-z])${w}([^a-z]|$)`).test(t))) {
        found.add(allergen);
        EXTRA[allergen]?.forEach((a) => found.add(a));
      }
  }
  return [...found];
}

// ---------- reading tool results out of the history ----------
export function parseToolOutput(part: Part): any {
  let o: any = part.output ?? part.result;
  if (o && typeof o === "object" && "value" in o && "type" in o) o = o.value;
  if (Array.isArray(o)) o = o.find((p: any) => p?.type === "text")?.text; // [{ type: "text", text: "<json>" }]
  if (o?.structuredContent) return o.structuredContent;
  if (o?.content?.[0]?.text) o = o.content[0].text;
  if (typeof o === "string") {
    try { return JSON.parse(o); } catch { return undefined; }
  }
  return o;
}

function lastPreview(history: Msg[]) {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== "tool" || typeof m.content === "string") continue;
    for (const p of m.content)
      if (p.type === "tool-result" && p.toolName === "preview_order") {
        const o = parseToolOutput(p);
        if (o?.confirmation_id) return { index: i, id: o.confirmation_id as string, total: Number(o.cart?.total ?? 0) };
      }
  }
}

// ---------- the order gate ----------
export type Gate = { ok: true; acknowledge: boolean } | { ok: false; error: string; message: string };

/** `history` is everything the person has seen, ending with their latest message. */
export function checkPlaceOrder(history: Msg[], confirmationId: string): Gate {
  const preview = lastPreview(history);
  if (!preview || preview.id !== confirmationId)
    return { ok: false, error: "preview_not_shown", message: "That confirmation id is not from a preview the person has seen. Do not place the order. Reply in words: show the latest preview and ask them to confirm." };
  const approvals = history.slice(preview.index + 1).filter((m) => m.role === "user" && isApproval(textOf(m)));
  const last = history[history.length - 1];
  if (last?.role !== "user" || !isApproval(textOf(last)))
    return { ok: false, error: "waiting_for_person", message: "The person has not said yes to this preview yet. Do not call any more tools this turn. Reply in words: show the preview and ask them to confirm." };
  if (preview.total > HIGH_VALUE && approvals.length < 2)
    return { ok: false, error: "high_value_second_confirmation", message: `The total is ₹${preview.total}, above ₹${HIGH_VALUE}. Tell the person the amount and ask them to confirm again.` };
  return { ok: true, acknowledge: preview.total > HIGH_VALUE };
}
