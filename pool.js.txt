// pool.js — Friends Helping Friends community pool tracker
const {
  SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder, MessageFlags,
} = require('discord.js');

const COLOR = 0x8a2be2;
const EPHEMERAL = MessageFlags.Ephemeral;
let getDb = null;

const command = new SlashCommandBuilder()
  .setName('pool')
  .setDescription('Friends Helping Friends community pool')
  .addSubcommand(s => s.setName('total').setDescription('Show the current pool totals'))
  .addSubcommand(s => s.setName('setup').setDescription('Post the live pool tracker in this channel (Manage Server)'))
  .addSubcommand(s => s.setName('add').setDescription('Log money coming IN (Manage Server)')
    .addNumberOption(o => o.setName('amount').setDescription('Dollar amount').setMinValue(0.01).setRequired(true))
    .addStringOption(o => o.setName('method').setDescription('How it was sent').setRequired(true)
      .addChoices(
        { name: 'PayPal', value: 'PayPal' },
        { name: 'Venmo', value: 'Venmo' },
        { name: 'Cash App', value: 'Cash App' },
        { name: 'Other', value: 'Other' },
      ))
    .addStringOption(o => o.setName('note').setDescription('Optional private note').setRequired(false)))
  .addSubcommand(s => s.setName('spend').setDescription('Log money going OUT to help someone (Manage Server)')
    .addNumberOption(o => o.setName('amount').setDescription('Dollar amount').setMinValue(0.01).setRequired(true))
    .addStringOption(o => o.setName('note').setDescription('What it was used for (shown publicly, keep names private)').setRequired(true)))
  .addSubcommand(s => s.setName('undo').setDescription('Delete the most recent entry (Manage Server)'))
  .addSubcommand(s => s.setName('goal').setDescription('Set the pool goal (Manage Server)')
    .addNumberOption(o => o.setName('amount').setDescription('Goal in dollars').setMinValue(1).setRequired(true)));

const db = () => getDb();

const money = (cents) =>
  '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function getTotals(guildId) {
  const rows = await db().collection('pool_entries').aggregate([
    { $match: { guildId } },
    { $group: { _id: '$type', cents: { $sum: '$cents' } } },
  ]).toArray();
  const inC = rows.find(r => r._id === 'in')?.cents || 0;
  const outC = rows.find(r => r._id === 'out')?.cents || 0;
  return { inC, outC, balance: inC - outC };
}

async function buildEmbed(guildId) {
  const cfg = (await db().collection('pool_config').findOne({ _id: guildId })) || {};
  const { inC, outC, balance } = await getTotals(guildId);
  const recent = await db().collection('pool_entries')
    .find({ guildId }).sort({ at: -1 }).limit(5).toArray();

  const embed = new EmbedBuilder()
    .setColor(COLOR)
    .setTitle('❄️ Friends Helping Friends — Community Pool')
    .setDescription('Every dollar goes to friends who need it this winter. 🖤')
    .addFields(
      { name: '💰 Collected', value: money(inC), inline: true },
      { name: '🎁 Given out', value: money(outC), inline: true },
      { name: '🏦 Available', value: money(balance), inline: true },
    )
    .setFooter({ text: 'Last updated' })
    .setTimestamp();

  if (cfg.goalCents) {
    const pct = Math.min(100, Math.floor((inC / cfg.goalCents) * 100));
    const filled = Math.round(pct / 10);
    embed.addFields({
      name: '🎯 Goal',
      value: `${'█'.repeat(filled)}${'░'.repeat(10 - filled)} ${pct}%  (${money(inC)} of ${money(cfg.goalCents)})`,
    });
  }

  if (recent.length) {
    const lines = recent.map(e => e.type === 'in'
      ? `➕ ${money(e.cents)} via ${e.method}`
      : `➖ ${money(e.cents)} — ${e.note}`);
    embed.addFields({ name: '🧾 Recent activity', value: lines.join('\n') });
  }
  return embed;
}

// Only ever EDITS the saved tracker message. Never posts a new one (no duplicate spam).
async function updateTracker(client, guildId) {
  const cfg = await db().collection('pool_config').findOne({ _id: guildId });
  if (!cfg?.channelId || !cfg?.messageId) return;
  try {
    const channel = await client.channels.fetch(cfg.channelId);
    const msg = await channel.messages.fetch(cfg.messageId);
    await msg.edit({ embeds: [await buildEmbed(guildId)] });
  } catch (err) {
    console.error('[pool] Could not update tracker message (run /pool setup to repost it):', err.message);
  }
}

