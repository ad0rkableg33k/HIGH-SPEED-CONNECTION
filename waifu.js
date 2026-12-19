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

// waifu.pics categories (https://api.waifu.pics/{sfw|nsfw}/{category})
const PICS_SFW = ['waifu', 'neko', 'shinobu', 'megumin', 'bully', 'cuddle', 'cry', 'hug', 'awoo', 'kiss', 'lick', 'pat', 'smug', 'bonk',
  'yeet', 'blush', 'smile', 'wave', 'highfive', 'handhold', 'nom', 'bite', 'glomp', 'slap', 'kill', 'kick', 'happy', 'wink', 'poke', 'dance', 'cringe'];
const PICS_NSFW = ['waifu', 'neko', 'trap', 'blowjob'];
const IM_SFW_SUGGEST = ['waifu', 'maid', 'marin-kitagawa', 'mori-calliope', 'raiden-shogun', 'selfies'];
const pick = list => list[Math.floor(Math.random() * list.length)];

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
      .setDescription('Tags (waifu.im: several, waifu.pics: one category). Leave empty for a random pic')
      .setRequired(false)
      .setAutocomplete(true)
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

// waifu.im's current API: GET /images with PascalCase params (IncludedTags, IsNsfw) and the results under "items".
// The old v5 style (/search, included_tags, "images") is what this used to call.
const WAIFU_IM_UA = 'HighSpeedConnectionBot (github.com/ad0rkableg33k/HIGH-SPEED-CONNECTION)';

