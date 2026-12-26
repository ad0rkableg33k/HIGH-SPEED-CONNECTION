// permcheck.js — /permcheck: which permissions is the bot missing, where, and which feature needs them.
const { SlashCommandBuilder, PermissionFlagsBits: P, PermissionsBitField, ChannelType, MessageFlags, EmbedBuilder } = require('discord.js');

const EPH = MessageFlags.Ephemeral;
let client = null, sources = () => ({});

const BASE = ['ViewChannel', 'SendMessages', 'EmbedLinks', 'ReadMessageHistory'];
const pretty = n => new PermissionsBitField(P[n]).toArray()[0].replace(/([a-z])([A-Z])/g, '$1 $2');
const isVoice = ch => ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice;

// Work out what is missing. `only` = check just one channel.
function scan(guild, only = null) {
  const me = guild.members.me;
  const s = sources(guild) || {};
  const server = new Map();   // permission -> Set(features)
  const channels = new Map(); // channelId -> Map(permission -> Set(features))
  const roles = new Map();    // problem line -> Set(features)
  const notes = [], checked = [], skipped = [];
  const add = (map, key, feature) => (map.get(key) || map.set(key, new Set()).get(key)).add(feature);

  const needServer = (feature, perms) => {
    for (const n of perms) if (P[n] && !me.permissions.has(P[n])) add(server, n, feature);
  };
  const needChannel = (feature, id, perms) => {
    if (!id) return;
    const ch = guild.channels.cache.get(id);
    if (!ch) { notes.push(`${feature}: a saved channel (\`${id}\`) no longer exists. Pick a new one.`); return; }
    const have = ch.permissionsFor(me);
    const list = perms.filter(n => P[n] && !have?.has(P[n]));
    if (!list.length) return;
    const entry = channels.get(id) || channels.set(id, new Map()).get(id);
    // Without View Channel nothing else works, so report that first.
    for (const n of (list.includes('ViewChannel') ? ['ViewChannel'] : list)) add(entry, n, feature);
  };
  const needRole = (feature, id) => {
    const role = id && guild.roles.cache.get(id);
    if (!id) return;
    if (!role) { notes.push(`${feature}: a saved role (\`${id}\`) no longer exists.`); return; }
    if (role.managed) add(roles, `<@&${id}> is managed by Discord or another bot, so nobody can hand it out`, feature);
    else if (me.roles.highest.comparePositionTo(role) <= 0) add(roles, `Drag my role **above** <@&${id}>`, feature);
  };

  if (only) {
    needChannel('This channel', only.id, isVoice(only)
      ? [...BASE, 'AttachFiles', 'Connect', 'MoveMembers', 'ManageChannels', 'ManageRoles']
      : [...BASE, 'AttachFiles', 'ManageMessages', 'ManageChannels', 'ManageRoles']);
    return { server, channels, roles, notes, checked: ['every channel permission the bot can use'], skipped };
  }

  needServer('Basics', BASE);
  needServer('Channel export / logs', ['AttachFiles']);
  needServer('/purge', ['ManageMessages']);

  const feature = (name, on, fn) => { (on ? checked : skipped).push(name); if (on) fn(); };

  const cam = s.camera;
  feature('Camera Policy', cam?.enabled, () => {
    needServer('Camera Policy', ['MoveMembers']);
    for (const id of s.cameraChannelIds || []) needChannel('Camera Policy', id, ['ViewChannel', 'Connect', 'SendMessages', 'MoveMembers']);
  });

  const pw = s.vcPw;
  const lockedIds = Object.keys(s.vcPwLocks || {});
  feature('VC Passwords', !!(pw?.setterRoleIds?.length || pw?.panelChannelId || lockedIds.length), () => {
    needServer('VC Passwords', ['ManageChannels', 'ManageRoles', 'Connect']);
    needChannel('VC Passwords', pw?.panelChannelId, BASE);
    for (const ch of guild.channels.cache.values()) {
      if (ch.type === ChannelType.GuildVoice) needChannel('VC Passwords', ch.id, ['ViewChannel', 'Connect', 'ManageChannels', 'ManageRoles']);
    }
  });

  const stickyIds = Object.keys(s.sticky || {});
  feature('Sticky Posts', stickyIds.length > 0, () => {
    for (const id of stickyIds) needChannel('Sticky Posts', id, ['ViewChannel', 'SendMessages', 'ReadMessageHistory']);
  });

  const tr = s.temp || {};
  const rules = s.timedRules || [];
  feature('Temp Roles', !!(tr.vcRoleId || rules.length), () => {
    needServer('Temp Roles', ['ManageRoles']);
    needRole('Temp Roles', tr.vcRoleId);
    for (const r of rules) for (const id of [...(r.addRoleIds || []), ...(r.removeRoleIds || [])]) needRole('Temp Roles', id);
    needChannel('Temp Roles', tr.vcTextChannelId, ['ViewChannel', 'SendMessages']);
    needChannel('Temp Roles', tr.announceChannelId, ['ViewChannel', 'SendMessages']);
  });

  const jail = s.jail;
  feature('Jail & Cage Match', !!jail, () => {
    needServer('Jail & Cage Match', s.jailNeeded || []);
    needServer('Jail (telling admin changes apart)', ['ViewAuditLog']);
    for (const id of [jail.jailedRoleId, jail.cageRoleId, jail.publicViewingRoleId]) needRole('Jail & Cage Match', id);
    for (const id of [jail.channelId, jail.staffChannelId, jail.jailLogChannelId, jail.checkpointChannelId]) {
      needChannel('Jail & Cage Match', id, [...BASE, 'ManageChannels', 'ManageRoles', 'ManageMessages']);
    }
    needChannel('Jail & Cage Match', jail.cageVcId, ['ViewChannel', 'Connect', 'ManageChannels', 'ManageRoles', 'MoveMembers']);
  });

  const log = s.serverLog;
  const logIds = [...new Set([log?.channelId, ...Object.values(log?.routes || {})].filter(Boolean))];
  feature('Server Log', logIds.length > 0, () => {
    needServer('Server Log', ['ViewAuditLog']);
    for (const id of logIds) needChannel('Server Log', id, ['ViewChannel', 'SendMessages', 'EmbedLinks', 'AttachFiles']);
  });

  const watched = s.syncTargets || [];
  feature('Sync Guard', watched.length > 0, () => {
    needServer('Sync Guard', ['ManageChannels', 'ManageRoles']);
    for (const id of watched) {
      needChannel('Sync Guard', id, ['ViewChannel', 'ManageChannels', 'ManageRoles']);
      for (const ch of guild.channels.cache.values()) if (ch.parentId === id) needChannel('Sync Guard', ch.id, ['ViewChannel', 'ManageChannels', 'ManageRoles']);
    }
  });

  return { server, channels, roles, notes, checked, skipped };
}

