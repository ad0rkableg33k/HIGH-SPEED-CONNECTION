// serverlog.js — a server log: who joined/left, what was edited or deleted (and who deleted it), bans, kicks, timeouts,
// role / channel / server changes, voice activity and AutoMod hits, each with WHO did it.
//
// Two sources:
//   1. The audit log feed (guildAuditLogEntryCreate): the one place Discord says who did something.
//   2. Gateway events for what the audit log doesn't cover: joins, leaves, message edits and deletes, voice, AutoMod.
//
// Message edits/deletes come from the RAW gateway packets, because discord.js drops them for any message it hasn't cached.
// The text of a message is only available when the Message Content intent is on (MESSAGE_CONTENT_INTENT=true), and only for
// messages sent while the bot has been running (they're kept in memory, never written to disk).
const {
  SlashCommandBuilder, PermissionFlagsBits: P, PermissionsBitField, ChannelType, OverwriteType, MessageFlags,
  EmbedBuilder, AttachmentBuilder, AuditLogEvent: A, ActionRowBuilder, StringSelectMenuBuilder, GatewayIntentBits,
} = require('discord.js');

const COLL = 'serverlog';
const EPH = MessageFlags.Ephemeral;
const CACHE_MAX = 30000;       // messages remembered in memory
const FLUSH_MS = 1500;         // log lines are batched (up to 10 per message) so Discord's rate limits are never a problem
const FLOOD_MAX = 150;         // most lines buffered per channel before the rest are dropped (with a note)
const RING_MS = 90 * 1000;

let client = null, getDb = null, hooks = {};
const data = new Map(); // guildId -> config

// ── categories ──────────────────────────────────────────────────────────
const CATS = {
  members:    { label: 'Members',    emoji: '👥', color: 0x57f287, on: true,  desc: 'Joins, leaves, nickname and avatar changes, boosts' },
  messages:   { label: 'Messages',   emoji: '💬', color: 0x5865f2, on: true,  desc: 'Edits and deletes (and who deleted), purges, pins' },
  moderation: { label: 'Moderation', emoji: '🔨', color: 0xed4245, on: true,  desc: 'Bans, kicks, timeouts, prunes, forced voice moves' },
  roles:      { label: 'Roles',      emoji: '🎭', color: 0xfee75c, on: true,  desc: 'Roles given or taken, roles created, edited, deleted' },
  channels:   { label: 'Channels',   emoji: '📁', color: 0xeb459e, on: true,  desc: 'Channels created, edited, deleted, permission changes' },
  server:     { label: 'Server',     emoji: '⚙️', color: 0x99aab5, on: true,  desc: 'Server settings, emojis, stickers, invites, webhooks, bots, events' },
  automod:    { label: 'AutoMod',    emoji: '🛡️', color: 0xe67e22, on: true,  desc: 'AutoMod rule hits and rule changes' },
  voice:      { label: 'Voice',      emoji: '🔊', color: 0x3498db, on: false, desc: 'Joining, leaving and moving between voice channels (busy)' },
  threads:    { label: 'Threads',    emoji: '🧵', color: 0x1abc9c, on: false, desc: 'Threads created, edited, deleted' },
};
const CAT_KEYS = Object.keys(CATS);

// audit action -> [category, emoji, label]. Resolved by name so a missing one in this discord.js version is just skipped.
const ACTION_DEFS = {
  MemberKick: ['moderation', '👢', 'Member kicked'], MemberPrune: ['moderation', '🧹', 'Members pruned'],
  MemberBanAdd: ['moderation', '🔨', 'Member banned'], MemberBanRemove: ['moderation', '🕊️', 'Member unbanned'],
  MemberRoleUpdate: ['roles', '🎭', 'Member roles changed'],
  MemberMove: ['moderation', '🔀', 'Members moved in voice'], MemberDisconnect: ['moderation', '🔌', 'Members disconnected from voice'],
  BotAdd: ['server', '🤖', 'Bot added'],
  RoleCreate: ['roles', '🆕', 'Role created'], RoleUpdate: ['roles', '✏️', 'Role edited'], RoleDelete: ['roles', '🗑️', 'Role deleted'],
  ChannelCreate: ['channels', '🆕', 'Channel created'], ChannelUpdate: ['channels', '✏️', 'Channel edited'], ChannelDelete: ['channels', '🗑️', 'Channel deleted'],
  ChannelOverwriteCreate: ['channels', '🔐', 'Channel permissions added'], ChannelOverwriteUpdate: ['channels', '🔐', 'Channel permissions changed'], ChannelOverwriteDelete: ['channels', '🔐', 'Channel permissions removed'],
  ThreadCreate: ['threads', '🧵', 'Thread created'], ThreadUpdate: ['threads', '🧵', 'Thread edited'], ThreadDelete: ['threads', '🧵', 'Thread deleted'],
  GuildUpdate: ['server', '⚙️', 'Server settings changed'],
  EmojiCreate: ['server', '😀', 'Emoji added'], EmojiUpdate: ['server', '😀', 'Emoji edited'], EmojiDelete: ['server', '😀', 'Emoji removed'],
  StickerCreate: ['server', '🏷️', 'Sticker added'], StickerUpdate: ['server', '🏷️', 'Sticker edited'], StickerDelete: ['server', '🏷️', 'Sticker removed'],
  InviteCreate: ['server', '✉️', 'Invite created'], InviteUpdate: ['server', '✉️', 'Invite edited'], InviteDelete: ['server', '✉️', 'Invite deleted'],
  WebhookCreate: ['server', '🪝', 'Webhook created'], WebhookUpdate: ['server', '🪝', 'Webhook edited'], WebhookDelete: ['server', '🪝', 'Webhook deleted'],
  IntegrationCreate: ['server', '🔌', 'Integration added'], IntegrationUpdate: ['server', '🔌', 'Integration edited'], IntegrationDelete: ['server', '🔌', 'Integration removed'],
  GuildScheduledEventCreate: ['server', '📅', 'Event created'], GuildScheduledEventUpdate: ['server', '📅', 'Event edited'], GuildScheduledEventDelete: ['server', '📅', 'Event deleted'],
  StageInstanceCreate: ['server', '🎙️', 'Stage started'], StageInstanceUpdate: ['server', '🎙️', 'Stage edited'], StageInstanceDelete: ['server', '🎙️', 'Stage ended'],
  AutoModerationRuleCreate: ['automod', '🛡️', 'AutoMod rule created'], AutoModerationRuleUpdate: ['automod', '🛡️', 'AutoMod rule edited'], AutoModerationRuleDelete: ['automod', '🛡️', 'AutoMod rule deleted'],
  MessagePin: ['messages', '📌', 'Message pinned'], MessageUnpin: ['messages', '📌', 'Message unpinned'],
};
const ACT = new Map();
for (const [name, def] of Object.entries(ACTION_DEFS)) if (A[name] !== undefined) ACT.set(A[name], def);

