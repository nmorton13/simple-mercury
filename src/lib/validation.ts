export class InputError extends Error {}

export async function boundedBody(request: Request) {
  const max = 1_000_000;
  if (Number(request.headers.get("Content-Length")) > max)
    throw new InputError("Request too large.");
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "",
    size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new InputError("Request too large.");
    }
    text += decoder.decode(value, { stream: true });
  }
}

type Validator = (v: unknown) => boolean;
const oneOf =
  (...values: string[]): Validator =>
  (v) =>
    typeof v === "string" && values.includes(v);
const text: Validator = (v) => typeof v === "string" && !!v.trim() && v.length <= 250;
export const validBudgetDate: Validator = (v) =>
  typeof v === "string" &&
  /^20\d\d-\d\d-\d\d$/.test(v) &&
  Number.isFinite(Date.parse(v)) &&
  new Date(v).toISOString().slice(0, 10) === v;
const cents: Validator = (v) =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= 1e12;
const bool: Validator = (v) => typeof v === "boolean";
const nullable =
  (test: Validator): Validator =>
  (v) =>
    v === null || test(v);
const fields: Record<string, Validator> = {
  from_id: text,
  to_id: text,
  request_id: text,
  envelope_id: nullable(text),
  name: text,
  match_value: text,
  note: (v) => typeof v === "string" && v.length <= 1000,
  priority: (v) => Number.isSafeInteger(v),
  color: (v) => typeof v === "string" && /^#[a-f\d]{6}$/i.test(v),
  amount_cents: nullable(cents),
  target_cents: nullable(cents),
  initial_amount_cents: (v) => v === 0 || cents(v),
  target_date: nullable(validBudgetDate),
  due_day: nullable((v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 31),
  anchor_date: validBudgetDate,
  active: bool,
  stop_at_target: bool,
  remember_rule: bool,
  apply_to_existing: bool,
  kind: oneOf("goal", "expense"),
  account_role: oneOf("primary_checking", "protected_savings"),
  match_type: oneOf("counterparty_id", "counterparty_name", "description_contains"),
  cadence: oneOf("daily", "weekly", "biweekly", "semimonthly", "monthly"),
  mode: oneOf("fixed_amount", "target_date"),
};

export async function readJsonBody<T>(request: Request): Promise<T> {
  if (
    request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  ) {
    throw new InputError("Expected application/json.");
  }
  const raw = await boundedBody(request);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new InputError("Invalid JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new InputError("Expected a JSON object.");
  for (const [k, v] of Object.entries(body)) {
    if (!Object.hasOwn(fields, k) || !fields[k]!(v)) throw new InputError("Invalid request field.");
  }
  const path = new URL(request.url).pathname;
  const required: Record<string, string[]> = {
    "/api/envelopes": ["name"],
    "/api/transfers": ["from_id", "to_id", "amount_cents"],
    "/api/rules": ["envelope_id", "match_type", "match_value"],
    "/api/schedules": ["envelope_id", "mode", "cadence"],
  };
  if (
    required[path]?.some((k) => body[k] == null) ||
    (path.startsWith("/api/transactions/") && !Object.hasOwn(body, "envelope_id"))
  ) {
    throw new InputError("Missing required field.");
  }
  return body as T;
}
