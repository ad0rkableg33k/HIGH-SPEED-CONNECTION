// jail.js — isolate disruptive members without kicking or banning them, plus Jail : Cage Match and Public Viewing
const {
  SlashCommandBuilder, PermissionFlagsBits: P, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  RoleSelectMenuBuilder, StringSelectMenuBuilder, ModalBuilder, LabelBuilder, ChannelSelectMenuBuilder, AttachmentBuilder, TextInputBuilder, TextInputStyle,
  ChannelType, OverwriteType, MessageFlags,
} = require('discord.js');
const { UserSelectMenuBuilder, AuditLogEvent } = require('discord.js');
const cageMatch = require('./cage-match');

const COLOR = 0x8a2be2;
const EPH = MessageFlags.Ephemeral;
const COLL = 'jail'; // one document per guild
const HISTORY_MAX = 5000;
const APPEAL_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const SWEEP_MS = 5 * 60 * 1000;
const TIMER_MS = 30 * 1000;

const bits = (...names) => names.map(n => P[n]).filter(Boolean);
const PRISONER = bits('ViewChannel', 'ReadMessageHistory', 'SendMessages');
// Everything else is explicitly denied inside the jail channel.
const PRISONER_DENY = bits('AttachFiles', 'EmbedLinks', 'AddReactions', 'CreatePublicThreads', 'CreatePrivateThreads', 'UseApplicationCommands', 'MentionEveryone');
const STAFF = bits('ViewChannel', 'ReadMessageHistory', 'SendMessages', 'AttachFiles', 'EmbedLinks', 'AddReactions',
  'UseExternalEmojis', 'UseExternalStickers', 'UseApplicationCommands', 'SendMessagesInThreads');
const BOT_SELF = [...STAFF, ...bits('ManageChannels', 'ManageMessages', 'PinMessages')];
const LOCKED_OUT = bits('ViewChannel', 'SendMessages', 'SendMessagesInThreads', 'AddReactions', 'Connect');
const NEEDED = ['ManageRoles', 'ManageChannels', 'ManageMessages', 'PinMessages', 'ViewChannel', 'SendMessages', 'SendMessagesInThreads',
  'ReadMessageHistory', 'AttachFiles', 'EmbedLinks', 'AddReactions', 'UseExternalEmojis', 'UseExternalStickers', 'UseApplicationCommands',
  'CreatePublicThreads', 'CreatePrivateThreads', 'MentionEveryone', 'Connect', 'KickMembers', 'BanMembers', 'ModerateMembers',
  // Cage Match: I can only hand out voice permissions that I hold myself.
  'MoveMembers', 'Speak', 'Stream', 'UseSoundboard'].filter(n => P[n]);

const ACTIONS = {
  unjail:  { label: 'Unjail',  style: ButtonStyle.Success,   past: 'unjailed',  perm: null },
  timeout: { label: 'Timeout', style: ButtonStyle.Secondary, past: 'timed out', perm: P.ModerateMembers },
  kick:    { label: 'Kick',    style: ButtonStyle.Secondary, past: 'kicked',    perm: P.KickMembers },
  ban:     { label: 'Ban',     style: ButtonStyle.Danger,    past: 'banned',    perm: P.BanMembers },
};

let client = null, getDb = null, hooks = {};
const data = new Map(); // guildId -> { config, active, history, cageMatches }

// ── storage ─────────────────────────────────────────────────────────────
async function load() {
  for (const doc of await getDb().collection(COLL).find().toArray()) {
    data.set(doc._id, { config: doc.config || null, active: doc.active || {}, history: doc.history || [], cageMatches: doc.cageMatches || {} });
  }
  console.log(`[jail] loaded ${data.size} server(s)`);
}
function store(gid) {
  if (!data.has(gid)) data.set(gid, { config: null, active: {}, history: [], cageMatches: {} });
  const s = data.get(gid);
  if (!s.cageMatches) s.cageMatches = {};
  return s;
}
async function save(gid) {
  const s = store(gid);
  s.history = s.history.slice(-HISTORY_MAX);
  await getDb().collection(COLL).replaceOne({ _id: gid }, { _id: gid, ...s }, { upsert: true });
}

// One operation at a time per server, so jail / release / purge never race.
const queues = new Map();
function queue(gid, fn) {
  const next = (queues.get(gid) || Promise.resolve()).catch(() => {}).then(fn);
  queues.set(gid, next);
  return next;
}

// ── small helpers ───────────────────────────────────────────────────────
const ts = (ms, f = 'R') => `<t:${Math.floor(ms / 1000)}:${f}>`;
function duration(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
  return [d && `${d}d`, h && `${h}h`, `${m % 60}m`].filter(Boolean).join(' ');
}
// "30m", "2h", "3d", "1d12h" -> milliseconds. null = not understood.
function parseTime(text) {
  const t = String(text || '').toLowerCase().replace(/\s+/g, '');
  if (!/^(\d+[mhdw])+$/.test(t)) return null;
  const unit = { m: 60000, h: 3600000, d: 86400000, w: 604800000 };
  const ms = [...t.matchAll(/(\d+)([mhdw])/g)].reduce((sum, [, n, u]) => sum + n * unit[u], 0);
  return ms > 0 && ms <= 365 * 86400000 ? ms : null;
}
const priors = (gid, userId) => store(gid).history.filter(h => h.userId === userId);
function priorText(gid, userId, limit = 3) {
  const past = priors(gid, userId);
  if (!past.length) return '';
  return `⚠️ **Repeat offender:** jailed ${past.length} time${past.length > 1 ? 's' : ''} before\n` +
    past.slice(-limit).reverse().map(h => `-# ${ts(h.jailedAt, 'd')} · ${h.reason} · ${h.outcome}`).join('\n');
}
// Servers set up before Cage Match existed have no setupMode: they keep behaving as "jail only".
const modeOf = cfg => cfg?.setupMode || 'jail';
const channelLink = (gid, cid) => `https://discord.com/channels/${gid}/${cid}`;
const isStaff = (member, cfg) => !!member && (member.permissions.has(P.Administrator) || !!cfg?.staffRoleIds?.some(r => member.roles.cache.has(r)));

async function staffLog(guild, text) {
  const cfg = store(guild.id).config;
  // The log has its own channel. The staff channel is the fallback if it's missing.
  const ch = guild.channels.cache.get(cfg?.jailLogChannelId) || guild.channels.cache.get(cfg?.staffChannelId);
  if (!ch) return false;
  try {
    await ch.send({ embeds: [new EmbedBuilder().setColor(COLOR).setDescription(text.slice(0, 4000)).setTimestamp()], allowedMentions: { parse: [] } });
    return true;
  } catch (err) { console.error('[jail] staff post failed:', err.message); return false; }
}

// ── permissions ─────────────────────────────────────────────────────────
const sum = list => list.reduce((a, b) => a | b, 0n);
function jailOverwrites(guild, cfg, staffOnly) {
  const list = [
    { id: guild.id, type: OverwriteType.Role, allow: [], deny: bits('ViewChannel') },
    { id: client.user.id, type: OverwriteType.Member, allow: BOT_SELF, deny: [] },
  ];
  if (cfg.jailedRoleId) {
    list.push({ id: cfg.jailedRoleId, type: OverwriteType.Role, allow: staffOnly ? [] : PRISONER, deny: staffOnly ? bits('ViewChannel') : PRISONER_DENY });
  }
  // Public Viewing: watch the jail, never type in it.
  if (!staffOnly && cfg.publicViewingRoleId && guild.roles.cache.has(cfg.publicViewingRoleId)) {
    list.push({ id: cfg.publicViewingRoleId, type: OverwriteType.Role, allow: cageMatch.PUBLIC_VIEWER_ALLOW, deny: cageMatch.PUBLIC_VIEWER_DENY });
  }
  for (const id of new Set([...(cfg.staffRoleIds || []), ...(staffOnly ? [] : (cfg.botRoleIds || []))])) {
    if (guild.roles.cache.has(id)) list.push({ id, type: OverwriteType.Role, allow: STAFF, deny: [] });
  }
  return list;
}
// Staff-only area (used for the cage-only setup, which has no jail channels).
function staffOnlyOverwrites(guild, cfg) {
  const list = [
    { id: guild.id, type: OverwriteType.Role, allow: [], deny: bits('ViewChannel') },
    { id: client.user.id, type: OverwriteType.Member, allow: BOT_SELF, deny: [] },
  ];
  for (const id of new Set(cfg.staffRoleIds || [])) {
    if (guild.roles.cache.has(id)) list.push({ id, type: OverwriteType.Role, allow: STAFF, deny: [] });
  }
  return list;
}
// The checkpoint: everyone can see it and read it, nobody can type, and the button hands out Public Viewing.
// Jailed and Cage Match members can't see it, so they can't wander off to it.
function checkpointOverwrites(guild, cfg) {
  const list = [
    { id: guild.id, type: OverwriteType.Role, allow: bits('ViewChannel', 'ReadMessageHistory'),
      deny: bits('SendMessages', 'SendMessagesInThreads', 'AddReactions', 'CreatePublicThreads', 'CreatePrivateThreads') },
    { id: client.user.id, type: OverwriteType.Member, allow: BOT_SELF, deny: [] },
  ];
  for (const id of [cfg.jailedRoleId, cfg.cageRoleId].filter(Boolean)) {
    if (guild.roles.cache.has(id)) list.push({ id, type: OverwriteType.Role, allow: [], deny: bits('ViewChannel') });
  }
  for (const id of new Set([...(cfg.staffRoleIds || []), ...(cfg.botRoleIds || [])])) {
    if (guild.roles.cache.has(id)) list.push({ id, type: OverwriteType.Role, allow: STAFF, deny: [] });
  }
  return list;
}
// An appeal ticket: the appellant, staff and me.
function ticketOverwrites(guild, cfg, userId) {
  return [
    ...jailOverwrites(guild, cfg, true),
    { id: userId, type: OverwriteType.Member, allow: PRISONER, deny: PRISONER_DENY },
  ];
}
function matches(channel, wanted) {
  const have = channel.permissionOverwrites.cache;
  return have.size === wanted.length && wanted.every(w => {
    const o = have.get(w.id);
    return o && o.allow.bitfield === sum(w.allow) && o.deny.bitfield === sum(w.deny);
  });
}
// ── permission enforcement that gets out of an admin's way ──────────────────
// Required entries are MERGED into what's there, so extra roles/permissions an admin adds are never touched.
function mergeRequired(channel, wanted) {
  const out = new Map([...channel.permissionOverwrites.cache.values()].map(o => [o.id, { id: o.id, type: o.type, allow: o.allow.bitfield, deny: o.deny.bitfield }]));
  let changed = false;
  for (const w of wanted) {
    const wa = sum(w.allow), wd = sum(w.deny);
    const had = out.has(w.id);
    const cur = out.get(w.id) || { id: w.id, type: w.type, allow: 0n, deny: 0n };
    if (!had && (wa | wd) === 0n) continue;
    const allow = (cur.allow | wa) & ~wd, deny = (cur.deny | wd) & ~wa;
    if (!had || allow !== cur.allow || deny !== cur.deny) { changed = true; out.set(w.id, { ...cur, allow, deny }); }
  }
  return changed ? [...out.values()] : null;
}

// Did this update touch permissions (or move the channel)? Renames and topic edits don't matter.
function overwritesChanged(oldCh, newCh) {
  if (oldCh.parentId !== newCh.parentId) return true;
  const key = ch => [...(ch.permissionOverwrites?.cache?.values() || [])].map(o => `${o.id}:${o.allow.bitfield}:${o.deny.bitfield}`).sort().join('|');
  return key(oldCh) !== key(newCh);
}

