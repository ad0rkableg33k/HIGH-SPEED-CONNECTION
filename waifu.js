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

// nekos.best (https://nekos.best/api/v2/{category}): SFW anime images, NO token needed.
const BEST_SFW = ['waifu', 'neko', 'kitsune', 'husbando'];
// Fluxpoint NSFW gifs (https://docs.fluxpoint.dev/api/endpoints/nsfw/nsfw-anime-gifs). Needs a token: FLUXPOINT_API_KEY.
// "kitsune" and "femdom" are listed there as NOT IMPLEMENTED YET, so they're left out.
const FLUX_NSFW = ['anal', 'ass', 'bdsm', 'blowjob', 'boobjob', 'boobs', 'cum', 'feet', 'futa', 'handjob', 'hentai', 'kuni', 'neko',
  'pussy', 'wank', 'solo', 'spank', 'tentacle', 'toys', 'yuri'];
// Purrbot (https://api.purrbot.site/v2): NSFW gifs, NO token needed. Response: { error: false, link: "..." }
const PURR_NSFW = ['anal', 'blowjob', 'cum', 'fuck', 'neko', 'pussylick', 'solo', 'threesome_fff', 'threesome_ffm', 'threesome_mmf', 'yuri'];
const IM_SFW_SUGGEST = ['waifu', 'maid', 'marin-kitagawa', 'mori-calliope', 'raiden-shogun', 'selfies'];
const pick = list => list[Math.floor(Math.random() * list.length)];

