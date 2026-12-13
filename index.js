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
  PermissionsBitField,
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
const PREFIX = "!";

// This ID is intentionally fixed. The older file had a typo in this ID.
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

// If you add a Render persistent disk mounted at /var/data, set these two
// environment variables to /var/data/friendly-activity.json and
// /var/data/friendly-sessions.json. The local defaults work, but reset on deploy.
const FRIENDLY_DB_FILE = process.env.FRIENDLY_DB_FILE || "./data/friendly-activity.json";
const FRIENDLY_SESSIONS_FILE = process.env.FRIENDLY_SESSIONS_FILE || "./data/friendly-sessions.json";

if (!TOKEN) {
  console.error("ERROR: TOKEN (or DISCORD_TOKEN) is missing from Render environment variables.");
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

// Every formation contains exactly seven starting positions, including GK.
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

const activeFriendlies = new Map(); // channel ID -> friendly state
const friendlyLocks = new Map();
const pendingRobloxRequests = new Map();
const musicQueues = new Map();

let friendlyActivity = { __meta: { trackingStartedAt: Date.now() } };
let activityWriteQueue = Promise.resolve();
let sessionsWriteQueue = Promise.resolve();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    // Keep the file from growing forever.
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
  let guild;
  try {
    guild = await client.guilds.fetch(GUILD_ID);
  } catch (error) {
    console.error("Friendly inactivity scan: target server fetch failed:", error.message);
    return null;
  }

  let members;
  try {
    members = await guild.members.fetch();
  } catch (error) {
    console.error("Friendly inactivity scan: member fetch failed:", error.message);
    return null;
  }

  const now = Date.now();
  const trackingStartedAt = friendlyActivity.__meta?.trackingStartedAt || now;
  let checked = 0;
  let reminded = 0;
  let failed = 0;
  let changed = false;

  for (const member of members.values()) {
    if (member.user.bot) continue;
    checked++;

    const record = friendlyActivity[member.id];
    const baseline = record?.lastFriendlyAt || Math.max(member.joinedTimestamp || trackingStartedAt, trackingStartedAt);
    if (now - baseline < FRIENDLY_INACTIVE_DAYS * DAY_MS) continue;
    if (record?.lastReminderAt && now - record.lastReminderAt < FRIENDLY_INACTIVE_DAYS * DAY_MS) continue;

    const days = Math.floor((now - baseline) / DAY_MS);
    try {
      await member.send(
        `⚠️ **erts United Friendly Activity Reminder**\n\n` +
        `Our records show that you have not claimed or registered a friendly for **${days} days**.\n\n` +
        `The club expects at least one friendly every two weeks. Continued inactivity may affect your place in the club or league roster.\n\n` +
        `Recorded friendlies: **${record?.friendlyCount || 0}**\n` +
        `Last recorded friendly: **${formatRelative(record?.lastFriendlyAt)}**\n\n` +
        `If this record is wrong, contact a Friendly Hoster.`
      );
      if (!friendlyActivity[member.id]) {
        friendlyActivity[member.id] = {
          userId: member.id,
          username: member.user.tag || member.user.username,
          friendlyCount: 0,
          lastFriendlyAt: null,
          friendlyIds: [],
          lastReminderAt: now,
        };
      } else {
        friendlyActivity[member.id].lastReminderAt = now;
      }
      changed = true;
      reminded++;
    } catch {
      failed++;
    }
    await delay(700);
  }

  if (changed) await saveFriendlyActivity();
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
  const primary = state.lineup[position] ? `<@${state.lineup[position]}>` : "**OPEN**";
  const subs = (state.substitutes || []).filter((entry) => entry.position === position);
  const substituteText = subs.length
    ? ` (Substitute: ${subs.map((entry) => `<@${entry.userId}>`).join(", ")})`
    : "";
  return `**${POSITION_LABELS[position] || position}:** ${primary}${substituteText}`;
}

function formatNeedAdd(state) {
  if (!state.needsAdd?.length) return "None";
  const shown = state.needsAdd.slice(0, 12).map((entry) => `• <@${entry.userId}> · Roblox: **${entry.robloxUsername}**`);
  if (state.needsAdd.length > 12) shown.push(`• +${state.needsAdd.length - 12} more player(s)`);
  return shown.join("\n");
}

function lineupIsComplete(state) {
  return getFormationPositions(state).every((position) => Boolean(state.lineup[position.key]));
}

