// jail.js — isolate disruptive members without kicking or banning them
const {
  SlashCommandBuilder, PermissionFlagsBits: P, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  RoleSelectMenuBuilder, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
  ChannelType, OverwriteType, MessageFlags,
} = require('discord.js');

const COLOR = 0x8a2be2;
const EPH = MessageFlags.Ephemeral;
const COLL = 'jail'; // one document per guild
const HISTORY_MAX = 500;
const SWEEP_MS = 5 * 60 * 1000;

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
  'CreatePublicThreads', 'CreatePrivateThreads', 'MentionEveryone', 'Connect', 'KickMembers', 'BanMembers', 'ModerateMembers'].filter(n => P[n]);

const ACTIONS = {
  unjail:  { label: 'Unjail',  style: ButtonStyle.Success,   past: 'unjailed',  perm: null },
  timeout: { label: 'Timeout', style: ButtonStyle.Secondary, past: 'timed out', perm: P.ModerateMembers },
  kick:    { label: 'Kick',    style: ButtonStyle.Secondary, past: 'kicked',    perm: P.KickMembers },
  ban:     { label: 'Ban',     style: ButtonStyle.Danger,    past: 'banned',    perm: P.BanMembers },
};

let client = null, getDb = null, hooks = {};
const data = new Map(); // guildId -> { config, active, history }

