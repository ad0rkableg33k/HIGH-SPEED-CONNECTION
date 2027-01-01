// nsfw.js — /nsfw: Danbooru NSFW art in different styles (age-restricted channels only)
const { SlashCommandBuilder, EmbedBuilder, MessageFlags } = require('discord.js');

const COLOR = 0x8a2be2;
const EPHEMERAL = MessageFlags.Ephemeral;
// Danbooru bans real photos. Anonymous API: max 2 tags per query (rating:* is free).
const NSFW_UA = 'HighSpeedConnectionBot (github.com/ad0rkableg33k/HIGH-SPEED-CONNECTION)';
const NSFW_STYLE_TAGS = { realistic: 'realistic', '3d': '3d', western: 'western_comics_(style)', any: null };
const NSFW_STYLE_LABELS = { realistic: 'Realistic-style art', '3d': '3D / CGI', western: 'Western cartoon / comic', any: 'Random' };
// Substring match on each tag. Deliberately over-blocks: anything that might read as young, plus anything photo-like.
const NSFW_BLOCKED_RE = /(loli|shota|child|kid|underage|minor|toddler|baby|infant|preteen|pre-teen|jailbait|little_(girl|boy)|aged_down|age_regression|elementary|middle_school|kindergarten|randoseru|young|flat_chest|petite|photo|real_life|real_person|celebrity|cosplay|ai-generated|ai-assisted|deepfake)/i;
const NSFW_ALLOWED_LOLITA_RE = /^(lolita_fashion|gothic_lolita|sweet_lolita|classic_lolita|lolita_hairband)$/i; // clothing styles, not the other thing
const cooldown = new Map(); // userId -> last /nsfw use (ms)

const nsfwCmd = new SlashCommandBuilder().setName('nsfw').setDescription('Random NSFW art in different styles (age-restricted channels only)')
  .addStringOption(o => o.setName('style').setDescription('Art style (default: any)').setRequired(false)
    .addChoices(
      { name: 'Realistic (drawn)', value: 'realistic' },
      { name: '3D / CGI', value: '3d' },
      { name: 'Western cartoon / comic', value: 'western' },
      { name: 'Any', value: 'any' },
    ))
  .addStringOption(o => o.setName('tag').setDescription('Optional tag to narrow results (e.g. blue hair)').setRequired(false));
if (typeof nsfwCmd.setNSFW === 'function') nsfwCmd.setNSFW(true); // Discord-side age restriction

function isAgeRestrictedChannel(ch) {
  if (!ch) return false;
  if (typeof ch.isThread === 'function' && ch.isThread()) return !!ch.parent?.nsfw;
  return ch.nsfw === true;
}

function nsfwTagIsBlocked(tag) {
  const t = String(tag);
  return !NSFW_ALLOWED_LOLITA_RE.test(t) && NSFW_BLOCKED_RE.test(t);
}

function nsfwPickSafe(posts) {
  const ok = (Array.isArray(posts) ? posts : []).filter(p => {
    if (!p || !p.id || p.is_banned || p.rating !== 'e') return false;
    const url = p.large_file_url || p.file_url;
    if (!url || !/\.(jpe?g|png|webp|gif)(\?|$)/i.test(url)) return false;
    const tags = String(p.tag_string || '').split(/\s+/).filter(Boolean);
    if (!tags.length) return false; // untagged = can't verify, skip
    return !tags.some(nsfwTagIsBlocked);
  });
  return ok.length ? ok[Math.floor(Math.random() * ok.length)] : null;
}

