// cage-match.js — Jail : Cage Match (VC/text isolation + Public Viewing + unanimous release + kick confirm)
const {
  PermissionFlagsBits: P, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ChannelType, OverwriteType, MessageFlags,
} = require('discord.js');

const COLOR = 0xff1493;
const EPH = MessageFlags.Ephemeral;

const bits = (...names) => names.map(n => P[n]).filter(Boolean);

const CAGE_FIGHTER_ALLOW = bits(
  'ViewChannel', 'SendMessages', 'AttachFiles', 'EmbedLinks', 'UseExternalEmojis',
  'UseExternalStickers', 'AddReactions', 'ReadMessageHistory', 'Connect', 'Speak', 'Stream',
);
const CAGE_LOCKED_OUT = bits('ViewChannel', 'SendMessages', 'SendMessagesInThreads', 'AddReactions', 'Connect');

const PUBLIC_VIEWER_ALLOW = bits('ViewChannel', 'ReadMessageHistory', 'Connect', 'AddReactions', 'UseSoundboard');
const PUBLIC_VIEWER_DENY = bits(
  'SendMessages', 'Speak', 'Stream', 'SendVoiceMessages', 'CreatePublicThreads', 'SendMessagesInThreads',
);

const STAFF_ALLOW = bits(
  'ViewChannel', 'ReadMessageHistory', 'SendMessages', 'AttachFiles', 'EmbedLinks',
  'AddReactions', 'UseExternalEmojis', 'UseExternalStickers', 'Connect', 'Speak', 'Stream', 'MoveMembers',
);

const WELCOME_TEXT = [
  'Welcome to the Cage Match',
  '',
  'You are here because you wont stop your bullshit.',
  '',
  'So congratulations you win the ultimate prize of now being locked out of all of the channels until you figure it out.',
  '',
  'May the odds be ever in your favor.',
].join('\n');

function cageVcOverwrites(guild, cfg, botId) {
  const list = [
    {
      id: guild.id,
      type: OverwriteType.Role,
      allow: cfg.allowOpenSpectate ? bits('ViewChannel', 'Connect', 'UseSoundboard') : [],
      deny: cfg.allowOpenSpectate
        ? bits('SendMessages', 'Speak', 'Stream', 'SendVoiceMessages', 'CreatePublicThreads', 'SendMessagesInThreads')
        : bits('ViewChannel'),
    },
    {
      id: botId,
      type: OverwriteType.Member,
      allow: [...STAFF_ALLOW, ...bits('ManageChannels', 'ManageMessages')],
      deny: [],
    },
  ];
  if (cfg.cageRoleId) {
    list.push({ id: cfg.cageRoleId, type: OverwriteType.Role, allow: CAGE_FIGHTER_ALLOW, deny: [] });
  }
  if (cfg.publicViewingRoleId) {
    list.push({ id: cfg.publicViewingRoleId, type: OverwriteType.Role, allow: PUBLIC_VIEWER_ALLOW, deny: PUBLIC_VIEWER_DENY });
  }
  for (const id of new Set([...(cfg.staffRoleIds || []), ...(cfg.botRoleIds || [])])) {
    if (guild.roles.cache.has(id)) {
      list.push({ id, type: OverwriteType.Role, allow: STAFF_ALLOW, deny: [] });
    }
  }
  return list;
}

async function ensureCageResources(guild, cfg, botId) {
  let cageRole = guild.roles.cache.get(cfg.cageRoleId) || guild.roles.cache.find(r => r.name === 'Cage Match' && !r.managed);
  if (!cageRole) {
    cageRole = await guild.roles.create({ name: 'Cage Match', permissions: [], mentionable: false, reason: 'Cage Match setup' });
  }
  cfg.cageRoleId = cageRole.id;

  let vc = guild.channels.cache.get(cfg.cageVcId);
  if (!vc) {
    vc = await guild.channels.create({
      name: 'Cage Match',
      type: ChannelType.GuildVoice,
      parent: cfg.categoryId || undefined,
      permissionOverwrites: cageVcOverwrites(guild, cfg, botId),
      reason: 'Cage Match VC setup',
    });
    cfg.cageVcId = vc.id;
  }
  return { cageRole, vc };
}

function activeMatches(storeDoc) {
  return Object.values(storeDoc.cageMatches || {}).filter(m => m.status === 'active');
}

function isInActiveMatch(storeDoc, userId) {
  return activeMatches(storeDoc).some(m => m.fighterIds.includes(userId));
}

