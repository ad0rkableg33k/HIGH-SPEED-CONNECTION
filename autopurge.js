// autopurge.js — /autopurge: scheduled and one-off channel cleanup
const {
  SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags, GatewayIntentBits,
} = require('discord.js');

const EPHEMERAL = MessageFlags.Ephemeral;
const DEFAULT_TZ = 'America/Los_Angeles';
const MIN_MS = 5 * 60 * 1000;
const MAX_MS = 30 * 24 * 60 * 60 * 1000;
const BULK_AGE = 14 * 24 * 60 * 60 * 1000 - 60 * 1000; // Discord only bulk-deletes younger than 14 days
const MAX_PER_RUN = 1000;
const MAX_OLD_PER_RUN = 50; // one-by-one deletes are slow and rate limited
const TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildVoice];

let getDb = null;
let botClient = null;
let logPurge = () => {};
const busy = new Set();
const MIN_DELAY = 5 * 1000;
const MAX_DELAY = 7 * 24 * 60 * 60 * 1000;
const CATCHUP_MS = 5 * 60 * 1000;
const timerJobs = new Map(); // channelId -> job, so new messages don't cost a database read
const filterCol = () => getDb().collection('autopurge_filters'); // one doc per channel
const jobs = () => getDb().collection('autopurge'); // one doc per channel

const channelOpt = o => o.setName('channel').setDescription('Channel (defaults to this one)').addChannelTypes(...TYPES).setRequired(false);
const pinOpt = o => o.setName('keep_pinned').setDescription('Leave pinned messages alone (default: yes)').setRequired(false);
const afterOpt = o => o.setName('after').setDescription('Only delete below this message (link or ID). It survives.').setRequired(false);

const command = new SlashCommandBuilder()
  .setName('autopurge')
  .setDescription('Delete messages on a timer')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
  .addSubcommand(s => s.setName('every').setDescription('Purge on a repeating interval')
    .addStringOption(o => o.setName('interval').setDescription('Like 30m, 6h, 2d (5m to 30d)').setRequired(true))
    .addChannelOption(channelOpt).addBooleanOption(pinOpt).addStringOption(afterOpt))
  .addSubcommand(s => s.setName('daily').setDescription('Purge once a day at a set time')
    .addStringOption(o => o.setName('time').setDescription('24-hour time, like 03:00').setRequired(true))
    .addStringOption(o => o.setName('timezone').setDescription(`Like Europe/Paris (default ${DEFAULT_TZ})`).setRequired(false))
    .addChannelOption(channelOpt).addBooleanOption(pinOpt).addStringOption(afterOpt))
  .addSubcommand(s => s.setName('now').setDescription('Purge once, right now')
    .addBooleanOption(o => o.setName('confirm').setDescription('Yes, delete. No undo.').setRequired(true))
    .addChannelOption(channelOpt).addBooleanOption(pinOpt).addStringOption(afterOpt))
  .addSubcommand(s => s.setName('timer').setDescription('Delete each message a set time after it is posted')
    .addStringOption(o => o.setName('delay').setDescription('Like 30s, 10m, 2h (5s to 7d)').setRequired(true))
    .addChannelOption(channelOpt).addBooleanOption(pinOpt))
  .addSubcommand(s => s.setName('filters').setDescription('Choose what auto purge keeps or deletes in a channel')
    .addChannelOption(channelOpt)
    .addRoleOption(o => o.setName('ignore_role').setDescription('Keep messages from this role'))
    .addRoleOption(o => o.setName('ignore_role_2').setDescription('Another role to keep'))
    .addRoleOption(o => o.setName('ignore_role_3').setDescription('Another role to keep'))
    .addStringOption(o => o.setName('contains').setDescription('ONLY delete messages with any of these (comma separated)').setMaxLength(1000))
    .addStringOption(o => o.setName('not_contains').setDescription('Delete messages with NONE of these (comma separated)').setMaxLength(1000))
    .addBooleanOption(o => o.setName('clear').setDescription('Remove all filters first')))
  .addSubcommand(s => s.setName('off').setDescription('Stop the timed purge in a channel').addChannelOption(channelOpt))
  .addSubcommand(s => s.setName('list').setDescription('Show all timed purges in this server'));

function parseInterval(text) {
  const m = String(text).trim().match(/^(\d+)\s*(m|min|h|hr|d)s?$/i);
  if (!m) return null;
  const ms = Number(m[1]) * { m: 60000, h: 3600000, d: 86400000 }[m[2][0].toLowerCase()];
  return ms >= MIN_MS && ms <= MAX_MS ? ms : null;
}

