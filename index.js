import "dotenv/config";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import express from "express";
import {
  Client,
  GatewayIntentBits,
  Partials,
  ButtonBuilder,
  ButtonStyle,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  EmbedBuilder,
  ChannelType,
  SlashCommandBuilder,
} from "discord.js";
import {
  joinVoiceChannel,
  getVoiceConnection,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  NoSubscriberBehavior,
  entersState,
} from "@discordjs/voice";
import play from "play-dl";

// ============================================================
// CONFIGURATION
// ============================================================

const TOKEN = process.env.TOKEN || process.env.DISCORD_TOKEN;

const GUILD_ID = "1540116395558313995";
const FRIENDLY_HOSTER_ROLE_ID = process.env.FRIENDLY_HOSTER_ROLE_ID || "1541193960041615361";
const RESULTS_CHANNEL_ID = process.env.RESULTS_CHANNEL_ID || "1540136949908770827";
const LOG_CHANNEL_ID = process.env.LOG_CHANNEL_ID || "1362214241091981452";
const FIXED_VC_ID = process.env.FIXED_VC_ID || "1368359914145058956";
const INVITE_LINK = process.env.INVITE_LINK || "https://discord.gg/ZrNuUKJFfS";
const DEFAULT_ROBLOX_LINK = process.env.FRIENDLY_GAME_LINK || "";
const PORT = Number(process.env.PORT || 10000);
const FRIENDLY_INACTIVE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

const FRIENDLY_DB_FILE = process.env.FRIENDLY_DB_FILE || "./data/friendly-activity.json";
const FRIENDLY_SESSIONS_FILE = process.env.FRIENDLY_SESSIONS_FILE || "./data/friendly-sessions.json";

if (!TOKEN) {
  console.error("ERROR: TOKEN (or DISCORD_TOKEN) is missing from environment variables.");
  process.exit(1);
}

// ============================================================
// DISCORD CLIENT + WEB HEALTH CHECK
// ============================================================

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel],
});

const app = express();
app.get("/", (_req, res) => res.status(200).send("erts United Bot is online."));
app.get("/health", (_req, res) => {
  res.status(200).json({
    status: client.isReady() ? "online" : "starting",
    bot: client.user?.tag || null,
    guildId: GUILD_ID,
  });
});
app.listen(PORT, "0.0.0.0", () => console.log(`Web health server listening on ${PORT}`));

// ============================================================
// FORMATIONS + FRIENDLY STORAGE
// ============================================================

const FORMATIONS = {
  "3-2-1": ["GK", "LB", "CB", "RB", "LM", "RM", "ST"],
  "2-3-1": ["GK", "CB", "CB2", "LM", "CM", "RM", "ST"],
  "2-2-2": ["GK", "CB", "CB2", "CM", "CM2", "LW", "RW"],
  "3-1-2": ["GK", "LB", "CB", "RB", "CM", "LW", "RW"],
  "1-3-2": ["GK", "CB", "LM", "CM", "RM", "LW", "RW"],
  "2-1-3": ["GK", "CB", "CB2", "CM", "LW", "ST", "RW"],
  "1-2-3": ["GK", "CB", "CM", "CM2", "LW", "ST", "RW"],
  "3-3": ["GK", "LB", "CB", "RB", "LW", "CM", "RW"],
  "4-2": ["GK", "LB", "CB", "CB2", "RB", "LW", "RW"],
  "1-4-1": ["GK", "CB", "LM", "CM", "CM2", "RM", "ST"],
  "2-1-2-1": ["GK", "CB", "CB2", "CDM", "LW", "RW", "ST"],
  "2-2-1-1": ["GK", "CB", "CB2", "CM", "CM2", "CAM", "ST"],
};

const POSITION_LABELS = {
  GK: "GK", LB: "LB", CB: "CB", CB2: "CB", RB: "RB",
  LM: "LM", CM: "CM", CM2: "CM", RM: "RM", LW: "LW", RW: "RW",
  CDM: "CDM", CAM: "CAM", ST: "ST",
};

const activeFriendlies = new Map();
const friendlyLocks = new Map();
const pendingRobloxRequests = new Map();
const musicQueues = new Map();

let friendlyActivity = { __meta: { trackingStartedAt: Date.now() } };
let activityWriteQueue = Promise.resolve();
let sessionsWriteQueue = Promise.resolve();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function processInBatches(items, batchSize, fn) {
  const results = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const batchResults = await Promise.allSettled(batch.map(fn));
    results.push(...batchResults);
    if (i + batchSize < items.length) await delay(150);
  }
  return results;
}

function createEmptyLineup(formation) {
  return Object.fromEntries(FORMATIONS[formation].map((key) => [key, null]));
}

function getFormationPositions(state) {
  return (FORMATIONS[state.formation] || FORMATIONS["3-2-1"]).map((key) => ({
    key,
    label: POSITION_LABELS[key] || key,
  }));
}

function getStateById(messageId) {
  return [...activeFriendlies.values()].find((state) => state.messageId === messageId) || null;
}

function runFriendlyLocked(key, task) {
  const previous = friendlyLocks.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(task).finally(() => {
    if (friendlyLocks.get(key) === next) friendlyLocks.delete(key);
  });
  friendlyLocks.set(key, next);
  return next;
}

async function loadFriendlyActivity() {
  try {
    const raw = await readFile(FRIENDLY_DB_FILE, "utf8");
    const parsed = JSON.parse(raw);
    friendlyActivity = parsed && typeof parsed === "object" ? parsed : {};
    if (!friendlyActivity.__meta) friendlyActivity.__meta = { trackingStartedAt: Date.now() };
  } catch (error) {
    if (error?.code !== "ENOENT") console.error("Could not load friendly activity:", error);
    friendlyActivity = { __meta: { trackingStartedAt: Date.now() } };
  }
  await saveFriendlyActivity();
  const count = Object.values(friendlyActivity).filter((item) => item?.userId).length;
  console.log(`Friendly activity records loaded: ${count}`);
}

function saveFriendlyActivity() {
  activityWriteQueue = activityWriteQueue.then(async () => {
    await mkdir(path.dirname(FRIENDLY_DB_FILE), { recursive: true });
    await writeFile(FRIENDLY_DB_FILE, JSON.stringify(friendlyActivity, null, 2), "utf8");
  }).catch((error) => console.error("Could not save friendly activity:", error));
  return activityWriteQueue;
}

async function recordFriendlyParticipation(user, state) {
  const friendlyId = state.messageId;
  const record = friendlyActivity[user.id] || {
    userId: user.id,
    username: user.tag || user.username || user.id,
    friendlyCount: 0,
    lastFriendlyAt: null,
    lastFriendlyId: null,
    friendlyIds: [],
    lastReminderAt: null,
  };
  record.friendlyIds ||= [];
  if (!record.friendlyIds.includes(friendlyId)) {
    record.friendlyIds.push(friendlyId);
    if (record.friendlyIds.length > 500) record.friendlyIds = record.friendlyIds.slice(-500);
    record.friendlyCount = (record.friendlyCount || 0) + 1;
    record.lastFriendlyAt = Date.now();
    record.lastFriendlyId = friendlyId;
    try {
      await bumpStat(user.id, user.tag || user.username || user.id, "appearances", 1, `app:${friendlyId}`);
    } catch (error) {
      console.error("Could not record appearance:", error);
    }
  }
  record.username = user.tag || user.username || record.username;
  friendlyActivity[user.id] = record;
  await saveFriendlyActivity();
}

function formatRelative(timestamp) {
  return timestamp ? `<t:${Math.floor(timestamp / 1000)}:R>` : "Never recorded";
}

function getInactiveDays(userId, joinedTimestamp = null) {
  const record = friendlyActivity[userId];
  const trackingStartedAt = friendlyActivity.__meta?.trackingStartedAt || Date.now();
  const baseline = record?.lastFriendlyAt || Math.max(joinedTimestamp || trackingStartedAt, trackingStartedAt);
  return Math.max(0, Math.floor((Date.now() - baseline) / DAY_MS));
}

async function checkFriendlyInactivity() {
  const guilds = [...client.guilds.cache.values()];
  if (!guilds.length) {
    console.error("Friendly inactivity scan: bot is not in any server.");
    return null;
  }

  const members = new Map();
  for (const guild of guilds) {
    try {
      const fetched = await guild.members.fetch();
      for (const member of fetched.values()) {
        if (!members.has(member.id)) members.set(member.id, member);
      }
    } catch (error) {
      console.error(`Friendly inactivity scan: member fetch failed in ${guild.name}:`, error.message);
    }
  }

  const now = Date.now();
  const trackingStartedAt = friendlyActivity.__meta?.trackingStartedAt || now;
  let checked = 0;
  let reminded = 0;
  let failed = 0;

  const membersToRemind = [];
  for (const member of members.values()) {
    if (member.user.bot) continue;
    checked++;
    const record = friendlyActivity[member.id];
    const baseline = record?.lastFriendlyAt || Math.max(member.joinedTimestamp || trackingStartedAt, trackingStartedAt);
    if (record?.absenceUntil && now < record.absenceUntil) continue;
    if (now - baseline < FRIENDLY_INACTIVE_DAYS * DAY_MS) continue;
    if (record?.lastReminderAt && now - record.lastReminderAt < FRIENDLY_INACTIVE_DAYS * DAY_MS) continue;
    membersToRemind.push(member);
  }

  const results = await processInBatches(membersToRemind, 8, async (member) => {
    const record = friendlyActivity[member.id];
    const days = Math.floor((Date.now() - (record?.lastFriendlyAt || Math.max(member.joinedTimestamp || trackingStartedAt, trackingStartedAt))) / DAY_MS);
    await member.send(
      `⚠️ **erts United Friendly Activity Reminder**\n\n` +
      `You have not claimed or registered a friendly for **${days} days**.\n\n` +
      `The club expects at least one friendly every two weeks.\n\n` +
      `Recorded friendlies: **${record?.friendlyCount || 0}**\n` +
      `Last recorded: ${formatRelative(record?.lastFriendlyAt)}\n\n` +
      `Going away? Use /absence so this reminder pauses.\n` +
      `If this record is wrong, contact a Friendly Hoster.`
    );
    if (!friendlyActivity[member.id]) {
      friendlyActivity[member.id] = {
        userId: member.id,
        username: member.user.tag || member.user.username,
        friendlyCount: 0,
        lastFriendlyAt: null,
        friendlyIds: [],
        lastReminderAt: Date.now(),
      };
    } else {
      friendlyActivity[member.id].lastReminderAt = Date.now();
    }
    return true;
  });

  reminded = results.filter((r) => r.status === "fulfilled").length;
  failed = results.filter((r) => r.status === "rejected").length;
  if (reminded > 0) await saveFriendlyActivity();

  console.log(`Friendly scan: checked ${checked}; DMs sent ${reminded}; failed ${failed}.`);
  return { checked, reminded, failed };
}

function getRosterIds(state) {
  const ids = [
    ...Object.values(state.lineup || {}).filter(Boolean),
    ...(state.substitutes || []).map((entry) => entry.userId),
    ...(state.needsAdd || []).map((entry) => entry.userId),
  ];
  return [...new Set(ids)];
}

function findPlayerInState(state, userId) {
  for (const [position, id] of Object.entries(state.lineup || {})) {
    if (id === userId) return { type: "starter", position };
  }
  const subIndex = (state.substitutes || []).findIndex((entry) => entry.userId === userId);
  if (subIndex >= 0) return { type: "substitute", index: subIndex };
  const needAddIndex = (state.needsAdd || []).findIndex((entry) => entry.userId === userId);
  if (needAddIndex >= 0) return { type: "needadd", index: needAddIndex };
  return null;
}

function removePlayerFromState(state, userId) {
  for (const position of Object.keys(state.lineup || {})) {
    if (state.lineup[position] === userId) state.lineup[position] = null;
  }
  state.substitutes = (state.substitutes || []).filter((entry) => entry.userId !== userId);
  state.needsAdd = (state.needsAdd || []).filter((entry) => entry.userId !== userId);
}

function getSlotText(state, position) {
  const primary = state.lineup[position] ? `<@${state.lineup[position]}>` : "`OPEN`";
  const subs = (state.substitutes || []).filter((entry) => entry.position === position);
  const substituteText = subs.length
    ? ` · Sub: ${subs.map((entry) => `<@${entry.userId}>`).join(", ")}`
    : "";
  return `**${POSITION_LABELS[position] || position}:** ${primary}${substituteText}`;
}

function formatNeedAdd(state) {
  if (!state.needsAdd?.length) return "None";
  const shown = state.needsAdd.slice(0, 10).map((entry) => `• <@${entry.userId}> · \`${entry.robloxUsername}\``);
  if (state.needsAdd.length > 10) shown.push(`• +${state.needsAdd.length - 10} more`);
  return shown.join("\n");
}

function lineupIsComplete(state) {
  return getFormationPositions(state).every((position) => Boolean(state.lineup[position.key]));
}

function buildFriendlyEmbed(state) {
  const positions = getFormationPositions(state);
  const filled = positions.filter((p) => Boolean(state.lineup[p.key])).length;
  const open = positions.filter((p) => !state.lineup[p.key]).map((p) => p.label);
  const reserveOnly = (state.substitutes || []).filter((e) => e.position === "SUB");

  const embed = new EmbedBuilder()
    .setColor(lineupIsComplete(state) ? 0x2ecc71 : 0x3498db)
    .setTitle("⚽ erts United 7v7 Friendly")
    .setDescription(
      `**Formation:** \`${state.formation}\`\n` +
      `**Host:** <@${state.hostId}>\n\n` +
      positions.map((p) => getSlotText(state, p.key)).join("\n") +
      `\n\n**Unassigned Substitutes**\n` +
      (reserveOnly.length ? reserveOnly.map((e) => `• <@${e.userId}>`).join("\n") : "None") +
      `\n\n**➕ Need Added**\n${formatNeedAdd(state)}`
    )
    .setFooter({
      text: `${filled}/7 filled${open.length ? ` · Open: ${open.join(", ")}` : " · Lineup complete"}`,
    });

  if (state.linkSent) {
    embed.setFooter({ text: "Link sent · Results panel active below" });
  }

  return embed;
}

function buildLineupComponents(state) {
  const positions = getFormationPositions(state);
  const rows = [];

  for (let i = 0; i < positions.length; i += 4) {
    const row = new ActionRowBuilder();
    for (const position of positions.slice(i, i + 4)) {
      const filled = Boolean(state.lineup[position.key]);
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`pos:${state.messageId}:${position.key}`)
          .setLabel(`${position.label}${filled ? " ✓" : ""}`)
          .setStyle(filled ? ButtonStyle.Success : ButtonStyle.Primary)
      );
    }
    rows.push(row);
  }

  rows.push(
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`needadd:${state.messageId}`).setLabel("➕ Need Add").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`end:${state.messageId}`).setLabel("End Friendly").setStyle(ButtonStyle.Danger)
    )
  );

  rows.push(
    new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`host:${state.messageId}`)
        .setPlaceholder("Friendly Hoster controls")
        .addOptions(
          { label: "Change formation", value: "formation", description: "Switch 7v7 formation" },
          { label: "Move / substitute player", value: "move", description: "Change position or bench" },
          { label: "Remove player", value: "remove", description: "Remove from this friendly" }
        )
    )
  );

  return rows;
}

async function updateFriendlyPanel(state) {
  if (!state.message) {
    const channel = await client.channels.fetch(state.channelId);
    if (!channel?.isTextBased()) throw new Error("Friendly channel unavailable.");
    state.message = await channel.messages.fetch(state.messageId);
  }
  await state.message.edit({
    embeds: [buildFriendlyEmbed(state)],
    components: buildLineupComponents(state),
    allowedMentions: { parse: [] },
  });
  await saveFriendlySessions();
}

function serializeFriendly(state) {
  return {
    channelId: state.channelId,
    messageId: state.messageId,
    guildId: state.guildId,
    hostId: state.hostId,
    formation: state.formation,
    lineup: state.lineup,
    substitutes: state.substitutes,
    needsAdd: state.needsAdd,
    createdAt: state.createdAt,
    linkSent: state.linkSent,
    robloxLink: state.robloxLink,
    resultsPanelMessageId: state.resultsPanelMessageId,
    result: state.result,
  };
}

function saveFriendlySessions() {
  sessionsWriteQueue = sessionsWriteQueue.then(async () => {
    await mkdir(path.dirname(FRIENDLY_SESSIONS_FILE), { recursive: true });
    const data = [...activeFriendlies.values()].map(serializeFriendly);
    await writeFile(FRIENDLY_SESSIONS_FILE, JSON.stringify(data, null, 2), "utf8");
  }).catch((error) => console.error("Could not save friendly sessions:", error));
  return sessionsWriteQueue;
}