function renderFriendlyContent(state, includePing = false) {
  const positions = getFormationPositions(state);
  const filled = positions.filter((position) => Boolean(state.lineup[position.key])).length;
  const open = positions.filter((position) => !state.lineup[position.key]).map((position) => position.label);
  const reserveOnly = (state.substitutes || []).filter((entry) => entry.position === "SUB");
  let content = `${includePing ? `@here <@&${FRIENDLY_HOSTER_ROLE_ID}>\n\n` : ""}`;
  content += `## ⚽ erts United 7v7 Friendly\n`;
  content += `**Formation:** ${state.formation}\n`;
  content += `**Host:** <@${state.hostId}>\n\n`;
  content += positions.map((position) => getSlotText(state, position.key)).join("\n");
  content += `\n\n**UNASSIGNED SUBSTITUTES**\n`;
  content += reserveOnly.length ? reserveOnly.map((entry) => `• <@${entry.userId}>`).join("\n") : "None";
  content += `\n\n**➕ NEED ADDED**\n${formatNeedAdd(state)}`;
  content += `\n\n**${filled}/7 starting positions filled**`;
  content += open.length ? `\n**Open positions (${open.length}):** ${open.join(", ")}` : "\n✅ **Starting lineup complete. A Friendly Hoster can send the Roblox link.**";
  if (state.linkSent) content += "\n📨 **Friendly link sent. Results panel is available below.**";
  return content;
}

function buildLineupComponents(state) {
  const positions = getFormationPositions(state);
  const rows = [];

  for (let index = 0; index < positions.length; index += 4) {
    const row = new ActionRowBuilder();
    for (const position of positions.slice(index, index + 4)) {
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
          { label: "Change formation", value: "formation", description: "Choose a different 7v7 formation" },
          { label: "Move / substitute a player", value: "move", description: "Change a player's position or put them on the bench" },
          { label: "Remove a player", value: "remove", description: "Remove a player from this friendly" }
        )
    )
  );

  return rows;
}