function findMatchForUser(storeDoc, userId) {
  return activeMatches(storeDoc).find(m => m.fighterIds.includes(userId)) || null;
}

function matchButtons(matchId, agreedCount, totalCount) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`cm:done:${matchId}`)
      .setLabel(`We are done fighting (${agreedCount}/${totalCount})`)
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`cm:move:${matchId}`)
      .setLabel('Move to Cage Match VC')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`cm:leave:${matchId}`)
      .setLabel('Leave the server')
      .setStyle(ButtonStyle.Danger),
  );
}

function confirmLeaveRow(matchId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`cm:leaveyes:${matchId}`).setLabel('Confirm Leave (Kick)').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`cm:leaveno:${matchId}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  );
}

async function moveOrFlagVc(member, cageVcId, match) {
  if (!cageVcId) return false;
  if (member.voice?.channelId) {
    if (member.voice.channelId !== cageVcId) {
      await member.voice.setChannel(cageVcId, 'Cage Match: auto-transfer').catch(() => {});
    }
    match.pendingVcMove = match.pendingVcMove.filter(id => id !== member.id);
    return true;
  }
  if (!match.pendingVcMove.includes(member.id)) match.pendingVcMove.push(member.id);
  return false;
}

// Save a fighter's roles, swap them for the Cage Match role, and get them into the cage VC.
async function isolate(member, match, cageRole, vcId) {
  const guild = member.guild;
  const removable = member.roles.cache
    .filter(r => r.id !== guild.id && r.id !== cageRole.id && !r.managed && r.editable)
    .map(r => r.id);
  match.savedRoles[member.id] = [...new Set([...(match.savedRoles[member.id] || []), ...removable])];
  const keep = member.roles.cache.filter(r => r.id === guild.id || r.managed || !r.editable).map(r => r.id);
  await member.roles.set([...new Set([...keep, cageRole.id])], 'Cage Match: isolate fighter').catch(() => {});
  await moveOrFlagVc(member, vcId, match);
}

async function startMatch(guild, moderator, fighterIds, reason, { client, store, save, ensure, staffLog, afterChange }, extra = {}) {
  const s = store(guild.id), cfg = s.config;
  if (!cfg) return '❌ Run `/jail-setup` first.';
  const uniqueIds = [...new Set(fighterIds)];
  if (uniqueIds.length < 2) return '❌ Pick at least 2 different members for a Cage Match.';

  // Check everyone BEFORE touching anyone, so a bad pick doesn't leave a half-started match.
  const problems = [];
  for (const uid of uniqueIds) {
    const m = await guild.members.fetch(uid).catch(() => null);
    if (!m) problems.push(`<@${uid}> isn't in the server`);
    else if (m.user.bot) problems.push(`<@${uid}> is a bot`);
    else if (m.id === guild.ownerId || m.permissions.has(P.Administrator)) problems.push(`<@${uid}> is an admin/owner (permissions don't apply to them)`);
    else if (!m.manageable) problems.push(`<@${uid}>'s top role is above mine`);
    else if (moderator.id !== guild.ownerId && moderator.roles.highest.comparePositionTo(m.roles.highest) <= 0) problems.push(`<@${uid}>'s top role is equal to or above yours`);
    else if (s.active?.[uid]) problems.push(`<@${uid}> is in jail right now`);
    else if (isInActiveMatch(s, uid)) problems.push(`<@${uid}> is already in a Cage Match`);
  }
  if (problems.length) return `❌ Can't start it:\n- ${problems.join('\n- ')}`;

  await ensure(guild);
  const { cageRole, vc } = await ensureCageResources(guild, cfg, client.user.id);

  const matchId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const match = {
    id: matchId, status: 'active', reason: String(reason || 'Fighting in server').slice(0, 300),
    byId: moderator.id, startedAt: Date.now(), fighterIds: uniqueIds, agreedIds: [], pendingVcMove: [],
    savedRoles: {}, welcomeMessageId: null, vcId: vc.id, where: extra.where || null,
  };
  // Save first: if the bot dies mid-way, the match and the saved roles still exist.
  s.cageMatches[matchId] = match;
  await save(guild.id);

  for (const uid of uniqueIds) {
    const member = await guild.members.fetch(uid).catch(() => null);
    if (!member) continue;
    await isolate(member, match, cageRole, vc.id);
    await save(guild.id);
  }

  const mentions = uniqueIds.map(id => `<@${id}>`).join(' ');
  const pubPing = cfg.publicViewingRoleId ? `<@&${cfg.publicViewingRoleId}>` : '';
  const welcome = await vc.send({
    content: `${mentions} <@&${cageRole.id}> ${pubPing}\n\n${WELCOME_TEXT}`,
    embeds: [new EmbedBuilder().setColor(COLOR).setTitle('🥊 Cage Match Active')
      .setDescription(`**Reason:** ${match.reason}${match.where ? `\n**Where:** <#${match.where}>` : ''}\n**Release rule:** everyone presses **We are done fighting** (${uniqueIds.length}/${uniqueIds.length} needed), or staff release you. If one of you leaves the server, it's over.`)],
    components: [matchButtons(matchId, 0, uniqueIds.length)],
    allowedMentions: { users: uniqueIds, roles: [cageRole.id, ...(cfg.publicViewingRoleId ? [cfg.publicViewingRoleId] : [])] },
  }).catch(err => { console.error('[cage] welcome failed:', err.message); return null; });

  if (welcome) { match.welcomeMessageId = welcome.id; await save(guild.id); }

  await staffLog(guild, `🥊 **Cage Match \`${matchId}\`** started by <@${moderator.id}> for ${mentions}\n**Reason:** ${match.reason}${match.where ? `\n**Where:** <#${match.where}>` : ''}`);
  afterChange?.(guild);
  return `🥊 Cage Match started in <#${vc.id}> for ${mentions}.`;
}

// Someone gave a member the Cage Match role by hand: isolate them the same way.
async function onRoleAssigned(member, { client, store, save, ensure, staffLog }) {
  const guild = member.guild;
  const s = store(guild.id), cfg = s.config;
  if (!cfg?.cageRoleId || member.user.bot) return;
  await ensure(guild);
  const { cageRole, vc } = await ensureCageResources(guild, cfg, client.user.id);

  let match = findMatchForUser(s, member.id);
  if (!match) {
    const matchId = `${Date.now().toString(36)}-auto`;
    match = {
      id: matchId, status: 'active', reason: 'Cage Match role given by hand', byId: client.user.id, startedAt: Date.now(),
      fighterIds: [member.id], agreedIds: [], pendingVcMove: [], savedRoles: {}, welcomeMessageId: null, vcId: vc.id,
    };
    s.cageMatches[matchId] = match;
    await save(guild.id);
    await isolate(member, match, cageRole, vc.id);
  } else {
    await moveOrFlagVc(member, vc.id, match);
  }
  await save(guild.id);
  await staffLog(guild, `🔒 <@${member.id}> was given the Cage Match role. Locked to the cage (${member.voice?.channelId === vc.id ? 'moved to the VC' : 'will be moved when they join a VC'}). Release them with the **We are done fighting** button (staff can press it) or remove the role.`);
}

async function onVoiceStateUpdate(member, newState, { store, save }) {
  const s = store(member.guild.id), cfg = s.config;
  if (!cfg?.cageVcId) return;
  const match = findMatchForUser(s, member.id);
  if (!match) return;
  if (newState.channelId && newState.channelId !== cfg.cageVcId) {
    await member.voice.setChannel(cfg.cageVcId, 'Cage Match: enforce VC').catch(() => {});
    match.pendingVcMove = match.pendingVcMove.filter(id => id !== member.id);
    await save(member.guild.id);
  }
}

async function endMatch(guild, matchId, outcome, { store, save, staffLog, afterChange }) {
  const s = store(guild.id), cfg = s.config;
  const match = s.cageMatches?.[matchId];
  if (!match || match.status !== 'active') return;
  match.status = 'ended';
  match.endedAt = Date.now();
  match.outcome = outcome;

  for (const uid of match.fighterIds) {
    const member = await guild.members.fetch(uid).catch(() => null);
    if (!member) continue;
    if (cfg?.cageRoleId && member.roles.cache.has(cfg.cageRoleId)) {
      await member.roles.remove(cfg.cageRoleId, `Cage Match ended: ${outcome}`).catch(() => {});
    }
    const restore = (match.savedRoles?.[uid] || []).filter(id => {
      const r = guild.roles.cache.get(id);
      return r && !r.managed && r.editable;
    });
    if (restore.length) await member.roles.add(restore, 'Cage Match: restore roles').catch(() => {});
  }

  if (match.welcomeMessageId && cfg?.cageVcId) {
    const vc = guild.channels.cache.get(cfg.cageVcId);
    if (cfg.deleteWelcomeOnEnd) await vc?.messages.delete(match.welcomeMessageId).catch(() => {});
    else {
      const msg = await vc?.messages.fetch(match.welcomeMessageId).catch(() => null);
      await msg?.edit({ components: [], content: `${msg.content}\n\n🏁 **Cage Match over:** ${outcome}`, allowedMentions: { parse: [] } }).catch(() => {});
    }
  }

  s.history.push({
    userId: match.fighterIds[0],
    tag: match.fighterIds.map(id => `<@${id}>`).join(', '),
    reason: `Cage Match: ${match.reason}`,
    where: match.where || null,
    byId: match.byId,
    jailedAt: match.startedAt,
    endedAt: Date.now(),
    outcome,
    endedById: 'system',
    endedByTag: 'cage-match',
  });
  await save(guild.id);
  await staffLog(guild, `🏁 Cage Match \`${matchId}\` ended (**${outcome}**).`);
  afterChange?.(guild);
}

async function onMemberLeave(guild, userId, ctx) {
  const s = ctx.store(guild.id);
  const match = findMatchForUser(s, userId);
  if (!match) return;
  await endMatch(guild, match.id, `combatant <@${userId}> left the server`, ctx);
}

async function handleInteraction(i, ctx) {
  const [, action, matchId] = i.customId.split(':');
  const s = ctx.store(i.guild.id), cfg = s.config;
  const match = s.cageMatches?.[matchId];
  if (!match || match.status !== 'active') {
    return i.reply({ content: '❌ This Cage Match is already over.', flags: EPH });
  }

  const isFighter = match.fighterIds.includes(i.user.id);
  const member = await i.guild.members.fetch(i.user.id);
  const staff = ctx.isStaff(member, cfg);

  if (action === 'move') {
    if (!isFighter && !staff) return i.reply({ content: '❌ Only combatants or staff can use this.', flags: EPH });
    await moveOrFlagVc(member, cfg.cageVcId, match);
    await ctx.save(i.guild.id);
    return i.reply({
      content: member.voice?.channelId === cfg.cageVcId
        ? `✅ Moved to <#${cfg.cageVcId}>.`
        : `⏳ Join any VC and I'll yank you into <#${cfg.cageVcId}> automatically.`,
      flags: EPH,
    });
  }

  if (action === 'done') {
    if (!isFighter && !staff) return i.reply({ content: '❌ Only combatants in this match can agree to end it.', flags: EPH });
    if (isFighter && !match.agreedIds.includes(i.user.id)) match.agreedIds.push(i.user.id);
    const unanimous = match.fighterIds.every(id => match.agreedIds.includes(id));
    if (!unanimous && !staff) {
      await ctx.save(i.guild.id);
      await i.message.edit({ components: [matchButtons(matchId, match.agreedIds.length, match.fighterIds.length)] }).catch(() => {});
      return i.reply({ content: `✅ Recorded your agreement (${match.agreedIds.length}/${match.fighterIds.length}). Waiting on everyone else.`, flags: EPH });
    }
    await i.deferUpdate();
    await endMatch(i.guild, matchId, staff && !unanimous ? `released by staff <@${i.user.id}>` : 'unanimous agreement', ctx);
    return;
  }

  if (action === 'leave') {
    if (!isFighter) return i.reply({ content: '❌ Only combatants can use this button.', flags: EPH });
    return i.reply({
      content: '⚠️ Are you sure you want to leave the server? Confirming will **kick** you from the server and end the Cage Match.',
      components: [confirmLeaveRow(matchId)],
      flags: EPH,
    });
  }

  if (action === 'leaveno') {
    return i.update({ content: 'Cancelled. Back to the cage.', components: [] });
  }

  if (action === 'leaveyes') {
    if (!isFighter) return i.reply({ content: '❌ Only combatants can confirm this.', flags: EPH });
    await i.update({ content: '👋 Kicking you from the server...', components: [] });
    await member.kick('Left via Cage Match confirmation button').catch(() => {});
    await endMatch(i.guild, matchId, `kicked via leave button (<@${i.user.id}>)`, ctx);
  }
}

module.exports = {
  CAGE_FIGHTER_ALLOW,
  CAGE_LOCKED_OUT,
  PUBLIC_VIEWER_ALLOW,
  PUBLIC_VIEWER_DENY,
  cageVcOverwrites,
  ensureCageResources,
  isInActiveMatch,
  startMatch,
  endMatch,
  onRoleAssigned,
  onVoiceStateUpdate,
  onMemberLeave,
  handleInteraction,
};