async function loadFriendlySessions() {
  let saved = [];
  try {
    saved = JSON.parse(await readFile(FRIENDLY_SESSIONS_FILE, "utf8"));
    if (!Array.isArray(saved)) saved = [];
  } catch (error) {
    if (error?.code !== "ENOENT") console.error("Could not load friendly sessions:", error);
  }

  let restored = 0;
  for (const data of saved) {
    try {
      const channel = await client.channels.fetch(data.channelId);
      if (!channel?.isTextBased()) continue;
      const message = await channel.messages.fetch(data.messageId);
      const state = {
        ...data,
        message,
        result: data.result || { home: 0, away: 0, opponent: "Opponent", scorers: "Not recorded", assists: "Not recorded", motm: "Not recorded", reportMessageId: null },
      };
      activeFriendlies.set(state.channelId, state);
      if (state.linkSent && state.resultsPanelMessageId) {
        state.resultsPanelMessage = await channel.messages.fetch(state.resultsPanelMessageId).catch(() => null);
      }
      await updateFriendlyPanel(state);
      restored++;
    } catch (error) {
      console.warn(`Could not restore friendly ${data.messageId}:`, error.message);
    }
  }
  console.log(`Friendly sessions restored: ${restored}`);
}

async function sendFriendlyInitialMessage(channel, hostId) {
  const state = {
    channelId: channel.id,
    messageId: null,
    guildId: channel.guild.id,
    hostId,
    formation: "3-2-1",
    lineup: createEmptyLineup("3-2-1"),
    substitutes: [],
    needsAdd: [],
    createdAt: Date.now(),
    message: null,
    linkSent: false,
    robloxLink: null,
    resultsPanelMessageId: null,
    resultsPanelMessage: null,
    result: {
      home: 0,
      away: 0,
      opponent: "Opponent",
      scorers: "Not recorded",
      assists: "Not recorded",
      motm: "Not recorded",
      reportMessageId: null,
    },
  };

  const message = await channel.send({
    content: `@here <@&${FRIENDLY_HOSTER_ROLE_ID}>`,
    embeds: [buildFriendlyEmbed(state)],
    components: [],
    allowedMentions: { parse: ["everyone"], roles: [FRIENDLY_HOSTER_ROLE_ID] },
  });
  state.messageId = message.id;
  state.message = message;
  await state.message.edit({
    embeds: [buildFriendlyEmbed(state)],
    components: buildLineupComponents(state),
    allowedMentions: { parse: [] },
  });
  return state;
}

async function verifyRobloxUsername(username) {
  const response = await fetch("https://users.roblox.com/v1/usernames/users", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ usernames: [username], excludeBannedUsers: false }),
  });
  if (!response.ok) throw new Error(`Roblox API returned HTTP ${response.status}`);
  const data = await response.json();
  const user = data?.data?.[0];
  if (!user?.id || !user?.name) return null;
  return { id: user.id, name: user.name, displayName: user.displayName || user.name };
}

function addPendingRobloxRequest(userId, state) {
  pendingRobloxRequests.set(userId, {
    guildId: state.guildId,
    channelId: state.channelId,
    messageId: state.messageId,
    expiresAt: Date.now() + 10 * 60 * 1000,
  });
}

function cleanupPendingRobloxRequests() {
  for (const [userId, request] of pendingRobloxRequests) {
    if (request.expiresAt <= Date.now()) pendingRobloxRequests.delete(userId);
  }
}

async function notifyGuildOfFriendly(state) {
  let guild;
  try {
    guild = await client.guilds.fetch(state.guildId);
  } catch (error) {
    console.error("Could not fetch server for friendly DMs:", error.message);
    return { sent: 0, failed: 0 };
  }

  let members;
  try {
    members = await guild.members.fetch();
  } catch (error) {
    console.error("Could not fetch members for friendly DMs:", error.message);
    return { sent: 0, failed: 0 };
  }

  const channelUrl = `https://discord.com/channels/${state.guildId}/${state.channelId}`;
  const open = getFormationPositions(state).filter((p) => !state.lineup[p.key]).map((p) => p.label);
  const nonBots = [...members.values()].filter((m) => !m.user.bot);

  const results = await processInBatches(nonBots, 10, async (member) => {
    const days = getInactiveDays(member.id, member.joinedTimestamp);
    const lastDate = friendlyActivity[member.id]?.lastFriendlyAt;
    const activityLine = lastDate
      ? `Your last recorded friendly was ${days} day(s) ago.`
      : `You have no friendly recorded yet (${days} day(s) tracked).`;

    await member.send(
      `⚽ **A friendly is starting in erts United!**\n\n` +
      `**Channel:** <#${state.channelId}>\n` +
      `**Open positions (${open.length}/7):** ${open.length ? open.join(", ") : "None"}\n` +
      `**Formation:** ${state.formation}\n` +
      `${activityLine}\n\n` +
      `Click a position button in the channel to claim it.\n` +
      `${channelUrl}\n` +
      `Invite: ${INVITE_LINK}`
    );
  });

  const sent = results.filter((r) => r.status === "fulfilled").length;
  const failed = results.filter((r) => r.status === "rejected").length;
  console.log(`Friendly start DMs: ${sent} sent; ${failed} failed.`);
  return { sent, failed };
}

function isValidRobloxLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return host === "roblox.com" || host.endsWith(".roblox.com") || host === "rbx.gg";
  } catch {
    return false;
  }
}

function buildResultsPanelEmbed(state) {
  const result = state.result;
  const outcome = result.home > result.away ? "WIN" : result.home < result.away ? "LOSS" : "DRAW";
  const color = outcome === "WIN" ? 0x2ecc71 : outcome === "LOSS" ? 0xe74c3c : 0xf1c40f;

  return new EmbedBuilder()
    .setColor(color)
    .setTitle("📋 erts United Friendly Results")
    .setDescription(`**erts United ${result.home} - ${result.away} ${result.opponent || "Opponent"}**`)
    .addFields(
      { name: "Opponent", value: result.opponent || "Not set", inline: true },
      { name: "Formation", value: state.formation, inline: true },
      { name: "Status", value: result.reportMessageId ? "Report posted" : "Awaiting final result", inline: true },
      { name: "Goal scorers", value: (result.scorers || "Not recorded").slice(0, 1024) },
      { name: "Assists", value: (result.assists || "Not recorded").slice(0, 1024) },
      { name: "Man of the Match", value: (result.motm || "Not recorded").slice(0, 1024) }
    )
    .setFooter({ text: "Friendly Hosters only · Use buttons to update" });
}

function buildResultsComponents(state) {
  const result = state.result;
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`score:${state.messageId}:home`).setLabel(`+ erts ${result.home}`).setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`score:${state.messageId}:home-down`).setLabel("- erts").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`score:${state.messageId}:away`).setLabel(`+ Opp ${result.away}`).setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`score:${state.messageId}:away-down`).setLabel("- Opp").setStyle(ButtonStyle.Secondary),
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`score:${state.messageId}:details`).setLabel("Edit details").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`score:${state.messageId}:publish`).setLabel("Publish result").setStyle(ButtonStyle.Success),
    ),
  ];
}

async function updateResultsPanel(state) {
  if (!state.resultsPanelMessage) {
    const channel = await client.channels.fetch(state.channelId);
    if (!channel?.isTextBased()) throw new Error("Friendly text channel not found.");
    if (state.resultsPanelMessageId) {
      state.resultsPanelMessage = await channel.messages.fetch(state.resultsPanelMessageId);
    } else {
      state.resultsPanelMessage = await channel.send({
        embeds: [buildResultsPanelEmbed(state)],
        components: buildResultsComponents(state),
      });
      state.resultsPanelMessageId = state.resultsPanelMessage.id;
    }
  } else {
    await state.resultsPanelMessage.edit({
      embeds: [buildResultsPanelEmbed(state)],
      components: buildResultsComponents(state),
    });
  }
  await saveFriendlySessions();
}

async function openResultsModal(interaction, state) {
  const modal = new ModalBuilder()
    .setCustomId(`resultmodal:${state.messageId}`)
    .setTitle("Edit Friendly Match Details");

  const fields = [
    { id: "opponent", label: "Other team", placeholder: "Opponent name", value: state.result.opponent, required: true },
    { id: "scorers", label: "Goal scorers", placeholder: "e.g. Player A (2), Player B (1)", value: state.result.scorers, required: false, style: TextInputStyle.Paragraph },
    { id: "assists", label: "Assists", placeholder: "e.g. Player A assisted Player B", value: state.result.assists, required: false, style: TextInputStyle.Paragraph },
    { id: "motm", label: "Man of the Match", placeholder: "Player name", value: state.result.motm, required: false },
  ];

  for (const field of fields) {
    const input = new TextInputBuilder()
      .setCustomId(field.id)
      .setLabel(field.label)
      .setPlaceholder(field.placeholder)
      .setRequired(field.required)
      .setMaxLength(field.id === "opponent" || field.id === "motm" ? 100 : 900)
      .setStyle(field.style || TextInputStyle.Short);
    if (field.value && field.value !== "Not recorded") {
      input.setValue(field.value.slice(0, field.id === "opponent" || field.id === "motm" ? 100 : 900));
    }
    modal.addComponents(new ActionRowBuilder().addComponents(input));
  }
  await interaction.showModal(modal);
}

async function publishFriendlyResult(state, interaction) {
  const result = state.result;
  const outcome = result.home > result.away ? "WIN" : result.home < result.away ? "LOSS" : "DRAW";
  const outcomeText = outcome === "WIN" ? "🏆 ERTS UNITED WIN" : outcome === "LOSS" ? "❌ ERTS UNITED LOSS" : "🤝 MATCH DRAW";
  const color = outcome === "WIN" ? 0x2ecc71 : outcome === "LOSS" ? 0xe74c3c : 0xf1c40f;

  const report = new EmbedBuilder()
    .setColor(color)
    .setTitle(outcomeText)
    .setDescription(`**erts United ${result.home} - ${result.away} ${result.opponent || "Opponent"}**`)
    .addFields(
      { name: "Opponent", value: result.opponent || "Not recorded", inline: true },
      { name: "Result", value: outcome, inline: true },
      { name: "Formation", value: state.formation, inline: true },
      { name: "Goal scorers", value: (result.scorers || "Not recorded").slice(0, 1024) },
      { name: "Assists", value: (result.assists || "Not recorded").slice(0, 1024) },
      { name: "Man of the Match", value: (result.motm || "Not recorded").slice(0, 1024) },
      { name: "Friendly channel", value: `[Open channel](https://discord.com/channels/${state.guildId}/${state.channelId})` }
    )
    .setFooter({ text: "erts United · Official Friendly Report" })
    .setTimestamp();

  const resultsChannel = await client.channels.fetch(RESULTS_CHANNEL_ID);
  if (!resultsChannel?.isTextBased()) {
    await interaction.reply({ content: "Results channel not found. Check RESULTS_CHANNEL_ID.", ephemeral: true });
    return;
  }

  if (result.reportMessageId) {
    const existing = await resultsChannel.messages.fetch(result.reportMessageId).catch(() => null);
    if (existing) await existing.edit({ embeds: [report] });
    else {
      const posted = await resultsChannel.send({ embeds: [report] });
      result.reportMessageId = posted.id;
    }
  } else {
    const posted = await resultsChannel.send({ embeds: [report] });
    result.reportMessageId = posted.id;
  }

  await applyMatchOutcome(state);
  await pushHistory({
    id: result.historyId || state.messageId,
    at: Date.now(),
    opponent: result.opponent || "Opponent",
    home: result.home,
    away: result.away,
    outcome,
    formation: state.formation,
    scorers: result.scorers || "Not recorded",
    assists: result.assists || "Not recorded",
    motm: result.motm || "Not recorded",
    channelId: state.channelId,
  });
  result.historyId = result.historyId || state.messageId;
  await saveFriendlySessions();
  await updateResultsPanel(state);
  await interaction.reply({ content: `✅ Match report posted in <#${RESULTS_CHANNEL_ID}>.`, ephemeral: true });
}

async function sendFriendlyLink(guild, reply, state, suppliedLink) {
  const robloxLink = suppliedLink || DEFAULT_ROBLOX_LINK;
  if (!robloxLink || !isValidRobloxLink(robloxLink)) {
    await reply("Send a valid Roblox link with /friendly-link, or set FRIENDLY_GAME_LINK.");
    return;
  }
  if (!lineupIsComplete(state)) {
    await reply("Fill all seven starting positions before sending the link.");
    return;
  }

  state.linkSent = true;
  state.robloxLink = robloxLink;
  const roster = getRosterIds(state);
  const channelUrl = `https://discord.com/channels/${state.guildId}/${state.channelId}`;

  const results = await processInBatches(roster, 8, async (userId) => {
    const member = await guild.members.fetch(userId);
    const days = getInactiveDays(userId, member.joinedTimestamp);
    const last = friendlyActivity[userId]?.lastFriendlyAt
      ? `Your last recorded friendly was ${days} day(s) ago.`
      : `You have no friendly recorded yet (${days} day(s) tracked).`;

    await member.send(
      `**erts United friendly is ready.**\n\n` +
      `**Roblox link:** ${robloxLink}\n` +
      `**Channel:** <#${state.channelId}>\n` +
      `${channelUrl}\n\n` +
      `**Formation:** ${state.formation}\n` +
      `${last}\n\n` +
      `Check the lineup and get ready.\nInvite: ${INVITE_LINK}`
    );
  });

  const sent = results.filter((r) => r.status === "fulfilled").length;
  const failed = results.filter((r) => r.status === "rejected").length;

  await updateFriendlyPanel(state);
  await updateResultsPanel(state);
  await reply(`Roblox link sent to **${sent}** player(s). Failed: **${failed}**.\nResults panel is now under the lineup.`);
}

function isFriendlyHoster(memberOrInteraction) {
  const member = memberOrInteraction?.member || memberOrInteraction;
  const cachedRoles = member?.roles?.cache;
  if (cachedRoles?.has) return cachedRoles.has(FRIENDLY_HOSTER_ROLE_ID);
  const rawRoles = member?.roles;
  if (Array.isArray(rawRoles)) return rawRoles.includes(FRIENDLY_HOSTER_ROLE_ID);
  if (rawRoles?.has) return rawRoles.has(FRIENDLY_HOSTER_ROLE_ID);
  return false;
}

async function fetchDisplayName(guild, userId) {
  const member = await guild.members.fetch(userId).catch(() => null);
  return (member?.displayName || member?.user?.username || userId).slice(0, 95);
}

async function applyFormation(state, formation) {
  const oldLineup = { ...state.lineup };
  const oldSubs = [...(state.substitutes || [])];
  const newLineup = createEmptyLineup(formation);
  const placed = new Set();

  for (const position of FORMATIONS[formation]) {
    if (oldLineup[position]) {
      newLineup[position] = oldLineup[position];
      placed.add(oldLineup[position]);
    }
  }

  const remaining = Object.values(oldLineup).filter((userId) => userId && !placed.has(userId));
  for (const position of FORMATIONS[formation]) {
    if (!newLineup[position] && remaining.length) {
      const userId = remaining.shift();
      newLineup[position] = userId;
      placed.add(userId);
    }
  }

  state.formation = formation;
  state.lineup = newLineup;
  state.substitutes = oldSubs.filter((entry) => !placed.has(entry.userId)).map((entry) => ({
    userId: entry.userId,
    position: FORMATIONS[formation].includes(entry.position) ? entry.position : "SUB",
  }));
  for (const userId of remaining) {
    if (!state.substitutes.some((entry) => entry.userId === userId)) state.substitutes.push({ userId, position: "SUB" });
  }
}

async function handlePositionClaim(interaction, state, positionKey) {
  await interaction.deferUpdate();
  await runFriendlyLocked(state.channelId, async () => {
    const userId = interaction.user.id;
    const targetPrimary = state.lineup[positionKey];
    const current = findPlayerInState(state, userId);

    if (targetPrimary === userId) return;

    if (current?.type === "starter") {
      const oldPosition = current.position;
      if (targetPrimary) {
        state.lineup[oldPosition] = targetPrimary;
      } else {
        state.lineup[oldPosition] = null;
      }
      state.lineup[positionKey] = userId;
      state.substitutes = state.substitutes.filter((entry) => entry.userId !== userId && entry.userId !== targetPrimary);
    } else {
      if (current?.type === "substitute" || current?.type === "needadd") removePlayerFromState(state, userId);
      if (targetPrimary) {
        state.substitutes.push({ userId, position: positionKey });
      } else {
        state.lineup[positionKey] = userId;
      }
    }

    await recordFriendlyParticipation(interaction.user, state);
    await updateFriendlyPanel(state);
  });
}

async function showHostPlayerMenu(interaction, state, action) {
  const ids = getRosterIds(state);
  if (!ids.length) {
    await interaction.reply({ content: "No players in this friendly yet.", ephemeral: true });
    return;
  }
  const options = [];
  for (const userId of ids.slice(0, 25)) {
    options.push({ label: await fetchDisplayName(interaction.guild, userId), value: userId });
  }
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`hostplayer:${state.messageId}:${action}`)
    .setPlaceholder("Choose a player")
    .addOptions(options);
  await interaction.reply({
    content: action === "remove" ? "Choose the player to remove." : "Choose the player to move.",
    components: [new ActionRowBuilder().addComponents(menu)],
    ephemeral: true,
  });
}