async function updateFriendlyPanel(state, includePing = false) {
  if (!state.message) {
    const channel = await client.channels.fetch(state.channelId);
    if (!channel?.isTextBased()) throw new Error("Friendly channel is unavailable.");
    state.message = await channel.messages.fetch(state.messageId);
  }
  await state.message.edit({
    content: renderFriendlyContent(state, includePing),
    components: buildLineupComponents(state),
    allowedMentions: { parse: [], users: [], roles: [] },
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
      console.warn(`Could not restore friendly session ${data.messageId}:`, error.message);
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

  // Send once to obtain the Discord message ID, then attach buttons that include it.
  const message = await channel.send({
    content: renderFriendlyContent(state, true),
    components: [],
    allowedMentions: { parse: ["everyone"], roles: [FRIENDLY_HOSTER_ROLE_ID] },
  });
  state.messageId = message.id;
  state.message = message;
  await state.message.edit({
    content: renderFriendlyContent(state),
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

  let sent = 0;
  let failed = 0;
  const channelUrl = `https://discord.com/channels/${state.guildId}/${state.channelId}`;
  const open = getFormationPositions(state).filter((position) => !state.lineup[position.key]).map((position) => position.label);

  for (const member of members.values()) {
    if (member.user.bot) continue;
    const days = getInactiveDays(member.id, member.joinedTimestamp);
    const lastDate = friendlyActivity[member.id]?.lastFriendlyAt;
    const activityLine = lastDate ? `Your last recorded friendly was ${days} day(s) ago.` : `You have no friendly recorded yet; tracking for you is ${days} day(s).`;
    const text =
      `⚽ **A friendly is starting in erts United!**\n\n` +
      `**Friendly channel:** <#${state.channelId}>\n` +
      `**Open positions (${open.length}/7):** ${open.length ? open.join(", ") : "None"}\n` +
      `**Formation:** ${state.formation}\n` +
      `${activityLine}\n\n` +
      `Open the channel to claim a position. If your position is full, you can join as a substitute using its button.\n\n` +
      `${channelUrl}\n` +
      `Server invite: ${INVITE_LINK}`;
    try {
      await member.send(text);
      sent++;
    } catch {
      failed++;
    }
    await delay(400);
  }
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
  return new EmbedBuilder()
    .setColor(0x263b70)
    .setTitle("📋 erts United Friendly Results")
    .setDescription(`**erts United ${result.home} - ${result.away} ${result.opponent || "Opponent"}**\n\nOnly Friendly Hosters can change this panel.`)
    .addFields(
      { name: "Opponent", value: result.opponent || "Not set", inline: true },
      { name: "Formation", value: state.formation, inline: true },
      { name: "Status", value: result.reportMessageId ? "Report posted" : "Awaiting final result", inline: true },
      { name: "Goal scorers", value: (result.scorers || "Not recorded").slice(0, 1024) },
      { name: "Assists", value: (result.assists || "Not recorded").slice(0, 1024), inline: true },
      { name: "Man of the Match", value: (result.motm || "Not recorded").slice(0, 1024), inline: true }
    )
    .setFooter({ text: "Use +1 buttons to update the score, then publish the report." });
}

function buildResultsComponents(state) {
  const result = state.result;
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`score:${state.messageId}:home`).setLabel(`+1 erts (${result.home})`).setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`score:${state.messageId}:away`).setLabel(`+1 Opponent (${result.away})`).setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`score:${state.messageId}:details`).setLabel("Edit match details").setStyle(ButtonStyle.Primary),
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
        content: "📊 **Match result tracker** · Friendly Hosters only can make changes.",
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
    { id: "opponent", label: "Other team", placeholder: "Opponent team name", value: state.result.opponent, required: true },
    { id: "scorers", label: "Goal scorers", placeholder: "Example: Player A (2), Player B (1)", value: state.result.scorers, required: false, style: TextInputStyle.Paragraph },
    { id: "assists", label: "Assists", placeholder: "Example: Player A assisted Player B", value: state.result.assists, required: false, style: TextInputStyle.Paragraph },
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
    if (field.value && field.value !== "Not recorded") input.setValue(field.value.slice(0, field.id === "opponent" || field.id === "motm" ? 100 : 900));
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
      { name: "Assists", value: (result.assists || "Not recorded").slice(0, 1024), inline: true },
      { name: "Man of the Match", value: (result.motm || "Not recorded").slice(0, 1024), inline: true },
      { name: "Friendly channel", value: `[Open friendly channel](https://discord.com/channels/${state.guildId}/${state.channelId})` }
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

  await saveFriendlySessions();
  await updateResultsPanel(state);
  await interaction.reply({ content: `✅ Match report posted in <#${RESULTS_CHANNEL_ID}>. The score is ${outcome}.`, ephemeral: true });
}

async function sendFriendlyLink(message, state, suppliedLink) {
  const robloxLink = suppliedLink || DEFAULT_ROBLOX_LINK;
  if (!robloxLink || !isValidRobloxLink(robloxLink)) {
    await safeReply(message, "Send a valid Roblox link: `!friendlylink https://www.roblox.com/games/...` or set FRIENDLY_GAME_LINK in Render.");
    return;
  }
  if (!lineupIsComplete(state)) {
    await safeReply(message, "❌ Fill all seven starting positions before sending the friendly link.");
    return;
  }

  state.linkSent = true;
  state.robloxLink = robloxLink;
  const roster = getRosterIds(state);
  let sent = 0;
  let failed = 0;
  const channelUrl = `https://discord.com/channels/${state.guildId}/${state.channelId}`;

  for (const userId of roster) {
    try {
      const member = await message.guild.members.fetch(userId);
      const days = getInactiveDays(userId, member.joinedTimestamp);
      const last = friendlyActivity[userId]?.lastFriendlyAt
        ? `Your last recorded friendly was ${days} day(s) ago.`
        : `You have no friendly recorded yet; tracking for you is ${days} day(s).`;
      await member.send(
        `⚽ **erts United Friendly is ready!**\n\n` +
        `**Roblox friendly link:** ${robloxLink}\n` +
        `**Friendly channel:** <#${state.channelId}>\n` +
        `${channelUrl}\n\n` +
        `**Formation:** ${state.formation}\n` +
        `${last}\n\n` +
        `Be ready and check the lineup. Server invite: ${INVITE_LINK}`
      );
      sent++;
    } catch {
      failed++;
    }
    await delay(350);
  }

  await updateFriendlyPanel(state);
  await updateResultsPanel(state);
  await safeReply(message, `✅ Roblox friendly link sent to **${sent}** lineup player(s). Failed DMs: **${failed}**.\n📋 The host-only results panel is now active below.`);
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

  // Keep players in the same position when that position exists in the new formation.
  for (const position of FORMATIONS[formation]) {
    if (oldLineup[position]) {
      newLineup[position] = oldLineup[position];
      placed.add(oldLineup[position]);
    }
  }

  // Fill newly available positions with the remaining starters.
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
        // Switching into an occupied position swaps the two starters.
        state.lineup[oldPosition] = targetPrimary;
      } else {
        state.lineup[oldPosition] = null;
      }
      state.lineup[positionKey] = userId;
      state.substitutes = state.substitutes.filter((entry) => entry.userId !== userId && entry.userId !== targetPrimary);
    } else {
      if (current?.type === "substitute" || current?.type === "needadd") removePlayerFromState(state, userId);
      if (targetPrimary) {
        // A second person clicking a filled slot becomes that position's substitute.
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
    await interaction.reply({ content: "There are no players in this friendly yet.", ephemeral: true });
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
    content: action === "remove" ? "Choose the player to remove." : "Choose the player to move or substitute.",
    components: [new ActionRowBuilder().addComponents(menu)],
    ephemeral: true,
  });
}