function parseDelay(text) {
  const m = String(text).trim().match(/^(\d+)\s*(s|sec|m|min|h|hr|d)s?$/i);
  if (!m) return null;
  const ms = Number(m[1]) * { s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2][0].toLowerCase()];
  return ms >= MIN_DELAY && ms <= MAX_DELAY ? ms : null;
}

const words = text => [...new Set(String(text || '').split(',').map(w => w.trim().toLowerCase()).filter(Boolean))].slice(0, 50);
const canReadText = () => !!botClient.options?.intents?.has(GatewayIntentBits.MessageContent);
const isSticky = m => m.author.id === botClient.user.id && /^(-\n)?📌 /.test(m.content);

// Returns a function that says whether a message may be deleted under the channel's filters.
async function buildFilter(channel, { keepPinned = true }) {
  const f = (await filterCol().findOne({ _id: channel.id })) || {};
  const roles = f.ignoreRoleIds || [], has = f.contains || [], lacks = f.notContains || [];
  // Without Message Content, other people's messages look empty and "not_contains" would wipe the channel.
  if ((has.length || lacks.length) && !canReadText()) throw new Error('Word filters need the Message Content intent');
  const members = new Map();
  const exempt = async m => {
    if (!roles.length || m.webhookId) return false;
    const id = m.author.id;
    if (!members.has(id)) {
      try { members.set(id, await channel.guild.members.fetch(id)); }
      catch (err) {
        if (err.code !== 10007 && err.code !== 10013) return true; // can't check their roles, so keep it
        members.set(id, null); // they left the server
      }
    }
    return !!members.get(id)?.roles.cache.some(r => roles.includes(r.id));
  };
  return async m => {
    if (keepPinned && m.pinned) return false;
    if (isSticky(m)) return false;
    if (has.length || lacks.length) {
      const text = [m.content, ...(m.embeds || []).flatMap(e => [e.title, e.description])].filter(Boolean).join('\n').toLowerCase();
      if (has.length && !has.some(w => text.includes(w))) return false;
      if (lacks.length && lacks.some(w => text.includes(w))) return false;
    }
    return !(await exempt(m));
  };
}

// Next moment the wall clock in `tz` reads HH:MM. Steps minute by minute, so DST takes care of itself.
function nextDaily(time, tz, from = Date.now()) {
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  for (let t = Math.floor(from / 60000) * 60000 + 60000; t < from + 72 * 3600000; t += 60000) {
    if (fmt.format(t) === time) return t;
  }
  throw new Error(`Could not find ${time} in ${tz}`);
}

async function purge(channel, { keepPinned = true, afterId = null, delayMs = null }, onDelete = () => {}) {
  const doomable = await buildFilter(channel, { keepPinned });
  const newest = delayMs ? Date.now() - delayMs : Infinity;
  const doomed = [];
  let before, more = false;
  for (let page = 0; page < 20 && doomed.length < MAX_PER_RUN; page++) {
    const batch = await channel.messages.fetch({ limit: 100, before, cache: false });
    let hitAnchor = false;
    for (const m of batch.values()) { // newest first
      if (afterId && BigInt(m.id) <= BigInt(afterId)) { hitAnchor = true; break; }
      if (m.createdTimestamp > newest) continue; // its timer isn't up yet
      if (await doomable(m)) doomed.push(m);
    }
    if (hitAnchor || batch.size < 100) break;
    before = batch.last().id;
  }

  const cutoff = Date.now() - BULK_AGE;
  const young = doomed.filter(m => m.createdTimestamp > cutoff).slice(0, MAX_PER_RUN);
  const old = doomed.filter(m => m.createdTimestamp <= cutoff);
  let deleted = 0;
  for (let i = 0; i < young.length; i += 100) {
    const chunk = young.slice(i, i + 100);
    onDelete();
    if (chunk.length === 1) await chunk[0].delete();
    else await channel.bulkDelete(chunk);
    deleted += chunk.length;
  }
  for (const m of old.slice(0, MAX_OLD_PER_RUN)) {
    onDelete();
    try { await m.delete(); deleted++; } catch { more = true; }
  }
  if (old.length > MAX_OLD_PER_RUN || doomed.length >= MAX_PER_RUN) more = true;
  return { deleted, more };
}

async function runJob(channel, job, userId) {
  if (busy.has(channel.id)) return null;
  busy.add(channel.id);
  try {
    return await purge(channel, job, () => logPurge(channel.guildId, channel.id, userId));
  } finally { busy.delete(channel.id); }
}