// Who made the change? 'admin' = owner, an Administrator, or another bot: accepted, never reverted.
// 'unknown' = I can't read the audit log (give me View Audit Log), so I fall back to putting it back.
async function changedBy(channel) {
  try {
    const logs = await channel.guild.fetchAuditLogs({ limit: 8 });
    const kinds = [AuditLogEvent.ChannelUpdate, AuditLogEvent.ChannelOverwriteCreate, AuditLogEvent.ChannelOverwriteUpdate, AuditLogEvent.ChannelOverwriteDelete];
    const e = logs.entries.find(x => x.targetId === channel.id && Date.now() - x.createdTimestamp < 30000 && kinds.includes(x.action));
    if (!e?.executorId) return { kind: 'unknown' };
    if (e.executorId === client.user.id) return { kind: 'self' };
    const member = await channel.guild.members.fetch(e.executorId).catch(() => null);
    const admin = e.executorId === channel.guild.ownerId || e.executor?.bot || member?.permissions.has(P.Administrator);
    return { kind: admin ? 'admin' : 'other', id: e.executorId };
  } catch { return { kind: 'unknown' }; }
}

// Returns true if something had to be fixed. { dry: true } only checks.
async function enforceChannel(channel, { dry = false } = {}) {
  const s = store(channel.guild.id), cfg = s.config;
  if (!cfg || channel.isThread?.() || !channel.permissionOverwrites) return false;
  if (cfg.adminOverrides?.includes(channel.id)) return false; // an admin set this one up on purpose
  const guild = channel.guild, mode = modeOf(cfg);
  const jailArea = [cfg.categoryId, cfg.channelId, cfg.staffChannelId, cfg.jailLogChannelId].filter(Boolean).includes(channel.id);
  const appellant = Object.values(s.active).find(r => r.appeal?.channelId === channel.id);
  try {
    let wanted = null, why = 'Jail: restoring locked permissions';
    if (cfg.cageVcId && channel.id === cfg.cageVcId) { wanted = cageMatch.cageVcOverwrites(guild, cfg, client.user.id); why = 'Cage Match: restoring VC permissions'; }
    else if (cfg.checkpointChannelId && channel.id === cfg.checkpointChannelId) { wanted = checkpointOverwrites(guild, cfg); why = 'Public Viewing: restoring checkpoint permissions'; }
    else if (appellant) wanted = ticketOverwrites(guild, cfg, appellant.userId);
    else if (jailArea) wanted = mode === 'cage' ? staffOnlyOverwrites(guild, cfg) : jailOverwrites(guild, cfg, channel.id === cfg.staffChannelId || channel.id === cfg.jailLogChannelId);
    if (wanted) {
      const merged = mergeRequired(channel, wanted);
      if (!merged) return false;
      if (dry) return true;
      await channel.permissionOverwrites.set(merged, why);
      return true;
    }
    // Every other channel: lock the Jailed and Cage Match roles out.
    let changed = false;
    const lock = async (roleId, list, reason) => {
      const o = channel.permissionOverwrites.cache.get(roleId);
      const want = sum(list);
      if (o && (o.deny.bitfield & want) === want && (o.allow.bitfield & want) === 0n) return;
      changed = true;
      if (dry) return;
      await channel.permissionOverwrites.edit(roleId,
        Object.fromEntries(Object.keys(P).filter(k => list.includes(P[k])).map(k => [k, false])),
        { type: OverwriteType.Role, reason });
    };
    if (cfg.jailedRoleId && mode !== 'cage') await lock(cfg.jailedRoleId, LOCKED_OUT, 'Jail: lock Jailed role out');
    if (cfg.cageRoleId && mode !== 'jail') await lock(cfg.cageRoleId, cageMatch.CAGE_LOCKED_OUT, 'Cage Match: lock Cage Match role out');
    return changed;
  } catch (err) { console.error(`[jail] perms on #${channel.name}:`, err.message); return 'failed'; }
}

// For the Sync Guard module: the entries every ordinary channel carries for the jail, and which channels are the jail's own.
function lockOverwritesFor(guild) {
  const cfg = store(guild.id).config;
  if (!cfg) return [];
  const mode = modeOf(cfg), out = [];
  if (cfg.jailedRoleId && mode !== 'cage') out.push({ id: cfg.jailedRoleId, type: OverwriteType.Role, allow: 0n, deny: sum(LOCKED_OUT) });
  if (cfg.cageRoleId && mode !== 'jail') out.push({ id: cfg.cageRoleId, type: OverwriteType.Role, allow: 0n, deny: sum(cageMatch.CAGE_LOCKED_OUT) });
  return out;
}
function isManagedChannel(guildId, channelId) {
  const s = store(guildId), cfg = s.config;
  if (!cfg) return false;
  return [cfg.categoryId, cfg.channelId, cfg.staffChannelId, cfg.jailLogChannelId, cfg.checkpointChannelId, cfg.cageVcId].includes(channelId)
    || Object.values(s.active).some(r => r.appeal?.channelId === channelId);
}

// Create anything missing, then fix every channel. Safe to run repeatedly.
async function ensure(guild) {
  const s = store(guild.id), cfg = s.config;
  if (!cfg) return { fixed: 0, failed: [] };
  const mode = modeOf(cfg);
  const extras = !!cfg.setupMode; // Public Viewing + checkpoint only after /jail-setup has been run on this version

  if (mode !== 'cage') {
    let role = guild.roles.cache.get(cfg.jailedRoleId) || guild.roles.cache.find(r => r.name === 'Jailed' && !r.managed);
    if (!role) role = await guild.roles.create({ name: 'Jailed', permissions: [], mentionable: false, reason: 'Jail setup' });
    if (role.permissions.bitfield !== 0n) await role.setPermissions([], 'Jail: the Jailed role carries no permissions').catch(() => {});
    cfg.jailedRoleId = role.id;
  }
  if (extras) {
    let pub = guild.roles.cache.get(cfg.publicViewingRoleId) || guild.roles.cache.find(r => r.name === 'Public Viewing' && !r.managed);
    if (!pub) pub = await guild.roles.create({ name: 'Public Viewing', permissions: [], mentionable: false, reason: 'Public Viewing setup' });
    cfg.publicViewingRoleId = pub.id;
  }

  const make = async (key, name, type, parent, overwrites) => {
    let ch = guild.channels.cache.get(cfg[key]);
    if (!ch) {
      ch = await guild.channels.create({ name, type, parent, permissionOverwrites: overwrites, reason: 'Jail setup' });
      cfg[key] = ch.id;
    }
    return ch;
  };
  // Earlier version had #jail-logs: turn it into the staff channel.
  if (cfg.logChannelId) {
    const old = guild.channels.cache.get(cfg.logChannelId);
    if (old && !cfg.staffChannelId) { cfg.staffChannelId = old.id; await old.setName('jail-staff').catch(() => {}); }
    delete cfg.logChannelId;
  }
  const cageOnly = mode === 'cage';
  await make('categoryId', cageOnly ? 'cage match' : 'jail', ChannelType.GuildCategory, undefined, cageOnly ? staffOnlyOverwrites(guild, cfg) : jailOverwrites(guild, cfg, false));
  let jailCh = null;
  if (!cageOnly) jailCh = await make('channelId', 'jail', ChannelType.GuildText, cfg.categoryId, jailOverwrites(guild, cfg, false));
  await make('staffChannelId', cageOnly ? 'cage-staff' : 'jail-staff', ChannelType.GuildText, cfg.categoryId, cageOnly ? staffOnlyOverwrites(guild, cfg) : jailOverwrites(guild, cfg, true));
  await make('jailLogChannelId', cageOnly ? 'cage-log' : 'jail-log', ChannelType.GuildText, cfg.categoryId, cageOnly ? staffOnlyOverwrites(guild, cfg) : jailOverwrites(guild, cfg, true));

  if (jailCh) {
    let header = cfg.headerMessageId ? await jailCh.messages.fetch(cfg.headerMessageId).catch(() => null) : null;
    if (!header) {
      header = await jailCh.send({ embeds: [new EmbedBuilder().setColor(COLOR).setTitle(`${guild.name} Jail`.slice(0, 256))
        .setDescription('You are here because staff jailed you. Talk it out below, or press **Appeal** to ask for release.')] });
      cfg.headerMessageId = header.id;
      cfg.stickyMessageId = null;
      await header.pin().catch(err => console.error('[jail] pin failed:', err.message));
    }
  }

  if (extras) {
    // The checkpoint: visible to everyone, read-only, with the button that hands out Public Viewing.
    const check = await make('checkpointChannelId', 'public-viewing', ChannelType.GuildText, cfg.categoryId, checkpointOverwrites(guild, cfg));
    let post = cfg.checkpointMessageId ? await check.messages.fetch(cfg.checkpointMessageId).catch(() => null) : null;
    if (!post) {
      post = await check.send({ embeds: [new EmbedBuilder().setColor(COLOR).setTitle('👀 Public Viewing')
        .setDescription('Want to watch the drama?\n\nPress the button to get the <@&' + cfg.publicViewingRoleId + '> role. You will be pinged whenever someone is sent to **' +
          (mode === 'jail' ? 'jail' : mode === 'cage' ? 'the Cage Match' : 'jail or the Cage Match') + '**, and you can watch, read and listen along. You cannot type or talk there.\n\nPress the button again to leave.')],
        components: [spectateRow()], allowedMentions: { parse: [] } });
      cfg.checkpointMessageId = post.id;
      await post.pin().catch(() => {});
    }
  }
  if (extras && mode !== 'jail') await cageMatch.ensureCageResources(guild, cfg, client.user.id);
  await ensurePanel(guild).catch(err => console.error('[jail] panel:', err.message));
  await save(guild.id);

  let fixed = 0; const failed = [];
  // categories first so child channels stay in sync with them
  const all = [...guild.channels.cache.values()].sort((a, b) => (b.type === ChannelType.GuildCategory) - (a.type === ChannelType.GuildCategory));
  for (const ch of all) {
    const r = await enforceChannel(ch);
    if (r === 'failed') failed.push(ch.name); else if (r) fixed++;
  }
  return { fixed, failed };
}

const spectateRow = () => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId('jail:watch').setLabel('👀 Public Viewing (join / leave)').setStyle(ButtonStyle.Primary));

