// sticky-command.js — /sticky slash command (set / edit / remove / list)
const {
  SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags,
} = require('discord.js');

const EPHEMERAL = MessageFlags.Ephemeral;
let getCache = null;
let save = null;
let botClient = null;

const command = new SlashCommandBuilder()
  .setName('sticky')
  .setDescription('Manage sticky messages that re-post at the bottom of a channel')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addSubcommand(s => s.setName('set').setDescription('Set (or replace) the sticky for a channel')
    .addStringOption(o => o.setName('message').setDescription('Sticky text (type \\n for a new line)').setRequired(true))
    .addChannelOption(o => o.setName('channel').setDescription('Channel (defaults to this one)')
      .addChannelTypes(ChannelType.GuildText).setRequired(false)))
  .addSubcommand(s => s.setName('edit').setDescription('Change the text of an existing sticky')
    .addStringOption(o => o.setName('message').setDescription('New sticky text (type \\n for a new line)').setRequired(true))
    .addChannelOption(o => o.setName('channel').setDescription('Channel (defaults to this one)')
      .addChannelTypes(ChannelType.GuildText).setRequired(false)))
  .addSubcommand(s => s.setName('remove').setDescription('Remove the sticky from a channel')
    .addChannelOption(o => o.setName('channel').setDescription('Channel (defaults to this one)')
      .addChannelTypes(ChannelType.GuildText).setRequired(false)))
  .addSubcommand(s => s.setName('list').setDescription('Show all stickies in this server'));

// Delete the bot's recent 📌 copies, then post the current sticky
async function refreshSticky(channel, content) {
  const recent = await channel.messages.fetch({ limit: 25 }).catch(() => null);
  if (recent) {
    for (const m of recent.values()) {
      if (m.author.id === botClient.user.id && /^(-\n)?📌 /.test(m.content)) {
        await m.delete().catch(() => {});
      }
    }
  }
  await channel.send({ content: `📌 ${content}` });
}

async function handle(interaction) {
  const guildId = interaction.guildId;
  if (!guildId) {
    return interaction.reply({ content: 'This only works inside a server.', flags: EPHEMERAL });
  }
  const sub = interaction.options.getSubcommand();
  const cache = getCache();
  if (!cache[guildId]) cache[guildId] = {};
  const stickies = cache[guildId];

  if (sub === 'list') {
    const entries = Object.entries(stickies);
    if (!entries.length) {
      return interaction.reply({ content: 'No stickies yet. Use `/sticky set` to add one. 📌', flags: EPHEMERAL });
    }
    const lines = entries.map(([id, e]) => {
      const flat = e.content.replace(/\n/g, ' ');
      return `<#${id}> — ${flat.length > 80 ? flat.slice(0, 80) + '…' : flat}`;
    });
    return interaction.reply({
      content: `📌 **Stickies in this server:**\n${lines.join('\n')}`.slice(0, 1900),
      flags: EPHEMERAL,
    });
  }

  const picked = interaction.options.getChannel('channel');
  const chId = picked ? picked.id : interaction.channelId;
  const channel = interaction.guild.channels.cache.get(chId);
  if (!channel || !channel.isTextBased()) {
    return interaction.reply({ content: '❌ That is not a text channel in this server.', flags: EPHEMERAL });
  }

  if (sub === 'remove') {
    if (!stickies[chId]) {
      return interaction.reply({ content: `There is no sticky in <#${chId}>.`, flags: EPHEMERAL });
    }
    delete stickies[chId];
    await save(cache);
    return interaction.reply({
      content: `🗑 Removed the sticky from <#${chId}>. A 📌 message already posted there stays until you delete it.`,
      flags: EPHEMERAL,
    });
  }

  // set / edit
  const content = interaction.options.getString('message').replace(/\\n/g, '\n').trim();
  if (!content) {
    return interaction.reply({ content: '❌ The message cannot be empty.', flags: EPHEMERAL });
  }
  if (content.length > 1900) {
    return interaction.reply({ content: '❌ That message is too long (max about 1900 characters).', flags: EPHEMERAL });
  }
  if (sub === 'edit' && !stickies[chId]) {
    return interaction.reply({
      content: `There is no sticky in <#${chId}> yet. Use \`/sticky set\` to create one.`,
      flags: EPHEMERAL,
    });
  }

  await interaction.deferReply({ flags: EPHEMERAL });
  stickies[chId] = { content };
  await save(cache);
  try {
    await refreshSticky(channel, content);
    return interaction.editReply(`✅ Sticky ${sub === 'edit' ? 'updated' : 'set'} in <#${chId}>.`);
  } catch (err) {
    console.error('[sticky-cmd] could not post sticky:', err.message);
    return interaction.editReply(`✅ Saved, but I could not post it in <#${chId}>. Check that I can send messages there.`);
  }
}

function init(client, cacheGetter, saver) {
  botClient = client;
  getCache = cacheGetter;
  save = saver;
  client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== 'sticky') return;
    try {
      await handle(interaction);
    } catch (err) {
      console.error('[sticky-cmd]', err);
      const msg = { content: '⚠️ Something went wrong with the sticky command.', flags: EPHEMERAL };
      if (interaction.deferred || interaction.replied) await interaction.followUp(msg).catch(() => {});
      else await interaction.reply(msg).catch(() => {});
    }
  });
  console.log('[sticky-cmd] Sticky command module loaded.');
}

module.exports = { command, init };