// Turn a scan into sections of text. `label` renders channels and roles for Discord or the web.
function report(guild, result) {
  const { server, channels, roles, notes } = result;
  const why = set => [...set].join(', ');
  const sections = [];
  if (server.size) sections.push({
    title: '🛡️ Missing server-wide',
    hint: 'Fix: Server Settings → Roles → my bot role → Permissions',
    lines: [...server].map(([n, f]) => `• **${pretty(n)}** · for ${why(f)}`),
  });
  if (roles.size) sections.push({
    title: '🪜 Role order',
    hint: 'Fix: Server Settings → Roles → drag my bot role higher',
    lines: [...roles].map(([line, f]) => `• ${line} · for ${why(f)}`),
  });
  if (channels.size) {
    const lines = [...channels].map(([id, perms]) => {
      const ch = guild.channels.cache.get(id);
      const features = new Set([...perms.values()].flatMap(v => [...v]));
      return `• <#${id}>${ch?.parent ? ` (in ${ch.parent.name})` : ''}: **${[...perms.keys()].map(pretty).join(', ')}** · for ${why(features)}`;
    });
    sections.push({ title: `📍 Missing in ${channels.size} channel(s)`, hint: 'Fix: Edit Channel (or its category) → Permissions → add my role → turn these ✅', lines });
  }
  if (notes.length) sections.push({ title: '🧩 Other things to fix', hint: '', lines: [...new Set(notes)].map(n => `• ${n}`) });
  return sections;
}

function embeds(guild, result) {
  const sections = report(guild, result);
  const admin = guild.members.me.permissions.has(P.Administrator);
  const foot = [`Checked: ${result.checked.join(', ') || 'basics only'}`, result.skipped.length ? `Not set up, so skipped: ${result.skipped.join(', ')}` : ''].filter(Boolean).join('\n');
  const out = [];
  for (const sec of sections) {
    let text = sec.hint ? `-# ${sec.hint}\n` : '';
    for (const line of sec.lines) {
      if (text.length + line.length > 3900) { out.push(new EmbedBuilder().setTitle(sec.title).setDescription(text)); text = ''; }
      text += `${line}\n`;
    }
    out.push(new EmbedBuilder().setTitle(sec.title).setDescription(text));
  }
  if (!out.length) out.push(new EmbedBuilder().setTitle('✅ All good').setDescription(admin ? 'I have Administrator and nothing is out of order.' : 'I have everything I need for what is set up.'));
  out.forEach(e => e.setColor(sections.length ? 0xed4245 : 0x57f287));
  out[out.length - 1].setFooter({ text: foot.slice(0, 2000) });
  return out;
}

