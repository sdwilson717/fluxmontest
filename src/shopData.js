export const CORE_EFFECT_ITEMS = [
  {
    id: "rare_candy",
    name: "Rare Candy",
    price: 100,
    consumable: true,
    description: "Raises your selected Pokémon by +1 level (and triggers evolution if eligible).",
  },
  {
    id: "xp_blocker",
    name: "XP Blocker",
    price: 75,
    consumable: false,
    description: "Toggles XP gain on your selected Pokémon.",
  },
  {
    id: "incense",
    name: "Incense",
    price: 300,
    consumable: true,
    description: "Lowers the channel spawn threshold to 10 messages for the next 5 spawns.",
  },
  {
    id: "shiny_charm",
    name: "Shiny Charm",
    price: 1500,
    consumable: false,
    description: "Toggles a 10x shiny boost (1/409.6) on your catches.",
  },
];

export function getShopItems(db) {
  const rows = db.prepare(`SELECT * FROM shop_items ORDER BY price ASC, name ASC`).all();
  const byId = new Map();

  for (const core of CORE_EFFECT_ITEMS) {
    byId.set(core.id, { ...core });
  }
  for (const row of rows) {
    if (!byId.has(row.id)) {
      byId.set(row.id, {
        id: row.id,
        name: row.name,
        price: row.price,
        consumable: Boolean(row.consumable),
        description: row.description,
      });
    }
  }
  return Array.from(byId.values());
}

export function findShopItem(db, query) {
  const normalized = query.trim().toLowerCase();
  const slug = normalized.replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  const all = getShopItems(db);
  return all.find((item) => item.id === slug || item.name.toLowerCase() === normalized);
}