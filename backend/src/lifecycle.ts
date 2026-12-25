// Order simulator. Status is a pure function of the order's age, so it needs no background job and
// survives restarts. The age comes from the database clock (age_seconds), never from the app server's
// clock, so clock differences between the two cannot break it.
// One simulated minute lasts 60 / SIM_SPEED real seconds (default 6 s).
const speed = () => Number(process.env.SIM_SPEED ?? 10);

type OrderRow = { age_seconds: number | string; eta_minutes: number; items: { prep_minutes: number }[]; cancelled_at: Date | null };

// [status, seconds after placing]
export function schedule(o: Pick<OrderRow, "eta_minutes" | "items">): [string, number][] {
  const prep = Math.max(...o.items.map((i) => i.prep_minutes));
  const sec = (simMinutes: number) => (simMinutes * 60) / speed();
  const outForDelivery = Math.max(2, Math.min(prep, o.eta_minutes - 1));
  return [
    ["PLACED", 0],
    ["ACCEPTED", sec(1)],
    ["PREPARING", sec(2)],
    ["OUT_FOR_DELIVERY", sec(outForDelivery)],
    ["DELIVERED", sec(Math.max(o.eta_minutes, outForDelivery + 1))], // arrives exactly when the ETA promised
  ];
}

export function orderStatus(o: OrderRow): string {
  if (o.cancelled_at) return "CANCELLED";
  const age = Number(o.age_seconds);
  return [...schedule(o)].reverse().find(([, s]) => s <= age)?.[0] ?? "PLACED";
}