// ── sticky roster ───────────────────────────────────────────────────────
function actionRow(userId) {
  return new ActionRowBuilder().addComponents(Object.entries(ACTIONS).map(([k, a]) =>
    new ButtonBuilder().setCustomId(`jail:act:${k}${userId ? `:${userId}` : ''}`).setLabel(a.label).setStyle(a.style)));
}
const appealRow = () => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId('jail:appeal').setLabel('📜 Appeal').setStyle(ButtonStyle.Primary));
function rosterEmbed(guild) {
  const recs = Object.values(store(guild.id).active);
  const lines = recs.map(r => `<@${r.userId}> · ${duration(Date.now() - r.jailedAt)} (since ${ts(r.jailedAt, 'f')})${r.releaseAt ? ` · out ${ts(r.releaseAt)}` : ''}${r.appeal?.channelId ? ` · appeal <#${r.appeal.channelId}>` : ''}${r.away ? ' · *left the server*' : ''}\nBy <@${r.byId}> · ${r.reason}${r.notes ? `\n-# Notes: ${r.notes}` : ''}`);
  return new EmbedBuilder().setColor(COLOR).setTitle(`⛓️ Currently jailed (${recs.length})`)
    .setDescription((lines.join('\n\n') || 'Nobody. Suspicious.').slice(0, 4000));
}
// The sticky in the jail channel never shows staff notes: prisoners can read it.
function stickyEmbed(guild) {
  const recs = Object.values(store(guild.id).active);
  return new EmbedBuilder().setColor(COLOR).setTitle(`⛓️ Currently jailed (${recs.length})`)
    .setDescription((recs.map(r => `<@${r.userId}> · since ${ts(r.jailedAt)}${r.releaseAt ? ` · out ${ts(r.releaseAt)}` : ''} · ${r.reason}`).join('\n') || 'Nobody. Suspicious.').slice(0, 4000))
    .setFooter({ text: 'Appeal is for the jailed. Everything else is staff only.' });
}
async function refreshSticky(guild) {
  schedulePanel(guild);
  const s = store(guild.id), cfg = s.config;
  const ch = guild.channels.cache.get(cfg?.channelId); if (!ch) return;
  try {
    if (cfg.stickyMessageId) await ch.messages.delete(cfg.stickyMessageId).catch(() => {});
    const m = await ch.send({ embeds: [stickyEmbed(guild)], components: Object.keys(s.active).length ? [actionRow(), appealRow()] : [], allowedMentions: { parse: [] } });
    cfg.stickyMessageId = m.id;
    await save(guild.id);
  } catch (err) { console.error('[jail] sticky failed:', err.message); }
}
const stickyTimers = new Map();
function bumpSticky(guild) {
  clearTimeout(stickyTimers.get(guild.id));
  stickyTimers.set(guild.id, setTimeout(() => queue(guild.id, () => refreshSticky(guild)), 4000));
}

// ── purge ───────────────────────────────────────────────────────────────
async function fetchAfter(channel, afterId) {
  const out = []; let after = afterId;
  for (;;) {
    const page = await channel.messages.fetch({ after, limit: 100 });
    if (!page.size) break;
    const sorted = [...page.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    out.push(...sorted);
    after = sorted[sorted.length - 1].id;
    if (page.size < 100) break;
  }
  return out;
}
// Post a copy of the jail chat to the log channel. False if it couldn't be saved.
async function saveChat(guild, msgs, rec) {
  const chat = msgs.filter(m => m.author.id !== client.user.id);
  if (!chat.length) return true;
  const cfg = store(guild.id).config;
  const log = guild.channels.cache.get(cfg.jailLogChannelId) || guild.channels.cache.get(cfg.staffChannelId);
  if (!log) return false;
  const title = `📄 Jail chat${rec ? ` from <@${rec.userId}>'s stay` : ''}, starting <t:${Math.floor(chat[0].createdTimestamp / 1000)}:f>`;
  const textOf = m => {
    const files = [...(m.attachments?.values() || [])].map(a => a.name);
    return `${m.cleanContent || (files.length ? '' : '(no text)')}${files.length ? ` [files: ${files.join(', ')}]` : ''}`.trim();
  };
  try {
    await replayChat(guild, log, chat, textOf, title);
  } catch (err) {
    // No Manage Webhooks, most likely. A text file still beats losing the chat.
    console.error('[jail] chat replay failed, saving a file instead:', err.message);
    const lines = chat.map(m => `[${new Date(m.createdTimestamp).toISOString().slice(0, 19).replace('T', ' ')} UTC] ${m.author.tag}: ${textOf(m)}`);
    await log.send({
      content: `${title}\n⚠️ Give me **Manage Webhooks** to see this as chat messages.`,
      files: [new AttachmentBuilder(Buffer.from(lines.join('\n').slice(-7_500_000), 'utf8'), { name: `jail-chat-${Date.now()}.txt` })],
      allowedMentions: { parse: [] },
    });
  }
  return true;
}
// Repost the chat through a webhook, so each line shows the speaker's name and avatar.
async function replayChat(guild, log, chat, textOf, title) {
  const hooks = await log.fetchWebhooks();
  const hook = hooks.find(h => h.owner?.id === client.user.id) || await log.createWebhook({ name: 'Jail Log' });
  // Back-to-back messages from one person go out together, which is far quicker under Discord's rate limit.
  const blocks = [];
  for (const m of chat) {
    for (const text of textOf(m).match(/[\s\S]{1,2000}/g) || []) {
      const block = blocks.at(-1);
      if (block && block.author.id === m.author.id && block.text.length + text.length < 1999) block.text += `\n${text}`;
      else blocks.push({ author: m.author, text });
    }
  }
  await log.send({ content: title, allowedMentions: { parse: [] } });
  for (const { author, text } of blocks) {
    // Discord refuses webhook names containing these words.
    const name = (guild.members.cache.get(author.id)?.displayName || author.displayName || author.username || author.tag)
      .replace(/discord|clyde/gi, '***').slice(0, 80);
    await hook.send({ content: text, username: name, avatarURL: author.displayAvatarURL?.(), allowedMentions: { parse: [] }, verbatim: true });
  }
}
// Log the chat after a release. Then clear everything under the pinned header, once nobody present is still using the room.
async function purgeIfEmpty(guild, rec) {
  const s = store(guild.id), cfg = s.config;
  const occupied = Object.values(s.active).some(r => !r.away);
  const ch = guild.channels.cache.get(cfg.channelId); if (!ch) return false;
  try {
    const msgs = await fetchAfter(ch, cfg.headerMessageId);
    // Cellmates still inside: copy just this person's stay. Empty cell: copy everything about to be wiped.
    // Nothing gets deleted unless the copy was posted.
    const copy = occupied ? msgs.filter(m => rec && m.createdTimestamp >= rec.jailedAt) : msgs;
    if (!await saveChat(guild, copy, rec) || occupied) return false;
    const fresh = msgs.filter(m => Date.now() - m.createdTimestamp < 13 * 86400000);
    for (let i = 0; i < fresh.length; i += 100) await ch.bulkDelete(fresh.slice(i, i + 100).map(m => m.id), true);
    for (const m of msgs.filter(m => !fresh.includes(m))) await m.delete().catch(() => {});
    cfg.stickyMessageId = null;
    return true;
  } catch (err) { console.error('[jail] purge failed:', err.message); return false; }
}

// ── staff control panel (lives pinned in the staff channel) ──────────────
const pending = new Map(); // short token -> { ids }   (custom IDs are capped at 100 characters)
const newToken = () => Math.random().toString(36).slice(2, 10);

function cageCtx() {
  return { client, store, save, queue, isStaff, staffLog, ensure, afterChange: schedulePanel };
}

function panelPayload(guild) {
  const s = store(guild.id), cfg = s.config, mode = modeOf(cfg);
  const hasJail = mode !== 'cage', hasCage = !!cfg.setupMode && mode !== 'jail';
  const jailed = Object.keys(s.active).length;
  const bouts = Object.values(s.cageMatches || {}).filter(m => m.status === 'active').length;
  const fields = [];
  if (hasJail) fields.push({ name: '⛓️ Jail', value: `**${jailed}** in jail right now\nJail someone, or unjail / timeout / kick / ban a prisoner.`, inline: true });
  if (hasCage) fields.push({ name: '🥊 Cage Match', value: `**${bouts}** active\nLock 2 to 4 feuding members in the cage, or end a match early.`, inline: true });
  const embed = new EmbedBuilder().setColor(COLOR).setTitle('🛠️ Staff Control Panel')
    .setDescription('Everything the commands do, as buttons. Only staff can use them, and the menus that open are private to you.')
    .addFields(fields).setFooter({ text: 'Same as /jail, /cagematch and the web dashboard' });

  const top = [];
  if (hasJail) top.push(new ButtonBuilder().setCustomId('jail:panel:jail').setLabel('Jail someone').setEmoji('⛓️').setStyle(ButtonStyle.Danger));
  if (hasCage) top.push(new ButtonBuilder().setCustomId('jail:panel:cage').setLabel('Start Cage Match').setEmoji('🥊').setStyle(ButtonStyle.Primary));
  top.push(new ButtonBuilder().setCustomId('jail:panel:list').setLabel('Who\'s in right now').setEmoji('📋').setStyle(ButtonStyle.Secondary));
  const url = hooks.dashboardUrl?.(guild.id);
  if (url) top.push(new ButtonBuilder().setLabel('Dashboard').setStyle(ButtonStyle.Link).setURL(url));
  const rows = [new ActionRowBuilder().addComponents(top)];

  const second = [];
  if (hasJail) for (const [k, a] of Object.entries(ACTIONS)) second.push(new ButtonBuilder().setCustomId(`jail:act:${k}`).setLabel(a.label).setStyle(a.style));
  if (hasCage) second.push(new ButtonBuilder().setCustomId('jail:panel:endcage').setLabel('End a Cage Match').setEmoji('🏁').setStyle(ButtonStyle.Secondary));
  if (second.length) rows.push(new ActionRowBuilder().addComponents(second));
  return { embeds: [embed], components: rows, allowedMentions: { parse: [] } };
}

async function ensurePanel(guild) {
  const cfg = store(guild.id).config;
  const ch = guild.channels.cache.get(cfg?.staffChannelId);
  if (!ch) return;
  let msg = cfg.panelMessageId ? await ch.messages.fetch(cfg.panelMessageId).catch(() => null) : null;
  const payload = panelPayload(guild);
  if (msg) { await msg.edit(payload).catch(() => {}); return; }
  msg = await ch.send(payload).catch(err => { console.error('[jail] panel post failed:', err.message); return null; });
  if (msg) { cfg.panelMessageId = msg.id; await save(guild.id); await msg.pin().catch(() => {}); }
}
const panelTimers = new Map();
function schedulePanel(guild) {
  if (!guild || !store(guild.id).config) return;
  clearTimeout(panelTimers.get(guild.id));
  panelTimers.set(guild.id, setTimeout(() => ensurePanel(guild).catch(err => console.error('[jail] panel:', err.message)), 2500));
}

const field = (id, label, { style = TextInputStyle.Short, required = false, max = 300, placeholder = '' } = {}) =>
  new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setRequired(required).setMaxLength(max).setPlaceholder(placeholder));

// A channel dropdown inside a pop-up, so nobody has to type a channel name.
const whereField = () => new LabelBuilder().setLabel('Where did it happen?').setChannelSelectMenuComponent(
  new ChannelSelectMenuBuilder().setCustomId('where').setChannelTypes(...WHERE_TYPES).setPlaceholder('Pick a channel (optional)')
    .setRequired(false).setMinValues(0).setMaxValues(1));
const pickedWhere = i => { try { return i.fields.getSelectedChannels('where')?.first()?.id || null; } catch { return null; } };

async function handlePanel(i, { guild, me, cfg, quiet, a, b }) {
  const s = store(guild.id);
  const got = id => { try { return i.fields.getTextInputValue(id).trim(); } catch { return ''; } };

  if (a === 'list') return i.reply({ ...dashboardMessage(guild), flags: EPH });

  if (a === 'jail') {
    if (modeOf(cfg) === 'cage') return i.reply(quiet('❌ Jail isn\'t set up here (Cage Match only).'));
    return i.reply({ content: '⛓️ **Who are we jailing?**', flags: EPH, components: [new ActionRowBuilder().addComponents(
      new UserSelectMenuBuilder().setCustomId('jail:panel:jailwho').setPlaceholder('Pick a member').setMinValues(1).setMaxValues(1))] });
  }
  if (a === 'jailwho') {
    return i.showModal(new ModalBuilder().setCustomId(`jail:panel:jailform:${i.values[0]}`).setTitle('Jail them').addComponents(
      field('reason', 'What for? (they can see this)', { required: true, placeholder: 'e.g. spamming the chat' }),
      field('notes', 'Private staff notes', { style: TextInputStyle.Paragraph }),
      field('time', 'For how long?', { max: 20, placeholder: '30m, 2h, 3d, 1d12h. Blank = until released' })).addLabelComponents(whereField()));
  }
  if (a === 'jailform') {
    await i.deferReply({ flags: EPH });
    const where = pickedWhere(i);
    return i.editReply(quiet(await jail(guild, me, b, got('reason'), got('notes'), got('time'), where)));
  }

  if (a === 'cage') {
    if (!cfg.setupMode || modeOf(cfg) === 'jail') return i.reply(quiet('❌ Cage Match isn\'t set up. Run `/jail-setup` and pick Both or Cage Match.'));
    return i.reply({ content: '🥊 **Who is fighting?** Pick 2 to 4 members.', flags: EPH, components: [new ActionRowBuilder().addComponents(
      new UserSelectMenuBuilder().setCustomId('jail:panel:cagewho').setPlaceholder('Pick 2 to 4 members').setMinValues(2).setMaxValues(4))] });
  }
  if (a === 'cagewho') {
    const token = newToken();
    pending.set(token, { ids: i.values });
    setTimeout(() => pending.delete(token), 15 * 60 * 1000).unref?.();
    return i.showModal(new ModalBuilder().setCustomId(`jail:panel:cageform:${token}`).setTitle('Start a Cage Match').addComponents(
      field('reason', 'What are they fighting about?', { required: true })).addLabelComponents(whereField()));
  }
  if (a === 'cageform') {
    const p = pending.get(b);
    if (!p) return i.reply(quiet('⌛ That took too long. Press **Start Cage Match** again.'));
    await i.deferReply({ flags: EPH });
    const where = pickedWhere(i);
    pending.delete(b);
    return i.editReply(quiet(await queue(guild.id, () => cageMatch.startMatch(guild, me, p.ids, got('reason') || 'Fighting in server', cageCtx(), { where }))));
  }

  if (a === 'endcage') {
    const live = Object.values(s.cageMatches || {}).filter(m => m.status === 'active');
    if (!live.length) return i.reply(quiet('Nobody is in the cage right now.'));
    const name = id => guild.members.cache.get(id)?.user.username || id;
    return i.reply({ content: '🏁 **Which Cage Match should end?** Everyone in it gets their roles back.', flags: EPH, components: [new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder().setCustomId('jail:panel:endpick').setPlaceholder('Pick a match')
        .addOptions(live.slice(0, 25).map(m => ({ label: m.fighterIds.map(name).join(' vs ').slice(0, 100), description: String(m.reason).slice(0, 100), value: m.id }))))] });
  }
  if (a === 'endpick') {
    await i.deferUpdate();
    await queue(guild.id, () => cageMatch.endMatch(guild, i.values[0], `released by staff <@${me.id}>`, cageCtx()));
    return i.editReply({ content: '🏁 Cage Match ended.', components: [] });
  }
}