// ── storage ─────────────────────────────────────────────────────────────
async function load() {
  for (const doc of await getDb().collection(COLL).find().toArray()) data.set(doc._id, { channelId: doc.channelId || null, routes: doc.routes || {}, enabled: doc.enabled || {}, ignoreChannels: doc.ignoreChannels || [], logSelf: !!doc.logSelf });
}
const cfgOf = gid => { if (!data.has(gid)) data.set(gid, { channelId: null, routes: {}, enabled: {}, ignoreChannels: [], logSelf: false }); return data.get(gid); };
const save = gid => getDb().collection(COLL).replaceOne({ _id: gid }, { _id: gid, ...cfgOf(gid) }, { upsert: true });
const isOn = (cfg, cat) => cfg.enabled[cat] ?? CATS[cat].on;
const routeOf = (cfg, cat) => cfg.routes[cat] || cfg.channelId;
const logChannelIds = cfg => new Set([cfg.channelId, ...Object.values(cfg.routes)].filter(Boolean));

// ── delivery: batch lines per channel, never flood ──────────────────────
const buffers = new Map(); // channelId -> { items, files, timer, dropped }
// Put a face on the entry: the name and avatar of whoever it's about.
function dressUp(guild, embed) {
  const text = embed.data.description || '';
  const id = (text.match(/\*\*(?:Author|Target|User):\*\* <@!?(\d+)>/) || text.match(/<@!?(\d+)>/))?.[1];
  const user = id && client.users?.cache.get(id);
  if (!user) return;
  const avatar = user.displayAvatarURL?.();
  embed.setAuthor({ name: (guild.members.cache.get(id)?.displayName || user.displayName || user.username).slice(0, 256), iconURL: avatar });
  if (avatar && !embed.data.thumbnail) embed.setThumbnail(avatar);
}
function emit(guild, cat, embed, files = []) {
  const cfg = data.get(guild.id);
  if (!cfg || !isOn(cfg, cat)) return;
  const channelId = routeOf(cfg, cat);
  const channel = channelId && guild.channels.cache.get(channelId);
  if (!channel?.send) return;
  const c = CATS[cat];
  dressUp(guild, embed);
  embed.setColor(c.color).setTimestamp().setFooter({ text: `${c.emoji} ${c.label}` });
  if (files.length) { channel.send({ embeds: [embed], files, allowedMentions: { parse: [] } }).catch(err => console.error('[serverlog] send:', err.message)); return; }
  let b = buffers.get(channel.id);
  if (!b) { b = { channel, items: [], timer: null, dropped: 0 }; buffers.set(channel.id, b); }
  if (b.items.length >= FLOOD_MAX) { b.dropped++; return; }
  b.items.push(embed);
  if (!b.timer) b.timer = setTimeout(() => flush(channel.id), FLUSH_MS);
}
async function flush(channelId) {
  const b = buffers.get(channelId);
  if (!b) return;
  buffers.delete(channelId);
  clearTimeout(b.timer);
  const items = b.items;
  if (b.dropped) items.push(new EmbedBuilder().setColor(0xed4245).setDescription(`⚠️ Too many events at once: **${b.dropped}** log line(s) were dropped to protect the channel.`));
  while (items.length) {
    const batch = []; let size = 0;
    while (items.length && batch.length < 10 && size + (items[0].length ?? 500) < 5500) { const e = items.shift(); size += e.length ?? 500; batch.push(e); }
    if (!batch.length) batch.push(items.shift());
    await b.channel.send({ embeds: batch, allowedMentions: { parse: [] } }).catch(err => console.error('[serverlog] send:', err.message));
  }
}
const flushAll = () => Promise.all([...buffers.keys()].map(flush));

