// Assumption: road distance = 1.3 x straight line, rider speed = 20 km/h.
export function etaMinutes(prep: number, lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const a =
    Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  const km = 2 * 6371 * Math.asin(Math.sqrt(a));
  return Math.ceil(prep + ((km * 1.3) / 20) * 60);
}

// is_open=false always closes. open_hours ("18:00-02:00", IST) is checked when CHECK_OPEN_HOURS=true.
export function isOpen(r: { is_open: boolean; open_hours: string }, now = new Date()): boolean {
  if (!r.is_open) return false;
  if (process.env.CHECK_OPEN_HOURS !== "true") return true;
  const ist = new Date(now.getTime() + 330 * 60_000);
  const minute = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const [from, to] = r.open_hours.split("-").map((t) => {
    const [h, m] = t.split(":").map(Number);
    return h * 60 + m;
  });
  return from <= to ? minute >= from && minute < to : minute >= from || minute < to;
}