const waifuCmd = new SlashCommandBuilder()
  .setName('waifu')
  .setDescription('Fetch an anime image or gif (nekos.best, waifu.im, Purrbot, Fluxpoint)')
  .addStringOption(o =>
    o.setName('source')
      .setDescription('Where to get it from (default: nekos.best)')
      .setRequired(false)
      .addChoices(
        { name: 'nekos.best (SFW, no token)', value: 'best' },
        { name: 'waifu.im (multi-tag, may need token)', value: 'im' },
        { name: 'purrbot (NSFW gifs, no token)', value: 'purr' },
        { name: 'fluxpoint (NSFW gifs, needs token)', value: 'flux' },
      )
  )
  .addStringOption(o =>
    o.setName('tags')
      .setDescription('Tags (waifu.im: several, others: one category). Leave empty for a random pic')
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

// An Error that remembers the HTTP status and the start of the body, so the logs say WHY it failed.
async function httpError(name, res) {
  const err = new Error(`${name} returned ${res.status}`);
  err.status = res.status;
  err.body = String(await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
  return err;
}

async function fetchWaifuIm(tags, nsfw) {
  const params = new URLSearchParams();
  for (const tag of tags) params.append('IncludedTags', tag); // all tags must match
  params.set('IsNsfw', nsfw ? 'True' : 'False');              // True = NSFW only, False = SFW only (default is SFW)

  const res = await fetch(`https://api.waifu.im/images?${params.toString()}`, {
    headers: {
      Accept: 'application/json', 'User-Agent': WAIFU_IM_UA,
      ...(process.env.WAIFU_IM_API_KEY ? { 'X-Api-Key': process.env.WAIFU_IM_API_KEY } : {}), // optional, from https://www.waifu.im dashboard
    },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 429) {
    const err = new Error('waifu.im rate limited');
    err.rateLimited = true;
    throw err;
  }
  if (res.status === 400 || res.status === 404) return null; // unknown tag / nothing matched
  if (!res.ok) throw await httpError('waifu.im', res);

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
// Fluxpoint: GET /nsfw/gif/{category} with the token in the Authorization header. Adult content, so the caller gates it.
async function fetchFluxpoint(tag) {
  let category = tag, note = '';
  if (!category || category === 'random') category = pick(FLUX_NSFW);
  else if (!FLUX_NSFW.includes(category)) {
    note = `ℹ️ \`${category}\` isn't a Fluxpoint category, so here's a random one.`;
    category = pick(FLUX_NSFW);
  }
  const res = await fetch(`https://api.fluxpoint.dev/nsfw/gif/${category}`, {
    headers: { Authorization: process.env.FLUXPOINT_API_KEY, Accept: 'application/json', 'User-Agent': WAIFU_IM_UA },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 429) {
    const err = new Error('fluxpoint rate limited');
    err.rateLimited = true;
    throw err;
  }
  if (!res.ok) throw await httpError('fluxpoint', res);
  const data = await res.json();
  if (data?.success === false) {
    const err = new Error(`fluxpoint returned ${data.code || 'an error'}`);
    err.status = data.code;
    err.body = String(data.message || '').slice(0, 200);
    throw err;
  }
  if (!data?.file || isBlockedTag(data.file)) return null;
  return { link: data.file, sauce: data.file, footer: 'Powered by fluxpoint.dev', tags: [category], note };
}

async function fetchPurrbot(tag) {
  let category = tag, note = '';
  if (!category || category === 'random') category = pick(PURR_NSFW);
  else if (!PURR_NSFW.includes(category)) {
    note = `ℹ️ \`${category}\` isn't a Purrbot category, so here's a random one.`;
    category = pick(PURR_NSFW);
  }
  const res = await fetch(`https://api.purrbot.site/v2/img/nsfw/${category}/gif`, {
    headers: { Accept: 'application/json', 'User-Agent': WAIFU_IM_UA },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 429) {
    const err = new Error('purrbot rate limited');
    err.rateLimited = true;
    throw err;
  }
  if (!res.ok) throw await httpError('purrbot', res);
  const data = await res.json();
  if (data?.error || !data?.link || isBlockedTag(data.link)) return null;
  return { link: data.link, sauce: data.link, footer: 'Powered by purrbot.site', tags: [category], note };
}

// nekos.best: SFW only. No category (or "random") = a random one of the four image categories.
async function fetchNekosBest(tag) {
  let category = tag, note = '';
  if (!category || category === 'random') category = pick(BEST_SFW);
  else if (!BEST_SFW.includes(category)) {
    note = `ℹ️ \`${category}\` isn't a nekos.best category, so here's a random one.`;
    category = pick(BEST_SFW);
  }
  const res = await fetch(`https://nekos.best/api/v2/${category}`, { headers: { 'User-Agent': WAIFU_IM_UA }, signal: AbortSignal.timeout(8000) });
  if (res.status === 429) {
    const err = new Error('nekos.best rate limited');
    err.rateLimited = true;
    throw err;
  }
  if (!res.ok) throw await httpError('nekos.best', res);
  const r = (await res.json()).results?.[0];
  if (!r?.url || isBlockedTag(r.url)) return null;
  return { link: r.url, sauce: r.source_url || r.url, footer: r.artist_name ? `Art by ${r.artist_name} · nekos.best` : 'Powered by nekos.best', tags: [category], note };
}

// waifu.im's new API likely wants a token, so nekos.best is the default unless you've set WAIFU_IM_API_KEY.
const defaultSource = () => (process.env.WAIFU_IM_API_KEY ? 'im' : 'best');

async function handleWaifu(interaction) {
  let source = interaction.options.getString('source') || defaultSource();
  const tags = parseTags(interaction.options.getString('tags') || '', 5);
  const nsfw = source === 'flux' || source === 'purr' || Boolean(interaction.options.getBoolean('nsfw')) || tags.some(t => WAIFU_IM_NSFW_TAGS.has(t));

  if (tags.some(isBlockedTag)) {
    return interaction.reply({ content: "❌ That tag isn't allowed.", flags: EPHEMERAL });
  }
  if (nsfw && (!interaction.inGuild() || !isAgeRestrictedChannel(interaction.channel))) {
    return interaction.reply({ content: '🔞 NSFW options/tags only work in age-restricted channels.', flags: EPHEMERAL });
  }

  if (source === 'flux' && !process.env.FLUXPOINT_API_KEY) {
    return interaction.reply({ content: '⚙️ Fluxpoint isn\'t set up yet: the bot owner needs to add a `FLUXPOINT_API_KEY` (free token from https://fluxpoint.dev/api/token).', flags: EPHEMERAL });
  }
  // nekos.best is SFW only, so an NSFW request on it is served as an NSFW gif from Purrbot (also no token).
  let switchNote = '';
  if (nsfw && source === 'best') { source = 'purr'; switchNote = 'ℹ️ nekos.best is SFW only, so this NSFW gif is from Purrbot.'; }
  const now = Date.now();
  if (now - (cooldown.get(interaction.user.id) || 0) < 4000) {
    return interaction.reply({ content: '⏳ Slow down a little.', flags: EPHEMERAL });
  }
  cooldown.set(interaction.user.id, now);

  await interaction.deferReply();
  try {
    let output;
    if (source === 'purr') output = await fetchPurrbot(tags[0]);
    else if (source === 'flux') output = await fetchFluxpoint(tags[0]);
    else if (source === 'best') output = await fetchNekosBest(tags[0]);
    else {
      try { output = await fetchWaifuIm(tags, nsfw); }
      catch (err) {
        if (err.rateLimited) throw err;
        // waifu.im is down / blocked / wants a key: log why, then still give them something (no token needed).
        const backup = nsfw ? 'Purrbot' : 'nekos.best';
        console.error(`[waifu] waifu.im failed, falling back to ${backup}: ${err.message}${err.body ? ` | ${err.body}` : ''}${err.cause?.code ? ` | ${err.cause.code}` : ''}`);
        output = nsfw ? await fetchPurrbot(tags[0]) : await fetchNekosBest(tags[0]);
        if (output) output.note = `ℹ️ waifu.im isn't responding right now${err.status ? ` (${err.status})` : ''}, so this one is from ${backup}.${output.note ? '\n' + output.note : ''}`;
      }
    }

    if (!output) {
      return interaction.editReply('😿 Nothing matched those tags/filters. Try fewer or different tags.');
    }

    const lines = [];
    if (switchNote) lines.push(switchNote);
    if (output.note) lines.push(output.note);
    if (['best', 'flux', 'purr'].includes(source) && tags.length > 1) lines.push('ℹ️ That source takes one category, so I only used the first.');
    lines.push(`**Source:** ${output.sauce}`);
    if (output.tags.length) lines.push(`**Tags:** ${output.tags.join(', ')}`);

    const embed = new EmbedBuilder()
      .setColor(COLOR)
      .setTitle(source === 'flux' || source === 'purr' ? '🔞 Waifu gif' : nsfw ? '🔞 Waifu pull' : '✨ Waifu pull')
      .setDescription(lines.join('\n').slice(0, 1000))
      .setImage(output.link)
      .setFooter({ text: output.footer });

    return interaction.editReply({ embeds: [embed] });
  } catch (err) {
    console.error(`[waifu] error (${source}): ${err.message}${err.body ? ` | ${err.body}` : ''}${err.cause?.code ? ` | ${err.cause.code}` : ''}`);
    return interaction.editReply(
      err.rateLimited ? '⏳ Rate limited by the API. Try again in a few seconds.'
        : `Failed to fetch image (${err.status ? `${err.message.split(' returned')[0]} said ${err.status}` : err.name === 'TimeoutError' ? 'timed out' : 'network error'}). Try again in a bit.`
    );
  }
}

// The dropdown under the "tags" box: the categories of the chosen source (waifu.im: a few popular tags, you can type any).
async function handleAutocomplete(interaction) {
  const focused = interaction.options.getFocused(true);
  if (focused.name !== 'tags') return interaction.respond([]);
  const source = interaction.options.getString('source') || defaultSource();
  const wantNsfw = Boolean(interaction.options.getBoolean('nsfw')) && interaction.inGuild() && isAgeRestrictedChannel(interaction.channel);
  const typed = String(focused.value || '').toLowerCase();

  let pool, prefix = '';
  if (source === 'flux' || source === 'purr') {
    pool = interaction.inGuild() && isAgeRestrictedChannel(interaction.channel) ? (source === 'purr' ? PURR_NSFW : FLUX_NSFW) : [];
  } else if (source === 'best') {
    pool = BEST_SFW;
  } else {
    pool = wantNsfw ? [...IM_SFW_SUGGEST, ...WAIFU_IM_NSFW_TAGS] : IM_SFW_SUGGEST;
    const m = typed.match(/^(.*[,\s])([^,\s]*)$/); // complete only the tag being typed
    if (m) { prefix = m[1]; }
  }
  const needle = source === 'im' ? typed.slice(prefix.length) : typed;
  const choices = [...pool.filter(t => t.startsWith(needle)), ...pool.filter(t => !t.startsWith(needle) && t.includes(needle))].slice(0, 25)
    .map(t => ({ name: (prefix + t).slice(0, 100), value: (prefix + t).slice(0, 100) }));
  return interaction.respond(choices);
}

async function handleWaifuHelp(interaction) {
  const msg = [
    '**Usage:** `/waifu [source] [tags] [nsfw]`',
    '• `source`: `nekos.best` (default, SFW, no token), `waifu.im` (multi-tag), `purrbot` or `fluxpoint` (NSFW gifs)',
    '• `nekos.best`: one category or leave `tags` empty for random: ' + BEST_SFW.map(c => '`' + c + '`').join(' '),
    '• `waifu.im` SFW tags: `waifu`, `maid`, `marin-kitagawa`, `mori-calliope`, `raiden-shogun`, `selfies` (full list: https://docs.waifu.im). May need a token.',
    '• `waifu.im` NSFW tags (NSFW channels only): `ecchi`, `hentai`, `ero`, `ass`, `paizuri`, `oral`, `milf`',
    '• Turn on `nsfw` (NSFW channels only) and you get an NSFW gif from Purrbot. For NSFW pics, try `/nekos`.',
    '• `purrbot` NSFW gifs, no token needed (NSFW channels only, one category or leave empty for random): ' + PURR_NSFW.map(c => '`' + c + '`').join(' '),
    '• `fluxpoint` NSFW gifs (NSFW channels only, one category or leave empty for random): ' + FLUX_NSFW.map(c => '`' + c + '`').join(' '),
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