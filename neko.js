// neko.js — /neko, /nekos and /nekohelp
const { SlashCommandBuilder, EmbedBuilder, MessageFlags, AttachmentBuilder } = require('discord.js');

const COLOR = 0x8a2be2;
const EPHEMERAL = MessageFlags.Ephemeral;
// nekos.moe API docs: https://docs.nekos.moe/  (5 requests / 10s, wants a User-Agent)
const NEKOS_MOE_UA = 'HighSpeedConnectionBot (github.com/ad0rkableg33k/HIGH-SPEED-CONNECTION)';

// Anything tagged with these is never shown, and these can't be searched for.
const BLOCKED_TAG_RE = /\b(loli\w*|shota\w*|child\w*|kids?|underage|minors?|toddlers?|babys?|infants?|pre-?teens?|jailbait|little[ _-]?(girl|boy))\b/i;
// Same rule for child-coded descriptors and child-looking characters.
const BLOCKED_EXTRA_RE = /(school[ _-]?(uniform|girl|boy|swimsuit)|serafuku|randoseru|chibi|flat[ _-]?chest|buruma|flandre|remilia|hibiki \(kantai)/i;
const isBlockedTag = (t) => BLOCKED_TAG_RE.test(String(t)) || BLOCKED_EXTRA_RE.test(String(t));

const cooldown = new Map(); // userId -> last /nekos use (ms)

const nekoCmd = new SlashCommandBuilder().setName('neko').setDescription('Get a random neko picture');
const nekosCmd = new SlashCommandBuilder().setName('nekos').setDescription('Random NSFW neko pic (age-restricted channels only)')
  .addStringOption(o => o.setName('tags').setDescription('Optional tags to narrow results, comma separated (e.g. blue hair, maid)').setRequired(false));
if (typeof nekosCmd.setNSFW === 'function') nekosCmd.setNSFW(true); // Discord-side age restriction
const helpCmd = new SlashCommandBuilder().setName('nekohelp').setDescription('How to use the neko commands');

// Sent as separate messages because Discord caps each one at 2000 characters.
const HELP_PARTS = [
`> # **Nekos.Best/Moe**
> */neko works anywhere*
> */nekos only works in NSFW channels*
> #♡・ɴꜱꜰᴡ・ᴀɴɪᴍᴇ・ʙᴏᴛ

> ## **:cat: Neko Commands**
> **\`/neko\`**
> -# **Posts a random neko pic.**
> -# *SFW, works in any channel.*
> 
> **\`/nekos\`** :underage:
> -# **Posts a random NSFW neko pic.**
> -# *Only works in age-restricted channels.*

> ## **Narrow it down with tags**
> **Add \`tags\` to \`/nekos\` to filter the results.**
> -# Separate tags with commas, *up to 5*.
> 
> \`/nekos tags:\` \`blue hair\`
> \`/nekos tags:\` \`maid\`, \`thighhighs\`

> ## **Good to know**
> • Tags come from ***nekos.moe***, so they need to match theirs. 
> -# *If you get \`Nothing found\`, try fewer or different tags.*
> • Each tag narrows the pool, so stacking a lot of them can return nothing.
> • 4 second cooldown per person. 
> -# *If you get \`slow down\`, wait a moment and try again.*
> • Some tags are blocked and can't be searched or shown.
> • Don't see the commands? 
> -# Restart Discord with \`Ctrl\` + \`Shift\` + \`R\`.`,
`> # **Common Tag Categories**
> 
> **Subject & Count**: \`1 girl\`, \`solo\`, \`multiple girls\`, \`2 girls\`, \`cat girl\`, \`kemonomimi\`

> **Ears & Tails**: \`animal ears\`, \`cat ears\`, \`cat tail\`, \`tail\`, \`striped tail\`, \`wolf ears\`, \`fox ears\`, \`bell\`

> **Hair & Eyes**: \`long hair\`, \`short hair\`, \`white hair\`, \`black hair\`, \`pink hair\`, \`blonde hair\`, \`blue eyes\`, \`brown eyes\`, \`heterochromia\`

> **Expressions & Poses**: \`smile\`, \`happy\`, \`blush\`, \`open mouth\`, \`fang\`, \`:d\`, \`>:o\`, \`looking at viewer\`, \`from side\`, \`hand on another's hip\`, \`kneepits\`

> **Outfits & Accessories**: \`maid\`, \`kimono\`, \`brown kimono\`, \`swimsuit\`, \`bikini\`, \`black bikini\`, \`red bikini\`, \`hooded capelet\`, \`bow\`, \`red bow\`, \`ribbon\`, \`mismatched legwear\`, \`thighhighs\`

> **Setting & Lighting**: \`indoors\`, \`outdoors\`, \`summer\`, \`blue background\`, \`simple background\`, \`heart\`, \`paw print\`

> **NSFW**: \`insert whatever nsfw category\`

> *Art credits are shown in each post.*
> *Images are from **nekos.best** and **nekos.moe.***
> 
> **Want more?** \`/waifu\` has more sources (including NSFW gifs in age-restricted channels). \`/waifuhelp\` lists them.
> 
> Use \`/nekohelp\` anytime to get this message`,
];

function isAgeRestrictedChannel(ch) {
  if (!ch) return false;
  if (typeof ch.isThread === 'function' && ch.isThread()) return !!ch.parent?.nsfw;
  return ch.nsfw === true;
}

async function moeFetch(apiPath, options = {}) {
  const res = await fetch(`https://nekos.moe/api/v1${apiPath}`, {
    ...options,
    headers: { 'User-Agent': NEKOS_MOE_UA, ...(options.headers || {}) },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 429) { const e = new Error('nekos.moe rate limited us'); e.rateLimited = true; throw e; }
  if (!res.ok) throw new Error(`nekos.moe returned ${res.status}`);
  return res.json();
}

// Why this exists: hotlinking nekos.moe made Discord's image proxy fetch it, and when that fetch failed (slow, rate limited,
// or the file type didn't match the URL) the picture showed up for a second and then vanished. So we download the image
// ourselves and upload it as an attachment. Discord then hosts the file and it can't disappear.
const MAX_UPLOAD = 8 * 1024 * 1024; // safe for every server, even without boosts
const EXT_BY_TYPE = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
async function downloadImage(id) {
  for (const url of [`https://nekos.moe/image/${id}.jpg`, `https://nekos.moe/image/${id}`]) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': NEKOS_MOE_UA }, signal: AbortSignal.timeout(10000) });
      const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!res.ok || !type.startsWith('image/')) continue;
      if (Number(res.headers.get('content-length') || 0) > MAX_UPLOAD) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length || buf.length > MAX_UPLOAD) continue;
      return { buf, name: `nekos-${id}.${EXT_BY_TYPE[type] || 'jpg'}` };
    } catch (err) { console.error(`[nekos] download failed (${url}): ${err.message}`); }
  }
  return null;
}

