// Join panel + "Fix commands" (Discord buttons and dashboard).
const {
  REST, Routes, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ChannelType, PermissionFlagsBits, MessageFlags,
} = require('discord.js');

let client, opts;

const inviteUrl = guildId => {
  const url = new URL('https://discord.com');
  url.pathname = '/oauth2/authorize';
  url.search = new URLSearchParams({
    client_id: client.user.id,
    permissions: '2257815204261590',
    integration_type: '0',
    scope: 'bot applications.commands',
    response_type: 'code',
    redirect_uri: 'https://squeezing-vanquish-shudder.ngrok-free.dev/auth/callback',
    guild_id: guildId,
  }).toString();
  return url.toString();
};

function panel(guildId) {
  const embed = new EmbedBuilder().setColor(0x8a2be2)
    .setTitle('⚙️ HIGH-SPEED CONNECTION BOT is online')
    .setDescription('Thanks for plugging me in.\n\n**Set Up** opens the config menu.\n' +
      '**Fix Commands** re-syncs slash commands if they go missing. Your settings stay put.\n\n' +
      'Both need **Manage Server**.\n\n' +
      '🔞 This bot is labeled 18+. Slash commands only work in age-restricted channels, unless the owner marks the whole server 18+ (members under 18 lose access). Or @mention me with `help`.');
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('hsc:setup').setLabel('Set Up').setEmoji('⚙️').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('hsc:fix').setLabel('Fix Commands').setEmoji('🔧').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setURL(inviteUrl(guildId)).setLabel('Re-authorize').setStyle(ButtonStyle.Link),
  );
  return { embeds: [embed], components: [row] };
}

async function postPanel(guild) {
  const me = guild.members.me || await guild.members.fetchMe();
  const canPost = ch => ch && ch.type === ChannelType.GuildText && ch.permissionsFor(me)?.has([
    PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks,
  ]);
  const channel = canPost(guild.systemChannel) ? guild.systemChannel
    : guild.channels.cache.filter(canPost).sort((a, b) => a.rawPosition - b.rawPosition).first();
  if (!channel) return null;
  await channel.send(panel(guild.id));
  return channel;
}

// Discord refuses a bulk update that would delete the Activities "Entry Point" command (type 4), so keep it.
async function syncGlobal(rest, appId, commands) {
  const existing = await rest.get(Routes.applicationCommands(appId));
  return rest.put(Routes.applicationCommands(appId), { body: [...commands, ...existing.filter(c => c.type === 4)] });
}

// Re-push the global list and wipe any leftover server-only commands, which can shadow or duplicate it.
async function fixCommands(guildId) {
  const rest = new REST({ version: '10' }).setToken(opts.token);
  const appId = client.user.id;
  const stale = await rest.get(Routes.applicationGuildCommands(appId, guildId));
  if (stale.length) await rest.put(Routes.applicationGuildCommands(appId, guildId), { body: [] });
  const live = await syncGlobal(rest, appId, opts.commands);
  return `Synced ${live.length} commands. Removed ${stale.length} leftover server-only ones. ` +
    'Restart your Discord app (Ctrl+R) to see the change.';
}

function init(discordClient, options) {
  client = discordClient; opts = options;

  client.on('guildCreate', guild => {
    postPanel(guild).catch(err => console.error(`[welcome] ${guild.name}:`, err.message));
  });

  client.on('interactionCreate', async interaction => {
    if (!interaction.isButton() || !interaction.customId.startsWith('hsc:')) return;
    try {
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild))
        return await interaction.reply({ content: '❌ You need **Manage Server** for that.', flags: MessageFlags.Ephemeral });
      if (interaction.customId === 'hsc:setup')
        return await interaction.reply({ ...opts.setupMenu(), flags: MessageFlags.Ephemeral });
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await interaction.editReply(`✅ ${await fixCommands(interaction.guildId)}`);
    } catch (err) {
      console.error('[welcome] button:', err);
      const msg = { content: `❌ Failed: ${err.message}`.slice(0, 1900), flags: MessageFlags.Ephemeral };
      await (interaction.deferred || interaction.replied ? interaction.followUp(msg) : interaction.reply(msg)).catch(() => {});
    }
  });
}

module.exports = { syncGlobal, init, postPanel, fixCommands };