import "dotenv/config";
import WebSocket from "ws";
import { initDatabase } from "./db.js";
import { GameEngine } from "./gameEngine.js";
import { FluxerRestClient } from "./fluxerClient.js";
import { CommandHandler } from "./commands.js";

const token = process.env.FLUXER_BOT_TOKEN;
const gatewayUrl =
  process.env.FLUXER_GATEWAY_URL || "wss://fluxer.wilsonserver.xyz/gateway?v=1&encoding=json";
const apiBase = process.env.FLUXER_API_BASE || "https://fluxer.wilsonserver.xyz/api/v1";
const dataDir = process.env.POKETWO_DATA_DIR || "/data/poketwo-data";
const sqlitePath = process.env.SQLITE_PATH || "/data/db/fluxertwo.db";
const spawnThreshold = Number(process.env.SPAWN_THRESHOLD || 20);

if (!token) {
  console.error("Missing FLUXER_BOT_TOKEN in environment.");
  process.exit(1);
}

const db = initDatabase(sqlitePath, dataDir);
const engine = new GameEngine(db, spawnThreshold);
await engine.getBattleData();
const fluxer = new FluxerRestClient({ token, apiBase });
const commands = new CommandHandler(engine, fluxer);

let heartbeatInterval = null;
let sequence = null;

function connectGateway() {
  const ws = new WebSocket(gatewayUrl);

  ws.on("open", () => {
    console.log("Connected to Fluxer Gateway.");
    const identifyPayload = {
      op: 2,
      d: {
        token,
        flags: 0,
        properties: {
          os: "linux",
          browser: "fluxmon",
          device: "fluxmon",
        },
      },
    };
    ws.send(JSON.stringify(identifyPayload));
  });

  ws.on("message", async (raw) => {
    const text = raw.toString();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      console.log("[ws] Non-JSON frame:", text);
      return;
    }

    if (typeof payload.s === "number") sequence = payload.s;

    if (payload.op !== 11 && payload.op !== 0) {
      console.log("[ws] Control frame:", JSON.stringify(payload));
    }

    if (payload.op === 10 && payload.d?.heartbeat_interval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ op: 1, d: sequence }));
        }
      }, payload.d.heartbeat_interval);
    }

    if (payload.op === 0) {
      console.log("[ws] Dispatch event:", payload.t);
      if (payload.t === "MESSAGE_CREATE") {
    try {
      await commands.handleMessage(payload.d);
    } catch (err) {
      console.error("[cmd] handleMessage error:", err);
    }
  } else if (payload.t === "MESSAGE_REACTION_ADD") {
        await commands.handleReactionAdd(payload.d);
      }
    }
  });

  ws.on("close", (code, reason) => {
    clearInterval(heartbeatInterval);
    const reasonStr = reason ? reason.toString() : "";
    console.warn(`Fluxer Gateway closed (code=${code}, reason="${reasonStr}"); reconnecting in 3s...`);
    setTimeout(connectGateway, 3000);
  });

  ws.on("error", (err) => {
    console.error("Gateway error:", err.message);
  });
}

// --- 30-minute spawn window scheduler ---
const spawnLifetimeMin = Math.max(1, Number(process.env.SPAWN_LIFETIME_MINUTES || 10));
const windowMinutes = Math.max(1, Number(process.env.SPAWN_WINDOW_MINUTES || 30));
const minPerWindow = Math.max(1, Number(process.env.SPAWN_MIN_PER_WINDOW || 1));
const maxPerWindow = Math.max(minPerWindow, Number(process.env.SPAWN_MAX_PER_WINDOW || 5));
const windowMs = windowMinutes * 60 * 1000;
const channelWindows = new Map();

function getAllowedChannelIds() {
  const allowedCategory = (process.env.ALLOWED_CATEGORY_ID || "").trim();
  const allowedChannels = (process.env.ALLOWED_CHANNEL_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const ids = new Set(allowedChannels);
  if (allowedCategory && commands.channelParentCache instanceof Map) {
    for (const [cid, parentId] of commands.channelParentCache.entries()) {
      if (String(parentId) === allowedCategory) {
        ids.add(String(cid));
      }
    }
  }
  return Array.from(ids);
}

function ensureWindowPlan(cid, windowStart, now) {
  const current = channelWindows.get(cid);
  if (current && current.windowStart === windowStart) {
    return current;
  }
  const count = Math.floor(Math.random() * (maxPerWindow - minPerWindow + 1)) + minPerWindow;
  const slots = [];
  for (let i = 0; i < count; i++) {
    const targetTime = windowStart + Math.floor(Math.random() * windowMs);
    slots.push(Math.max(targetTime, now));
  }
  slots.sort((a, b) => a - b);
  const plan = { windowStart, slots, nextIdx: 0 };
  channelWindows.set(cid, plan);
  return plan;
}

setInterval(async () => {
  try {
    const now = Date.now();
    const windowStart = Math.floor(now / windowMs) * windowMs;
    for (const cid of getAllowedChannelIds()) {
      engine.pruneExpiredSpawns(spawnLifetimeMin);
      const plan = ensureWindowPlan(cid, windowStart, now);
      while (plan.nextIdx < plan.slots.length && now >= plan.slots[plan.nextIdx]) {
        plan.nextIdx += 1;
        const events = engine.spawnWindowPokemon(cid, spawnLifetimeMin);
        if (events.length > 0) {
          await commands.emitGameEvents(cid, events);
          break;
        }
      }
    }
  } catch (err) {
    console.error("Spawn window scheduler error:", err);
  }
}, 15000);
// --- end 30-minute spawn window scheduler ---
const fixedBatchChannelId = "1576317592556011520";
setInterval(async () => { try { const ev = engine.spawnBatchPokemon(fixedBatchChannelId, 5, spawnLifetimeMin); if (ev.length) await commands.emitGameEvents(fixedBatchChannelId, ev); } catch (e) { console.error(e); } }, 600000);

    connectGateway();
