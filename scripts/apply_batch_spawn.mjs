import fs from "fs";

function replaceBetween(src, startStr, endStr, replacement) {
const start = src.indexOf(startStr);
if (start === -1) throw new Error(`Missing start marker: ${startStr}`);
const end = src.indexOf(endStr, start);
if (end === -1) throw new Error(`Missing end marker: ${endStr}`);
return src.slice(0, start) + replacement + src.slice(end);
}

let ge = fs.readFileSync("/app/src/gameEngine.js", "utf8");

ge = replaceBetween(
ge,
"  pruneExpiredSpawns(",
"\n  spawnWindowPokemon(",
[
"  getChannelSpawnList(channelId) {",
"    const cid = String(channelId);",
"    const val = this.activeSpawns.get(cid);",
"    if (!val) return [];",
"    return Array.isArray(val) ? val : [val];",
"  }",
"",
"  pruneExpiredSpawns(maxAgeMinutes = 10) {",
"    const ttlMs = Math.max(1, Number(maxAgeMinutes) || 10) * 60 * 1000;",
"    const now = Date.now();",
"    for (const [cid, val] of this.activeSpawns.entries()) {",
"      const list = Array.isArray(val) ? val : val ? [val] : [];",
"      const kept = list.filter(",
"        (spawn) => !(spawn && typeof spawn.spawnedAt === \"number\" && now - spawn.spawnedAt >= ttlMs)",
"      );",
"      if (kept.length > 0) {",
"        this.activeSpawns.set(cid, kept);",
"      } else {",
"        this.activeSpawns.delete(cid);",
"      }",
"    }",
"  }",
].join("\n")
);

ge = replaceBetween(
ge,
"  spawnWindowPokemon(",
"\n  registerChatMessage(",
[
"  spawnBatchPokemon(channelId, count = 5, maxAgeMinutes = 10) {",
"    const cid = String(channelId);",
"    this.pruneExpiredSpawns(maxAgeMinutes);",
"    const ch = this.getChannelState(cid);",
"    const list = this.getChannelSpawnList(cid);",
"    const events = [];",
"    const total = Math.max(1, Number(count) || 5);",
"    for (let i = 0; i < total; i++) {",
"      if (ch.incense_spawns_left > 0) {",
"        ch.incense_spawns_left -= 1;",
"        this.db",
"          .prepare(\"UPDATE channel_state SET incense_spawns_left = ? WHERE channel_id = ?\")",
"          .run(ch.incense_spawns_left, cid);",
"      }",
"      const species = this.pickRandomSpecies();",
"      const shiny = Math.random() < 1 / 4096;",
"      const spawn = { species, shiny, spawnedAt: Date.now() };",
"      list.push(spawn);",
"      events.push({ type: \"SPAWN\", channelId: cid, spawn });",
"    }",
"    this.activeSpawns.set(cid, list);",
"    return events;",
"  }",
"",
"  spawnWindowPokemon(channelId, maxAgeMinutes = 10) {",
"    const cid = String(channelId);",
"    this.pruneExpiredSpawns(maxAgeMinutes);",
"    const list = this.getChannelSpawnList(cid);",
"    if (list.length > 0) return [];",
"    const ch = this.getChannelState(cid);",
"    if (ch.incense_spawns_left > 0) {",
"      this.db",
"        .prepare(\"UPDATE channel_state SET incense_spawns_left = ? WHERE channel_id = ?\")",
"        .run(ch.incense_spawns_left - 1, cid);",
"    }",
"    const species = this.pickRandomSpecies();",
"    const shiny = Math.random() < 1 / 4096;",
"    const spawn = { species, shiny, spawnedAt: Date.now() };",
"    list.push(spawn);",
"    this.activeSpawns.set(cid, list);",
"    return [{ type: \"SPAWN\", channelId: cid, spawn }];",
"  }",
].join("\n")
);

ge = replaceBetween(
ge,
"  attemptCatch(",
"\n  buyItem(",
[
"  attemptCatch(channelId, userId, username, guess) {",
"    this.pruneExpiredSpawns(Number(process.env.SPAWN_LIFETIME_MINUTES || 10));",
"    const cid = String(channelId);",
"    const list = this.getChannelSpawnList(cid);",
"    if (!list.length) return { ok: false, reason: \"NO_SPAWN\" };",
"    const idx = list.findIndex((s) => s && this.matchesSpecies(s.species.id, guess));",
"    if (idx === -1) return { ok: false, reason: \"WRONG_NAME\" };",
"    const [spawn] = list.splice(idx, 1);",
"    if (list.length > 0) {",
"      this.activeSpawns.set(cid, list);",
"    } else {",
"      this.activeSpawns.delete(cid);",
"    }",
"    this.ensureUser(userId, username);",
"    const level = Math.floor(Math.random() * 25) + 1;",
"    const caught = this.insertPokemonForUser(userId, spawn.species, level, spawn.shiny);",
"    this.db.prepare(\"UPDATE users SET coins = coins + 25 WHERE user_id = ?\").run(userId);",
"    return { ok: true, caught, coinsEarned: 25 };",
"  }",
].join("\n")
);

ge = ge.replace(
"    if (!this.activeSpawns.has(channelId)) {",
"    if (this.getChannelSpawnList(channelId).length === 0) {"
);
ge = ge.replace(
"        this.activeSpawns.set(channelId, spawn);",
"        this.activeSpawns.set(String(channelId), [spawn]);"
);

fs.writeFileSync("/app/src/gameEngine.js", ge, "utf8");

let cmd = fs.readFileSync("/app/src/commands.js", "utf8");
cmd = replaceBetween(
cmd,
"      case \"h\": {",
"\n      case \"p\":",
[
"      case \"h\": {",
"        const raw = this.engine.activeSpawns.get(channelId);",
"        const spawns = Array.isArray(raw) ? raw : raw ? [raw] : [];",
"        if (!spawns.length) {",
"          await this.fluxer.sendMessage(channelId, \"No wild Pokémon is active in this channel.\");",
"          return;",
"        }",
"        const hints = spawns.map((s) => \"`\" + generateHint(s.species.name) + \"`\").join(\" • \");",
"        await this.fluxer.sendMessage(channelId, `💡 Hint${spawns.length > 1 ? \"s\" : \"\"}: ${hints}`);",
"        break;",
"      }",
].join("\n")
);
fs.writeFileSync("/app/src/commands.js", cmd, "utf8");

let idx = fs.readFileSync("/app/src/index.js", "utf8");
const marker = "// --- end 30-minute spawn window scheduler ---";
if (!idx.includes("fixedBatchChannelId")) {
const snippet = [
"",
"// --- 10-minute 5-Pokémon batch spawn in channel 1576317592556011520 ---",
"const fixedBatchChannelId = \"1576317592556011520\";",
"setInterval(async () => {",
"  try {",
"    const ev = engine.spawnBatchPokemon(fixedBatchChannelId, 5, spawnLifetimeMin);",
"    if (ev.length > 0) {",
"      await commands.emitGameEvents(fixedBatchChannelId, ev);",
"    }",
"  } catch (err) {",
"    console.error(\"10-minute batch spawn error:\", err);",
"  }",
"}, 10 * 60 * 1000);",
"// --- end 10-minute 5-Pokémon batch spawn ---",
].join("\n");
if (!idx.includes(marker)) throw new Error("Missing scheduler end marker in src/index.js");
idx = idx.replace(marker, marker + snippet);
fs.writeFileSync("/app/src/index.js", idx, "utf8");
}

console.log("Applied batch spawn updates cleanly.");
