// Runs the existing slash command handlers from a text message.
// It builds a stand-in "interaction" and hands it to the same listeners.
const { PermissionFlagsBits, MessageFlags } = require('discord.js');

const TYPE = { SUB: 1, STRING: 3, INTEGER: 4, BOOLEAN: 5, USER: 6, CHANNEL: 7, ROLE: 8, NUMBER: 10 };
const MENTION = { [TYPE.USER]: /<@!?(\d{17,20})>|\b(\d{17,20})\b/, [TYPE.CHANNEL]: /<#(\d{17,20})>/, [TYPE.ROLE]: /<@&(\d{17,20})>/ };
const HINT = { [TYPE.USER]: '@user', [TYPE.CHANNEL]: '#channel', [TYPE.ROLE]: '@role', [TYPE.BOOLEAN]: 'yes/no' };
// These are all menus or pop-ups, which only exist for real slash commands.
const UNAVAILABLE = {
  setup: 'Use the dashboard for that menu.',
  'camera-setup': 'Use **Camera Setup (guided)** on the dashboard.',
  'jail-setup': 'Use `jail setup @StaffRole`, or the Jail page on the dashboard.',
  'vc-password set': 'Setting a password needs a pop-up, so it only works as a slash command.',
};

function usage(cmd, sub) {
  const def = sub || cmd;
  const parts = (def.options || []).filter(o => o.type !== TYPE.SUB).map(o => {
    const what = o.choices ? o.choices.map(c => c.value).join('|') : HINT[o.type] || o.name;
    return o.required ? `<${what}>` : `[${o.name}:${what}]`;
  });
  return `\`${[cmd.name, sub?.name, ...parts].filter(Boolean).join(' ')}\``;
}

// Options can be given by name (time:2h) or just in order.
async function parse(cmd, text, guild, client) {
  let rest = text.trim(), sub = null;
  const subs = (cmd.options || []).filter(o => o.type === TYPE.SUB);
  if (subs.length) {
    const word = rest.split(/\s+/)[0].toLowerCase();
    sub = subs.find(s => s.name === word);
    if (!sub) return { error: `Pick one:\n${subs.map(s => usage(cmd, s)).join('\n')}` };
    rest = rest.slice(word.length).trim();
  }
  const options = (sub || cmd).options || [];
  const fail = why => ({ error: `${why}\nUsage: ${usage(cmd, sub)}` });
  const raw = {};

  if (options.length) {
    const names = new RegExp(`(?:^|\\s)(${options.map(o => o.name).join('|')}):`, 'gi');
    const marks = [...rest.matchAll(names)];
    if (marks.length) {
      marks.forEach((m, n) => { raw[m[1].toLowerCase()] = rest.slice(m.index + m[0].length, marks[n + 1]?.index).trim(); });
      rest = rest.slice(0, marks[0].index).trim();
    }
  }
  const take = m => { raw[m.name] = m.value; rest = `${rest.slice(0, m.index)}${rest.slice(m.index + m.length)}`.trim(); };
  for (const o of options) {
    if (raw[o.name] !== undefined) continue;
    const pattern = MENTION[o.type]
      || (o.type === TYPE.INTEGER || o.type === TYPE.NUMBER ? /(?<!\S)\$?(\d+(?:\.\d+)?)(?!\S)/ : null)
      || (o.type === TYPE.BOOLEAN ? /(?<!\S)(yes|no|true|false)(?!\S)/i : null);
    const m = pattern && rest.match(pattern);
    if (m) take({ name: o.name, value: m[1] || m[2], index: m.index, length: m[0].length });
  }
  // Text options: fixed choices take one word, the first free-text one takes everything left.
  for (const o of options.filter(x => x.type === TYPE.STRING)) {
    if (raw[o.name] !== undefined || !rest) continue;
    if (o.choices) {
      // Longest first, so two-word choices like "Cash App" match.
      const words = o.choices.flatMap(c => [c.value, c.name]).map(String).sort((x, y) => y.length - x.length);
      const word = words.find(w => `${rest.toLowerCase()} `.startsWith(`${w.toLowerCase()} `));
      if (word) take({ name: o.name, value: rest.slice(0, word.length), index: 0, length: word.length });
    } else { raw[o.name] = rest; rest = ''; }
  }
  if (rest) return fail(`Not sure what to do with "${rest.slice(0, 80)}".`);

  const values = {};
  for (const o of options) {
    let v = raw[o.name];
    if (v === undefined || v === '') { if (o.required) return fail(`Missing **${o.name}**.`); continue; }
    if (o.choices) {
      const c = o.choices.find(x => [x.value, x.name].some(y => String(y).toLowerCase() === v.toLowerCase()));
      if (!c) return fail(`**${o.name}** can't be "${v}".`);
      v = c.value;
    }
    const id = String(v).match(/\d{17,20}/)?.[0];
    if (o.type === TYPE.USER) v = id && await client.users.fetch(id).catch(() => null);
    else if (o.type === TYPE.ROLE) v = guild.roles.cache.get(id);
    else if (o.type === TYPE.CHANNEL) {
      v = guild.channels.cache.get(id);
      if (v && o.channel_types && !o.channel_types.includes(v.type)) v = null;
    } else if (o.type === TYPE.BOOLEAN) v = /^(y|t)/i.test(v);
    else if (o.type === TYPE.INTEGER || o.type === TYPE.NUMBER) {
      v = Number(String(v).replace('$', ''));
      if (!Number.isFinite(v) || (o.type === TYPE.INTEGER && !Number.isInteger(v))) v = null;
      else if ((o.min_value !== undefined && v < o.min_value) || (o.max_value !== undefined && v > o.max_value)) return fail(`**${o.name}** is out of range.`);
    } else if ((o.max_length && v.length > o.max_length)) return fail(`**${o.name}** is too long.`);
    if (v === null || v === undefined) return fail(`I couldn't read **${o.name}**.`);
    values[o.name] = v;
  }
  return { sub: sub?.name || null, values };
}

function standIn(msg, member, extra) {
  let privately = false, first = null;
  const isPrivate = p => !!(p?.ephemeral || (Number(p?.flags?.bitfield ?? p?.flags ?? 0) & MessageFlags.Ephemeral));
  const shape = (payload, hidden) => {
    const p = typeof payload === 'string' ? { content: payload } : { ...payload };
    delete p.flags; delete p.ephemeral;
    if (hidden && p.components?.length) { p.components = []; p.content = `${p.content || ''}\n*(Its buttons and menus only work as a slash command or on the dashboard.)*`; }
    p.content = `-${p.content ? `\n${p.content}` : ''}`.slice(0, 2000);
    p.allowedMentions = { ...(p.allowedMentions || { parse: [] }), repliedUser: false };
    return p;
  };
  const send = async (payload, hidden = privately || isPrivate(payload)) => {
    const p = shape(payload, hidden);
    if (!hidden) return msg.channel.send({ ...p, reply: { messageReference: msg.id, failIfNotExists: false } });
    try {
      const sent = await msg.author.send(p);
      await msg.react('📬').catch(() => {});
      return sent;
    } catch {
      return msg.channel.send({ content: '-\nThat reply is private. Open your DMs and try again.', reply: { messageReference: msg.id, failIfNotExists: false } });
    }
  };
  const i = {
    guild: msg.guild, guildId: msg.guild.id, channel: msg.channel, channelId: msg.channel.id,
    user: msg.author, member, memberPermissions: member.permissionsIn(msg.channel), client: msg.client,
    createdTimestamp: msg.createdTimestamp, deferred: false, replied: false,
    inGuild: () => true, isFromMessage: () => false,
    isChatInputCommand: () => false, isButton: () => false, isAutocomplete: () => false, isModalSubmit: () => false,
    isStringSelectMenu: () => false, isRoleSelectMenu: () => false, isChannelSelectMenu: () => false,
    async reply(p) { i.replied = true; first = await send(p); return first; },
    async deferReply(p) { i.deferred = true; privately = isPrivate(p); await msg.channel.sendTyping().catch(() => {}); },
    async editReply(p) {
      i.replied = true;
      if (!first) { first = await send(p); return first; }
      return first.edit(shape(p, privately || !first.guildId));
    },
    async followUp(p) { return send(p, privately || isPrivate(p)); },
    async update(p) { return i.editReply(p); },
    async showModal() { await i.reply('❌ That needs a pop-up, so it only works as a slash command.'); },
    ...extra,
  };
  return i;
}

// Returns false if `name` isn't a slash command.
async function run(client, commands, msg, member, name, text) {
  const cmd = commands.find(c => c.name === name);
  if (!cmd) return false;
  const say = content => msg.reply({ content: `-\n${content}`.slice(0, 2000), allowedMentions: { parse: [], repliedUser: false } });

  // The checks Discord would normally do before a slash command ever reaches me.
  const perms = member.permissionsIn(msg.channel);
  if (!perms.has(PermissionFlagsBits.UseApplicationCommands)) return true;
  if (cmd.default_member_permissions && !perms.has(BigInt(cmd.default_member_permissions))) {
    await say('❌ You don\'t have permission for that one.');
    return true;
  }
  const blocked = UNAVAILABLE[name] || UNAVAILABLE[`${name} ${text.trim().split(/\s+/)[0].toLowerCase()}`];
  if (blocked) { await say(blocked); return true; }

  // purge asks for a button press. By text, the word "confirm" stands in for it.
  let confirmed = false;
  if (name === 'purge') {
    confirmed = /(^|\s)confirm\s*$/i.test(text);
    text = text.replace(/(^|\s)confirm\s*$/i, '');
  }
  const parsed = await parse(cmd, text, msg.guild, client);
  if (parsed.error) { await say(parsed.error); return true; }

  if (name === 'purge') {
    const { amount, user } = parsed.values;
    if (!confirmed) { await say(`This deletes up to ${amount} messages. Send \`purge ${amount}${user ? ` <@${user.id}>` : ''} confirm\` to do it.`); return true; }
    await msg.delete().catch(() => {});
    client.emit('interactionCreate', standIn(msg, member, {
      customId: `purge:confirm:${amount}:${user?.id || 'all'}`, isButton: () => true,
    }));
    return true;
  }

  const get = option => parsed.values[option] ?? null;
  client.emit('interactionCreate', standIn(msg, member, {
    commandName: name, isChatInputCommand: () => true,
    options: {
      getSubcommand: () => parsed.sub,
      getString: get, getInteger: get, getNumber: get, getBoolean: get, getUser: get, getRole: get, getChannel: get,
    },
  }));
  return true;
}

module.exports = { run, parse, usage };