// Discord allows 10 embeds and 6,000 characters per message, so send in chunks.
function chunk(list) {
  const out = [[]]; let size = 0;
  for (const e of list) {
    if (out[out.length - 1].length && (size + e.length > 5800 || out[out.length - 1].length >= 10)) { out.push([]); size = 0; }
    out[out.length - 1].push(e); size += e.length;
  }
  return out;
}

const commands = [
  new SlashCommandBuilder().setName('permcheck').setDescription('Check which permissions I am missing, and where (Manage Server)')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addChannelOption(o => o.setName('channel').setDescription('Check just this channel (leave empty to check everything)')),
];

async function handle(i) {
  if (!i.isChatInputCommand?.() || i.commandName !== 'permcheck') return;
  if (!i.guild) return i.reply({ content: '❌ Use this in a server.', flags: EPH });
  if (!i.memberPermissions?.has(P.ManageGuild)) return i.reply({ content: '❌ You need **Manage Server**.', flags: EPH });
  await i.deferReply({ flags: EPH });
  await i.guild.members.fetchMe({ force: true });
  const picked = i.options.getChannel('channel');
  const only = picked ? i.guild.channels.cache.get(picked.id) : null;
  const [first, ...rest] = chunk(embeds(i.guild, scan(i.guild, only)));
  await i.editReply({ embeds: first, allowedMentions: { parse: [] } });
  for (const part of rest) await i.followUp({ embeds: part, flags: EPH, allowedMentions: { parse: [] } });
}

// ── web dashboard page ──────────────────────────────────────────────────
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function html(guild, text) {
  return esc(text.replace(/<#(\d+)>/g, (_, id) => `#${guild.channels.cache.get(id)?.name || id}`)
    .replace(/&?<@&(\d+)>/g, (_, id) => `@${guild.roles.cache.get(id)?.name || id}`))
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`/g, '');
}
function routes(app, { renderLayout, resolveGuildId }) {
  app.get('/permissions', async (req, res) => {
    const gid = resolveGuildId(req); if (!gid) return res.redirect('/');
    const guild = client.guilds.cache.get(gid);
    let body = '<div class="page-title">PERMISSION CHECK</div><div class="page-sub">What I am missing, and where. Refresh to check again.</div>';
    try {
      await guild.members.fetchMe({ force: true });
      const result = scan(guild);
      const sections = report(guild, result);
      body += sections.map(sec => `<div class="card"><div class="card-title">${esc(sec.title)}</div>${sec.hint ? `<p style="color:var(--muted);margin-bottom:.75rem;">${esc(sec.hint)}</p>` : ''}${sec.lines.map(l => `<p>${html(guild, l)}</p>`).join('')}</div>`).join('')
        || '<div class="card">✅ I have everything I need for what is set up.</div>';
      body += `<p style="color:var(--muted);">Checked: ${esc(result.checked.join(', ') || 'basics only')}${result.skipped.length ? `<br>Not set up, so skipped: ${esc(result.skipped.join(', '))}` : ''}</p>`;
    } catch (err) {
      console.error('[permcheck] page:', err.message);
      body += '<div class="card">❌ Couldn\'t check right now. See the bot logs.</div>';
    }
    res.send(renderLayout({ title: 'Permissions', guildId: gid, currentPath: '/permissions', allowedGuildIds: req.session.allowedGuildIds || [], username: esc(req.session.userTag), body }));
  });
}

function init(c, getSources) {
  client = c; sources = getSources;
  client.on('interactionCreate', i => handle(i).catch(async err => {
    console.error('[permcheck] interaction:', err);
    const m = { content: '❌ Something went wrong. Check the logs.', flags: EPH };
    await (i.deferred || i.replied ? i.followUp(m) : i.reply(m)).catch(() => {});
  }));
}

// Plain-text report, for `@bot permcheck`.
async function textReport(guild) {
  await guild.members.fetchMe({ force: true });
  const sections = report(guild, scan(guild));
  if (!sections.length) return '✅ I have everything I need for what is set up.';
  return sections.map(s => [`**${s.title}**`, s.hint, ...s.lines].filter(Boolean).join('\n')).join('\n\n');
}

module.exports = { textReport, commands, init, routes, _test: { scan, report, embeds, chunk, html } };
