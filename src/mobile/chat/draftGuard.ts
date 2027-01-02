/**
 * What may not be kept of a message being written: the beginnings of recovery words or a key, long before there is enough
 * to be sure (agent/agent.ts looksLikeSecret, which decides what may be sent). Losing a draft costs little.
 */
import * as bip39 from 'bip39';
import { looksLikeSecret } from '../agent/agent';
import { anyWordRow } from '../errors/phraseGuard';

/**
 * Recovery words that people also say all day ("can you come home early today" is six of them). In a row they count
 * towards ROW, but not as one of the THREE, so an ordinary sentence is kept. A phrase is usually known by its sixth word:
 * up to five words of it may have been kept by then, locked, until the next one comes. About one phrase in 20,000 gets
 * past the sixth word; of 400,000 tried, none got past the eighth.
 */
const EVERYDAY = new Set(
  (
    'about above add again age agree all alone already also always amazing among another answer any around arrive ' +
    'ask away awesome baby ball beach become before begin behind believe below best better between bike black ' +
    'blue body book box boy bring brother bus business call can car card change chat check child choice city ' +
    'clean close club coffee come cool correct cost country couple cry dad day decide dinner discover doctor dog ' +
    'door dream drink drive early earn easy eight either else end enjoy enough enter exact expect eye face family ' +
    'famous father feel few film final find fine finish first floor fly follow food foot forget found friend ' +
    'front fun funny game garden gather gift girl give glad good great green group guess half hand happy hard ' +
    'have head health heart heavy help high hire hold holiday home hope hour hundred hurry husband idea include ' +
    'inside into invite job join joke just keep key kid kind kiss kitchen know large later laugh learn leave left ' +
    'letter life light like list little live long loud love lunch machine make man match mean message middle milk ' +
    'minute miss mom month more morning mother move movie much music must name near need never news next nice ' +
    'night nothing now number off offer office often old once one online only open option order other outside ' +
    'over own page paper park party people perfect person phone photo picture place play please point post ' +
    'practice present pretty price problem public push put question quick quit rain ready real reason remember ' +
    'remind rent report return rich ride right ring road room rule run sad safe same save say school sea second ' +
    'sell seven shop short sick side sign simple since sing sister six size sleep slow small smart smile snow ' +
    'song soon sorry sound speak special spend sport spot stairs stand start state stay still story street strong ' +
    'stuff such sun sure swim table talk ten test thank that then there they thing this three time tip today ' +
    'together tomorrow tonight top total town travel trip trouble true trust try turn two under until update upon ' +
    'use very video view visit voice wait walk want warm wash water way wear weather welcome what when where wife ' +
    'will win window winter wish woman wonder word work world worry write wrong yard year yellow you young zero ' +
    'zone'
  ).split(' '),
);
const THREE = 3;
const ROW = 6;
const ALL_EVERYDAY = 9;
const startsPhrase = (text: string) =>
  anyWordRow(text, (row) => {
    // Cut words are a phrase only when there are several ("aban abil able"): "week" alone is no "weekend".
    const cut = row.filter((w) => w.cut).length >= THREE;
    const rare = row.filter((w) => !EVERYDAY.has(w.word) && (cut || !w.cut)).length;
    return rare >= THREE || (rare > 0 && row.length >= ROW) || row.length >= ALL_EVERYDAY;
  });

/** A word in one case ("misunderstanding"), which no key is: one has figures or mixed case within its first 16. */
const PLAIN_WORD = /^(?:\p{Lu}?\p{Ll}+|\p{Lu}+)$/u;
const KEY_RUN = /[1-9A-HJ-NP-Za-km-z]{16,}|[0-9a-fA-F]{16,}/g;
/** The same in groups: "ab12 cd34 …", "4f:9a:…". */
const KEY_GROUPS = /(?:[0-9a-fA-F]{2,8}[\s:-]{1,2}){3,}[0-9a-fA-F]{1,8}/g;
const startsKey = (text: string) =>
  (text.match(KEY_RUN) ?? []).some((r) => !PLAIN_WORD.test(r)) ||
  (text.match(KEY_GROUPS) ?? []).some((g) => /\d/.test(g) && g.replace(/[\s:-]/g, '').length >= 16);

