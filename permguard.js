// permguard.js — "Sync Guard": keep channels synced to their category, automatically.
//
// For servers that hand out categories (boosters, VIPs, friends) where the owner of a category can change whatever they like
// inside it. Channels only inherit those changes while they are synced to the category, so this watches the categories (or
// single channels) you pick and quietly puts any channel that drifted back in sync.
//
// It plays nicely with the jail: the entries the jail puts on every channel for the Jailed / Cage Match roles are kept on the
// channel and never compared, and the jail's own channels are never touched.
const { SlashCommandBuilder, PermissionFlagsBits: P, ChannelType, MessageFlags, EmbedBuilder } = require('discord.js');

const COLL = 'permguard';
const EPH = MessageFlags.Ephemeral;
const COLOR = 0xff1493;
const SWEEP_MS = 10 * 60 * 1000;

let client = null, getDb = null, hooks = {};
const data = new Map(); // guildId -> { targets: [channelId] }

// ── storage ─────────────────────────────────────────────────────────────
async function load() {
  for (const doc of await getDb().collection(COLL).find().toArray()) data.set(doc._id, { targets: doc.targets || [] });
}
const store = gid => { if (!data.has(gid)) data.set(gid, { targets: [] }); return data.get(gid); };
const save = gid => getDb().collection(COLL).replaceOne({ _id: gid }, { _id: gid, ...store(gid) }, { upsert: true });

const queues = new Map();
const queue = (gid, fn) => {
  const next = (queues.get(gid) || Promise.resolve()).catch(() => {}).then(fn);
  queues.set(gid, next);
  return next;
};
const pause = ms => new Promise(r => setTimeout(r, ms));
const log = (guild, text) => hooks.log?.(guild, text) ?? false;

// ── the sync itself ─────────────────────────────────────────────────────
const snap = (ch, skip) => [...ch.permissionOverwrites.cache.values()].filter(o => !skip.has(o.id))
  .map(o => ({ id: o.id, type: o.type, allow: o.allow.bitfield, deny: o.deny.bitfield }));
const key = o => `${o.id}:${o.type}:${o.allow}:${o.deny}`;
const same = (a, b) => a.map(key).sort().join('|') === b.map(key).sort().join('|');
const overwritable = ch => ch && !ch.isThread?.() && ch.permissionOverwrites;

function skipIds(guild) {
  const system = hooks.systemOverwrites?.(guild) || [];
  return { system, skip: new Set(system.map(o => o.id)) };
}

// 'ok' (already synced) | 'fixed' | 'skip'
async function syncChannel(ch) {
  const parent = ch.parent;
  if (!overwritable(ch) || !parent || ch.type === ChannelType.GuildCategory) return 'skip';
  if (hooks.isManaged?.(ch.guild.id, ch.id) || hooks.isManaged?.(ch.guild.id, parent.id)) return 'skip'; // the jail's own channels
  const { system, skip } = skipIds(ch.guild);
  const want = snap(parent, skip);
  if (same(snap(ch, skip), want)) return 'ok';
  await ch.permissionOverwrites.set([...want, ...system.map(o => ({ ...o }))], 'Sync Guard: keep in sync with the category');
  return 'fixed';
}

// The channels a watched target stands for: a category = everything in it, a channel = just itself.
function expand(guild, targetId) {
  const t = guild.channels.cache.get(targetId);
  if (!t) return [];
  if (t.type === ChannelType.GuildCategory) return [...guild.channels.cache.filter(c => c.parentId === t.id && overwritable(c)).values()];
  return [t];
}
const watchedChannels = guild => {
  const seen = new Map();
  for (const id of store(guild.id).targets) for (const c of expand(guild, id)) seen.set(c.id, c);
  return [...seen.values()];
};