// ── jail / release ──────────────────────────────────────────────────────
// Roles the bot can never remove: @everyone, booster/integration roles, anything above the bot.
const stuckRoles = member => member.roles.cache.filter(r => r.id !== member.guild.id && (r.managed || !r.editable));

async function applyJail(member, rec) {
  const s = store(member.guild.id), cfg = s.config;
  const inMatch = cageMatch.isInActiveMatch(s, member.id);
  const removable = member.roles.cache.filter(r => r.id !== member.guild.id && r.id !== cfg.jailedRoleId && r.id !== cfg.cageRoleId && !r.managed && r.editable).map(r => r.id);
  rec.roleIds = [...new Set([...rec.roleIds, ...removable])];
  await save(member.guild.id); // remember BEFORE stripping, so a crash can't lose roles
  const keep = [...stuckRoles(member).map(r => r.id), cfg.jailedRoleId];
  if (inMatch && cfg.cageRoleId) keep.push(cfg.cageRoleId);
  await member.roles.set([...new Set(keep.filter(Boolean))], 'Jail');
  if (!inMatch && member.voice?.channelId) await member.voice.disconnect('Jail').catch(() => {});
}

async function jail(guild, moderator, userId, reason, notes, time, where) {
  return queue(guild.id, async () => {
    const s = store(guild.id), cfg = s.config;
    if (!cfg) return '❌ Run `/jail-setup` first.';
    if (!isStaff(moderator, cfg)) return '❌ Staff only.';
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) return '❌ That person isn\'t in the server.';
    if (!cfg.jailedRoleId || !cfg.channelId) return '❌ Jail isn\'t set up here (this server is on Cage Match only). Run `/jail-setup` and pick Both or Jail.';
    if (cageMatch.isInActiveMatch(s, userId)) return '❌ They\'re in a Cage Match right now. Let that finish first.';
    if (s.active[userId]) return '❌ Already jailed.';
    if (member.id === moderator.id) return '❌ You can\'t jail yourself. Try a journal.';
    if (member.user.bot) return '❌ Bots can\'t be jailed.';
    if (member.id === guild.ownerId || member.permissions.has(P.Administrator)) return '❌ Admins and the owner can\'t be jailed. Permissions don\'t apply to them.';
    if (moderator.id !== guild.ownerId && moderator.roles.highest.comparePositionTo(member.roles.highest) <= 0) return '❌ Their top role is equal to or above yours.';
    if (!member.manageable) return '❌ Their role is above mine. Move my role higher.';
    const sentence = time ? parseTime(time) : 0;
    if (sentence === null) return '❌ I don\'t understand that time. Try `30m`, `2h`, `3d` or `1d12h` (max 1 year).';
    await ensure(guild);

    // Temp roles that are mid-countdown shouldn't be restored forever.
    const temp = (await hooks.takeTempRoles?.(guild.id, userId)) || { added: [], restore: [] };
    const rec = { userId, tag: member.user.tag, reason: reason.slice(0, 300), notes: (notes || '').slice(0, 300), byId: moderator.id, byTag: moderator.user.tag,
      jailedAt: Date.now(), releaseAt: sentence ? Date.now() + sentence : null, away: false,
      roleIds: temp.restore, where: where || null };
    s.active[userId] = rec;
    try {
      await applyJail(member, rec);
      rec.roleIds = rec.roleIds.filter(id => !temp.added.includes(id));
      await save(guild.id);
    } catch (err) {
      delete s.active[userId]; await save(guild.id);
      return `❌ Couldn't change their roles: ${err.message}`;
    }
    const ch = guild.channels.cache.get(cfg.channelId);
    const staff = cfg.staffRoleIds.map(id => `<@&${id}>`).join(' ');
    const pub = cfg.publicViewingRoleId ? `<@&${cfg.publicViewingRoleId}>` : '';
    await ch?.send({ content: `${staff} ${pub} <@${userId}> has been <@&${cfg.jailedRoleId}> for ${rec.reason}${rec.where ? ` (in <#${rec.where}>)` : ''}${rec.releaseAt ? ` · out ${ts(rec.releaseAt)}` : ''}`,
      allowedMentions: { roles: [...cfg.staffRoleIds, ...(cfg.publicViewingRoleId ? [cfg.publicViewingRoleId] : [])], users: [userId] } }).catch(() => {});
    const stuck = stuckRoles(member).map(r => `<@&${r.id}>`).join(' ');
    const record = priorText(guild.id, userId);
    await staffLog(guild, `⛓️ <@${userId}> jailed by <@${moderator.id}>\n**Sentence:** ${rec.releaseAt ? `${duration(sentence)}, out ${ts(rec.releaseAt, 'f')}` : 'until released'}\n**Reason:** ${rec.reason}${rec.where ? `\n**Where:** <#${rec.where}>` : ''}${rec.notes ? `\n**Notes:** ${rec.notes}` : ''}${stuck ? `\n⚠️ Couldn't remove: ${stuck}. Check these don't open other channels.` : ''}${record ? `\n\n${record}` : ''}`);
    await refreshSticky(guild);
    return `⛓️ <@${userId}> is in jail${rec.releaseAt ? `, out ${ts(rec.releaseAt)}` : ''}.${stuck ? ` I couldn't remove ${stuck}.` : ''}${record ? `\n\n${record}` : ''}`;
  });
}

function dmText(guild, rec, action, extra) {
  const line = { unjail: `You've been released from jail in **${guild.name}**.`, timeout: `You've been timed out in **${guild.name}**.`,
    kick: `You've been kicked from **${guild.name}**.`, ban: `You've been banned from **${guild.name}**.` }[action];
  const why = action === 'unjail' ? `You were jailed for: ${rec.reason}` : `Reason: ${extra.reason || rec.reason}`;
  return [line, why, extra.message, action === 'unjail' && !extra.message ? 'We hope this doesn\'t happen again.' : ''].filter(Boolean).join('\n').slice(0, 2000);
}

// action: unjail | timeout | kick | ban. All four end the jail stay.
async function release(guild, moderator, userId, action, { reason = '', message = '', dm = true, minutes = 60, system = false, label = '' } = {}) {
  return queue(guild.id, async () => {
    const s = store(guild.id), cfg = s.config, rec = s.active[userId], act = ACTIONS[action];
    if (!cfg || !rec) return '❌ That person isn\'t jailed.';
    if (!system && !isStaff(moderator, cfg)) return '❌ Staff only.';
    if (act.perm && !moderator.permissions.has(act.perm)) return `❌ You need the Discord permission to ${action} people.`;
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member && action !== 'ban') return '❌ They left the server. Their saved roles stay put until they come back. You can still ban.';
    if (member && ((action === 'ban' && !member.bannable) || (action === 'kick' && !member.kickable) || (action === 'timeout' && !member.moderatable)))
      return `❌ I can't ${action} them. Check my permissions and role position.`;

    let dmNote = '';
    const sendDm = async () => {
      if (!dm) return;
      try {
        const user = await client.users.fetch(userId);
        await user.send({ content: dmText(guild, rec, action, { reason, message }), allowedMentions: { parse: [] } });
        dmNote = ' · DM sent';
      } catch { dmNote = ' · DM failed (closed DMs)'; }
    };
    const why = `Jail ${action} by ${moderator.user.tag}: ${reason || rec.reason}`.slice(0, 500);
    // Kick and ban have to DM first: afterwards there's no shared server.
    if (action === 'kick' || action === 'ban') await sendDm();

    // Remove the record first so our own role changes aren't "corrected" by the watcher.
    delete s.active[userId];
    try {
      if (action === 'ban') await guild.members.ban(userId, { reason: why });
      else if (action === 'kick') await member.kick(why);
      else {
        const restore = rec.roleIds.filter(id => { const r = guild.roles.cache.get(id); return r && !r.managed && r.editable; });
        await member.roles.set([...new Set([...stuckRoles(member).map(r => r.id), ...restore])], why);
        if (action === 'timeout') await member.timeout(Math.min(Math.max(minutes, 1), 40320) * 60000, why);
      }
    } catch (err) {
      s.active[userId] = rec; await save(guild.id);
      return `❌ Discord said no: ${err.message}`;
    }
    if (action === 'unjail' || action === 'timeout') await sendDm();

    const lost = rec.roleIds.filter(id => { const r = guild.roles.cache.get(id); return !r || !r.editable; }).length;
    const outcome = label || (action === 'timeout' ? `timed out ${minutes}m` : act.past);
    closeTicket(guild, rec);
    s.history.push({ ...rec, endedAt: Date.now(), outcome, endedById: moderator.id, endedByTag: moderator.user.tag, endReason: reason.slice(0, 300) });
    await save(guild.id);
    await staffLog(guild, `🔓 <@${userId}> **${outcome}** ${system ? 'automatically' : `by <@${moderator.id}>`} after ${duration(Date.now() - rec.jailedAt)}${reason ? `\n**Reason:** ${reason}` : ''}${dmNote}${lost && (action === 'unjail' || action === 'timeout') ? `\n⚠️ ${lost} saved role(s) couldn't be restored.` : ''}`);
    await purgeIfEmpty(guild, rec);
    await refreshSticky(guild);
    return `✅ <@${userId}> ${outcome}${dmNote}.`;
  });
}

// ── appeals ─────────────────────────────────────────────────────────────
// Short delay so replies sent from inside the ticket still land.
function closeTicket(guild, rec) {
  const id = rec.appeal?.channelId; if (!id) return;
  rec.appeal.channelId = null;
  setTimeout(() => guild.channels.cache.get(id)?.delete('Jail appeal closed').catch(() => {}), 10000);
}
function appealBlock(guild, rec) {
  if (!rec) return '❌ Only jailed members can appeal.';
  if (rec.appeal?.channelId && guild.channels.cache.has(rec.appeal.channelId)) return `📜 Your appeal is already open: <#${rec.appeal.channelId}>`;
  const wait = (rec.appeal?.deniedAt || 0) + APPEAL_COOLDOWN_MS;
  return wait > Date.now() ? `⏳ Your last appeal was denied. You can try again ${ts(wait)}.` : null;
}
function appealModal() {
  const row = (id, label, required) => new ActionRowBuilder().addComponents(
    new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(TextInputStyle.Paragraph).setRequired(required).setMaxLength(1000));
  return new ModalBuilder().setCustomId('jail:appealform').setTitle('Jail Appeal')
    .addComponents(row('happened', 'What happened, from your side?', true), row('release', 'Why should you be released?', true), row('other', 'Anything else? (optional)', false));
}
async function openAppeal(guild, userId, answers) {
  return queue(guild.id, async () => {
    const s = store(guild.id), cfg = s.config, rec = s.active[userId];
    const blocked = appealBlock(guild, rec); if (blocked) return blocked;
    let ch;
    try {
      ch = await guild.channels.create({ name: `appeal-${rec.tag}`.slice(0, 90), type: ChannelType.GuildText, parent: cfg.categoryId,
        permissionOverwrites: ticketOverwrites(guild, cfg, userId), reason: 'Jail appeal' });
    } catch (err) { return `❌ Couldn't open the ticket: ${err.message}`; }
    rec.appeal = { channelId: ch.id, openedAt: Date.now(), count: (rec.appeal?.count || 0) + 1, ...answers };
    await save(guild.id);
    const embed = new EmbedBuilder().setColor(COLOR).setTitle(`📜 Appeal from ${rec.tag}`)
      .setDescription(`Jailed for: ${rec.reason}`)
      .addFields({ name: 'Their side', value: answers.happened }, { name: 'Why release them', value: answers.release }, { name: 'Anything else', value: answers.other || 'nothing' });
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`jail:appealyes:${userId}`).setLabel('Accept and release').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`jail:appealno:${userId}`).setLabel('Deny').setStyle(ButtonStyle.Danger));
    await ch.send({ content: `${cfg.staffRoleIds.map(id => `<@&${id}>`).join(' ')} <@${userId}>`, embeds: [embed], components: [row],
      allowedMentions: { roles: cfg.staffRoleIds, users: [userId] } });
    await staffLog(guild, `📜 <@${userId}> opened an appeal: <#${ch.id}>`);
    await refreshSticky(guild);
    return `📜 Appeal filed. Your ticket: <#${ch.id}>`;
  });
}
async function denyAppeal(guild, moderator, userId, reason) {
  return queue(guild.id, async () => {
    const s = store(guild.id), rec = s.active[userId];
    if (!isStaff(moderator, s.config)) return '❌ Staff only.';
    if (!rec?.appeal?.channelId) return '❌ No open appeal.';
    closeTicket(guild, rec);
    rec.appeal.deniedAt = Date.now();
    await save(guild.id);
    let dm = 'DM sent';
    try { await (await client.users.fetch(userId)).send({ content: `Your jail appeal in **${guild.name}** was denied.\nReason: ${reason}`.slice(0, 2000), allowedMentions: { parse: [] } }); }
    catch { dm = 'DM failed (closed DMs)'; }
    await staffLog(guild, `📜 Appeal from <@${userId}> **denied** by <@${moderator.id}>\n**Reason:** ${reason}\n-# Their case: ${rec.appeal.release}`);
    await refreshSticky(guild);
    return `✅ Appeal denied · ${dm}.`;
  });
}