async function nsfwDanbooruRandom(styleKey, userTag) {
  const tagParts = ['rating:explicit'];
  if (NSFW_STYLE_TAGS[styleKey]) tagParts.push(NSFW_STYLE_TAGS[styleKey]);
  if (userTag) tagParts.push(userTag);
  const fetchPage = async (page) => {
    const qs = new URLSearchParams({
      tags: tagParts.join(' '), limit: '100', page: String(page),
      only: 'id,rating,file_url,large_file_url,tag_string,tag_string_artist,tag_string_character,is_banned',
    });
    const res = await fetch(`https://danbooru.donmai.us/posts.json?${qs}`, {
      headers: { 'User-Agent': NSFW_UA }, signal: AbortSignal.timeout(10000),
    });
    if (res.status === 429) { const e = new Error('danbooru rate limited us'); e.rateLimited = true; throw e; }
    if (res.status === 422) { const e = new Error('danbooru rejected the tag query'); e.badQuery = true; throw e; }
    if (!res.ok) throw new Error(`danbooru returned ${res.status}`);
    return res.json();
  };
  // No random mode without spending a tag slot, so pick a random page out of the first 10 and choose from it.
  let pick = nsfwPickSafe(await fetchPage(1 + Math.floor(Math.random() * 10)));
  if (!pick) pick = nsfwPickSafe(await fetchPage(1)); // random page was empty — fall back to the first page
  return pick;
}

async function handleNsfw(interaction) {
  if (!interaction.inGuild() || !isAgeRestrictedChannel(interaction.channel))
    return interaction.reply({ content: '🔞 This command only works in age-restricted channels.', flags: EPHEMERAL });
  if (Date.now() - (cooldown.get(interaction.user.id) || 0) < 4000)
    return interaction.reply({ content: '⏳ Slow down a little.', flags: EPHEMERAL });
  cooldown.set(interaction.user.id, Date.now());

  const styleKey = interaction.options.getString('style') || 'any';
  // Danbooru tags use underscores. Plain tag names only: no metatags (rating:, order:), no negation, no wildcards.
  const userTag = (interaction.options.getString('tag') || '').trim().toLowerCase().replace(/\s+/g, '_').slice(0, 50);
  if (userTag && (!/^[a-z0-9_()'.!]+$/.test(userTag) || userTag.startsWith('_')))
    return interaction.reply({ content: "❌ Use a plain tag like `blue hair` (letters, numbers and spaces).", flags: EPHEMERAL });
  if (userTag && nsfwTagIsBlocked(userTag))
    return interaction.reply({ content: "❌ That tag isn't allowed.", flags: EPHEMERAL });

  await interaction.deferReply();
  try {
    const post = await nsfwDanbooruRandom(styleKey, userTag);
    if (!post) return interaction.editReply(userTag ? `😿 Nothing found for **${userTag.replace(/_/g, ' ')}** in that style. Try a different tag or style.` : '😿 Nothing came back. Try again.');
    const clean = s => String(s || '').split(/\s+/).filter(Boolean).slice(0, 3).map(x => x.replace(/_/g, ' ')).join(', ');
    const artist = clean(post.tag_string_artist);
    const chars = clean(post.tag_string_character);
    const embed = new EmbedBuilder().setColor(COLOR)
      .setTitle(`🔞 ${NSFW_STYLE_LABELS[styleKey]}`)
      .setURL(`https://danbooru.donmai.us/posts/${post.id}`)
      .setImage(post.large_file_url || post.file_url)
      .setFooter({ text: 'Powered by Danbooru' });
    const desc = [artist ? `**Artist:** ${artist}` : null, chars ? `**Character:** ${chars}` : null].filter(Boolean).join('\n');
    if (desc) embed.setDescription(desc.slice(0, 500));
    return interaction.editReply({ embeds: [embed] });
  } catch (err) {
    console.error('[nsfw] error:', err.message);
    if (err.rateLimited) return interaction.editReply('⏳ Rate limited. Try again in a few seconds.');
    if (err.badQuery) return interaction.editReply('😿 That tag/style combo was rejected. Try a different tag.');
    return interaction.editReply('Something broke. Try again.');
  }
}

const handlers = { nsfw: handleNsfw };

function init(client) {
  client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    const run = handlers[interaction.commandName];
    if (!run) return;
    try { await run(interaction); }
    catch (err) { console.error(`[${interaction.commandName}] error:`, err.message); }
  });
}

module.exports = { commands: [nsfwCmd], init, _test: { nsfwTagIsBlocked, nsfwPickSafe } };