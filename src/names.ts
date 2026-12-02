/**
 * Whether two written names are one person: «Оля Спренчан», «Olha Sprenchan», «Спренчан Ольга».
 * Russian, Ukrainian and Latin spellings are brought to one rough form; the surname must agree, the first name may be
 * a short form. This is a hint for a person to confirm, never a ground to merge two people silently.
 */
const CYR: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', ґ: 'g', д: 'd', е: 'e', є: 'e', э: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', і: 'i', ї: 'i', й: 'i', ы: 'i',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: '#', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh', ю: 'u', я: 'a', ь: '', ъ: '',
};

/** One rough spelling for a word of a name, whatever alphabet it came in. */
export function roughName(word: string): string {
  let s = word.toLowerCase().replace(/[’'`ʼ.]/g, '').replace(/x/g, 'ks');
  s = [...s].map((ch) => CYR[ch] ?? ch).join('');
  return s
    .replace(/shch/g, 'sh').replace(/kh/g, '#').replace(/h/g, 'g').replace(/#/g, 'h')
    .replace(/w/g, 'v').replace(/ck/g, 'k').replace(/[yj]/g, 'i')
    .replace(/i+u/g, 'u').replace(/i+a/g, 'a').replace(/i+e/g, 'e')
    .replace(/(.)\1+/g, '$1').replace(/[^a-z]/g, '');
}

/** Short and full forms of one first name, in the rough spelling. */
const SAME_FIRST: string[][] = [
  ['aleksandr', 'oleksandr', 'olexandr', 'alexander', 'alex', 'sasha', 'sana', 'sashko', 'oleksa', 'shura'],
  ['olga', 'ola', 'ola', 'olha', 'olka'], ['dmitri', 'dmitro', 'dmitrii', 'dima', 'dimon', 'mita'],
  ['nikolai', 'mikola', 'nik', 'nick', 'kola', 'nikolas'], ['anna', 'ana', 'ania', 'gana', 'anuta'], ['maria', 'masha', 'mari', 'mariia'],
  ['mihail', 'mihailo', 'misha', 'mike', 'maikl'], ['evgeni', 'evgen', 'zhena', 'eugene'], ['aleksei', 'oleksi', 'alosha', 'losha', 'lesha', 'alex'],
  ['sergei', 'sergi', 'serega', 'serozha'], ['vladimir', 'volodimir', 'vova', 'voloda'], ['maksim', 'maksym', 'maks', 'max'], ['andrei', 'andri', 'andrew'],
  ['ekaterina', 'katerina', 'kata', 'kate'], ['natala', 'natali', 'natasha', 'natalia'], ['tatana', 'tana', 'tatiana'], ['uri', 'ura', 'iuri'],
  ['polina', 'pola'], ['roman', 'roma'], ['artem', 'artom', 'toma', 'artomka'], ['ivan', 'vana'], ['pavel', 'pavlo', 'pasha'], ['viktor', 'vita'], ['kristina', 'hristina', 'kris'],
  ['irina', 'ira'], ['elena', 'olena', 'lena'], ['denis', 'den'], ['stanislav', 'stas'], ['konstantin', 'kostantin', 'kosta'], ['timur', 'tim'], ['leonid', 'leo', 'lona'],
].map((g) => g.map(roughName));

function sameFirst(a: string, b: string): boolean {
  if (!a || !b || a === b) return true;                       // one side gave no first name, or they agree
  if (SAME_FIRST.some((g) => g.includes(a) && g.includes(b))) return true;
  return a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a));   // «Dmytro» and «Dmyt»
}

function near(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 6) return false;
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0; while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  return Math.max(a.length, b.length) - i - j <= 1;
}

const parts = (name: string) => name.trim().split(/\s+/).map(roughName).filter(Boolean);

/** 'same': one person by every sign; 'similar': worth a look by a human; 'other': different people. */
export function compareNames(x: string, y: string): 'same' | 'similar' | 'other' {
  const a = parts(x), b = parts(y);
  if (!a.length || !b.length) return 'other';
  if (a.join(' ') === b.join(' ')) return 'same';
  if (a.length === 1 || b.length === 1) return a.some((t) => t.length >= 5 && b.includes(t)) ? 'similar' : 'other';
  const pairs: [string, string, string, string][] = [[a[0]!, a[a.length - 1]!, b[0]!, b[b.length - 1]!], [a[0]!, a[a.length - 1]!, b[b.length - 1]!, b[0]!]];
  let best: 'same' | 'similar' | 'other' = 'other';
  for (const [af, al, bf, bl] of pairs) {
    if (al === bl) { if (sameFirst(af, bf)) return 'same'; best = 'similar'; }
    else if (near(al, bl) && sameFirst(af, bf) && af[0] === bf[0]) best = 'similar';
  }
  return best;
}
