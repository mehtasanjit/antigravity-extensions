// Query-time USD cost estimation from dated list prices (never stored in SQLite).
//
// Token billing invariants:
//   - input, cacheWrite, and cacheRead are mutually exclusive; prompt = input + cacheWrite + cacheRead.
//   - output already includes thinking tokens and bills at the output rate.
//   - cacheWrite: when 0, cost is $0. When > 0:
//       - if the model rate card defines a numeric `cache_write` rate (including 0), use that rate;
//       - if `cache_write` is null/omitted (no separate surcharge), fall back to the `input` rate.
//   - Long-context tiers (where defined) are evaluated per attempt on `prompt > above_input_tokens`.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PRICES_FILE = join(HERE, "prices.json");

// Strips routing prefixes, display-name effort parens, context tags, and effort suffixes while
// keeping `-fast` distinct (fast variants carry separate 2x pricing).
export function normalizeModelId(raw) {
  if (!raw || typeof raw !== "string") return "";
  let s = raw.trim().toLowerCase();
  if (!s) return "";
  s = s.replace(/^publishers\/[^/]+\/models\//, "").replace(/^models\//, "");
  s = s.replace(/\s*\([^)]*\)\s*/g, " ").trim();
  s = s.replace(/\s+/g, "-");
  s = s.replace(/\[[^\]]+\]/g, "").replace(/@[^@]+$/, "").replace(/:latest$/, "");
  s = s.replace(/-(xhigh|high|medium|low|max|thinking)$/g, "");
  // Repeat once for chained suffixes like "-thinking-high"
  s = s.replace(/-(xhigh|high|medium|low|max|thinking)$/g, "");
  return s;
}

function indexTable(data) {
  const byName = new Map();
  const byId = new Map();
  for (const m of data.models ?? []) {
    if (!m?.id || !Array.isArray(m.prices) || !m.prices.length) {
      throw new Error(`Invalid model price entry: ${JSON.stringify(m)}`);
    }
    const sortedPrices = [...m.prices].sort((a, b) => (a.from ?? "").localeCompare(b.from ?? ""));
    const entry = { ...m, prices: sortedPrices };
    byId.set(entry.id, entry);
    byName.set(entry.id.toLowerCase(), entry);
    byName.set(normalizeModelId(entry.id), entry);
    for (const alias of entry.names ?? []) {
      byName.set(alias.toLowerCase(), entry);
      byName.set(normalizeModelId(alias), entry);
    }
  }
  return {
    checkedOn: data.checked_on ?? null,
    regionalMultiplier: typeof data.regional_multiplier === "number" ? data.regional_multiplier : 1.1,
    models: [...byId.values()],
    byId,
    byName,
  };
}

let cachedDefault = null;

export function loadPriceTable({ overridePath, storePath } = {}) {
  const baseData = cachedDefault ?? (cachedDefault = JSON.parse(readFileSync(DEFAULT_PRICES_FILE, "utf8")));
  const explicitOverride = overridePath || process.env.AGY_LOCAL_TELEMETRY_PRICES || null;
  if (explicitOverride && !existsSync(explicitOverride)) {
    throw new Error(`Prices override file not found: ${explicitOverride}`);
  }
  const resolvedOverride =
    explicitOverride ||
    (storePath ? join(dirname(storePath), "prices.override.json") : null);

  if (!resolvedOverride || !existsSync(resolvedOverride)) {
    return { ...indexTable(baseData), overridePath: null };
  }

  const overrideData = JSON.parse(readFileSync(resolvedOverride, "utf8"));
  const mergedById = new Map((baseData.models ?? []).map((m) => [m.id, m]));
  for (const m of overrideData.models ?? []) {
    mergedById.set(m.id, m);
  }
  const merged = {
    ...baseData,
    ...overrideData,
    models: [...mergedById.values()],
  };
  return { ...indexTable(merged), overridePath: resolvedOverride };
}

export function resolveModelEntry(modelName, table) {
  if (!modelName || !table) return null;
  const raw = String(modelName).trim().toLowerCase();
  if (!raw || raw === "unspecified") return null;
  return table.byName.get(raw) ?? table.byName.get(normalizeModelId(raw)) ?? null;
}

