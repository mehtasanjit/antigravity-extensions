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

// Strips routing prefixes, display-name effort parens, context tags, effort suffixes,
// and standard date/version suffixes while keeping `-fast` and `-cyber` distinct.
const EFFORT_SUFFIX = /-(extra-low|xhigh|high|medium|low|max|minimal|none|thinking)$/;

export function normalizeModelId(raw) {
  if (!raw || typeof raw !== "string") return "";
  let s = raw.trim().toLowerCase();
  if (!s) return "";
  s = s.replace(/^publishers\/[^/]+\/models\//, "").replace(/^models\//, "");
  s = s.replace(/\s*\([^)]*\)\s*/g, " ").trim();
  s = s.replace(/\s+/g, "-");
  s = s.replace(/\[[^\]]+\]/g, "").replace(/@[^@]+$/, "").replace(/:latest$/, "");
  for (let i = 0; i < 2; i++) s = s.replace(EFFORT_SUFFIX, "");
  s = s
    .replace(/-\d{4}-\d{2}-\d{2}$/, "")
    .replace(/-\d{8}$/, "")
    .replace(/-(?:preview-)?\d{2}-\d{2}$/, "")
    .replace(/-\d{3}$/, "");
  for (let i = 0; i < 2; i++) s = s.replace(EFFORT_SUFFIX, "");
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

export function parseBrowserOverrides(raw) {
  if (!raw) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) return sanitizeOverrides(raw);
  const str = String(raw);
  if (str.length > 16_384) throw new Error("Pricing overrides payload too large");
  const parsed = JSON.parse(str);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Pricing overrides must be a JSON object");
  }
  return sanitizeOverrides(parsed);
}

function sanitizeOverrides(obj) {
  const out = {};
  for (const [rawId, rates] of Object.entries(obj)) {
    const id = String(rawId ?? "").trim();
    if (!id || id.length > 120 || !rates || typeof rates !== "object") continue;
    const numOrNull = (v) => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };
    const input = numOrNull(rates.input);
    const cacheRead = numOrNull(rates.cache_read ?? rates.cacheRead);
    const output = numOrNull(rates.output);
    const cacheWrite = numOrNull(rates.cache_write ?? rates.cacheWrite);
    if (input === null && cacheRead === null && output === null && cacheWrite === null) continue;
    out[id] = {
      input: input ?? 0,
      cache_write: cacheWrite,
      cache_read: cacheRead ?? 0,
      output: output ?? 0,
    };
  }
  return Object.keys(out).length ? out : null;
}

export function applyCustomOverrides(table, overrides) {
  const clean = parseBrowserOverrides(overrides);
  if (!clean) return table;
  const mergedById = new Map(table.models.map((m) => [m.id, m]));
  for (const [id, r] of Object.entries(clean)) {
    const existing = mergedById.get(id) ?? resolveModelEntry(id, table);
    const entryId = existing?.id ?? id;
    const names = existing ? [...new Set([...(existing.names ?? []), id])] : [id];
    mergedById.set(entryId, {
      id: entryId,
      names,
      prices: [{ input: r.input, cache_write: r.cache_write, cache_read: r.cache_read, output: r.output }],
      note: existing?.note ?? "Custom browser rate override",
      overridden: true,
    });
  }
  return {
    ...indexTable({
      checked_on: table.checkedOn,
      regional_multiplier: table.regionalMultiplier,
      models: [...mergedById.values()],
    }),
    overridePath: table.overridePath ?? null,
    hasBrowserOverrides: true,
  };
}

export function listPriceCatalog(table, { unpricedModels = [], nowMs = Date.now() } = {}) {
  const models = table.models.map((m) => {
    const active = selectDatedPrice(m.prices, nowMs);
    const upcoming = m.prices.find((p) => p.from && p.from > new Date(nowMs).toISOString().slice(0, 10)) ?? null;
    return {
      id: m.id,
      names: m.names ?? [m.id],
      input: active.input ?? 0,
      cacheWrite: typeof active.cache_write === "number" ? active.cache_write : null,
      cacheRead: active.cache_read ?? 0,
      output: active.output ?? 0,
      longContextAbove: active.long_context?.above_input_tokens ?? null,
      upcomingFrom: upcoming?.from ?? null,
      upcomingCacheWrite: typeof upcoming?.cache_write === "number" ? upcoming.cache_write : null,
      note: m.note ?? null,
    };
  });
  return {
    checkedOn: table.checkedOn,
    regionalMultiplier: table.regionalMultiplier,
    models,
    unpricedModels: [...new Set(unpricedModels)].sort(),
  };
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

export function priceCall(call, { table, regional = false, discountPct = 0 } = {}) {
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
  const disc = Math.min(100, Math.max(0, Number(discountPct) || 0));
  const mult = (regional ? (table.regionalMultiplier ?? 1.1) : 1.0) * (1 - disc / 100);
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
