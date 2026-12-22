export function formatMoney(cents) {
  const n = Number(cents || 0);
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  return `${sign}$${(abs / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatSignedMoney(cents) {
  const n = Number(cents || 0);
  if (n > 0) return `+${formatMoney(n)}`;
  return formatMoney(n);
}

export function dollarsToCents(raw) {
  const parsed = Number.parseFloat(String(raw));
  if (!Number.isFinite(parsed)) return 0;
  return Math.round(parsed * 100);
}

export function formatShortDate(iso) {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso.slice(0, 10);
  return dt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export function formatSyncTime(iso) {
  if (!iso) return "Not synced yet";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "Synced";
  return `Synced ${dt.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
}

export function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
