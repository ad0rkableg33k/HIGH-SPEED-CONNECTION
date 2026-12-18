// userinfo.js — /userinfo command + name history tracking
//
//  Public reply  : profile, server details, live status (3 embeds)
//  Staff-only    : a private (ephemeral) follow-up with name history + mutual servers
//                  Staff = Moderate Members, Manage Server or Administrator
//
//  Name history  : per-server, kept only while the member is in the server (deleted on leave),
//                  max 40 entries per member. Matches the Privacy Policy wording.
//  Presence      : needs the privileged Presence Intent. Set PRESENCE_INTENT=true in .env
//                  AFTER turning the intent on in the Developer Portal (index.js reads the same var).

const { EmbedBuilder, PermissionFlagsBits, ActivityType, MessageFlags } = require('discord.js');

const PRESENCE_ON = process.env.PRESENCE_INTENT === 'true';
const HISTORY_CAP = 40;
const COL         = 'name_history';
const FALLBACK    = 0x8a2be2;

let _client = null;
let _getDb  = null;

// ---------------------------------------------------------------- helpers
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const when = (ms, f = 'F') => `<t:${Math.floor(ms / 1000)}:${f}>`;
const nm   = s => (s == null || s === '') ? '—' : clip(String(s).replace(/`/g, "'").replace(/\s+/g, ' '), 50);
const col  = () => { const db = _getDb && _getDb(); return db ? db.collection(COL) : null; };
const logErr = (tag) => (err) => console.error(`[userinfo] ${tag}:`, err.message);

const BADGES = {
  Staff: '🛡️ Discord Staff',                 Partner: '🤝 Partnered Server Owner',
  Hypesquad: '🎉 HypeSquad Events',            BugHunterLevel1: '🐛 Bug Hunter',
  BugHunterLevel2: '🐞 Bug Hunter (Gold)',     HypeSquadOnlineHouse1: '💪 HypeSquad Bravery',
  HypeSquadOnlineHouse2: '🧠 HypeSquad Brilliance', HypeSquadOnlineHouse3: '⚖️ HypeSquad Balance',
  PremiumEarlySupporter: '💎 Early Supporter', VerifiedBot: '✅ Verified Bot',
  VerifiedDeveloper: '🧑‍💻 Early Verified Bot Developer', CertifiedModerator: '🔨 Certified Moderator',
  BotHTTPInteractions: '🌐 Interactions-only Bot', ActiveDeveloper: '🛠️ Active Developer',
};

const KEY_PERMS = [
  ['Administrator', PermissionFlagsBits.Administrator], ['Manage Server', PermissionFlagsBits.ManageGuild],
  ['Manage Roles', PermissionFlagsBits.ManageRoles],     ['Manage Channels', PermissionFlagsBits.ManageChannels],
  ['Manage Messages', PermissionFlagsBits.ManageMessages], ['Manage Nicknames', PermissionFlagsBits.ManageNicknames],
  ['Kick Members', PermissionFlagsBits.KickMembers],     ['Ban Members', PermissionFlagsBits.BanMembers],
  ['Timeout Members', PermissionFlagsBits.ModerateMembers], ['Mention Everyone', PermissionFlagsBits.MentionEveryone],
  ['Mute Members', PermissionFlagsBits.MuteMembers],     ['Deafen Members', PermissionFlagsBits.DeafenMembers],
  ['Move Members', PermissionFlagsBits.MoveMembers],
];

const STATUS = {
  online: '🟢 Online', idle: '🌙 Idle', dnd: '⛔ Do Not Disturb', offline: '⚫ Offline / Invisible',
};
const VERBS = {
  [ActivityType.Playing]: 'Playing', [ActivityType.Streaming]: 'Streaming',
  [ActivityType.Listening]: 'Listening to', [ActivityType.Watching]: 'Watching',
  [ActivityType.Competing]: 'Competing in',
};

function activityLine(a) {
  if (a.type === ActivityType.Custom) {
    const emoji = a.emoji ? (a.emoji.id ? `:${a.emoji.name}:` : a.emoji.name) : '';
    const text  = `${emoji} ${a.state || ''}`.trim();
    return text ? `💬 ${clip(text, 120)}` : null;
  }
  const extra = [a.details, a.state].filter(Boolean).join(' — ');
  return `${VERBS[a.type] || 'Activity:'} **${clip(a.name, 60)}**${extra ? ` — ${clip(extra, 90)}` : ''}`;
}

// ---------------------------------------------------------------- embeds
// One compact embed. Rows are skipped when there's nothing to say (no "None" filler).
function mainEmbed(user, member, guild) {
  const L = [];
  const row = (...parts) => { const p = parts.filter(Boolean); if (p.length) L.push(p.join(' · ')); };

  const sAvatar = member?.avatarURL({ size: 1024 });
  const sBanner = member && typeof member.bannerURL === 'function' ? member.bannerURL({ size: 1024 }) : null;
  const deco    = typeof user.avatarDecorationURL === 'function' ? user.avatarDecorationURL() : null;
  const pg      = user.primaryGuild;
  const links = [
    `[Avatar](${user.displayAvatarURL({ size: 1024 })})`,
    sAvatar && `[Server avatar](${sAvatar})`,
    user.banner && `[Banner](${user.bannerURL({ size: 1024 })})`,
    sBanner && `[Server banner](${sBanner})`,
    deco && `[Decoration](${deco})`,
  ].filter(Boolean).join(', ');

  row(`**ID** ${user.id}`, `**Created** ${when(user.createdTimestamp, 'D')}`, user.bot && '**Bot account**');
  row(pg?.tag && pg.identityEnabled !== false && `**Tag** \`${nm(pg.tag)}\``,
      user.accentColor != null && `**Accent** \`${user.hexAccentColor}\``,
      `**Links** ${links}`);
  const badges = (user.flags?.toArray?.() || []).map(f => BADGES[f]).filter(Boolean);
  if (badges.length) L.push(`**Badges** ${badges.join(', ')}`);

  L.push('', '**In this server**');
  if (!member) {
    L.push('Not in this server, showing global profile only.');
  } else {
    const hr = member.roles.highest;
    const perms = member.permissions.has(PermissionFlagsBits.Administrator)
      ? ['Administrator (all)']
      : KEY_PERMS.filter(([, bit]) => member.permissions.has(bit)).map(([n]) => n);
    row(member.nickname && `**Nick** ${nm(member.nickname)}`,
        member.joinedTimestamp && `**Joined** ${when(member.joinedTimestamp, 'D')}`,
        member.premiumSinceTimestamp && `**Boosting since** ${when(member.premiumSinceTimestamp, 'D')}`);
    row(hr.id !== guild.id && `**Top role** <@&${hr.id}> (${hr.color ? hr.hexColor : 'no color'})`,
        `**Perms** ${clip(perms.length ? perms.join(', ') : 'none notable', 220)}`);
    const until = member.communicationDisabledUntilTimestamp;
    if (until && until > Date.now()) L.push(`⏳ **Timed out** until ${when(until)} (${when(until, 'R')})`);
    if (member.pending) L.push('⏸️ **Pending** membership screening');

    const roles = [...member.roles.cache.filter(r => r.id !== guild.id).sort((a, b) => b.position - a.position).values()];
    if (roles.length) {
      const shown = roles.length <= 8 ? roles : roles.slice(0, 7);
      const rest  = roles.length - shown.length;
      L.push(`**Roles (${roles.length})** ${shown.map(r => `<@&${r.id}>`).join(' ')}${rest ? ` +${rest} more` : ''}`);
    }

    L.push('', '**Live**');
    const v = member.voice;
    let voice = 'Not in a voice channel';
    if (v?.channel) {
      const f = [];
      if (v.serverMute || v.selfMute) f.push('muted');
      if (v.serverDeaf || v.selfDeaf) f.push('deafened');
      f.push(v.selfVideo ? 'camera on' : 'camera off');
      if (v.streaming) f.push('streaming');
      voice = `🔊 <#${v.channel.id}> (${f.join(', ')})`;
    }
    if (PRESENCE_ON) {
      const p = member.presence;
      const plat = p?.clientStatus ? Object.keys(p.clientStatus).map(k => ({ desktop: 'Desktop', mobile: 'Mobile', web: 'Web' }[k] || k)).join(', ') : '';
      row(`${STATUS[p?.status || 'offline'] || p.status}${plat ? ` (${plat})` : ''}`, voice);
      for (const a of (p?.activities || []).map(activityLine).filter(Boolean).slice(0, 5)) L.push(a);
    } else {
      row(voice);
    }
  }

  const e = new EmbedBuilder()
    .setColor(user.accentColor ?? (member?.displayColor || FALLBACK))
    .setTitle(clip(user.globalName && user.globalName !== user.username ? `${user.username} · ${user.globalName}` : user.username, 256))
    .setThumbnail(user.displayAvatarURL({ size: 256 }))
    .setDescription(L.join('\n').slice(0, 4000))
    .setTimestamp();
  const img = sBanner || (user.banner ? user.bannerURL({ size: 512 }) : null);
  if (img) e.setImage(img);
  return e;
}