async function handleFriendlyInteraction(interaction) {
  if (!interaction.inGuild() || !client.guilds.cache.has(interaction.guildId)) return;

  if (interaction.isModalSubmit() && interaction.customId.startsWith("resultmodal:")) {
    const messageId = interaction.customId.split(":")[1];
    const state = getStateById(messageId);
    if (!state) return interaction.reply({ content: "That friendly is no longer active.", ephemeral: true });
    if (!isFriendlyHoster(interaction)) return interaction.reply({ content: "Only Friendly Hosters can edit results.", ephemeral: true });

    state.result.opponent = interaction.fields.getTextInputValue("opponent").trim();
    state.result.scorers = interaction.fields.getTextInputValue("scorers").trim() || "Not recorded";
    state.result.assists = interaction.fields.getTextInputValue("assists").trim() || "Not recorded";
    state.result.motm = interaction.fields.getTextInputValue("motm").trim() || "Not recorded";
    await updateResultsPanel(state);
    await interaction.reply({ content: "✅ Match details updated.", ephemeral: true });
    return;
  }

  if (!interaction.isButton() && !interaction.isStringSelectMenu()) return;

  const parts = interaction.customId.split(":");
  const kind = parts[0];
  const messageId = parts[1];
  const state = getStateById(messageId);
  if (!state) {
    await interaction.reply({ content: "This panel is no longer active.", ephemeral: true }).catch(() => {});
    return;
  }
  const host = isFriendlyHoster(interaction);

  if (kind === "pos" && interaction.isButton()) {
    const positionKey = parts[2];
    if (!FORMATIONS[state.formation].includes(positionKey)) return interaction.reply({ content: "That position is not in the current formation.", ephemeral: true });
    await handlePositionClaim(interaction, state, positionKey);
    return;
  }

  if (kind === "needadd" && interaction.isButton()) {
    addPendingRobloxRequest(interaction.user.id, state);
    try {
      await interaction.user.send("⚽ **erts United Need Add**\nReply with your Roblox username only. It will be verified and added. Expires in 10 minutes.");
      await interaction.reply({ content: "📩 Check your DMs and reply with your Roblox username.", ephemeral: true });
    } catch {
      pendingRobloxRequests.delete(interaction.user.id);
      await interaction.reply({ content: "Couldn't DM you. Enable DMs from this server and try again.", ephemeral: true });
    }
    return;
  }

  if (kind === "end" && interaction.isButton()) {
    if (!host) return interaction.reply({ content: "Only a Friendly Hoster can end this.", ephemeral: true });
    await interaction.reply({ content: "🏁 Friendly ended.", ephemeral: true });
    await endFriendlyState(state, false);
    return;
  }

  if (kind === "host" && interaction.isStringSelectMenu()) {
    if (!host) return interaction.reply({ content: "Only Friendly Hosters can use these controls.", ephemeral: true });
    const action = interaction.values[0];
    if (action === "formation") {
      const menu = new StringSelectMenuBuilder()
        .setCustomId(`hostformation:${state.messageId}`)
        .setPlaceholder("Choose a 7v7 formation")
        .addOptions(Object.entries(FORMATIONS).map(([formation, positions]) => ({
          label: formation,
          value: formation,
          description: positions.slice(1).map((key) => POSITION_LABELS[key] || key).join(" / ").slice(0, 95),
        })));
      await interaction.reply({ content: "Choose the new formation.", components: [new ActionRowBuilder().addComponents(menu)], ephemeral: true });
      return;
    }
    await showHostPlayerMenu(interaction, state, action);
    return;
  }

  if (kind === "hostformation" && interaction.isStringSelectMenu()) {
    if (!host) return interaction.reply({ content: "Only Friendly Hosters can change formations.", ephemeral: true });
    const formation = interaction.values[0];
    if (!FORMATIONS[formation]) return interaction.reply({ content: "Invalid formation.", ephemeral: true });
    await applyFormation(state, formation);
    await updateFriendlyPanel(state);
    await interaction.update({ content: `✅ Formation changed to **${formation}**.`, components: [] });
    return;
  }

  if (kind === "hostplayer" && interaction.isStringSelectMenu()) {
    if (!host) return interaction.reply({ content: "Only Friendly Hosters can manage players.", ephemeral: true });
    const action = parts[2];
    const userId = interaction.values[0];
    if (action === "remove") {
      removePlayerFromState(state, userId);
      await updateFriendlyPanel(state);
      await interaction.update({ content: `✅ <@${userId}> removed.`, components: [], allowedMentions: { parse: [] } });
      return;
    }

    const menu = new StringSelectMenuBuilder()
      .setCustomId(`hostdestination:${state.messageId}:${userId}`)
      .setPlaceholder("Choose new position")
      .addOptions([
        ...getFormationPositions(state).map((position) => ({ label: position.label, value: position.key })),
        { label: "Unassigned substitute", value: "SUB" },
      ]);
    await interaction.update({ content: `Where should <@${userId}> go?`, components: [new ActionRowBuilder().addComponents(menu)], allowedMentions: { parse: [] } });
    return;
  }

  if (kind === "hostdestination" && interaction.isStringSelectMenu()) {
    if (!host) return interaction.reply({ content: "Only Friendly Hosters can change positions.", ephemeral: true });
    const userId = parts[2];
    const destination = interaction.values[0];
    removePlayerFromState(state, userId);
    if (destination === "SUB") {
      state.substitutes.push({ userId, position: "SUB" });
    } else if (FORMATIONS[state.formation].includes(destination)) {
      const displaced = state.lineup[destination];
      if (displaced && displaced !== userId) state.substitutes.push({ userId: displaced, position: destination });
      state.lineup[destination] = userId;
    }
    await updateFriendlyPanel(state);
    await interaction.update({ content: `✅ Position updated for <@${userId}>.`, components: [], allowedMentions: { parse: [] } });
    return;
  }

  if (kind === "score" && interaction.isButton()) {
    if (!host) return interaction.reply({ content: "Only Friendly Hosters can change results.", ephemeral: true });
    const action = parts[2];
    if (action === "home") state.result.home = Math.min(99, state.result.home + 1);
    if (action === "away") state.result.away = Math.min(99, state.result.away + 1);
    if (action === "home-down") state.result.home = Math.max(0, state.result.home - 1);
    if (action === "away-down") state.result.away = Math.max(0, state.result.away - 1);
    if (action === "details") return openResultsModal(interaction, state);
    if (action === "publish") return publishFriendlyResult(state, interaction);
    await updateResultsPanel(state);
    await interaction.reply({ content: `Score: **erts United ${state.result.home} - ${state.result.away} ${state.result.opponent || "Opponent"}**`, ephemeral: true });
  }
}

client.on("interactionCreate", async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      await handleSlashCommand(interaction);
      return;
    }
    const kind = typeof interaction.customId === "string" ? interaction.customId.split(":")[0] : "";
    if (["train", "trial", "trialmanage", "trialset", "poll", "ev", "musicpick"].includes(kind)) {
      await handleClubInteraction(interaction);
      return;
    }
    await handleFriendlyInteraction(interaction);
  } catch (error) {
    console.error("Interaction error:", error);
    if (!interaction.isRepliable()) return;
    const text = "Something went wrong. Check the Render logs.";
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({ content: text, ephemeral: true }).catch(() => {});
    } else if (interaction.deferred && !interaction.replied) {
      await interaction.followUp({ content: text, ephemeral: true }).catch(() => {});
    }
  }
});

async function endFriendlyState(state, purgeChannel) {
  activeFriendlies.delete(state.channelId);
  for (const [userId, request] of pendingRobloxRequests) {
    if (request.channelId === state.channelId) pendingRobloxRequests.delete(userId);
  }
  if (state.message) {
    await state.message.edit({ content: "🏁 **This friendly has ended.**", embeds: [], components: [], allowedMentions: { parse: [] } }).catch(() => {});
  }
  if (state.resultsPanelMessage) {
    await state.resultsPanelMessage.edit({ content: "🏁 **Results locked.**", embeds: [], components: [] }).catch(() => {});
  }
  await saveFriendlySessions();
  if (purgeChannel) await purgeChannelMessages(state.channelId);
}

function isTargetGuildMessage(message) {
  return Boolean(message.guildId && client.guilds.cache.has(message.guildId));
}

function isFriendlyHosterMessage(message) {
  return Boolean(message.member?.roles?.cache?.has(FRIENDLY_HOSTER_ROLE_ID));
}

async function safeReply(message, content) {
  try {
    return await message.reply({ content, allowedMentions: { parse: [] } });
  } catch (error) {
    console.error("Reply failed:", error.message);
    return null;
  }
}

async function safeDeleteMessage(message) {
  try {
    if (message.deletable) await message.delete();
  } catch (error) {
    console.warn("Could not delete message:", error.message);
  }
}

async function sendLog(text) {
  try {
    const channel = await client.channels.fetch(LOG_CHANNEL_ID);
    if (channel?.isTextBased()) await channel.send(text);
  } catch (error) {
    console.warn("Log message failed:", error.message);
  }
}

const DEFAULT_PROFANITY = [
  "fuck", "fucking", "fucked", "motherfucker", "shit", "shitty", "bullshit",
  "bitch", "bitches", "bastard", "asshole", "dick", "dickhead", "pussy",
  "cunt", "whore", "slut", "damn", "hell", "crap",
];
const PROFANITY_WORDS = (process.env.PROFANITY_WORDS || DEFAULT_PROFANITY.join(","))
  .split(",")
  .map((word) => word.trim().toLowerCase())
  .filter(Boolean);

function containsProfanity(text) {
  const normalized = text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  return PROFANITY_WORDS.some((word) => {
    const pattern = word.split("").map((character) => `${character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}+`).join("[^a-z0-9]*");
    const regex = new RegExp(`(^|[^a-z0-9])${pattern}($|[^a-z0-9])`, "i");
    return regex.test(normalized);
  });
}

async function handleRobloxUsernameDM(message) {
  if (message.guildId || message.author.bot) return false;
  const request = pendingRobloxRequests.get(message.author.id);
  if (!request) return false;

  if (request.expiresAt <= Date.now()) {
    pendingRobloxRequests.delete(message.author.id);
    await message.reply("That Need Add request expired. Click **➕ Need Add** again in the friendly.");
    return true;
  }

  const username = message.content.trim();
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
    await message.reply("Send a Roblox username only (3–20 letters, numbers, or underscores).");
    return true;
  }

  const state = activeFriendlies.get(request.channelId);
  if (!state || state.messageId !== request.messageId) {
    pendingRobloxRequests.delete(message.author.id);
    await message.reply("That friendly is no longer active.");
    return true;
  }

  await runFriendlyLocked(state.channelId, async () => {
    let robloxUser;
    try {
      robloxUser = await verifyRobloxUsername(username);
    } catch (error) {
      console.error("Roblox verification failed:", error);
      await message.reply("Couldn't reach Roblox right now. Try again in a moment.");
      return;
    }
    if (!robloxUser) {
      await message.reply("Couldn't find that Roblox username. Check the spelling.");
      return;
    }

    const guild = await client.guilds.fetch(request.guildId);
    const member = await guild.members.fetch(message.author.id).catch(() => null);
    if (!member) {
      await message.reply("You need to be in the erts United server.");
      pendingRobloxRequests.delete(message.author.id);
      return;
    }

    removePlayerFromState(state, message.author.id);
    state.needsAdd.push({
      userId: message.author.id,
      discordName: member.displayName,
      robloxUsername: robloxUser.name,
      robloxUserId: robloxUser.id,
    });
    pendingRobloxRequests.delete(message.author.id);
    try {
      const profile = ensurePlayer(message.author);
      profile.robloxUsername = robloxUser.name;
      await players.save();
    } catch (error) {
      console.error("Could not save Roblox profile:", error);
    }
    await recordFriendlyParticipation(message.author, state);
    await updateFriendlyPanel(state);
    await message.reply(`✅ Verified **${robloxUser.name}** and added you to **Need Added**.`);
  });
  return true;
}

function getMusicData(guildId) {
  if (!musicQueues.has(guildId)) {
    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    const data = { queue: [], current: null, loop: false, skipCurrent: false, volume: 80, resource: null, player, connection: null, textChannel: null };

    player.on(AudioPlayerStatus.Idle, async () => {
      const current = musicQueues.get(guildId);
      if (!current) return;
      if (current.loop && current.current && !current.skipCurrent) {
        try { await playMusicTrack(guildId, current.current); } catch { current.current = null; await playNextTrack(guildId); }
        return;
      }
      current.skipCurrent = false;
      current.current = null;
      current.resource = null;
      await playNextTrack(guildId);
    });

    player.on("error", async () => {
      const current = musicQueues.get(guildId);
      if (!current) return;
      current.current = null;
      current.resource = null;
      await playNextTrack(guildId);
    });

    musicQueues.set(guildId, data);
  }
  return musicQueues.get(guildId);
}

async function connectToVoice(channel) {
  if (!channel?.guild) throw new Error("Voice channel not found.");
  if (![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(channel.type)) throw new Error("Not a voice channel.");
  const existing = getVoiceConnection(channel.guild.id);
  if (existing && existing.joinConfig.channelId !== channel.id) existing.destroy();
  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: channel.guild.id,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: true,
  });
  await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
  return connection;
}

async function searchTracks(query) {
  const trimmed = String(query || "").trim();
  if (!trimmed) throw new Error("Type a song name.");
  const validation = play.yt_validate(trimmed);
  if (validation === "playlist") throw new Error("Playlists are not supported. Search a song name instead.");
  if (validation === "video") {
    const info = await play.video_info(trimmed);
    return [{
      title: info.video_details?.title || "Unknown",
      url: info.video_details?.url || trimmed,
      duration: info.video_details?.durationRaw || "",
    }];
  }
  if (/^https?:\/\//i.test(trimmed)) throw new Error("Use a song name, or one YouTube video link.");
  const results = await play.search(trimmed, { limit: 5 });
  const tracks = (results || []).filter((item) => item?.url).slice(0, 5).map((item) => ({
    title: item.title || "Unknown",
    url: item.url,
    duration: item.durationRaw || "",
  }));
  if (!tracks.length) throw new Error("No match found.");
  return tracks;
}

function inBotVoice(interaction) {
  const data = musicQueues.get(interaction.guild?.id);
  const botChannelId = data?.connection?.joinConfig?.channelId;
  return Boolean(botChannelId && interaction.member?.voice?.channelId === botChannelId);
}

async function enqueueTrack(guild, voiceChannel, textChannel, track) {
  const data = getMusicData(guild.id);
  if (!data.connection || data.connection.state.status === VoiceConnectionStatus.Destroyed || data.connection.joinConfig.channelId !== voiceChannel.id) {
    data.connection = await connectToVoice(voiceChannel);
    data.connection.subscribe(data.player);
  }
  data.textChannel = textChannel;
  const wasPlaying = Boolean(data.current);
  data.queue.push(track);
  if (!wasPlaying) await playNextTrack(guild.id);
  return wasPlaying ? "queued" : "started";
}

async function playMusicTrack(guildId, track) {
  const data = getMusicData(guildId);
  if (!data.connection) throw new Error("Not connected to voice.");
  const stream = await play.stream(track.url, { quality: 2, discordPlayerCompatibility: true });
  const resource = createAudioResource(stream.stream, { inputType: stream.type, inlineVolume: true });
  const level = Math.min(100, Math.max(1, data.volume || 80)) / 100;
  resource.volume?.setVolume(level);
  data.resource = resource;
  data.current = track;
  data.player.play(resource);
  data.connection.subscribe(data.player);
}

async function playNextTrack(guildId) {
  const data = musicQueues.get(guildId);
  if (!data) return;
  const track = data.queue.shift();
  if (!track) { data.current = null; data.resource = null; return; }
  try {
    await playMusicTrack(guildId, track);
    const length = track.duration ? ` (${track.duration})` : "";
    if (data.textChannel) await data.textChannel.send(`▶️ Now playing: **${track.title}**${length}`);
  } catch {
    data.current = null;
    data.resource = null;
    if (data.textChannel) await data.textChannel.send("⚠️ Couldn't stream that track.").catch(() => {});
    await playNextTrack(guildId);
  }
}

async function purgeChannelMessages(channelId) {
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased() || typeof channel.bulkDelete !== "function") return;
  const fourteenDays = 14 * DAY_MS;
  let batches = 0;
  while (batches < 50) {
    batches++;
    const messages = await channel.messages.fetch({ limit: 100 }).catch(() => null);
    if (!messages?.size) break;
    const recent = messages.filter((m) => m.deletable && Date.now() - m.createdTimestamp < fourteenDays);
    const old = messages.filter((m) => m.deletable && Date.now() - m.createdTimestamp >= fourteenDays);
    let deleted = false;
    if (recent.size) {
      try { await channel.bulkDelete(recent, true); deleted = true; } catch {
        for (const m of recent.values()) { await m.delete().then(() => { deleted = true; }).catch(() => {}); await delay(120); }
      }
    }
    for (const m of old.values()) { await m.delete().then(() => { deleted = true; }).catch(() => {}); await delay(150); }
    if (!deleted || messages.size < 100) break;
  }
}

client.on("messageCreate", async (message) => {
  try {
    if (message.author.bot) return;
    if (!message.guildId) {
      await handleRobloxUsernameDM(message);
      return;
    }
    if (!isTargetGuildMessage(message)) return;
    if (containsProfanity(message.content)) {
      await safeDeleteMessage(message);
      const warning = await message.channel.send({
        content: `<@${message.author.id}> keep the chat respectful.`,
        allowedMentions: { users: [message.author.id] },
      }).catch(() => null);
      if (warning) setTimeout(() => warning.delete().catch(() => {}), 5000).unref();
    }
  } catch (error) {
    console.error("Message handler error:", error);
  }
});

