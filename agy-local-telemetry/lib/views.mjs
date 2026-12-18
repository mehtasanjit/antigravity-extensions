// Calls from the local record, joined with their conversation's facts, priced at query time.
// Cost is always worked out when asked, never stored in SQLite.
//
// Token invariants:
//   prompt = input + cacheWrite + cacheRead  (mutually exclusive across all codecs)
//   output = thinking + responseOutput       (output always includes thinking)
//   total  = prompt + output

import { applyCustomOverrides, loadPriceTable, priceCall } from "./pricing.mjs";
import { NO_PROJECT, NO_WORKSPACE } from "./store.mjs";

const DAY = 86_400_000;
const sum = (rows, k) => rows.reduce((s, r) => s + (r[k] ?? 0), 0);

export function dateBucket(tsMs, tz = "local") {
  const d = new Date(tsMs);
  if (tz === "utc") return d.toISOString().slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseAttempts(json) {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) && parsed.length > 1 ? parsed : null;
  } catch {
    return null;
  }
}

export function loadCalls(store, { days, since, tz = "local", regional = false, discount = 0, overrides = null, priceTable, pricesPath } = {}) {
  const baseTable = priceTable ?? loadPriceTable({ overridePath: pricesPath, storePath: store.storePath });
  const table = overrides ? applyCustomOverrides(baseTable, overrides) : baseTable;
  const convs = new Map(store.prepare("SELECT * FROM conversations").all().map((c) => [c.conversation_id, c]));
  // A subagent (or any conversation without a folder) takes its top-level conversation's workspace.
  const effective = (c) => {
    if (!c || c.repo_key !== NO_WORKSPACE) return c;
    const top = convs.get(c.session_id);
    return top && top.repo_key !== NO_WORKSPACE ? top : c;
  };
  const from = since ?? (days ? Date.now() - days * DAY : 0);
  return store
    .prepare("SELECT * FROM calls WHERE ts >= ? ORDER BY ts, row_idx")
    .all(from)
    .map((r) => {
      const c = convs.get(r.conversation_id) ?? {};
      const e = effective(c) ?? c;
      const top = convs.get(r.session_id ?? r.conversation_id) ?? c;
      const projectId = top.project_id ?? c.project_id;
      const input = r.input ?? 0;
      const cacheWrite = r.cache_write ?? 0;
      const cacheRead = r.cache_read ?? 0;
      const prompt = input + cacheWrite + cacheRead;
      const output = r.output ?? 0;
      const thinking = r.thinking ?? 0;
      const responseOutput = r.response_output != null ? r.response_output : Math.max(0, output - thinking);
      const total = prompt + output;
      const attempts = parseAttempts(r.attempts_json);
      const failed = !!r.failed;
      const rawModel = r.model ?? "unspecified";
      const cost = priceCall(
        { model: rawModel, ts: r.ts, failed, input, cacheWrite, cacheRead, output, thinking, attempts },
        { table, regional, discountPct: discount },
      );
      const model = cost.priceModelId ?? rawModel;
      return {
        key: r.call_key,
        kind: r.kind,
        turn: r.turn_id,
        title: top.title ?? null,
        ts: r.ts,
        estimated: !!r.ts_estimated,
        date: dateBucket(r.ts, tz),
        surface: c.surface ?? "unknown",
        client: c.client_name ?? "unknown",
        model,
        rawModel,
        conversation: r.conversation_id,
        session: r.session_id ?? r.conversation_id,
        subagent: !!c.parent_conversation_id,
        repoKey: e.repo_key ?? NO_WORKSPACE,
        repo: e.repo_name ?? NO_WORKSPACE,
        // Grouping key: the repository, or for conversations without one their label, so the Hub's
        // "(outside project)" and a CLI "(no workspace)" stay apart.
        repoGroup: (e.repo_key ?? NO_WORKSPACE) === NO_WORKSPACE ? (e.repo_name ?? NO_WORKSPACE) : e.repo_key,
        branch: e.git_branch ?? null,
        project: projectId && !NO_PROJECT.has(projectId) ? projectId : null,
        failed,
        error: r.error,
        input,
        cacheWrite,
        cacheRead,
        prompt,
        output,
        thinking,
        responseOutput,
        total,
        retries: r.retries ?? 0,
        ttftMs: r.ttft_ms ?? null,
        streamMs: r.stream_ms ?? null,
        priced: cost.priced,
        priceModelId: cost.priceModelId,
        longContext: cost.longContext,
        inputUsd: cost.inputUsd,
        cacheWriteUsd: cost.cacheWriteUsd,
        cacheReadUsd: cost.cacheReadUsd,
        outputUsd: cost.outputUsd,
        thinkingUsd: cost.thinkingUsd,
        costUsd: cost.costUsd,
        cacheSavingsUsd: cost.cacheSavingsUsd,
      };
    });
}