// ── UI ──────────────────────────────────────────────────────────────────
function setupPanel(draft, status = '') {
  const list = ids => ids.length ? ids.map(id => `<@&${id}>`).join(' ') : '*none*';
  const mode = draft.setupMode || 'both';
  const staff = new RoleSelectMenuBuilder().setCustomId('jail:setup:staff').setPlaceholder('Staff role(s) (required)').setMinValues(1).setMaxValues(10);
  const botr = new RoleSelectMenuBuilder().setCustomId('jail:setup:bots').setPlaceholder('Bots role (optional)').setMinValues(0).setMaxValues(5);
  if (draft.staffRoleIds.length) staff.setDefaultRoles(...draft.staffRoleIds);
  if (draft.botRoleIds.length) botr.setDefaultRoles(...draft.botRoleIds);
  const modeMenu = new StringSelectMenuBuilder().setCustomId('jail:setup:mode').setPlaceholder('What to set up').addOptions(
    { label: 'Both: Jail + Cage Match', value: 'both', default: mode === 'both' },
    { label: 'Cage Match only', value: 'cage', default: mode === 'cage' },
    { label: 'Jail only', value: 'jail', default: mode === 'jail' });
  const onOff = v => (v ? 'ON' : 'OFF');
  return {
    embeds: [new EmbedBuilder().setColor(COLOR).setTitle('⛓️ Jail & Cage Match Setup')
      .setDescription(`**1.** Pick what to set up\n**2.** Pick your staff role\n**3.** Pick a bots role if you have one\n**4.** Flip the options you want, then press **Build**\n\n` +
        `I'll make the roles (\`Jailed\` / \`Cage Match\` / \`Public Viewing\`), the channels, and lock the \`Jailed\` and \`Cage Match\` roles out of everything else. Public Viewing is a role anyone can pick up from the \`#public-viewing\` checkpoint to watch, never to chat.\n\n` +
        `**Mode:** \`${mode}\`\n**Staff:** ${list(draft.staffRoleIds)}\n**Bots:** ${list(draft.botRoleIds)}\n` +
        `**Open spectating** (everyone can watch the Cage Match VC without the role): ${onOff(draft.allowOpenSpectate)}\n` +
        `**Delete the welcome message when a match ends:** ${onOff(draft.deleteWelcomeOnEnd)}${status ? `\n\n${status}` : ''}`)],
    components: [
      new ActionRowBuilder().addComponents(modeMenu),
      new ActionRowBuilder().addComponents(staff),
      new ActionRowBuilder().addComponents(botr),
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('jail:setup:build').setLabel('Build').setStyle(ButtonStyle.Success).setDisabled(!draft.staffRoleIds.length),
        new ButtonBuilder().setCustomId('jail:setup:spectate').setLabel(`Open spectating: ${onOff(draft.allowOpenSpectate)}`).setStyle(draft.allowOpenSpectate ? ButtonStyle.Primary : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('jail:setup:cleanup').setLabel(`Delete welcome on end: ${onOff(draft.deleteWelcomeOnEnd)}`).setStyle(draft.deleteWelcomeOnEnd ? ButtonStyle.Primary : ButtonStyle.Secondary)),
    ],
  };
}
const drafts = new Map(); // `${guild}:${user}` -> draft
function draftFor(i) {
  const key = `${i.guildId}:${i.user.id}`;
  if (!drafts.has(key)) {
    const c = store(i.guildId).config;
    drafts.set(key, {
      setupMode: c?.setupMode || 'both',
      staffRoleIds: [...(c?.staffRoleIds || [])], botRoleIds: [...(c?.botRoleIds || [])],
      allowOpenSpectate: !!c?.allowOpenSpectate, deleteWelcomeOnEnd: !!c?.deleteWelcomeOnEnd,
    });
  }
  return drafts.get(key);
}