// Delete one message once its timer is up. Re-reads it so a late pin or edit still counts.
async function expire(channel, messageId, channelJob) {
  if (timerJobs.get(channel.id) !== channelJob) return; // switched off or changed since
  const m = await channel.messages.fetch({ message: messageId, force: true }).catch(() => null);
  if (!m) return;
  const doomable = await buildFilter(channel, channelJob);
  if (!(await doomable(m))) return;
  logPurge(channel.guildId, channel.id, channelJob.setBy);
  await m.delete();
}

function onMessage(message) {
  const job = timerJobs.get(message.channelId);
  if (!job) return;
  setTimeout(() => expire(message.channel, message.id, job)
    .catch(err => console.error(`[autopurge] ${message.channelId}:`, err.message)), job.delayMs);
}

async function sweep() {
  const due = await jobs().find({ nextRunAt: { $lte: Date.now() } }).toArray();
  for (const job of due) {
    // Book the next run first, so a crash or a slow purge can't make it repeat.
    const nextRunAt = job.delayMs ? Date.now() + CATCHUP_MS // catches anything missed during a restart
      : job.everyMs ? Date.now() + job.everyMs : nextDaily(job.time, job.tz);
    await jobs().updateOne({ _id: job._id }, { $set: { nextRunAt } });
    try {
      const channel = await botClient.channels.fetch(job._id);
      await runJob(channel, job, job.setBy);
      await jobs().updateOne({ _id: job._id }, { $unset: { lastError: '' } });
    } catch (err) {
      console.error(`[autopurge] ${job._id}:`, err.message);
      if (err.code === 10003) { timerJobs.delete(job._id); await jobs().deleteOne({ _id: job._id }); } // channel is gone
      else await jobs().updateOne({ _id: job._id }, { $set: { lastError: err.message } });
    }
  }
}

const when = ms => `<t:${Math.floor(ms / 1000)}:R>`;
const describe = j => (j.delayMs ? `each message ${j.label} after posting` : j.everyMs ? `every ${j.label}` : `daily at ${j.time} (${j.tz})`)
  + (j.keepPinned ? ', keeps pins' : ', **pins included**')
  + (j.afterId && !j.delayMs ? `, only below https://discord.com/channels/${j.guildId}/${j._id}/${j.afterId}` : '');