async function handleFriendlyInteraction(interaction) {
  if (!interaction.inGuild() || interaction.guildId !== GUILD_ID) return;

  // Result details modal.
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
    await interaction.reply({ content: "This friendly panel is no longer active.", ephemeral: true }).catch(() => {});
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
      await interaction.user.send("⚽ **erts United Need Add**\nReply to this DM with your Roblox username only. I will verify it and add you to the friendly's Need Add list. This request expires in 10 minutes.");
      await interaction.reply({ content: "📩 I sent you a DM. Reply with your Roblox username there.", ephemeral: true });
    } catch {
      pendingRobloxRequests.delete(interaction.user.id);
      await interaction.reply({ content: "I couldn't DM you. Enable DMs from this server and click Need Add again.", ephemeral: true });
    }
    return;
  }

  if (kind === "end" && interaction.isButton()) {
    if (!host) return interaction.reply({ content: "Only a Friendly Hoster can end this friendly.", ephemeral: true });
    await interaction.reply({ content: "🏁 Friendly ended. The lineup and result controls are now closed.", ephemeral: true });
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
      await interaction.reply({ content: "Choose the new formation. Current players will be kept where possible.", components: [new ActionRowBuilder().addComponents(menu)], ephemeral: true });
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
      await interaction.update({ content: `✅ <@${userId}> was removed from this friendly.`, components: [], allowedMentions: { parse: [] } });
      return;
    }

    const menu = new StringSelectMenuBuilder()
      .setCustomId(`hostdestination:${state.messageId}:${userId}`)
      .setPlaceholder("Choose the new position")
      .addOptions([
        ...getFormationPositions(state).map((position) => ({ label: position.label, value: position.key })),
        { label: "Unassigned substitute", value: "SUB" },
      ]);
    await interaction.update({ content: `Choose where <@${userId}> should go. If the position is occupied, the current starter becomes that position's substitute.`, components: [new ActionRowBuilder().addComponents(menu)], allowedMentions: { parse: [] } });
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
    if (!host) return interaction.reply({ content: "Only Friendly Hosters can change the results panel.", ephemeral: true });
    const action = parts[2];
    if (action === "home") state.result.home = Math.min(99, state.result.home + 1);
    if (action === "away") state.result.away = Math.min(99, state.result.away + 1);
    if (action === "details") return openResultsModal(interaction, state);
    if (action === "publish") return publishFriendlyResult(state, interaction);
    await updateResultsPanel(state);
    await interaction.reply({ content: `Score updated: **erts United ${state.result.home} - ${state.result.away} ${state.result.opponent || "Opponent"}**.`, ephemeral: true });
    return;
  }
}

client.on("interactionCreate", async (interaction) => {
  try {
    await handleFriendlyInteraction(interaction);
  } catch (error) {
    console.error("Friendly interaction error:", error);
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
    await state.message.edit({ content: "🏁 **This friendly has ended.**", components: [], allowedMentions: { parse: [] } }).catch(() => {});
  }
  if (state.resultsPanelMessage) {
    await state.resultsPanelMessage.edit({ content: "🏁 **This friendly has ended. Results are locked.**", components: [] }).catch(() => {});
  }
  await saveFriendlySessions();
  if (purgeChannel) await purgeChannelMessages(state.channelId);
}

// ============================================================
// MESSAGE HELPERS + PROFANITY FILTER
// ============================================================

function isTargetGuildMessage(message) {
  return Boolean(message.guildId && message.guildId === GUILD_ID);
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

// Set PROFANITY_WORDS in Render to add or replace words, separated by commas.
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
    await message.reply("That Need Add request expired. Go back to the friendly and click **➕ Need Add** again.");
    return true;
  }

  const username = message.content.trim();
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
    await message.reply("Send a Roblox username only. It must be 3 to 20 letters, numbers, or underscores.");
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
      console.error("Roblox username verification failed:", error);
      await message.reply("I couldn't reach Roblox to verify that username. Try again in a moment.");
      return;
    }
    if (!robloxUser) {
      await message.reply("I couldn't find that Roblox username. Check the spelling and try again.");
      return;
    }

    const guild = await client.guilds.fetch(request.guildId);
    const member = await guild.members.fetch(message.author.id).catch(() => null);
    if (!member) {
      await message.reply("You need to be in the erts United Discord server to join this friendly.");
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
    await message.reply(`✅ Verified Roblox account **${robloxUser.name}** and added you to the friendly's **Need Added** list. A hoster can assign you a position.`);
  });
  return true;
}

// ============================================================
// MUSIC SYSTEM
// ============================================================