function dashboardMessage(guild) {
  const s = store(guild.id), cfg = s.config;
  const past = s.history.slice(-5).reverse().map(h => `<@${h.userId}> · ${h.outcome} after ${duration(h.endedAt - h.jailedAt)} · ${h.reason}`).join('\n') || 'Clean record. For now.';
  const info = new EmbedBuilder().setColor(COLOR).setTitle('🗂️ Jail Dashboard')
    .addFields(
      { name: 'Jail', value: cfg.channelId ? `<#${cfg.channelId}> · staff <#${cfg.staffChannelId}>${cfg.jailLogChannelId ? ` · log <#${cfg.jailLogChannelId}>` : ''}` : 'not set up' },
      { name: 'Cage Match', value: cfg.cageVcId ? `<#${cfg.cageVcId}> · role <@&${cfg.cageRoleId}>` : 'not set up' },
      { name: 'Admin-approved channels', value: cfg.adminOverrides?.length ? `${cfg.adminOverrides.map(id => `<#${id}>`).join(' ')}\n*I leave these exactly as an admin set them. Build resets them.*` : 'none' },
      { name: 'Public Viewing', value: cfg.publicViewingRoleId ? `<@&${cfg.publicViewingRoleId}> · checkpoint <#${cfg.checkpointChannelId}>` : 'not set up' },
      { name: 'Staff role', value: cfg.staffRoleIds.map(id => `<@&${id}>`).join(' ') || 'none' },
      { name: `Last 5 of ${s.history.length} (full record: /jail-record)`, value: past.slice(0, 1024) },
    );
  const base = (process.env.DASHBOARD_URL || '').replace(/\/$/, '');
  if (/^https?:/.test(base)) info.setURL(`${base}/jail?guild=${guild.id}`);
  return { embeds: [rosterEmbed(guild), info], components: Object.keys(s.active).length ? [actionRow()] : [], allowedMentions: { parse: [] } };
}

function actionModal(action, rec) {
  const field = (id, label, o = {}) => {
    const t = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(o.long ? TextInputStyle.Paragraph : TextInputStyle.Short).setRequired(!!o.required).setMaxLength(o.max || 300);
    if (o.value) t.setValue(o.value);
    return new ActionRowBuilder().addComponents(t);
  };
  const rows = [];
  if (action === 'timeout') rows.push(field('minutes', 'Minutes (max 40320)', { required: true, value: '60', max: 5 }));
  if (action !== 'unjail') rows.push(field('reason', 'Reason', { required: true, value: rec.reason }));
  rows.push(field('dm', 'DM them? (yes / no)', { required: true, value: 'yes', max: 3 }));
  rows.push(field('message', 'Extra message in the DM (optional)', { long: true, max: 1000, value: action === 'unjail' ? 'We hope this doesn\'t happen again.' : '' }));
  return new ModalBuilder().setCustomId(`jail:do:${action}:${rec.userId}`).setTitle(`${ACTIONS[action].label} ${rec.tag}`.slice(0, 45)).addComponents(...rows);
}

// ── commands ────────────────────────────────────────────────────────────
const withTarget = (c) => c
  .addUserOption(o => o.setName('user').setDescription('Who').setRequired(true))
  .addStringOption(o => o.setName('reason').setDescription('Why').setRequired(true).setMaxLength(300))
  .addBooleanOption(o => o.setName('dm').setDescription('DM them (default: yes)'))
  .addStringOption(o => o.setName('message').setDescription('Extra message for the DM').setMaxLength(1000));
const cmd = (name, desc) => new SlashCommandBuilder().setName(name).setDescription(desc).setDMPermission(false);

const commands = [
  cmd('jail-setup', 'Set up (or repair) jail, cage match, or both').setDefaultMemberPermissions(P.ManageGuild),
  cmd('jail', 'Jail a member (staff)')
    .addUserOption(o => o.setName('who').setDescription('Who').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Why (they can see this)').setRequired(true).setMaxLength(300))
    .addStringOption(o => o.setName('notes').setDescription('Private staff notes').setMaxLength(300))
    .addStringOption(o => o.setName('time').setDescription('Auto-release after: 30m, 2h, 3d, 1d12h (blank = until released)').setMaxLength(20))
    .addChannelOption(o => o.setName('where').setDescription('Where it happened (channel)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildStageVoice, ChannelType.GuildForum, ChannelType.GuildAnnouncement)),
  cmd('unjail', 'Release someone and give their roles back')
    .addUserOption(o => o.setName('user').setDescription('Who').setRequired(true))
    .addBooleanOption(o => o.setName('dm').setDescription('DM them (default: yes)'))
    .addStringOption(o => o.setName('message').setDescription('Extra message for the DM').setMaxLength(1000)),
  cmd('cagematch', 'Send 2 or more members to the Cage Match to sort it out (staff)')
    .addUserOption(o => o.setName('user1').setDescription('First fighter').setRequired(true))
    .addUserOption(o => o.setName('user2').setDescription('Second fighter').setRequired(true))
    .addUserOption(o => o.setName('user3').setDescription('Third fighter (optional)'))
    .addUserOption(o => o.setName('user4').setDescription('Fourth fighter (optional)'))
    .addStringOption(o => o.setName('reason').setDescription('Why they are in the cage').setMaxLength(300))
    .addChannelOption(o => o.setName('where').setDescription('Where it happened (channel)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildStageVoice, ChannelType.GuildForum, ChannelType.GuildAnnouncement)),
  cmd('jail-dashboard', 'Who is jailed, for how long, and history'),
  cmd('jail-record', "Look up someone's jail history")
    .addUserOption(o => o.setName('user').setDescription('Who').setRequired(true)),
  withTarget(cmd('jail-ban', 'Ban a jailed member')),
  withTarget(cmd('jail-kick', 'Kick a jailed member')),
  withTarget(cmd('jail-timeout', 'Release a jailed member into a timeout'))
    .addIntegerOption(o => o.setName('minutes').setDescription('Length (default 60)').setMinValue(1).setMaxValue(40320)),
];

async function handle(i) {
  const isCmd = i.isChatInputCommand?.() && commands.some(c => c.name === i.commandName);
  const isUi = typeof i.customId === 'string' && (i.customId.startsWith('jail:') || i.customId.startsWith('cm:'));
  if (!isCmd && !isUi) return;
  const guild = i.guild;
  if (!guild) return i.reply({ content: '❌ Use this in a server.', flags: EPH });
  const me = await guild.members.fetch(i.user.id);
  const cfg = store(guild.id).config;
  const quiet = content => ({ content, flags: EPH, allowedMentions: { parse: [] } });
  const [, kind, a, b] = isUi ? i.customId.split(':') : [];

  if ((isCmd && i.commandName === 'jail-setup') || kind === 'setup') {
    if (!me.permissions.has(P.ManageGuild)) return i.reply(quiet('❌ You need **Manage Server**.'));
    if (isCmd) { drafts.delete(`${guild.id}:${me.id}`); return i.reply({ ...setupPanel(draftFor(i)), flags: EPH }); }
    const draft = draftFor(i);
    if (a === 'mode') draft.setupMode = i.values[0];
    if (a === 'staff') draft.staffRoleIds = i.values.filter(id => id !== guild.id);
    if (a === 'bots') draft.botRoleIds = i.values.filter(id => id !== guild.id);
    if (a === 'spectate') draft.allowOpenSpectate = !draft.allowOpenSpectate;
    if (a === 'cleanup') draft.deleteWelcomeOnEnd = !draft.deleteWelcomeOnEnd;
    if (a !== 'build') return i.update(setupPanel(draft));
    if (!draft.staffRoleIds.length) return i.reply(quiet('❌ Pick a staff role first.'));
    const missing = NEEDED.filter(n => !guild.members.me.permissions.has(P[n]));
    if (missing.length) return i.update(setupPanel(draft, `❌ Give my role these, then press Build again:\n${missing.map(n => `\`${n}\``).join(' ')}`));
    await i.deferUpdate();
    const result = await queue(guild.id, async () => {
      const st = store(guild.id);
      st.config = { ...(st.config || {}), setupMode: draft.setupMode || 'both', staffRoleIds: draft.staffRoleIds, botRoleIds: draft.botRoleIds,
        allowOpenSpectate: !!draft.allowOpenSpectate, deleteWelcomeOnEnd: !!draft.deleteWelcomeOnEnd, adminOverrides: [] };
      const r = await ensure(guild);
      if (st.config.channelId) await refreshSticky(guild);
      return r;
    });
    const done = store(guild.id).config;
    await staffLog(guild, `⚙️ Setup (${done.setupMode}) by <@${me.id}>`);
    const where = [done.channelId && `jail <#${done.channelId}>`, done.cageVcId && `cage <#${done.cageVcId}>`, done.checkpointChannelId && `checkpoint <#${done.checkpointChannelId}>`].filter(Boolean).join(' · ');
    return i.editReply(setupPanel(draft, `✅ Ready (\`${done.setupMode}\`): ${where}${result.failed.length ? `\n⚠️ Couldn't lock: ${result.failed.slice(0, 15).join(', ')}` : ''}`));
  }

  if (!cfg) return i.reply(quiet('❌ Run `/jail-setup` first.'));

  // Cage Match buttons (We are done fighting / Move to VC / Leave the server)
  if (i.customId?.startsWith('cm:')) {
    return cageMatch.handleInteraction(i, cageCtx());
  }

  // The checkpoint button: anyone can join or leave Public Viewing.
  if (kind === 'watch') {
    const st = store(guild.id);
    const role = guild.roles.cache.get(cfg.publicViewingRoleId);
    if (!role) return i.reply(quiet('❌ Public Viewing isn\'t set up. Ask staff to run `/jail-setup`.'));
    if (st.active[me.id] || cageMatch.isInActiveMatch(st, me.id)) return i.reply(quiet('🔒 You can\'t change spectating while you\'re locked up.'));
    const has = me.roles.cache.has(role.id);
    try { await (has ? me.roles.remove(role, 'Public Viewing: left') : me.roles.add(role, 'Public Viewing: joined')); }
    catch (err) { return i.reply(quiet('❌ I couldn\'t change your role. Staff: my role must sit above **Public Viewing**.')); }
    return i.reply(quiet(has ? '👋 You left Public Viewing.' : '👀 You\'re in. You\'ll be pinged when someone is sent to jail or the Cage Match. Watching only, no chatting.'));
  }

  if (isCmd && i.commandName === 'cagematch') {
    if (!isStaff(me, cfg)) return i.reply(quiet('❌ Staff only.'));
    if (modeOf(cfg) === 'jail' || !cfg.setupMode) return i.reply(quiet('❌ Cage Match isn\'t set up. Run `/jail-setup` and pick Both or Cage Match.'));
    const targets = ['user1', 'user2', 'user3', 'user4'].map(n => i.options.getUser(n)).filter(Boolean);
    await i.deferReply({ flags: EPH });
    const msg = await queue(guild.id, () => cageMatch.startMatch(guild, me, targets.map(u => u.id), i.options.getString('reason') || 'Fighting in server',
      cageCtx(), { where: i.options.getChannel('where')?.id }));
    return i.editReply(quiet(msg));
  }

  // Prisoners use these two, so they come before the staff check.
  if (kind === 'appeal') {
    const blocked = appealBlock(guild, store(guild.id).active[me.id]);
    return blocked ? i.reply(quiet(blocked)) : i.showModal(appealModal());
  }
  if (kind === 'appealform') {
    const get = id => i.fields.getTextInputValue(id).trim();
    await i.deferReply({ flags: EPH });
    return i.editReply(quiet(await openAppeal(guild, me.id, { happened: get('happened'), release: get('release'), other: get('other') })));
  }
  if (!isStaff(me, cfg)) return i.reply(quiet('❌ Staff only.'));

  if (kind === 'panel') return handlePanel(i, { guild, me, cfg, quiet, a, b });

  if (isCmd) {
    const name = i.commandName;
    if (name === 'jail-dashboard') return i.reply({ ...dashboardMessage(guild), flags: EPH });
    if (name === 'jail-record') {
      const user = i.options.getUser('user'), now = store(guild.id).active[user.id];
      return i.reply(quiet(`**Record for <@${user.id}>**\n${now ? `⛓️ In jail now: ${now.reason}\n` : ''}${priorText(guild.id, user.id, 15) || 'No past sentences.'}`.slice(0, 2000)));
    }
    await i.deferReply({ flags: EPH });
    if (name === 'jail') return i.editReply(quiet(await jail(guild, me, i.options.getUser('who').id, i.options.getString('reason'), i.options.getString('notes'), i.options.getString('time'), i.options.getChannel('where')?.id)));
    const action = name === 'unjail' ? 'unjail' : name.slice('jail-'.length);
    return i.editReply(quiet(await release(guild, me, i.options.getUser('user').id, action, {
      reason: i.options.getString('reason') || '', message: i.options.getString('message') || '',
      dm: i.options.getBoolean('dm') ?? true, minutes: i.options.getInteger('minutes') || 60,
    })));
  }

  const active = store(guild.id).active;
  if (kind === 'appealyes') {
    await i.deferReply({ flags: EPH });
    if (!active[a]?.appeal?.channelId) return i.editReply(quiet('❌ No open appeal.'));
    return i.editReply(quiet(await release(guild, me, a, 'unjail', { label: 'released on appeal', message: 'Your appeal was accepted. We hope this doesn\'t happen again.' })));
  }
  if (kind === 'appealno') {
    return i.showModal(new ModalBuilder().setCustomId(`jail:denyform:${a}`).setTitle('Deny appeal').addComponents(new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId('reason').setLabel('Reason (they will be sent this)').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1000))));
  }
  if (kind === 'denyform') {
    await i.deferReply({ flags: EPH });
    return i.editReply(quiet(await denyAppeal(guild, me, a, i.fields.getTextInputValue('reason').trim())));
  }
  if (kind === 'act') {
    const ids = Object.keys(active);
    const target = b || (ids.length === 1 ? ids[0] : null);
    if (target) return active[target] ? i.showModal(actionModal(a, active[target])) : i.reply(quiet('❌ They\'re not jailed anymore.'));
    if (!ids.length) return i.reply(quiet('Nobody is jailed.'));
    const menu = new StringSelectMenuBuilder().setCustomId(`jail:pick:${a}`).setPlaceholder(`Who to ${a}?`)
      .addOptions(ids.slice(0, 25).map(id => ({ label: active[id].tag.slice(0, 100), value: id })));
    return i.reply({ components: [new ActionRowBuilder().addComponents(menu)], flags: EPH });
  }
  if (kind === 'pick') {
    const rec = active[i.values[0]];
    return rec ? i.showModal(actionModal(a, rec)) : i.reply(quiet('❌ They\'re not jailed anymore.'));
  }
  if (kind === 'do') {
    const get = id => { try { return i.fields.getTextInputValue(id).trim(); } catch { return ''; } };
    await i.deferReply({ flags: EPH });
    return i.editReply(quiet(await release(guild, me, b, a, {
      reason: get('reason'), message: get('message'), dm: !/^n/i.test(get('dm')), minutes: parseInt(get('minutes'), 10) || 60,
    })));
  }
}

// ── setup / reset / delete (dashboard + prefix commands) ────────────────
// Drop a server's saved setup, so the sweep stops rebuilding it. History (with saved role IDs) is kept.
function clearSetup(s, why) {
  for (const rec of Object.values(s.active)) s.history.push({ ...rec, endedAt: Date.now(), outcome: why, endedById: client.user.id, endedByTag: client.user.tag, endReason: why });
  s.config = null; s.active = {}; s.cageMatches = {};
}
function forget(gid) {
  return queue(gid, async () => {
    const s = store(gid);
    if (!s.config) return false;
    clearSetup(s, 'bot removed');
    await save(gid);
    return true;
  });
}

async function teardown(guild) {
  const s = store(guild.id), cfg = s.config;
  if (!cfg) return '❌ There\'s no jail setup to delete.';
  const appeals = Object.values(s.active).map(r => r.appeal?.channelId);
  // Everyone gets their roles back before anything is destroyed. If that fails, stop here.
  for (const matchId of Object.keys(s.cageMatches || {})) await cageMatch.endMatch(guild, matchId, 'jail deleted', cageCtx());
  for (const rec of Object.values(s.active)) {
    const member = await guild.members.fetch(rec.userId).catch(() => null);
    if (!member) continue;
    const restore = rec.roleIds.filter(id => { const r = guild.roles.cache.get(id); return r && !r.managed && r.editable; });
    delete s.active[rec.userId];
    try { await member.roles.set([...new Set([...stuckRoles(member).map(r => r.id), ...restore])], 'Jail deleted'); }
    catch (err) { s.active[rec.userId] = rec; await save(guild.id); return `❌ Couldn't give ${rec.tag} their roles back (${err.message}). Nothing deleted.`; }
  }
  const channels = [...appeals, cfg.channelId, cfg.staffChannelId, cfg.jailLogChannelId, cfg.checkpointChannelId, cfg.cageVcId, cfg.logChannelId, cfg.categoryId];
  const roles = [cfg.jailedRoleId, cfg.publicViewingRoleId, cfg.cageRoleId];
  // Forget first, or the watchers put things back while they're being deleted.
  clearSetup(s, 'jail deleted');
  await save(guild.id);

  const failed = [];
  for (const id of channels.filter(Boolean)) {
    const ch = guild.channels.cache.get(id);
    if (ch) await ch.delete('Jail deleted').catch(() => failed.push(`<#${id}>`));
  }
  for (const id of roles.filter(Boolean)) {
    const role = guild.roles.cache.get(id);
    if (role) await role.delete('Jail deleted').catch(() => failed.push(`the ${role.name} role`));
  }
  return failed.length
    ? `⚠️ Jail setup forgotten, but I couldn't delete: ${failed.join(', ')}. Delete those by hand; they won't come back.`
    : '✅ Jail deleted. It will not come back.';
}

const missingPerms = guild => NEEDED.filter(n => !guild.members.me.permissions.has(P[n]));

async function build(guild, settings) {
  const s = store(guild.id);
  s.config = { ...(s.config || {}), ...settings, adminOverrides: [] };
  const r = await ensure(guild);
  if (s.config.channelId) await refreshSticky(guild);
  await save(guild.id);
  return r.failed.length ? `⚠️ Built, but couldn't lock: ${r.failed.slice(0, 15).join(', ')}` : '✅ Jail is set up.';
}

const admin = {
  forget,
  destroy: guild => queue(guild.id, () => teardown(guild)),
  setup: (guild, staffRoleIds, setupMode = 'both') => queue(guild.id, async () => {
    const staff = [].concat(staffRoleIds || []).filter(id => id !== guild.id && guild.roles.cache.has(id));
    if (!staff.length) return '❌ Pick a staff role.';
    if (missingPerms(guild).length) return `❌ My role is missing: ${missingPerms(guild).join(', ')}`;
    return build(guild, { setupMode: ['jail', 'cage', 'both'].includes(setupMode) ? setupMode : 'both', staffRoleIds: staff });
  }),
  reset: guild => queue(guild.id, async () => {
    const old = store(guild.id).config;
    if (!old) return '❌ There\'s no jail setup to reset.';
    if (missingPerms(guild).length) return `❌ My role is missing: ${missingPerms(guild).join(', ')}`;
    const keep = { setupMode: modeOf(old), staffRoleIds: old.staffRoleIds || [], botRoleIds: old.botRoleIds || [],
      allowOpenSpectate: !!old.allowOpenSpectate, deleteWelcomeOnEnd: !!old.deleteWelcomeOnEnd };
    const result = await teardown(guild);
    return result.startsWith('✅') ? build(guild, keep) : result;
  }),
};

// ── web dashboard ───────────────────────────────────────────────────────
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ── dashboard helpers ───────────────────────────────────────────────────
const fmtDate = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
const channelName = (guild, id) => guild.channels.cache.get(id)?.name || id;
const whereText = (guild, id) => id ? `#${esc(channelName(guild, id))}` : '';

// A username, a tag, a mention or an ID -> one guild member, or a readable error.
async function resolveMemberRef(guild, text) {
  const t = String(text || '').trim().replace(/^@/, '');
  if (!t) return { error: 'Type a username, or paste their ID.' };
  const id = t.match(/^<?@?!?(\d{17,20})>?$/)?.[1];
  if (id) {
    const m = await guild.members.fetch(id).catch(() => null);
    return m ? { member: m } : { error: `Nobody in the server has the ID ${id}.` };
  }
  const found = await guild.members.search({ query: t, limit: 6 }).catch(() => null);
  if (!found?.size) return { error: `Nobody matches "${t}".` };
  const low = t.toLowerCase();
  const exact = found.filter(m => m.user.username.toLowerCase() === low || m.displayName.toLowerCase() === low || m.user.tag.toLowerCase() === low);
  const pick = exact.size === 1 ? exact : found.size === 1 ? found : null;
  if (!pick) return { error: `"${t}" matches several people (${[...found.values()].map(m => m.user.tag).join(', ')}). Use the exact username or their ID.` };
  return { member: pick.first() };
}

const WHERE_TYPES = [ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildStageVoice, ChannelType.GuildForum, ChannelType.GuildAnnouncement];
function channelOptions(guild) {
  const list = [...guild.channels.cache.filter(c => WHERE_TYPES.includes(c.type)).values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, 400);
  return `<option value="">(skip)</option>` + list.map(c => `<option value="${c.id}">${[ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(c.type) ? '🔊' : '#'} ${esc(c.name)}</option>`).join('');
}
// Mentions in a result message -> readable names, for the flash banner.
const flashText = (guild, out) => String(out).replace(/<@(\d+)>/g, (_, id) => guild?.members.cache.get(id)?.user.tag || store(guild.id).history.find(h => h.userId === id)?.tag || id)
  .replace(/<#(\d+)>/g, (_, id) => '#' + channelName(guild, id))
  .replace(/<t:(\d+)(?::[a-zA-Z])?>/g, (_, n) => fmtDate(Number(n) * 1000)); // Discord timestamps only render inside Discord

function routes(app, { renderLayout, resolveGuildId }) {
  app.get('/jail', (req, res) => {
    const gid = resolveGuildId(req); if (!gid) return res.redirect('/');
    const guild = client.guilds.cache.get(gid);
    const s = store(gid), cfg = s.config;
    let body = `<div class="page-title">JAIL &amp; CAGE MATCH</div>`;
    if (req.query.flash) body += `<div class="flash ${String(req.query.flash).startsWith('❌') ? 'flash-err' : 'flash-ok'}">${esc(req.query.flash)}</div>`;
    if (guild) {
      const roleOptions = [...guild.roles.cache.values()].filter(r => r.id !== gid && !r.managed).sort((a, b) => b.position - a.position)
        .map(r => `<option value="${r.id}">${esc(r.name)}</option>`).join('');
      const button = (action, label, style, ask) => `<form method="POST" action="/jail/admin/${action}?guild=${gid}" style="display:inline" onsubmit="return confirm('${ask}')"><button class="btn ${style}" type="submit">${label}</button></form>`;
      body += `<div class="card"><div class="card-title">Jail Controls</div>` + (cfg
        ? `${button('reset', '🔁 Reset Jail', 'btn-ghost', 'Release everyone, delete the jail and rebuild it?')} ${button('delete', '🗑 Delete Jail', 'btn-danger', 'Release everyone and delete the jail channels and roles?')}`
        : `<form method="POST" action="/jail/admin/setup?guild=${gid}">
            <div class="form-row"><label>Staff role</label><select name="role" required><option value="">Pick one</option>${roleOptions}</select></div>
            <div class="form-row"><label>What to build</label><select name="mode"><option value="both">Jail and Cage Match</option><option value="jail">Jail only</option><option value="cage">Cage Match only</option></select></div>
            <button class="btn btn-primary" type="submit">⛓️ Set Up Jail</button>
          </form>`) + `</div>`;
    }
    if (guild && cfg) {
      const staff = (cfg.staffRoleIds || []).map(id => esc('@' + (guild.roles.cache.get(id)?.name || id))).join(', ');
      body += `<div class="card"><div class="card-title">Setup</div>
        <p>${[cfg.channelId && `<a href="${channelLink(gid, cfg.channelId)}" target="_blank">Open #jail</a>`,
          cfg.staffChannelId && `<a href="${channelLink(gid, cfg.staffChannelId)}" target="_blank">Open staff channel</a>`,
          cfg.jailLogChannelId && `<a href="${channelLink(gid, cfg.jailLogChannelId)}" target="_blank">Open jail log</a>`,
          cfg.cageVcId && `<a href="${channelLink(gid, cfg.cageVcId)}" target="_blank">Open Cage Match VC</a>`,
          cfg.checkpointChannelId && `<a href="${channelLink(gid, cfg.checkpointChannelId)}" target="_blank">Open #public-viewing</a>`].filter(Boolean).join(' · ')}</p>
        <p>Staff role: ${staff}</p></div>`;
      const canJail = modeOf(cfg) !== 'cage', canCage = !!cfg.setupMode && modeOf(cfg) !== 'jail';
      if (canJail) body += `<div class="card"><div class="card-title">⛓️ Jail someone</div>
        <form method="POST" action="/jail/new?guild=${gid}">
          <div class="form-row"><label>Who (username or ID)</label><input type="text" name="who" required maxlength="100" placeholder="e.g. spicydragon or 123456789012345678"></div>
          <div class="form-row"><label>What for (they can see this)</label><input type="text" name="reason" required maxlength="300"></div>
          <div class="form-row"><label>Where did it happen?</label><select name="where">${channelOptions(guild)}</select></div>
          <div class="form-row"><label>How long (30m, 2h, 3d, 1d12h; blank = until released)</label><input type="text" name="time" maxlength="20"></div>
          <div class="form-row"><label>Private staff notes</label><textarea name="notes" maxlength="300"></textarea></div>
          <button class="btn btn-danger" type="submit">Jail them</button>
        </form></div>`;
      if (canCage) body += `<div class="card"><div class="card-title">🥊 Start a Cage Match</div>
        <form method="POST" action="/cagematch/new?guild=${gid}">
          ${[1, 2, 3, 4].map(n => `<div class="form-row"><label>Fighter ${n}${n > 2 ? ' (optional)' : ''}</label><input type="text" name="who${n}" ${n < 3 ? 'required' : ''} maxlength="100" placeholder="username or ID"></div>`).join('')}
          <div class="form-row"><label>What are they fighting about</label><input type="text" name="reason" maxlength="300"></div>
          <div class="form-row"><label>Where did it happen?</label><select name="where">${channelOptions(guild)}</select></div>
          <button class="btn btn-primary" type="submit">Send them to the cage</button>
        </form></div>`;
      const cards = Object.values(s.active).map(r => `<div class="card">
        <div class="card-title">${esc(r.tag)}${r.away ? ' (left the server)' : ''}</div>
        <p><b>What:</b> ${esc(r.reason)}${r.where ? `<br><b>Where:</b> ${whereText(guild, r.where)}` : ''}<br><b>When:</b> ${fmtDate(r.jailedAt)} (${duration(Date.now() - r.jailedAt)} ago) · jailed by ${esc(r.byTag)}<br>${r.releaseAt ? `Auto-release in ${duration(r.releaseAt - Date.now())}<br>` : ''}${r.appeal?.channelId ? `<a href="${channelLink(gid, r.appeal.channelId)}" target="_blank">📜 Appeal open</a><br>` : ''}${priors(gid, r.userId).length ? `⚠️ Jailed ${priors(gid, r.userId).length} time(s) before<br>` : ''}Reason: ${esc(r.reason)}${r.notes ? `<br>Notes: ${esc(r.notes)}` : ''}</p>
        <form method="POST" action="/jail/action?guild=${gid}" style="margin-top:1rem;">
          <input type="hidden" name="userId" value="${r.userId}">
          <div class="form-row"><label>Reason for kick / ban / timeout (blank = jail reason)</label><input type="text" name="reason" maxlength="300"></div>
          <div class="form-row"><label>Extra DM message (optional)</label><textarea name="message" maxlength="1000"></textarea></div>
          <div class="form-row"><label>Timeout minutes</label><input type="number" name="minutes" value="60" min="1" max="40320"></div>
          <div class="toggle" style="margin-bottom:1rem;"><input type="checkbox" name="dm" id="dm-${r.userId}" checked><label for="dm-${r.userId}">DM them</label></div>
          ${Object.entries(ACTIONS).map(([k, a]) => `<button class="btn ${k === 'ban' ? 'btn-danger' : k === 'unjail' ? 'btn-primary' : 'btn-ghost'}" name="action" value="${k}" onclick="return confirm('${a.label} this member?')">${a.label}</button>`).join(' ')}
        </form></div>`).join('');
      const rows = s.history.slice(-5).reverse().map(h => `<tr><td>${esc(h.tag)}</td><td>${esc(h.reason)}${h.where ? ` <small>(in ${whereText(guild, h.where)})</small>` : ''}</td><td>${esc(h.byTag)}</td><td>${duration(h.endedAt - h.jailedAt)}</td><td>${esc(h.outcome)} by ${esc(h.endedByTag)}</td><td>${new Date(h.endedAt).toISOString().slice(0, 10)}</td></tr>`).join('');
      body += cards || `<div class="card">Nobody is jailed.</div>`;
      const bouts = Object.values(s.cageMatches || {}).filter(m => m.status === 'active').map(m => `<div class="card"><div class="card-title">🥊 Cage Match ${esc(m.id)}</div>
        <p><b>Who:</b> ${m.fighterIds.map(id => esc(guild.members.cache.get(id)?.user.tag || id)).join(', ')}<br><b>What:</b> ${esc(m.reason)}${m.where ? `<br><b>Where:</b> ${whereText(guild, m.where)}` : ''}<br><b>When:</b> ${fmtDate(m.startedAt)} (${duration(Date.now() - m.startedAt)} ago)<br>Agreed to stop: ${m.agreedIds.length}/${m.fighterIds.length}</p>
        <form method="POST" action="/cagematch/end?guild=${gid}" onsubmit="return confirm('End this Cage Match and give everyone their roles back?')"><input type="hidden" name="matchId" value="${esc(m.id)}"><button class="btn btn-ghost" type="submit">End match (staff release)</button></form></div>`).join('');
      body += bouts;
      body += `<div class="card" style="overflow-x:auto;"><div class="card-title">Last 5 · use /jail-record for one person</div>${rows
        ? `<table><tr><th>Who</th><th>Reason</th><th>Jailed by</th><th>Time</th><th>Outcome</th><th>Date</th></tr>${rows}</table>` : 'No past prisoners.'}</div>`;
    }
    res.send(renderLayout({ title: 'Jail', guildId: gid, currentPath: '/jail', allowedGuildIds: req.session.allowedGuildIds || [], username: esc(req.session.userTag), body }));
  });

  const back = (res, gid, out) => res.redirect(`/jail?guild=${gid}&flash=${encodeURIComponent(flashText(client.guilds.cache.get(gid), out))}`);

  app.post('/jail/admin/:action', async (req, res) => {
    // No fallback to another server here: this deletes things.
    const gid = req.query.guild;
    const guild = (req.session.allowedGuildIds || []).includes(gid) && client.guilds.cache.get(gid);
    if (!guild) return res.status(403).send('Not allowed');
    let out = '❌ Bad request.';
    try {
      if (req.params.action === 'setup') out = await admin.setup(guild, req.body.role, req.body.mode);
      else if (req.params.action === 'reset') out = await admin.reset(guild);
      else if (req.params.action === 'delete') out = await admin.destroy(guild);
    } catch (err) { out = `❌ ${err.message}`; }
    back(res, gid, out);
  });

  app.post('/jail/new', async (req, res) => {
    const gid = resolveGuildId(req); if (!gid) return res.redirect('/');
    const guild = client.guilds.cache.get(gid);
    let out = '❌ Bad request.';
    try {
      const mod = await guild?.members.fetch(req.session.userId).catch(() => null);
      if (mod) {
        const { who, reason, notes, time, where } = req.body;
        const r = await resolveMemberRef(guild, who);
        if (r.error) out = `❌ ${r.error}`;
        else if (!String(reason || '').trim()) out = '❌ Give a reason.';
        else out = await jail(guild, mod, r.member.id, String(reason).trim(), String(notes || '').trim(), String(time || '').trim(), guild.channels.cache.has(where) ? where : null);
      }
    } catch (err) { out = `❌ ${err.message}`; }
    back(res, gid, out);
  });

  app.post('/cagematch/new', async (req, res) => {
    const gid = resolveGuildId(req); if (!gid) return res.redirect('/');
    const guild = client.guilds.cache.get(gid);
    let out = '❌ Bad request.';
    try {
      const mod = await guild?.members.fetch(req.session.userId).catch(() => null);
      const cfg = store(gid).config;
      if (!mod || !cfg) out = '❌ Not set up.';
      else if (!isStaff(mod, cfg)) out = '❌ Staff only.';
      else if (!cfg.setupMode || modeOf(cfg) === 'jail') out = '❌ Cage Match isn\'t set up. Run /jail-setup and pick Both or Cage Match.';
      else {
        const ids = [], problems = [];
        for (const n of [1, 2, 3, 4]) {
          const text = String(req.body[`who${n}`] || '').trim();
          if (!text) continue;
          const r = await resolveMemberRef(guild, text);
          if (r.error) problems.push(r.error); else ids.push(r.member.id);
        }
        const where = guild.channels.cache.has(req.body.where) ? req.body.where : null;
        if (problems.length) out = `❌ ${problems.join(' ')}`;
        else out = await queue(gid, () => cageMatch.startMatch(guild, mod, ids, String(req.body.reason || '').trim() || 'Fighting in server', cageCtx(), { where }));
      }
    } catch (err) { out = `❌ ${err.message}`; }
    back(res, gid, out);
  });

  app.post('/cagematch/end', async (req, res) => {
    const gid = resolveGuildId(req); if (!gid) return res.redirect('/');
    const guild = client.guilds.cache.get(gid);
    let out = '❌ Bad request.';
    try {
      const mod = await guild?.members.fetch(req.session.userId).catch(() => null);
      const cfg = store(gid).config;
      if (!mod || !cfg || !isStaff(mod, cfg)) out = '❌ Staff only.';
      else if (!store(gid).cageMatches?.[req.body.matchId]) out = '❌ That match is already over.';
      else { await queue(gid, () => cageMatch.endMatch(guild, req.body.matchId, `released by staff ${mod.user.tag}`, cageCtx())); out = '🏁 Cage Match ended. Everyone has their roles back.'; }
    } catch (err) { out = `❌ ${err.message}`; }
    back(res, gid, out);
  });

  app.post('/jail/action', async (req, res) => {
    const gid = resolveGuildId(req); if (!gid) return res.redirect('/');
    const guild = client.guilds.cache.get(gid);
    const { userId, action, reason, message, minutes, dm } = req.body;
    let out = '❌ Bad request.';
    try {
      const mod = await guild?.members.fetch(req.session.userId).catch(() => null);
      if (mod && ACTIONS[action] && /^\d{17,20}$/.test(userId)) {
        out = await release(guild, mod, userId, action, { reason: String(reason || '').trim(), message: String(message || '').trim(), minutes: parseInt(minutes, 10) || 60, dm: dm === 'on' });
      }
    } catch (err) { out = `❌ ${err.message}`; }
    res.redirect(`/jail?guild=${gid}&flash=${encodeURIComponent(out.replace(/<@(\d+)>/g, (_, id) => store(gid).history.find(h => h.userId === id)?.tag || id))}`);
  });
}

// ── events ──────────────────────────────────────────────────────────────
function on(event, fn) {
  client.on(event, (...args) => Promise.resolve(fn(...args)).catch(err => console.error(`[jail] ${event}:`, err.message)));
}

// Timed sentences. Anyone who has left stays on file until they come back.
async function releaseDue() {
  for (const [gid, s] of data) {
    const guild = client.guilds.cache.get(gid);
    if (!guild || !s.config) continue;
    for (const rec of Object.values(s.active)) {
      if (rec.releaseAt && rec.releaseAt <= Date.now() && !rec.away)
        await release(guild, guild.members.me, rec.userId, 'unjail', { system: true, label: 'sentence served' });
    }
  }
}

function init(c, dbGetter, extraHooks = {}) {
  client = c; getDb = dbGetter; hooks = extraHooks;

  client.on('interactionCreate', i => handle(i).catch(async err => {
    console.error('[jail] interaction:', err);
    const m = { content: '❌ Something went wrong. Check the logs.', flags: EPH };
    await (i.deferred || i.replied ? i.followUp(m) : i.reply(m)).catch(() => {});
  }));

  const sweep = async () => {
    for (const [gid, s] of data) {
      const guild = client.guilds.cache.get(gid);
      if (!guild || !s.config) continue;
      await queue(gid, async () => {
        const r = await ensure(guild);
        if (r.fixed) await staffLog(guild, `🔧 Restored jail permissions on ${r.fixed} channel(s).`);
        // catch anyone who rejoined, or was changed, while the bot was offline
        for (const rec of Object.values(s.active)) {
          const member = await guild.members.fetch(rec.userId).catch(() => null);
          if (!member) continue;
          rec.away = false;
          if (!member.roles.cache.has(s.config.jailedRoleId)) await applyJail(member, rec);
        }
      }).catch(err => console.error('[jail] sweep:', err.message));
    }
  };
  client.once('clientReady', () => {
    setTimeout(sweep, 15000); setInterval(sweep, SWEEP_MS);
    setInterval(() => releaseDue().catch(err => console.error('[jail] timer:', err.message)), TIMER_MS);
  });

  // Kicked means forgotten. Also on join, in case the kick happened while I was offline.
  on('guildDelete', guild => forget(guild.id));
  on('guildCreate', guild => forget(guild.id));

  on('channelCreate', ch => ch.guild && queue(ch.guild.id, () => enforceChannel(ch)));
  // Permission edits by an admin, the owner or another bot are accepted and left alone. Anyone else's get put back.
  on('channelUpdate', (oldCh, ch) => ch.guild && queue(ch.guild.id, async () => {
    const cfg = store(ch.guild.id).config;
    if (!cfg || !overwritesChanged(oldCh, ch)) return;
    if (!(await enforceChannel(ch, { dry: true }))) return; // nothing jail-related is wrong, so nothing to say
    await new Promise(r => setTimeout(r, 1500)); // the audit log runs a moment behind
    const who = await changedBy(ch);
    if (who.kind === 'self') return;
    if (who.kind === 'admin') {
      cfg.adminOverrides = [...new Set([...(cfg.adminOverrides || []), ch.id])];
      await save(ch.guild.id);
      await staffLog(ch.guild, `ℹ️ <@${who.id}> changed permissions on <#${ch.id}>. Admin, owner and bot changes are accepted, so I'm leaving it exactly as they set it. (Pressing **Build** in \`/jail-setup\` puts everything back to default.)`);
      return;
    }
    const fixed = await enforceChannel(ch);
    if (fixed === true) await staffLog(ch.guild, `🔧 Put jail permissions back on <#${ch.id}>${who.id ? ` (changed by <@${who.id}>, who isn't an admin)` : ''}.${who.kind === 'unknown' ? ' *Tip: give me **View Audit Log** and I can tell admin changes, which I accept, from everyone else\'s.*' : ''}`);
  }));

  on('guildMemberUpdate', (oldMember, member) => queue(member.guild.id, async () => {
    const s = store(member.guild.id), cfg = s.config;
    if (!cfg) return;
    // Someone handed out the Cage Match role by hand: isolate them properly.
    if (cfg.cageRoleId && member.roles.cache.has(cfg.cageRoleId) && !oldMember?.roles?.cache?.has(cfg.cageRoleId)) {
      await cageMatch.onRoleAssigned(member, cageCtx());
    }
    if (cageMatch.isInActiveMatch(s, member.id)) return; // fighters are handled by the Cage Match, not the jail watcher
    const rec = s.active[member.id];
    if (!rec) return;
    const fresh = await member.guild.members.fetch({ user: member.id, force: true });
    const extra = fresh.roles.cache.some(r => r.id !== member.guild.id && r.id !== cfg.jailedRoleId && !r.managed && r.editable);
    if (extra || !fresh.roles.cache.has(cfg.jailedRoleId)) {
      await applyJail(fresh, rec); // roles granted while jailed are saved for release
      await staffLog(member.guild, `🔧 Roles of jailed member <@${member.id}> were changed. Re-jailed; new roles are saved for release.`);
    }
  }));

  // Fighters can't wander off to another voice channel.
  on('voiceStateUpdate', (_, newState) => {
    const member = newState.member;
    if (member?.guild) queue(member.guild.id, () => cageMatch.onVoiceStateUpdate(member, newState, { store, save }));
  });

  on('guildMemberRemove', member => queue(member.guild.id, async () => {
    await cageMatch.onMemberLeave(member.guild, member.id, cageCtx()); // a fighter leaving ends the match
    const s = store(member.guild.id), rec = s.active[member.id];
    if (!rec) return; // kick/ban through the jail removes the record first
    rec.away = true; await save(member.guild.id);
    await staffLog(member.guild, `🚪 <@${member.id}> left while jailed. They'll be re-jailed if they come back.`);
    closeTicket(member.guild, rec);
    await save(member.guild.id);
    await purgeIfEmpty(member.guild, rec);
    await refreshSticky(member.guild);
  }));

  on('guildMemberAdd', member => queue(member.guild.id, async () => {
    const rec = store(member.guild.id).active[member.id];
    if (!rec) return;
    await ensure(member.guild);
    rec.away = false;
    await applyJail(member, rec);
    await staffLog(member.guild, `⛓️ <@${member.id}> rejoined and went straight back to jail.`);
    await refreshSticky(member.guild);
  }));

  on('messageCreate', msg => {
    const cfg = msg.guild && store(msg.guild.id).config;
    if (cfg && msg.channelId === cfg.channelId && msg.id !== cfg.stickyMessageId && msg.author.id !== client.user.id) bumpSticky(msg.guild);
  });
}

module.exports = { admin, commands, init, load, routes, NEEDED, guard: { lockOverwritesFor, isManagedChannel, log: staffLog, staffRoleIds: gid => store(gid).config?.staffRoleIds || [] }, _test: { store, jail, release, ensure, openAppeal, denyAppeal, releaseDue, parseTime } };
