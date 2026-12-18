import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { readConversation } from "../lib/agy.mjs";
import { conversation, overview, prices } from "../lib/api.mjs";
import { applyCustomOverrides, loadPriceTable, normalizeModelId, parseBrowserOverrides, priceCall } from "../lib/pricing.mjs";
import { openStore, scan } from "../lib/store.mjs";
import { dateBucket, report } from "../lib/views.mjs";

// Minimal protobuf wire encoder for synthetic Antigravity DB fixtures.
function varint(n) {
  let v = BigInt(n);
  const out = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Buffer.from(out);
}
const tag = (field, wire) => varint((field << 3) | wire);
const fVarint = (field, val) => Buffer.concat([tag(field, 0), varint(val)]);
const fBytes = (field, buf) => Buffer.concat([tag(field, 2), varint(buf.length), buf]);
const fStr = (field, s) => fBytes(field, Buffer.from(s, "utf8"));
const fMsg = (field, parts) => fBytes(field, Buffer.concat(parts));
const fPacked = (field, nums) => fBytes(field, Buffer.concat(nums.map(varint)));
const fTimestamp = (field, ms) => {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return fMsg(field, [fVarint(1, sec), ...(nanos ? [fVarint(2, nanos)] : [])]);
};
const fDuration = (field, ms) => fTimestamp(field, ms);

function fUsage({ input, output, cacheWrite, cacheRead, thinking, responseOutput, responseId }) {
  const parts = [];
  if (input !== undefined) parts.push(fVarint(2, input));
  if (output !== undefined) parts.push(fVarint(3, output));
  if (cacheWrite !== undefined) parts.push(fVarint(4, cacheWrite));
  if (cacheRead !== undefined) parts.push(fVarint(5, cacheRead));
  if (thinking !== undefined) parts.push(fVarint(9, thinking));
  if (responseOutput !== undefined) parts.push(fVarint(10, responseOutput));
  if (responseId !== undefined) parts.push(fStr(11, responseId));
  return Buffer.concat(parts);
}