export function selectDatedPrice(prices, tsMs) {
  const dateUtc = Number.isFinite(tsMs) ? new Date(tsMs).toISOString().slice(0, 10) : "9999-12-31";
  let active = prices[0];
  for (const p of prices) {
    if (!p.from || p.from <= dateUtc) active = p;
  }
  return active;
}

function priceAttempt(attempt, baseRate, mult) {
  const input = attempt.input ?? 0;
  const cacheWrite = attempt.cacheWrite ?? 0;
  const cacheRead = attempt.cacheRead ?? 0;
  const output = attempt.output ?? 0;
  const thinking = attempt.thinking ?? 0;
  const prompt = input + cacheWrite + cacheRead;

  const lc = baseRate.long_context;
  const isLongContext = Boolean(lc && typeof lc.above_input_tokens === "number" && prompt > lc.above_input_tokens);
  const rate = isLongContext ? lc : baseRate;

  const inRate = rate.input ?? 0;
  const crRate = rate.cache_read ?? 0;
  const outRate = rate.output ?? 0;
  // Explicit numeric cache_write rate (including 0) is honored directly; null/omitted falls back
  // to standard input rate whenever cacheWrite > 0 because cacheWrite is excluded from input.
  const cwRate = typeof rate.cache_write === "number" ? rate.cache_write : inRate;

  const inputUsd = (input * inRate * mult) / 1e6;
  const cacheWriteUsd = cacheWrite > 0 ? (cacheWrite * cwRate * mult) / 1e6 : 0;
  const cacheReadUsd = (cacheRead * crRate * mult) / 1e6;
  const outputUsd = (output * outRate * mult) / 1e6;
  const thinkingUsd = (thinking * outRate * mult) / 1e6;
  const totalUsd = inputUsd + cacheWriteUsd + cacheReadUsd + outputUsd;
  const cacheSavingsUsd = (cacheRead * Math.max(0, inRate - crRate) * mult) / 1e6;

  return { inputUsd, cacheWriteUsd, cacheReadUsd, outputUsd, thinkingUsd, totalUsd, cacheSavingsUsd, isLongContext };
}

export function priceCall(call, { table, regional = false } = {}) {
  const zero = {
    priced: false,
    priceModelId: null,
    longContext: false,
    inputUsd: 0,
    cacheWriteUsd: 0,
    cacheReadUsd: 0,
    outputUsd: 0,
    thinkingUsd: 0,
    costUsd: 0,
    cacheSavingsUsd: 0,
  };
  const entry = resolveModelEntry(call?.model, table);
  if (!call || call.failed) return { ...zero, priced: true, priceModelId: entry?.id ?? null };
  if (!entry) return zero;

  const baseRate = selectDatedPrice(entry.prices, call.ts);
  const mult = regional ? (table.regionalMultiplier ?? 1.1) : 1.0;
  const attempts = Array.isArray(call.attempts) && call.attempts.length > 1 ? call.attempts : [call];

  let inputUsd = 0;
  let cacheWriteUsd = 0;
  let cacheReadUsd = 0;
  let outputUsd = 0;
  let thinkingUsd = 0;
  let costUsd = 0;
  let cacheSavingsUsd = 0;
  let longContext = false;

  for (const att of attempts) {
    const p = priceAttempt(att, baseRate, mult);
    inputUsd += p.inputUsd;
    cacheWriteUsd += p.cacheWriteUsd;
    cacheReadUsd += p.cacheReadUsd;
    outputUsd += p.outputUsd;
    thinkingUsd += p.thinkingUsd;
    costUsd += p.totalUsd;
    cacheSavingsUsd += p.cacheSavingsUsd;
    if (p.isLongContext) longContext = true;
  }

  return {
    priced: true,
    priceModelId: entry.id,
    longContext,
    inputUsd,
    cacheWriteUsd,
    cacheReadUsd,
    outputUsd,
    thinkingUsd,
    costUsd,
    cacheSavingsUsd,
  };
}
