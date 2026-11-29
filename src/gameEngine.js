import { findShopItem } from "./shopData.js";

const STAT_KEYS = ["hp", "atk", "def", "spAtk", "spDef", "spd"];

function mapPokemonRow(row) {
  return {
    id: row.id,
    slot: row.slot,
    speciesId: row.species_id,
    dex: row.dex,
    name: row.name,
    shiny: Boolean(row.shiny),
    level: row.level,
    xp: row.xp,
    ivs: {
      hp: row.hp,
      atk: row.atk,
      def: row.def,
      spAtk: row.sp_atk,
      spDef: row.sp_def,
      spd: row.spd,
    },
    ivPercent: row.iv_percent,
    favorite: Boolean(row.favorite),
    xpBlocked: Boolean(row.xp_blocked),
  };
}

export class GameEngine {
  constructor(db, spawnThreshold = 20) {
    this.db = db;
    this.spawnThreshold = spawnThreshold;
    this.activeSpawns = new Map();
    this.trades = new Map();
    this.nextTradeId = 1;
    this.battles = new Map();
    this.nextBattleId = 1;
    this.battleDataPromise = this.loadBattleCsvData().then((d) => { this.battleData = d; return d; });
    this.ensureMovesColumn();
  }

  getTotalSpeciesCount() {
    return this.db.prepare(`SELECT COUNT(*) AS cnt FROM species`).get().cnt;
  }

  getSpeciesPage(page, pageSize = 10) {
    const total = this.getTotalSpeciesCount();
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(Math.max(1, page), totalPages);
    const offset = (safePage - 1) * pageSize;
    const rows = this.db
      .prepare(`SELECT * FROM species ORDER BY dex ASC, id ASC LIMIT ? OFFSET ?`)
      .all(pageSize, offset);
    return { rows, total, totalPages, safePage };
  }

  pickRandomSpecies() {
    const candidates = this.db
      .prepare(`SELECT * FROM species WHERE catchable = 1 AND rarity > 0`)
      .all();
    const pool = candidates.length > 0 ? candidates : this.db.prepare(`SELECT * FROM species`).all();
    const totalWeight = pool.reduce((sum, s) => sum + Number(s.rarity || 1), 0);
    let roll = Math.random() * totalWeight;
    for (const sp of pool) {
      roll -= Number(sp.rarity || 1);
      if (roll <= 0) return sp;
    }
    return pool[0];
  }

  matchesSpecies(speciesId, guess) {
    const normalized = guess.trim().toLowerCase();
    if (!normalized) return false;
    const row = this.db
      .prepare(
        `SELECT 1 FROM species_aliases WHERE species_id = ? AND alias = ? LIMIT 1`
      )
      .get(speciesId, normalized);
    return Boolean(row);
  }

  ensureUser(userId, username = null) {
    this.db.prepare(`INSERT OR IGNORE INTO users (user_id, username) VALUES (?, ?)`).run(
      userId,
      username || "Trainer"
    );
    if (username) {
      this.db.prepare(`UPDATE users SET username = ? WHERE user_id = ?`).run(username, userId);
    }

    const row = this.db.prepare(`SELECT * FROM users WHERE user_id = ?`).get(userId);
    const pokemonRows = this.db
      .prepare(`SELECT * FROM pokemon WHERE user_id = ? ORDER BY slot ASC`)
      .all(userId);
    const dexRows = this.db.prepare(`SELECT dex FROM dex_caught WHERE user_id = ?`).all(userId);
    const itemRows = this.db
      .prepare(`SELECT item_id, quantity FROM user_items WHERE user_id = ? AND quantity > 0`)
      .all(userId);

    const items = {};
    for (const r of itemRows) items[r.item_id] = r.quantity;

    return {
      userId: row.user_id,
      username: row.username,
      coins: row.coins,
      shards: row.shards,
      selectedSlot: row.selected_slot,
      nextSlot: row.next_slot,
      shinyCharmActive: Boolean(row.shiny_charm_active),
      pokemon: pokemonRows.map(mapPokemonRow),
      dexCaught: new Set(dexRows.map((r) => r.dex)),
      items,
    };
  }

  getChannelState(channelId) {
    this.db.prepare(`INSERT OR IGNORE INTO channel_state (channel_id) VALUES (?)`).run(channelId);
    return this.db.prepare(`SELECT * FROM channel_state WHERE channel_id = ?`).get(channelId);
  }

  rollIvs() {
    const ivs = {};
    let sum = 0;
    for (const stat of STAT_KEYS) {
      const val = Math.floor(Math.random() * 32);
      ivs[stat] = val;
      sum += val;
    }
    const ivPercent = Number(((sum / (31 * 6)) * 100).toFixed(2));
    return { ivs, ivPercent };
  }