// ---------------------------------------------------------------- name history
const FIELDS = [['username', 'Username'], ['displayName', 'Display name'], ['nickname', 'Nickname']];

function snapshot(member) {
  return { username: member.user.username, displayName: member.user.globalName ?? null, nickname: member.nickname ?? null };
}
function diff(last, cur, at) {
  const out = [];
  for (const [k, label] of FIELDS) {
    const o = last?.[k] ?? null;
    if (o !== cur[k]) out.push({ type: label, old: o, new: cur[k], at });
  }
  return out;
}

// Compare a member to what we last saw and log any name changes. First sighting = baseline only.
async function record(member) {
  const c = col();
  if (!c || !member || member.user?.bot) return null;
  const _id = `${member.guild.id}:${member.id}`;
  const cur = snapshot(member);
  const doc = await c.findOne({ _id });
  if (!doc) {
    const fresh = { _id, guildId: member.guild.id, userId: member.id, last: cur, history: [] };
    await c.insertOne(fresh).catch(() => {});
    return fresh;
  }
  const entries = diff(doc.last, cur, Date.now());
  if (!entries.length) return doc;
  await c.updateOne({ _id }, { $set: { last: cur }, $push: { history: { $each: entries, $slice: -HISTORY_CAP } } });
  return { ...doc, last: cur, history: [...(doc.history || []), ...entries].slice(-HISTORY_CAP) };
}