// ── helpers ─────────────────────────────────────────────────────────────
const trunc = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const unix = ms => Math.floor(ms / 1000);
const wait = ms => new Promise(r => setTimeout(r, ms));
const mention = id => (id ? `<@${id}>` : 'Unknown');
const embedOf = (cat, title) => new EmbedBuilder().setTitle(`${CATS[cat].emoji} ${title}`.slice(0, 256));
const userLine = u => (u ? `<@${u.id}> (${u.username ?? u.tag ?? u.id})` : 'Unknown');
const permNames = bits => new PermissionsBitField(BigInt(bits)).toArray().map(n => n.replace(/([a-z])([A-Z])/g, '$1 $2'));

// A short-lived memory of recent audit entries, so a message delete / member leave can find "who did it".
const rings = new Map();
function ring(gid) { if (!rings.has(gid)) rings.set(gid, []); return rings.get(gid); }
function remember(gid, e) { const r = ring(gid); r.push({ at: Date.now(), ...e }); while (r.length > 100 || (r[0] && Date.now() - r[0].at > RING_MS)) r.shift(); }
const recent = (gid, pred, ms = 20000) => ring(gid).filter(e => Date.now() - e.at < ms && pred(e)).pop();

// "Purged by <staff> via /purge": the bot does the deleting, so index.js tells us who asked for it.
const notes = [];
function note(guildId, n) { notes.push({ at: Date.now(), guildId, ...n }); while (notes.length > 50) notes.shift(); }

// Discord sends raw settings and IDs. Turn them into something a person can read, and drop the rest.
const NOISE = new Set(['permission_overwrites', 'flags', 'position', 'id', 'guild_id', 'application_id', 'version', 'format_type', 'uses', 'sort_value']);
const CHANNEL_KINDS = { 0: 'Text', 2: 'Voice', 4: 'Category', 5: 'Announcement', 10: 'Announcement thread', 11: 'Thread', 12: 'Private thread', 13: 'Stage', 15: 'Forum', 16: 'Media' };
const LABELS = {
  parent_id: 'Category', nsfw: 'Age-restricted', rate_limit_per_user: 'Slowmode', default_auto_archive_duration: 'Auto-archive',
  auto_archive_duration: 'Auto-archive', nick: 'Nickname', hoist: 'Shown separately', exempt_roles: 'Exempt roles', exempt_channels: 'Exempt channels',
};
const labelOf = key => LABELS[key] || key.replace(/_id$|_hash$/, '').replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());

function nameOfId(guild, id) {
  if (guild.channels.cache.has(id)) return guild.channels.cache.get(id).type === 4 ? guild.channels.cache.get(id).name : `<#${id}>`;
  if (guild.roles?.cache.has(id)) return `<@&${id}>`;
  if (guild.members.cache.has(id)) return `<@${id}>`;
  return null;
}
function fmtValue(key, v, guild) {
  if (v === null || v === undefined || v === '') return '—';
  if (key === 'communication_disabled_until') return `<t:${unix(Date.parse(v))}:R>`;
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (key === 'type') return CHANNEL_KINDS[v] || String(v);
  if (key === 'color') return v ? `#${Number(v).toString(16).padStart(6, '0')}` : 'none';
  if (key === 'rate_limit_per_user') return v ? `${v}s` : 'off';
  if (/auto_archive_duration$/.test(key)) return v >= 1440 ? `${v / 1440} day(s)` : `${v / 60} hour(s)`;
  if (/_hash$/.test(key) || key === 'asset') return 'image';
  if (Array.isArray(v)) {
    if (!v.length) return '—';
    const names = v.map(x => x?.name ?? (typeof x === 'object' ? null : /^\d{17,20}$/.test(x) ? nameOfId(guild, x) || 'since deleted' : x));
    return names.some(n => n === null) ? `${v.length} item(s)` : trunc(names.join(', '), 200);
  }
  if (typeof v === 'object') return v.name ? trunc(v.name, 200) : 'updated';
  if (/^\d{17,20}$/.test(v)) return nameOfId(guild, v) || 'since deleted';
  return trunc(v, 200);
}
function describeChanges(entry, guild) {
  const out = [];
  // Created or deleted things have only one side, so skip the arrows and the blank or default settings.
  const oneSided = entry.actionType === 'Create' || entry.actionType === 'Delete';
  for (const c of entry.changes || []) {
    const key = c.key;
    if (NOISE.has(key)) continue;
    if (['permissions', 'allow', 'deny'].includes(key)) {
      const o = BigInt(c.old ?? 0), n = BigInt(c.new ?? 0);
      const added = permNames(n & ~o), removed = permNames(o & ~n);
      const label = key === 'permissions' ? 'Permissions' : key === 'allow' ? 'Allowed' : 'Denied';
      if (oneSided) { if (added.length || removed.length) out.push(`**${label}:** ${trunc((added.length ? added : removed).join(', '), 300)}`); continue; }
      if (added.length) out.push(`**${label} +:** ${trunc(added.join(', '), 300)}`);
      if (removed.length) out.push(`**${label} −:** ${trunc(removed.join(', '), 300)}`);
    } else if (key === '$add' || key === '$remove') {
      out.push(`${key === '$add' ? '➕' : '➖'} ${(c.new || []).map(r => `<@&${r.id}>`).join(' ') || '—'}`);
    } else if (oneSided) {
      const v = c.new ?? c.old;
      if (v === null || v === undefined || v === '' || v === false || v === 0 && key !== 'type' || Array.isArray(v) && !v.length) continue;
      if (key === 'type' && (!['Channel', 'Thread'].includes(entry.targetType) || entry.extra)) continue; // permission entries reuse "type"
      out.push(`**${labelOf(key)}:** ${fmtValue(key, v, guild)}`);
    } else {
      const before = fmtValue(key, c.old, guild), after = fmtValue(key, c.new, guild);
      out.push(`**${labelOf(key)}:** ${before === after ? 'updated' : `${before} → ${after}`}`);
    }
  }
  return out;
}
function targetOf(entry) {
  const id = entry.targetId;
  if (!id) return null;
  switch (entry.targetType) {
    case 'User': return `<@${id}>`;
    case 'Role': return `<@&${id}>`;
    case 'Channel': case 'Thread': return `<#${id}>`;
    default: return `${entry.target?.name || entry.target?.code || ''} \`${id}\``.trim();
  }
}