// ============================================================
// CLUB PROFILES, STATS, TRAINING, TRIALS, EVENTS, POLLS
// ============================================================

const PLAYERS_FILE = process.env.PLAYERS_FILE || "./data/players.json";
const STATS_FILE = process.env.STATS_FILE || "./data/stats.json";
const EVENTS_FILE = process.env.EVENTS_FILE || "./data/events.json";
const HISTORY_FILE = process.env.HISTORY_FILE || "./data/match-history.json";
const POLLS_FILE = process.env.POLLS_FILE || "./data/polls.json";
const TRAININGS_FILE = process.env.TRAININGS_FILE || "./data/trainings.json";
const TRIALS_FILE = process.env.TRIALS_FILE || "./data/trials.json";

const PROFILE_POSITIONS = ["GK", "LB", "CB", "RB", "LM", "CM", "RM", "LW", "RW", "CDM", "CAM", "ST"];
const TRIAL_LABELS = { pending: "Pending", accepted: "Accepted", reserve: "Reserve", declined: "Not selected" };

const activeTrainings = new Map();
const activeTrials = new Map();
const pendingMusicPicks = new Map();

function createJsonStore(file, fallback) {
  let data = fallback();
  let queue = Promise.resolve();
  const expectArray = Array.isArray(data);
  return {
    get data() { return data; },
    set data(value) { data = value; },
    async load() {
      try {
        const parsed = JSON.parse(await readFile(file, "utf8"));
        const ok = expectArray ? Array.isArray(parsed) : Boolean(parsed) && typeof parsed === "object" && !Array.isArray(parsed);
        if (ok) data = parsed;
      } catch (error) {
        if (error?.code !== "ENOENT") console.error(`Could not load ${file}:`, error);
      }
    },
    save() {
      queue = queue.then(async () => {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify(data, null, 2), "utf8");
      }).catch((error) => console.error(`Could not save ${file}:`, error));
      return queue;
    },
  };
}

const players = createJsonStore(PLAYERS_FILE, () => ({}));
const clubStats = createJsonStore(STATS_FILE, () => ({}));
const eventsStore = createJsonStore(EVENTS_FILE, () => []);
const historyStore = createJsonStore(HISTORY_FILE, () => []);
const pollsStore = createJsonStore(POLLS_FILE, () => ({}));

let trainingsWriteQueue = Promise.resolve();
let trialsWriteQueue = Promise.resolve();

function clip(value, max = 1024) {
  const text = String(value ?? "").trim();
  const safe = text || "None";
  return safe.length <= max ? safe : `${safe.slice(0, max - 3)}...`;
}

function cleanLabel(value, max = 80) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return (text || "Option").slice(0, max);
}

function formatMentions(ids, max = 15) {
  if (!ids?.length) return "None";
  const lines = ids.slice(0, max).map((id) => `• <@${id}>`);
  if (ids.length > max) lines.push(`• +${ids.length - max} more`);
  return clip(lines.join("\n"));
}

function ensurePlayer(user) {
  const current = players.data[user.id] || {
    userId: user.id,
    username: user.tag || user.username || user.id,
    preferredPositions: [],
    bio: "",
    robloxUsername: "",
    jersey: null,
  };
  current.username = user.tag || user.username || current.username;
  players.data[user.id] = current;
  return current;
}

function ensureStat(userId, username) {
  if (!clubStats.data[userId]) {
    clubStats.data[userId] = {
      userId,
      username: username || userId,
      appearances: 0,
      goals: 0,
      assists: 0,
      motm: 0,
      wins: 0,
      draws: 0,
      losses: 0,
      trainings: 0,
      trials: 0,
      keys: [],
      outcomes: {},
    };
  }
  if (username) clubStats.data[userId].username = username;
  return clubStats.data[userId];
}

async function bumpStat(userId, username, field, amount = 1, uniqueKey = null) {
  const record = ensureStat(userId, username);
  record.keys ||= [];
  if (uniqueKey) {
    if (record.keys.includes(uniqueKey)) return false;
    record.keys.push(uniqueKey);
    if (record.keys.length > 800) record.keys = record.keys.slice(-800);
  }
  record[field] = Math.max(0, (record[field] || 0) + amount);
  await clubStats.save();
  return true;
}

async function addStat(userId, username, field, amount) {
  const record = ensureStat(userId, username);
  record[field] = Math.max(0, (record[field] || 0) + amount);
  await clubStats.save();
  return record[field];
}

async function syncAppearanceFloor() {
  let changed = false;
  for (const record of Object.values(friendlyActivity)) {
    if (!record?.userId || !(record.friendlyCount > 0)) continue;
    const stat = ensureStat(record.userId, record.username);
    if ((stat.appearances || 0) < record.friendlyCount) {
      stat.appearances = record.friendlyCount;
      changed = true;
    }
  }
  if (changed) await clubStats.save();
}

function appendNote(current, bit) {
  if (!current || current === "Not recorded") return bit.slice(0, 900);
  return `${current}, ${bit}`.slice(0, 900);
}

async function noteFriendlyStat(state, kind, name, amount) {
  if (!state?.result) return;
  const bit = amount > 1 ? `${name} (${amount})` : name;
  if (kind === "goal") state.result.scorers = appendNote(state.result.scorers, bit);
  if (kind === "assist") state.result.assists = appendNote(state.result.assists, bit);
  if (kind === "motm") state.result.motm = name.slice(0, 100);
  if (state.linkSent) await updateResultsPanel(state);
  else await saveFriendlySessions();
}

async function applyMatchOutcome(state) {
  const result = state.result;
  const outcome = result.home > result.away ? "WIN" : result.home < result.away ? "LOSS" : "DRAW";
  const field = outcome === "WIN" ? "wins" : outcome === "LOSS" ? "losses" : "draws";
  for (const userId of getRosterIds(state)) {
    const record = ensureStat(userId, friendlyActivity[userId]?.username || userId);
    record.outcomes ||= {};
    const previous = record.outcomes[state.messageId];
    if (previous === outcome) continue;
    if (previous === "WIN") record.wins = Math.max(0, (record.wins || 0) - 1);
    if (previous === "LOSS") record.losses = Math.max(0, (record.losses || 0) - 1);
    if (previous === "DRAW") record.draws = Math.max(0, (record.draws || 0) - 1);
    record[field] = (record[field] || 0) + 1;
    record.outcomes[state.messageId] = outcome;
    const keys = Object.keys(record.outcomes);
    if (keys.length > 400) {
      for (const key of keys.slice(0, keys.length - 400)) delete record.outcomes[key];
    }
  }
  await clubStats.save();
  return outcome;
}

async function pushHistory(entry) {
  const list = historyStore.data;
  const index = list.findIndex((item) => item.id === entry.id);
  if (index >= 0) list[index] = { ...list[index], ...entry, at: list[index].at || entry.at };
  else list.unshift(entry);
  if (list.length > 80) list.length = 80;
  await historyStore.save();
}

function parsePositions(input) {
  const unique = [...new Set(String(input || "").split(/[,/|]+/).map((part) => part.trim().toUpperCase()).filter(Boolean))];
  if (!unique.length || unique.length > 3) return { error: "Pick 1 to 3 positions. Example: ST, CAM, LW" };
  if (unique.some((position) => !PROFILE_POSITIONS.includes(position))) {
    return { error: `Use only: ${PROFILE_POSITIONS.join(", ")}` };
  }
  return { positions: unique };
}

function parseEventTime(input) {
  const trimmed = String(input || "").trim();
  if (/^\d{10}$/.test(trimmed)) return Number(trimmed) * 1000;
  if (/^\d{13}$/.test(trimmed)) return Number(trimmed);
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/);
  if (!match) return null;
  const when = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4] || 18), Number(match[5] || 0));
  return Number.isNaN(when) ? null : when;
}

function upcomingEvents() {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  return eventsStore.data
    .filter((event) => !event.cancelled && event.when >= cutoff)
    .sort((a, b) => a.when - b.when);
}

function eventCounts(event) {
  const counts = { yes: [], no: [], maybe: [] };
  for (const [userId, choice] of Object.entries(event.rsvps || {})) {
    if (counts[choice]) counts[choice].push(userId);
  }
  return counts;
}

function buildPlayerEmbed(title, userId, joinedTimestamp = null) {
  const profile = players.data[userId] || {};
  const stat = clubStats.data[userId] || {};
  const activity = friendlyActivity[userId];
  const days = getInactiveDays(userId, joinedTimestamp);
  const embed = new EmbedBuilder()
    .setColor(0x263b70)
    .setTitle(clip(title, 250))
    .addFields(
      { name: "Positions", value: clip((profile.preferredPositions || []).join(", ") || "Not set", 200), inline: true },
      { name: "Jersey", value: profile.jersey === 0 || profile.jersey ? String(profile.jersey) : "Not set", inline: true },
      { name: "Roblox", value: clip(profile.robloxUsername || "Not set", 100), inline: true },
      { name: "Bio", value: clip(profile.bio || "No bio yet.", 1024) },
      { name: "Appearances", value: String(stat.appearances || 0), inline: true },
      { name: "Goals", value: String(stat.goals || 0), inline: true },
      { name: "Assists", value: String(stat.assists || 0), inline: true },
      { name: "MOTM", value: String(stat.motm || 0), inline: true },
      { name: "Record", value: `${stat.wins || 0}W ${stat.draws || 0}D ${stat.losses || 0}L`, inline: true },
      { name: "Trainings", value: String(stat.trainings || 0), inline: true },
      { name: "Trials", value: String(stat.trials || 0), inline: true },
      { name: "Friendlies", value: String(activity?.friendlyCount || 0), inline: true },
      { name: "Last friendly", value: formatRelative(activity?.lastFriendlyAt), inline: true },
      { name: "Days since", value: String(days), inline: true },
    )
    .setFooter({ text: "Training and trials do not replace the 14-day friendly." });
  if (activity?.absenceUntil && activity.absenceUntil > Date.now()) {
    embed.addFields({ name: "Away", value: `Until ${formatRelative(activity.absenceUntil)}` });
  }
  return embed;
}

function helpEmbeds() {
  const everyone = [
    ["help", "Show this list"],
    ["card", "Your profile, stats, and activity"],
    ["profile view", "View a player card"],
    ["profile positions", "Set up to 3 positions, like ST, CAM, LW"],
    ["profile bio / roblox / jersey", "Update your card"],
    ["stats view", "Goals, assists, MOTM, and record"],
    ["leaderboard", "Club rankings"],
    ["compare", "Compare two players"],
    ["depth", "Who prefers each position"],
    ["history", "Recent results"],
    ["formations", "All 7v7 formations"],
    ["open", "Open spots in this channel"],
    ["lineup", "Current friendly lineup"],
    ["absence", "Pause inactivity reminders"],
    ["event list / event rsvp", "See events and answer yes, no, or maybe"],
    ["rules / invite / ping", "Club info and bot status"],
  ].map(([command, description]) => `**/${command}** — ${description}`).join("\n");
  const host = [
    ["friendly / friendly-link / friendly-end", "Run a 7v7 friendly"],
    ["training / training-link / training-end", "Run a training signup"],
    ["trial / trial-link / trial-end", "Run trials and set statuses"],
    ["result", "Score buttons, or post a quick result"],
    ["stats goal / assist / motm / undo", "Record match stats"],
    ["event add / event cancel", "Schedule or cancel an event"],
    ["poll", "Post a poll"],
    ["announce / dm-role / dm-all", "Message the club"],
    ["activity scan / list / test", "Friendly reminders"],
  ].map(([command, description]) => `**/${command}** — ${description}`).join("\n");
  const music = [
    ["play", "Search any song name. A YouTube link is optional"],
    ["play choose:True", "Pick from the top matches"],
    ["pause / resume / skip / stop", "Control playback"],
    ["loop / volume / np", "Repeat, volume, and now playing"],
    ["queue / shuffle / remove / clear", "Manage the queue"],
    ["join-vc", "Join the club voice channel"],
  ].map(([command, description]) => `**/${command}** — ${description}`).join("\n");
  return [
    new EmbedBuilder().setColor(0x263b70).setTitle("erts United commands").setDescription(clip(everyone, 4096)),
    new EmbedBuilder().setColor(0x1f8b4c).setTitle("Friendly Hoster commands").setDescription(clip(host, 4096)),
    new EmbedBuilder().setColor(0x8e44ad).setTitle("Music").setDescription(clip(music, 4096)).setFooter({ text: "Song search works with a name. You do not need a link." }),
  ];
}

function rulesText() {
  return [
    "**erts United club rules**",
    "1. Be respectful in chat, voice, and DMs.",
    "2. Play at least one friendly every 14 days, or use /absence if you are away.",
    "3. If you claim a spot, show up. Tell a Friendly Hoster if you have to leave.",
    "4. Use the position buttons. Do not spam the lineup.",
    "5. Press Need Add and reply with your Roblox username when you need an in-game invite.",
    "6. Training and trials are extra. They do not replace a friendly.",
    "7. Only Friendly Hosters start sessions, post results, and make announcements.",
    "8. Listen to the host during friendlies, training, and trials.",
  ].join("\n");
}

function saveTrainings() {
  trainingsWriteQueue = trainingsWriteQueue.then(async () => {
    await mkdir(path.dirname(TRAININGS_FILE), { recursive: true });
    const data = [...activeTrainings.values()].map(serializeTraining);
    await writeFile(TRAININGS_FILE, JSON.stringify(data, null, 2), "utf8");
  }).catch((error) => console.error("Could not save trainings:", error));
  return trainingsWriteQueue;
}

function saveTrials() {
  trialsWriteQueue = trialsWriteQueue.then(async () => {
    await mkdir(path.dirname(TRIALS_FILE), { recursive: true });
    const data = [...activeTrials.values()].map(serializeTrial);
    await writeFile(TRIALS_FILE, JSON.stringify(data, null, 2), "utf8");
  }).catch((error) => console.error("Could not save trials:", error));
  return trialsWriteQueue;
}

function serializeTraining(state) {
  return {
    channelId: state.channelId,
    messageId: state.messageId,
    guildId: state.guildId,
    hostId: state.hostId,
    createdAt: state.createdAt,
    players: state.players || [],
    linkSent: Boolean(state.linkSent),
    robloxLink: state.robloxLink || null,
  };
}

function serializeTrial(state) {
  return {
    channelId: state.channelId,
    messageId: state.messageId,
    guildId: state.guildId,
    hostId: state.hostId,
    createdAt: state.createdAt,
    applicants: state.applicants || [],
    linkSent: Boolean(state.linkSent),
    robloxLink: state.robloxLink || null,
  };
}

function findTraining(messageId) {
  return [...activeTrainings.values()].find((state) => state.messageId === messageId) || null;
}

function findTrial(messageId) {
  return [...activeTrials.values()].find((state) => state.messageId === messageId) || null;
}

function buildTrainingEmbed(state) {
  return new EmbedBuilder()
    .setColor(0x1f8b4c)
    .setTitle("erts United Training")
    .setDescription(clip(
      `**Host:** <@${state.hostId}>\n` +
      `**Signed up:** ${state.players.length}\n\n` +
      formatMentions(state.players, 30).replace(/^None$/, "Nobody yet. Press **Join**.") +
      `\n\nTraining does not replace your 14-day friendly.` +
      (state.linkSent ? "\n\nRoblox link has been sent." : ""),
      4096,
    ))
    .setFooter({ text: "Join, then wait for the host to send the link." });
}

function buildTrainingComponents(state) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`train:join:${state.messageId}`).setLabel("Join").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`train:leave:${state.messageId}`).setLabel("Leave").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`train:end:${state.messageId}`).setLabel("End training").setStyle(ButtonStyle.Danger),
    ),
  ];
}

async function updateTrainingPanel(state) {
  if (!state.message) {
    const channel = await client.channels.fetch(state.channelId);
    if (!channel?.isTextBased()) throw new Error("Training channel unavailable.");
    state.message = await channel.messages.fetch(state.messageId);
  }
  await state.message.edit({
    embeds: [buildTrainingEmbed(state)],
    components: buildTrainingComponents(state),
    allowedMentions: { parse: [] },
  });
  await saveTrainings();
}

async function endTrainingState(state) {
  activeTrainings.delete(state.channelId);
  if (state.message) {
    await state.message.edit({ content: "Training ended.", embeds: [], components: [], allowedMentions: { parse: [] } }).catch(() => {});
  }
  await saveTrainings();
}

async function sendTrainingMessage(channel, hostId) {
  const state = {
    channelId: channel.id,
    messageId: null,
    guildId: channel.guild.id,
    hostId,
    createdAt: Date.now(),
    players: [],
    linkSent: false,
    robloxLink: null,
    message: null,
  };
  const message = await channel.send({
    content: `@here <@&${FRIENDLY_HOSTER_ROLE_ID}>`,
    embeds: [buildTrainingEmbed(state)],
    components: [],
    allowedMentions: { parse: ["everyone"], roles: [FRIENDLY_HOSTER_ROLE_ID] },
  });
  state.messageId = message.id;
  state.message = message;
  activeTrainings.set(channel.id, state);
  await updateTrainingPanel(state);
  return state;
}