  insertPokemonForUser(userId, species, level = 5, shiny = false) {
    const userRow = this.db
      .prepare(`SELECT next_slot, selected_slot FROM users WHERE user_id = ?`)
      .get(userId);
    const slot = userRow.next_slot;
    const { ivs, ivPercent } = this.rollIvs();

    const initialMoves = this.getLatestLearnset(
      { ...species, dex: species.dex ?? species.dex_number ?? species.id, level },
      level,
      4
    );
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO pokemon (user_id, slot, species_id, dex, name, shiny, level, xp, hp, atk, def, sp_atk, sp_def, spd, iv_percent, moves_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          userId,
          slot,
          species.id,
          species.dex ?? species.dex_number ?? species.id,
          species.name,
          shiny ? 1 : 0,
          level,
          ivs.hp,
          ivs.atk,
          ivs.def,
          ivs.spAtk,
          ivs.spDef,
          ivs.spd,
          ivPercent,
          JSON.stringify(initialMoves.slice(0, 4))
        );
this.db.prepare(`UPDATE users SET next_slot = ? WHERE user_id = ?`).run(slot + 1, userId);
      if (userRow.selected_slot === null) {
        this.db.prepare(`UPDATE users SET selected_slot = ? WHERE user_id = ?`).run(slot, userId);
      }
      this.db
        .prepare(`INSERT OR IGNORE INTO dex_caught (user_id, dex) VALUES (?, ?)`)
        .run(userId, species.dex);
    });

    tx();
    return this.ensureUser(userId).pokemon.find((p) => p.slot === slot);
  }

  applyLevelUp(userId, poke, events) {
    poke.level += 1;
    this.db.prepare(`UPDATE pokemon SET level = ?, xp = ? WHERE id = ?`).run(poke.level, poke.xp, poke.id);
    this.db.prepare(`UPDATE users SET coins = coins + 10 WHERE user_id = ?`).run(userId);
    events.push({ type: "LEVEL_UP", userId, pokemon: poke });

    const species = this.db.prepare(`SELECT * FROM species WHERE id = ?`).get(poke.speciesId);
    if (species?.evolves_to_species_id && species?.evolve_level && poke.level >= species.evolve_level) {
      const nextSpecies = this.db
        .prepare(`SELECT * FROM species WHERE id = ?`)
        .get(species.evolves_to_species_id);
      if (nextSpecies) {
        const oldName = poke.name;
        poke.speciesId = nextSpecies.id;
        poke.dex = nextSpecies.dex;
        poke.name = nextSpecies.name;
        this.db
          .prepare(`UPDATE pokemon SET species_id = ?, dex = ?, name = ? WHERE id = ?`)
          .run(poke.speciesId, poke.dex, poke.name, poke.id);
        this.db
          .prepare(`INSERT OR IGNORE INTO dex_caught (user_id, dex) VALUES (?, ?)`)
          .run(userId, nextSpecies.dex);
        events.push({ type: "EVOLVE", userId, pokemon: poke, oldName });
      }
    }
  }

  getChannelSpawnList(channelId) {
    const cid = String(channelId), v = this.activeSpawns.get(cid);
    return !v ? [] : Array.isArray(v) ? v : [v];
  }
  pruneExpiredSpawns(maxAgeMinutes = 10) {
    const ttl = Math.max(1, Number(maxAgeMinutes) || 10) * 60000, now = Date.now();
    for (const [cid, v] of this.activeSpawns.entries()) {
      const kept = (Array.isArray(v) ? v : v ? [v] : []).filter((s) => !(s && typeof s.spawnedAt === "number" && now - s.spawnedAt >= ttl));
      if (kept.length) this.activeSpawns.set(cid, kept); else this.activeSpawns.delete(cid);
    }
  }
  spawnBatchPokemon(channelId, count = 5, maxAgeMinutes = 10) {
    const cid = String(channelId);
    this.pruneExpiredSpawns(maxAgeMinutes);
    const ch = this.getChannelState(cid), list = this.getChannelSpawnList(cid), events = [], total = Math.max(1, Number(count) || 5);
    for (let i = 0; i < total; i++) {
      if (ch.incense_spawns_left > 0) { ch.incense_spawns_left -= 1; this.db.prepare(`UPDATE channel_state SET incense_spawns_left = ? WHERE channel_id = ?`).run(ch.incense_spawns_left, cid); }
      const species = this.pickRandomSpecies(), shiny = Math.random() < 1 / 4096, spawn = { species, shiny, spawnedAt: Date.now() };
      list.push(spawn); events.push({ type: "SPAWN", channelId: cid, spawn });
    }
    this.activeSpawns.set(cid, list); return events;
  }
  spawnWindowPokemon(channelId, maxAgeMinutes = 10) {
    const cid = String(channelId);
    this.pruneExpiredSpawns(maxAgeMinutes);
    const list = this.getChannelSpawnList(cid);
    if (list.length > 0) return [];
    const ch = this.getChannelState(cid);
    if (ch.incense_spawns_left > 0) this.db.prepare(`UPDATE channel_state SET incense_spawns_left = ? WHERE channel_id = ?`).run(ch.incense_spawns_left - 1, cid);
    const species = this.pickRandomSpecies(), shiny = Math.random() < 1 / 4096, spawn = { species, shiny, spawnedAt: Date.now() };
    list.push(spawn); this.activeSpawns.set(cid, list);
    return [{ type: "SPAWN", channelId: cid, spawn }];
  }