function getMusicData(guildId) {
  if (!musicQueues.has(guildId)) {
    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    const data = {
      queue: [],
      current: null,
      loop: false,
      skipCurrent: false,
      player,
      connection: null,
      textChannel: null,
    };

    player.on(AudioPlayerStatus.Idle, async () => {
      const current = musicQueues.get(guildId);
      if (!current) return;
      if (current.loop && current.current && !current.skipCurrent) {
        try {
          await playMusicTrack(guildId, current.current);
        } catch (error) {
          console.error("Music loop failed:", error);
          current.current = null;
          await playNextTrack(guildId);
        }
        return;
      }
      current.skipCurrent = false;
      current.current = null;
      await playNextTrack(guildId);
    });

    player.on("error", async (error) => {
      console.error("Music player error:", error);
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
  if (![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(channel.type)) {
    throw new Error("That is not a voice channel.");
  }

  const existing = getVoiceConnection(channel.guild.id);
  if (existing && existing.joinConfig.channelId !== channel.id) existing.destroy();

  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId: channel.guild.id,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: true,
    selfMute: false,
  });
  await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
  return connection;
}

async function getTrackFromQuery(query) {
  const validation = play.yt_validate(query);
  if (validation === "video") {
    const info = await play.video_info(query);
    return { title: info.video_details?.title || "Unknown title", url: info.video_details?.url || query };
  }
  const results = await play.search(query, { limit: 1 });
  if (!results?.length || !results[0].url) throw new Error("No matching track found.");
  return { title: results[0].title || "Unknown title", url: results[0].url };
}

async function playMusicTrack(guildId, track) {
  const data = getMusicData(guildId);
  if (!data.connection) throw new Error("Bot is not connected to voice.");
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
  if (!track) {
    data.current = null;
    return;
  }
  try {
    await playMusicTrack(guildId, track);
    if (data.textChannel) await data.textChannel.send(`▶️ Now playing: **${track.title}**`);
  } catch (error) {
    console.error("Music playback failed:", error);
    data.current = null;
    if (data.textChannel) await data.textChannel.send("⚠️ I couldn't stream that track. The source may be rate-limiting requests.").catch(() => {});
    await playNextTrack(guildId);
  }
}

// ============================================================
// CHANNEL PURGE
// ============================================================

async function purgeChannelMessages(channelId) {
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased() || !channel.messages || typeof channel.bulkDelete !== "function") return;
  const fourteenDays = 14 * DAY_MS;
  let batches = 0;

  while (batches < 50) {
    batches++;
    const messages = await channel.messages.fetch({ limit: 100 }).catch(() => null);
    if (!messages?.size) break;
    const recent = messages.filter((message) => message.deletable && Date.now() - message.createdTimestamp < fourteenDays);
    const old = messages.filter((message) => message.deletable && Date.now() - message.createdTimestamp >= fourteenDays);
    let deleted = false;

    if (recent.size) {
      try {
        await channel.bulkDelete(recent, true);
        deleted = true;
      } catch (error) {
        console.warn("Bulk delete failed, falling back to individual deletes:", error.message);
        for (const message of recent.values()) {
          await message.delete().then(() => { deleted = true; }).catch(() => {});
          await delay(150);
        }
      }
    }
    for (const message of old.values()) {
      await message.delete().then(() => { deleted = true; }).catch(() => {});
      await delay(200);
    }
    if (!deleted || messages.size < 100) break;
  }
}

// ============================================================
// PREFIX COMMANDS + DM HANDLING + PROFANITY FILTER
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
        content: `<@${message.author.id}> please keep the chat respectful. Swearing is not allowed here.`,
        allowedMentions: { users: [message.author.id] },
      }).catch(() => null);
      if (warning) setTimeout(() => warning.delete().catch(() => {}), 5_000).unref();
      return;
    }

    if (!message.content.startsWith(PREFIX)) return;
    const args = message.content.slice(PREFIX.length).trim().split(/\s+/).filter(Boolean);
    const command = (args.shift() || "").toLowerCase();
    if (!command) return;

    // HELP
    if (command === "help") {
      await safeReply(message, [
        "**erts United Bot Commands**",
        "",
        "**Friendlies**",
        "`!hostfriendly` or `!host friendly` · Start a friendly panel",
        "`!friendlylink <Roblox URL>` · DM the lineup and open the results panel",
        "`!endfriendly` or `!end friendly` · End and clear the friendly channel",
        "`!friendlycheck [@player]` · View friendly activity",
        "`!friendlycheck all` · View recorded players (Hosters)",
        "`!friendlycheck scan` · Run the 14-day reminder scan (Hosters)",
        "`!friendlycheck test @player` · Send a test DM (Hosters)",
        "`!result <opponent> <score> <win/draw/loss> [details]` · Post a quick result",
        "",
        "**Server tools**",
        "`!dmrole @role <message>` · DM members with a role",
        "`!dmall <message>` · DM all server members",
        "`!joinvc` · Join the configured voice channel",
        "",
        "**Music**",
        "`!play <song or YouTube URL>`, `!skip`, `!stop`, `!loop`, `!queue`",
        "",
        "The profanity filter is active. Friendly Hosters can manage the interactive panels.",
      ].join("\n"));
      return;
    }

    // HOST FRIENDLY
    if (command === "hostfriendly" || (command === "host" && args[0]?.toLowerCase() === "friendly")) {
      if (!isFriendlyHosterMessage(message)) {
        await safeReply(message, "❌ You need the Friendly Hoster role.");
        return;
      }
      if (!message.channel.isTextBased()) return;

      const existing = activeFriendlies.get(message.channel.id);
      if (existing) {
        await safeReply(message, "There is already an active friendly in this channel. Use the panel's End Friendly button or `!endfriendly` first.");
        return;
      }

      const state = await sendFriendlyInitialMessage(message.channel, message.author.id);
      activeFriendlies.set(message.channel.id, state);
      await saveFriendlySessions();
      await safeDeleteMessage(message);
      await sendLog(`⚽ Friendly started by ${message.author.tag} in <#${message.channel.id}> using the 3-2-1 formation.`);
      notifyGuildOfFriendly(state).catch((error) => console.error("Friendly DM broadcast failed:", error));
      return;
    }

    // FRIENDLY CHECK
    if (command === "friendlycheck") {
      const subcommand = args[0]?.toLowerCase();
      const mentioned = message.mentions.members.first();

      if (subcommand === "scan") {
        if (!isFriendlyHosterMessage(message)) return safeReply(message, "❌ Only Friendly Hosters can run an inactivity scan.");
        await safeReply(message, "⏳ Running the 14-day friendly inactivity scan...");
        const result = await checkFriendlyInactivity();
        if (!result) return safeReply(message, "❌ Scan failed. Check the Render logs and confirm Server Members Intent is enabled.");
        await safeReply(message, `✅ **Scan complete**\nMembers checked: **${result.checked}**\nReminders sent: **${result.reminded}**\nDMs failed or closed: **${result.failed}**`);
        return;
      }

      if (subcommand === "test") {
        if (!isFriendlyHosterMessage(message)) return safeReply(message, "❌ Only Friendly Hosters can send a test reminder.");
        if (!mentioned) return safeReply(message, "Usage: `!friendlycheck test @player`");
        try {
          await mentioned.send("🧪 **erts United Reminder Test**\n\nThis is a test DM. Your friendly activity record has not been changed.");
          await safeReply(message, `✅ Test DM sent to **${mentioned.user.tag}**.`);
        } catch {
          await safeReply(message, "❌ Couldn't DM that player. Their DMs may be closed.");
        }
        return;
      }

      if (subcommand === "all") {
        if (!isFriendlyHosterMessage(message)) return safeReply(message, "❌ Only Friendly Hosters can view the full activity list.");
        const rows = Object.values(friendlyActivity)
          .filter((record) => record?.userId)
          .sort((a, b) => (a.lastFriendlyAt || 0) - (b.lastFriendlyAt || 0))
          .slice(0, 25)
          .map((record) => `• <@${record.userId}> · **${record.friendlyCount || 0}** friendly/friendlies · last: ${formatRelative(record.lastFriendlyAt)}`);
        await safeReply(message, rows.length ? `**Friendly activity (first 25 records)**\n${rows.join("\n")}` : "No friendly activity has been recorded yet.");
        return;
      }

      const targetId = mentioned?.id || (/^\d{17,20}$/.test(subcommand || "") ? subcommand : message.author.id);
      const record = friendlyActivity[targetId];
      const targetName = targetId === message.author.id ? message.author.username : (mentioned?.displayName || `<@${targetId}>`);
      const days = getInactiveDays(targetId, mentioned?.joinedTimestamp || message.member?.joinedTimestamp);
      await safeReply(message,
        `📊 **Friendly record: ${targetName}**\n` +
        `Friendlies recorded: **${record?.friendlyCount || 0}**\n` +
        `Last friendly: **${formatRelative(record?.lastFriendlyAt)}**\n` +
        `Days since recorded participation: **${days}**\n` +
        `Requirement: claim or register at least one friendly every 14 days.`
      );
      return;
    }

    // SEND ROBLOX FRIENDLY LINK + ACTIVATE RESULTS TRACKER
    if (command === "friendlylink") {
      if (!isFriendlyHosterMessage(message)) return safeReply(message, "❌ You need the Friendly Hoster role.");
      const state = activeFriendlies.get(message.channel.id);
      if (!state) return safeReply(message, "❌ There is no active friendly panel in this channel.");
      await sendFriendlyLink(message, state, args[0]);
      return;
    }

    // END FRIENDLY
    if (command === "endfriendly" || (command === "end" && args[0]?.toLowerCase() === "friendly")) {
      if (!isFriendlyHosterMessage(message)) return safeReply(message, "❌ You need the Friendly Hoster role.");
      const state = activeFriendlies.get(message.channel.id);
      if (state) await endFriendlyState(state, false);
      await safeDeleteMessage(message);
      await purgeChannelMessages(message.channel.id);
      return;
    }

    // DM ROLE
    if (command === "dmrole") {
      if (!isFriendlyHosterMessage(message)) return safeReply(message, "❌ You need the Friendly Hoster role.");
      const role = message.mentions.roles.first();
      if (!role) return safeReply(message, "Usage: `!dmrole @role your message here`");
      const dmText = extractRoleMessage(message, role);
      if (!dmText) return safeReply(message, "❌ Add a message after the role mention.");
      const members = await message.guild.members.fetch();
      let sent = 0;
      let failed = 0;
      for (const member of members.values()) {
        if (member.user.bot || !member.roles.cache.has(role.id)) continue;
        try { await member.send(dmText); sent++; } catch { failed++; }
        await delay(350);
      }
      await safeReply(message, `✅ Sent to **${sent}** member(s). Failed: **${failed}**.`);
      return;
    }

    // DM ALL
    if (command === "dmall") {
      if (!isFriendlyHosterMessage(message)) return safeReply(message, "❌ You need the Friendly Hoster role.");
      const dmText = args.join(" ");
      if (!dmText) return safeReply(message, "Usage: `!dmall your message here`");
      const members = await message.guild.members.fetch();
      let sent = 0;
      let failed = 0;
      for (const member of members.values()) {
        if (member.user.bot) continue;
        try { await member.send(dmText); sent++; } catch { failed++; }
        await delay(350);
      }
      await safeReply(message, `✅ Sent to **${sent}** member(s). Failed: **${failed}**.`);
      return;
    }

    // JOIN FIXED VC
    if (command === "joinvc") {
      try {
        const channel = await client.channels.fetch(FIXED_VC_ID);
        if (!channel) return safeReply(message, "❌ Fixed voice channel not found. Check FIXED_VC_ID.");
        const connection = await connectToVoice(channel);
        const data = getMusicData(message.guild.id);
        data.connection = connection;
        connection.subscribe(data.player);
        await safeReply(message, `🔊 Joined **${channel.name}**.`);
      } catch (error) {
        console.error("Join VC failed:", error);
        await safeReply(message, "❌ Couldn't join the fixed voice channel. Check Connect and Speak permissions.");
      }
      return;
    }

    // QUICK RESULT COMMAND (kept from the previous bot)
    if (command === "result") {
      if (!isFriendlyHosterMessage(message)) return safeReply(message, "❌ You need the Friendly Hoster role.");
      const opponent = args[0];
      const score = args[1];
      const outcome = args[2]?.toUpperCase();
      const details = args.slice(3).join(" ");
      if (!opponent || !score || !["WIN", "DRAW", "LOSS"].includes(outcome)) {
        return safeReply(message, "Usage: `!result <opponent> <score> <win/draw/loss> [details]`");
      }
      const channel = await client.channels.fetch(RESULTS_CHANNEL_ID).catch(() => null);
      if (!channel?.isTextBased()) return safeReply(message, "❌ Results channel not found. Check RESULTS_CHANNEL_ID.");
      const embed = new EmbedBuilder()
        .setColor(outcome === "WIN" ? 0x2ecc71 : outcome === "LOSS" ? 0xe74c3c : 0xf1c40f)
        .setTitle(outcome === "WIN" ? "🏆 MATCH WIN" : outcome === "LOSS" ? "❌ MATCH LOSS" : "🤝 MATCH DRAW")
        .addFields({ name: "Opponent", value: opponent, inline: true }, { name: "Score", value: score, inline: true }, { name: "Result", value: outcome, inline: true })
        .setTimestamp();
      if (details) embed.addFields({ name: "Details", value: details.slice(0, 1024) });
      await channel.send({ embeds: [embed] });
      await safeReply(message, `✅ Result posted in <#${RESULTS_CHANNEL_ID}>.`);
      return;
    }

    // MUSIC: PLAY
    if (command === "play") {
      const query = args.join(" ");
      if (!query) return safeReply(message, "Usage: `!play <song or YouTube URL>`");
      const voiceChannel = message.member?.voice?.channel;
      if (!voiceChannel) return safeReply(message, "❌ Join a voice channel first.");
      try {
        const data = getMusicData(message.guild.id);
        if (!data.connection || data.connection.state.status === VoiceConnectionStatus.Destroyed) {
          data.connection = await connectToVoice(voiceChannel);
          data.connection.subscribe(data.player);
        } else if (data.connection.joinConfig.channelId !== voiceChannel.id) {
          data.connection = await connectToVoice(voiceChannel);
          data.connection.subscribe(data.player);
        }
        data.textChannel = message.channel;
        const track = await getTrackFromQuery(query);
        const wasPlaying = Boolean(data.current);
        data.queue.push(track);
        if (!wasPlaying) {
          await playNextTrack(message.guild.id);
          await safeReply(message, `▶️ Queued **${track.title}**.`);
        } else {
          await safeReply(message, `✅ Added **${track.title}** to the queue.`);
        }
      } catch (error) {
        console.error("Play command failed:", error);
        await safeReply(message, "❌ I couldn't play that track. The music source may be rate-limiting requests.");
      }
      return;
    }

    // MUSIC: SKIP
    if (command === "skip") {
      const data = musicQueues.get(message.guild.id);
      if (!data?.current) return safeReply(message, "❌ Nothing is playing.");
      data.skipCurrent = true;
      data.player.stop();
      await safeReply(message, "⏭️ Skipped.");
      return;
    }

    // MUSIC: STOP
    if (command === "stop") {
      const data = musicQueues.get(message.guild.id);
      if (!data) return safeReply(message, "❌ Nothing is playing.");
      data.queue = [];
      data.current = null;
      data.loop = false;
      data.skipCurrent = true;
      data.player.stop();
      await safeReply(message, "⏹️ Music stopped and queue cleared.");
      return;
    }

    // MUSIC: LOOP
    if (command === "loop") {
      const data = getMusicData(message.guild.id);
      data.loop = !data.loop;
      await safeReply(message, data.loop ? "🔁 Loop is now **ON**." : "➡️ Loop is now **OFF**.");
      return;
    }

    // MUSIC: QUEUE
    if (command === "queue") {
      const data = musicQueues.get(message.guild.id);
      if (!data || (!data.current && !data.queue.length)) return safeReply(message, "📭 Queue is empty.");
      let output = data.current ? `▶️ **Now playing:** ${data.current.title}\n\n` : "";
      output += data.queue.length ? data.queue.map((track, index) => `**${index + 1}.** ${track.title}`).join("\n") : "No songs waiting.";
      await safeReply(message, output.slice(0, 1900));
      return;
    }

    // Unknown commands are ignored.
  } catch (error) {
    console.error("Command handler error:", error);
    await safeReply(message, "❌ Something went wrong while running that command.");
  }
});