function buildTrialEmbed(state) {
  const groups = ["pending", "accepted", "reserve", "declined"].map((status) => {
    const ids = state.applicants.filter((applicant) => applicant.status === status).map((applicant) => applicant.userId);
    return `**${TRIAL_LABELS[status]} (${ids.length})**\n${formatMentions(ids, 10)}`;
  });
  return new EmbedBuilder()
    .setColor(0xf1c40f)
    .setTitle("erts United Trials")
    .setDescription(clip(
      `**Host:** <@${state.hostId}>\n` +
      `**Applicants:** ${state.applicants.length}\n\n` +
      groups.join("\n\n") +
      `\n\nTrials do not replace your 14-day friendly.` +
      (state.linkSent ? "\n\nRoblox link has been sent." : ""),
      4096,
    ))
    .setFooter({ text: "Hosters use the menu to set Accepted, Reserve, or Not selected." });
}

function buildTrialComponents(state) {
  const rows = [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`trial:join:${state.messageId}`).setLabel("Apply").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`trial:leave:${state.messageId}`).setLabel("Withdraw").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`trial:end:${state.messageId}`).setLabel("End trial").setStyle(ButtonStyle.Danger),
    ),
  ];
  const options = state.applicants.slice(-25).map((applicant) => ({
    label: cleanLabel(applicant.name || "Player", 90),
    description: TRIAL_LABELS[applicant.status] || "Pending",
    value: applicant.userId,
  }));
  if (options.length) {
    rows.push(new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(`trialmanage:${state.messageId}`)
        .setPlaceholder("Hoster: review an applicant")
        .addOptions(options),
    ));
  }
  return rows;
}

async function updateTrialPanel(state) {
  if (!state.message) {
    const channel = await client.channels.fetch(state.channelId);
    if (!channel?.isTextBased()) throw new Error("Trial channel unavailable.");
    state.message = await channel.messages.fetch(state.messageId);
  }
  await state.message.edit({
    embeds: [buildTrialEmbed(state)],
    components: buildTrialComponents(state),
    allowedMentions: { parse: [] },
  });
  await saveTrials();
}

async function endTrialState(state) {
  activeTrials.delete(state.channelId);
  if (state.message) {
    await state.message.edit({ content: "Trials ended.", embeds: [], components: [], allowedMentions: { parse: [] } }).catch(() => {});
  }
  await saveTrials();
}

async function sendTrialMessage(channel, hostId) {
  const state = {
    channelId: channel.id,
    messageId: null,
    guildId: channel.guild.id,
    hostId,
    createdAt: Date.now(),
    applicants: [],
    linkSent: false,
    robloxLink: null,
    message: null,
  };
  const message = await channel.send({
    content: `@here <@&${FRIENDLY_HOSTER_ROLE_ID}>`,
    embeds: [buildTrialEmbed(state)],
    components: [],
    allowedMentions: { parse: ["everyone"], roles: [FRIENDLY_HOSTER_ROLE_ID] },
  });
  state.messageId = message.id;
  state.message = message;
  activeTrials.set(channel.id, state);
  await updateTrialPanel(state);
  return state;
}

async function loadTrainings() {
  let saved = [];
  try {
    saved = JSON.parse(await readFile(TRAININGS_FILE, "utf8"));
    if (!Array.isArray(saved)) saved = [];
  } catch (error) {
    if (error?.code !== "ENOENT") console.error("Could not load trainings:", error);
  }
  let restored = 0;
  for (const data of saved) {
    try {
      const channel = await client.channels.fetch(data.channelId);
      if (!channel?.isTextBased()) continue;
      const message = await channel.messages.fetch(data.messageId);
      const state = { ...data, players: data.players || [], message };
      activeTrainings.set(state.channelId, state);
      await updateTrainingPanel(state);
      restored += 1;
    } catch (error) {
      activeTrainings.delete(data.channelId);
      console.warn(`Could not restore training ${data.messageId}:`, error.message);
    }
  }
  await saveTrainings();
  console.log(`Training sessions restored: ${restored}`);
}

async function loadTrials() {
  let saved = [];
  try {
    saved = JSON.parse(await readFile(TRIALS_FILE, "utf8"));
    if (!Array.isArray(saved)) saved = [];
  } catch (error) {
    if (error?.code !== "ENOENT") console.error("Could not load trials:", error);
  }
  let restored = 0;
  for (const data of saved) {
    try {
      const channel = await client.channels.fetch(data.channelId);
      if (!channel?.isTextBased()) continue;
      const message = await channel.messages.fetch(data.messageId);
      const state = { ...data, applicants: data.applicants || [], message };
      activeTrials.set(state.channelId, state);
      await updateTrialPanel(state);
      restored += 1;
    } catch (error) {
      activeTrials.delete(data.channelId);
      console.warn(`Could not restore trial ${data.messageId}:`, error.message);
    }
  }
  await saveTrials();
  console.log(`Trials restored: ${restored}`);
}

async function loadClubData() {
  await players.load();
  await clubStats.load();
  await eventsStore.load();
  await historyStore.load();
  await pollsStore.load();
  await loadTrainings();
  await loadTrials();
  await syncAppearanceFloor();
  console.log(`Player profiles loaded: ${Object.keys(players.data).length}`);
  console.log(`Stat records loaded: ${Object.keys(clubStats.data).length}`);
  console.log(`Events loaded: ${eventsStore.data.length}`);
  console.log(`Match history loaded: ${historyStore.data.length}`);
}

async function closeLoosePanels(channelId) {
  activeTrainings.delete(channelId);
  activeTrials.delete(channelId);
  let pollsChanged = false;
  for (const [id, poll] of Object.entries(pollsStore.data)) {
    if (poll?.channelId === channelId) {
      delete pollsStore.data[id];
      pollsChanged = true;
    }
  }
  await saveTrainings();
  await saveTrials();
  if (pollsChanged) await pollsStore.save();
}

async function dmUser(userId, text) {
  try {
    const user = await client.users.fetch(userId);
    await user.send(text);
    return true;
  } catch {
    return false;
  }
}

async function sendSessionLink(guild, userIds, robloxLink, channelId, heading, extraLine) {
  const channelUrl = `https://discord.com/channels/${guild.id}/${channelId}`;
  return processInBatches(userIds, 8, async (userId) => {
    const member = await guild.members.fetch(userId);
    await member.send(
      `**${heading}**\n\n` +
      `**Roblox link:** ${robloxLink}\n` +
      `**Channel:** <#${channelId}>\n` +
      `${channelUrl}\n\n` +
      `${extraLine ? `${extraLine}\n\n` : ""}` +
      `Invite: ${INVITE_LINK}`,
    );
  });
}

function buildEventEmbed(event) {
  const counts = eventCounts(event);
  return new EmbedBuilder()
    .setColor(event.cancelled ? 0x95a5a6 : 0x263b70)
    .setTitle(clip(`${event.cancelled ? "Cancelled: " : ""}${event.title}`, 250))
    .addFields(
      { name: "When", value: `<t:${Math.floor(event.when / 1000)}:F>`, inline: true },
      { name: "Type", value: clip(event.type || "Other", 50), inline: true },
      { name: "Id", value: event.id, inline: true },
      { name: "Notes", value: clip(event.notes || "No notes") },
      { name: `Yes (${counts.yes.length})`, value: formatMentions(counts.yes, 12), inline: true },
      { name: `Maybe (${counts.maybe.length})`, value: formatMentions(counts.maybe, 12), inline: true },
      { name: `No (${counts.no.length})`, value: formatMentions(counts.no, 12), inline: true },
    )
    .setFooter({ text: "Use the buttons or /event rsvp. The time shows in your own timezone." });
}

function buildEventComponents(event) {
  if (event.cancelled) return [];
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`ev:yes:${event.id}`).setLabel("Yes").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`ev:maybe:${event.id}`).setLabel("Maybe").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`ev:no:${event.id}`).setLabel("No").setStyle(ButtonStyle.Secondary),
    ),
  ];
}

function buildPollEmbed(poll) {
  const counts = poll.options.map(() => 0);
  for (const index of Object.values(poll.votes || {})) {
    if (counts[index] !== undefined) counts[index] += 1;
  }
  const lines = poll.options.map((option, index) => `**${index + 1}.** ${option} — **${counts[index]}**`);
  return new EmbedBuilder()
    .setColor(poll.closed ? 0x95a5a6 : 0x8e44ad)
    .setTitle(clip(poll.question, 250))
    .setDescription(clip(lines.join("\n"), 4096))
    .setFooter({ text: `${Object.keys(poll.votes || {}).length} vote(s) · ${poll.closed ? "Closed" : "Open"}` });
}

function buildPollComponents(poll) {
  const buttons = poll.options.map((option, index) => new ButtonBuilder()
    .setCustomId(`poll:vote:${poll.messageId}:${index}`)
    .setLabel(cleanLabel(option, 80))
    .setStyle(ButtonStyle.Primary)
    .setDisabled(Boolean(poll.closed)));
  buttons.push(new ButtonBuilder()
    .setCustomId(`poll:close:${poll.messageId}`)
    .setLabel(poll.closed ? "Closed" : "Close poll")
    .setStyle(ButtonStyle.Secondary)
    .setDisabled(Boolean(poll.closed)));
  const rows = [];
  for (let i = 0; i < buttons.length; i += 5) {
    const row = new ActionRowBuilder();
    for (const button of buttons.slice(i, i + 5)) row.addComponents(button);
    rows.push(row);
  }
  return rows;
}

async function editEventMessage(event) {
  if (!event.channelId || !event.messageId) return;
  const channel = await client.channels.fetch(event.channelId).catch(() => null);
  const message = await channel?.messages?.fetch(event.messageId).catch(() => null);
  if (message) {
    await message.edit({
      embeds: [buildEventEmbed(event)],
      components: buildEventComponents(event),
      allowedMentions: { parse: [] },
    }).catch(() => {});
  }
}

async function handleMusicPick(interaction) {
  const pending = pendingMusicPicks.get(interaction.user.id);
  if (!pending || pending.expiresAt <= Date.now()) {
    pendingMusicPicks.delete(interaction.user.id);
    await interaction.reply({ content: "That search expired. Use /play again.", ephemeral: true });
    return;
  }
  if (interaction.member?.voice?.channelId !== pending.voiceChannelId) {
    await interaction.reply({ content: "Rejoin the voice channel and use /play again.", ephemeral: true });
    return;
  }
  const track = pending.tracks[Number(interaction.values?.[0])];
  if (!track?.url) {
    await interaction.reply({ content: "That choice is no longer available.", ephemeral: true });
    return;
  }
  pendingMusicPicks.delete(interaction.user.id);
  await interaction.deferUpdate();
  try {
    const voiceChannel = await client.channels.fetch(pending.voiceChannelId);
    const textChannel = await client.channels.fetch(pending.textChannelId);
    const mode = await enqueueTrack(interaction.guild, voiceChannel, textChannel, track);
    const extra = track.duration ? ` (${track.duration})` : "";
    await interaction.editReply({
      content: mode === "started" ? `Playing **${track.title}**${extra}.` : `Added **${track.title}**${extra} to the queue.`,
      components: [],
    });
  } catch (error) {
    console.error("Music pick failed:", error);
    await interaction.editReply({ content: "Couldn't queue that song. Try /play again.", components: [] }).catch(() => {});
  }
}

async function handleTrainingInteraction(interaction, parts) {
  const action = parts[1];
  const state = findTraining(parts[2]);
  if (!state) {
    await interaction.reply({ content: "This training is no longer active.", ephemeral: true });
    return;
  }
  if (!state.message) state.message = interaction.message;
  if (action === "end") {
    if (!isFriendlyHoster(interaction)) {
      await interaction.reply({ content: "Only a Friendly Hoster can end training.", ephemeral: true });
      return;
    }
    await interaction.deferUpdate();
    await endTrainingState(state);
    return;
  }
  if (action !== "join" && action !== "leave") {
    await interaction.reply({ content: "That training button is not available.", ephemeral: true });
    return;
  }
  await interaction.deferUpdate();
  let notice = "";
  await runFriendlyLocked(`train:${state.channelId}`, async () => {
    const userId = interaction.user.id;
    if (action === "join") {
      if (state.players.includes(userId)) notice = "You're already signed up.";
      else if (state.players.length >= 60) notice = "This training is full.";
      else {
        state.players.push(userId);
        await bumpStat(userId, interaction.user.tag, "trainings", 1, `tr:${state.messageId}`);
        notice = "You're signed up for training.";
      }
    } else if (state.players.includes(userId)) {
      state.players = state.players.filter((id) => id !== userId);
      notice = "You left the training.";
    } else notice = "You were not signed up.";
    await updateTrainingPanel(state);
  });
  if (notice) await interaction.followUp({ content: notice, ephemeral: true }).catch(() => {});
}

async function handleTrialInteraction(interaction, parts) {
  const kind = parts[0];
  if (kind === "trialmanage") {
    if (!isFriendlyHoster(interaction)) {
      await interaction.reply({ content: "Only a Friendly Hoster can review trials.", ephemeral: true });
      return;
    }
    const state = findTrial(parts[1]);
    const userId = interaction.values?.[0];
    if (!state || !userId) {
      await interaction.reply({ content: "This trial is no longer active.", ephemeral: true });
      return;
    }
    const menu = new StringSelectMenuBuilder()
      .setCustomId(`trialset:${state.messageId}:${userId}`)
      .setPlaceholder("Set trial status")
      .addOptions(
        { label: "Accepted", value: "accepted" },
        { label: "Reserve", value: "reserve" },
        { label: "Not selected", value: "declined" },
        { label: "Pending", value: "pending" },
      );
    await interaction.reply({
      content: `Status for <@${userId}>`,
      components: [new ActionRowBuilder().addComponents(menu)],
      ephemeral: true,
      allowedMentions: { parse: [] },
    });
    return;
  }

  if (kind === "trialset") {
    if (!isFriendlyHoster(interaction)) {
      await interaction.reply({ content: "Only a Friendly Hoster can review trials.", ephemeral: true });
      return;
    }
    const state = findTrial(parts[1]);
    const userId = parts[2];
    const status = interaction.values?.[0];
    if (!state || !TRIAL_LABELS[status]) {
      await interaction.reply({ content: "This trial is no longer active.", ephemeral: true });
      return;
    }
    const applicant = state.applicants.find((entry) => entry.userId === userId);
    if (!applicant) {
      await interaction.reply({ content: "That player is no longer in the trial.", ephemeral: true });
      return;
    }
    await interaction.deferUpdate();
    applicant.status = status;
    if (!state.message) {
      const channel = await client.channels.fetch(state.channelId).catch(() => null);
      state.message = await channel?.messages?.fetch(state.messageId).catch(() => null);
    }
    await updateTrialPanel(state);
    const sent = await dmUser(userId, `Your erts United trial status is now **${TRIAL_LABELS[status]}**.`);
    await sendLog(`Trial update: <@${userId}> is **${TRIAL_LABELS[status]}** in <#${state.channelId}>.`);
    await interaction.editReply({
      content: sent
        ? `Updated <@${userId}> to **${TRIAL_LABELS[status]}**.`
        : `Updated <@${userId}> to **${TRIAL_LABELS[status]}**, but their DMs are closed.`,
      components: [],
      allowedMentions: { parse: [] },
    });
    return;
  }

  const action = parts[1];
  const state = findTrial(parts[2]);
  if (!state) {
    await interaction.reply({ content: "This trial is no longer active.", ephemeral: true });
    return;
  }
  if (!state.message) state.message = interaction.message;
  if (action === "end") {
    if (!isFriendlyHoster(interaction)) {
      await interaction.reply({ content: "Only a Friendly Hoster can end trials.", ephemeral: true });
      return;
    }
    await interaction.deferUpdate();
    await endTrialState(state);
    return;
  }
  if (action !== "join" && action !== "leave") {
    await interaction.reply({ content: "That trial button is not available.", ephemeral: true });
    return;
  }
  await interaction.deferUpdate();
  let notice = "";
  await runFriendlyLocked(`trial:${state.channelId}`, async () => {
    const userId = interaction.user.id;
    const index = state.applicants.findIndex((entry) => entry.userId === userId);
    if (action === "join") {
      if (index >= 0) notice = "You have already applied.";
      else if (state.applicants.length >= 50) notice = "This trial is full.";
      else {
        state.applicants.push({
          userId,
          status: "pending",
          name: interaction.member?.displayName || interaction.user.username,
          at: Date.now(),
        });
        await bumpStat(userId, interaction.user.tag, "trials", 1, `trial:${state.messageId}`);
        notice = "Application sent. A hoster will set your status.";
      }
    } else if (index >= 0) {
      state.applicants.splice(index, 1);
      notice = "You withdrew from the trial.";
    } else notice = "You were not in this trial.";
    await updateTrialPanel(state);
  });
  if (notice) await interaction.followUp({ content: notice, ephemeral: true }).catch(() => {});
}