async function fetchWaifuIm(tags, nsfw) {
  const params = new URLSearchParams();
  for (const tag of tags) params.append('IncludedTags', tag); // all tags must match
  params.set('IsNsfw', nsfw ? 'True' : 'False');              // True = NSFW only, False = SFW only (default is SFW)

  const res = await fetch(`https://api.waifu.im/images?${params.toString()}`, {
    headers: { Accept: 'application/json', 'User-Agent': WAIFU_IM_UA },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 429) {
    const err = new Error('waifu.im rate limited');
    err.rateLimited = true;
    throw err;
  }
  if (res.status === 400 || res.status === 404) return null; // unknown tag / nothing matched
  if (!res.ok) throw new Error(`waifu.im returned ${res.status}`);

  const data = await res.json();
  const list = data.items || data.images || []; // "images" kept in case an old-style response ever comes back
  const tagNames = img => (img.tags || []).map(t => (typeof t === 'string' ? t : t?.name)).filter(Boolean);

  // Never show anything with a blocked tag. Pick randomly from what's left so repeat pulls vary.
  const safe = list.filter(img => (img?.url || img?.id) && !tagNames(img).some(isBlockedTag));
  if (!safe.length) return null;
  const img = safe[Math.floor(Math.random() * safe.length)];
  const link = img.url || `https://cdn.waifu.im/${img.id}${img.extension || ''}`;

  return {
    link,
    sauce: img.source || link,
    footer: 'Powered by waifu.im',
    tags: tagNames(img).slice(0, 8),
  };
}

// No category (or "random") = a random category from the right list. An unknown one is replaced the same way, with a note.
async function fetchWaifuPics(tag, nsfw) {
  const bucket = nsfw ? 'nsfw' : 'sfw';
  const list = nsfw ? PICS_NSFW : PICS_SFW;
  let category = tag, note = '';
  if (!category || category === 'random') category = pick(list);
  else if (!list.includes(category)) {
    note = `ℹ️ \`${category}\` isn't a waifu.pics ${bucket.toUpperCase()} category, so here's a random one.`;
    category = pick(list);
  }

  const res = await fetch(`https://api.waifu.pics/${bucket}/${category}`, { signal: AbortSignal.timeout(8000) });
  if (res.status === 429) {
    const err = new Error('waifu.pics rate limited');
    err.rateLimited = true;
    throw err;
  }
  if (!res.ok) throw new Error(`waifu.pics returned ${res.status}`);

  const data = await res.json();
  if (!data?.url || isBlockedTag(data.url)) return null;

  return { link: data.url, sauce: data.url, footer: 'Powered by waifu.pics', tags: [category], note };
}

async function handleWaifu(interaction) {
  const source = interaction.options.getString('source') || 'im';
  const tags = parseTags(interaction.options.getString('tags') || '', 5);
  const nsfw = Boolean(interaction.options.getBoolean('nsfw')) || tags.some(t => WAIFU_IM_NSFW_TAGS.has(t))
    || (source === 'pics' && ['trap', 'blowjob'].includes(tags[0]));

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

    const lines = [];
    if (output.note) lines.push(output.note);
    if (source === 'pics' && tags.length > 1) lines.push('ℹ️ waifu.pics takes one category, so I only used the first.');
    lines.push(`**Source:** ${output.sauce}`);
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

// The dropdown under the "tags" box. waifu.pics: its categories. waifu.im: a few popular tags (you can type any).
async function handleAutocomplete(interaction) {
  const focused = interaction.options.getFocused(true);
  if (focused.name !== 'tags') return interaction.respond([]);
  const source = interaction.options.getString('source') || 'im';
  const wantNsfw = Boolean(interaction.options.getBoolean('nsfw')) && interaction.inGuild() && isAgeRestrictedChannel(interaction.channel);
  const typed = String(focused.value || '').toLowerCase();

  let pool, prefix = '';
  if (source === 'pics') {
    pool = wantNsfw ? PICS_NSFW : PICS_SFW;
  } else {
    pool = wantNsfw ? [...IM_SFW_SUGGEST, ...WAIFU_IM_NSFW_TAGS] : IM_SFW_SUGGEST;
    const m = typed.match(/^(.*[,\s])([^,\s]*)$/); // complete only the tag being typed
    if (m) { prefix = m[1]; }
  }
  const needle = source === 'pics' ? typed : typed.slice(prefix.length);
  const choices = [...pool.filter(t => t.startsWith(needle)), ...pool.filter(t => !t.startsWith(needle) && t.includes(needle))].slice(0, 25)
    .map(t => ({ name: (prefix + t).slice(0, 100), value: (prefix + t).slice(0, 100) }));
  return interaction.respond(choices);
}

async function handleWaifuHelp(interaction) {
  const msg = [
    '**Usage:** `/waifu [source] [tags] [nsfw]`',
    '• `source`: `waifu.im` (multi-tag) or `waifu.pics` (1 tag)',
    '• `waifu.im` SFW tags: `waifu`, `maid`, `marin-kitagawa`, `mori-calliope`, `raiden-shogun`, `selfies` (full list: https://docs.waifu.im)',
    '• `waifu.im` NSFW tags (NSFW channels only): `ecchi`, `hentai`, `ero`, `ass`, `paizuri`, `oral`, `milf`',
    '• `waifu.pics`: one category, or leave `tags` empty for a random pic. A dropdown suggests categories as you type.',
    '• `waifu.pics` SFW: ' + PICS_SFW.map(c => '`' + c + '`').join(' '),
    '• `waifu.pics` NSFW (NSFW channels only): ' + PICS_NSFW.map(c => '`' + c + '`').join(' '),
  ].join('\n');
  return interaction.reply({ content: msg, flags: EPHEMERAL });
}

const handlers = { waifu: handleWaifu, waifuhelp: handleWaifuHelp };

function init(client) {
  client.on('interactionCreate', async (interaction) => {
    if (interaction.isAutocomplete?.() && interaction.commandName === 'waifu') {
      try { await handleAutocomplete(interaction); } catch (err) { console.error('[waifu] autocomplete error:', err.message); }
      return;
    }
    if (!interaction.isChatInputCommand()) return;
    const run = handlers[interaction.commandName];
    if (!run) return;
    try { await run(interaction); }
    catch (err) { console.error(`[${interaction.commandName}] error:`, err.message); }
  });
}

module.exports = { commands: [waifuCmd, waifuHelpCmd], init };