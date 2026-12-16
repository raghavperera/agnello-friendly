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

// Concurrent helper for fast DMs (respects Discord rate limits better)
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
  let changed = false;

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
      `âš ï¸ **erts United Friendly Activity Reminder**\n\n` +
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

  reminded = results.filter(r => r.status === "fulfilled").length;
  failed = results.filter(r => r.status === "rejected").length;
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
    ? ` Â· Sub: ${subs.map((entry) => `<@${entry.userId}>`).join(", ")}`
    : "";
  return `**${POSITION_LABELS[position] || position}:** ${primary}${substituteText}`;
}

function formatNeedAdd(state) {
  if (!state.needsAdd?.length) return "None";
  const shown = state.needsAdd.slice(0, 10).map((entry) => `â€¢ <@${entry.userId}> Â· \`${entry.robloxUsername}\``);
  if (state.needsAdd.length > 10) shown.push(`â€¢ +${state.needsAdd.length - 10} more`);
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
    .setTitle("âš½ erts United 7v7 Friendly")
    .setDescription(
      `**Formation:** \`${state.formation}\`\n` +
      `**Host:** <@${state.hostId}>\n\n` +
      positions.map((p) => getSlotText(state, p.key)).join("\n") +
      `\n\n**Unassigned Substitutes**\n` +
      (reserveOnly.length ? reserveOnly.map((e) => `â€¢ <@${e.userId}>`).join("\n") : "None") +
      `\n\n**âž• Need Added**\n${formatNeedAdd(state)}`
    )
    .setFooter({
      text: `${filled}/7 filled${open.length ? ` Â· Open: ${open.join(", ")}` : " Â· Lineup complete"}`,
    });

  if (state.linkSent) {
    embed.setFooter({ text: "Link sent Â· Results panel active below" });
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
          .setLabel(`${position.label}${filled ? " âœ“" : ""}`)
          .setStyle(filled ? ButtonStyle.Success : ButtonStyle.Primary)
      );
    }
    rows.push(row);
  }

  rows.push(
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`needadd:${state.messageId}`).setLabel("âž• Need Add").setStyle(ButtonStyle.Secondary),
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

// ============================================================
// ROBLOX USERNAME VERIFICATION
// ============================================================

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

// ============================================================
// FRIENDLY DMS + ROBLOX LINK + RESULTS PANEL
// ============================================================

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
      `âš½ **A friendly is starting in erts United!**\n\n` +
      `**Channel:** <#${state.channelId}>\n` +
      `**Open positions (${open.length}/7):** ${open.length ? open.join(", ") : "None"}\n` +
      `**Formation:** ${state.formation}\n` +
      `${activityLine}\n\n` +
      `Click a position button in the channel to claim it.\n` +
      `${channelUrl}\n` +
      `Invite: ${INVITE_LINK}`
    );
  });

  const sent = results.filter(r => r.status === "fulfilled").length;
  const failed = results.filter(r => r.status === "rejected").length;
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
    .setTitle("ðŸ“‹ erts United Friendly Results")
    .setDescription(`**erts United ${result.home} - ${result.away} ${result.opponent || "Opponent"}**`)
    .addFields(
      { name: "Opponent", value: result.opponent || "Not set", inline: true },
      { name: "Formation", value: state.formation, inline: true },
      { name: "Status", value: result.reportMessageId ? "Report posted" : "Awaiting final result", inline: true },
      { name: "Goal scorers", value: (result.scorers || "Not recorded").slice(0, 1024) },
      { name: "Assists", value: (result.assists || "Not recorded").slice(0, 1024) },
      { name: "Man of the Match", value: (result.motm || "Not recorded").slice(0, 1024) }
    )
    .setFooter({ text: "Friendly Hosters only Â· Use buttons to update" });
}

function buildResultsComponents(state) {
  const result = state.result;
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`score:${state.messageId}:home`).setLabel(`+1 erts (${result.home})`).setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`score:${state.messageId}:away`).setLabel(`+1 Opponent (${result.away})`).setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`score:${state.messageId}:details`).setLabel("Edit details").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`score:${state.messageId}:publish`).setLabel("Publish result").setStyle(ButtonStyle.Secondary)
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
  const outcomeText = outcome === "WIN" ? "ðŸ† ERTS UNITED WIN" : outcome === "LOSS" ? "âŒ ERTS UNITED LOSS" : "ðŸ¤ MATCH DRAW";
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
    .setFooter({ text: "erts United Â· Official Friendly Report" })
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

  await saveFriendlySessions();
  await updateResultsPanel(state);
  await interaction.reply({ content: `âœ… Match report posted in <#${RESULTS_CHANNEL_ID}>.`, ephemeral: true });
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