// ── the audit log feed ──────────────────────────────────────────────────
function onAudit(entry, guild) {
  remember(guild.id, { action: entry.action, executorId: entry.executorId, targetId: entry.targetId, extra: entry.extra, changes: entry.changes });
  const cfg = data.get(guild.id);
  if (!cfg) return;
  if (entry.executorId === client.user?.id && !cfg.logSelf) return; // the bot's own actions (the jail etc.) already have their own log
  let def = ACT.get(entry.action);
  let changes = describeChanges(entry, guild);

  if (entry.action === A.MemberUpdate) { // a timeout, a server mute/deaf, or a nickname changed by someone
    const keys = (entry.changes || []).map(c => c.key);
    if (keys.includes('communication_disabled_until')) {
      const c = entry.changes.find(x => x.key === 'communication_disabled_until');
      def = ['moderation', '⏳', c.new ? 'Member timed out' : 'Timeout removed'];
      changes = c.new ? [`**Until:** <t:${unix(Date.parse(c.new))}:F> (<t:${unix(Date.parse(c.new))}:R>)`] : [];
    } else if (keys.includes('mute') || keys.includes('deaf')) def = ['voice', '🎤', 'Server mute / deafen changed'];
    else if (keys.includes('nick')) return; // nickname changes are logged from the gateway event (which also tells us who)
    else return;
  }
  if (!def) return;
  const [cat, emoji, label] = def;
  const e = new EmbedBuilder().setTitle(`${emoji} ${label}`);
  const lines = [`**By:** ${entry.executorId ? `<@${entry.executorId}> (${entry.executor?.username ?? 'unknown'})` : 'Unknown'}`];
  // Something deleted can't be mentioned (it shows as #unknown), so name it.
  const gone = entry.actionType === 'Delete' && (entry.changes || []).find(c => c.key === 'name')?.old;
  const t = gone ? `${entry.targetType === 'Channel' ? '#' : ''}${gone}` : targetOf(entry);
  if (t) lines.push(`**Target:** ${t}`);
  if (entry.extra) {
    if (entry.extra.count) lines.push(`**Count:** ${entry.extra.count}`);
    if (entry.extra.removed !== undefined) lines.push(`**Removed:** ${entry.extra.removed} (inactive ${entry.extra.days ?? entry.extra.delete_member_days ?? '?'} days)`);
    if (entry.extra.channel?.id && entry.action !== A.ChannelOverwriteCreate) lines.push(`**Channel:** <#${entry.extra.channel.id}>`);
    if (entry.extra.type !== undefined && entry.extra.id && [A.ChannelOverwriteCreate, A.ChannelOverwriteUpdate, A.ChannelOverwriteDelete].includes(entry.action)) {
      lines.push(`**For:** ${entry.extra.type === OverwriteType.Role || entry.extra.type === 0 ? `<@&${entry.extra.id}>` : `<@${entry.extra.id}>`}`);
    }
  }
  if (entry.reason) lines.push(`**Reason:** ${trunc(entry.reason, 400)}`);
  e.setDescription(lines.join('\n'));
  if (changes.length) e.addFields({ name: entry.actionType === 'Update' ? 'Changes' : 'Details', value: trunc(changes.slice(0, 10).join('\n'), 1024) });
  emit(guild, cat, e);
}

// ── messages (raw packets) ──────────────────────────────────────────────
const cache = new Map(); // messageId -> { channelId, authorId, authorName, bot, content, attachments, editedTs, createdTs }
function remember_msg(d) {
  cache.set(d.id, {
    channelId: d.channel_id, authorId: d.author?.id, authorName: d.author?.global_name || d.author?.username, bot: !!d.author?.bot,
    content: d.content || '', attachments: (d.attachments || []).map(a => ({ name: a.filename, size: a.size })), editedTs: d.edited_timestamp || null,
    createdTs: Date.parse(d.timestamp) || Date.now(),
  });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}
