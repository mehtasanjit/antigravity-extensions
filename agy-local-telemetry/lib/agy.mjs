// Reads Antigravity's on-device data folders (~/.gemini/antigravity*), which every surface
// writes in the same layout:
//   <data folder>/conversations/<conversation id>.db   one SQLite database per conversation
//   <data folder>/conversation_summaries.db            one row per conversation (project, folders)
// Seen on this machine: `antigravity` (AGY 2.0 / Hub) and `antigravity-cli` (agy CLI). The IDE
// extension starts agy itself; any other `antigravity*` folder holding `conversations/` is read too.
//
// Field paths used (verified against Antigravity's on-device conversation SQLite schema):
//   gen_metadata row (one per model call):
//     1.4.2 input (uncached) · 1.4.4 cache write · 1.4.5 cache read
//     1.4.3 output (includes thinking) · 1.4.9 thinking · 1.4.10 response output (excl. thinking)
//     1.4.11 response ID · 1.9.4 start time · 1.11 TTFT · 1.12 streaming duration
//     1.14 retries · 1.17 retry_infos (2 usage, 3 error, 5 retry_reason)
//     1.19 response model · 1.21 model display name · 2 step indices · 4 turn ID · 5 error text
//   steps.metadata: 1 start · 8 end (timestamps) · 9 model_usage · 12 turn ID · 28 retry_infos
//   CHECKPOINT step (type 23, context compaction): per-attempt usage at 28.2, fallback summed at 9
//   trajectory_metadata_blob 'main': 7 workspace folders (file:// URLs, sorted) ·
//     1 per folder {1 folder, 2 git root, 3 {1 owner/repo, 2 remote URL}, 4 branch} · 5 parent ·
//     6 top-level · 4.1 subagent type

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { durationMs, messages, num, nums, text, texts, timestampMs } from "./protobuf.mjs";

const CHECKPOINT_STEP = 23;
const MODEL_STEP = 15;
// Bump when reading changes, so the record re-reads every conversation once.
export const READER_VERSION = 3;

const KNOWN_SURFACES = {
  antigravity: { surface: "hub", client: "antigravity_hub", label: "AGY 2.0 (Hub)" },
  "antigravity-cli": { surface: "cli", client: "antigravity_cli", label: "agy CLI" },
};

export function surfaceFor(folderName) {
  if (KNOWN_SURFACES[folderName]) return KNOWN_SURFACES[folderName];
  if (/ide/i.test(folderName)) return { surface: "ide", client: "antigravity_ide", label: "IDE extension" };
  const s = folderName.replace(/^antigravity-?/, "") || "unknown";
  return { surface: s, client: `antigravity_${s.replace(/[^A-Za-z0-9]/g, "_")}`, label: folderName };
}

// Only Antigravity's own data folders are read: `antigravity` or `antigravity-<surface>` holding a
// `conversations/` folder. Nothing else under ~/.gemini is ever opened.
const ANTIGRAVITY_FOLDER = /^antigravity(-[a-z0-9]+)*$/;

