import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

function parseCsvLine(line) {
  const fields = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      fields.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

function readCsvRecords(filePath) {
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  if (lines.length < 2) return [];

  const headers = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const rows = [];

  for (let i = 1; i < lines.length; i += 1) {
    const values = parseCsvLine(lines[i]);
    const record = {};
    for (let c = 0; c < headers.length; c += 1) {
      record[headers[c]] = (values[c] ?? "").trim();
    }
    rows.push(record);
  }
  return rows;
}

function findCsvFile(dataDir, candidates) {
  const searchDirs = [path.join(dataDir, "csv"), dataDir];
  for (const dir of searchDirs) {
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir);
    for (const cand of candidates) {
      const match = files.find((f) => f.toLowerCase() === cand.toLowerCase());
      if (match) return path.join(dir, match);
    }
  }
  return null;
}

export function importPoketwoData(db, dataDir) {
  if (!dataDir || !fs.existsSync(dataDir)) {
    console.warn(`[db] POKETWO_DATA_DIR not found at "${dataDir}"; seeding minimal fallback.`);
    seedFallbackData(db);
    return;
  }

  const existingSpecies = db.prepare(`SELECT COUNT(*) AS cnt FROM species`).get().cnt;
  if (existingSpecies > 0 && process.env.FORCE_REIMPORT !== "true") {
    console.log(`[db] Species table already has ${existingSpecies} rows; skipping import.`);
    return;
  }

  const pokemonCsv = findCsvFile(dataDir, ["pokemon.csv"]);
  const evoCsv = findCsvFile(dataDir, ["evolution.csv", "evolutions.csv"]);
  const itemsCsv = findCsvFile(dataDir, ["items.csv"]);

  const insertSpecies = db.prepare(`
    INSERT OR REPLACE INTO species (
      id, dex, name, types, catchable, rarity, evolves_to_species_id, evolve_level, sprite_url
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertAlias = db.prepare(`
    INSERT OR IGNORE INTO species_aliases (species_id, alias) VALUES (?, ?)
  `);

  const insertItem = db.prepare(`
    INSERT OR REPLACE INTO shop_items (id, name, price, consumable, description)
    VALUES (?, ?, ?, ?, ?)
  `);

  const tx = db.transaction(() => {
    if (process.env.FORCE_REIMPORT === "true") {
      db.exec(`DELETE FROM species_aliases; DELETE FROM species; DELETE FROM shop_items;`);
    }

    if (pokemonCsv) {
      const rows = readCsvRecords(pokemonCsv);
      let imported = 0;

      for (const r of rows) {
        const id = Number(r["id"]);
        if (!Number.isInteger(id) || id <= 0) continue;

        const enabled = r["enabled"] === "" || r["enabled"] === "1" || r["enabled"].toLowerCase() === "true";
        if (!enabled) continue;

        const dex = Number(r["dex_number"]) || id;
        const name = r["name.en"] || r["slug"] || `Pokemon #${dex}`;

        const types = [r["type.0"], r["type.1"]].filter(Boolean).join(", ") || "Normal";
        const catchable = r["catchable"] === "1" || r["catchable"].toLowerCase() === "true" ? 1 : 0;

        const abundance = Number(r["abundance"]);
        const rarity = Number.isFinite(abundance) && abundance > 0 ? abundance : 1;

        const evoToRaw = r["evo.to"];
        const evolvesToId = evoToRaw && Number.isInteger(Number(evoToRaw)) ? Number(evoToRaw) : null;

        const spriteUrl = `https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/${dex}.png`;

        insertSpecies.run(id, dex, name, types, catchable, rarity, evolvesToId, null, spriteUrl);
        imported += 1;

        const aliasCandidates = [
          r["slug"],
          r["name.en"],
          r["name.en2"],
          r["name.ja_r"],
          r["name.ja_t"],
          r["name.de"],
          r["name.fr"],
        ];
        for (const alias of aliasCandidates) {
          if (alias) {
            insertAlias.run(id, alias.toLowerCase());
          }
        }
      }
      console.log(`[db] Imported ${imported} enabled Pokémon from ${path.basename(pokemonCsv)}.`);
    }

    if (evoCsv) {
      const rows = readCsvRecords(evoCsv);
      let evoCount = 0;
      for (const r of rows) {
        const fromId = Number(r["id"]);
        const toId = Number(r["evolved_species_id"]);
        const minLvl = r["minimum_level"] && Number.isFinite(Number(r["minimum_level"]))
          ? Number(r["minimum_level"])
          : null;

        if (Number.isInteger(fromId) && Number.isInteger(toId) && fromId > 0 && toId > 0) {
          db.prepare(
            `UPDATE species
             SET evolves_to_species_id = COALESCE(evolves_to_species_id, ?),
                 evolve_level = COALESCE(evolve_level, ?)
             WHERE id = ?`
          ).run(toId, minLvl, fromId);
          evoCount += 1;
        }
      }
      console.log(`[db] Applied ${evoCount} evolution entries from ${path.basename(evoCsv)}.`);
    }

    if (itemsCsv) {
      const rows = readCsvRecords(itemsCsv);
      let itemCount = 0;
      for (const r of rows) {
        const rawName = r["name"];
        if (!rawName) continue;
        const id = rawName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
        const costRaw = Number(r["cost"]);
        const price = Number.isFinite(costRaw) && costRaw >= 0 ? Math.round(costRaw) : 100;
        const desc = r["description"] || `${rawName} from poketwo/data.`;
        insertItem.run(id, rawName, price, 1, desc);
        itemCount += 1;
      }
      console.log(`[db] Imported ${itemCount} items from ${path.basename(itemsCsv)}.`);
    }
  });

  tx();

  const finalCount = db.prepare(`SELECT COUNT(*) AS cnt FROM species`).get().cnt;
  if (finalCount === 0) {
    console.warn(`[db] No species imported; seeding minimal fallback.`);
    seedFallbackData(db);
  }
}

