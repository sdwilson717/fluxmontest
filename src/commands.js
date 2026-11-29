import { getShopItems } from "./shopData.js";
const PAGE_SIZE = 10;
function generateHint(speciesName) {
  return speciesName
    .split("")
    .map((ch, idx) => (ch === " " ? " " : idx % 2 === 0 ? ch : "_"))
    .join(" ");
}
function extractTargetUserId(argString, mentions) {
if (Array.isArray(mentions) && mentions.length > 0) {
const m = mentions[0];
if (typeof m === "string") return m;
if (m && typeof m === "object") return m.id || m.user_id || m.user?.id || null;
}
const match = String(argString || "").match(/<@!?(\d+)>|^(\d+)$/);
return match ? match[1] || match[2] : null;
}
export class CommandHandler {
  constructor(engine, fluxer) {
    this.engine = engine;
    this.fluxer = fluxer;
    this.paginatedMessages = new Map();
    this.pendingReleases = new Map();
    this.pendingTrades = new Map();
    this.channelParentCache = new Map();
  }
  async resolveParentId(channelId, payloadParentId = null) {
    if (payloadParentId) {
      this.channelParentCache.set(String(channelId), String(payloadParentId));
      return String(payloadParentId);
    }
    if (this.channelParentCache.has(String(channelId))) {
      return this.channelParentCache.get(String(channelId));
    }
    try {
      const ch = await this.fluxer.request("GET", `/channels/${channelId}`);
      const resolved = ch?.parent_id ?? ch?.category_id ?? null;
      this.channelParentCache.set(String(channelId), resolved ? String(resolved) : null);
      return resolved ? String(resolved) : null;
    } catch {
      return null;
    }
  }
  async isChannelAllowed(channelId, payloadParentId = null) {
    const allowedChannels = (process.env.ALLOWED_CHANNEL_IDS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const allowedCategory = (process.env.ALLOWED_CATEGORY_ID || "").trim();
    if (!allowedCategory && allowedChannels.length === 0) {
      return true;
    }
    if (allowedChannels.length > 0 && allowedChannels.includes(String(channelId))) {
      return true;
    }
    if (allowedCategory) {
      const parentId = await this.resolveParentId(channelId, payloadParentId);
      if (parentId === allowedCategory) {
        return true;
      }
    }
    return false;
  }
  formatPokemonPage(user, page, filterName = "") {
    const list = filterName
      ? user.pokemon.filter((p) => p.name.toLowerCase().includes(filterName.toLowerCase()))
      : user.pokemon;
    if (list.length === 0) {
      return { content: "No matching Pokémon found. Catch spawns with `!catch <name>`!" };
    }
    const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    const safePage = Math.min(Math.max(1, page), totalPages);
    const slice = list.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);
    const lines = slice.map((p) => {
      const marker = p.slot === user.selectedSlot ? " **▶**" : "";
      const shinyTag = p.shiny ? " ✨" : "";
      const favTag = p.favorite ? " ♥" : "";
      return `\`#${p.slot}\` **${p.name}**${shinyTag}${favTag} — Lv. ${p.level} | ${p.ivPercent}% IV${marker}`;
    });
    return {
      content: [
        `**${user.username}'s Pokémon** (Page ${safePage}/${totalPages} • Total: ${list.length})`,
        ...lines,
        "",
        "React with ◀ or ▶ to change pages.",
      ].join("\n"),
      totalPages,
      safePage,
    };
  }
  formatDexPage(user, page) {
    const totalSpecies = this.engine.getTotalSpeciesCount();
    const { rows, totalPages, safePage } = this.engine.getSpeciesPage(page, PAGE_SIZE);
    const lines = rows.map((s) => {
      const caught = user.dexCaught.has(s.dex) ? "✅" : "⬜";
      return `${caught} **#${String(s.dex).padStart(3, "0")} ${s.name}** (${s.types})`;
    });
    return {
      content: [
        `**Pokédex** (${user.dexCaught.size}/${totalSpecies} caught • Page ${safePage}/${totalPages})`,
        ...lines,
        "",
        "React with ◀ or ▶ to change pages.",
      ].join("\n"),
      totalPages,
      safePage,
    };
  }
  formatTradeSummary(trade) {
    const fmtOffer = (offer) => {
      const slotsText = offer.slots.length > 0 ? offer.slots.map((s) => `#${s}`).join(", ") : "None";
      return `Pokémon: \`${slotsText}\` • Coins: **${offer.coins}**`;
    };
    return [
      `🔄 **Trade #${trade.id}** between <@${trade.userA}> and <@${trade.userB}>`,
      `<@${trade.userA}> offers: ${fmtOffer(trade.offerA)}`,
      `<@${trade.userB}> offers: ${fmtOffer(trade.offerB)}`,
      `Use \`!trade add <slot>\`, \`!trade coins <amount>\`, then \`!trade confirm\`.`,
    ].join("\n");
  }
  async emitGameEvents(channelId, events) {
    for (const ev of events || []) {
      if (ev.type === "SPAWN") {
        await this.fluxer.sendMessage(channelId, {
          content: `🌱 **A wild Pokémon has appeared!** Guess its name with \`!catch <pokemon>\` or ask for a \`!hint\`.`,
          embeds: [{ title: "Wild Pokémon Encounter", image: { url: ev.spawn.species.sprite_url } }],
        });
      } else if (ev.type === "LEVEL_UP") {
        await this.fluxer.sendMessage(
          channelId,
          `🎉 <@${ev.userId}>'s **${ev.pokemon.name}** reached **Level ${ev.pokemon.level}**! (+10 Pokécoins)`
        );
      } else if (ev.type === "EVOLVE") {
        await this.fluxer.sendMessage(
          channelId,
          `✨ <@${ev.userId}>'s **${ev.oldName}** evolved into **${ev.pokemon.name}**!`
        );
      }
    }
  }
  async handleMessage(msg) {
    if (!msg.author || msg.author.bot) return;
    const channelId = msg.channel_id;
    const allowed = await this.isChannelAllowed(channelId, msg.parent_id ?? msg.category_id);
    if (!allowed) return;
    const userId = msg.author.id;
    const username = msg.author.username || "Trainer";
    const content = (msg.content || "").trim();
    if (!content.startsWith("!")) {
      const events = this.engine.registerChatMessage(channelId, userId, username);
      await this.emitGameEvents(channelId, events);
      return;
    }
    const withoutPrefix = content.slice(1).trim();
    const [rawCmd, ...rest] = withoutPrefix.split(/\s+/);
    const cmd = (rawCmd || "").toLowerCase();
    const argString = rest.join(" ").trim();
    const user = this.engine.ensureUser(userId, username);
    switch (cmd) {
      case "help": {
        const lines = [
          '- !help: Show this command list.',
          '- !p: View your caught Pokémon list (supports pagination and optional name filter).',
          '- !i: View stats, XP, and IVs for your selected Pokémon or a given slot.',
          '- !s <slot>: Select which Pokémon slot is active.',
          '- !h: Show a hint for the currently spawned wild Pokémon.',
          '- !catch <name>: Catch the active wild Pokémon spawn.',
          '- !moves [slot]: View current moves for your selected Pokémon or a specified slot.',
          '- !battle @user: Challenge another player to a turn-based Pokémon battle.',
          '- !battle accept: Accept a pending battle challenge.',
          '- !battle move <1-4>: Use move 1, 2, 3, or 4 on your battle turn.',
          '- !battle learn replace <1-4>: Replace one of your 4 moves with a newly learned level-up move.',
          '- !battle learn skip: Skip learning the new move and keep your existing 4 moves.',
          '- !battle forfeit: Forfeit your active battle.',
          '- !battle cancel: Cancel a pending or active battle.',
          '- !trade <@user|id>: Start or manage a trade with another player.',
        ];
        await this.fluxer.sendMessage(channelId, lines.join("\n"));
        break;
      }
      case "catch":
      case "c": {
        if (!argString) {
          await this.fluxer.sendMessage(channelId, "Usage: `!catch <pokemon name>`");
          return;
        }
        const res = this.engine.attemptCatch(channelId, userId, username, argString);
        if (!res.ok && res.reason === "NO_SPAWN") {
          await this.fluxer.sendMessage(channelId, "There is no wild Pokémon here right now.");
          return;
        }
        if (!res.ok && res.reason === "WRONG_NAME") {
          await this.fluxer.sendMessage(channelId, "That is not the right Pokémon name! Try `!hint`.");
          return;
        }
        const p = res.caught;
        await this.fluxer.sendMessage(
          channelId,
          `🎉 Congratulations <@${userId}>! You caught a **Level ${p.level} ${p.name}**${p.shiny ? " ✨ (SHINY!)" : ""} (\`${p.ivPercent}%\` IV) and earned **+${res.coinsEarned} Pokécoins**!`
        );
        break;
      }
      case "hint":
      case "batch": {
        const rawCount = parseInt(argString.trim(), 10);
        if (!Number.isFinite(rawCount) || rawCount < 1) {
          await this.fluxer.sendMessage(channelId, "Usage: `!batch <1-25>`");
          break;
        }
        const count = Math.min(25, rawCount);
        const ttl = Number(process.env.SPAWN_LIFETIME_MINUTES || 10);
        const events = this.engine.spawnBatchPokemon(channelId, count, ttl);
        if (events.length) await this.emitGameEvents(channelId, events);
        break;
      }
      case "h": {
        const spawns = this.engine.getChannelSpawnList(channelId);
        if (!spawns.length) {
          await this.fluxer.sendMessage(channelId, "No wild Pokémon is active in this channel.");
          break;
        }
        const hints = spawns.map((s) => "`" + generateHint(s.species.name) + "`").join(" • ");
        await this.fluxer.sendMessage(channelId, `💡 Hint${spawns.length > 1 ? "s" : ""}: ${hints}`);
        break;
      }
      case "p":
      case "pokemon": {
        const pageData = this.formatPokemonPage(user, 1, argString);
        const sent = await this.fluxer.sendMessage(channelId, pageData.content);
        if (pageData.totalPages > 1 && sent?.id) {
          this.paginatedMessages.set(sent.id, {
            type: "POKEMON_LIST",
            channelId,
            userId,
            page: pageData.safePage,
            filterName: argString,
          });
          await this.fluxer.addReaction(channelId, sent.id, "◀");
          await this.fluxer.addReaction(channelId, sent.id, "▶");
        }
        break;
      }
        case "s":
    case "select": {
      const slotNum = Number((argString || "").trim());
      if (!Number.isInteger(slotNum) || slotNum < 1) {
        await this.fluxer.sendMessage(channelId, "Usage: `!s <slot>`");
        break;
      }
      const targetPoke = user.pokemon.find((x) => x.slot === slotNum);
      if (!targetPoke) {
        await this.fluxer.sendMessage(channelId, `You don't have a Pokémon in slot #${slotNum}.`);
        break;
      }
      this.engine.db.prepare(`UPDATE users SET selected_slot = ? WHERE user_id = ?`).run(slotNum, userId);
      await this.fluxer.sendMessage(channelId, `✅ Selected **${targetPoke.name}** (Slot #${slotNum}, Lv. ${targetPoke.level}) as your active Pokémon.`);
      break;
    }
        case "moves":
    case "m": {
      const slotArg = Number((argString || "").trim());
      const poke =
        (Number.isInteger(slotArg) && slotArg > 0 ? user.pokemon.find((x) => x.slot === slotArg) : null) ||
        user.pokemon.find((x) => x.slot === user.selectedSlot) ||
        user.pokemon[0];
      if (!poke) {
        await this.fluxer.sendMessage(channelId, "You don't have any Pokémon yet.");
        break;
      }
      const moves = this.engine.getPokemonMoves ? this.engine.getPokemonMoves(poke) : (poke.moves || []);
      const moveLines = moves.length
        ? moves.map((mv, idx) => `${idx + 1}. **${mv.name}** (${mv.type || "Normal"})`)
        : ["No moves recorded."];
      await this.fluxer.sendMessage(
        channelId,
        [`**${poke.name}** (Slot #${poke.slot}, Lv. ${poke.level}) Moves:`, ...moveLines].join("\n")
      );
      break;
    }
    case "battle": {
      const [subRaw, ...subRest] = argString.split(/\s+/);
      const sub = (subRaw || "").toLowerCase();
      const subArg = subRest.join(" ").trim();
      if (sub === "accept") {
        const accepted = await this.engine.acceptBattleChallenge(userId);
        if (!accepted || !accepted.ok) {
          await this.fluxer.sendMessage(
            channelId,
            `Could not accept battle challenge (${accepted?.reason || "NO_PENDING_CHALLENGE"}).${accepted?.detail ? ` ${accepted.detail}` : ""}`
          );
          return;
        }
        const b = accepted.battle;
        const cA = b.combatants[b.userA];
        const cB = b.combatants[b.userB];
        await this.fluxer.sendMessage(
          channelId,
          [
            `⚔️ **Battle #${b.id}** started! <@${b.userA}> (${cA.name} Lv.${cA.level}, ${cA.hp}/${cA.maxHp} HP) vs <@${b.userB}> (${cB.name} Lv.${cB.level}, ${cB.hp}/${cB.maxHp} HP).`,
            `Turn: <@${b.turnUserId}> — use !battle move 1..4.`,
          ].join("\n")
        );
        return;
      }
      if (sub === "learn") {
        const pending = this.engine.pendingMoveChoice;
        if (!pending || pending.userId !== String(userId)) {
          await this.fluxer.sendMessage(channelId, "No pending move-learning choice for you right now.");
          return;
        }
        const [actionRaw, slotRaw] = subArg.split(/\s+/);
        const action = (actionRaw || "").toLowerCase();
        if (action === "skip") {
          this.engine.pendingMoveChoice = null;
          await this.fluxer.sendMessage(channelId, `Skipped learning **${pending.newMove.name}**. Kept existing 4 moves.`);
          return;
        }
        if (action === "replace") {
          const idx = Number(slotRaw) - 1;
          if (!Number.isInteger(idx) || idx < 0 || idx >= pending.moves.length) {
            await this.fluxer.sendMessage(channelId, "Specify which move slot (1–4) to replace: `!battle learn replace 1`");
            return;
          }
          const replaced = pending.moves[idx];
          const nextMoves = [...pending.moves];
          nextMoves[idx] = pending.newMove;
          this.engine.savePokemonMoves(pending.pokemonId, nextMoves);
          this.engine.pendingMoveChoice = null;
          await this.fluxer.sendMessage(
            channelId,
            `🔄 **${pending.pokemonName}** forgot **${replaced.name}** and learned **${pending.newMove.name}** (${pending.newMove.type})!`
          );
          return;
        }
        await this.fluxer.sendMessage(channelId, "Usage: `!battle learn replace <1-4>` or `!battle learn skip`");
        return;
      }
      if (sub === "cancel" || sub === "forfeit") {
        const cancelled = this.engine.cancelBattle(userId);
        if (!cancelled) {
          await this.fluxer.sendMessage(channelId, "You are not in an active battle.");
          return;
        }
        await this.fluxer.sendMessage(channelId, `🏳️ Battle #${cancelled.id} ended.`);
        return;
      }
      if (sub === "move") {
        const choice = [1, 2, 3, 4].includes(Number(subArg)) ? Number(subArg) : 1;
        const res = await this.engine.executeBattleMove(userId, choice);
        if (!res.ok) {
          await this.fluxer.sendMessage(channelId, `Move failed (${res.reason}).`);
          return;
        }
        const effNote =
          res.effectiveness === 0
            ? "It had no effect!"
            : res.effectiveness >= 2
              ? `It's super effective! (${res.effectiveness}x)`
              : res.effectiveness < 1
                ? `It's not very effective... (${res.effectiveness}x)`
                : "";
        const stabNote = res.stab > 1 ? " [STAB]" : "";
        const lines = [
          `💥 **${res.attacker.name}** used **${res.moveName}** *(${res.moveType})*${stabNote} for **${res.damage}** damage against **${res.defender.name}** (${res.defender.hp}/${res.defender.maxHp} HP)${effNote ? " " + effNote : ""}`,
        ];
        if (res.winnerId) {
          lines.push(`🏆 <@${res.winnerId}> won **Battle #${res.battle.id}** and earned **+20 Pokécoins**!`);
          if (Array.isArray(res.battle.levelEvents) && res.battle.levelEvents.length) {
            lines.push(...res.battle.levelEvents);
          }
        } else {
          lines.push(`Next turn: <@${res.battle.turnUserId}> (!battle move 1 or !battle move 2).`);
        }
        await this.fluxer.sendMessage(channelId, lines.join("\n"));
        return;
      }
      const targetId = extractTargetUserId(`${sub} ${subArg}`, msg.mentions);
      if (!targetId) {
        await this.fluxer.sendMessage(channelId, "Mention a player to challenge: `!battle @user`");
        return;
      }
      const started = await this.engine.startBattleChallenge(channelId, userId, targetId);
      if (!started.ok) {
        await this.fluxer.sendMessage(channelId, `Could not create battle challenge (${started.reason}).`);
        return;
      }
      await this.fluxer.sendMessage(
        channelId,
          `⚔️ <@${userId}> challenged <@${targetId}> to a Pokémon battle! <@${targetId}>, type !battle accept to start.`
      );
      break;
    }
        case "shop": {
      const items = getShopItems(this.engine.db);
      const arg = (argString || "").trim();
      const pageMatch = arg.match(/^page\s+(\d+)$/i) || arg.match(/^(\d+)$/);
      if (!arg || pageMatch) {
        const perPage = 12;
        const totalItems = (items || []).length;
        const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
        const requestedPage = pageMatch ? Number(pageMatch[1]) : 1;
        const page = Math.min(Math.max(1, requestedPage), totalPages);
        const startIdx = (page - 1) * perPage;
        const pageItems = (items || []).slice(startIdx, startIdx + perPage);
        const listLines = pageItems.map((it, idx) => {
          const num = startIdx + idx + 1;
          const cost = it.price ?? it.cost ?? 0;
          const desc = it.description ? ` — ${String(it.description).slice(0, 120)}` : "";
          return `${num}. **${it.name}** (${it.id}) — **${cost}** Pokécoins${desc}`;
        });
        const footer = totalPages > 1
              ? `Page ${page}/${totalPages} (${totalItems} items) • Use !shop <page> or !shop <item>.`
          : "Buy with `!shop <item>`.";
        await this.fluxer.sendMessage(
          channelId,
          [`🛒 **Poké Mart** (Balance: **${user.coins ?? 0}** Pokécoins)`, ...(listLines.length ? listLines : ["No items available."]), footer].join("\n").slice(0, 3900)
        );
        break;
      }
      const lower = arg.toLowerCase();
      const item = (items || []).find(
        (it) =>
          String(it.id ?? "").toLowerCase() === lower ||
          String(it.name || "").toLowerCase() === lower ||
          String(it.name || "").toLowerCase().includes(lower)
      );
      if (!item) {
        await this.fluxer.sendMessage(channelId, `Unknown shop item "${arg}". Type !shop to view items.`);
        break;
      }
      const cost = Number(item.price ?? item.cost ?? 0);
      if ((user.coins ?? 0) < cost) {
        await this.fluxer.sendMessage(channelId, `You need **${cost}** Pokécoins to buy **${item.name}** (you have **${user.coins ?? 0}**).`);
        break;
      }
      const itemKey = item.id || String(item.name).toLowerCase().replace(/\s+/g, "_");
      this.engine.db.prepare(`UPDATE users SET coins = coins - ? WHERE user_id = ?`).run(cost, userId);
      this.engine.db.prepare(
        `INSERT INTO user_items (user_id, item_id, quantity) VALUES (?, ?, 1)
         ON CONFLICT(user_id, item_id) DO UPDATE SET quantity = quantity + 1`
      ).run(userId, itemKey);
      await this.fluxer.sendMessage(channelId, `🛍️ Bought **${item.name}** for **${cost}** Pokécoins!`);
      break;
    }
      case "trade": {
        const [subRaw, ...subRest] = argString.split(/\s+/);
        const sub = (subRaw || "").toLowerCase();
        const subArg = subRest.join(" ").trim();
        if (!sub) {
          const active = this.engine.getActiveTradeForUser(userId);
          if (!active) {
            await this.fluxer.sendMessage(
              channelId,
              "Usage: `!trade <@user|id>`, `!trade add <slot>`, `!trade coins <n>`, `!trade confirm`, or `!trade cancel`"
            );
            return;
          }
          await this.fluxer.sendMessage(channelId, this.formatTradeSummary(active));
          return;
        }
        if (sub === "add") {
          const res = this.engine.addTradePokemon(userId, Number(subArg));
          if (!res.ok) {
            await this.fluxer.sendMessage(channelId, `Could not add Pokémon (${res.reason}).`);
            return;
          }
          await this.fluxer.sendMessage(
            channelId,
            `Added **${res.pokemon.name}** (\`#${res.pokemon.slot}\`) to trade.\n${this.formatTradeSummary(res.trade)}`
          );
          return;
        }
        if (sub === "coins") {
          const res = this.engine.setTradeCoins(userId, Number(subArg));
          if (!res.ok) {
            await this.fluxer.sendMessage(channelId, `Could not set coins (${res.reason}).`);
            return;
          }
          await this.fluxer.sendMessage(
            channelId,
            `Set coin offer to **${Number(subArg)}**.\n${this.formatTradeSummary(res.trade)}`
          );
          return;
        }
        if (sub === "cancel") {
          const cancelled = this.engine.cancelTradeForUser(userId);
          if (!cancelled) {
            await this.fluxer.sendMessage(channelId, "You are not in an active trade.");
            return;
          }
          await this.fluxer.sendMessage(channelId, `❌ Trade #${cancelled.id} cancelled.`);
          return;
        }
        if (sub === "confirm") {
          const active = this.engine.getActiveTradeForUser(userId);
          if (!active) {
            await this.fluxer.sendMessage(channelId, "You are not in an active trade.");
            return;
          }
          const prompt = await this.fluxer.sendMessage(
            channelId,
            `${this.formatTradeSummary(active)}\n\nBoth <@${active.userA}> and <@${active.userB}> must react with ✅ to finalize (or ❌ to abort).`
          );
          if (prompt?.id) {
            this.pendingTrades.set(prompt.id, {
              channelId,
              tradeId: active.id,
              confirmedUsers: new Set(),
            });
            await this.fluxer.addReaction(channelId, prompt.id, "✅");
            await this.fluxer.addReaction(channelId, prompt.id, "❌");
          }
          return;
        }
        const targetId = extractTargetUserId(`${sub} ${subArg}`, msg.mentions);
        if (!targetId) {
          await this.fluxer.sendMessage(channelId, "Mention a user or provide their user ID: `!trade @user`");
          return;
        }
        const started = this.engine.startTrade(channelId, userId, targetId);
        if (!started.ok) {
          await this.fluxer.sendMessage(
            channelId,
            started.reason === "SELF_TRADE"
              ? "You cannot trade with yourself."
              : "One of you is already in an active trade."
          );
          return;
        }
        await this.fluxer.sendMessage(channelId, this.formatTradeSummary(started.trade));
        break;
      }
    }
  }
  async handleReactionAdd({ channel_id: channelId, message_id: messageId, user_id: userId, emoji }) {
    const allowed = await this.isChannelAllowed(channelId);
    if (!allowed) return;
    const emojiName = typeof emoji === "string" ? emoji : emoji?.name;
    const pager = this.paginatedMessages.get(messageId);
    if (pager && pager.userId === userId) {
      if (emojiName === "◀") pager.page -= 1;
      else if (emojiName === "▶") pager.page += 1;
      else return;
      const user = this.engine.ensureUser(userId);
      const updated =
        pager.type === "POKEMON_LIST"
          ? this.formatPokemonPage(user, pager.page, pager.filterName)
          : this.formatDexPage(user, pager.page);
      pager.page = updated.safePage;
      await this.fluxer.editMessage(channelId, messageId, updated.content);
      return;
    }
    const release = this.pendingReleases.get(messageId);
    if (release && release.userId === userId) {
      this.pendingReleases.delete(messageId);
      if (emojiName === "✅") {
        const tx = this.engine.db.transaction(() => {
          const row = this.engine.db
            .prepare(`SELECT id, name, slot FROM pokemon WHERE user_id = ? AND slot = ?`)
            .get(userId, release.slot);
          if (!row) return null;
          this.engine.db.prepare(`DELETE FROM pokemon WHERE id = ?`).run(row.id);
          this.engine.db.prepare(`UPDATE users SET coins = coins + 15 WHERE user_id = ?`).run(userId);
          const u = this.engine.db.prepare(`SELECT selected_slot FROM users WHERE user_id = ?`).get(userId);
          if (u.selected_slot === row.slot) {
            const nextPoke = this.engine.db
              .prepare(`SELECT slot FROM pokemon WHERE user_id = ? ORDER BY slot ASC LIMIT 1`)
              .get(userId);
            this.engine.db
              .prepare(`UPDATE users SET selected_slot = ? WHERE user_id = ?`)
              .run(nextPoke ? nextPoke.slot : null, userId);
          }
          return row;
        });
        const deleted = tx();
        if (deleted) {
          await this.fluxer.editMessage(
            channelId,
            messageId,
            `Released **${deleted.name}** (\`#${deleted.slot}\`) and received **+15 Pokécoins**.`
          );
        }
      } else if (emojiName === "❌") {
        await this.fluxer.editMessage(channelId, messageId, "Release cancelled.");
      }
      return;
    }
    const pendingTrade = this.pendingTrades.get(messageId);
    if (pendingTrade) {
      const trade = this.engine.trades.get(pendingTrade.tradeId);
      if (!trade) return;
      if (userId !== trade.userA && userId !== trade.userB) return;
      if (emojiName === "❌") {
        this.pendingTrades.delete(messageId);
        this.engine.cancelTradeForUser(userId);
        await this.fluxer.editMessage(channelId, messageId, `❌ Trade #${trade.id} cancelled.`);
        return;
      }
      if (emojiName === "✅") {
        pendingTrade.confirmedUsers.add(userId);
        if (
          pendingTrade.confirmedUsers.has(trade.userA) &&
          pendingTrade.confirmedUsers.has(trade.userB)
        ) {
          this.pendingTrades.delete(messageId);
          const result = this.engine.executeTrade(trade.id);
          if (!result.ok) {
            await this.fluxer.editMessage(channelId, messageId, `⚠️ Trade #${trade.id} failed (${result.reason}).`);
            return;
          }
          await this.fluxer.editMessage(
            channelId,
            messageId,
            `✅ **Trade #${trade.id} complete!** <@${trade.userA}> and <@${trade.userB}> swapped their offers.`
          );
        }
      }
    }
  }
}