// Startup catch-up: baseline everyone, log changes made while the bot was offline,
// and delete records of people who left while the bot was down.
async function sweepGuild(guild) {
  const c = col(); if (!c) return;
  const members = await guild.members.fetch();
  const docs = new Map((await c.find({ guildId: guild.id }).toArray()).map(d => [d._id, d]));
  const seen = new Set(), ops = [], at = Date.now();
  for (const m of members.values()) {
    if (m.user.bot) continue;
    const _id = `${guild.id}:${m.id}`; seen.add(_id);
    const cur = snapshot(m), doc = docs.get(_id);
    if (!doc) { ops.push({ insertOne: { document: { _id, guildId: guild.id, userId: m.id, last: cur, history: [] } } }); continue; }
    const entries = diff(doc.last, cur, at);
    if (entries.length) ops.push({ updateOne: { filter: { _id }, update: { $set: { last: cur }, $push: { history: { $each: entries, $slice: -HISTORY_CAP } } } } });
  }
  for (const _id of docs.keys()) if (!seen.has(_id)) ops.push({ deleteOne: { filter: { _id } } });
  for (let i = 0; i < ops.length; i += 500) await c.bulkWrite(ops.slice(i, i + 500), { ordered: false });
  console.log(`[userinfo] sweep ${guild.name}: ${members.size} members, ${ops.length} writes`);
}

function staffEmbed(doc, user, member, mutual, guild) {
  const L = ['🔒 **Staff only.** Only you can see this message. It includes name history and other servers, so it isn\'t shown to the rest of the channel.', ''];
  L.push('**Previous names (this server)**');
  if (!member) {
    L.push('Name history is deleted when a member leaves the server.');
  } else {
    const hist = [...(doc?.history || [])].reverse();
    const lines = hist.slice(0, 15).map(h => `${when(h.at, 'd')} · **${h.type}:** ${nm(h.old)} → ${nm(h.new)}`);
    const more = hist.length - lines.length;
    L.push(lines.length ? lines.join('\n') + (more > 0 ? `\n…and ${more} older change${more === 1 ? '' : 's'}` : '')
                        : 'None recorded yet. Tracking only started when this feature was deployed.');
  }
  L.push('', `**Mutual servers (${mutual.length})**`);
  L.push(mutual.length
    ? mutual.map(g => `• ${nm(g.name)}${g.id === guild.id ? ' _(this server)_' : ''}${voiceNote(g, user.id)}`).join('\n')
    : 'None (only servers this bot is in are checked).');
  return new EmbedBuilder().setColor(0x555566).setTitle(`Staff only · ${clip(user.username, 80)}`)
    .setDescription(clip(L.join('\n'), 4000))
    .setFooter({ text: 'Staff only · only you can see this' });
}