// ============================================================
// FRIENDLY INTERACTION HANDLER
// ============================================================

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
    await interaction.reply({ content: "âœ… Match details updated.", ephemeral: true });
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
      await interaction.user.send("âš½ **erts United Need Add**\nReply with your Roblox username only. It will be verified and added. Expires in 10 minutes.");
      await interaction.reply({ content: "ðŸ“© Check your DMs and reply with your Roblox username.", ephemeral: true });
    } catch {
      pendingRobloxRequests.delete(interaction.user.id);
      await interaction.reply({ content: "Couldn't DM you. Enable DMs from this server and try again.", ephemeral: true });
    }
    return;
  }

  if (kind === "end" && interaction.isButton()) {
    if (!host) return interaction.reply({ content: "Only a Friendly Hoster can end this.", ephemeral: true });
    await interaction.reply({ content: "ðŸ Friendly ended.", ephemeral: true });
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
    await interaction.update({ content: `âœ… Formation changed to **${formation}**.`, components: [] });
    return;
  }

  if (kind === "hostplayer" && interaction.isStringSelectMenu()) {
    if (!host) return interaction.reply({ content: "Only Friendly Hosters can manage players.", ephemeral: true });
    const action = parts[2];
    const userId = interaction.values[0];
    if (action === "remove") {
      removePlayerFromState(state, userId);
      await updateFriendlyPanel(state);
      await interaction.update({ content: `âœ… <@${userId}> removed.`, components: [], allowedMentions: { parse: [] } });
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
    await interaction.update({ content: `âœ… Position updated for <@${userId}>.`, components: [], allowedMentions: { parse: [] } });
    return;
  }

  if (kind === "score" && interaction.isButton()) {
    if (!host) return interaction.reply({ content: "Only Friendly Hosters can change results.", ephemeral: true });
    const action = parts[2];
    if (action === "home") state.result.home = Math.min(99, state.result.home + 1);
    if (action === "away") state.result.away = Math.min(99, state.result.away + 1);
    if (action === "details") return openResultsModal(interaction, state);
    if (action === "publish") return publishFriendlyResult(state, interaction);
    await updateResultsPanel(state);
    await interaction.reply({ content: `Score: **erts United ${state.result.home} - ${state.result.away} ${state.result.opponent || "Opponent"}**`, ephemeral: true });
    return;
  }
}

client.on("interactionCreate", async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      await handleSlashCommand(interaction);
      return;
    }
    await handleFriendlyInteraction(interaction);
  } catch (error) {
    console.error("Interaction error:", error);
    if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
      await interaction.reply({ content: "Something went wrong. Check the Render logs.", ephemeral: true }).catch(() => {});
    }
  }
});

async function endFriendlyState(state, purgeChannel) {
  activeFriendlies.delete(state.channelId);
  for (const [userId, request] of pendingRobloxRequests) {
    if (request.channelId === state.channelId) pendingRobloxRequests.delete(userId);
  }
  if (state.message) {
    await state.message.edit({ content: "ðŸ **This friendly has ended.**", embeds: [], components: [], allowedMentions: { parse: [] } }).catch(() => {});
  }
  if (state.resultsPanelMessage) {
    await state.resultsPanelMessage.edit({ content: "ðŸ **Results locked.**", embeds: [], components: [] }).catch(() => {});
  }
  await saveFriendlySessions();
  if (purgeChannel) await purgeChannelMessages(state.channelId);
}

// ============================================================
// MESSAGE HELPERS + PROFANITY FILTER
// ============================================================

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

function extractRoleMessage(message, role) {
  const token = `<@&${role.id}>`;
  const index = message.content.indexOf(token);
  return index === -1 ? "" : message.content.slice(index + token.length).trim();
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
    await message.reply("That Need Add request expired. Click **âž• Need Add** again in the friendly.");
    return true;
  }

  const username = message.content.trim();
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
    await message.reply("Send a Roblox username only (3â€“20 letters, numbers, or underscores).");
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
    await recordFriendlyParticipation(message.author, state);
    await updateFriendlyPanel(state);
    await message.reply(`âœ… Verified **${robloxUser.name}** and added you to **Need Added**.`);
  });
  return true;
}

// ============================================================
// MUSIC SYSTEM (unchanged core, kept for completeness)
// ============================================================