const ENGLISH = new Set(bip39.wordlists.english);
/** Recovery words run together ("abandonabilityable"): a run of letters that opens with three of them. */
const startsJoined = (text: string) =>
  (text.toLowerCase().match(/[a-z]{12,}/g) ?? []).some((run) => {
    // For each place a word can end, the most list words that reach it.
    const words = new Map<number, number>([[0, 0]]);
    for (let at = 0; at < Math.min(run.length, 40); at++) {
      const n = words.get(at);
      if (n === undefined) continue;
      for (let len = 3; len <= 8 && at + len <= run.length; len++)
        if (ENGLISH.has(run.slice(at, at + len))) words.set(at + len, Math.max(words.get(at + len) ?? 0, n + 1));
    }
    return [...words].some(([at, n]) => n >= THREE && at >= 12);
  });

/**
 * Words given one at a time: "the first word is X, the second word is Y", "word 2 was Y", "X is the third word". Two such
 * words are enough, when neither is an everyday one.
 */
const NTH =
  '(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|(?:thir|four|fif|six|seven|eigh|nine)teenth|twentieth|twenty|next|last|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\\d{1,2}(?:st|nd|rd|th)?)';
const GIVEN = [
  new RegExp(`\\b(?:word|number|no\\.?)\\s+(?:number\\s+)?${NTH}\\s*(?:is|was|[:=-])\\s*["'“‘(]?(\\p{L}{3,})`, 'giu'),
  new RegExp(`\\b${NTH}\\s+(?:word|one)?\\s*(?:is|was|[:=])\\s*["'“‘(]?(\\p{L}{3,})`, 'giu'),
  new RegExp(`(\\p{L}{3,})["'”’)]?\\s+(?:is|was)\\s+(?:the\\s+|my\\s+|word\\s+|number\\s+)*${NTH}\\b`, 'giu'),
];
const startsGiven = (text: string) =>
  GIVEN.some((form) => {
    const given = [...text.matchAll(form)].flatMap((m) => {
      let word = '';
      anyWordRow(m[1], (row) => ((word = row[0].word), true));
      return word ? [word] : [];
    });
    const rare = new Set(given.filter((w) => !EVERYDAY.has(w))).size;
    return rare >= 2 || (rare > 0 && given.length >= 3) || given.length >= ROW;
  });

/** A key typed in groups, or a character at a time: "L1aW 4aub DFB7 …". Most groups of a key mix letters with figures or capitals. */
const startsSpacedKey = (text: string) => {
  let odd = 0;
  let size = 0;
  let plain = 0;
  // Groups of two or three are seldom mixed themselves: eight in a row of one size, with one that is, is enough.
  let same = { length: 0, count: 0, mixed: false };
  for (const g of text.split(/[\s-]+/)) {
    const mixed = /^[1-9A-HJ-NP-Za-km-z]{2,10}$/.test(g) && /\d\p{L}|\p{L}\d|\p{Ll}\p{Lu}|\p{Lu}{2,}\p{Ll}/u.test(g);
    const one = /^[1-9A-HJ-NP-Za-km-z]$/.test(g);
    if (mixed || /^[1-9A-HJ-NP-Za-km-z]{2,4}$/.test(g)) {
      same =
        same.length === g.length
          ? { ...same, count: same.count + 1, mixed: same.mixed || mixed }
          : { length: g.length, count: 1, mixed };
      if (same.count >= 8 && same.mixed) return true;
    } else same = { length: 0, count: 0, mixed: false };
    if (mixed || one) {
      odd += mixed ? 1 : 0.25;
      plain = 0;
    } else if (/^[1-9A-HJ-NP-Za-km-z]{2,10}$/.test(g) && plain === 0 && odd >= 1) plain++;
    else {
      odd = size = plain = 0;
      continue;
    }
    size += g.length;
    if (odd >= 3 && size >= 16) return true;
  }
  return false;
};

/** Could this be the start of recovery words, or of a key? Then none of it is kept. */
export const mayBeSecret = (text: string): boolean =>
  startsKey(text) ||
  startsSpacedKey(text) ||
  startsPhrase(text) ||
  startsGiven(text) ||
  startsJoined(text) ||
  looksLikeSecret(text);