// ---------------------------------------------------------------- mutual servers
async function mutualGuilds(userId) {
  const guilds = [..._client.guilds.cache.values()].slice(0, 40);
  const hits = await Promise.all(guilds.map(async g => {
    if (g.members.cache.has(userId)) return g;
    try { await g.members.fetch(userId); return g; } catch { return null; }
  }));
  return hits.filter(Boolean);
}

// Live voice state in a given server (read from the gateway cache, never stored)
function voiceNote(g, userId) {
  const v = g.voiceStates?.cache.get(userId);
  if (!v?.channel) return '';
  const f = [];
  if (v.serverMute || v.selfMute) f.push('muted');
  if (v.serverDeaf || v.selfDeaf) f.push('deafened');
  if (v.selfVideo) f.push('camera on');
  if (v.streaming) f.push('streaming');
  return `\n   🔊 In voice: **${nm(v.channel.name)}**${f.length ? ` (${f.join(', ')})` : ''}`;
}

// ---------------------------------------------------------------- the command
async function fetchMember(guild, id) {
  try {
    if (PRESENCE_ON) {
      // asks the gateway for presences too; a plain REST fetch would come back without them
      const found = await guild.members.fetch({ user: [id], withPresences: true });
      const m = found.first();
      if (m) return m;
    }
    return await guild.members.fetch(id);
  } catch { return null; }
}

async function handle(interaction) {
  if (!interaction.guild) return interaction.reply({ content: '❌ Use this inside a server.', flags: MessageFlags.Ephemeral });
  await interaction.deferReply();

  const targetUser = interaction.options.getUser('user');
  const user   = await _client.users.fetch(targetUser.id, { force: true });
  const guild  = interaction.guild;
  const member = await fetchMember(guild, user.id);

  if (member) await record(member).catch(logErr('record'));
  await interaction.editReply({ embeds: [mainEmbed(user, member, guild)] });

  const perms = interaction.memberPermissions;
  const isStaff = perms && (perms.has(PermissionFlagsBits.ModerateMembers) || perms.has(PermissionFlagsBits.ManageGuild));
  if (!isStaff) return;

  const doc    = member ? await col()?.findOne({ _id: `${guild.id}:${user.id}` }).catch(() => null) : null;
  const mutual = await mutualGuilds(user.id).catch(() => []);
  return interaction.followUp({ embeds: [staffEmbed(doc, user, member, mutual, guild)], flags: MessageFlags.Ephemeral });
}

// ---------------------------------------------------------------- wiring
function init(client, getDb) {
  _client = client; _getDb = getDb;
  client.on('guildMemberAdd',    m => record(m).catch(logErr('add')));
  client.on('guildMemberUpdate', (_old, m) => record(m).catch(logErr('update')));
  client.on('userUpdate', (_old, u) => {
    for (const g of client.guilds.cache.values()) { const m = g.members.cache.get(u.id); if (m) record(m).catch(logErr('userUpdate')); }
  });
  client.on('guildMemberRemove', m => { col()?.deleteOne({ _id: `${m.guild.id}:${m.id}` }).catch(logErr('remove')); });
  client.on('guildDelete',       g => { col()?.deleteMany({ guildId: g.id }).catch(logErr('guildDelete')); });
}

async function onReady() {
  const c = col(); if (!c) return;
  await c.createIndex({ guildId: 1 }).catch(() => {});
  for (const g of _client.guilds.cache.values()) await sweepGuild(g).catch(logErr(`sweep ${g.id}`));
}

module.exports = { init, onReady, handle, PRESENCE_ON };
