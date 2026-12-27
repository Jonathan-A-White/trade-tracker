/**
 * A moment's day on this device's own calendar, as YYYY-MM-DD. Not toISOString(), which gives the day in UTC: west of Greenwich an
 * evening is already tomorrow there, and east of it a morning is still yesterday. Imports nothing, so it can be carried to another app.
 */
export function localDay(at: Date | number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