async function handle(interaction) {
  const { guildId, options } = interaction;
  const say = content => (interaction.deferred
    ? interaction.editReply(content)
    : interaction.reply({ content, flags: EPHEMERAL }));
  if (!guildId) return say('This only works inside a server.');
  const sub = options.getSubcommand();

  if (sub === 'list') {
    const all = await jobs().find({ guildId }).toArray();
    const lines = all.map(j => `<#${j._id}> — ${describe(j)}. Next ${when(j.nextRunAt)}.${j.lastError ? ` ⚠️ Last run failed: ${j.lastError}` : ''}`);
    return say(lines.join('\n').slice(0, 1900) || 'No timed purges. Everything lives forever. For now.');
  }

  const chId = options.getChannel('channel')?.id || interaction.channelId;
  const channel = interaction.guild.channels.cache.get(chId);
  if (!channel || !TYPES.includes(channel.type)) return say('❌ Pick a text, announcement or voice channel.');
  if (!interaction.member.permissionsIn(channel).has(PermissionFlagsBits.ManageMessages)) {
    return say(`❌ You need Manage Messages in <#${chId}>.`);
  }

  if (sub === 'off') {
    const { deletedCount } = await jobs().deleteOne({ _id: chId, guildId });
    timerJobs.delete(chId);
    return say(deletedCount ? `🛑 Timed purge stopped in <#${chId}>.` : `There is no timed purge in <#${chId}>.`);
  }

  const me = interaction.guild.members.me;
  const need = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.ManageMessages];
  if (!me.permissionsIn(channel).has(need)) {
    return say(`❌ I need View Channel, Read Message History and Manage Messages in <#${chId}>.`);
  }

  await interaction.deferReply({ flags: EPHEMERAL });

  if (sub === 'filters') {
    const clear = options.getBoolean('clear');
    const old = clear ? {} : (await filterCol().findOne({ _id: chId })) || {};
    const roleIds = ['ignore_role', 'ignore_role_2', 'ignore_role_3'].map(n => options.getRole(n)?.id).filter(Boolean);
    const has = words(options.getString('contains')), lacks = words(options.getString('not_contains'));
    if ((has.length || lacks.length) && !canReadText()) {
      return say('❌ Word filters need **Message Content Intent**. Turn it on in the Developer Portal (Bot page), set `MESSAGE_CONTENT_INTENT=true` on the bot, and restart.');
    }
    const next = {
      guildId,
      ignoreRoleIds: roleIds.length ? [...new Set(roleIds)] : old.ignoreRoleIds || [],
      contains: has.length ? has : old.contains || [],
      notContains: lacks.length ? lacks : old.notContains || [],
    };
    await filterCol().replaceOne({ _id: chId }, { _id: chId, ...next }, { upsert: true });
    const list = a => a.map(w => `\`${w}\``).join(', ');
    return say([
      `🎛️ Auto purge filters for <#${chId}>:`,
      `Keeps roles: ${next.ignoreRoleIds.map(r => `<@&${r}>`).join(', ') || 'none'}`,
      `Only deletes if it contains: ${list(next.contains) || 'anything'}`,
      `Keeps if it contains: ${list(next.notContains) || 'nothing special'}`,
    ].join('\n').slice(0, 1900));
  }

  const job = { guildId, keepPinned: options.getBoolean('keep_pinned') ?? true, afterId: null, setBy: interaction.user.id };
  const after = options.getString('after')?.trim();
  if (after) {
    const m = after.match(/^(?:<?https:\/\/(?:\w+\.)?discord\.com\/channels\/\d+\/(\d+)\/)?(\d{17,20})>?$/);
    if (!m || (m[1] && m[1] !== chId) || !(await channel.messages.fetch(m[2]).catch(() => null))) {
      return say(`❌ I can't find that message in <#${chId}>. Use Copy Message Link.`);
    }
    job.afterId = m[2];
  }

  if (sub === 'now') {
    if (!options.getBoolean('confirm')) return say('Nothing deleted. Set `confirm` to yes.');
    const result = await runJob(channel, job, interaction.user.id);
    if (!result) return say('Already purging that channel. Patience.');
    return say(`✅ Deleted **${result.deleted}** message(s).${result.more ? ' More remain. Run it again.' : ''}`);
  }

  if (sub === 'timer') {
    const label = options.getString('delay').trim();
    job.delayMs = parseDelay(label);
    if (!job.delayMs) return say('❌ Use something like `30s`, `10m` or `2h`. Between 5s and 7d.');
    job.label = label;
    job.afterId = interaction.id; // only messages posted from now on
    job.nextRunAt = Date.now() + CATCHUP_MS;
  } else if (sub === 'every') {
    const label = options.getString('interval').trim();
    job.everyMs = parseInterval(label);
    if (!job.everyMs) return say('❌ Use something like `30m`, `6h` or `2d`. Between 5m and 30d.');
    job.label = label;
    job.nextRunAt = Date.now() + job.everyMs;
  } else {
    const t = options.getString('time').trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
    if (!t) return say('❌ Use 24-hour time, like `03:00` or `17:30`.');
    job.time = `${t[1].padStart(2, '0')}:${t[2]}`;
    job.tz = options.getString('timezone')?.trim() || DEFAULT_TZ;
    try { job.nextRunAt = nextDaily(job.time, job.tz); }
    catch { return say('❌ Unknown timezone. Try something like `America/New_York`.'); }
  }
  await jobs().replaceOne({ _id: chId }, { _id: chId, ...job }, { upsert: true });
  if (job.delayMs) { timerJobs.set(chId, job); return say(`✅ <#${chId}>: ${describe({ _id: chId, ...job })}. Starts with the next message.`); }
  timerJobs.delete(chId);
  return say(`✅ <#${chId}>: ${describe({ _id: chId, ...job })}. First run ${when(job.nextRunAt)}.`);
}

function init(client, dbGetter, logger = () => {}) {
  botClient = client;
  getDb = dbGetter;
  logPurge = logger;
  client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== 'autopurge') return;
    try {
      await handle(interaction);
    } catch (err) {
      console.error('[autopurge]', err);
      const msg = { content: `⚠️ Auto-purge failed: ${err.message}`, flags: EPHEMERAL };
      if (interaction.deferred || interaction.replied) await interaction.followUp(msg).catch(() => {});
      else await interaction.reply(msg).catch(() => {});
    }
  });
  client.on('messageCreate', onMessage);
  client.once('clientReady', async () => {
    try {
      for (const j of await jobs().find({ delayMs: { $gt: 0 } }).toArray()) {
        timerJobs.set(j._id, j);
        await jobs().updateOne({ _id: j._id }, { $set: { nextRunAt: Date.now() } });
      }
    } catch (err) { console.error('[autopurge] load timers:', err.message); }
    let sweeping = false;
    setInterval(async () => {
      if (sweeping) return;
      sweeping = true;
      try { await sweep(); } catch (err) { console.error('[autopurge] sweep:', err.message); }
      finally { sweeping = false; }
    }, 30 * 1000);
  });
}

module.exports = { command, init, _test: { parseInterval, parseDelay, nextDaily, purge, sweep, handle } };
