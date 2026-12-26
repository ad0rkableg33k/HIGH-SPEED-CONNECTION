// Text commands, for when slash commands are misbehaving.
// "@bot help" always works. "!help" also needs the Message Content intent.
const { PermissionFlagsBits } = require('discord.js');
const textslash = require('./textslash');

const HELP = [
  '**Text commands.** Use `!` or @mention me. Every slash command works by name: `help`, `agehelp`, `sticky list`, `pool total`.',
  'Options go in order, or by name (`time:2h`). Send a command with nothing after it to see what it needs.',
  '**Extras** (Manage Server): `ping` · `fix` · `permcheck` · `jail setup @StaffRole` · `jail reset confirm` · `jail delete confirm`',
  '**Slash commands missing?** This bot is labeled 18+. Use them in age-restricted channels, or the owner can mark the whole server 18+ (members under 18 lose access).',
].join('\n');

function init(client, { jail, fix, permcheck, commands }) {
  // Shows in the VM log whether a slash command or button reaches this copy of the bot at all.
  client.on('interactionCreate', i => console.log(`[interaction] ${i.guild?.name || 'DM'}: ${i.commandName || i.customId}`));

  // Straight off the gateway, before discord.js touches it.
  client.on('raw', p => {
    if (p.t === 'INTERACTION_CREATE') console.log(`[raw] interaction from server ${p.d.guild_id}: ${p.d.data?.name || p.d.data?.custom_id}`);
  });

  client.on('messageCreate', async msg => {
    if (!msg.guild || msg.author.bot) return;
    const match = msg.content.match(new RegExp(`^(?:!|<@!?${client.user.id}>)\\s*([a-z][a-z-]*)(?![a-z-])\\s*(.*)$`, 'is'));
    if (!match) return;
    const command = match[1].toLowerCase();
    const isExtra = ['ping', 'fix', 'permcheck'].includes(command)
      || (command === 'jail' && /^(setup|reset|delete)\b/i.test(match[2].trim()));
    if (!isExtra && !commands.some(c => c.name === command)) return;
    console.log(`[text] ${msg.guild.name}: ${command} ${match[2]}`);
    const [action = '', ...rest] = match[2].trim().split(/\s+/);
    // The leading "-" line pushes the reply down, away from the quoted message.
    const say = async text => {
      // Split long replies on line breaks, to stay under Discord's 2000 character limit.
      const parts = [''];
      for (const line of text.split('\n')) {
        if (parts.at(-1) && parts.at(-1).length + line.length > 1900) parts.push('');
        parts[parts.length - 1] += (parts.at(-1) ? '\n' : '') + line.slice(0, 1900);
      }
      for (const part of parts) {
        const content = `-\n${part}`;
        await msg.reply({ content, allowedMentions: { parse: [], repliedUser: false } })
          .catch(() => msg.author.send(content).catch(() => {}));
      }
    };
    try {
      const member = msg.member || await msg.guild.members.fetch(msg.author.id);
      if (!isExtra) {
        await textslash.run(client, commands, msg, member, command, match[2]);
        if (command === 'help') await say(HELP);
        return;
      }
      if (!member.permissions.has(PermissionFlagsBits.ManageGuild)) return;
      if (command === 'ping') return await say('Pong. I can hear you.');
      if (command === 'permcheck') return await say(await permcheck(msg.guild));
      if (command === 'fix') return await say(`✅ ${await fix(msg.guild.id)}`);
      if (command === 'jail') {
        const what = action.toLowerCase();
        if (what === 'setup') {
          const roles = [...match[2].matchAll(/<@&(\d+)>/g)].map(m => m[1]);
          return await say(await jail.setup(msg.guild, roles));
        }
        if (what === 'reset' || what === 'delete') {
          if (rest[0]?.toLowerCase() !== 'confirm') return await say(`This releases everyone and deletes the jail. Send \`jail ${what} confirm\` to do it.`);
          const result = what === 'reset' ? await jail.reset(msg.guild) : await jail.destroy(msg.guild);
          return await say(result); // falls back to a DM if the channel was just deleted
        }
      }
    } catch (err) {
      console.error('[prefix]', err);
      await say(`❌ ${err.message}`);
    }
  });
}

module.exports = { init };
