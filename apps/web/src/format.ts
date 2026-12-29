export function formatDuration(ms: number) {
  if (ms > 0 && ms < 1_000) return "<1s";
  const seconds = Math.floor(Math.max(0, ms) / 1_000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  if (hours > 0) return `${hours}h ${pad(minutes % 60)}m`;
  if (minutes > 0) return `${minutes}m ${pad(seconds % 60)}s`;
  return `${seconds}s`;
}

/** Durations that are usually under a few seconds, where whole seconds would hide the difference. */
export function formatPreciseDuration(ms: number) {
  if (ms >= 10_000) return formatDuration(ms);
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${Math.max(0, Math.round(ms))}ms`;
}

export function formatCost(usd: number) {
  if (usd === 0) return "$0";
  return `$${usd.toFixed(usd < 0.01 ? 4 : 2)}`;
}

export function formatTokens(n: number) {
  if (n < 1_000) return String(n);
  const [value, unit] = n < 1_000_000 ? [n / 1_000, "k"] : [n / 1_000_000, "M"];
  return `${value.toFixed(1).replace(/\.0$/, "")}${unit}`;
}

const shortDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const fullDate = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });

export function relativeTime(iso: string, now = Date.now()) {
  const date = new Date(iso);
  const minutes = Math.floor((now - date.getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h ago`;
  return (date.getFullYear() === new Date(now).getFullYear() ? shortDate : fullDate).format(date);
}

export function firstLine(text: string) {
  return text.split(/\r?\n/, 1)[0] ?? "";
}

export function pullRequestNumber(url: string): string | null {
  const number = /\/pull\/(\d+)/.exec(url)?.[1];
  return number ? `#${number}` : null;
}