const lastWarn = new Map();
async function trySync(ch, { announce = true } = {}) {
  try {
    const r = await syncChannel(ch);
    if (r === 'fixed' && announce) await log(ch.guild, `🔁 **Sync Guard:** <#${ch.id}> had drifted from <#${ch.parentId}>. Put it back in sync.`);
    return r;
  } catch (err) {
    console.error(`[permguard] #${ch.name}:`, err.message);
    if (Date.now() - (lastWarn.get(ch.id) || 0) > 3600000) {
      lastWarn.set(ch.id, Date.now());
      await log(ch.guild, `⚠️ **Sync Guard** couldn't sync <#${ch.id}>: ${err.message}. My role needs Manage Channels, and the permissions in <#${ch.parentId}> (I can only copy ones I have myself).`);
    }
    return 'failed';
  }
}

async function syncAll(guild, opts) {
  const tally = { ok: 0, fixed: 0, skip: 0, failed: 0 };
  for (const ch of watchedChannels(guild)) {
    const r = await trySync(ch, opts);
    tally[r]++;
    if (r === 'fixed') await pause(350); // be gentle with Discord's rate limits
  }
  return tally;
}

// ── events ──────────────────────────────────────────────────────────────
const timers = new Map();
const later = (k, fn, ms = 1500) => { clearTimeout(timers.get(k)); timers.set(k, setTimeout(fn, ms)); };

function overwritesChanged(a, b) {
  if (a.parentId !== b.parentId) return true;
  const k = ch => [...(ch.permissionOverwrites?.cache?.values() || [])].map(o => `${o.id}:${o.allow.bitfield}:${o.deny.bitfield}`).sort().join('|');
  return k(a) !== k(b);
}

function react(ch) {
  const guild = ch.guild;
  if (!guild || !overwritable(ch)) return;
  const targets = store(guild.id).targets;
  if (!targets.length) return;
  const isCategory = ch.type === ChannelType.GuildCategory;
  const hit = isCategory ? targets.includes(ch.id) : (targets.includes(ch.id) || targets.includes(ch.parentId));
  if (!hit) return;
  // wait a moment so a burst of edits (or the owner's own clicking around) settles first
  later(`${guild.id}:${ch.id}`, () => queue(guild.id, async () => {
    const fresh = guild.channels.cache.get(ch.id);
    if (!fresh) return;
    if (isCategory) { for (const c of expand(guild, fresh.id)) { if ((await trySync(c)) === 'fixed') await pause(350); } }
    else await trySync(fresh);
  }));
}

// ── slash command ───────────────────────────────────────────────────────
const TARGET_TYPES = [ChannelType.GuildCategory, ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildStageVoice,
  ChannelType.GuildForum, ChannelType.GuildAnnouncement, ChannelType.GuildMedia].filter(t => t !== undefined);

const target = o => o.setName('target').setDescription('A category (all its channels) or one channel').addChannelTypes(...TARGET_TYPES).setRequired(true);
const commands = [
  new SlashCommandBuilder().setName('syncguard').setDescription('Keep channels synced to their category, automatically (Manage Server)')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand(s => s.setName('add').setDescription('Watch a category, or one channel, and keep it synced').addChannelOption(target))
    .addSubcommand(s => s.setName('remove').setDescription('Stop watching a category or channel').addChannelOption(target))
    .addSubcommand(s => s.setName('list').setDescription('What is being watched, and whether it is in sync'))
    .addSubcommand(s => s.setName('now').setDescription('Re-sync everything that is watched, right now')),
];