async function handlePollInteraction(interaction, parts) {
  const action = parts[1];
  const messageId = parts[2];
  const poll = pollsStore.data[messageId];
  if (!poll) {
    await interaction.reply({ content: "This poll is no longer active.", ephemeral: true });
    return;
  }
  if (action === "close") {
    if (interaction.user.id !== poll.ownerId && !isFriendlyHoster(interaction)) {
      await interaction.reply({ content: "Only the poll creator or a Friendly Hoster can close this.", ephemeral: true });
      return;
    }
    poll.closed = true;
    await pollsStore.save();
    await interaction.update({ embeds: [buildPollEmbed(poll)], components: buildPollComponents(poll) });
    return;
  }
  if (poll.closed) {
    await interaction.reply({ content: "This poll is closed.", ephemeral: true });
    return;
  }
  const index = Number(parts[3]);
  if (!Number.isInteger(index) || index < 0 || index >= poll.options.length) {
    await interaction.reply({ content: "That choice is not available.", ephemeral: true });
    return;
  }
  await interaction.deferUpdate();
  await runFriendlyLocked(`poll:${messageId}`, async () => {
    poll.votes ||= {};
    poll.votes[interaction.user.id] = index;
    await pollsStore.save();
    await interaction.message.edit({
      embeds: [buildPollEmbed(poll)],
      components: buildPollComponents(poll),
      allowedMentions: { parse: [] },
    });
  });
}

async function handleEventInteraction(interaction, parts) {
  const choice = parts[1];
  const event = eventsStore.data.find((item) => item.id === parts[2]);
  if (!event) {
    await interaction.reply({ content: "That event is no longer listed.", ephemeral: true });
    return;
  }
  if (event.cancelled) {
    await interaction.reply({ content: "That event was cancelled.", ephemeral: true });
    return;
  }
  if (!["yes", "no", "maybe"].includes(choice)) {
    await interaction.reply({ content: "That RSVP is not available.", ephemeral: true });
    return;
  }
  await interaction.deferUpdate();
  await runFriendlyLocked(`event:${event.id}`, async () => {
    event.rsvps ||= {};
    event.rsvps[interaction.user.id] = choice;
    await eventsStore.save();
    await interaction.message.edit({
      embeds: [buildEventEmbed(event)],
      components: buildEventComponents(event),
      allowedMentions: { parse: [] },
    });
  });
}

async function handleClubInteraction(interaction) {
  const parts = interaction.customId.split(":");
  const kind = parts[0];
  if (kind === "musicpick") return handleMusicPick(interaction);
  if (kind === "train") return handleTrainingInteraction(interaction, parts);
  if (kind === "trial" || kind === "trialmanage" || kind === "trialset") return handleTrialInteraction(interaction, parts);
  if (kind === "poll") return handlePollInteraction(interaction, parts);
  if (kind === "ev") return handleEventInteraction(interaction, parts);
  if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
    await interaction.reply({ content: "That control is no longer available.", ephemeral: true }).catch(() => {});
  }
}

async function slashEmbeds(interaction, embeds) {
  if (interaction.deferred || interaction.replied) return interaction.editReply({ embeds });
  return interaction.reply({ embeds, ephemeral: true });
}

function statBlock(userId, name) {
  const stat = clubStats.data[userId] || {};
  const activity = friendlyActivity[userId] || {};
  return [
    `**${name}**`,
    `Goals: **${stat.goals || 0}**`,
    `Assists: **${stat.assists || 0}**`,
    `MOTM: **${stat.motm || 0}**`,
    `Appearances: **${stat.appearances || 0}**`,
    `Record: **${stat.wins || 0}W ${stat.draws || 0}D ${stat.losses || 0}L**`,
    `Friendlies: **${activity.friendlyCount || 0}**`,
    `Trainings: **${stat.trainings || 0}**`,
  ].join("\n");
}

function leaderboardLines(category) {
  if (category === "friendlies") {
    return Object.values(friendlyActivity)
      .filter((record) => record?.userId && (record.friendlyCount || 0) > 0)
      .sort((a, b) => (b.friendlyCount || 0) - (a.friendlyCount || 0))
      .slice(0, 10)
      .map((record, index) => `**${index + 1}.** <@${record.userId}> — **${record.friendlyCount || 0}**`);
  }
  return Object.values(clubStats.data)
    .filter((record) => record?.userId && (record[category] || 0) > 0)
    .sort((a, b) => (b[category] || 0) - (a[category] || 0))
    .slice(0, 10)
    .map((record, index) => `**${index + 1}.** <@${record.userId}> — **${record[category] || 0}**`);
}

function musicStatusLine(data) {
  if (!data?.current) return "Nothing is playing.";
  const state = data.player.state.status === AudioPlayerStatus.Paused ? "Paused" : "Playing";
  const length = data.current.duration ? ` (${data.current.duration})` : "";
  return `**${state}:** ${data.current.title}${length}\nVolume: **${data.volume || 80}%** · Loop: **${data.loop ? "on" : "off"}** · In queue: **${data.queue.length}**`;
}

const SLASH_COMMANDS = [
  new SlashCommandBuilder().setName("friendly").setDescription("Start a 7v7 friendly panel and DM the club"),
  new SlashCommandBuilder().setName("friendly-link").setDescription("DM the lineup the Roblox link and open the results panel").addStringOption((option) => option.setName("link").setDescription("Roblox game link").setRequired(false)),
  new SlashCommandBuilder().setName("friendly-end").setDescription("End the friendly in this channel and clear it"),
  new SlashCommandBuilder().setName("lineup").setDescription("Show the current friendly lineup"),
  new SlashCommandBuilder()
    .setName("activity")
    .setDescription("Friendly activity records")
    .addSubcommand((sub) => sub.setName("view").setDescription("View a player's friendly record").addUserOption((option) => option.setName("player").setDescription("Player to check")))
    .addSubcommand((sub) => sub.setName("scan").setDescription("Run the 14-day inactivity DM scan"))
    .addSubcommand((sub) => sub.setName("list").setDescription("List recorded players"))
    .addSubcommand((sub) => sub.setName("test").setDescription("Send a test reminder DM").addUserOption((option) => option.setName("player").setDescription("Player").setRequired(true))),
  new SlashCommandBuilder()
    .setName("result")
    .setDescription("Open the results panel, or post a quick result")
    .addStringOption((option) => option.setName("opponent").setDescription("Other team"))
    .addStringOption((option) => option.setName("score").setDescription("Example: 3-1"))
    .addStringOption((option) => option.setName("outcome").setDescription("win, draw, or loss").addChoices({ name: "Win", value: "WIN" }, { name: "Draw", value: "DRAW" }, { name: "Loss", value: "LOSS" })),
  new SlashCommandBuilder()
    .setName("absence")
    .setDescription("Pause inactivity reminders while you are away")
    .addIntegerOption((option) => option.setName("days").setDescription("How many days, 1 to 21").setRequired(true).setMinValue(1).setMaxValue(21))
    .addStringOption((option) => option.setName("reason").setDescription("Optional reason")),
  new SlashCommandBuilder()
    .setName("announce")
    .setDescription("Post a club announcement")
    .addStringOption((option) => option.setName("message").setDescription("Announcement text").setRequired(true))
    .addBooleanOption((option) => option.setName("dm").setDescription("Also DM every club member")),
  new SlashCommandBuilder()
    .setName("dm-role")
    .setDescription("DM everyone with a role")
    .addRoleOption((option) => option.setName("role").setDescription("Role to message").setRequired(true))
    .addStringOption((option) => option.setName("message").setDescription("DM text").setRequired(true)),
  new SlashCommandBuilder().setName("dm-all").setDescription("DM every club member").addStringOption((option) => option.setName("message").setDescription("DM text").setRequired(true)),
  new SlashCommandBuilder().setName("join-vc").setDescription("Join the club voice channel"),
  new SlashCommandBuilder().setName("play").setDescription("Search any song name, or paste one YouTube video").addStringOption((option) => option.setName("query").setDescription("Song name, artist, or one YouTube video").setRequired(true)).addBooleanOption((option) => option.setName("choose").setDescription("Show the top matches instead of playing the first")),
  new SlashCommandBuilder().setName("skip").setDescription("Skip the current song"),
  new SlashCommandBuilder().setName("stop").setDescription("Stop music and clear the queue"),
  new SlashCommandBuilder().setName("loop").setDescription("Toggle looping the current song"),
  new SlashCommandBuilder().setName("queue").setDescription("Show the music queue"),
  new SlashCommandBuilder().setName("help").setDescription("Show erts United commands"),
  new SlashCommandBuilder().setName("ping").setDescription("Check the bot and active sessions"),
  new SlashCommandBuilder().setName("card").setDescription("Your player card, stats, and activity"),
  new SlashCommandBuilder().setName("invite").setDescription("Show the server invite"),
  new SlashCommandBuilder().setName("rules").setDescription("Show the club rules"),
  new SlashCommandBuilder().setName("formations").setDescription("List the 7v7 formations"),
  new SlashCommandBuilder().setName("open").setDescription("Show open spots in this channel"),
  new SlashCommandBuilder().setName("history").setDescription("Show recent friendly results"),
  new SlashCommandBuilder().setName("depth").setDescription("Show the position depth chart"),
  new SlashCommandBuilder()
    .setName("compare")
    .setDescription("Compare two players")
    .addUserOption((option) => option.setName("player1").setDescription("First player").setRequired(true))
    .addUserOption((option) => option.setName("player2").setDescription("Second player").setRequired(true)),
  new SlashCommandBuilder()
    .setName("profile")
    .setDescription("View or edit a player profile")
    .addSubcommand((sub) => sub.setName("view").setDescription("View a player card").addUserOption((option) => option.setName("player").setDescription("Player to view")))
    .addSubcommand((sub) => sub.setName("positions").setDescription("Set 1 to 3 preferred positions").addStringOption((option) => option.setName("list").setDescription("Example: ST, CAM, LW").setRequired(true)))
    .addSubcommand((sub) => sub.setName("bio").setDescription("Set a short bio").addStringOption((option) => option.setName("text").setDescription("Bio, or - to clear").setRequired(true)))
    .addSubcommand((sub) => sub.setName("roblox").setDescription("Save your Roblox username").addStringOption((option) => option.setName("username").setDescription("Roblox username, or - to clear").setRequired(true)))
    .addSubcommand((sub) => sub.setName("jersey").setDescription("Set your shirt number").addIntegerOption((option) => option.setName("number").setDescription("0 clears it. 1 to 99 sets it").setRequired(true).setMinValue(0).setMaxValue(99))),
  new SlashCommandBuilder()
    .setName("stats")
    .setDescription("View or record goals, assists, and MOTM")
    .addSubcommand((sub) => sub.setName("view").setDescription("View a player's stats").addUserOption((option) => option.setName("player").setDescription("Player to view")))
    .addSubcommand((sub) => sub.setName("goal").setDescription("Add goals for a player").addUserOption((option) => option.setName("player").setDescription("Player").setRequired(true)).addIntegerOption((option) => option.setName("amount").setDescription("How many").setMinValue(1).setMaxValue(10)))
    .addSubcommand((sub) => sub.setName("assist").setDescription("Add assists for a player").addUserOption((option) => option.setName("player").setDescription("Player").setRequired(true)).addIntegerOption((option) => option.setName("amount").setDescription("How many").setMinValue(1).setMaxValue(10)))
    .addSubcommand((sub) => sub.setName("motm").setDescription("Add a man of the match award").addUserOption((option) => option.setName("player").setDescription("Player").setRequired(true)).addIntegerOption((option) => option.setName("amount").setDescription("How many").setMinValue(1).setMaxValue(5)))
    .addSubcommand((sub) => sub.setName("undo").setDescription("Remove stats added by mistake").addStringOption((option) => option.setName("kind").setDescription("What to remove").setRequired(true).addChoices({ name: "Goals", value: "goals" }, { name: "Assists", value: "assists" }, { name: "MOTM", value: "motm" })).addUserOption((option) => option.setName("player").setDescription("Player").setRequired(true)).addIntegerOption((option) => option.setName("amount").setDescription("How many").setMinValue(1).setMaxValue(10))),
  new SlashCommandBuilder()
    .setName("leaderboard")
    .setDescription("Club rankings")
    .addStringOption((option) => option.setName("category").setDescription("What to rank").setRequired(true).addChoices(
      { name: "Goals", value: "goals" },
      { name: "Assists", value: "assists" },
      { name: "MOTM", value: "motm" },
      { name: "Appearances", value: "appearances" },
      { name: "Wins", value: "wins" },
      { name: "Friendlies", value: "friendlies" },
      { name: "Trainings", value: "trainings" },
    )),
  new SlashCommandBuilder().setName("training").setDescription("Open a training signup"),
  new SlashCommandBuilder().setName("training-link").setDescription("DM the Roblox link to training players").addStringOption((option) => option.setName("link").setDescription("Roblox game link").setRequired(false)),
  new SlashCommandBuilder().setName("training-end").setDescription("End the training in this channel"),
  new SlashCommandBuilder().setName("trial").setDescription("Open a trial signup"),
  new SlashCommandBuilder().setName("trial-link").setDescription("DM the Roblox link to trial players").addStringOption((option) => option.setName("link").setDescription("Roblox game link").setRequired(false)),
  new SlashCommandBuilder().setName("trial-end").setDescription("End the trial in this channel"),
  new SlashCommandBuilder()
    .setName("event")
    .setDescription("Schedule club events and RSVP")
    .addSubcommand((sub) => sub
      .setName("add")
      .setDescription("Add an event. Time is UTC")
      .addStringOption((option) => option.setName("title").setDescription("Event name").setRequired(true))
      .addStringOption((option) => option.setName("when").setDescription("UTC time, like 2026-12-20 18:00").setRequired(true))
      .addStringOption((option) => option.setName("type").setDescription("Event type").addChoices(
        { name: "Friendly", value: "Friendly" },
        { name: "Training", value: "Training" },
        { name: "Trial", value: "Trial" },
        { name: "Meeting", value: "Meeting" },
        { name: "Other", value: "Other" },
      ))
      .addStringOption((option) => option.setName("notes").setDescription("Optional notes")))
    .addSubcommand((sub) => sub.setName("list").setDescription("Show upcoming events"))
    .addSubcommand((sub) => sub
      .setName("rsvp")
      .setDescription("RSVP to an event")
      .addStringOption((option) => option.setName("response").setDescription("Your answer").setRequired(true).addChoices(
        { name: "Yes", value: "yes" },
        { name: "No", value: "no" },
        { name: "Maybe", value: "maybe" },
      ))
      .addStringOption((option) => option.setName("id").setDescription("Event id. Leave blank for the next one")))
    .addSubcommand((sub) => sub.setName("cancel").setDescription("Cancel an event").addStringOption((option) => option.setName("id").setDescription("Event id").setRequired(true))),
  new SlashCommandBuilder()
    .setName("poll")
    .setDescription("Post a club poll")
    .addStringOption((option) => option.setName("question").setDescription("Poll question").setRequired(true))
    .addStringOption((option) => option.setName("option1").setDescription("First choice").setRequired(true))
    .addStringOption((option) => option.setName("option2").setDescription("Second choice").setRequired(true))
    .addStringOption((option) => option.setName("option3").setDescription("Optional third choice"))
    .addStringOption((option) => option.setName("option4").setDescription("Optional fourth choice")),
  new SlashCommandBuilder().setName("pause").setDescription("Pause the music"),
  new SlashCommandBuilder().setName("resume").setDescription("Resume the music"),
  new SlashCommandBuilder().setName("np").setDescription("Show the current song"),
  new SlashCommandBuilder().setName("shuffle").setDescription("Shuffle the music queue"),
  new SlashCommandBuilder().setName("clear").setDescription("Clear the queue and keep the current song"),
  new SlashCommandBuilder().setName("volume").setDescription("Set the music volume").addIntegerOption((option) => option.setName("level").setDescription("1 to 100").setRequired(true).setMinValue(1).setMaxValue(100)),
  new SlashCommandBuilder().setName("remove").setDescription("Remove a song from the queue").addIntegerOption((option) => option.setName("number").setDescription("Queue number from /queue").setRequired(true).setMinValue(1).setMaxValue(100)),
];

async function slashReply(interaction, content) {
  const payload = { content: String(content).slice(0, 1900) };
  if (interaction.deferred || interaction.replied) return interaction.editReply(payload);
  return interaction.reply({ ...payload, ephemeral: true });
}

async function requireHoster(interaction) {
  if (isFriendlyHoster(interaction)) return true;
  await slashReply(interaction, "You need the Friendly Hoster role.");
  return false;
}

async function requireMusicControl(interaction) {
  if (isFriendlyHoster(interaction) || inBotVoice(interaction)) return true;
  await slashReply(interaction, "Join the voice channel with the bot first.");
  return false;
}

function activityEmbed(targetName, record, days) {
  return new EmbedBuilder()
    .setColor(0x263b70)
    .setTitle(`Friendly record: ${targetName}`)
    .addFields(
      { name: "Friendlies", value: String(record?.friendlyCount || 0), inline: true },
      { name: "Last friendly", value: formatRelative(record?.lastFriendlyAt), inline: true },
      { name: "Days since", value: String(days), inline: true },
    )
    .setFooter({ text: "Claim or register at least one friendly every 14 days." });
}

