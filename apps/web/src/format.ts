export function formatDuration(ms: number) {
  const seconds = Math.floor(Math.max(0, ms) / 1_000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  if (hours > 0) return `${hours} h ${pad(minutes % 60)} m`;
  if (minutes > 0) return `${minutes} m ${pad(seconds % 60)} s`;
  return `${seconds} s`;
}

export function formatCost(usd: number) {
  return `$${usd.toFixed(usd < 0.01 ? 4 : 2)}`;
}

export function formatTokens(n: number) {
  return n < 1_000 ? String(n) : `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
}

const shortDate = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });

export function relativeTime(iso: string) {
  const date = new Date(iso);
  const minutes = Math.floor((Date.now() - date.getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} m ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`;
  return shortDate.format(date);
}
