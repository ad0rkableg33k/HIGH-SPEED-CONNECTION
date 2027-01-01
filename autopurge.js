// autopurge.js — /autopurge: scheduled and one-off channel cleanup
const {
  SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags,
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
  .addSubcommand(s => s.setName('off').setDescription('Stop the timed purge in a channel').addChannelOption(channelOpt))
  .addSubcommand(s => s.setName('list').setDescription('Show all timed purges in this server'));

function parseInterval(text) {
  const m = String(text).trim().match(/^(\d+)\s*(m|min|h|hr|d)s?$/i);
  if (!m) return null;
  const ms = Number(m[1]) * { m: 60000, h: 3600000, d: 86400000 }[m[2][0].toLowerCase()];
  return ms >= MIN_MS && ms <= MAX_MS ? ms : null;
}

// Next moment the wall clock in `tz` reads HH:MM. Steps minute by minute, so DST takes care of itself.
function nextDaily(time, tz, from = Date.now()) {
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  for (let t = Math.floor(from / 60000) * 60000 + 60000; t < from + 72 * 3600000; t += 60000) {
    if (fmt.format(t) === time) return t;
  }
  throw new Error(`Could not find ${time} in ${tz}`);
}

async function purge(channel, { keepPinned = true, afterId = null }, onDelete = () => {}) {
  const doomed = [];
  let before, more = false;
  for (let page = 0; page < 20 && doomed.length < MAX_PER_RUN; page++) {
    const batch = await channel.messages.fetch({ limit: 100, before, cache: false });
    let hitAnchor = false;
    for (const m of batch.values()) { // newest first
      if (afterId && BigInt(m.id) <= BigInt(afterId)) { hitAnchor = true; break; }
      if (keepPinned && m.pinned) continue;
      if (m.author.id === botClient.user.id && /^(-\n)?📌 /.test(m.content)) continue; // sticky
      doomed.push(m);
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

async function sweep() {
  const due = await jobs().find({ nextRunAt: { $lte: Date.now() } }).toArray();
  for (const job of due) {
    // Book the next run first, so a crash or a slow purge can't make it repeat.
    const nextRunAt = job.everyMs ? Date.now() + job.everyMs : nextDaily(job.time, job.tz);
    await jobs().updateOne({ _id: job._id }, { $set: { nextRunAt } });
    try {
      const channel = await botClient.channels.fetch(job._id);
      await runJob(channel, job, job.setBy);
      await jobs().updateOne({ _id: job._id }, { $unset: { lastError: '' } });
    } catch (err) {
      console.error(`[autopurge] ${job._id}:`, err.message);
      if (err.code === 10003) await jobs().deleteOne({ _id: job._id }); // channel is gone
      else await jobs().updateOne({ _id: job._id }, { $set: { lastError: err.message } });
    }
  }
}

const when = ms => `<t:${Math.floor(ms / 1000)}:R>`;
const describe = j => (j.everyMs ? `every ${j.label}` : `daily at ${j.time} (${j.tz})`)
  + (j.keepPinned ? ', keeps pins' : ', **pins included**')
  + (j.afterId ? `, only below https://discord.com/channels/${j.guildId}/${j._id}/${j.afterId}` : '');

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
    return say(deletedCount ? `🛑 Timed purge stopped in <#${chId}>.` : `There is no timed purge in <#${chId}>.`);
  }

  const me = interaction.guild.members.me;
  const need = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.ManageMessages];
  if (!me.permissionsIn(channel).has(need)) {
    return say(`❌ I need View Channel, Read Message History and Manage Messages in <#${chId}>.`);
  }

  await interaction.deferReply({ flags: EPHEMERAL });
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

  if (sub === 'every') {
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
  client.once('clientReady', () => {
    let sweeping = false;
    setInterval(async () => {
      if (sweeping) return;
      sweeping = true;
      try { await sweep(); } catch (err) { console.error('[autopurge] sweep:', err.message); }
      finally { sweeping = false; }
    }, 30 * 1000);
  });
}

module.exports = { command, init, _test: { parseInterval, nextDaily, purge, sweep, handle } };
