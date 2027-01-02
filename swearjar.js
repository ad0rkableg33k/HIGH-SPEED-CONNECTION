// swearjar.js — /swearjar: a just-for-fun potty mouth counter
const {
  SlashCommandBuilder, PermissionFlagsBits: P, EmbedBuilder, ChannelType, MessageFlags,
} = require('discord.js');
const { findSwears, normalize } = require('./utils/swearDetector');

const EPHEMERAL = MessageFlags.Ephemeral;
const COLOR = 0x8a2be2;
const DEFAULT_ROLE = 'Certified Potty Mouth';
const MAX_CUSTOM = 100;

let getDb = null;
const configs = () => getDb().collection('swear_config'); // _id: guildId
const counts = () => getDb().collection('swear_counts');  // _id: guildId:userId
const cache = new Map(); // guildId -> config, so chat doesn't hit the database every message

const command = new SlashCommandBuilder()
  .setName('swearjar')
  .setDescription('The swear jar')
  .addSubcommand(s => s.setName('setup').setDescription('Create #swear-jar and the potty mouth role (Manage Server)')
    .addStringOption(o => o.setName('role_name').setDescription(`Role for the top potty mouth (default ${DEFAULT_ROLE})`).setMaxLength(100)))
  .addSubcommand(s => s.setName('leaderboard').setDescription('Top 10 potty mouths'))
  .addSubcommand(s => s.setName('reset').setDescription('Set one person back to zero (Manage Server)')
    .addUserOption(o => o.setName('user').setDescription('Whose count to zero').setRequired(true)))
  .addSubcommand(s => s.setName('addword').setDescription('Add a custom word or phrase (Manage Server)')
    .addStringOption(o => o.setName('word').setDescription('Word or phrase').setRequired(true).setMaxLength(40))
    .addBooleanOption(o => o.setName('anywhere').setDescription('Also catch it inside longer words (default: no)')))
  .addSubcommand(s => s.setName('removeword').setDescription('Remove a custom word (Manage Server)')
    .addStringOption(o => o.setName('word').setDescription('Word or phrase').setRequired(true).setMaxLength(40)))
  .addSubcommand(s => s.setName('words').setDescription('List custom words (Manage Server)'));

async function getConfig(guildId) {
  if (!cache.has(guildId)) cache.set(guildId, (await configs().findOne({ _id: guildId })) || { words: [] });
  return cache.get(guildId);
}
async function saveConfig(guildId, changes) {
  const cfg = { ...(await getConfig(guildId)), ...changes, _id: guildId };
  await configs().replaceOne({ _id: guildId }, cfg, { upsert: true });
  cache.set(guildId, cfg);
  return cfg;
}
const top = (guildId, n) => counts().find({ guildId, count: { $gt: 0 } }).sort({ count: -1 }).limit(n).toArray();

// One change at a time per server, so two fast messages can't crown two people.
const queues = new Map();
function queued(guildId, job) {
  const next = (queues.get(guildId) || Promise.resolve()).then(job).catch(err => console.error('[swearjar]', err.message));
  queues.set(guildId, next);
  return next;
}

async function dethrone(guild, roleId, userId) {
  try {
    const member = await guild.members.fetch(userId);
    await member.roles.remove(roleId, 'Swear jar: dethroned');
  } catch (err) { console.warn('[swearjar] could not remove role:', err.message); }
}

const syncRole = guild => queued(guild.id, async () => {
  const cfg = await getConfig(guild.id);
  if (!cfg.roleId) return;
  const rows = await top(guild.id, 10);
  // A tie doesn't steal the crown.
  const holder = rows.find(r => r.userId === cfg.leaderId);
  if (holder && holder.count === rows[0].count) rows.unshift(holder);

  let leader = null;
  for (const row of rows) { // skip anyone who has left the server
    leader = await guild.members.fetch(row.userId).catch(() => null);
    if (leader) break;
  }
  if (leader?.id === cfg.leaderId && leader.roles.cache.has(cfg.roleId)) return;

  if (cfg.leaderId && cfg.leaderId !== leader?.id) await dethrone(guild, cfg.roleId, cfg.leaderId);
  let leaderId = null;
  if (leader) {
    try { await leader.roles.add(cfg.roleId, 'Swear jar: new champion'); leaderId = leader.id; }
    catch (err) { console.warn('[swearjar] could not add role:', err.message); }
  }
  await saveConfig(guild.id, { leaderId });
});

async function onMessage(msg) {
  if (!msg.guild || msg.author.bot || msg.webhookId || msg.system || !msg.content) return;
  const cfg = await getConfig(msg.guildId);
  if (!cfg.channelId || msg.channelId === cfg.channelId) return;
  // Text commands like "!swearjar addword x" shouldn't cost anyone.
  if (/^(!|<@!?\d+>)\s*swearjar\b/i.test(msg.content)) return;
  const found = findSwears(msg.content, cfg.words);
  if (!found.length) return;

  const _id = `${msg.guildId}:${msg.author.id}`;
  await counts().updateOne({ _id },
    { $inc: { count: found.length }, $set: { guildId: msg.guildId, userId: msg.author.id } }, { upsert: true });
  const row = await counts().findOne({ _id });

  const jar = await msg.guild.channels.fetch(cfg.channelId).catch(() => null);
  if (jar) {
    const embed = new EmbedBuilder().setColor(COLOR).setTitle('🫙 Clink')
      .setDescription(`<@${msg.author.id}> in <#${msg.channelId}>`)
      .addFields(
        { name: 'Said', value: found.map(w => `\`${w.replace(/`/g, '')}\``).join(', ').slice(0, 1024) },
        { name: 'Running total', value: String(row.count), inline: true },
      ).setTimestamp();
    await jar.send({ embeds: [embed] }).catch(err => console.warn('[swearjar] log:', err.message));
  }
  await syncRole(msg.guild);
}