async function handleSlashCommand(interaction) {
  if (!interaction.inGuild() || !client.guilds.cache.has(interaction.guildId)) {
    await slashReply(interaction, "This bot only runs in servers it has been added to.");
    return;
  }

  const name = interaction.commandName;

  if (name === "friendly") {
    if (!(await requireHoster(interaction))) return;
    if (!interaction.channel?.isTextBased()) return slashReply(interaction, "Use this in a text channel.");
    if (activeFriendlies.has(interaction.channel.id)) {
      return slashReply(interaction, "There is already an active friendly in this channel. Use /friendly-end first.");
    }
    await interaction.deferReply({ ephemeral: true });
    const state = await sendFriendlyInitialMessage(interaction.channel, interaction.user.id);
    activeFriendlies.set(interaction.channel.id, state);
    await saveFriendlySessions();
    await sendLog(`Friendly started by ${interaction.user.tag} in <#${interaction.channel.id}>`);
    notifyGuildOfFriendly(state).catch((error) => console.error("Friendly DM broadcast failed:", error));
    await slashReply(interaction, "Friendly panel is up. DMing every club member now.");
    return;
  }

  if (name === "friendly-link") {
    if (!(await requireHoster(interaction))) return;
    const state = activeFriendlies.get(interaction.channelId);
    if (!state) return slashReply(interaction, "There is no active friendly in this channel.");
    await interaction.deferReply({ ephemeral: true });
    await sendFriendlyLink(interaction.guild, (text) => slashReply(interaction, text), state, interaction.options.getString("link"));
    return;
  }

  if (name === "friendly-end") {
    if (!(await requireHoster(interaction))) return;
    await interaction.deferReply({ ephemeral: true });
    const state = activeFriendlies.get(interaction.channelId);
    if (state) await endFriendlyState(state, false);
    await closeLoosePanels(interaction.channelId);
    await purgeChannelMessages(interaction.channelId);
    await slashReply(interaction, "Friendly ended and this channel was cleared.");
    return;
  }

  if (name === "lineup") {
    const state = activeFriendlies.get(interaction.channelId);
    if (!state) return slashReply(interaction, "There is no active friendly in this channel.");
    await interaction.reply({ embeds: [buildFriendlyEmbed(state)], ephemeral: true });
    return;
  }

  if (name === "activity") {
    const sub = interaction.options.getSubcommand();
    if (sub === "scan") {
      if (!(await requireHoster(interaction))) return;
      await interaction.deferReply({ ephemeral: true });
      const result = await checkFriendlyInactivity();
      if (!result) return slashReply(interaction, "Scan failed. Check the Render logs and Server Members Intent.");
      return slashReply(interaction, `Scan complete.\nChecked: **${result.checked}**\nReminders sent: **${result.reminded}**\nDMs failed: **${result.failed}**`);
    }
    if (sub === "test") {
      if (!(await requireHoster(interaction))) return;
      const player = interaction.options.getUser("player", true);
      try {
        await player.send("erts United reminder test. Your friendly record was not changed.");
        return slashReply(interaction, `Test DM sent to **${player.tag}**.`);
      } catch {
        return slashReply(interaction, "Couldn't DM that player. Their DMs may be closed.");
      }
    }
    if (sub === "list") {
      if (!(await requireHoster(interaction))) return;
      const rows = Object.values(friendlyActivity)
        .filter((record) => record?.userId)
        .sort((a, b) => (a.lastFriendlyAt || 0) - (b.lastFriendlyAt || 0))
        .slice(0, 20)
        .map((record) => `• <@${record.userId}> · **${record.friendlyCount || 0}** · last: ${formatRelative(record.lastFriendlyAt)}`);
      return slashReply(interaction, rows.length ? `**Friendly activity**\n${rows.join("\n")}` : "No friendly activity has been recorded yet.");
    }
    const player = interaction.options.getUser("player");
    const targetId = player?.id || interaction.user.id;
    const member = player ? await interaction.guild.members.fetch(player.id).catch(() => null) : interaction.member;
    const record = friendlyActivity[targetId];
    const days = getInactiveDays(targetId, member?.joinedTimestamp);
    const away = record?.absenceUntil && record.absenceUntil > Date.now() ? `\nAway until ${formatRelative(record.absenceUntil)}.` : "";
    await interaction.reply({
      embeds: [activityEmbed(player?.username || interaction.user.username, record, days)],
      content: away || undefined,
      ephemeral: true,
    });
    return;
  }

  if (name === "result") {
    if (!(await requireHoster(interaction))) return;
    const state = activeFriendlies.get(interaction.channelId);
    const opponent = interaction.options.getString("opponent");
    const score = interaction.options.getString("score");
    const outcome = interaction.options.getString("outcome");
    if (state && !opponent) {
      await updateResultsPanel(state);
      return slashReply(interaction, "Results panel is under the lineup. Only Friendly Hosters can change it.");
    }
    if (!opponent || !score || !outcome) {
      return slashReply(interaction, "No active friendly here. Use /result opponent, score, and outcome to post a quick result.");
    }
    const channel = await client.channels.fetch(RESULTS_CHANNEL_ID).catch(() => null);
    if (!channel?.isTextBased()) return slashReply(interaction, "Results channel not found. Check RESULTS_CHANNEL_ID.");
    const embed = new EmbedBuilder()
      .setColor(outcome === "WIN" ? 0x2ecc71 : outcome === "LOSS" ? 0xe74c3c : 0xf1c40f)
      .setTitle(outcome === "WIN" ? "MATCH WIN" : outcome === "LOSS" ? "MATCH LOSS" : "MATCH DRAW")
      .addFields(
        { name: "Opponent", value: opponent, inline: true },
        { name: "Score", value: score, inline: true },
        { name: "Result", value: outcome, inline: true },
      )
      .setTimestamp();
    await channel.send({ embeds: [embed] });
    const halves = String(score).split(/[-:]/).map((part) => Number(part.trim()));
    await pushHistory({
      id: `quick-${Date.now()}`,
      at: Date.now(),
      opponent,
      home: Number.isFinite(halves[0]) ? halves[0] : 0,
      away: Number.isFinite(halves[1]) ? halves[1] : 0,
      outcome,
      formation: "Quick result",
      scorers: "Not recorded",
      assists: "Not recorded",
      motm: "Not recorded",
      channelId: interaction.channelId,
    });
    return slashReply(interaction, `Result posted in <#${RESULTS_CHANNEL_ID}>.`);
  }

  if (name === "absence") {
    const days = interaction.options.getInteger("days", true);
    const reason = (interaction.options.getString("reason") || "").slice(0, 200);
    const until = Date.now() + days * DAY_MS;
    const record = friendlyActivity[interaction.user.id] || {
      userId: interaction.user.id,
      username: interaction.user.tag,
      friendlyCount: 0,
      lastFriendlyAt: null,
      friendlyIds: [],
      lastReminderAt: null,
    };
    record.username = interaction.user.tag || record.username;
    record.absenceUntil = until;
    record.absenceReason = reason || null;
    friendlyActivity[interaction.user.id] = record;
    await saveFriendlyActivity();
    return slashReply(interaction, `Inactivity reminders paused until ${formatRelative(until)}.${reason ? `\nReason: ${reason}` : ""}`);
  }

  if (name === "announce") {
    if (!(await requireHoster(interaction))) return;
    const text = interaction.options.getString("message", true).slice(0, 1800);
    const alsoDm = interaction.options.getBoolean("dm") === true;
    await interaction.deferReply({ ephemeral: true });
    const embed = new EmbedBuilder().setColor(0x263b70).setTitle("erts United").setDescription(text).setFooter({ text: interaction.user.tag }).setTimestamp();
    await interaction.channel.send({ embeds: [embed] });
    if (!alsoDm) return slashReply(interaction, "Announcement posted.");
    const members = await interaction.guild.members.fetch();
    const targets = [...members.values()].filter((member) => !member.user.bot);
    const results = await processInBatches(targets, 8, async (member) => member.send(`**erts United**\n\n${text}`));
    const sent = results.filter((item) => item.status === "fulfilled").length;
    return slashReply(interaction, `Announcement posted and DMed to **${sent}** member(s). Failed: **${targets.length - sent}**.`);
  }

  if (name === "dm-role") {
    if (!(await requireHoster(interaction))) return;
    const role = interaction.options.getRole("role", true);
    const dmText = interaction.options.getString("message", true).slice(0, 1800);
    await interaction.deferReply({ ephemeral: true });
    const members = await interaction.guild.members.fetch();
    const targets = [...members.values()].filter((member) => !member.user.bot && member.roles.cache.has(role.id));
    const results = await processInBatches(targets, 8, async (member) => member.send(dmText));
    const sent = results.filter((item) => item.status === "fulfilled").length;
    return slashReply(interaction, `Sent to **${sent}** member(s) with ${role.name}. Failed: **${targets.length - sent}**.`);
  }

  if (name === "dm-all") {
    if (!(await requireHoster(interaction))) return;
    const dmText = interaction.options.getString("message", true).slice(0, 1800);
    await interaction.deferReply({ ephemeral: true });
    const members = await interaction.guild.members.fetch();
    const targets = [...members.values()].filter((member) => !member.user.bot);
    const results = await processInBatches(targets, 8, async (member) => member.send(dmText));
    const sent = results.filter((item) => item.status === "fulfilled").length;
    return slashReply(interaction, `Sent to **${sent}** member(s). Failed: **${targets.length - sent}**.`);
  }

  if (name === "join-vc") {
    try {
      const channel = await client.channels.fetch(FIXED_VC_ID);
      if (!channel) return slashReply(interaction, "Fixed voice channel not found. Check FIXED_VC_ID.");
      const connection = await connectToVoice(channel);
      const data = getMusicData(interaction.guild.id);
      data.connection = connection;
      connection.subscribe(data.player);
      return slashReply(interaction, `Joined **${channel.name}**.`);
    } catch (error) {
      console.error("Join VC failed:", error);
      return slashReply(interaction, "Couldn't join the voice channel. Check Connect and Speak permissions.");
    }
  }

  if (name === "play") {
    const query = interaction.options.getString("query", true);
    const choose = interaction.options.getBoolean("choose") === true;
    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) return slashReply(interaction, "Join a voice channel first.");
    await interaction.deferReply({ ephemeral: true });
    try {
      const tracks = await searchTracks(query);
      if (choose && tracks.length > 1) {
        pendingMusicPicks.set(interaction.user.id, {
          guildId: interaction.guild.id,
          voiceChannelId: voiceChannel.id,
          textChannelId: interaction.channel.id,
          tracks,
          expiresAt: Date.now() + 2 * 60 * 1000,
        });
        const menu = new StringSelectMenuBuilder()
          .setCustomId("musicpick:choose")
          .setPlaceholder("Choose a song")
          .addOptions(tracks.map((track, index) => {
            const option = { label: cleanLabel(track.title, 95), value: String(index) };
            if (track.duration) option.description = cleanLabel(track.duration, 90);
            return option;
          }));
        return interaction.editReply({
          content: `Matches for **${query.slice(0, 80)}**. Pick one. A link is not required.`,
          components: [new ActionRowBuilder().addComponents(menu)],
        });
      }
      const mode = await enqueueTrack(interaction.guild, voiceChannel, interaction.channel, tracks[0]);
      const extra = tracks[0].duration ? ` (${tracks[0].duration})` : "";
      return slashReply(interaction, mode === "started"
        ? `Playing **${tracks[0].title}**${extra}.`
        : `Added **${tracks[0].title}**${extra} to the queue.`);
    } catch (error) {
      console.error("Play command failed:", error);
      const known = /playlist|song name|YouTube|No match|Type a song/i.test(error?.message || "");
      return slashReply(interaction, known ? error.message : "Couldn't play that track. Try a different song name.");
    }
  }

  if (name === "skip") {
    if (!(await requireMusicControl(interaction))) return;
    const data = musicQueues.get(interaction.guild.id);
    if (!data?.current) return slashReply(interaction, "Nothing is playing.");
    data.skipCurrent = true;
    data.player.stop();
    return slashReply(interaction, "Skipped.");
  }

  if (name === "stop") {
    if (!(await requireMusicControl(interaction))) return;
    const data = musicQueues.get(interaction.guild.id);
    if (!data) return slashReply(interaction, "Nothing is playing.");
    data.queue = [];
    data.current = null;
    data.resource = null;
    data.loop = false;
    data.skipCurrent = true;
    data.player.stop();
    return slashReply(interaction, "Music stopped and the queue was cleared.");
  }

  if (name === "loop") {
    if (!(await requireMusicControl(interaction))) return;
    const data = getMusicData(interaction.guild.id);
    data.loop = !data.loop;
    return slashReply(interaction, data.loop ? "Loop is on." : "Loop is off.");
  }

  if (name === "queue") {
    const data = musicQueues.get(interaction.guild.id);
    if (!data || (!data.current && !data.queue.length)) return slashReply(interaction, "Queue is empty.");
    let output = data.current ? `${musicStatusLine(data)}\n\n` : "";
    output += data.queue.length ? data.queue.map((track, index) => `**${index + 1}.** ${track.title}`).join("\n") : "No songs waiting.";
    return slashReply(interaction, output);
  }

  if (name === "help") {
    return slashEmbeds(interaction, helpEmbeds());
  }

  if (name === "ping") {
    return slashReply(interaction, `Pong. Gateway ping: **${Math.round(client.ws.ping)}ms**.\nFriendlies: **${activeFriendlies.size}** · Trainings: **${activeTrainings.size}** · Trials: **${activeTrials.size}**`);
  }

  if (name === "card") {
    return slashEmbeds(interaction, [buildPlayerEmbed(interaction.member?.displayName || interaction.user.username, interaction.user.id, interaction.member?.joinedTimestamp)]);
  }

  if (name === "invite") return slashReply(interaction, `erts United invite:\n${INVITE_LINK}`);
  if (name === "rules") return slashReply(interaction, rulesText());

  if (name === "formations") {
    const lines = Object.entries(FORMATIONS).map(([formation, positions]) => `**${formation}** — ${positions.map((key) => POSITION_LABELS[key] || key).join(", ")}`);
    return slashReply(interaction, lines.join("\n"));
  }

  if (name === "open") {
    const state = activeFriendlies.get(interaction.channelId);
    const training = activeTrainings.get(interaction.channelId);
    const trial = activeTrials.get(interaction.channelId);
    const lines = [];
    if (!state) lines.push("No active friendly in this channel.");
    else {
      const open = getFormationPositions(state).filter((position) => !state.lineup[position.key]).map((position) => position.label);
      lines.push(open.length ? `Open spots: **${open.join(", ")}**` : "The friendly lineup is full.");
    }
    if (training) lines.push(`Training signups: **${training.players.length}**`);
    if (trial) lines.push(`Trial applicants: **${trial.applicants.length}**`);
    return slashReply(interaction, lines.join("\n"));
  }

  if (name === "history") {
    const lines = historyStore.data.slice(0, 8).map((item) => {
      const scorers = item.scorers && item.scorers !== "Not recorded" ? `\n  Scorers: ${item.scorers}` : "";
      return `• ${formatRelative(item.at)} · **${item.outcome}** · erts United ${item.home}-${item.away} ${item.opponent}${scorers}`;
    });
    return slashReply(interaction, lines.length ? lines.join("\n") : "No results have been published yet.");
  }

  if (name === "depth") {
    const buckets = {};
    for (const profile of Object.values(players.data)) {
      for (const position of profile.preferredPositions || []) {
        (buckets[position] ||= []).push(profile.userId);
      }
    }
    const fields = PROFILE_POSITIONS.filter((position) => buckets[position]?.length).map((position) => ({
      name: position,
      value: formatMentions(buckets[position], 8),
      inline: true,
    }));
    if (!fields.length) return slashReply(interaction, "Nobody has set positions yet. Use /profile positions.");
    const embed = new EmbedBuilder().setColor(0x263b70).setTitle("Position depth").addFields(fields).setFooter({ text: "Players can set up to 3 positions with /profile positions." });
    return slashEmbeds(interaction, [embed]);
  }

  if (name === "compare") {
    const first = interaction.options.getUser("player1", true);
    const second = interaction.options.getUser("player2", true);
    const embed = new EmbedBuilder()
      .setColor(0x263b70)
      .setTitle("Player comparison")
      .addFields(
        { name: first.username, value: clip(statBlock(first.id, first.username)), inline: true },
        { name: second.username, value: clip(statBlock(second.id, second.username)), inline: true },
      );
    return slashEmbeds(interaction, [embed]);
  }

  if (name === "profile") {
    const sub = interaction.options.getSubcommand();
    if (sub === "view") {
      const player = interaction.options.getUser("player");
      const target = player || interaction.user;
      const member = player ? await interaction.guild.members.fetch(player.id).catch(() => null) : interaction.member;
      return slashEmbeds(interaction, [buildPlayerEmbed(member?.displayName || target.username, target.id, member?.joinedTimestamp)]);
    }
    const profile = ensurePlayer(interaction.user);
    if (sub === "positions") {
      const parsed = parsePositions(interaction.options.getString("list", true));
      if (parsed.error) return slashReply(interaction, parsed.error);
      profile.preferredPositions = parsed.positions;
      await players.save();
      return slashReply(interaction, `Positions saved: **${parsed.positions.join(", ")}**.`);
    }
    if (sub === "bio") {
      const text = interaction.options.getString("text", true).trim();
      profile.bio = text === "-" ? "" : text.slice(0, 200);
      await players.save();
      return slashReply(interaction, profile.bio ? "Bio saved." : "Bio cleared.");
    }
    if (sub === "roblox") {
      const value = interaction.options.getString("username", true).trim();
      if (value === "-") {
        profile.robloxUsername = "";
        await players.save();
        return slashReply(interaction, "Roblox username cleared.");
      }
      if (!/^[A-Za-z0-9_]{3,20}$/.test(value)) return slashReply(interaction, "Use a Roblox username (3-20 letters, numbers, or underscores), or - to clear it.");
      await interaction.deferReply({ ephemeral: true });
      let robloxUser;
      try {
        robloxUser = await verifyRobloxUsername(value);
      } catch (error) {
        console.error("Roblox verification failed:", error);
        return slashReply(interaction, "Couldn't reach Roblox right now. Try again in a moment.");
      }
      if (!robloxUser) return slashReply(interaction, "Couldn't find that Roblox username. Check the spelling.");
      profile.robloxUsername = robloxUser.name;
      await players.save();
      return slashReply(interaction, `Saved Roblox username **${robloxUser.name}**.`);
    }
    if (sub === "jersey") {
      const number = interaction.options.getInteger("number", true);
      profile.jersey = number === 0 ? null : number;
      await players.save();
      return slashReply(interaction, profile.jersey ? `Jersey set to **${profile.jersey}**.` : "Jersey cleared.");
    }
  }

  if (name === "stats") {
    const sub = interaction.options.getSubcommand();
    if (sub === "view") {
      const player = interaction.options.getUser("player");
      const target = player || interaction.user;
      const member = player ? await interaction.guild.members.fetch(player.id).catch(() => null) : interaction.member;
      return slashEmbeds(interaction, [buildPlayerEmbed(member?.displayName || target.username, target.id, member?.joinedTimestamp)]);
    }
    if (!(await requireHoster(interaction))) return;
    const player = interaction.options.getUser("player", true);
    if (player.bot) return slashReply(interaction, "That user is a bot.");
    const amount = interaction.options.getInteger("amount") || 1;
    if (sub === "undo") {
      const kind = interaction.options.getString("kind", true);
      const total = await addStat(player.id, player.tag, kind, -amount);
      return slashReply(interaction, `Removed **${amount}** from ${player.tag}. They now have **${total}**. The match text was left as-is.`);
    }
    const field = sub === "goal" ? "goals" : sub === "assist" ? "assists" : "motm";
    const total = await addStat(player.id, player.tag, field, amount);
    const state = activeFriendlies.get(interaction.channelId);
    if (state) {
      const displayName = await fetchDisplayName(interaction.guild, player.id);
      await noteFriendlyStat(state, sub, displayName, amount);
    }
    return slashReply(interaction, `Recorded **${amount}** ${sub} for **${player.tag}**. Total: **${total}**.`);
  }

  if (name === "leaderboard") {
    const category = interaction.options.getString("category", true);
    const lines = leaderboardLines(category);
    const title = category.charAt(0).toUpperCase() + category.slice(1);
    return slashReply(interaction, lines.length ? `**${title}**\n${lines.join("\n")}\n\nStats begin when this version of the bot goes online. Appearances include older friendly counts.` : `No ${category} have been recorded yet.`);
  }

  if (name === "training") {
    if (!(await requireHoster(interaction))) return;
    if (!interaction.channel?.isTextBased()) return slashReply(interaction, "Use this in a text channel.");
    if (activeTrainings.has(interaction.channel.id)) return slashReply(interaction, "There is already a training in this channel. Use /training-end first.");
    await interaction.deferReply({ ephemeral: true });
    await sendTrainingMessage(interaction.channel, interaction.user.id);
    await sendLog(`Training started by ${interaction.user.tag} in <#${interaction.channel.id}>`);
    return slashReply(interaction, "Training signup is up.");
  }

  if (name === "training-link") {
    if (!(await requireHoster(interaction))) return;
    const state = activeTrainings.get(interaction.channelId);
    if (!state) return slashReply(interaction, "There is no active training in this channel.");
    const robloxLink = interaction.options.getString("link") || DEFAULT_ROBLOX_LINK;
    if (!robloxLink || !isValidRobloxLink(robloxLink)) return slashReply(interaction, "Send a valid Roblox link with /training-link, or set FRIENDLY_GAME_LINK.");
    if (!state.players.length) return slashReply(interaction, "Nobody has joined this training yet.");
    await interaction.deferReply({ ephemeral: true });
    state.linkSent = true;
    state.robloxLink = robloxLink;
    const results = await sendSessionLink(interaction.guild, state.players, robloxLink, state.channelId, "erts United training is ready.");
    const sent = results.filter((item) => item.status === "fulfilled").length;
    await updateTrainingPanel(state);
    return slashReply(interaction, `Roblox link sent to **${sent}** player(s). Failed: **${state.players.length - sent}**.`);
  }

  if (name === "training-end") {
    if (!(await requireHoster(interaction))) return;
    const state = activeTrainings.get(interaction.channelId);
    if (!state) return slashReply(interaction, "There is no active training in this channel.");
    await endTrainingState(state);
    return slashReply(interaction, "Training ended.");
  }

  if (name === "trial") {
    if (!(await requireHoster(interaction))) return;
    if (!interaction.channel?.isTextBased()) return slashReply(interaction, "Use this in a text channel.");
    if (activeTrials.has(interaction.channel.id)) return slashReply(interaction, "There is already a trial in this channel. Use /trial-end first.");
    await interaction.deferReply({ ephemeral: true });
    await sendTrialMessage(interaction.channel, interaction.user.id);
    await sendLog(`Trial started by ${interaction.user.tag} in <#${interaction.channel.id}>`);
    return slashReply(interaction, "Trial signup is up.");
  }

  if (name === "trial-link") {
    if (!(await requireHoster(interaction))) return;
    const state = activeTrials.get(interaction.channelId);
    if (!state) return slashReply(interaction, "There is no active trial in this channel.");
    const robloxLink = interaction.options.getString("link") || DEFAULT_ROBLOX_LINK;
    if (!robloxLink || !isValidRobloxLink(robloxLink)) return slashReply(interaction, "Send a valid Roblox link with /trial-link, or set FRIENDLY_GAME_LINK.");
    const targets = state.applicants.filter((applicant) => applicant.status !== "declined").map((applicant) => applicant.userId);
    if (!targets.length) return slashReply(interaction, "Nobody is available to DM. Declined players are skipped.");
    await interaction.deferReply({ ephemeral: true });
    state.linkSent = true;
    state.robloxLink = robloxLink;
    const results = await sendSessionLink(interaction.guild, targets, robloxLink, state.channelId, "erts United trial is ready.");
    const sent = results.filter((item) => item.status === "fulfilled").length;
    await updateTrialPanel(state);
    return slashReply(interaction, `Roblox link sent to **${sent}** player(s). Failed: **${targets.length - sent}**.`);
  }

  if (name === "trial-end") {
    if (!(await requireHoster(interaction))) return;
    const state = activeTrials.get(interaction.channelId);
    if (!state) return slashReply(interaction, "There is no active trial in this channel.");
    await endTrialState(state);
    return slashReply(interaction, "Trial ended.");
  }

  if (name === "event") {
    const sub = interaction.options.getSubcommand();
    if (sub === "add") {
      if (!(await requireHoster(interaction))) return;
      const title = interaction.options.getString("title", true).trim().slice(0, 100);
      const when = parseEventTime(interaction.options.getString("when", true));
      if (!when) return slashReply(interaction, "Use UTC time like `2026-12-20 18:00`, or a Unix timestamp. Discord will show that time in each person's timezone.");
      if (!interaction.channel?.isTextBased()) return slashReply(interaction, "Use this in a text channel.");
      await interaction.deferReply({ ephemeral: true });
      const event = {
        id: Date.now().toString(36),
        title,
        type: interaction.options.getString("type") || "Other",
        when,
        notes: (interaction.options.getString("notes") || "").trim().slice(0, 500),
        hostId: interaction.user.id,
        channelId: interaction.channelId,
        guildId: interaction.guildId,
        messageId: null,
        rsvps: {},
        cancelled: false,
        createdAt: Date.now(),
      };
      const message = await interaction.channel.send({
        embeds: [buildEventEmbed(event)],
        components: buildEventComponents(event),
        allowedMentions: { parse: [] },
      });
      event.messageId = message.id;
      eventsStore.data.push(event);
      while (eventsStore.data.length > 50) eventsStore.data.shift();
      await eventsStore.save();
      return slashReply(interaction, `Event **${title}** added. Id: \`${event.id}\`.`);
    }
    if (sub === "list") {
      const lines = upcomingEvents().slice(0, 10).map((event) => {
        const counts = eventCounts(event);
        return `**${event.id}** · ${event.type} · **${event.title}** · <t:${Math.floor(event.when / 1000)}:F> · Yes **${counts.yes.length}**`;
      });
      return slashReply(interaction, lines.length ? lines.join("\n") : "No upcoming events. A Friendly Hoster can add one with /event add.");
    }
    if (sub === "rsvp") {
      const response = interaction.options.getString("response", true);
      const requestedId = interaction.options.getString("id");
      const event = requestedId
        ? eventsStore.data.find((item) => item.id === requestedId && !item.cancelled)
        : upcomingEvents()[0];
      if (!event) return slashReply(interaction, requestedId ? "That event was not found." : "There is no upcoming event.");
      event.rsvps ||= {};
      event.rsvps[interaction.user.id] = response;
      await eventsStore.save();
      await editEventMessage(event);
      return slashReply(interaction, `RSVP saved as **${response}** for **${event.title}**.`);
    }
    if (sub === "cancel") {
      if (!(await requireHoster(interaction))) return;
      const event = eventsStore.data.find((item) => item.id === interaction.options.getString("id", true));
      if (!event) return slashReply(interaction, "That event was not found.");
      event.cancelled = true;
      await eventsStore.save();
      await editEventMessage(event);
      return slashReply(interaction, `Cancelled **${event.title}**.`);
    }
  }

  if (name === "poll") {
    if (!(await requireHoster(interaction))) return;
    const question = interaction.options.getString("question", true).trim().slice(0, 250);
    const options = ["option1", "option2", "option3", "option4"]
      .map((optionName) => interaction.options.getString(optionName))
      .filter((value) => value && value.trim())
      .map((value) => value.trim().slice(0, 80));
    if (options.length < 2) return slashReply(interaction, "A poll needs at least two choices.");
    if (!interaction.channel?.isTextBased()) return slashReply(interaction, "Use this in a text channel.");
    await interaction.deferReply({ ephemeral: true });
    const poll = {
      messageId: null,
      channelId: interaction.channelId,
      guildId: interaction.guildId,
      ownerId: interaction.user.id,
      question,
      options,
      votes: {},
      closed: false,
    };
    const message = await interaction.channel.send({ embeds: [buildPollEmbed(poll)], components: [], allowedMentions: { parse: [] } });
    poll.messageId = message.id;
    pollsStore.data[message.id] = poll;
    const ids = Object.keys(pollsStore.data);
    if (ids.length > 100) {
      for (const id of ids) if (pollsStore.data[id]?.closed) delete pollsStore.data[id];
    }
    await message.edit({ embeds: [buildPollEmbed(poll)], components: buildPollComponents(poll), allowedMentions: { parse: [] } });
    await pollsStore.save();
    return slashReply(interaction, "Poll posted.");
  }

  if (name === "pause") {
    if (!(await requireMusicControl(interaction))) return;
    const data = musicQueues.get(interaction.guild.id);
    if (!data?.current) return slashReply(interaction, "Nothing is playing.");
    if (data.player.state.status === AudioPlayerStatus.Paused) return slashReply(interaction, "Already paused.");
    data.player.pause();
    return slashReply(interaction, "Paused.");
  }

  if (name === "resume") {
    if (!(await requireMusicControl(interaction))) return;
    const data = musicQueues.get(interaction.guild.id);
    if (data?.player.state.status !== AudioPlayerStatus.Paused) return slashReply(interaction, "Nothing is paused.");
    data.player.unpause();
    return slashReply(interaction, "Resumed.");
  }

  if (name === "np") {
    const data = musicQueues.get(interaction.guild.id);
    return slashReply(interaction, data ? musicStatusLine(data) : "Nothing is playing.");
  }

  if (name === "shuffle") {
    if (!(await requireMusicControl(interaction))) return;
    const data = musicQueues.get(interaction.guild.id);
    if (!data || data.queue.length < 2) return slashReply(interaction, "Add at least two songs before shuffling.");
    for (let i = data.queue.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [data.queue[i], data.queue[j]] = [data.queue[j], data.queue[i]];
    }
    return slashReply(interaction, "Queue shuffled.");
  }

  if (name === "clear") {
    if (!(await requireMusicControl(interaction))) return;
    const data = musicQueues.get(interaction.guild.id);
    if (!data?.queue.length) return slashReply(interaction, "The queue is already empty.");
    data.queue = [];
    return slashReply(interaction, "Queue cleared. The current song is still playing.");
  }

  if (name === "volume") {
    if (!(await requireMusicControl(interaction))) return;
    const level = interaction.options.getInteger("level", true);
    const data = getMusicData(interaction.guild.id);
    data.volume = level;
    const live = Boolean(data.resource?.volume);
    data.resource?.volume?.setVolume(level / 100);
    return slashReply(interaction, live || !data.current
      ? `Volume set to **${level}%**.`
      : `Volume saved at **${level}%**. This track can't be changed live, so it applies on the next song.`);
  }

  if (name === "remove") {
    if (!(await requireMusicControl(interaction))) return;
    const data = musicQueues.get(interaction.guild.id);
    const number = interaction.options.getInteger("number", true);
    if (!data?.queue.length) return slashReply(interaction, "The queue is empty.");
    if (number < 1 || number > data.queue.length) return slashReply(interaction, `Pick a number from 1 to ${data.queue.length}.`);
    const [removed] = data.queue.splice(number - 1, 1);
    return slashReply(interaction, `Removed **${removed.title}**.`);
  }
}