const approx = (actual, expected, eps = 1e-9) => {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${expected}, got ${actual}`);
};

test("model normalization strips effort/context tags but preserves -fast", () => {
  assert.equal(normalizeModelId("Gemini 4 Argon (High)"), "gemini-4-argon");
  assert.equal(normalizeModelId("gemini-4-neon-xhigh"), "gemini-4-neon");
  assert.equal(normalizeModelId("claude-fable-5-2-fast"), "claude-fable-5-2-fast");
  assert.equal(normalizeModelId("claude-opus-5-5[1m]"), "claude-opus-5-5");
  assert.equal(normalizeModelId("Claude Opus 5.5 (High)"), "claude-opus-5.5");
  assert.equal(normalizeModelId("publishers/google/models/gemini-3.8-flash-medium"), "gemini-3.8-flash");
});

test("cache write pricing: 0 when zero, dated 1.25x for Neon from 2027-01-12, immediate 1.25x for Claude", () => {
  const table = loadPriceTable();

  // Gemini 4 Neon in Dec 2026 with 0 cache writes
  const neonDec = priceCall(
    { model: "gemini-4-neon", ts: Date.parse("2026-12-04T12:00:00Z"), input: 100_000, cacheWrite: 0, cacheRead: 900_000, output: 10_000, thinking: 4_000 },
    { table },
  );
  assert.equal(neonDec.priced, true);
  approx(neonDec.inputUsd, 0.3);
  approx(neonDec.cacheWriteUsd, 0);
  approx(neonDec.cacheReadUsd, 0.135);
  approx(neonDec.outputUsd, 0.15);
  approx(neonDec.thinkingUsd, 0.06);
  approx(neonDec.costUsd, 0.585);
  approx(neonDec.cacheSavingsUsd, 0.9 * (3.0 - 0.15));

  // Gemini 4 Neon on 2027-01-12 with 100k cache writes -> $3.75/1M
  const neonJan12 = priceCall(
    { model: "gemini-4-neon", ts: Date.parse("2027-01-12T00:00:00Z"), input: 50_000, cacheWrite: 100_000, cacheRead: 850_000, output: 10_000, thinking: 2_000 },
    { table },
  );
  approx(neonJan12.inputUsd, 0.15);
  approx(neonJan12.cacheWriteUsd, 0.375);
  approx(neonJan12.cacheReadUsd, 0.1275);
  approx(neonJan12.outputUsd, 0.15);
  approx(neonJan12.costUsd, 0.8025);

  // Gemini 4 Neon BEFORE 2027-01-12 if cacheWrite > 0 (null rate falls back to input $3.00/1M)
  const neonPreCutoffWithCw = priceCall(
    { model: "gemini-4-neon", ts: Date.parse("2027-01-11T23:59:59Z"), input: 0, cacheWrite: 100_000, cacheRead: 0, output: 0, thinking: 0 },
    { table },
  );
  approx(neonPreCutoffWithCw.cacheWriteUsd, 0.3);
  approx(neonPreCutoffWithCw.costUsd, 0.3);

  // Claude Opus 5.5 with cache writes -> $5.00/1M
  const opus = priceCall(
    { model: "claude-opus-5-5", ts: Date.parse("2026-12-04T12:00:00Z"), input: 10_000, cacheWrite: 100_000, cacheRead: 500_000, output: 5_000, thinking: 0 },
    { table },
  );
  approx(opus.inputUsd, 0.04);
  approx(opus.cacheWriteUsd, 0.5);
  approx(opus.cacheReadUsd, 0.1);
  approx(opus.outputUsd, 0.1);
  approx(opus.costUsd, 0.74);

  // Regional +10% surcharge
  const opusRegional = priceCall(
    { model: "claude-opus-5-5", ts: Date.parse("2026-12-04T12:00:00Z"), input: 10_000, cacheWrite: 100_000, cacheRead: 500_000, output: 5_000, thinking: 0 },
    { table, regional: true },
  );
  approx(opusRegional.costUsd, 0.74 * 1.1);
});

test("dated pricing transitions and flat vs long-context tiers", () => {
  const table = loadPriceTable();

  // Argon promo -> standard on 2026-12-01
  const argonNov = priceCall({ model: "gemini-4-argon", ts: Date.parse("2026-11-30T12:00:00Z"), input: 1_000_000, cacheWrite: 0, cacheRead: 0, output: 0, thinking: 0 }, { table });
  const argonDec = priceCall({ model: "gemini-4-argon", ts: Date.parse("2026-12-01T00:00:00Z"), input: 1_000_000, cacheWrite: 0, cacheRead: 0, output: 0, thinking: 0 }, { table });
  approx(argonNov.costUsd, 2.0);
  approx(argonDec.costUsd, 4.0);

  // Gemini 3.8 Flash intro -> standard on 2027-01-01
  const f38Dec = priceCall({ model: "gemini-3.8-flash", ts: Date.parse("2026-12-31T23:00:00Z"), input: 1_000_000, cacheWrite: 0, cacheRead: 0, output: 0, thinking: 0 }, { table });
  const f38Jan = priceCall({ model: "gemini-3.8-flash", ts: Date.parse("2027-01-01T00:00:00Z"), input: 1_000_000, cacheWrite: 0, cacheRead: 0, output: 0, thinking: 0 }, { table });
  approx(f38Dec.costUsd, 0.75);
  approx(f38Jan.costUsd, 1.5);

  // Gemini 4 Neon is flat across >200k context
  const neonLarge = priceCall({ model: "gemini-4-neon", ts: Date.parse("2026-12-04T00:00:00Z"), input: 350_000, cacheWrite: 0, cacheRead: 0, output: 0, thinking: 0 }, { table });
  assert.equal(neonLarge.longContext, false);
  approx(neonLarge.costUsd, 1.05);

  // Gemini 3.1 Pro steps up above 200k prompt
  const proShort = priceCall({ model: "gemini-3.1-pro-preview", ts: Date.parse("2026-12-04T00:00:00Z"), input: 200_000, cacheWrite: 0, cacheRead: 0, output: 10_000, thinking: 0 }, { table });
  const proLong = priceCall({ model: "gemini-3.1-pro-preview", ts: Date.parse("2026-12-04T00:00:00Z"), input: 1, cacheWrite: 0, cacheRead: 200_000, output: 10_000, thinking: 0 }, { table });
  assert.equal(proShort.longContext, false);
  approx(proShort.costUsd, 0.4 + 0.12);
  assert.equal(proLong.longContext, true);
  approx(proLong.costUsd, (1 * 4 + 200_000 * 0.4 + 10_000 * 18) / 1e6);

  // Per-attempt retry protection: two 120k attempts (sum 240k) stay in short-context tier
  const proRetried = priceCall(
    {
      model: "gemini-3.1-pro-preview",
      ts: Date.parse("2026-12-04T00:00:00Z"),
      input: 240_000,
      cacheWrite: 0,
      cacheRead: 0,
      output: 20_000,
      thinking: 0,
      attempts: [
        { input: 120_000, cacheWrite: 0, cacheRead: 0, output: 10_000, thinking: 0 },
        { input: 120_000, cacheWrite: 0, cacheRead: 0, output: 10_000, thinking: 0 },
      ],
    },
    { table },
  );
  assert.equal(proRetried.longContext, false);
  approx(proRetried.costUsd, (240_000 * 2 + 20_000 * 12) / 1e6);

  // Claude Haiku 5.5 steps up above 100k prompt (including cacheWrite!)
  const haikuLong = priceCall({ model: "claude-haiku-5-5", ts: Date.parse("2026-12-04T00:00:00Z"), input: 10_000, cacheWrite: 90_001, cacheRead: 0, output: 0, thinking: 0 }, { table });
  assert.equal(haikuLong.longContext, true);
  approx(haikuLong.costUsd, (10_000 * 0.5 + 90_001 * 0.625) / 1e6);

  // Unmapped model is flagged honestly, never silently mispriced
  const unmapped = priceCall({ model: "unknown-experimental-model", ts: Date.now(), input: 100_000, cacheWrite: 0, cacheRead: 0, output: 1_000, thinking: 0 }, { table });
  assert.equal(unmapped.priced, false);
  assert.equal(unmapped.costUsd, 0);

  // Failed call with display name still resolves canonical priceModelId for grouping
  const failedDisplay = priceCall({ model: "Gemini 4 Argon (High)", ts: Date.now(), failed: true, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, thinking: 0 }, { table });
  assert.equal(failedDisplay.priced, true);
  assert.equal(failedDisplay.priceModelId, "gemini-4-argon");
  assert.equal(failedDisplay.costUsd, 0);
});

test("price override file supports explicit 0 cache_write rate and custom models, and fails fast when missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-price-override-"));
  try {
    assert.throws(() => loadPriceTable({ overridePath: join(dir, "nope.json") }), /not found/);

    const overrideFile = join(dir, "prices.override.json");
    writeFileSync(
      overrideFile,
      JSON.stringify({
        models: [
          {
            id: "custom-zero-cw",
            names: ["custom-zero-cw"],
            prices: [{ input: 2.0, cache_write: 0, cache_read: 0.1, output: 10.0 }],
          },
        ],
      }),
    );
    const table = loadPriceTable({ overridePath: overrideFile });
    const res = priceCall({ model: "custom-zero-cw", ts: Date.now(), input: 100_000, cacheWrite: 500_000, cacheRead: 0, output: 0, thinking: 0 }, { table });
    assert.equal(res.priced, true);
    approx(res.cacheWriteUsd, 0);
    approx(res.costUsd, 0.2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("end-to-end protobuf scan: cache_write, multi-attempt compactions, model_usage fallback, packed step_indices, and v2 store migration", () => {
  const root = mkdtempSync(join(tmpdir(), "agy-e2e-"));
  try {
    const convDir = join(root, "antigravity-cli", "conversations");
    const tmpDir = join(root, "tmp");
    const storePath = join(root, "record.sqlite");

    // Pre-create a v2 store (without new columns) to verify automatic migration
    const legacy = new DatabaseSync(storePath);
    legacy.exec(`
      CREATE TABLE conversations (conversation_id TEXT PRIMARY KEY, surface TEXT, client_name TEXT, data_folder TEXT,
        session_id TEXT, parent_conversation_id TEXT, subagent_type TEXT, project_id TEXT, workspace_folders TEXT,
        git_root TEXT, git_remote TEXT, git_branch TEXT, repo_key TEXT, repo_name TEXT, scanned_at INTEGER);
      CREATE TABLE calls (call_key TEXT PRIMARY KEY, conversation_id TEXT, session_id TEXT, kind TEXT, row_idx INTEGER,
        response_id TEXT, turn_id TEXT, model TEXT, ts INTEGER, ts_estimated INTEGER, input INTEGER, cache_read INTEGER,
        output INTEGER, thinking INTEGER, failed INTEGER, error TEXT, first_seen_at INTEGER, last_seen_at INTEGER);
      CREATE TABLE sources (path TEXT PRIMARY KEY, fingerprint TEXT, scanned_at INTEGER);
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO meta (key, value) VALUES ('reader_version', '2');
    `);
    legacy.close();

    // Build synthetic Antigravity conversation DB
    mkdirSync(convDir, { recursive: true });
    mkdirSync(tmpDir, { recursive: true });
    const dbPath = join(convDir, "conv-001.db");
    const convDb = new DatabaseSync(dbPath);
    convDb.exec(`
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    `);
    convDb.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(
      fStr(7, "file:///work/demo-repo"),
    );

    const t0 = Date.parse("2026-12-04T10:00:00Z");
    const t1 = Date.parse("2026-12-04T10:01:00Z");
    const t2 = Date.parse("2026-12-04T10:02:00Z");

    // Step 0: planner step timestamped at t0
    convDb.prepare("INSERT INTO steps (idx, step_type, metadata) VALUES (0, 15, ?)").run(
      Buffer.concat([fTimestamp(1, t0), fStr(12, "turn-1")]),
    );
    // Step 1: CHECKPOINT with TWO retry_infos attempts (including cacheWrite)
    const cpMultiMeta = Buffer.concat([
      fTimestamp(1, t1),
      fStr(12, "turn-1"),
      fMsg(28, [fBytes(2, fUsage({ input: 5_000, cacheWrite: 2_000, cacheRead: 40_000, output: 500, thinking: 100 }))]),
      fMsg(28, [fBytes(2, fUsage({ input: 3_000, cacheWrite: 1_000, cacheRead: 42_000, output: 1_500, thinking: 300 }))]),
    ]);
    convDb.prepare("INSERT INTO steps (idx, step_type, metadata) VALUES (1, 23, ?)").run(cpMultiMeta);
    // Step 2: CHECKPOINT with empty retry_infos, usage only in model_usage (field 9)
    const cpFallbackMeta = Buffer.concat([
      fTimestamp(1, t2),
      fStr(12, "turn-1"),
      fBytes(9, fUsage({ input: 1_000, cacheWrite: 500, cacheRead: 10_000, output: 800, thinking: 200, responseOutput: 600 })),
    ]);
    convDb.prepare("INSERT INTO steps (idx, step_type, metadata) VALUES (2, 23, ?)").run(cpFallbackMeta);

    // gen_metadata 0: Claude Opus 5.5 call with cacheWrite, TTFT, streaming duration, packed step_indices [0]
    const gm0 = Buffer.concat([
      fPacked(2, [0]),
      fStr(4, "turn-1"),
      fMsg(1, [
        fBytes(4, fUsage({ input: 10_000, cacheWrite: 50_000, cacheRead: 140_000, output: 2_000, thinking: 500, responseOutput: 1_500, responseId: "resp-1" })),
        fDuration(11, 450),
        fDuration(12, 3200),
        fStr(19, "claude-opus-5-5"),
      ]),
    ]);
    convDb.prepare("INSERT INTO gen_metadata (idx, data) VALUES (0, ?)").run(gm0);
    convDb.close();

    // Direct read check
    const parsed = readConversation(dbPath, tmpDir);
    assert.equal(parsed.calls.length, 3);
    const planner = parsed.calls.find((c) => c.kind === "call");
    assert.equal(planner.ts, t0);
    assert.equal(planner.input, 10_000);
    assert.equal(planner.cacheWrite, 50_000);
    assert.equal(planner.cacheRead, 140_000);
    assert.equal(planner.output, 2_000);
    assert.equal(planner.thinking, 500);
    assert.equal(planner.responseOutput, 1_500);
    assert.equal(planner.ttftMs, 450);
    assert.equal(planner.streamMs, 3200);

    const cpMulti = parsed.calls.find((c) => c.kind === "compaction" && c.idx === 1);
    assert.equal(cpMulti.input, 8_000);
    assert.equal(cpMulti.cacheWrite, 3_000);
    assert.equal(cpMulti.cacheRead, 82_000);
    assert.equal(cpMulti.output, 2_000);
    assert.equal(cpMulti.thinking, 400);
    assert.equal(cpMulti.attempts.length, 2);

    const cpFallback = parsed.calls.find((c) => c.kind === "compaction" && c.idx === 2);
    assert.equal(cpFallback.input, 1_000);
    assert.equal(cpFallback.cacheWrite, 500);
    assert.equal(cpFallback.cacheRead, 10_000);
    assert.equal(cpFallback.output, 800);

    // Full store migration + scan + report + API
    const store = openStore(storePath);
    const scanRes = scan(store, { geminiDir: root });
    assert.equal(scanRes.length, 1);
    assert.equal(scanRes[0].newCalls, 3);

    const rep = report(store, { days: 30, by: "model", tz: "utc" });
    assert.equal(rep.totals.input, 19_000);
    assert.equal(rep.totals.cacheWrite, 53_500);
    assert.equal(rep.totals.cacheRead, 232_000);
    assert.equal(rep.totals.prompt, 19_000 + 53_500 + 232_000);
    assert.equal(rep.totals.output, 4_800);
    assert.equal(rep.totals.thinking, 1_100);
    assert.equal(rep.totals.responseOutput, 3_700);
    assert.equal(rep.totals.total, 19_000 + 53_500 + 232_000 + 4_800);
    approx(rep.totals.cacheHit, 232_000 / (19_000 + 53_500 + 232_000));
    approx(
      rep.totals.costUsd,
      (19_000 * 4.0 + 53_500 * 5.0 + 232_000 * 0.2 + 4_800 * 20.0) / 1e6,
    );

    const ov = overview(store, { days: 30, tz: "utc" });
    assert.equal(ov.totals.cacheWrite, 53_500);
    approx(ov.totals.costUsd, rep.totals.costUsd);
    assert.equal(ov.totals.maxContext, 200_000);

    const convView = conversation(store, { id: "conv-001", tz: "utc" });
    assert.equal(convView.found, true);
    assert.equal(convView.calls[0].cacheWrite, 50_000);
    assert.equal(convView.calls[0].context, 200_000);
    assert.equal(dateBucket(t0, "utc"), "2026-12-04");

    // Browser-level overrides & global discount (read-only GET query params)
    const ovDiscount = overview(store, { days: 30, tz: "utc", discount: "20" });
    approx(ovDiscount.totals.costUsd, ov.totals.costUsd * 0.8);
    assert.ok(ovDiscount.daily[0].surfaceCostUsd.cli > 0);

    const ovCustom = overview(store, {
      days: 30,
      tz: "utc",
      overrides: JSON.stringify({ "claude-opus-5-5": { input: 2.0, cache_write: 0, cache_read: 0.1, output: 10.0 } }),
    });
    assert.equal(ovCustom.hasOverrides, true);
    approx(ovCustom.totals.cacheWriteUsd, 0);
    approx(ovCustom.totals.costUsd, (19_000 * 2.0 + 232_000 * 0.1 + 4_800 * 10.0) / 1e6);

    const catalog = prices(store);
    assert.ok(catalog.models.some((m) => m.id === "gemini-4-neon"));
    assert.deepEqual(catalog.unpricedModels, []);
    store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("browser override parser validates inputs and merges unmapped models in memory", () => {
  const base = loadPriceTable();
  assert.throws(() => parseBrowserOverrides("["), /JSON/);
  assert.throws(() => parseBrowserOverrides("[]"), /JSON object/);

  const custom = applyCustomOverrides(base, {
    "gemini-auto": { input: 1.5, cache_write: null, cache_read: 0.075, output: 7.5 },
  });
  const p = priceCall(
    { model: "gemini-auto", ts: Date.now(), input: 100_000, cacheWrite: 0, cacheRead: 200_000, output: 10_000, thinking: 0 },
    { table: custom, discountPct: 10 },
  );
  assert.equal(p.priced, true);
  approx(p.costUsd, ((100_000 * 1.5 + 200_000 * 0.075 + 10_000 * 7.5) / 1e6) * 0.9);
});

test("expanded catalog prices GPT-6 (>272k), Claude Fable, Vertex MaaS, and Grok (>200k)", () => {
  const table = loadPriceTable();
  const ts = Date.parse("2026-12-08T00:00:00Z");

  // GPT-6.1 Sol short vs long (>272k) and cache write 0 vs >0
  const solShort = priceCall(
    { model: "GPT-6.1 Sol (High)", ts, input: 100_000, cacheWrite: 0, cacheRead: 100_000, output: 10_000, thinking: 0 },
    { table },
  );
  assert.equal(solShort.priced, true);
  assert.equal(solShort.priceModelId, "gpt-6.1-sol");
  assert.equal(solShort.longContext, false);
  approx(solShort.costUsd, (100_000 * 2.0 + 100_000 * 0.1 + 10_000 * 10.0) / 1e6);

  const solLong = priceCall(
    { model: "gpt-6.2-sol-xhigh", ts, input: 200_000, cacheWrite: 50_000, cacheRead: 50_000, output: 20_000, thinking: 0 },
    { table },
  );
  assert.equal(solLong.priced, true);
  assert.equal(solLong.priceModelId, "gpt-6.2-sol");
  assert.equal(solLong.longContext, true);
  approx(solLong.costUsd, (200_000 * 4.0 + 50_000 * 5.0 + 50_000 * 0.2 + 20_000 * 15.0) / 1e6);

  // GPT-6 Luna (including -none)
  const luna = priceCall(
    { model: "gpt-6-luna-none", ts, input: 500_000, cacheWrite: 0, cacheRead: 0, output: 100_000, thinking: 0 },
    { table },
  );
  assert.equal(luna.priced, true);
  assert.equal(luna.priceModelId, "gpt-6-luna");
  assert.equal(luna.longContext, true);
  approx(luna.costUsd, (500_000 * 0.2 + 100_000 * 0.75) / 1e6);

  // Claude Fable 5.2
  const fable = priceCall(
    { model: "Claude Fable 5.2 (High)", ts, input: 100_000, cacheWrite: 100_000, cacheRead: 1_000_000, output: 10_000, thinking: 0 },
    { table },
  );
  assert.equal(fable.priced, true);
  assert.equal(fable.priceModelId, "claude-fable-5-2");
  approx(fable.costUsd, (100_000 * 8.0 + 100_000 * 10.0 + 1_000_000 * 0.2 + 10_000 * 40.0) / 1e6);

  // Vertex MaaS open-weight models
  const oss = priceCall(
    { model: "openai/gpt-oss-120b-maas", ts, input: 1_000_000, cacheWrite: 0, cacheRead: 0, output: 1_000_000, thinking: 0 },
    { table },
  );
  assert.equal(oss.priced, true);
  assert.equal(oss.priceModelId, "gpt-oss-120b");
  approx(oss.costUsd, 0.45);

  const maverick = priceCall(
    { model: "llama-4-maverick-17b-128e-instruct-maas", ts, input: 1_000_000, cacheWrite: 0, cacheRead: 0, output: 1_000_000, thinking: 0 },
    { table },
  );
  assert.equal(maverick.priced, true);
  approx(maverick.costUsd, 1.5);

  // Grok 4.7 >200k tier
  const grok = priceCall(
    { model: "xai/grok-4.7", ts, input: 250_000, cacheWrite: 0, cacheRead: 0, output: 10_000, thinking: 0 },
    { table },
  );
  assert.equal(grok.priced, true);
  assert.equal(grok.longContext, true);
  approx(grok.costUsd, (250_000 * 4.0 + 10_000 * 12.0) / 1e6);
});

test("Problem 2: cyber/sonnet-4-6 split rates and extended suffix normalization", () => {
  assert.equal(normalizeModelId("gpt-6-luna-none"), "gpt-6-luna");
  assert.equal(normalizeModelId("gemini-3.5-flash-extra-low"), "gemini-3.5-flash");
  assert.equal(normalizeModelId("gemini-4-argon-minimal"), "gemini-4-argon");
  assert.equal(normalizeModelId("gemini-2.5-flash-001"), "gemini-2.5-flash");
  assert.equal(normalizeModelId("gemini-2.5-flash-preview-05-20"), "gemini-2.5-flash");
  assert.equal(normalizeModelId("claude-sonnet-4-5-20250929-thinking"), "claude-sonnet-4-5");
  assert.equal(normalizeModelId("gpt-5.4-2026-04-14"), "gpt-5.4");
  assert.equal(normalizeModelId("gemini-3.8-flash-cyber"), "gemini-3.8-flash-cyber");

  const table = loadPriceTable();
  const ts = Date.parse("2026-12-08T00:00:00Z");

  // gemini-3.8-flash-cyber bills at $1.50/$0.15/$7.50, not $0.75/$0.075/$3.75
  const cyber = priceCall(
    { model: "gemini-3.8-flash-cyber", ts, input: 1_000_000, cacheWrite: 0, cacheRead: 1_000_000, output: 100_000, thinking: 0 },
    { table },
  );
  assert.equal(cyber.priced, true);
  assert.equal(cyber.priceModelId, "gemini-3.8-flash-cyber");
  approx(cyber.costUsd, 1.5 + 0.15 + 0.75);

  // claude-sonnet-4-6 stays flat above 200k; claude-sonnet-4-5 steps up to 2x
  const s46 = priceCall(
    { model: "claude-sonnet-4-6", ts, input: 250_000, cacheWrite: 0, cacheRead: 0, output: 10_000, thinking: 0 },
    { table },
  );
  assert.equal(s46.priceModelId, "claude-sonnet-4-6");
  assert.equal(s46.longContext, false);
  approx(s46.costUsd, (250_000 * 3.0 + 10_000 * 15.0) / 1e6);

  const s45 = priceCall(
    { model: "claude-sonnet-4-5-20250929", ts, input: 250_000, cacheWrite: 0, cacheRead: 0, output: 10_000, thinking: 0 },
    { table },
  );
  assert.equal(s45.priceModelId, "claude-sonnet-4-5");
  assert.equal(s45.longContext, true);
  approx(s45.costUsd, (250_000 * 6.0 + 10_000 * 22.5) / 1e6);
});