const contentIntent = () => !!client.options?.intents?.has?.(GatewayIntentBits.MessageContent);
const skipChannel = (cfg, channelId) => logChannelIds(cfg).has(channelId) || cfg.ignoreChannels.includes(channelId);
const where = (guildId, channelId, messageId) => `<#${channelId}> ([jump](https://discord.com/channels/${guildId}/${channelId}/${messageId}))`;
const NO_CONTENT = '*not available*';
// Message text is shown as a quote block, so it stands apart from the log's own words.
function contentField(text) { return text ? trunc(text.replace(/^/gm, '> '), 1024) : NO_CONTENT; }

function onRaw(pkt) {
  const d = pkt?.d;
  if (!d?.guild_id || !d.id && !d.ids) return;
  try {
    if (pkt.t === 'MESSAGE_CREATE') { if (d.author?.id !== client.user?.id) remember_msg(d); }
    else if (pkt.t === 'MESSAGE_UPDATE') onEdit(d);
    else if (pkt.t === 'MESSAGE_DELETE') onDelete(d);
    else if (pkt.t === 'MESSAGE_DELETE_BULK') onBulk(d);
  } catch (err) { console.error('[serverlog] raw:', err.message); }
}

function onEdit(d) {
  const guild = client.guilds.cache.get(d.guild_id), cfg = data.get(d.guild_id);
  if (!guild || !cfg || !d.edited_timestamp || skipChannel(cfg, d.channel_id)) return;
  const prev = cache.get(d.id);
  const bot = d.author?.bot ?? prev?.bot;
  if (bot || d.author?.id === client.user?.id) return;
  const hasContent = contentIntent() && d.content !== undefined;
  if (prev && prev.editedTs === d.edited_timestamp) return; // not a new edit (an embed unfurled, say)
  if (prev && hasContent && prev.content === d.content) { prev.editedTs = d.edited_timestamp; return; }
  const authorId = d.author?.id ?? prev?.authorId;
  const e = embedOf('messages', 'Message edited').setDescription(`**Author:** ${mention(authorId)}\n**Where:** ${where(d.guild_id, d.channel_id, d.id)}`);
  if (contentIntent()) e.addFields({ name: 'Before', value: contentField(prev?.content) }, { name: 'After', value: contentField(d.content) });
  else e.addFields({ name: 'Content', value: '*Hidden: turn on the Message Content intent to see what was written.*' });
  emit(guild, 'messages', e);
  if (prev) { prev.content = d.content ?? prev.content; prev.editedTs = d.edited_timestamp; }
  else if (d.author) remember_msg(d);
}

async function onDelete(d) {
  const guild = client.guilds.cache.get(d.guild_id), cfg = data.get(d.guild_id);
  if (!guild || !cfg) return;
  const m = cache.get(d.id);
  cache.delete(d.id);
  if (skipChannel(cfg, d.channel_id) || m?.bot || m?.authorId === client.user?.id) return;
  await wait(1200); // the audit entry for a moderator's delete arrives a moment later
  const mod = recent(d.guild_id, e => e.action === A.MessageDelete && e.extra?.channel?.id === d.channel_id && (!m?.authorId || e.targetId === m.authorId), 15000);
  const purge = notes.find(n => n.kind === 'purge' && n.guildId === d.guild_id && n.channelId === d.channel_id && Date.now() - n.at < 30000);
  const deletedBy = purge ? `${mention(purge.userId)} (via \`${purge.via || '/purge'}\`)` : mod ? mention(mod.executorId) : m ? 'the author, or a bot (no moderator delete found)' : 'unknown';
  const e = embedOf('messages', 'Message deleted').setDescription(`**Author:** ${mention(m?.authorId)}\n**Where:** <#${d.channel_id}>\n**Deleted by:** ${deletedBy}`);
  if (contentIntent()) e.addFields({ name: 'Content', value: m ? contentField(m.content) : '*Not cached (sent before I started watching, or too old).*' });
  if (m?.attachments?.length) e.addFields({ name: 'Attachments', value: trunc(m.attachments.map(a => `${a.name} (${Math.round(a.size / 1024)} KB)`).join('\n'), 1000) });
  emit(guild, 'messages', e);
}

async function onBulk(d) {
  const guild = client.guilds.cache.get(d.guild_id), cfg = data.get(d.guild_id);
  if (!guild || !cfg || skipChannel(cfg, d.channel_id)) return;
  const msgs = d.ids.map(id => ({ id, m: cache.get(id) }));
  d.ids.forEach(id => cache.delete(id));
  await wait(1200);
  const purge = notes.find(n => n.kind === 'purge' && n.guildId === d.guild_id && n.channelId === d.channel_id && Date.now() - n.at < 60000);
  const mod = recent(d.guild_id, e => e.action === A.MessageBulkDelete && e.targetId === d.channel_id, 20000);
  const by = purge ? `${mention(purge.userId)} (via \`${purge.via || '/purge'}\`)` : mod ? mention(mod.executorId) : 'unknown';
  const known = msgs.filter(x => x.m);
  const e = embedOf('messages', `${d.ids.length} messages deleted at once`).setDescription(`**Where:** <#${d.channel_id}>\n**Deleted by:** ${by}\n**Saved text:** ${known.length} of ${d.ids.length} (the rest weren't cached)`);
  const lines = known.sort((a, b) => a.m.createdTs - b.m.createdTs).map(({ m }) => `[${new Date(m.createdTs).toISOString().slice(0, 19).replace('T', ' ')}] ${m.authorName || m.authorId}: ${m.content || '(no text)'}${m.attachments.length ? ` [${m.attachments.map(a => a.name).join(', ')}]` : ''}`);
  const files = lines.length && contentIntent() ? [new AttachmentBuilder(Buffer.from(lines.join('\n').slice(0, 7_500_000), 'utf8'), { name: `deleted-${d.channel_id}.txt` })] : [];
  emit(guild, 'messages', e, files);
}