function seedFallbackData(db) {
  const fallback = [
    [1, 1, "Bulbasaur", "Grass, Poison", 1, 512, 2, 16, "https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/1.png"],
    [2, 2, "Ivysaur", "Grass, Poison", 1, 256, 3, 32, "https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/2.png"],
    [3, 3, "Venusaur", "Grass, Poison", 1, 128, null, null, "https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/3.png"],
  ];
  const ins = db.prepare(
    `INSERT OR IGNORE INTO species (id, dex, name, types, catchable, rarity, evolves_to_species_id, evolve_level, sprite_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const alias = db.prepare(`INSERT OR IGNORE INTO species_aliases (species_id, alias) VALUES (?, ?)`);
  for (const row of fallback) {
    ins.run(...row);
    alias.run(row[0], row[2].toLowerCase());
  }
}

export function initDatabase(dbPath = "./data/db/fluxertwo.db", dataDir = "./data-master") {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE IF NOT EXISTS species (
      id INTEGER PRIMARY KEY,
      dex INTEGER NOT NULL,
      name TEXT NOT NULL,
      types TEXT NOT NULL DEFAULT 'Normal',
      catchable INTEGER NOT NULL DEFAULT 1,
      rarity REAL NOT NULL DEFAULT 1,
      evolves_to_species_id INTEGER,
      evolve_level INTEGER,
      sprite_url TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS species_aliases (
      species_id INTEGER NOT NULL,
      alias TEXT NOT NULL,
      PRIMARY KEY (species_id, alias),
      FOREIGN KEY (species_id) REFERENCES species(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS shop_items (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      price INTEGER NOT NULL DEFAULT 100,
      consumable INTEGER NOT NULL DEFAULT 1,
      description TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      user_id TEXT PRIMARY KEY,
      username TEXT NOT NULL DEFAULT 'Trainer',
      coins INTEGER NOT NULL DEFAULT 250,
      shards INTEGER NOT NULL DEFAULT 0,
      selected_slot INTEGER,
      next_slot INTEGER NOT NULL DEFAULT 1,
      shiny_charm_active INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS pokemon (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      slot INTEGER NOT NULL,
      species_id INTEGER NOT NULL,
      dex INTEGER NOT NULL,
      name TEXT NOT NULL,
      shiny INTEGER NOT NULL DEFAULT 0,
      level INTEGER NOT NULL DEFAULT 5,
      xp INTEGER NOT NULL DEFAULT 0,
      hp INTEGER NOT NULL,
      atk INTEGER NOT NULL,
      def INTEGER NOT NULL,
      sp_atk INTEGER NOT NULL,
      sp_def INTEGER NOT NULL,
      spd INTEGER NOT NULL,
      iv_percent REAL NOT NULL,
      favorite INTEGER NOT NULL DEFAULT 0,
      xp_blocked INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
      UNIQUE (user_id, slot)
    );

    CREATE TABLE IF NOT EXISTS dex_caught (
      user_id TEXT NOT NULL,
      dex INTEGER NOT NULL,
      PRIMARY KEY (user_id, dex),
      FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS user_items (
      user_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, item_id),
      FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS channel_state (
      channel_id TEXT PRIMARY KEY,
      msg_count INTEGER NOT NULL DEFAULT 0,
      incense_spawns_left INTEGER NOT NULL DEFAULT 0
    );
  `);

  importPoketwoData(db, dataDir);
  return db;
}