registerChatMessage(channelId, userId, username) {
    const user = this.ensureUser(userId, username);
    const events = [];

    const selected = user.pokemon.find((p) => p.slot === user.selectedSlot);
    if (selected && !selected.xpBlocked) {
      selected.xp += 15;
      const xpNeeded = selected.level * 50;
      if (selected.xp >= xpNeeded) {
        selected.xp -= xpNeeded;
        this.applyLevelUp(userId, selected, events);
      } else {
        this.db.prepare(`UPDATE pokemon SET xp = ? WHERE id = ?`).run(selected.xp, selected.id);
      }
    }

    this.pruneExpiredSpawns(Number(process.env.SPAWN_LIFETIME_MINUTES || 10));
    if (this.getChannelSpawnList(channelId).length === 0) {
      const ch = this.getChannelState(channelId);
      const effectiveThreshold =
        ch.incense_spawns_left > 0 ? Math.min(10, this.spawnThreshold) : this.spawnThreshold;
      const nextCount = ch.msg_count + 1;

      if (nextCount >= effectiveThreshold) {
        const nextIncense = ch.incense_spawns_left > 0 ? ch.incense_spawns_left - 1 : 0;
        this.db
          .prepare(`UPDATE channel_state SET msg_count = 0, incense_spawns_left = ? WHERE channel_id = ?`)
          .run(nextIncense, channelId);

        const species = this.pickRandomSpecies();
        const shiny = Math.random() < (user.shinyCharmActive ? 1 / 409.6 : 1 / 4096);
        const spawn = { species, shiny, spawnedAt: Date.now() };
        this.activeSpawns.set(String(channelId), [spawn]);
        events.push({ type: "SPAWN", channelId, spawn });
      } else {
        this.db.prepare(`UPDATE channel_state SET msg_count = ? WHERE channel_id = ?`).run(nextCount, channelId);
      }
    }

    return events;
  }

  async loadBattleCsvData() {
    const fs = await import("fs");
    const pathMod = await import("path");
    const csvDir = "/data/poketwo-data/csv";
    const fallbackDir = pathMod.join(process.cwd(), "data-master", "csv");
    const dir = fs.existsSync(csvDir) ? csvDir : fallbackDir;

    const parseCsv = (filePath) => {
      if (!fs.existsSync(filePath)) return [];
      const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean);
      if (lines.length < 2) return [];
      const headers = lines[0].split(",").map((h) => h.trim().toLowerCase());
      return lines.slice(1).map((line) => {
        const cols = line.split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
        const row = {};
        headers.forEach((h, idx) => { row[h] = cols[idx] ?? ""; });
        return row;
      });
    };

    const typeIdToName = {
      1: "normal",
      2: "fighting",
      3: "flying",
      4: "poison",
      5: "ground",
      6: "rock",
      7: "bug",
      8: "ghost",
      9: "steel",
      10: "fire",
      11: "water",
      12: "grass",
      13: "electric",
      14: "psychic",
      15: "ice",
      16: "dragon",
      17: "dark",
      18: "fairy",
    };

    const typeChart = {
      normal: { rock: 0.5, ghost: 0, steel: 0.5 },
      fire: { fire: 0.5, water: 0.5, grass: 2, ice: 2, bug: 2, rock: 0.5, dragon: 0.5, steel: 2 },
      water: { fire: 2, water: 0.5, grass: 0.5, ground: 2, rock: 2, dragon: 0.5 },
      electric: { water: 2, electric: 0.5, grass: 0.5, ground: 0, flying: 2, dragon: 0.5 },
      grass: { fire: 0.5, water: 2, grass: 0.5, poison: 0.5, ground: 2, flying: 0.5, bug: 0.5, rock: 2, dragon: 0.5, steel: 0.5 },
      ice: { fire: 0.5, water: 0.5, grass: 2, ice: 0.5, ground: 2, flying: 2, dragon: 2, steel: 0.5 },
      fighting: { normal: 2, ice: 2, poison: 0.5, flying: 0.5, psychic: 0.5, bug: 0.5, rock: 2, ghost: 0, dark: 2, steel: 2, fairy: 0.5 },
      poison: { grass: 2, poison: 0.5, ground: 0.5, rock: 0.5, ghost: 0.5, steel: 0, fairy: 2 },
      ground: { fire: 2, electric: 2, grass: 0.5, poison: 2, flying: 0, bug: 0.5, rock: 2, steel: 2 },
      flying: { electric: 0.5, grass: 2, fighting: 2, bug: 2, rock: 0.5, steel: 0.5 },
      psychic: { fighting: 2, poison: 2, psychic: 0.5, dark: 0, steel: 0.5 },
      bug: { fire: 0.5, grass: 2, fighting: 0.5, poison: 0.5, flying: 0.5, psychic: 2, ghost: 0.5, dark: 2, steel: 0.5, fairy: 0.5 },
      rock: { fire: 2, ice: 2, fighting: 0.5, ground: 0.5, flying: 2, bug: 2, steel: 0.5 },
      ghost: { normal: 0, psychic: 2, ghost: 2, dark: 0.5 },
      dragon: { dragon: 2, steel: 0.5, fairy: 0 },
      dark: { fighting: 0.5, psychic: 2, ghost: 2, dark: 0.5, fairy: 0.5 },
      steel: { fire: 0.5, water: 0.5, electric: 0.5, ice: 2, rock: 2, steel: 0.5, fairy: 2 },
      fairy: { fire: 0.5, fighting: 2, poison: 0.5, dragon: 2, dark: 2, steel: 0.5 },
    };

    const speciesTypes = new Map();
    for (const row of parseCsv(pathMod.join(dir, "pokemon.csv"))) {
      const key = (row["name.en"] || row.slug || "").toLowerCase();
      const t0 = (row["type.0"] || "").toLowerCase();
      const t1 = (row["type.1"] || "").toLowerCase();
      if (key) speciesTypes.set(key, [t0, t1].filter(Boolean));
    }

    const enMoveNames = new Map();
    for (const row of parseCsv(pathMod.join(dir, "move_names.csv"))) {
      if (String(row.local_language_id) === "9" && row.move_id && row.name) {
        enMoveNames.set(String(row.move_id), row.name);
      }
    }

    const moves = parseCsv(pathMod.join(dir, "moves.csv"))
      .map((m) => {
        const moveType = typeIdToName[Number(m.type_id)] || "normal";
        const isSpecial = Number(m.damage_class_id) === 3;
        const displayName = enMoveNames.get(String(m.id)) || m.identifier || "";
        return {
          id: Number(m.id),
          name: displayName,
          type: moveType,
          category: isSpecial ? "special" : "physical",
          power: Number(m.power) || 0,
        };
      })
      .filter((m) => m.name && m.power > 0);

    const movesById = new Map(moves.map((m) => [String(m.id || ""), m]));
    const pmRows = parseCsv(pathMod.join(dir, "pokemon_moves.csv"));
    let maxVg = 0;
    for (const r of pmRows) {
      const vg = Number(r.version_group_id) || 0;
      if (vg > maxVg) maxVg = vg;
    }

    const learnsetsByDex = new Map();
    const byDexAllVg = new Map();
    for (const r of pmRows) {
      if (Number(r.pokemon_move_method_id) !== 1) continue;
      const dex = Number(r.pokemon_id);
      const mv = movesById.get(String(r.move_id));
      if (!dex || !mv) continue;
      const list = byDexAllVg.get(dex) || [];
      list.push({ vg: Number(r.version_group_id) || 0, level: Number(r.level) || 1, move: mv });
      byDexAllVg.set(dex, list);
    }
    for (const [dex, list] of byDexAllVg.entries()) {
      const topVg = list.reduce((m, x) => Math.max(m, x.vg), 0);
      const chosen = list.filter((x) => x.vg === topVg);
      learnsetsByDex.set(dex, chosen.map(({ level, move }) => ({ level, move })));
    }
    if (false) {
      for (const r of pmRows) {
      const dex = Number(r.pokemon_id);
      const mv = movesById.get(String(r.move_id));
      if (!dex || !mv) continue;
      const arr = learnsetsByDex.get(dex) || [];
      arr.push({ level: Number(r.level) || 1, move: mv });
      learnsetsByDex.set(dex, arr);
    }

    }
    return { speciesTypes, moves, typeChart, learnsetsByDex, maxVg };
  }

  async getBattleData() {
    if (!this.battleData && this.battleDataPromise) {
      this.battleData = await this.battleDataPromise;
    }
    return this.battleData || { speciesTypes: new Map(), moves: [], typeChart: {} };
  }

  ensureMovesColumn() {
    try {
      const cols = this.db.prepare(`PRAGMA table_info(pokemon)`).all().map((c) => c.name);
      if (!cols.includes("moves_json")) {
        this.db.exec(`ALTER TABLE pokemon ADD COLUMN moves_json TEXT`);
      }
    } catch (_) {}
  }

  getLatestLearnset(poke, maxLevel = 100, limit = 4) {
    const data = this.battleData || {};
    const dexKey = Number(poke?.dex ?? poke?.species_id ?? poke?.id) || 0;
    const entries = data.learnsetsByDex?.get(dexKey) || [];
    const eligible = entries
      .filter((e) => e.level <= maxLevel && e.move)
      .sort((a, b) => b.level - a.level);
    const seen = new Set();
    const picked = [];
    for (const item of eligible) {
      const key = item.move.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      picked.push(item.move);
      if (picked.length >= limit) break;
    }
    if (picked.length) return picked;
    const types = data.speciesTypes?.get(String(poke.name || "").toLowerCase()) || ["normal"];
    return this.pickCombatMoves(types, data.moves || []);
  }

  getPokemonMoves(poke) {
    const hasLearnsets = Boolean(this.battleData?.learnsetsByDex?.size);
    try {
      if (poke.moves_json) {
        const parsed = JSON.parse(poke.moves_json);
        const isOnlyTackle = Array.isArray(parsed) && parsed.length === 1 && String(parsed[0]?.name || "").toLowerCase() === "tackle";
        if (Array.isArray(parsed) && parsed.length > 0 && (!isOnlyTackle || !hasLearnsets)) {
          return parsed.slice(0, 4);
        }
      }
    } catch (_) {}
    const moves = this.getLatestLearnset(poke, poke.level || 1, 4);
    if (poke.id && hasLearnsets) this.savePokemonMoves(poke.id, moves);
    return moves;
  }

  savePokemonMoves(pokeId, moves) {
    this.db.prepare(`UPDATE pokemon SET moves_json = ? WHERE id = ?`).run(JSON.stringify(moves.slice(0, 4)), pokeId);
  }

  getTypeMultiplier(moveType, defenderTypes, typeChart) {
    const chartRow = typeChart[(moveType || "normal").toLowerCase()] || {};
    return (defenderTypes || []).reduce((mult, defType) => {
      const factor = chartRow[(defType || "").toLowerCase()];
      return mult * (factor === undefined ? 1 : factor);
    }, 1);
  }

  pickCombatMoves(types, moves) {
    const typeSet = new Set(types);
    const matching = moves.filter((m) => typeSet.has(m.type));
    const pool = matching.length ? matching : moves;
    const picked = [];
    const seen = new Set();
    for (const m of pool) {
      const key = String(m.name || "").toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      picked.push(m);
      if (picked.length >= 4) break;
    }
    while (picked.length < 4 && moves.length) {
      const fallback = moves[picked.length % moves.length];
      const fKey = String(fallback.name || "").toLowerCase();
      if (fKey && !seen.has(fKey)) {
        seen.add(fKey);
        picked.push(fallback);
      } else {
        picked.push(picked[0] || fallback);
      }
    }
    return picked.length
      ? picked
      : [{ name: "Tackle", type: types[0] || "normal", category: "physical", power: 40 }];
  }

  getActiveBattleForUser(userId) {
    const uid = String(userId);
    for (const b of this.battles.values()) {
      if (b.status !== "FINISHED" && (b.userA === uid || b.userB === uid)) {
        return b;
      }
    }
    return null;
  }

  async buildCombatant(userId, poke) {
    const { speciesTypes, moves } = await this.getBattleData();
    const types = speciesTypes?.get(String(poke.name || "").toLowerCase()) || ["normal"];
    const learnedMoves = this.getPokemonMoves(poke);
const chosenMoves = (Array.isArray(learnedMoves) && learnedMoves.length ? learnedMoves : this.pickCombatMoves(types, moves || [])).slice(0, 4);
    const maxHp = Math.max(20, Math.floor((poke.level * 2) + (poke.ivs.hp * 0.8) + 25));
    const atkStat = Math.max(8, Math.floor(poke.level * 0.9 + poke.ivs.atk * 0.6 + 10));
    const spAtkStat = Math.max(8, Math.floor(poke.level * 0.9 + poke.ivs.spAtk * 0.6 + 10));
    const defStat = Math.max(6, Math.floor(poke.level * 0.7 + poke.ivs.def * 0.5 + 8));
    const spDefStat = Math.max(6, Math.floor(poke.level * 0.7 + poke.ivs.spDef * 0.5 + 8));
    const spdStat = Math.max(5, Math.floor(poke.level * 0.8 + poke.ivs.spd * 0.5 + 5));
    return {
      userId: String(userId),
      slot: poke.slot,
      name: poke.name,
      types,
      moves: chosenMoves,
      level: poke.level,
      hp: maxHp,
      maxHp,
      atkStat,
      spAtkStat,
      defStat,
      spDefStat,
      spdStat,
    };
  }

  async startBattleChallenge(channelId, challengerId, targetId) {
    const a = String(challengerId);
    const b = String(targetId);
    if (a === b) return { ok: false, reason: "SELF_BATTLE" };
    if (this.getActiveBattleForUser(a) || this.getActiveBattleForUser(b)) {
      return { ok: false, reason: "ALREADY_IN_BATTLE" };
    }
    const userA = this.ensureUser(a);
    const userB = this.ensureUser(b);
    const pokeA = userA.pokemon.find((p) => p.slot === userA.selectedSlot) || userA.pokemon[0];
    const pokeB = userB.pokemon.find((p) => p.slot === userB.selectedSlot) || userB.pokemon[0];
    if (!pokeA) return { ok: false, reason: "NO_POKEMON_A" };
    if (!pokeB) return { ok: false, reason: "NO_POKEMON_B" };

    const battle = {
      id: this.nextBattleId++,
      channelId: String(channelId),
      userA: a,
      userB: b,
      status: "PENDING",
      turnUserId: a,
      combatants: {
        [a]: await this.buildCombatant(a, pokeA),
        [b]: await this.buildCombatant(b, pokeB),
      },
    };
    this.battles.set(battle.id, battle);
    return { ok: true, battle };
  }

  acceptBattleChallenge(userId) {
    const battle = this.getActiveBattleForUser(userId);
    if (!battle) return { ok: false, reason: "NO_BATTLE" };
    if (battle.status !== "PENDING") return { ok: false, reason: "ALREADY_ACTIVE" };
    if (String(userId) !== battle.userB) return { ok: false, reason: "NOT_CHALLENGED_USER" };

    battle.status = "ACTIVE";
    battle.turnUserId =
      battle.combatants[battle.userA].spdStat >= battle.combatants[battle.userB].spdStat
        ? battle.userA
        : battle.userB;
    return { ok: true, battle };
  }

  cancelBattle(userId) {
    const battle = this.getActiveBattleForUser(userId);
    if (!battle) return null;
    battle.status = "FINISHED";
    this.battles.delete(battle.id);
    return battle;
  }

  async executeBattleMove(userId, moveChoice = 1) {
    const uid = String(userId);
    const battle = this.getActiveBattleForUser(uid);
    if (!battle) return { ok: false, reason: "NO_BATTLE" };
    if (battle.status !== "ACTIVE") return { ok: false, reason: "BATTLE_NOT_ACTIVE" };
    if (battle.turnUserId !== uid) return { ok: false, reason: "NOT_YOUR_TURN" };

    const oppId = battle.userA === uid ? battle.userB : battle.userA;
    const attacker = battle.combatants[uid];
    const defender = battle.combatants[oppId];
    const { typeChart } = await this.getBattleData();

    const parsedChoice = Number(moveChoice);
    const idx = Number.isInteger(parsedChoice) && parsedChoice >= 1 && parsedChoice <= 4 ? parsedChoice - 1 : 0;
    const move = attacker.moves?.[idx] || attacker.moves?.[0] || {
      name: idx === 1 ? "Pulse Blast" : "Tackle Strike",
      type: attacker.types?.[0] || "normal",
      category: idx === 1 ? "special" : "physical",
      power: idx === 1 ? 45 : 40,
    };

    const isSpecial = move.category === "special";
    const atkVal = isSpecial ? attacker.spAtkStat : attacker.atkStat;
    const defVal = isSpecial ? defender.spDefStat : defender.defStat;
    const stab = (attacker.types || []).includes(move.type) ? 1.5 : 1;
    const effectiveness = this.getTypeMultiplier(move.type, defender.types, typeChart);
    const variance = 0.85 + Math.random() * 0.25;

    const baseDmg = (((2 * attacker.level) / 5 + 2) * (move.power || 40) * (atkVal / Math.max(1, defVal))) / 18 + 4;
    const damage = effectiveness === 0 ? 0 : Math.max(1, Math.floor(baseDmg * stab * effectiveness * variance));
    defender.hp = Math.max(0, defender.hp - damage);

    const winnerId = defender.hp === 0 ? uid : null;
    if (winnerId) {
      battle.status = "FINISHED";
      this.battles.delete(battle.id);
      this.db.prepare(`UPDATE users SET coins = coins + 20 WHERE user_id = ?`).run(winnerId);
    } else {
      battle.turnUserId = oppId;
    }

    return {
      ok: true,
      battle,
      moveName: move.name,
      moveType: move.type,
      stab,
      effectiveness,
      damage,
      attacker,
      defender,
      winnerId,
      loserId: winnerId ? oppId : null,
    };
  }

  attemptCatch(channelId, userId, username, guess) {
    this.pruneExpiredSpawns(Number(process.env.SPAWN_LIFETIME_MINUTES || 10));
    const cid = String(channelId), list = this.getChannelSpawnList(cid);
    if (!list.length) return { ok: false, reason: "NO_SPAWN" };
    const idx = list.findIndex((s) => s && this.matchesSpecies(s.species.id, guess));
    if (idx === -1) return { ok: false, reason: "WRONG_NAME" };
    const [spawn] = list.splice(idx, 1);
    if (list.length) this.activeSpawns.set(cid, list); else this.activeSpawns.delete(cid);
    this.ensureUser(userId, username);
    const level = Math.floor(Math.random() * 25) + 1, caught = this.insertPokemonForUser(userId, spawn.species, level, spawn.shiny);
    this.db.prepare(`UPDATE users SET coins = coins + 25 WHERE user_id = ?`).run(userId);
    return { ok: true, caught, coinsEarned: 25 };
  }

  buyItem(userId, username, query) {
    const item = findShopItem(this.db, query);
    if (!item) return { ok: false, reason: "UNKNOWN_ITEM" };

    const user = this.ensureUser(userId, username);
    if (user.coins < item.price) {
      return { ok: false, reason: "INSUFFICIENT_COINS", item, coins: user.coins };
    }

    const tx = this.db.transaction(() => {
      this.db.prepare(`UPDATE users SET coins = coins - ? WHERE user_id = ?`).run(item.price, userId);
      this.db
        .prepare(
          `INSERT INTO user_items (user_id, item_id, quantity) VALUES (?, ?, 1)
           ON CONFLICT(user_id, item_id) DO UPDATE SET quantity = quantity + 1`
        )
        .run(userId, item.id);
    });
    tx();

    return { ok: true, item, remainingCoins: user.coins - item.price };
  }

  useItem(channelId, userId, username, query) {
    const item = findShopItem(this.db, query);
    if (!item) return { ok: false, reason: "UNKNOWN_ITEM" };

    const user = this.ensureUser(userId, username);
    if ((user.items[item.id] || 0) <= 0) return { ok: false, reason: "NO_ITEM", item };

    const events = [];
    if (item.id === "rare_candy") {
      const selected = user.pokemon.find((p) => p.slot === user.selectedSlot);
      if (!selected) return { ok: false, reason: "NO_SELECTED_POKEMON" };
      this.db
        .prepare(`UPDATE user_items SET quantity = quantity - 1 WHERE user_id = ? AND item_id = ?`)
        .run(userId, item.id);
      this.applyLevelUp(userId, selected, events);
      return { ok: true, message: `🍬 Used **Rare Candy** on **${selected.name}**!`, events };
    }

    if (item.id === "xp_blocker") {
      const selected = user.pokemon.find((p) => p.slot === user.selectedSlot);
      if (!selected) return { ok: false, reason: "NO_SELECTED_POKEMON" };
      const nextBlocked = selected.xpBlocked ? 0 : 1;
      this.db.prepare(`UPDATE pokemon SET xp_blocked = ? WHERE id = ?`).run(nextBlocked, selected.id);
      return {
        ok: true,
        message: nextBlocked
          ? `🛑 XP Blocker **enabled** on **${selected.name}** (\`#${selected.slot}\`).`
          : `▶️ XP Blocker **disabled** on **${selected.name}** (\`#${selected.slot}\`).`,
        events,
      };
    }

    if (item.id === "incense") {
      this.getChannelState(channelId);
      this.db
        .prepare(`UPDATE user_items SET quantity = quantity - 1 WHERE user_id = ? AND item_id = ?`)
        .run(userId, item.id);
      this.db
        .prepare(`UPDATE channel_state SET incense_spawns_left = incense_spawns_left + 5 WHERE channel_id = ?`)
        .run(channelId);
      return { ok: true, message: `🕯️ **Incense** lit for the next **5** spawns in this channel!`, events };
    }

    if (item.id === "shiny_charm") {
      const nextCharm = user.shinyCharmActive ? 0 : 1;
      this.db.prepare(`UPDATE users SET shiny_charm_active = ? WHERE user_id = ?`).run(nextCharm, userId);
      return {
        ok: true,
        message: nextCharm ? `✨ **Shiny Charm** activated.` : `✨ **Shiny Charm** deactivated.`,
        events,
      };
    }

    return { ok: false, reason: "UNSUPPORTED_ITEM", item };
  }

  getActiveTradeForUser(userId) {
    for (const trade of this.trades.values()) {
      if (trade.userA === userId || trade.userB === userId) return trade;
    }
    return null;
  }

  startTrade(channelId, userA, userB) {
    if (userA === userB) return { ok: false, reason: "SELF_TRADE" };
    if (this.getActiveTradeForUser(userA) || this.getActiveTradeForUser(userB)) {
      return { ok: false, reason: "ALREADY_IN_TRADE" };
    }
    const id = String(this.nextTradeId++);
    const trade = {
      id,
      channelId,
      userA,
      userB,
      offerA: { slots: [], coins: 0 },
      offerB: { slots: [], coins: 0 },
    };
    this.trades.set(id, trade);
    return { ok: true, trade };
  }

  addTradePokemon(userId, slot) {
    const trade = this.getActiveTradeForUser(userId);
    if (!trade) return { ok: false, reason: "NO_ACTIVE_TRADE" };
    const user = this.ensureUser(userId);
    const poke = user.pokemon.find((p) => p.slot === slot);
    if (!poke) return { ok: false, reason: "POKEMON_NOT_FOUND" };
    if (poke.favorite) return { ok: false, reason: "FAVORITED" };

    const offer = trade.userA === userId ? trade.offerA : trade.offerB;
    if (offer.slots.includes(slot)) return { ok: false, reason: "ALREADY_OFFERED" };
    offer.slots.push(slot);
    return { ok: true, trade, pokemon: poke };
  }

  setTradeCoins(userId, amount) {
    const trade = this.getActiveTradeForUser(userId);
    if (!trade) return { ok: false, reason: "NO_ACTIVE_TRADE" };
    if (!Number.isInteger(amount) || amount < 0) return { ok: false, reason: "INVALID_AMOUNT" };
    const user = this.ensureUser(userId);
    if (user.coins < amount) return { ok: false, reason: "INSUFFICIENT_COINS" };

    const offer = trade.userA === userId ? trade.offerA : trade.offerB;
    offer.coins = amount;
    return { ok: true, trade };
  }

  executeTrade(tradeId) {
    const trade = this.trades.get(tradeId);
    if (!trade) return { ok: false, reason: "NO_ACTIVE_TRADE" };

    const userA = this.ensureUser(trade.userA);
    const userB = this.ensureUser(trade.userB);
    if (userA.coins < trade.offerA.coins || userB.coins < trade.offerB.coins) {
      return { ok: false, reason: "INSUFFICIENT_COINS" };
    }

    const pokeA = trade.offerA.slots.map((s) => userA.pokemon.find((p) => p.slot === s));
    const pokeB = trade.offerB.slots.map((s) => userB.pokemon.find((p) => p.slot === s));
    if (pokeA.some((p) => !p) || pokeB.some((p) => !p)) {
      return { ok: false, reason: "POKEMON_MISSING" };
    }

    const tx = this.db.transaction(() => {
      this.db.prepare(`UPDATE users SET coins = coins - ? WHERE user_id = ?`).run(trade.offerA.coins, trade.userA);
      this.db.prepare(`UPDATE users SET coins = coins + ? WHERE user_id = ?`).run(trade.offerA.coins, trade.userB);
      this.db.prepare(`UPDATE users SET coins = coins - ? WHERE user_id = ?`).run(trade.offerB.coins, trade.userB);
      this.db.prepare(`UPDATE users SET coins = coins + ? WHERE user_id = ?`).run(trade.offerB.coins, trade.userA);

      const reassign = (rows, newOwnerId) => {
        for (const p of rows) {
          const dest = this.db
            .prepare(`SELECT next_slot, selected_slot FROM users WHERE user_id = ?`)
            .get(newOwnerId);
          const newSlot = dest.next_slot;
          this.db
            .prepare(`UPDATE pokemon SET user_id = ?, slot = ?, xp_blocked = 0 WHERE id = ?`)
            .run(newOwnerId, newSlot, p.id);
          this.db.prepare(`UPDATE users SET next_slot = ? WHERE user_id = ?`).run(newSlot + 1, newOwnerId);
          if (dest.selected_slot === null) {
            this.db.prepare(`UPDATE users SET selected_slot = ? WHERE user_id = ?`).run(newSlot, newOwnerId);
          }
          this.db
            .prepare(`INSERT OR IGNORE INTO dex_caught (user_id, dex) VALUES (?, ?)`)
            .run(newOwnerId, p.dex);
        }
      };

      reassign(pokeA, trade.userB);
      reassign(pokeB, trade.userA);
    });

    tx();
    this.trades.delete(tradeId);
    return { ok: true, trade, pokeA, pokeB };
  }

  cancelTradeForUser(userId) {
    const trade = this.getActiveTradeForUser(userId);
    if (!trade) return null;
    this.trades.delete(trade.id);
    return trade;
  }
}