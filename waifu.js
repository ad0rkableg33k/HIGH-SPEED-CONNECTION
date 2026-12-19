// waifu.js — /waifu and /waifuhelp (Node.js port of waifu-get.py)
const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');

const COLOR = 0x8a2be2;
const EPHEMERAL = MessageFlags.Ephemeral;

// Keep your existing safety filters aligned with neko.js
const BLOCKED_TAG_RE = /\b(loli\w*|shota\w*|child\w*|kids?|underage|minors?|toddlers?|babys?|infants?|pre-?teens?|jailbait|little[ _-]?(girl|boy))\b/i;
const BLOCKED_EXTRA_RE = /(school[ _-]?(uniform|girl|boy|swimsuit)|serafuku|randoseru|chibi|flat[ _-]?chest|buruma|flandre|remilia|hibiki \(kantai)/i;
const isBlockedTag = (t) => BLOCKED_TAG_RE.test(String(t)) || BLOCKED_EXTRA_RE.test(String(t));

const WAIFU_IM_NSFW_TAGS = new Set(['ecchi', 'hentai', 'ero', 'ass', 'paizuri', 'oral', 'milf']);
const cooldown = new Map(); // userId -> last use (ms)

const waifuCmd = new SlashCommandBuilder()
  .setName('waifu')
  .setDescription('Fetch an image from waifu.im or waifu.pics')
  .addStringOption(o =>
    o.setName('source')
      .setDescription('API provider (default: waifu.im)')
      .setRequired(false)
      .addChoices(
        { name: 'waifu.im (multi-tag)', value: 'im' },
        { name: 'waifu.pics (single tag)', value: 'pics' },
      )
  )
  .addStringOption(o =>
    o.setName('tags')
      .setDescription('Tags (comma/space separated for waifu.im, 1 tag for waifu.pics)')
      .setRequired(false)
  )
  .addBooleanOption(o =>
    o.setName('nsfw')
      .setDescription('Force NSFW results (age-restricted channels only)')
      .setRequired(false)
  );

const waifuHelpCmd = new SlashCommandBuilder()
  .setName('waifuhelp')
  .setDescription('How to use /waifu');

function isAgeRestrictedChannel(ch) {
  if (!ch) return false;
  if (typeof ch.isThread === 'function' && ch.isThread()) return !!ch.parent?.nsfw;
  return ch.nsfw === true;
}

function parseTags(raw, max = 5) {
  if (!raw) return [];
  return [...new Set(
    raw
      .split(/[,\s]+/)
      .map(t => t.trim().toLowerCase().slice(0, 50))
      .filter(Boolean)
  )].slice(0, max);
}

async function fetchWaifuIm(tags, nsfw) {
  const params = new URLSearchParams();
  for (const tag of tags) params.append('included_tags', tag);
  params.set('height', '>=600');
  if (nsfw) params.set('is_nsfw', 'true');

  const res = await fetch(`https://api.waifu.im/search?${params.toString()}`, {
    headers: { 'Accept-Version': 'v5' },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 429) {
    const err = new Error('waifu.im rate limited');
    err.rateLimited = true;
    throw err;
  }
  if (!res.ok) throw new Error(`waifu.im returned ${res.status}`);

  const data = await res.json();
  const img = (data.images || []).find(item =>
    item?.url && !(item.tags || []).some(t => isBlockedTag(t?.name || t))
  );
  if (!img) return null;

  return {
    link: img.url,
    sauce: img.source || img.url,
    footer: 'Powered by waifu.im',
    tags: (img.tags || []).map(t => t?.name).filter(Boolean).slice(0, 8),
  };
}

async function fetchWaifuPics(tag, nsfw) {
  const bucket = nsfw ? 'nsfw' : 'sfw';
  const cleanTag = encodeURIComponent(tag || 'waifu');

  let res = await fetch(`https://api.waifu.pics/${bucket}/${cleanTag}`, {
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 404 && tag) {
    res = await fetch(`https://api.waifu.pics/${bucket}/waifu`, {
      signal: AbortSignal.timeout(8000),
    });
  }
  if (res.status === 429) {
    const err = new Error('waifu.pics rate limited');
    err.rateLimited = true;
    throw err;
  }
  if (!res.ok) throw new Error(`waifu.pics returned ${res.status}`);

  const data = await res.json();
  if (!data?.url || isBlockedTag(data.url)) return null;

  return {
    link: data.url,
    sauce: data.url,
    footer: 'Powered by waifu.pics',
    tags: tag ? [tag] : [],
  };
}

async function handleWaifu(interaction) {
  const source = interaction.options.getString('source') || 'im';
  const tags = parseTags(interaction.options.getString('tags') || '', 5);
  const nsfw = Boolean(interaction.options.getBoolean('nsfw')) || tags.some(t => WAIFU_IM_NSFW_TAGS.has(t));

  if (tags.some(isBlockedTag)) {
    return interaction.reply({ content: "❌ That tag isn't allowed.", flags: EPHEMERAL });
  }
  if (nsfw && (!interaction.inGuild() || !isAgeRestrictedChannel(interaction.channel))) {
    return interaction.reply({ content: '🔞 NSFW options/tags only work in age-restricted channels.', flags: EPHEMERAL });
  }

  const now = Date.now();
  if (now - (cooldown.get(interaction.user.id) || 0) < 4000) {
    return interaction.reply({ content: '⏳ Slow down a little.', flags: EPHEMERAL });
  }
  cooldown.set(interaction.user.id, now);

  await interaction.deferReply();
  try {
    const output = source === 'pics'
      ? await fetchWaifuPics(tags[0], nsfw)
      : await fetchWaifuIm(tags, nsfw);

    if (!output) {
      return interaction.editReply('😿 Nothing matched those tags/filters. Try fewer or different tags.');
    }

    const lines = [`**Source:** ${output.sauce}`];
    if (output.tags.length) lines.push(`**Tags:** ${output.tags.join(', ')}`);

    const embed = new EmbedBuilder()
      .setColor(COLOR)
      .setTitle(nsfw ? '🔞 Waifu pull' : '✨ Waifu pull')
      .setDescription(lines.join('\n').slice(0, 1000))
      .setImage(output.link)
      .setFooter({ text: output.footer });

    return interaction.editReply({ embeds: [embed] });
  } catch (err) {
    console.error('[waifu] error:', err.message);
    return interaction.editReply(
      err.rateLimited ? '⏳ Rate limited by the API. Try again in a few seconds.' : 'Failed to fetch image.'
    );
  }
}

async function handleWaifuHelp(interaction) {
  const msg = [
    '**Usage:** `/waifu [source] [tags] [nsfw]`',
    '• `source`: `waifu.im` (multi-tag) or `waifu.pics` (1 tag)',
    '• `waifu.im` SFW tags: `maid`, `waifu`, `marin-kitagawa`, `mori-calliope`, `raiden-shogun`, `oppai`, `selfies`, `uniform`',
    '• `waifu.im` NSFW tags (NSFW channels only): `ecchi`, `hentai`, `ero`, `ass`, `paizuri`, `oral`, `milf`',
    '• `waifu.pics`: single tag (e.g. `waifu`, `neko`, `shinobu`), falls back to `waifu` if unsupported',
  ].join('\n');
  return interaction.reply({ content: msg, flags: EPHEMERAL });
}

const handlers = { waifu: handleWaifu, waifuhelp: handleWaifuHelp };

function init(client) {
  client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    const run = handlers[interaction.commandName];
    if (!run) return;
    try { await run(interaction); }
    catch (err) { console.error(`[${interaction.commandName}] error:`, err.message); }
  });
}

module.exports = { commands: [waifuCmd, waifuHelpCmd], init };