async function setup(interaction) {
  const { guild } = interaction;
  const me = guild.members.me;
  if (!me.permissions.has([P.ManageChannels, P.ManageRoles])) return '❌ I need Manage Channels and Manage Roles.';
  const cfg = await getConfig(guild.id);
  const roleName = interaction.options.getString('role_name')?.trim();

  let role = cfg.roleId && await guild.roles.fetch(cfg.roleId).catch(() => null);
  if (!role) {
    role = await guild.roles.create({ name: roleName || DEFAULT_ROLE, color: COLOR, hoist: true, permissions: [], reason: 'Swear jar' });
    await saveConfig(guild.id, { roleId: role.id, leaderId: null });
  } else if (roleName) await role.setName(roleName);

  const overwrites = [
    { id: guild.roles.everyone.id, allow: [P.ViewChannel, P.ReadMessageHistory], deny: [P.SendMessages, P.SendMessagesInThreads, P.CreatePublicThreads, P.CreatePrivateThreads] },
    { id: me.id, allow: [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.ReadMessageHistory] },
  ];
  let channel = cfg.channelId && await guild.channels.fetch(cfg.channelId).catch(() => null);
  if (!channel) {
    channel = await guild.channels.create({ name: 'swear-jar', type: ChannelType.GuildText, permissionOverwrites: overwrites, reason: 'Swear jar' });
    await saveConfig(guild.id, { channelId: channel.id });
  }
  await syncRole(guild);

  const noContent = !interaction.client.options.intents.has('MessageContent');
  return `✅ <#${channel.id}> and <@&${role.id}> are ready. Keep my role above <@&${role.id}>.`
    + (noContent ? '\n⚠️ Message Content intent is off, so I can\'t read swears yet. Enable it in the Developer Portal, set `MESSAGE_CONTENT_INTENT=true`, restart.' : '');
}

async function handle(interaction) {
  const { guild, guildId, options } = interaction;
  if (!guildId) return interaction.reply({ content: 'This only works inside a server.', flags: EPHEMERAL });
  const sub = options.getSubcommand();

  if (sub === 'leaderboard') {
    const rows = await top(guildId, 10);
    const embed = new EmbedBuilder().setColor(COLOR).setTitle('🫙 Swear Jar Leaderboard')
      .setDescription(rows.map((r, i) => `${i === 0 ? '👑' : `**${i + 1}.**`} <@${r.userId}> — ${r.count}`).join('\n')
        || 'The jar is empty. Suspicious.');
    return interaction.reply({ embeds: [embed], allowedMentions: { parse: [] } });
  }

  if (!interaction.member.permissions.has(P.ManageGuild)) {
    return interaction.reply({ content: '❌ You need Manage Server for that.', flags: EPHEMERAL });
  }
  await interaction.deferReply({ flags: EPHEMERAL });
  const cfg = await getConfig(guildId);

  if (sub === 'setup') return interaction.editReply(await setup(interaction));

  if (sub === 'reset') {
    const user = options.getUser('user');
    await counts().deleteOne({ _id: `${guildId}:${user.id}` });
    await syncRole(guild);
    return interaction.editReply(`✅ <@${user.id}> is back to zero. A fresh mouth.`);
  }

  const words = cfg.words || [];
  if (sub === 'words') {
    const list = words.map(w => `\`${w.word}\`${w.anywhere ? ' (anywhere)' : ''}`).join(', ');
    return interaction.editReply(list.slice(0, 1900) || 'No custom words yet.');
  }

  const word = options.getString('word').toLowerCase().trim().replace(/\s+/g, ' ').replace(/`/g, '');
  const rest = words.filter(w => w.word !== word);
  if (sub === 'removeword') {
    if (rest.length === words.length) return interaction.editReply(`\`${word}\` isn't on the custom list. Built-ins live in \`utils/swearDetector.js\`.`);
    await saveConfig(guildId, { words: rest });
    return interaction.editReply(`✅ Removed \`${word}\`.`);
  }

  const anywhere = options.getBoolean('anywhere') ?? false;
  if (!/[a-z]/.test(normalize(word))) return interaction.editReply('❌ It needs at least one letter.');
  if (anywhere && word.length < 3) return interaction.editReply('❌ Too short to match inside other words. It would flag half the dictionary.');
  if (rest.length >= MAX_CUSTOM) return interaction.editReply(`❌ The list is full (${MAX_CUSTOM}).`);
  await saveConfig(guildId, { words: [...rest, { word, anywhere }] });
  return interaction.editReply(`✅ Added \`${word}\`${anywhere ? ', caught anywhere' : ''}.`);
}

function init(client, dbGetter) {
  getDb = dbGetter;
  client.on('messageCreate', msg => onMessage(msg).catch(err => console.error('[swearjar] message:', err.message)));
  client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== 'swearjar') return;
    try { await handle(interaction); }
    catch (err) {
      console.error('[swearjar]', err);
      const content = `⚠️ Swear jar broke: ${err.message}`;
      if (interaction.deferred || interaction.replied) await interaction.editReply(content).catch(() => {});
      else await interaction.reply({ content, flags: EPHEMERAL }).catch(() => {});
    }
  });
}

module.exports = { command, init, _test: { handle, onMessage, syncRole, cache } };