async function handle(i) {
  if (!i.isChatInputCommand?.() || i.commandName !== 'syncguard') return;
  if (!i.guild) return i.reply({ content: '❌ Use this in a server.', flags: EPH });
  if (!i.memberPermissions?.has(P.ManageGuild)) return i.reply({ content: '❌ You need **Manage Server**.', flags: EPH });
  const guild = i.guild, sub = i.options.getSubcommand(), s = store(guild.id);
  const quiet = content => ({ content, flags: EPH, allowedMentions: { parse: [] } });

  if (sub === 'list') {
    if (!s.targets.length) return i.reply(quiet('Nothing is watched yet. Use `/syncguard add`.'));
    const lines = s.targets.map(id => {
      const t = guild.channels.cache.get(id);
      if (!t) return `• ~~${id}~~ (deleted)`;
      const kids = expand(guild, id);
      const { skip } = skipIds(guild);
      const drift = t.type === ChannelType.GuildCategory ? kids.filter(c => !same(snap(c, skip), snap(t, skip)) && !hooks.isManaged?.(guild.id, c.id)).length
        : (t.parent && !same(snap(t, skip), snap(t.parent, skip)) ? 1 : 0);
      return `• <#${id}> ${t.type === ChannelType.GuildCategory ? `(category, ${kids.length} channels)` : '(channel)'} ${drift ? `⚠️ ${drift} out of sync` : '✅ in sync'}`;
    });
    return i.reply(quiet(lines.join('\n').slice(0, 1900)));
  }

  await i.deferReply({ flags: EPH });
  if (sub === 'now') {
    if (!s.targets.length) return i.editReply(quiet('Nothing is watched yet. Use `/syncguard add`.'));
    const t = await queue(guild.id, () => syncAll(guild));
    return i.editReply(quiet(`🔁 Checked ${t.ok + t.fixed + t.failed} channel(s): **${t.fixed}** re-synced, ${t.ok} already fine${t.failed ? `, ⚠️ ${t.failed} couldn't be synced (see the staff channel)` : ''}.`));
  }

  const ch = i.options.getChannel('target');
  if (sub === 'add') {
    if (hooks.isManaged?.(guild.id, ch.id)) return i.editReply(quiet('❌ That one belongs to the jail and is managed by it.'));
    if (ch.type !== ChannelType.GuildCategory && !ch.parentId) return i.editReply(quiet('❌ That channel isn\'t in a category, so there is nothing to sync it to.'));
    if (!s.targets.includes(ch.id)) { s.targets.push(ch.id); await save(guild.id); }
    const t = await queue(guild.id, async () => { const out = { ok: 0, fixed: 0, skip: 0, failed: 0 }; for (const c of expand(guild, ch.id)) { const r = await trySync(c, { announce: false }); out[r]++; if (r === 'fixed') await pause(350); } return out; });
    return i.editReply(quiet(`👀 Now watching <#${ch.id}>${ch.type === ChannelType.GuildCategory ? ' and everything in it' : ''}. Checked it just now: **${t.fixed}** channel(s) re-synced, ${t.ok} already in sync${t.failed ? `, ⚠️ ${t.failed} couldn't be synced` : ''}. From now on, anything that drifts is put back automatically.`));
  }
  if (sub === 'remove') {
    if (!s.targets.includes(ch.id)) return i.editReply(quiet('That isn\'t being watched.'));
    s.targets = s.targets.filter(id => id !== ch.id);
    await save(guild.id);
    return i.editReply(quiet(`✅ Stopped watching <#${ch.id}>. Its channels keep whatever permissions they have now.`));
  }
}

function init(c, dbGetter, extraHooks = {}) {
  client = c; getDb = dbGetter; hooks = extraHooks;
  client.on('interactionCreate', i => handle(i).catch(async err => {
    console.error('[permguard] interaction:', err);
    const m = { content: '❌ Something went wrong. Check the logs.', flags: EPH };
    await (i.deferred || i.replied ? i.followUp(m) : i.reply(m)).catch(() => {});
  }));
  client.on('channelCreate', ch => react(ch));
  client.on('channelUpdate', (oldCh, newCh) => { if (overwritesChanged(oldCh, newCh)) react(newCh); });

  const sweep = async () => {
    for (const [gid, s] of data) {
      const guild = client.guilds.cache.get(gid);
      if (!guild || !s.targets.length) continue;
      await queue(gid, async () => {
        const t = await syncAll(guild);
        if (t.fixed) await log(guild, `🔁 **Sync Guard:** re-synced ${t.fixed} channel(s) that had drifted.`);
      }).catch(err => console.error('[permguard] sweep:', err.message));
    }
  };
  client.once('clientReady', () => { setTimeout(sweep, 30000); setInterval(sweep, SWEEP_MS); });
}

module.exports = { commands, init, load, _test: { store, syncChannel, syncAll, expand, react, handle } };