function pickSafe(images) {
  const ok = (images || []).filter(img => img?.id && !(img.tags || []).some(isBlockedTag));
  return ok.length ? ok[Math.floor(Math.random() * ok.length)] : null;
}

async function randomNsfw(tags) {
  if (!tags.length) return pickSafe((await moeFetch('/random/image?nsfw=true&count=10')).images);
  // Tag search has no "random" mode, so grab a random page of 50 from the first 300 results.
  const search = (skip) => moeFetch('/images/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nsfw: true, tags, sort: 'newest', skip, limit: 50 }),
  });
  return pickSafe((await search(Math.floor(Math.random() * 6) * 50)).images)
      || pickSafe((await search(0)).images); // random page was empty, fall back to the first
}

async function handleNeko(interaction) {
  await interaction.deferReply();
  try {
    const res = await fetch('https://nekos.best/api/v2/neko', { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`nekos.best returned ${res.status}`);
    const r = (await res.json()).results?.[0];
    if (!r) throw new Error('no results');
    const embed = new EmbedBuilder().setColor(COLOR)
      .setTitle("Here's a picture of a neko")
      .setDescription(`**Artist:** [${r.artist_name}](${r.artist_href})\n**Source:** ${r.source_url}`)
      .setImage(r.url)
      .setFooter({ text: 'Powered by nekos.best' });
    return interaction.editReply({ embeds: [embed] });
  } catch (err) {
    console.error('[neko] error:', err.message);
    return interaction.editReply('The cats escaped. Try again.');
  }
}

async function handleNekos(interaction) {
  if (!interaction.inGuild() || !isAgeRestrictedChannel(interaction.channel))
    return interaction.reply({ content: '🔞 This command only works in age-restricted channels.', flags: EPHEMERAL });
  if (Date.now() - (cooldown.get(interaction.user.id) || 0) < 4000)
    return interaction.reply({ content: '⏳ Slow down a little.', flags: EPHEMERAL });
  cooldown.set(interaction.user.id, Date.now());

  const raw = interaction.options.getString('tags') || '';
  const tags = [...new Set(raw.split(',').map(t => t.trim().toLowerCase().slice(0, 50)).filter(Boolean))].slice(0, 5);
  if (tags.some(isBlockedTag)) return interaction.reply({ content: "❌ That tag isn't allowed.", flags: EPHEMERAL });

  await interaction.deferReply();
  try {
    const img = await randomNsfw(tags);
    if (!img) return interaction.editReply(tags.length ? `😿 Nothing found for **${tags.join(', ')}**. Try fewer or different tags.` : '😿 Nothing came back. Try again.');
    const embed = new EmbedBuilder().setColor(COLOR)
      .setTitle('🔞 Random nekos.moe pic')
      .setURL(`https://nekos.moe/post/${img.id}`)
      .setFooter({ text: 'Powered by nekos.moe' });
    const file = await downloadImage(img.id);
    if (file) embed.setImage(`attachment://${file.name}`);
    else embed.setImage(`https://nekos.moe/image/${img.id}.jpg`); // couldn't download it: fall back to the old hotlink
    const shown = (img.tags || []).slice(0, 12).join(', ');
    const desc = [img.artist ? `**Artist:** ${img.artist}` : null, shown ? `**Tags:** ${shown}` : null].filter(Boolean).join('\n');
    if (desc) embed.setDescription(desc.slice(0, 1000));
    return interaction.editReply({ embeds: [embed], ...(file ? { files: [new AttachmentBuilder(file.buf, { name: file.name })] } : {}) });
  } catch (err) {
    console.error('[nekos] error:', err.message);
    return interaction.editReply(err.rateLimited ? '⏳ nekos.moe is rate limiting us. Try again in a few seconds.' : 'The cats escaped. Try again.');
  }
}

async function handleHelp(interaction) {
  await interaction.reply({ content: HELP_PARTS[0], allowedMentions: { parse: [] } });
  for (const part of HELP_PARTS.slice(1)) await interaction.followUp({ content: part, allowedMentions: { parse: [] } });
}

const handlers = { neko: handleNeko, nekos: handleNekos, nekohelp: handleHelp };

function init(client) {
  client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    const run = handlers[interaction.commandName];
    if (!run) return;
    try { await run(interaction); }
    catch (err) { console.error(`[${interaction.commandName}] error:`, err.message); }
  });
}

module.exports = { commands: [nekoCmd, nekosCmd, helpCmd], init, HELP_PARTS };