function getMusicData(guildId) {
  if (!musicQueues.has(guildId)) {
    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    const data = { queue: [], current: null, loop: false, skipCurrent: false, player, connection: null, textChannel: null };

    player.on(AudioPlayerStatus.Idle, async () => {
      const current = musicQueues.get(guildId);
      if (!current) return;
      if (current.loop && current.current && !current.skipCurrent) {
        try { await playMusicTrack(guildId, current.current); } catch { current.current = null; await playNextTrack(guildId); }
        return;
      }
      current.skipCurrent = false;
      current.current = null;
      await playNextTrack(guildId);
    });

    player.on("error", async () => {
      const current = musicQueues.get(guildId);
      if (!current) return;
      current.current = null;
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

async function getTrackFromQuery(query) {
  const validation = play.yt_validate(query);
  if (validation === "video") {
    const info = await play.video_info(query);
    return { title: info.video_details?.title || "Unknown", url: info.video_details?.url || query };
  }
  const results = await play.search(query, { limit: 1 });
  if (!results?.length || !results[0].url) throw new Error("No match found.");
  return { title: results[0].title || "Unknown", url: results[0].url };
}

async function playMusicTrack(guildId, track) {
  const data = getMusicData(guildId);
  if (!data.connection) throw new Error("Not connected to voice.");
  const stream = await play.stream(track.url, { quality: 2, discordPlayerCompatibility: true });
  const resource = createAudioResource(stream.stream, { inputType: stream.type });
  data.current = track;
  data.player.play(resource);
  data.connection.subscribe(data.player);
}

async function playNextTrack(guildId) {
  const data = musicQueues.get(guildId);
  if (!data) return;
  const track = data.queue.shift();
  if (!track) { data.current = null; return; }
  try {
    await playMusicTrack(guildId, track);
    if (data.textChannel) await data.textChannel.send(`â–¶ï¸ Now playing: **${track.title}**`);
  } catch {
    data.current = null;
    if (data.textChannel) await data.textChannel.send("âš ï¸ Couldn't stream that track.").catch(() => {});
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

// ============================================================
// MESSAGES: PROFANITY FILTER + ROBLOX DM REPLIES
// ============================================================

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
// SLASH COMMANDS
// ============================================================

const SLASH_COMMANDS = [
  new SlashCommandBuilder()
    .setName("friendly")
    .setDescription("Start a 7v7 friendly panel and DM the club"),
  new SlashCommandBuilder()
    .setName("friendly-link")
    .setDescription("DM the lineup the Roblox link and open the results panel")
    .addStringOption((option) => option.setName("link").setDescription("Roblox game link").setRequired(false)),
  new SlashCommandBuilder()
    .setName("friendly-end")
    .setDescription("End the friendly in this channel and clear it"),
  new SlashCommandBuilder()
    .setName("lineup")
    .setDescription("Show the current friendly lineup"),
  new SlashCommandBuilder()
    .setName("activity")
    .setDescription("Friendly activity records")
    .addSubcommand((sub) => sub
      .setName("view")
      .setDescription("View a player's friendly record")
      .addUserOption((option) => option.setName("player").setDescription("Player to check")))
    .addSubcommand((sub) => sub.setName("scan").setDescription("Run the 14-day inactivity DM scan"))
    .addSubcommand((sub) => sub.setName("list").setDescription("List recorded players"))
    .addSubcommand((sub) => sub
      .setName("test")
      .setDescription("Send a test reminder DM")
      .addUserOption((option) => option.setName("player").setDescription("Player").setRequired(true))),
  new SlashCommandBuilder()
    .setName("result")
    .setDescription("Open the results panel, or post a quick result")
    .addStringOption((option) => option.setName("opponent").setDescription("Other team"))
    .addStringOption((option) => option.setName("score").setDescription("Example: 3-1"))
    .addStringOption((option) => option
      .setName("outcome")
      .setDescription("win, draw, or loss")
      .addChoices(
        { name: "Win", value: "WIN" },
        { name: "Draw", value: "DRAW" },
        { name: "Loss", value: "LOSS" },
      )),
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
  new SlashCommandBuilder()
    .setName("dm-all")
    .setDescription("DM every club member")
    .addStringOption((option) => option.setName("message").setDescription("DM text").setRequired(true)),
  new SlashCommandBuilder()
    .setName("join-vc")
    .setDescription("Join the club voice channel"),
  new SlashCommandBuilder()
    .setName("play")
    .setDescription("Play a song or add it to the queue")
    .addStringOption((option) => option.setName("query").setDescription("Song name or YouTube URL").setRequired(true)),
  new SlashCommandBuilder().setName("skip").setDescription("Skip the current song"),
  new SlashCommandBuilder().setName("stop").setDescription("Stop music and clear the queue"),
  new SlashCommandBuilder().setName("loop").setDescription("Toggle looping the current song"),
  new SlashCommandBuilder().setName("queue").setDescription("Show the music queue"),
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
        .map((record) => `â€¢ <@${record.userId}> Â· **${record.friendlyCount || 0}** Â· last: ${formatRelative(record.lastFriendlyAt)}`);
      return slashReply(interaction, rows.length ? `**Friendly activity**\n${rows.join("\n")}` : "No friendly activity has been recorded yet.");
    }
    const player = interaction.options.getUser("player");
    const targetId = player?.id || interaction.user.id;
    const member = player
      ? await interaction.guild.members.fetch(player.id).catch(() => null)
      : interaction.member;
    const record = friendlyActivity[targetId];
    const days = getInactiveDays(targetId, member?.joinedTimestamp);
    const away = record?.absenceUntil && record.absenceUntil > Date.now()
      ? `\nAway until ${formatRelative(record.absenceUntil)}.`
      : "";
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
    const embed = new EmbedBuilder()
      .setColor(0x263b70)
      .setTitle("erts United")
      .setDescription(text)
      .setFooter({ text: interaction.user.tag })
      .setTimestamp();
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
    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) return slashReply(interaction, "Join a voice channel first.");
    await interaction.deferReply({ ephemeral: true });
    try {
      const data = getMusicData(interaction.guild.id);
      if (!data.connection || data.connection.state.status === VoiceConnectionStatus.Destroyed) {
        data.connection = await connectToVoice(voiceChannel);
        data.connection.subscribe(data.player);
      } else if (data.connection.joinConfig.channelId !== voiceChannel.id) {
        data.connection = await connectToVoice(voiceChannel);
        data.connection.subscribe(data.player);
      }
      data.textChannel = interaction.channel;
      const track = await getTrackFromQuery(query);
      const wasPlaying = Boolean(data.current);
      data.queue.push(track);
      if (!wasPlaying) {
        await playNextTrack(interaction.guild.id);
        return slashReply(interaction, `Queued **${track.title}**.`);
      }
      return slashReply(interaction, `Added **${track.title}** to the queue.`);
    } catch (error) {
      console.error("Play command failed:", error);
      return slashReply(interaction, "Couldn't play that track. The source may be rate-limiting requests.");
    }
  }

  if (name === "skip") {
    const data = musicQueues.get(interaction.guild.id);
    if (!data?.current) return slashReply(interaction, "Nothing is playing.");
    data.skipCurrent = true;
    data.player.stop();
    return slashReply(interaction, "Skipped.");
  }

  if (name === "stop") {
    const data = musicQueues.get(interaction.guild.id);
    if (!data) return slashReply(interaction, "Nothing is playing.");
    data.queue = [];
    data.current = null;
    data.loop = false;
    data.skipCurrent = true;
    data.player.stop();
    return slashReply(interaction, "Music stopped and the queue was cleared.");
  }

  if (name === "loop") {
    const data = getMusicData(interaction.guild.id);
    data.loop = !data.loop;
    return slashReply(interaction, data.loop ? "Loop is on." : "Loop is off.");
  }

  if (name === "queue") {
    const data = musicQueues.get(interaction.guild.id);
    if (!data || (!data.current && !data.queue.length)) return slashReply(interaction, "Queue is empty.");
    let output = data.current ? `Now playing: **${data.current.title}**\n\n` : "";
    output += data.queue.length ? data.queue.map((track, index) => `**${index + 1}.** ${track.title}`).join("\n") : "No songs waiting.";
    return slashReply(interaction, output);
  }
}

async function registerSlashCommands() {
  const payload = SLASH_COMMANDS.map((command) => command.toJSON());
  await client.application.commands.set([]);
  console.log("Cleared old global commands, including the old /dmrole.");

  const guilds = [...client.guilds.cache.values()];
  if (!guilds.length) {
    console.error("Bot is not in any server, so slash commands were not registered.");
    return;
  }
  if (!client.guilds.cache.has(GUILD_ID)) {
    console.warn(`Configured server ${GUILD_ID} was not found. Registering commands in every server this bot is in.`);
  }
  for (const guild of guilds) {
    await guild.commands.set(payload);
    console.log(`Registered ${payload.length} slash commands in ${guild.name} (${guild.id}).`);
  }
}

// ============================================================
// STARTUP
// ============================================================

client.once("ready", async () => {
  console.log("========================================");
  console.log(`Logged in as ${client.user.tag}`);
  console.log(`Servers: ${[...client.guilds.cache.values()].map((guild) => `${guild.name} (${guild.id})`).join(", ") || "none"}`);
  console.log("========================================");

  await loadFriendlyActivity();
  await loadFriendlySessions();

  try {
    await registerSlashCommands();
  } catch (error) {
    console.error("Slash command registration failed:", error);
  }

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
  console.log("erts United Bot ready. Slash commands are registered.");
});

setInterval(() => cleanupPendingRobloxRequests(), 60_000).unref();

client.on("error", (error) => console.error("Discord client error:", error));
process.on("unhandledRejection", (error) => console.error("Unhandled rejection:", error));
process.on("uncaughtException", (error) => console.error("Uncaught exception:", error));

console.log("Starting erts United Bot...");
client.login(TOKEN).catch((error) => {
  console.error("Login failed:", error);
  process.exit(1);
});