// ── members, voice, automod (gateway events) ────────────────────────────
function onMemberAdd(member) {
  const guild = member.guild, age = Date.now() - member.user.createdTimestamp;
  const e = embedOf('members', member.user.bot ? 'Bot joined' : 'Member joined')
    .setDescription(`${userLine(member.user)}\n**Account created:** <t:${unix(member.user.createdTimestamp)}:R>${age < 7 * 864e5 ? '\n⚠️ **New account** (under a week old)' : ''}\n**Members now:** ${guild.memberCount}`)
    .setThumbnail(member.user.displayAvatarURL?.() ?? null);
  emit(guild, 'members', e);
}
async function onMemberRemove(member) {
  const guild = member.guild;
  await wait(1500);
  if (recent(guild.id, e => (e.action === A.MemberKick || e.action === A.MemberBanAdd) && e.targetId === member.id, 15000)) return; // the moderation log already covers it
  const roles = member.roles?.cache ? [...member.roles.cache.values()].filter(r => r.id !== guild.id).map(r => `<@&${r.id}>`).join(' ') : '';
  const e = embedOf('members', 'Member left')
    .setDescription(`${userLine(member.user)}${member.joinedTimestamp ? `\n**Joined:** <t:${unix(member.joinedTimestamp)}:R>` : ''}\n**Members now:** ${guild.memberCount}${roles ? `\n**Roles:** ${trunc(roles, 600)}` : ''}`)
    .setThumbnail(member.user.displayAvatarURL?.() ?? null);
  emit(guild, 'members', e);
}
async function onMemberUpdate(oldM, newM) {
  if (oldM.partial) return;
  const guild = newM.guild;
  if (oldM.nickname !== newM.nickname) {
    await wait(1200);
    const by = recent(guild.id, e => e.action === A.MemberUpdate && e.targetId === newM.id && e.changes?.some(c => c.key === 'nick'), 10000);
    const e = embedOf('members', 'Nickname changed').setDescription(`${userLine(newM.user)}\n**Before:** ${oldM.nickname ?? '*none*'}\n**After:** ${newM.nickname ?? '*none*'}\n**Changed by:** ${by?.executorId ? mention(by.executorId) : 'themselves'}`);
    emit(guild, 'members', e);
  }
  if (!!oldM.premiumSince !== !!newM.premiumSince) emit(guild, 'members', embedOf('members', newM.premiumSince ? 'Started boosting 💎' : 'Stopped boosting').setDescription(userLine(newM.user)));
  if (oldM.avatar !== newM.avatar) emit(guild, 'members', embedOf('members', 'Server avatar changed').setDescription(userLine(newM.user)).setThumbnail(newM.displayAvatarURL?.() ?? null));
}
function onUserUpdate(oldU, newU) {
  const changes = [];
  if (oldU.username !== newU.username) changes.push(`**Username:** ${oldU.username} → ${newU.username}`);
  if (oldU.globalName !== newU.globalName) changes.push(`**Display name:** ${oldU.globalName ?? '*none*'} → ${newU.globalName ?? '*none*'}`);
  if (oldU.avatar !== newU.avatar) changes.push('**Avatar changed**');
  if (!changes.length) return;
  for (const guild of client.guilds.cache.values()) {
    if (!data.has(guild.id) || !guild.members.cache.has(newU.id)) continue;
    emit(guild, 'members', embedOf('members', 'Profile changed').setDescription(`${userLine(newU)}\n${changes.join('\n')}`).setThumbnail(newU.displayAvatarURL?.() ?? null));
  }
}
function onVoice(oldS, newS) {
  const guild = newS.guild || oldS.guild, member = newS.member || oldS.member;
  if (!guild || !member || oldS.channelId === newS.channelId) return;
  const e = oldS.channelId && newS.channelId ? embedOf('voice', 'Moved voice channel').setDescription(`${userLine(member.user)}\n<#${oldS.channelId}> → <#${newS.channelId}>`)
    : newS.channelId ? embedOf('voice', 'Joined voice').setDescription(`${userLine(member.user)} → <#${newS.channelId}>`)
    : embedOf('voice', 'Left voice').setDescription(`${userLine(member.user)} ← <#${oldS.channelId}>`);
  emit(guild, 'voice', e);
}
function onAutoMod(x) {
  const guild = x.guild; if (!guild) return;
  const e = embedOf('automod', 'AutoMod acted').setDescription(`**User:** ${mention(x.userId)}\n**Channel:** ${x.channelId ? `<#${x.channelId}>` : 'n/a'}\n**Rule:** ${x.ruleTriggerType !== undefined ? `type ${x.ruleTriggerType}` : 'unknown'} (\`${x.ruleId}\`)\n**Action:** ${x.action?.type ?? 'unknown'}`);
  if (x.matchedKeyword || x.matchedContent) e.addFields({ name: 'Matched', value: trunc(x.matchedKeyword || x.matchedContent, 200) });
  if (x.content && contentIntent()) e.addFields({ name: 'Message', value: trunc(x.content, 800) });
  emit(guild, 'automod', e);
}

// ── /logs ───────────────────────────────────────────────────────────────
const catChoices = CAT_KEYS.map(k => ({ name: CATS[k].label, value: k }));
const commands = [
  new SlashCommandBuilder().setName('logs').setDescription('Server log settings (Manage Server)')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand(s => s.setName('setup').setDescription('Pick (or create) the log channel and turn logging on')
      .addChannelOption(o => o.setName('channel').setDescription('Use this channel (leave empty to create a private #server-logs)').addChannelTypes(ChannelType.GuildText)))
    .addSubcommand(s => s.setName('status').setDescription('What is logged, where it goes, and a health check'))
    .addSubcommand(s => s.setName('route').setDescription('Send one kind of log to its own channel')
      .addStringOption(o => o.setName('category').setDescription('Which log').setRequired(true).addChoices(...catChoices))
      .addChannelOption(o => o.setName('channel').setDescription('Where (leave empty to go back to the main log channel)').addChannelTypes(ChannelType.GuildText)))
    .addSubcommand(s => s.setName('ignore').setDescription('Never log message edits/deletes in a channel')
      .addChannelOption(o => o.setName('channel').setDescription('The channel').setRequired(true))
      .addBooleanOption(o => o.setName('remove').setDescription('Stop ignoring it')))
    .addSubcommand(s => s.setName('test').setDescription('Send a test line to every log channel')),
];

function statusPayload(guild) {
  const cfg = cfgOf(guild.id);
  const me = guild.members.me;
  const chOk = id => { const c = guild.channels.cache.get(id); return c ? (c.permissionsFor?.(me)?.has([P.ViewChannel, P.SendMessages, P.EmbedLinks]) ?? true) : false; };
  const lines = CAT_KEYS.map(k => {
    const to = routeOf(cfg, k);
    return `${isOn(cfg, k) ? '✅' : '⬜'} ${CATS[k].emoji} **${CATS[k].label}**${cfg.routes[k] ? ` → <#${cfg.routes[k]}>` : ''} · ${CATS[k].desc}${isOn(cfg, k) && to && !chOk(to) ? ' ⚠️ *I can\'t post there*' : ''}`;
  });
  const health = [];
  health.push(cfg.channelId ? (chOk(cfg.channelId) ? `✅ Log channel: <#${cfg.channelId}>` : `⚠️ Log channel <#${cfg.channelId}>: I can't send there (need View, Send, Embed Links)`) : '⚠️ No log channel yet. Run `/logs setup`.');
  health.push(me?.permissions.has(P.ViewAuditLog) ? '✅ **View Audit Log**: I can say who did things' : '⚠️ I need **View Audit Log** to say who did things');
  health.push(contentIntent() ? '✅ Message Content intent: I can log what messages said' : 'ℹ️ Message Content intent is off, so edits and deletes show who and where, but not the text. Set `MESSAGE_CONTENT_INTENT=true` (and switch it on in the Developer Portal) to see the text.');
  const embed = new EmbedBuilder().setColor(0xff1493).setTitle('📋 Server Log')
    .setDescription(lines.join('\n'))
    .addFields({ name: 'Health', value: health.join('\n').slice(0, 1024) },
      { name: 'Ignored channels', value: cfg.ignoreChannels.length ? cfg.ignoreChannels.map(id => `<#${id}>`).join(' ').slice(0, 1024) : 'none' })
    .setFooter({ text: 'Pick what to log from the menu. Message text lives in memory only and is never saved.' });
  const menu = new StringSelectMenuBuilder().setCustomId('slog:cats').setPlaceholder('What should be logged?').setMinValues(0).setMaxValues(CAT_KEYS.length)
    .addOptions(CAT_KEYS.map(k => ({ label: CATS[k].label, value: k, description: CATS[k].desc.slice(0, 100), emoji: CATS[k].emoji, default: isOn(cfg, k) })));
  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(menu)], allowedMentions: { parse: [] } };
}

