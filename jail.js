// jail.js — isolate disruptive members without kicking or banning them
const {
  SlashCommandBuilder, PermissionFlagsBits: P, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  RoleSelectMenuBuilder, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
  ChannelType, OverwriteType, MessageFlags,
} = require('discord.js');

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
const channelLink = (gid, cid) => `https://discord.com/channels/${gid}/${cid}`;
const isStaff = (member, cfg) => !!member && (member.permissions.has(P.Administrator) || !!cfg?.staffRoleIds.some(r => member.roles.cache.has(r)));

async function staffLog(guild, text) {
  const ch = guild.channels.cache.get(store(guild.id).config?.staffChannelId);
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
    { id: cfg.jailedRoleId, type: OverwriteType.Role, allow: staffOnly ? [] : PRISONER, deny: staffOnly ? bits('ViewChannel') : PRISONER_DENY },
    { id: client.user.id, type: OverwriteType.Member, allow: BOT_SELF, deny: [] },
  ];
  for (const id of new Set([...cfg.staffRoleIds, ...(staffOnly ? [] : cfg.botRoleIds)])) {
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
// Returns true if something had to be fixed.
async function enforceChannel(channel) {
  const cfg = store(channel.guild.id).config;
  if (!cfg || channel.isThread?.() || !channel.permissionOverwrites) return false;
  const guild = channel.guild;
  const jailArea = [cfg.categoryId, cfg.channelId, cfg.staffChannelId].includes(channel.id);
  const appellant = Object.values(store(guild.id).active).find(r => r.appeal?.channelId === channel.id);
  try {
    if (jailArea || appellant) {
      const wanted = appellant ? ticketOverwrites(guild, cfg, appellant.userId) : jailOverwrites(guild, cfg, channel.id === cfg.staffChannelId);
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
      ch = await guild.channels.create({ name, type, parent, permissionOverwrites: jailOverwrites(guild, cfg, key === 'staffChannelId'), reason: 'Jail setup' });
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
  await make('categoryId', 'jail', ChannelType.GuildCategory);
  const jail = await make('channelId', 'jail', ChannelType.GuildText, cfg.categoryId);
  await make('staffChannelId', 'jail-staff', ChannelType.GuildText, cfg.categoryId);

  let header = cfg.headerMessageId ? await jail.messages.fetch(cfg.headerMessageId).catch(() => null) : null;
  if (!header) {
    header = await jail.send({ embeds: [new EmbedBuilder().setColor(COLOR).setTitle(`${guild.name} Jail`.slice(0, 256))
      .setDescription('You are here because staff jailed you. Talk it out below, or press **Appeal** to ask for release.')] });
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
// Clear everything after the pinned header, but only once nobody present is still using the room.
async function purgeIfEmpty(guild) {
  const s = store(guild.id), cfg = s.config;
  if (Object.values(s.active).some(r => !r.away)) return false;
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

async function jail(guild, moderator, userId, reason, notes, time) {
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
    const sentence = time ? parseTime(time) : 0;
    if (sentence === null) return '❌ I don\'t understand that time. Try `30m`, `2h`, `3d` or `1d12h` (max 1 year).';
    await ensure(guild);

    // Temp roles that are mid-countdown shouldn't be restored forever.
    const temp = (await hooks.takeTempRoles?.(guild.id, userId)) || { added: [], restore: [] };
    const rec = { userId, tag: member.user.tag, reason: reason.slice(0, 300), notes: (notes || '').slice(0, 300), byId: moderator.id, byTag: moderator.user.tag,
      jailedAt: Date.now(), releaseAt: sentence ? Date.now() + sentence : null, away: false,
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
    await ch?.send({ content: `${staff} <@${userId}> has been <@&${cfg.jailedRoleId}> for ${rec.reason}${rec.releaseAt ? ` · out ${ts(rec.releaseAt)}` : ''}`,
      allowedMentions: { roles: cfg.staffRoleIds, users: [userId] } }).catch(() => {});
    const stuck = stuckRoles(member).map(r => `<@&${r.id}>`).join(' ');
    const record = priorText(guild.id, userId);
    await staffLog(guild, `⛓️ <@${userId}> jailed by <@${moderator.id}>\n**Sentence:** ${rec.releaseAt ? `${duration(sentence)}, out ${ts(rec.releaseAt, 'f')}` : 'until released'}\n**Reason:** ${rec.reason}${rec.notes ? `\n**Notes:** ${rec.notes}` : ''}${stuck ? `\n⚠️ Couldn't remove: ${stuck}. Check these don't open other channels.` : ''}${record ? `\n\n${record}` : ''}`);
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
    await purgeIfEmpty(guild);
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
  const staff = new RoleSelectMenuBuilder().setCustomId('jail:setup:staff').setPlaceholder('Staff role(s) (required)').setMinValues(1).setMaxValues(10);
  const botr = new RoleSelectMenuBuilder().setCustomId('jail:setup:bots').setPlaceholder('Bots role (optional)').setMinValues(0).setMaxValues(5);
  if (draft.staffRoleIds.length) staff.setDefaultRoles(...draft.staffRoleIds);
  if (draft.botRoleIds.length) botr.setDefaultRoles(...draft.botRoleIds);
  return {
    embeds: [new EmbedBuilder().setColor(COLOR).setTitle('⛓️ Jail Setup')
      .setDescription(`**1.** Pick your staff role\n**2.** Pick a bots role if you have one\n**3.** Press **Build jail**\n\nI'll make the \`Jailed\` role, a \`jail\` category with \`#jail\` and \`#jail-staff\`, and lock the role out of everything else.\n\n**Staff:** ${list(draft.staffRoleIds)}\n**Bots:** ${list(draft.botRoleIds)}${status ? `\n\n${status}` : ''}`)],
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
  const past = s.history.slice(-5).reverse().map(h => `<@${h.userId}> · ${h.outcome} after ${duration(h.endedAt - h.jailedAt)} · ${h.reason}`).join('\n') || 'Clean record. For now.';
  const info = new EmbedBuilder().setColor(COLOR).setTitle('🗂️ Jail Dashboard')
    .addFields(
      { name: 'Jail', value: `<#${cfg.channelId}> · staff <#${cfg.staffChannelId}>` },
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
  cmd('jail-setup', 'Set up (or repair) the jail').setDefaultMemberPermissions(P.ManageGuild),
  cmd('jail', 'Jail a member (staff)')
    .addUserOption(o => o.setName('who').setDescription('Who').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Why (they can see this)').setRequired(true).setMaxLength(300))
    .addStringOption(o => o.setName('notes').setDescription('Private staff notes').setMaxLength(300))
    .addStringOption(o => o.setName('time').setDescription('Auto-release after: 30m, 2h, 3d, 1d12h (blank = until released)').setMaxLength(20)),
  cmd('unjail', 'Release someone and give their roles back')
    .addUserOption(o => o.setName('user').setDescription('Who').setRequired(true))
    .addBooleanOption(o => o.setName('dm').setDescription('DM them (default: yes)'))
    .addStringOption(o => o.setName('message').setDescription('Extra message for the DM').setMaxLength(1000)),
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
    await staffLog(guild, `⚙️ Jail set up by <@${me.id}>`);
    return i.editReply(setupPanel(draft, `✅ Jail is ready: <#${store(guild.id).config.channelId}>${result.failed.length ? `\n⚠️ Couldn't lock: ${result.failed.slice(0, 15).join(', ')}` : ''}`));
  }

  if (!cfg) return i.reply(quiet('❌ Run `/jail-setup` first.'));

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

  if (isCmd) {
    const name = i.commandName;
    if (name === 'jail-dashboard') return i.reply({ ...dashboardMessage(guild), flags: EPH });
    if (name === 'jail-record') {
      const user = i.options.getUser('user'), now = store(guild.id).active[user.id];
      return i.reply(quiet(`**Record for <@${user.id}>**\n${now ? `⛓️ In jail now: ${now.reason}\n` : ''}${priorText(guild.id, user.id, 15) || 'No past sentences.'}`.slice(0, 2000)));
    }
    await i.deferReply({ flags: EPH });
    if (name === 'jail') return i.editReply(quiet(await jail(guild, me, i.options.getUser('who').id, i.options.getString('reason'), i.options.getString('notes'), i.options.getString('time'))));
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
        <p><a href="${channelLink(gid, cfg.channelId)}" target="_blank">Open #jail</a> · <a href="${channelLink(gid, cfg.staffChannelId)}" target="_blank">Open #jail-staff</a></p>
        <p>Staff role: ${staff}</p></div>`;
      const cards = Object.values(s.active).map(r => `<div class="card">
        <div class="card-title">${esc(r.tag)}${r.away ? ' (left the server)' : ''}</div>
        <p>In jail ${duration(Date.now() - r.jailedAt)} · by ${esc(r.byTag)}<br>${r.releaseAt ? `Auto-release in ${duration(r.releaseAt - Date.now())}<br>` : ''}${r.appeal?.channelId ? `<a href="${channelLink(gid, r.appeal.channelId)}" target="_blank">📜 Appeal open</a><br>` : ''}${priors(gid, r.userId).length ? `⚠️ Jailed ${priors(gid, r.userId).length} time(s) before<br>` : ''}Reason: ${esc(r.reason)}${r.notes ? `<br>Notes: ${esc(r.notes)}` : ''}</p>
        <form method="POST" action="/jail/action?guild=${gid}" style="margin-top:1rem;">
          <input type="hidden" name="userId" value="${r.userId}">
          <div class="form-row"><label>Reason for kick / ban / timeout (blank = jail reason)</label><input type="text" name="reason" maxlength="300"></div>
          <div class="form-row"><label>Extra DM message (optional)</label><textarea name="message" maxlength="1000"></textarea></div>
          <div class="form-row"><label>Timeout minutes</label><input type="number" name="minutes" value="60" min="1" max="40320"></div>
          <div class="toggle" style="margin-bottom:1rem;"><input type="checkbox" name="dm" id="dm-${r.userId}" checked><label for="dm-${r.userId}">DM them</label></div>
          ${Object.entries(ACTIONS).map(([k, a]) => `<button class="btn ${k === 'ban' ? 'btn-danger' : k === 'unjail' ? 'btn-primary' : 'btn-ghost'}" name="action" value="${k}" onclick="return confirm('${a.label} this member?')">${a.label}</button>`).join(' ')}
        </form></div>`).join('');
      const rows = s.history.slice(-5).reverse().map(h => `<tr><td>${esc(h.tag)}</td><td>${esc(h.reason)}</td><td>${esc(h.byTag)}</td><td>${duration(h.endedAt - h.jailedAt)}</td><td>${esc(h.outcome)} by ${esc(h.endedByTag)}</td><td>${new Date(h.endedAt).toISOString().slice(0, 10)}</td></tr>`).join('');
      body += cards || `<div class="card">Nobody is jailed.</div>`;
      body += `<div class="card" style="overflow-x:auto;"><div class="card-title">Last 5 · use /jail-record for one person</div>${rows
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

  on('channelCreate', ch => ch.guild && queue(ch.guild.id, () => enforceChannel(ch)));
  on('channelUpdate', (_, ch) => ch.guild && queue(ch.guild.id, async () => {
    const fixed = await enforceChannel(ch);
    if (fixed === true) await staffLog(ch.guild, `🔧 Someone changed jail permissions on <#${ch.id}>. Put them back.`);
  }));

  on('guildMemberUpdate', (_, member) => queue(member.guild.id, async () => {
    const s = store(member.guild.id), rec = s.active[member.id];
    if (!rec) return;
    const fresh = await member.guild.members.fetch({ user: member.id, force: true });
    const extra = fresh.roles.cache.some(r => r.id !== member.guild.id && r.id !== s.config.jailedRoleId && !r.managed && r.editable);
    if (extra || !fresh.roles.cache.has(s.config.jailedRoleId)) {
      await applyJail(fresh, rec); // roles granted while jailed are saved for release
      await staffLog(member.guild, `🔧 Roles of jailed member <@${member.id}> were changed. Re-jailed; new roles are saved for release.`);
    }
  }));

  on('guildMemberRemove', member => queue(member.guild.id, async () => {
    const s = store(member.guild.id), rec = s.active[member.id];
    if (!rec) return; // kick/ban through the jail removes the record first
    rec.away = true; await save(member.guild.id);
    await staffLog(member.guild, `🚪 <@${member.id}> left while jailed. They'll be re-jailed if they come back.`);
    closeTicket(member.guild, rec);
    await save(member.guild.id);
    await purgeIfEmpty(member.guild);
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

module.exports = { commands, init, load, routes, NEEDED, _test: { store, jail, release, ensure, openAppeal, denyAppeal, releaseDue, parseTime } };