// ============================================================
// STARTUP
// ============================================================

client.once("ready", async () => {
  console.log("========================================");
  console.log(`Logged in as ${client.user.tag}`);
  console.log(`Target server: ${GUILD_ID}`);
  console.log(`Friendly Hoster role: ${FRIENDLY_HOSTER_ROLE_ID}`);
  console.log(`Results channel: ${RESULTS_CHANNEL_ID}`);
  console.log(`Fixed voice channel: ${FIXED_VC_ID}`);
  console.log(`Prefix: ${PREFIX} | Slash commands: disabled`);
  console.log("========================================");

  await loadFriendlyActivity();
  await loadFriendlySessions();

  let guild = null;
  try {
    guild = await client.guilds.fetch(GUILD_ID);
    console.log(`Connected to server: ${guild.name}`);
  } catch (error) {
    console.error("TARGET SERVER NOT ACCESSIBLE. Confirm GUILD_ID and that the bot is in the server:", error.message);
  }

  if (guild) {
    try {
      const botMember = await guild.members.fetch(client.user.id);
      const hosterRole = guild.roles.cache.get(FRIENDLY_HOSTER_ROLE_ID);
      console.log(`Bot member found. Top role: ${botMember.roles.highest?.name || "unknown"}`);
      console.log(`${hosterRole ? "OK" : "MISSING"} Friendly Hoster role lookup.`);
    } catch (error) {
      console.error("Guild permission diagnostic failed:", error.message);
    }

    try {
      const results = await client.channels.fetch(RESULTS_CHANNEL_ID);
      console.log(`${results ? "OK" : "MISSING"} Results channel lookup.`);
    } catch (error) {
      console.error("Results channel lookup failed:", error.message);
    }
  }

  // Attempt to auto-join the configured voice channel. This is optional; the bot
  // still starts normally if the channel or voice permissions are unavailable.
  try {
    const fixedVoice = await client.channels.fetch(FIXED_VC_ID);
    if (fixedVoice && [ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(fixedVoice.type)) {
      const connection = await connectToVoice(fixedVoice);
      const music = getMusicData(GUILD_ID);
      music.connection = connection;
      connection.subscribe(music.player);
      console.log(`Auto-joined voice channel: ${fixedVoice.name}`);
    } else {
      console.log("Fixed voice channel not found or is not a voice channel. Skipping auto-join.");
    }
  } catch (error) {
    console.warn("Fixed voice auto-join skipped:", error.message);
  }

  setTimeout(() => checkFriendlyInactivity().catch((error) => console.error("Initial inactivity scan failed:", error)), 30_000).unref();
  setInterval(() => checkFriendlyInactivity().catch((error) => console.error("Daily inactivity scan failed:", error)), DAY_MS).unref();
  console.log("ERTS UNITED BOT READY · Friendly panel and prefix commands are active.");
});

setInterval(() => cleanupPendingRobloxRequests(), 60_000).unref();

client.on("error", (error) => console.error("Discord client error:", error));
process.on("unhandledRejection", (error) => console.error("Unhandled rejection:", error));
process.on("uncaughtException", (error) => console.error("Uncaught exception:", error));

console.log("Starting erts United Bot...");
client.login(TOKEN).catch((error) => {
  console.error("Discord login failed:", error);
  process.exit(1);
});