async function handle(interaction, client) {
  const guildId = interaction.guildId;
  if (!guildId) {
    return interaction.reply({ content: 'The pool only works inside a server.', flags: EPHEMERAL });
  }
  const sub = interaction.options.getSubcommand();
  const isMod = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);

  if (sub === 'total') {
    return interaction.reply({ embeds: [await buildEmbed(guildId)] });
  }

  if (!isMod) {
    return interaction.reply({ content: '🚫 Only people with Manage Server can do that.', flags: EPHEMERAL });
  }

  const entries = db().collection('pool_entries');
  const config = db().collection('pool_config');

  if (sub === 'setup') {
    const old = await config.findOne({ _id: guildId });
    if (old?.channelId && old?.messageId) {
      try {
        const ch = await client.channels.fetch(old.channelId);
        const m = await ch.messages.fetch(old.messageId);
        await m.delete();
      } catch { /* old message already gone, that's fine */ }
    }
    const msg = await interaction.channel.send({ embeds: [await buildEmbed(guildId)] });
    await msg.pin().catch(() => {});
    await config.updateOne(
      { _id: guildId },
      { $set: { channelId: interaction.channelId, messageId: msg.id } },
      { upsert: true },
    );
    return interaction.reply({ content: '✅ Pool tracker posted! It will update itself from now on.', flags: EPHEMERAL });
  }

  if (sub === 'add') {
    const cents = Math.round(interaction.options.getNumber('amount') * 100);
    const method = interaction.options.getString('method');
    const note = interaction.options.getString('note') || '';
    await entries.insertOne({ guildId, type: 'in', cents, method, note, by: interaction.user.id, at: new Date() });
    await updateTracker(client, guildId);
    const t = await getTotals(guildId);
    return interaction.reply({
      content: `✅ Logged ${money(cents)} via ${method}. Available balance: ${money(t.balance)}`,
      flags: EPHEMERAL,
    });
  }

  if (sub === 'spend') {
    const cents = Math.round(interaction.options.getNumber('amount') * 100);
    const note = interaction.options.getString('note');
    const t = await getTotals(guildId);
    if (cents > t.balance) {
      return interaction.reply({
        content: `⚠️ That's more than the available balance (${money(t.balance)}).`,
        flags: EPHEMERAL,
      });
    }
    await entries.insertOne({ guildId, type: 'out', cents, method: '', note, by: interaction.user.id, at: new Date() });
    await updateTracker(client, guildId);
    const t2 = await getTotals(guildId);
    return interaction.reply({
      content: `🎁 Logged ${money(cents)} given out. Available balance: ${money(t2.balance)}`,
      flags: EPHEMERAL,
    });
  }

  if (sub === 'undo') {
    const last = await entries.find({ guildId }).sort({ at: -1 }).limit(1).toArray();
    if (!last.length) {
      return interaction.reply({ content: 'Nothing to undo yet.', flags: EPHEMERAL });
    }
    await entries.deleteOne({ _id: last[0]._id });
    await updateTracker(client, guildId);
    return interaction.reply({
      content: `↩️ Removed the last entry (${last[0].type === 'in' ? 'in' : 'out'} ${money(last[0].cents)}).`,
      flags: EPHEMERAL,
    });
  }

  if (sub === 'goal') {
    const goalCents = Math.round(interaction.options.getNumber('amount') * 100);
    await config.updateOne({ _id: guildId }, { $set: { goalCents } }, { upsert: true });
    await updateTracker(client, guildId);
    return interaction.reply({ content: `🎯 Goal set to ${money(goalCents)}.`, flags: EPHEMERAL });
  }
}

function init(client, dbGetter) {
  getDb = dbGetter;
  client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== 'pool') return;
    try {
      await handle(interaction, client);
    } catch (err) {
      console.error('[pool]', err);
      const msg = { content: '⚠️ Something went wrong with the pool command.', flags: EPHEMERAL };
      if (interaction.deferred || interaction.replied) await interaction.followUp(msg).catch(() => {});
      else await interaction.reply(msg).catch(() => {});
    }
  });
  console.log('[pool] Community pool module loaded.');
}

module.exports = { command, init };