function group(rows, keyFn, init, add) {
  const m = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    let a = m.get(k);
    if (!a) m.set(k, (a = init(r)));
    add(a, r);
  }
  return [...m.values()];
}

const distinct = (rows, k) => new Set(rows.map((r) => r[k]));
const sortedList = (rows, k) => [...distinct(rows, k)].sort().join(", ");

const BY = {
  repo: (r) => [r.repo, r.surface],
  surface: (r) => [r.surface],
  model: (r) => [r.model],
  day: (r) => [r.date],
  conversation: (r) => [r.session.slice(0, 8), r.surface, r.repo],
  project: (r) => [r.project ? r.project.slice(0, 8) : "(none)", r.surface, r.repo],
};
const HEAD = {
  repo: ["Repository", "Surface"], surface: ["Surface"], model: ["Model"], day: ["Day"],
  conversation: ["Session", "Surface", "Repository"], project: ["Hub project", "Surface", "Repository"],
};

function summarizeRows(rows) {
  const ok = rows.filter((r) => !r.failed);
  const input = sum(ok, "input");
  const cacheWrite = sum(ok, "cacheWrite");
  const cacheRead = sum(ok, "cacheRead");
  const prompt = input + cacheWrite + cacheRead;
  const output = sum(ok, "output");
  const thinking = sum(ok, "thinking");
  const responseOutput = sum(ok, "responseOutput");
  const total = prompt + output;
  return {
    sessions: distinct(rows, "session").size,
    calls: ok.length,
    failed: rows.length - ok.length,
    compactions: ok.filter((r) => r.kind === "compaction").length,
    retries: sum(rows, "retries"),
    input,
    cacheWrite,
    cacheRead,
    prompt,
    output,
    thinking,
    responseOutput,
    total,
    cacheHit: prompt > 0 ? cacheRead / prompt : null,
    inputUsd: sum(ok, "inputUsd"),
    cacheWriteUsd: sum(ok, "cacheWriteUsd"),
    cacheReadUsd: sum(ok, "cacheReadUsd"),
    outputUsd: sum(ok, "outputUsd"),
    thinkingUsd: sum(ok, "thinkingUsd"),
    costUsd: sum(ok, "costUsd"),
    cacheSavingsUsd: sum(ok, "cacheSavingsUsd"),
    unpricedCalls: ok.filter((r) => !r.priced).length,
  };
}

export function report(store, { days = 30, by = "repo", tz = "local", regional = false, pricesPath } = {}) {
  if (!BY[by]) throw new Error(`--by must be one of: ${Object.keys(BY).join(", ")}`);
  const priceTable = loadPriceTable({ overridePath: pricesPath, storePath: store.storePath });
  const rows = loadCalls(store, { days, tz, regional, priceTable });
  const groups = group(
    rows,
    (r) => BY[by](r).join("\u0000"),
    (r) => ({ keys: BY[by](r), rows: [] }),
    (a, r) => a.rows.push(r),
  ).map((g) => ({
    keys: g.keys,
    ...summarizeRows(g.rows),
  }));
  groups.sort((a, b) => (by === "day" ? b.keys[0].localeCompare(a.keys[0]) : b.total - a.total));
  return {
    days,
    by,
    tz,
    regional: Boolean(regional),
    pricingCheckedOn: priceTable.checkedOn,
    pricingOverride: priceTable.overridePath,
    head: HEAD[by],
    totals: {
      ...summarizeRows(rows),
      estimatedTimes: rows.filter((r) => r.estimated).length,
      surfaces: sortedList(rows, "surface"),
    },
    groups,
  };
}