async function registerSlashCommands() {
  const payload = SLASH_COMMANDS.map((command) => command.toJSON());
  if (!client.application) {
    console.error("Application is not ready, so slash commands were not registered.");
    return;
  }
  await client.application.fetch().catch((error) => console.error("Could not refresh the application:", error.message));

  const guildCollection = await client.guilds.fetch().catch((error) => {
    console.error("Could not fetch servers:", error.message);
    return client.guilds.cache;
  });
  const guilds = [...guildCollection.values()];
  console.log(`Bot is in ${guilds.length} server(s): ${guilds.map((guild) => `${guild.name} (${guild.id})`).join(", ") || "none"}`);

  let registered = 0;
  for (const partial of guilds) {
    try {
      const guild = await client.guilds.fetch(partial.id);
      await guild.commands.set(payload);
      registered += 1;
      console.log(`Registered ${payload.length} slash commands in ${guild.name} (${guild.id}).`);
    } catch (error) {
      console.error(`Could not register commands in ${partial.name || partial.id}:`, error?.rawError || error?.message || error);
    }
  }

  if (registered > 0) {
    await client.application.commands.set([]);
    console.log("Cleared old global commands, including the old /dmrole.");
  } else {
    console.error("No server accepted the new commands. The bot must be in the server, and the invite must include the applications.commands scope. Restart the bot after it has joined.");
  }
}

client.once("ready", async () => {
  console.log("========================================");
  console.log(`Logged in as ${client.user.tag}`);
  console.log(`Servers: ${[...client.guilds.cache.values()].map((guild) => `${guild.name} (${guild.id})`).join(", ") || "none"}`);
  console.log("========================================");

  await loadFriendlyActivity();
  await loadFriendlySessions();
  try {
    await loadClubData();
  } catch (error) {
    console.error("Club data load failed:", error);
  }

  try {
    await registerSlashCommands();
  } catch (error) {
    console.error("Slash command registration failed:", error);
  }
  setTimeout(() => {
    registerSlashCommands().catch((error) => console.error("Slash command retry failed:", error));
  }, 20_000).unref();

  try {
    const fixedVoice = await client.channels.fetch(FIXED_VC_ID);
    if (fixedVoice && [ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(fixedVoice.type)) {
      const connection = await connectToVoice(fixedVoice);
      const music = getMusicData(GUILD_ID);
      music.connection = connection;
      connection.subscribe(music.player);
      console.log(`Auto-joined: ${fixedVoice.name}`);
    }
  } catch (error) {
    console.warn("Auto-join skipped:", error.message);
  }

  setTimeout(() => checkFriendlyInactivity().catch(console.error), 30_000).unref();
  setInterval(() => checkFriendlyInactivity().catch(console.error), DAY_MS).unref();
  console.log("erts United Bot v5 ready. Slash commands are registered.");
});

client.on("guildCreate", (guild) => {
  console.log(`Joined ${guild.name} (${guild.id}). Registering slash commands.`);
  registerSlashCommands().catch((error) => console.error("Slash command registration failed:", error));
});

setInterval(() => {
  cleanupPendingRobloxRequests();
  const now = Date.now();
  for (const [userId, pending] of pendingMusicPicks) {
    if (pending.expiresAt <= now) pendingMusicPicks.delete(userId);
  }
}, 60_000).unref();

client.on("error", (error) => console.error("Discord client error:", error));
process.on("unhandledRejection", (error) => console.error("Unhandled rejection:", error));
process.on("uncaughtException", (error) => console.error("Uncaught exception:", error));

console.log("Starting erts United Bot...");
client.login(TOKEN).catch((error) => {
  console.error("Login failed:", error);
  process.exit(1);
});
