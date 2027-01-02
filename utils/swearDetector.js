// utils/swearDetector.js — what counts as a swear. Edit the lists, nothing else.

// Caught anywhere inside a word (shitshow, unfuckingbelievable).
const ROOTS = ['fuck', 'shit', 'bitch', 'dick', 'piss', 'cock', 'cunt', 'twat', 'wank', 'bollocks'];

// Caught only as a whole word.
const EXACT = [
  'ass', 'asses', 'asshole', 'assholes', 'asshat', 'asswipe', 'dumbass', 'jackass', 'badass', 'smartass', 'fatass', 'kickass',
  'arse', 'arsehole', 'hell', 'hellhole', 'damn', 'damned', 'dammit', 'damnit', 'goddamn', 'goddamned', 'goddamnit',
  'bastard', 'bastards', 'prick', 'pricks', 'bullshit', 'shitload', 'motherfucker', 'douche', 'douchebag', 'douchebags',
  // shorthand
  'af', 'bs', 'pos', 'sob', 'wtf', 'stfu', 'gtfo', 'lmfao', 'omfg', 'ffs', 'fml', 'fubar',
  // slang
  'bellend', 'knobhead', 'tosser', 'numbnuts', 'jizz', 'skank', 'slut', 'whore', 'thot',
];

// Innocent words that contain a root.
const ALLOW = [
  'cocktail', 'peacock', 'hancock', 'cockpit', 'cockatoo', 'cockatiel', 'cockroach', 'woodcock', 'shuttlecock', 'gamecock',
  'hitchcock', 'cockney', 'cockle', 'cockerel', 'dickens', 'dickinson', 'scunthorpe', 'mishit',
];
// Extra guards so "wristwatch", "saltwater" and "swanky" stay clean.
const ROOT_PATTERNS = { twat: 'twat(?!ch|er)', wank: '(?<!s)wank' };

const LEET = { '@': 'a', '4': 'a', '$': 's', '5': 's', '3': 'e', '0': 'o', '7': 't', '+': 't' };

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const blank = s => ' '.repeat(s.length);

// Drop links, mentions, emoji names, accents and invisible characters.
function clean(text) {
  return String(text || '')
    .normalize('NFKD').replace(/[\u0300-\u036f\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/https?:\/\/\S+|<a?:\w+:\d+>|<[@#][!&]?\d+>/g, blank)
    .replace(/_/g, ' ')
    .toLowerCase();
}

// Same length in and out, so match positions line up with the cleaned text.
// `one` is what "1" and "!" stand for: people use them for both i and l.
function deleet(text, one) {
  return text.replace(/\S+/g, token => {
    if (!/[a-z]/.test(token) && /\d/.test(token)) return token; // plain numbers stay numbers
    return token
      .replace(/[@4$5307+]/g, c => LEET[c] || c)
      .replace(/1/g, one)
      .replace(/(?<=[a-z])!+(?=[a-z])/g, m => one.repeat(m.length));
  });
}

const normalize = (text, one = 'i') => deleet(clean(text), one);

/**
 * @param {string} text
 * @param {{word: string, anywhere?: boolean}[]} custom server-specific words
 * @returns {string[]} one entry per swear, as typed (lowercased)
 */
function findSwears(text, custom = []) {
  const cleaned = clean(text);
  const words = custom.map(c => ({ ...c, word: normalize(c.word) }));
  const roots = [
    ...ROOTS.map(r => ROOT_PATTERNS[r] || r),
    ...words.filter(c => c.anywhere).map(c => escapeRe(c.word)),
  ];
  const exact = [...EXACT, ...words.filter(c => !c.anywhere).map(c => escapeRe(c.word))]
    .sort((a, b) => b.length - a.length);
  const patterns = [
    new RegExp(`\\b[a-z]*(?:${roots.join('|')})[a-z]*\\b`, 'g'),
    // lookarounds instead of \b, so custom words ending in punctuation still match
    new RegExp(`(?<![a-z0-9])(?:${exact.join('|')})(?![a-z0-9])`, 'g'),
  ];

  const hits = [];
  for (const one of ['i', 'l']) {
    const norm = deleet(cleaned, one);
    for (const re of patterns) {
      for (const m of norm.matchAll(re)) {
        const start = m.index, end = start + m[0].length;
        if (ALLOW.some(a => m[0] === a || m[0] === `${a}s` || m[0] === `${a}es`)) continue;
        if (hits.some(h => start < h.end && end > h.start)) continue; // already counted
        hits.push({ start, end });
      }
    }
  }
  return hits.sort((a, b) => a.start - b.start).map(h => cleaned.slice(h.start, h.end));
}

module.exports = { findSwears, normalize, ROOTS, EXACT, ALLOW };
