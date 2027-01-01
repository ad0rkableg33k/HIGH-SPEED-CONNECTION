// setupmenu.js — new-user friendly /setup: one button per feature, each with a plain-English guide
const {
  EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');

// key, button label, emoji, dashboard path (if it has a page), existing menu to open (if any)
const ROWS = [
  ['help', 'cmds'],
  ['camera', 'vcpw', 'jail', 'cage'],
  ['logs', 'sync', 'sticky', 'purge'],
  ['temproles', 'rolebtn', 'index', 'pool'],
];

const GUIDES = {
  help: { label: 'Help', emoji: '❓', title: 'New here? Start here', text: [
    '1. Press **Back** and pick the one feature you want first.',
    '2. Follow its numbered steps. Type commands in any channel you can use.',
    '3. Slash commands missing? Press **Ctrl+R** to restart Discord.',
    '4. Bot not doing something? Run `/permcheck` to see which permissions are missing.',
    'You need **Manage Server** for most setup. This bot is labeled 18+, so slash commands only work in age-restricted channels unless the server is marked 18+.',
  ] },
  camera: { label: 'Camera Policy', emoji: '📷', dash: '/camera', open: 'camerawizard', title: 'Camera Policy', about: 'Asks people to turn their camera on in the voice channels you choose.', text: [
    '1. Press **Set up here** (or run `/camera-setup`) and follow the steps.',
    '2. Add exempt roles any time: `/camera-exempt-role add`',
    '3. Check your settings: `/camera-status`',
  ] },
  vcpw: { label: 'VC Passwords', emoji: '🔐', dash: '/vc-password', open: 'vcpassword', title: 'VC Passwords', about: 'Password-locks a regular voice channel.', text: [
    '1. Press **Set up here** and choose who can set passwords.',
    '2. Join a voice channel, then run `/vc-password set`',
    '3. Post the Enter Password button with `/vc-password panel`',
  ] },
  jail: { label: 'Jail', emoji: '⛓️', dash: '/jail', title: 'Jail', about: 'Moves a member into a private jail until staff release them.', text: [
    '1. Run `/jail-setup`',
    '2. Pick your staff role(s), choose **Jail** (or both), then press **Build**.',
    '3. Use `/jail` to jail someone and `/unjail` to release them.',
  ] },
  cage: { label: 'Cage Match', emoji: '🥊', dash: '/jail', title: 'Cage Match', about: 'Puts 2 to 4 members in a cage to settle it.', text: [
    '1. Run `/jail-setup`',
    '2. Pick your staff role(s), choose **Cage Match** (or both), then press **Build**.',
    '3. Start one with `/cagematch` and pick the fighters.',
  ] },
  logs: { label: 'Server Logs', emoji: '📜', title: 'Server Logs', about: 'Records joins, leaves, bans, edits, deletes and more.', text: [
    '1. Run `/logs setup` (leave the channel empty to create a private #server-logs).',
    '2. Send a test: `/logs test`',
    '3. Optional: `/logs route` sends one kind of log elsewhere, `/logs ignore` skips a channel.',
    'Showing what messages said needs **Message Content Intent**.',
  ] },
  sync: { label: 'Sync Guard', emoji: '🛡️', title: 'Sync Guard', about: 'Keeps channel permissions matched to their category.', text: [
    '1. Set your category permissions the way you want them.',
    '2. Run `/syncguard add` and pick the category.',
    '3. Check it with `/syncguard list`',
  ] },
  sticky: { label: 'Sticky Notes', emoji: '📌', dash: '/sticky', open: 'sticky', title: 'Sticky Notes', about: 'Keeps a message at the bottom of a channel.', text: [
    '1. Go to the channel.',
    '2. Run `/sticky set` and type your message.',
    '3. Manage with `/sticky edit`, `/sticky remove`, `/sticky list`',
  ] },
  purge: { label: 'Auto Purge', emoji: '🧹', title: 'Timed Auto Purges', about: 'Deletes messages for you. There is no undo, so try a test channel first.', text: [
    '**Pick one schedule per channel:**',
    '• `/autopurge timer delay:10m` deletes each message 10 minutes after posting',
    '• `/autopurge every interval:6h` or `/autopurge daily time:03:00`',
    '**Optional:** `/autopurge filters` to keep roles, or match words (`contains` / `not_contains`, comma separated). Pins are kept by default.',
    '**Manage:** `/autopurge list` and `/autopurge off`',
  ] },
  temproles: { label: 'Temp Roles', emoji: '🎭', dash: '/temproles', open: 'temproles', title: 'Temp Roles', about: 'Gives a role while someone is in voice, or for a set time.', text: [
    '1. Move the bot role **above** the roles it will hand out.',
    '2. Press **Set up here**.',
    '3. For voice roles, choose **VC Role Config**.',
  ] },
  rolebtn: { label: 'Role Buttons', emoji: '🔘', dash: '/temproles', open: 'temproles', title: 'Role Buttons', about: 'A button members click to get (or swap) roles.', text: [
    '1. Move the bot role **above** the roles it will hand out.',
    '2. Press **Set up here**, then **Add Role Button**.',
    '3. Press **Post Button** to place it in a channel.',
  ] },
  index: { label: 'Channel Index', emoji: '#️⃣', dash: '/channel-index', title: 'Channel Index', about: 'Posts a clickable list of your channels.', text: [
    '1. Open the dashboard to hide channels and write descriptions.',
    '2. Run `/channel-index` where you want the list.',
    '3. Need the raw list? `/export-channels`',
  ] },
  pool: { label: 'Donation Pool', emoji: '💝', title: 'Community Donation Pool', about: 'A live tracker of money in and out. It only records; it does not take payments.', text: [
    '1. Go to the channel and run `/pool setup`',
    '2. Set a goal: `/pool goal`',
    '3. Log money with `/pool add` and `/pool spend`',
  ] },
};

const button = (id, label, emoji, style = ButtonStyle.Secondary) =>
  new ButtonBuilder().setCustomId(id).setLabel(label).setEmoji(emoji).setStyle(style);
const linkButton = (url, label) => new ButtonBuilder().setURL(url).setLabel(label).setEmoji('🌐').setStyle(ButtonStyle.Link);
const back = () => button('setup:main', 'Back', '⬅️');

function mainMenu(dashboardUrl) {
  const embed = new EmbedBuilder().setColor(0x8a2be2).setTitle('⚙️ What do you want to set up?')
    .setDescription('Press a button for easy steps. You can do everything in Discord, or use the dashboard.\n\nNever done this? Press **Help**.');
  const rows = ROWS.map((keys, i) => {
    const buttons = keys.map(k => (k === 'cmds'
      ? button('setup:cmds:0', 'Command List', '📋', ButtonStyle.Primary)
      : button(`setup:guide:${k}`, GUIDES[k].label, GUIDES[k].emoji, k === 'help' ? ButtonStyle.Success : ButtonStyle.Secondary)));
    if (i === 0) buttons.unshift(linkButton(dashboardUrl, 'Dashboard'));
    return new ActionRowBuilder().addComponents(buttons);
  });
  return { embeds: [embed], components: rows };
}

function guide(key, dashboardUrl, guildId) {
  const g = GUIDES[key];
  const embed = new EmbedBuilder().setColor(0x8a2be2).setTitle(`${g.emoji} ${g.title}`)
    .setDescription([g.about && `${g.about}\n`, ...g.text].filter(Boolean).join('\n'));
  const buttons = [];
  if (g.open) buttons.push(button(`setup:open:${g.open}`, 'Set up here', '🛠️', ButtonStyle.Success));
  if (g.dash) buttons.push(linkButton(`${dashboardUrl.replace(/\/$/, '')}${g.dash}?guild=${guildId}`, 'Open dashboard'));
  buttons.push(back());
  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(buttons)] };
}

// Built from the registered commands, so it never goes out of date.
function commandPages(commands) {
  const lines = commands.filter(c => !c.type || c.type === 1).map(c => {
    const subs = (c.options || []).filter(o => o.type === 1 || o.type === 2).map(o => o.name);
    return `**/${c.name}**${subs.length ? ` \`${subs.join(' · ')}\`` : ''}\n${c.description}`;
  });
  const pages = [''];
  for (const line of lines) {
    if (pages[pages.length - 1].length + line.length > 3500) pages.push('');
    pages[pages.length - 1] += `${line}\n`;
  }
  return pages;
}

function commandList(commands, page) {
  const pages = commandPages(commands);
  const n = Math.min(Math.max(page, 0), pages.length - 1);
  const embed = new EmbedBuilder().setColor(0x8a2be2).setTitle(`📋 Command List (${n + 1}/${pages.length})`).setDescription(pages[n] || 'No commands.');
  const nav = [back()];
  if (n > 0) nav.push(button(`setup:cmds:${n - 1}`, 'Previous', '◀️'));
  if (n < pages.length - 1) nav.push(button(`setup:cmds:${n + 1}`, 'Next', '▶️'));
  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(nav)] };
}

module.exports = { mainMenu, guide, commandList, GUIDES };