export function discoverDataFolders(geminiDir = join(homedir(), ".gemini")) {
  if (!existsSync(geminiDir)) return [];
  return readdirSync(geminiDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && ANTIGRAVITY_FOLDER.test(d.name) && existsSync(join(geminiDir, d.name, "conversations")))
    .map((d) => ({ name: d.name, path: join(geminiDir, d.name), ...surfaceFor(d.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Size and modification time of a database and its write-ahead log: unchanged means nothing new.
export function fingerprint(file) {
  const part = (f) => (existsSync(f) ? `${statSync(f).size}:${Math.floor(statSync(f).mtimeMs)}` : "-");
  return `${part(file)}|${part(`${file}-wal`)}`;
}

// agy keeps its databases open (WAL mode). Read a private copy of the database and its log, so
// nothing is ever written beside agy's files and every table is seen as of one moment.
function openSnapshot(file, tmp) {
  const dest = join(tmp, `${createHash("sha1").update(file).digest("hex").slice(0, 16)}.db`);
  copyFileSync(file, dest);
  if (existsSync(`${file}-wal`)) copyFileSync(`${file}-wal`, `${dest}-wal`);
  return new DatabaseSync(dest);
}

const bytes = (b) => (b ? new Uint8Array(b) : null);
const parseJsonList = (s) => {
  try {
    const v = JSON.parse(s || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

// Decodes a ModelUsageStats submessage. Across all Antigravity model codecs:
//   input (2), cache_write (4), and cache_read (5) are mutually exclusive -> prompt = 2 + 4 + 5
//   output (3) always includes thinking (9); response_output (10) excludes thinking
export function extractUsage(u) {
  if (!u) return null;
  const rawIn = num(u, "2");
  const rawOut = num(u, "3");
  const rawCw = num(u, "4");
  const rawCr = num(u, "5");
  const hasTokens = rawIn !== null || rawOut !== null || rawCw !== null || rawCr !== null;
  const input = rawIn ?? 0;
  const cacheWrite = rawCw ?? 0;
  const cacheRead = rawCr ?? 0;
  const output = rawOut ?? 0;
  const thinking = num(u, "9") ?? 0;
  const rawResp = num(u, "10");
  const responseOutput = rawResp !== null ? rawResp : Math.max(0, output - thinking);
  return { input, cacheWrite, cacheRead, output, thinking, responseOutput, hasTokens };
}

function stripAttempt(u) {
  return {
    input: u.input,
    cacheWrite: u.cacheWrite,
    cacheRead: u.cacheRead,
    output: u.output,
    thinking: u.thinking,
    responseOutput: u.responseOutput,
  };
}

function sumUsage(items) {
  const out = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, thinking: 0, responseOutput: 0 };
  for (const u of items) {
    out.input += u.input;
    out.cacheWrite += u.cacheWrite;
    out.cacheRead += u.cacheRead;
    out.output += u.output;
    out.thinking += u.thinking;
    out.responseOutput += u.responseOutput;
  }
  return out;
}

function attemptsMatchTotal(attempts, total) {
  if (attempts.length < 2 || !total) return false;
  const s = sumUsage(attempts);
  return s.input === total.input && s.cacheWrite === total.cacheWrite && s.cacheRead === total.cacheRead && s.output === total.output;
}

function extractRetryAttempts(retryInfoMsgs) {
  const out = [];
  for (const ri of retryInfoMsgs) {
    const u = extractUsage(messages(ri, "2")[0]);
    if (u && u.hasTokens && u.input + u.cacheWrite + u.cacheRead + u.output > 0) out.push(stripAttempt(u));
  }
  return out;
}

export function readSummaries(dataFolder, tmp) {
  const out = new Map();
  const file = join(dataFolder, "conversation_summaries.db");
  if (!existsSync(file)) return out;
  const db = openSnapshot(file, tmp);
  try {
    const rows = db
      .prepare("SELECT conversation_id, title, project_id, workspace_uris, parent_conversation_id, agent_name, last_modified_time FROM conversation_summaries")
      .all();
    for (const r of rows) {
      out.set(r.conversation_id, {
        title: r.title || null,
        projectId: r.project_id || null,
        workspaceUris: parseJsonList(r.workspace_uris),
        parentId: r.parent_conversation_id || null,
        agentName: r.agent_name || null,
        lastModifiedMs: Date.parse(r.last_modified_time) || null,
      });
    }
  } finally {
    db.close();
  }
  return out;
}

export function readConversation(file, tmp) {
  const db = openSnapshot(file, tmp);
  try {
    const meta = bytes(db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get()?.data);
    const conversation = {
      folders: texts(meta, "7"),
      git: messages(meta, "1").map((e) => ({
        folder: text(e, "1"),
        root: text(e, "2"),
        remote: text(e, "3.2"), // 3 is {1 "owner/repo", 2 remote URL}
        remoteName: text(e, "3.1"),
        branch: text(e, "4"),
      })),
      parentId: text(meta, "5"),
      topLevelId: text(meta, "6"),
      subagentType: text(meta, "4.1"),
    };

    const stepTime = new Map();
    const turnTime = new Map();
    const modelSteps = new Map();
    const checkpoints = [];
    for (const s of db.prepare("SELECT idx, step_type, metadata FROM steps ORDER BY idx").iterate()) {
      const md = bytes(s.metadata);
      if (!md) continue;
      const turn = text(md, "12");
      const startTs = timestampMs(md, "1");
      const endTs = timestampMs(md, "8");
      const t = endTs ?? startTs;
      if (startTs !== null || endTs !== null) stepTime.set(s.idx, startTs ?? endTs);
      if (turn && t !== null) turnTime.set(turn, Math.max(turnTime.get(turn) ?? 0, t));
      if (s.step_type === MODEL_STEP && turn) {
        if (!modelSteps.has(turn)) modelSteps.set(turn, []);
        modelSteps.get(turn).push(startTs ?? t);
      }
      if (s.step_type === CHECKPOINT_STEP) {
        const riMsgs = messages(md, "28");
        const attempts = extractRetryAttempts(riMsgs);
        let usage = null;
        if (attempts.length > 0) {
          usage = sumUsage(attempts);
        } else {
          const fallback = extractUsage(messages(md, "9")[0]);
          if (fallback?.hasTokens) usage = stripAttempt(fallback);
        }
        if (usage) {
          checkpoints.push({
            idx: s.idx,
            turn,
            ts: startTs ?? t,
            ...usage,
            retries: Math.max(0, riMsgs.length - 1),
            ttftMs: null,
            streamMs: null,
            attempts: attempts.length > 1 ? attempts : null,
          });
        }
      }
    }

    const calls = [];
    for (const r of db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx").iterate()) {
      const d = bytes(r.data);
      const usage = extractUsage(messages(d, "1.4")[0]);
      const riMsgs = messages(d, "1.17");
      const lastRi = riMsgs.length ? riMsgs[riMsgs.length - 1] : null;
      const lastRetryReason = lastRi ? (num(lastRi, "5") ?? 0) : 0;
      const lastRetryErr = lastRi ? text(lastRi, "3") : null;
      const error = text(d, "5") || lastRetryErr || (lastRetryReason > 0 ? `retry_reason_${lastRetryReason}` : null);
      const answered = Boolean(usage?.hasTokens);
      if (!answered && !error) continue; // still being written: read again next scan
      const rid = text(d, "1.4.11") ?? (num(d, "1.4.11") !== null ? String(num(d, "1.4.11")) : null);
      const attempts = extractRetryAttempts(riMsgs);
      const perAttempt = answered && attemptsMatchTotal(attempts, usage) ? attempts : null;
      let ts = timestampMs(d, "1.9.4");
      if (ts === null) {
        for (const si of nums(d, "2")) {
          const st = stepTime.get(si);
          if (st !== undefined && st !== null) {
            ts = st;
            break;
          }
        }
      }
      const rawModel = (text(d, "1.19") || text(d, "1.21") || "").trim();
      calls.push({
        kind: "call",
        idx: r.idx,
        turn: text(d, "4"),
        model: rawModel || null,
        responseId: rid,
        failed: !answered,
        error: answered ? null : error,
        input: usage?.input ?? 0,
        cacheWrite: usage?.cacheWrite ?? 0,
        cacheRead: usage?.cacheRead ?? 0,
        output: usage?.output ?? 0,
        thinking: usage?.thinking ?? 0,
        responseOutput: usage?.responseOutput ?? 0,
        retries: num(d, "1.14") ?? Math.max(0, riMsgs.length - 1),
        ttftMs: durationMs(d, "1.11"),
        streamMs: durationMs(d, "1.12"),
        attempts: perAttempt,
        ts: ts !== null ? ts : undefined,
        hash: createHash("sha1").update(d).digest("hex").slice(0, 12),
      });
    }

    // Failed rows and compactions name no model: take the nearest earlier call's (else later).
    let last = null;
    for (const c of calls) c.model ? (last = c.model) : (c.model = last);
    let next = null;
    for (let i = calls.length - 1; i >= 0; i--) calls[i].model ? (next = calls[i].model) : (calls[i].model = next);
    const turnModel = new Map(calls.filter((c) => c.turn && c.model).map((c) => [c.turn, c.model]));
    // Fallback per-call start times when neither chat_start_metadata nor step_indices gave one.
    for (const [turn, starts] of modelSteps) {
      const answered = calls.filter((c) => c.turn === turn && !c.failed);
      if (answered.length === starts.length) answered.forEach((c, i) => { if (c.ts === undefined && starts[i] !== null) c.ts = starts[i]; });
    }
    for (const k of checkpoints) {
      calls.push({ kind: "compaction", ...k, model: turnModel.get(k.turn) ?? last ?? next, responseId: null, failed: false, error: null, hash: "" });
    }
    for (const c of calls) if (c.ts === undefined) c.ts = c.turn ? (turnTime.get(c.turn) ?? null) : null;
    return { ...conversation, calls };
  } finally {
    db.close();
  }
}