async function handle(i) {
  if (i.isStringSelectMenu?.() && i.customId === 'slog:cats') {
    if (!i.memberPermissions?.has(P.ManageGuild)) return i.reply({ content: '❌ You need **Manage Server**.', flags: EPH });
    const cfg = cfgOf(i.guild.id);
    for (const k of CAT_KEYS) cfg.enabled[k] = i.values.includes(k);
    await save(i.guild.id);
    return i.update(statusPayload(i.guild));
  }
  if (!i.isChatInputCommand?.() || i.commandName !== 'logs') return;
  if (!i.guild) return i.reply({ content: '❌ Use this in a server.', flags: EPH });
  if (!i.memberPermissions?.has(P.ManageGuild)) return i.reply({ content: '❌ You need **Manage Server**.', flags: EPH });
  const guild = i.guild, cfg = cfgOf(guild.id), sub = i.options.getSubcommand();
  const quiet = content => ({ content, flags: EPH, allowedMentions: { parse: [] } });

  if (sub === 'status') return i.reply({ ...statusPayload(guild), flags: EPH });

  if (sub === 'setup') {
    await i.deferReply({ flags: EPH });
    let ch = i.options.getChannel('channel');
    if (!ch) {
      ch = guild.channels.cache.find(c => c.name === 'server-logs' && c.type === ChannelType.GuildText);
      if (!ch) {
        const staff = new Set([...(hooks.staffRoleIds?.(guild.id) || []), ...guild.roles.cache.filter(r => !r.managed && (r.permissions.has(P.Administrator) || r.permissions.has(P.ManageGuild))).map(r => r.id)]);
        ch = await guild.channels.create({
          name: 'server-logs', type: ChannelType.GuildText, reason: 'Server log setup',
          permissionOverwrites: [
            { id: guild.id, type: OverwriteType.Role, deny: [P.ViewChannel] },
            { id: client.user.id, type: OverwriteType.Member, allow: [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.AttachFiles, P.ReadMessageHistory] },
            ...[...staff].filter(id => guild.roles.cache.has(id) && id !== guild.id).map(id => ({ id, type: OverwriteType.Role, allow: [P.ViewChannel, P.ReadMessageHistory] })),
          ],
        }).catch(err => { console.error('[serverlog] create:', err.message); return null; });
        if (!ch) return i.editReply(quiet('❌ I couldn\'t create a channel (I need **Manage Channels**). Make one yourself and run `/logs setup channel:#that-channel`.'));
      }
    }
    cfg.channelId = ch.id;
    await save(guild.id);
    await ch.send({ embeds: [new EmbedBuilder().setColor(0xff1493).setTitle('📋 Server log is on').setDescription('Events will appear here. `/logs status` shows what is logged and lets you switch things on and off.')] }).catch(() => {});
    return i.editReply({ ...statusPayload(guild), content: `✅ Logging to <#${ch.id}>.` });
  }
  if (sub === 'route') {
    const cat = i.options.getString('category'), ch = i.options.getChannel('channel');
    if (ch) cfg.routes[cat] = ch.id; else delete cfg.routes[cat];
    await save(guild.id);
    return i.reply(quiet(ch ? `✅ **${CATS[cat].label}** logs now go to <#${ch.id}>.` : `✅ **${CATS[cat].label}** logs go to the main log channel${cfg.channelId ? ` <#${cfg.channelId}>` : ' (not set yet)'}.`));
  }
  if (sub === 'ignore') {
    const ch = i.options.getChannel('channel'), remove = i.options.getBoolean('remove');
    cfg.ignoreChannels = remove ? cfg.ignoreChannels.filter(id => id !== ch.id) : [...new Set([...cfg.ignoreChannels, ch.id])];
    await save(guild.id);
    return i.reply(quiet(remove ? `✅ Messages in <#${ch.id}> are logged again.` : `✅ Message edits and deletes in <#${ch.id}> are no longer logged.`));
  }
  if (sub === 'test') {
    const targets = [...logChannelIds(cfg)].map(id => guild.channels.cache.get(id)).filter(Boolean);
    if (!targets.length) return i.reply(quiet('No log channel yet. Run `/logs setup`.'));
    for (const c of targets) await c.send({ embeds: [new EmbedBuilder().setColor(0xff1493).setTitle('🧪 Test').setDescription(`Test line requested by <@${i.user.id}>. If you can read this, logging works here.`)], allowedMentions: { parse: [] } }).catch(() => {});
    return i.reply(quiet(`✅ Sent a test line to ${targets.map(c => `<#${c.id}>`).join(' ')}.`));
  }
}

function init(c, dbGetter, extraHooks = {}) {
  client = c; getDb = dbGetter; hooks = extraHooks;
  client.on('interactionCreate', i => handle(i).catch(async err => {
    console.error('[serverlog] interaction:', err);
    const m = { content: '❌ Something went wrong. Check the logs.', flags: EPH };
    await (i.deferred || i.replied ? i.followUp(m) : i.reply(m)).catch(() => {});
  }));
  const safe = fn => (...a) => { try { const r = fn(...a); if (r?.catch) r.catch(err => console.error('[serverlog]', err.message)); } catch (err) { console.error('[serverlog]', err.message); } };
  client.on('raw', safe(onRaw));
  client.on('guildAuditLogEntryCreate', safe(onAudit));
  client.on('guildMemberAdd', safe(onMemberAdd));
  client.on('guildMemberRemove', safe(onMemberRemove));
  client.on('guildMemberUpdate', safe(onMemberUpdate));
  client.on('userUpdate', safe(onUserUpdate));
  client.on('voiceStateUpdate', safe(onVoice));
  client.on('autoModerationActionExecution', safe(onAutoMod));
}

module.exports = { commands, init, load, note, CATS, _test: { cfgOf, emit, flushAll, onAudit, onRaw, onMemberAdd, onMemberRemove, onMemberUpdate, onVoice, onAutoMod, handle, statusPayload, cache, rings } };