// ── storage ─────────────────────────────────────────────────────────────
async function load() {
  for (const doc of await getDb().collection(COLL).find().toArray()) {
    data.set(doc._id, { config: doc.config || null, active: doc.active || {}, history: doc.history || [] });
  }
  console.log(`[jail] loaded ${data.size} server(s)`);
}
function store(gid) {
  if (!data.has(gid)) data.set(gid, { config: null, active: {}, history: [] });
  return data.get(gid);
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
const channelLink = (gid, cid) => `https://discord.com/channels/${gid}/${cid}`;
const isStaff = (member, cfg) => !!member && (member.permissions.has(P.Administrator) || !!cfg?.staffRoleIds.some(r => member.roles.cache.has(r)));

async function logLine(guild, text, files) {
  const ch = guild.channels.cache.get(store(guild.id).config?.logChannelId);
  if (!ch) return false;
  try {
    await ch.send({ embeds: [new EmbedBuilder().setColor(COLOR).setDescription(text.slice(0, 4000)).setTimestamp()], files, allowedMentions: { parse: [] } });
    return true;
  } catch (err) { console.error('[jail] log failed:', err.message); return false; }
}

// ── permissions ─────────────────────────────────────────────────────────
const sum = list => list.reduce((a, b) => a | b, 0n);
function jailOverwrites(guild, cfg, isLog) {
  const list = [
    { id: guild.id, type: OverwriteType.Role, allow: [], deny: bits('ViewChannel') },
    { id: cfg.jailedRoleId, type: OverwriteType.Role, allow: isLog ? [] : PRISONER, deny: isLog ? bits('ViewChannel') : PRISONER_DENY },
    { id: client.user.id, type: OverwriteType.Member, allow: BOT_SELF, deny: [] },
  ];
  for (const id of new Set([...cfg.staffRoleIds, ...(isLog ? [] : cfg.botRoleIds)])) {
    if (guild.roles.cache.has(id)) list.push({ id, type: OverwriteType.Role, allow: STAFF, deny: [] });
  }
  return list;
}
function matches(channel, wanted) {
  const have = channel.permissionOverwrites.cache;
  return have.size === wanted.length && wanted.every(w => {
    const o = have.get(w.id);
    return o && o.allow.bitfield === sum(w.allow) && o.deny.bitfield === sum(w.deny);
  });
}
// Returns true if something had to be fixed.
async function enforceChannel(channel) {
  const cfg = store(channel.guild.id).config;
  if (!cfg || channel.isThread?.() || !channel.permissionOverwrites) return false;
  const guild = channel.guild;
  const jailArea = [cfg.categoryId, cfg.channelId, cfg.logChannelId].includes(channel.id);
  try {
    if (jailArea) {
      const wanted = jailOverwrites(guild, cfg, channel.id === cfg.logChannelId);
      if (matches(channel, wanted)) return false;
      await channel.permissionOverwrites.set(wanted, 'Jail: restoring locked permissions');
      return true;
    }
    const o = channel.permissionOverwrites.cache.get(cfg.jailedRoleId);
    const want = sum(LOCKED_OUT);
    if (o && (o.deny.bitfield & want) === want && o.allow.bitfield === 0n) return false;
    await channel.permissionOverwrites.edit(cfg.jailedRoleId,
      Object.fromEntries(Object.keys(P).filter(k => LOCKED_OUT.includes(P[k])).map(k => [k, false])),
      { type: OverwriteType.Role, reason: 'Jail: lock Jailed role out' });
    return true;
  } catch (err) { console.error(`[jail] perms on #${channel.name}:`, err.message); return 'failed'; }
}

// Create anything missing, then fix every channel. Safe to run repeatedly.
async function ensure(guild) {
  const s = store(guild.id), cfg = s.config;
  if (!cfg) return { fixed: 0, failed: [] };
  let role = guild.roles.cache.get(cfg.jailedRoleId) || guild.roles.cache.find(r => r.name === 'Jailed' && !r.managed);
  if (!role) role = await guild.roles.create({ name: 'Jailed', permissions: [], mentionable: false, reason: 'Jail setup' });
  if (role.permissions.bitfield !== 0n) await role.setPermissions([], 'Jail: the Jailed role carries no permissions').catch(() => {});
  cfg.jailedRoleId = role.id;

  const make = async (key, name, type, parent) => {
    let ch = guild.channels.cache.get(cfg[key]);
    if (!ch) {
      ch = await guild.channels.create({ name, type, parent, permissionOverwrites: jailOverwrites(guild, cfg, key === 'logChannelId'), reason: 'Jail setup' });
      cfg[key] = ch.id;
    }
    return ch;
  };
  await make('categoryId', 'jail', ChannelType.GuildCategory);
  const jail = await make('channelId', 'jail', ChannelType.GuildText, cfg.categoryId);
  await make('logChannelId', 'jail-logs', ChannelType.GuildText, cfg.categoryId);

  let header = cfg.headerMessageId ? await jail.messages.fetch(cfg.headerMessageId).catch(() => null) : null;
  if (!header) {
    header = await jail.send({ embeds: [new EmbedBuilder().setColor(COLOR).setTitle(`${guild.name} Jail`.slice(0, 256))
      .setDescription('You are here because staff jailed you. Talk it out below. A transcript is saved.')] });
    cfg.headerMessageId = header.id;
    cfg.stickyMessageId = null;
    await header.pin().catch(err => console.error('[jail] pin failed:', err.message));
  }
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

// ── sticky roster ───────────────────────────────────────────────────────
function actionRow(userId) {
  return new ActionRowBuilder().addComponents(Object.entries(ACTIONS).map(([k, a]) =>
    new ButtonBuilder().setCustomId(`jail:act:${k}${userId ? `:${userId}` : ''}`).setLabel(a.label).setStyle(a.style)));
}
function rosterEmbed(guild) {
  const recs = Object.values(store(guild.id).active);
  const lines = recs.map(r => `<@${r.userId}> · ${duration(Date.now() - r.jailedAt)} (since ${ts(r.jailedAt, 'f')})${r.away ? ' · *left the server*' : ''}\nBy <@${r.byId}> · ${r.reason}${r.notes ? `\n-# Notes: ${r.notes}` : ''}`);
  return new EmbedBuilder().setColor(COLOR).setTitle(`⛓️ Currently jailed (${recs.length})`)
    .setDescription((lines.join('\n\n') || 'Nobody. Suspicious.').slice(0, 4000));
}
// The sticky in the jail channel never shows staff notes: prisoners can read it.
function stickyEmbed(guild) {
  const recs = Object.values(store(guild.id).active);
  return new EmbedBuilder().setColor(COLOR).setTitle(`⛓️ Currently jailed (${recs.length})`)
    .setDescription((recs.map(r => `<@${r.userId}> · since ${ts(r.jailedAt)} · ${r.reason}`).join('\n') || 'Nobody. Suspicious.').slice(0, 4000))
    .setFooter({ text: 'Buttons are staff only' });
}
async function refreshSticky(guild) {
  const s = store(guild.id), cfg = s.config;
  const ch = guild.channels.cache.get(cfg?.channelId); if (!ch) return;
  try {
    if (cfg.stickyMessageId) await ch.messages.delete(cfg.stickyMessageId).catch(() => {});
    const m = await ch.send({ embeds: [stickyEmbed(guild)], components: Object.keys(s.active).length ? [actionRow()] : [], allowedMentions: { parse: [] } });
    cfg.stickyMessageId = m.id;
    await save(guild.id);
  } catch (err) { console.error('[jail] sticky failed:', err.message); }
}
const stickyTimers = new Map();
function bumpSticky(guild) {
  clearTimeout(stickyTimers.get(guild.id));
  stickyTimers.set(guild.id, setTimeout(() => queue(guild.id, () => refreshSticky(guild)), 4000));
}

// ── transcript + purge ──────────────────────────────────────────────────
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
async function postTranscript(guild, rec, outcome) {
  const cfg = store(guild.id).config;
  const ch = guild.channels.cache.get(cfg.channelId);
  if (!ch) return false;
  try {
    const msgs = (await fetchAfter(ch, cfg.headerMessageId)).filter(m => m.createdTimestamp >= rec.transcriptFrom && m.id !== cfg.stickyMessageId);
    const lines = msgs.map(m => {
      const extra = [...m.attachments.values()].map(a => `[file: ${a.name}]`).concat((m.embeds || []).map(e => `[embed: ${e.title || e.description || ''}]`));
      return `[${new Date(m.createdTimestamp).toISOString()}] ${m.author.tag} (${m.author.id}): ${[m.content, ...extra].filter(Boolean).join(' ')}`;
    });
    const head = `Jail transcript: ${rec.tag} (${rec.userId})\nReason: ${rec.reason}\nJailed: ${new Date(rec.jailedAt).toISOString()}\nOutcome: ${outcome}\n\n`;
    const files = [{ attachment: Buffer.from(head + (lines.join('\n') || '(no messages)'), 'utf8'), name: `jail-${rec.userId}-${Date.now()}.txt` }];
    // Re-upload attachments: the originals die when the channel is purged.
    const uploads = msgs.flatMap(m => [...m.attachments.values()]).filter(a => a.size <= 8 * 1024 * 1024).slice(0, 9);
    const summary = `🧾 **Transcript** for <@${rec.userId}> (${outcome}) · ${msgs.length} message(s) · ${duration(Date.now() - rec.jailedAt)}`;
    if (await logLine(guild, summary, files)) {
      if (uploads.length) await logLine(guild, `📎 Attachments for <@${rec.userId}>`, uploads.map(a => ({ attachment: a.url, name: a.name })));
      return true;
    }
  } catch (err) { console.error('[jail] transcript failed:', err.message); }
  return false;
}
// Clear everything after the pinned header, but only once nobody present is still using the room.
async function purgeIfEmpty(guild) {
  const s = store(guild.id), cfg = s.config;
  if (Object.values(s.active).some(r => !r.away || r.unsaved)) return false;
  const ch = guild.channels.cache.get(cfg.channelId); if (!ch) return false;
  try {
    const msgs = await fetchAfter(ch, cfg.headerMessageId);
    const fresh = msgs.filter(m => Date.now() - m.createdTimestamp < 13 * 86400000);
    for (let i = 0; i < fresh.length; i += 100) await ch.bulkDelete(fresh.slice(i, i + 100).map(m => m.id), true);
    for (const m of msgs.filter(m => !fresh.includes(m))) await m.delete().catch(() => {});
    cfg.stickyMessageId = null;
    return true;
  } catch (err) { console.error('[jail] purge failed:', err.message); return false; }
}

// ── jail / release ──────────────────────────────────────────────────────
// Roles the bot can never remove: @everyone, booster/integration roles, anything above the bot.
const stuckRoles = member => member.roles.cache.filter(r => r.id !== member.guild.id && (r.managed || !r.editable));

async function applyJail(member, rec) {
  const cfg = store(member.guild.id).config;
  const removable = member.roles.cache.filter(r => r.id !== member.guild.id && r.id !== cfg.jailedRoleId && !r.managed && r.editable).map(r => r.id);
  rec.roleIds = [...new Set([...rec.roleIds, ...removable])];
  await save(member.guild.id); // remember BEFORE stripping, so a crash can't lose roles
  await member.roles.set([...stuckRoles(member).map(r => r.id), cfg.jailedRoleId], 'Jail');
  if (member.voice?.channelId) await member.voice.disconnect('Jail').catch(() => {});
}

async function jail(guild, moderator, userId, reason, notes) {
  return queue(guild.id, async () => {
    const s = store(guild.id), cfg = s.config;
    if (!cfg) return '❌ Run `/jail-setup` first.';
    if (!isStaff(moderator, cfg)) return '❌ Staff only.';
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) return '❌ That person isn\'t in the server.';
    if (s.active[userId]) return '❌ Already jailed.';
    if (member.id === moderator.id) return '❌ You can\'t jail yourself. Try a journal.';
    if (member.user.bot) return '❌ Bots can\'t be jailed.';
    if (member.id === guild.ownerId || member.permissions.has(P.Administrator)) return '❌ Admins and the owner can\'t be jailed. Permissions don\'t apply to them.';
    if (moderator.id !== guild.ownerId && moderator.roles.highest.comparePositionTo(member.roles.highest) <= 0) return '❌ Their top role is equal to or above yours.';
    if (!member.manageable) return '❌ Their role is above mine. Move my role higher.';
    await ensure(guild);

    // Temp roles that are mid-countdown shouldn't be restored forever.
    const temp = (await hooks.takeTempRoles?.(guild.id, userId)) || { added: [], restore: [] };
    const rec = { userId, tag: member.user.tag, reason: reason.slice(0, 300), notes: (notes || '').slice(0, 300), byId: moderator.id, byTag: moderator.user.tag,
      jailedAt: Date.now(), transcriptFrom: Date.now(), away: false,
      roleIds: temp.restore };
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
    await ch?.send({ content: `${staff} <@${userId}> has been <@&${cfg.jailedRoleId}> for ${rec.reason}`,
      allowedMentions: { roles: cfg.staffRoleIds, users: [userId] } }).catch(() => {});
    const stuck = stuckRoles(member).map(r => `<@&${r.id}>`).join(' ');
    await logLine(guild, `⛓️ <@${userId}> jailed by <@${moderator.id}>\n**Reason:** ${rec.reason}${rec.notes ? `\n**Notes:** ${rec.notes}` : ''}${stuck ? `\n⚠️ Couldn't remove: ${stuck}. Check these don't open other channels.` : ''}`);
    await refreshSticky(guild);
    return `⛓️ <@${userId}> is in jail.${stuck ? ` I couldn't remove ${stuck}.` : ''}`;
  });
}

function dmText(guild, rec, action, extra) {
  const line = { unjail: `You've been released from jail in **${guild.name}**.`, timeout: `You've been timed out in **${guild.name}**.`,
    kick: `You've been kicked from **${guild.name}**.`, ban: `You've been banned from **${guild.name}**.` }[action];
  const why = action === 'unjail' ? `You were jailed for: ${rec.reason}` : `Reason: ${extra.reason || rec.reason}`;
  return [line, why, extra.message, action === 'unjail' && !extra.message ? 'We hope this doesn\'t happen again.' : ''].filter(Boolean).join('\n').slice(0, 2000);
}

// action: unjail | timeout | kick | ban. All four end the jail stay.
async function release(guild, moderator, userId, action, { reason = '', message = '', dm = true, minutes = 60 } = {}) {
  return queue(guild.id, async () => {
    const s = store(guild.id), cfg = s.config, rec = s.active[userId], act = ACTIONS[action];
    if (!cfg || !rec) return '❌ That person isn\'t jailed.';
    if (!isStaff(moderator, cfg)) return '❌ Staff only.';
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
    const outcome = action === 'timeout' ? `timed out ${minutes}m` : act.past;
    s.history.push({ ...rec, endedAt: Date.now(), outcome, endedById: moderator.id, endedByTag: moderator.user.tag, endReason: reason.slice(0, 300) });
    await save(guild.id);
    await logLine(guild, `🔓 <@${userId}> **${outcome}** by <@${moderator.id}> after ${duration(Date.now() - rec.jailedAt)}${reason ? `\n**Reason:** ${reason}` : ''}${dmNote}${lost && (action === 'unjail' || action === 'timeout') ? `\n⚠️ ${lost} saved role(s) couldn't be restored.` : ''}`);
    let note = '';
    if (await postTranscript(guild, rec, outcome)) await purgeIfEmpty(guild);
    else note = ' Transcript failed, so I did not purge the channel.';
    await refreshSticky(guild);
    return `✅ <@${userId}> ${outcome}${dmNote}.${note}`;
  });
}

// ── UI ──────────────────────────────────────────────────────────────────
function setupPanel(draft, status = '') {
  const list = ids => ids.length ? ids.map(id => `<@&${id}>`).join(' ') : '*none*';
  const staff = new RoleSelectMenuBuilder().setCustomId('jail:setup:staff').setPlaceholder('Staff role(s) (required)').setMinValues(1).setMaxValues(10);
  const botr = new RoleSelectMenuBuilder().setCustomId('jail:setup:bots').setPlaceholder('Bots role (optional)').setMinValues(0).setMaxValues(5);
  if (draft.staffRoleIds.length) staff.setDefaultRoles(...draft.staffRoleIds);
  if (draft.botRoleIds.length) botr.setDefaultRoles(...draft.botRoleIds);
  return {
    embeds: [new EmbedBuilder().setColor(COLOR).setTitle('⛓️ Jail Setup')
      .setDescription(`**1.** Pick your staff role\n**2.** Pick a bots role if you have one\n**3.** Press **Build jail**\n\nI'll make the \`Jailed\` role, a \`jail\` category with \`#jail\` and \`#jail-logs\`, and lock the role out of everything else.\n\n**Staff:** ${list(draft.staffRoleIds)}\n**Bots:** ${list(draft.botRoleIds)}${status ? `\n\n${status}` : ''}`)],
    components: [
      new ActionRowBuilder().addComponents(staff), new ActionRowBuilder().addComponents(botr),
      new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('jail:setup:build').setLabel('Build jail').setStyle(ButtonStyle.Success).setDisabled(!draft.staffRoleIds.length)),
    ],
  };
}
const drafts = new Map(); // `${guild}:${user}` -> draft
function draftFor(i) {
  const key = `${i.guildId}:${i.user.id}`;
  if (!drafts.has(key)) {
    const c = store(i.guildId).config;
    drafts.set(key, { staffRoleIds: [...(c?.staffRoleIds || [])], botRoleIds: [...(c?.botRoleIds || [])] });
  }
  return drafts.get(key);
}

function dashboardMessage(guild) {
  const s = store(guild.id), cfg = s.config;
  const past = s.history.slice(-8).reverse().map(h => `<@${h.userId}> · ${h.outcome} after ${duration(h.endedAt - h.jailedAt)} · ${h.reason}`).join('\n') || 'Clean record. For now.';
  const info = new EmbedBuilder().setColor(COLOR).setTitle('🗂️ Jail Dashboard')
    .addFields(
      { name: 'Jail', value: `<#${cfg.channelId}> · logs <#${cfg.logChannelId}>` },
      { name: 'Staff role', value: cfg.staffRoleIds.map(id => `<@&${id}>`).join(' ') || 'none' },
      { name: `History (${s.history.length})`, value: past.slice(0, 1024) },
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
  cmd('jail-setup', 'Set up (or repair) the jail').setDefaultMemberPermissions(P.ManageGuild),
  cmd('jail', 'Jail a member (staff)')
    .addUserOption(o => o.setName('who').setDescription('Who').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Why (they can see this)').setRequired(true).setMaxLength(300))
    .addStringOption(o => o.setName('notes').setDescription('Private staff notes').setMaxLength(300)),
  cmd('unjail', 'Release someone and give their roles back')
    .addUserOption(o => o.setName('user').setDescription('Who').setRequired(true))
    .addBooleanOption(o => o.setName('dm').setDescription('DM them (default: yes)'))
    .addStringOption(o => o.setName('message').setDescription('Extra message for the DM').setMaxLength(1000)),
  cmd('jail-dashboard', 'Who is jailed, for how long, and history'),
  withTarget(cmd('jail-ban', 'Ban a jailed member')),
  withTarget(cmd('jail-kick', 'Kick a jailed member')),
  withTarget(cmd('jail-timeout', 'Release a jailed member into a timeout'))
    .addIntegerOption(o => o.setName('minutes').setDescription('Length (default 60)').setMinValue(1).setMaxValue(40320)),
];

async function handle(i) {
  const isCmd = i.isChatInputCommand?.() && commands.some(c => c.name === i.commandName);
  const isUi = typeof i.customId === 'string' && i.customId.startsWith('jail:');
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
    if (a === 'staff') draft.staffRoleIds = i.values.filter(id => id !== guild.id);
    if (a === 'bots') draft.botRoleIds = i.values.filter(id => id !== guild.id);
    if (a !== 'build') return i.update(setupPanel(draft));
    if (!draft.staffRoleIds.length) return i.reply(quiet('❌ Pick a staff role first.'));
    const missing = NEEDED.filter(n => !guild.members.me.permissions.has(P[n]));
    if (missing.length) return i.update(setupPanel(draft, `❌ Give my role these, then press Build again:\n${missing.map(n => `\`${n}\``).join(' ')}`));
    await i.deferUpdate();
    const result = await queue(guild.id, async () => {
      const s = store(guild.id);
      s.config = { ...(s.config || {}), staffRoleIds: draft.staffRoleIds, botRoleIds: draft.botRoleIds };
      const r = await ensure(guild);
      await refreshSticky(guild);
      return r;
    });
    await logLine(guild, `⚙️ Jail set up by <@${me.id}>`);
    return i.editReply(setupPanel(draft, `✅ Jail is ready: <#${store(guild.id).config.channelId}>${result.failed.length ? `\n⚠️ Couldn't lock: ${result.failed.slice(0, 15).join(', ')}` : ''}`));
  }

  if (!cfg) return i.reply(quiet('❌ Run `/jail-setup` first.'));
  if (!isStaff(me, cfg)) return i.reply(quiet('❌ Staff only.'));

  if (isCmd) {
    const name = i.commandName;
    if (name === 'jail-dashboard') return i.reply({ ...dashboardMessage(guild), flags: EPH });
    await i.deferReply({ flags: EPH });
    if (name === 'jail') return i.editReply(quiet(await jail(guild, me, i.options.getUser('who').id, i.options.getString('reason'), i.options.getString('notes'))));
    const action = name === 'unjail' ? 'unjail' : name.slice('jail-'.length);
    return i.editReply(quiet(await release(guild, me, i.options.getUser('user').id, action, {
      reason: i.options.getString('reason') || '', message: i.options.getString('message') || '',
      dm: i.options.getBoolean('dm') ?? true, minutes: i.options.getInteger('minutes') || 60,
    })));
  }

  const active = store(guild.id).active;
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

// ── web dashboard ───────────────────────────────────────────────────────
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function routes(app, { renderLayout, resolveGuildId }) {
  app.get('/jail', (req, res) => {
    const gid = resolveGuildId(req); if (!gid) return res.redirect('/');
    const guild = client.guilds.cache.get(gid);
    const s = store(gid), cfg = s.config;
    let body = `<div class="page-title">JAIL</div>`;
    if (req.query.flash) body += `<div class="flash ${String(req.query.flash).startsWith('❌') ? 'flash-err' : 'flash-ok'}">${esc(req.query.flash)}</div>`;
    if (!guild || !cfg) body += `<div class="card">Not set up yet. Run <code>/jail-setup</code> in Discord.</div>`;
    else {
      const staff = cfg.staffRoleIds.map(id => esc('@' + (guild.roles.cache.get(id)?.name || id))).join(', ');
      body += `<div class="card"><div class="card-title">Setup</div>
        <p><a href="${channelLink(gid, cfg.channelId)}" target="_blank">Open #jail</a> · <a href="${channelLink(gid, cfg.logChannelId)}" target="_blank">Open #jail-logs</a></p>
        <p>Staff role: ${staff}</p></div>`;
      const cards = Object.values(s.active).map(r => `<div class="card">
        <div class="card-title">${esc(r.tag)}${r.away ? ' (left the server)' : ''}</div>
        <p>In jail ${duration(Date.now() - r.jailedAt)} · by ${esc(r.byTag)}<br>Reason: ${esc(r.reason)}${r.notes ? `<br>Notes: ${esc(r.notes)}` : ''}</p>
        <form method="POST" action="/jail/action?guild=${gid}" style="margin-top:1rem;">
          <input type="hidden" name="userId" value="${r.userId}">
          <div class="form-row"><label>Reason for kick / ban / timeout (blank = jail reason)</label><input type="text" name="reason" maxlength="300"></div>
          <div class="form-row"><label>Extra DM message (optional)</label><textarea name="message" maxlength="1000"></textarea></div>
          <div class="form-row"><label>Timeout minutes</label><input type="number" name="minutes" value="60" min="1" max="40320"></div>
          <div class="toggle" style="margin-bottom:1rem;"><input type="checkbox" name="dm" id="dm-${r.userId}" checked><label for="dm-${r.userId}">DM them</label></div>
          ${Object.entries(ACTIONS).map(([k, a]) => `<button class="btn ${k === 'ban' ? 'btn-danger' : k === 'unjail' ? 'btn-primary' : 'btn-ghost'}" name="action" value="${k}" onclick="return confirm('${a.label} this member?')">${a.label}</button>`).join(' ')}
        </form></div>`).join('');
      const rows = s.history.slice(-100).reverse().map(h => `<tr><td>${esc(h.tag)}</td><td>${esc(h.reason)}</td><td>${esc(h.byTag)}</td><td>${duration(h.endedAt - h.jailedAt)}</td><td>${esc(h.outcome)} by ${esc(h.endedByTag)}</td><td>${new Date(h.endedAt).toISOString().slice(0, 10)}</td></tr>`).join('');
      body += cards || `<div class="card">Nobody is jailed.</div>`;
      body += `<div class="card" style="overflow-x:auto;"><div class="card-title">History</div>${rows
        ? `<table><tr><th>Who</th><th>Reason</th><th>Jailed by</th><th>Time</th><th>Outcome</th><th>Date</th></tr>${rows}</table>` : 'No past prisoners.'}</div>`;
    }
    res.send(renderLayout({ title: 'Jail', guildId: gid, currentPath: '/jail', allowedGuildIds: req.session.allowedGuildIds || [], username: esc(req.session.userTag), body }));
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
        if (r.fixed) await logLine(guild, `🔧 Restored jail permissions on ${r.fixed} channel(s).`);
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
  client.once('clientReady', () => { setTimeout(sweep, 15000); setInterval(sweep, SWEEP_MS); });

  on('channelCreate', ch => ch.guild && queue(ch.guild.id, () => enforceChannel(ch)));
  on('channelUpdate', (_, ch) => ch.guild && queue(ch.guild.id, async () => {
    const fixed = await enforceChannel(ch);
    if (fixed === true) await logLine(ch.guild, `🔧 Someone changed jail permissions on <#${ch.id}>. Put them back.`);
  }));

  on('guildMemberUpdate', (_, member) => queue(member.guild.id, async () => {
    const s = store(member.guild.id), rec = s.active[member.id];
    if (!rec) return;
    const fresh = await member.guild.members.fetch({ user: member.id, force: true });
    const extra = fresh.roles.cache.some(r => r.id !== member.guild.id && r.id !== s.config.jailedRoleId && !r.managed && r.editable);
    if (extra || !fresh.roles.cache.has(s.config.jailedRoleId)) {
      await applyJail(fresh, rec); // roles granted while jailed are saved for release
      await logLine(member.guild, `🔧 Roles of jailed member <@${member.id}> were changed. Re-jailed; new roles are saved for release.`);
    }
  }));

  on('guildMemberRemove', member => queue(member.guild.id, async () => {
    const s = store(member.guild.id), rec = s.active[member.id];
    if (!rec) return; // kick/ban through the jail removes the record first
    rec.away = true; await save(member.guild.id);
    await logLine(member.guild, `🚪 <@${member.id}> left while jailed. They'll be re-jailed if they come back.`);
    rec.unsaved = !(await postTranscript(member.guild, rec, 'left the server'));
    await save(member.guild.id);
    if (!rec.unsaved) await purgeIfEmpty(member.guild);
    await refreshSticky(member.guild);
  }));

  on('guildMemberAdd', member => queue(member.guild.id, async () => {
    const rec = store(member.guild.id).active[member.id];
    if (!rec) return;
    await ensure(member.guild);
    rec.away = false;
    if (!rec.unsaved) rec.transcriptFrom = Date.now();
    await applyJail(member, rec);
    await logLine(member.guild, `⛓️ <@${member.id}> rejoined and went straight back to jail.`);
    await refreshSticky(member.guild);
  }));

  on('messageCreate', msg => {
    const cfg = msg.guild && store(msg.guild.id).config;
    if (cfg && msg.channelId === cfg.channelId && msg.id !== cfg.stickyMessageId && msg.author.id !== client.user.id) bumpSticky(msg.guild);
  });
}

module.exports = { commands, init, load, routes, NEEDED, _test: { store, jail, release, ensure } };
