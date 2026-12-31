/**
 * @file src/absence-parser.ts
 * @description Lecture d'une absence écrite librement en français (« absent
 * de vendredi 20h à dimanche midi », « ven 8 - mar 12 », « samedi retour
 * dimanche »), sans dépendance ni accès Discord/base : une fonction pure du
 * texte et de l'instant où il a été écrit.
 *
 * Principe : en cas de doute (exception du type « sauf mardi », « je serai là
 * vendredi », jour et numéro incohérents), ne rien deviner et renvoyer
 * `doute` — le membre est alors orienté vers le formulaire. Une absence fausse
 * enregistrée en silence coûte plus cher qu'une question.
 *
 * Non-régression : `npx tsx scripts/check-absences.ts`.
 */
import { parisWallClock, parisWallToUtc } from './paris-time';

/** Au-delà, une absence passée n'est plus déclarable (décision explicite de l'utilisateur). */
export const JOURS_PASSES_MAX = 14;
/** Au-delà, la date est presque toujours une faute de frappe ou une année mal comprise. */
export const JOURS_FUTURS_MAX = 180;
/** Au plus autant d'absences distinctes dans une même phrase. */
const PERIODES_MAX = 5;

const MINUTE_MS = 60_000;
const JOUR_MS = 86_400_000;

export interface Periode { debut: number; fin: number }

export type LectureAbsence =
  | { type: 'ok'; periodes: Periode[]; raison: string }
  /** Le message parle d'absence, mais les dates manquent ou sont ambiguës. */
  | { type: 'doute' }
  | { type: 'hors_limites' }
  /** Simple discussion : rien à faire. */
  | { type: 'ignore' };

// ─── DATES (numéro de jour civil, sans fuseau) ────────────────────────────────

const jourDe = (y: number, m: number, d: number): number => Date.UTC(y, m, d) / JOUR_MS;
const dow = (jour: number): number => (((jour + 3) % 7) + 7) % 7; // 0 = lundi (le 01/01/1970 était un jeudi)

/** Jour civil à Paris de l'instant `ms`. */
export function jourParis(ms: number): number {
  const w = parisWallClock(new Date(ms));
  return jourDe(w.getFullYear(), w.getMonth(), w.getDate());
}

/** Instant UTC de `minutes` après minuit (heure de Paris) ce jour civil — 1440 = minuit suivant. */
export function instantParis(jour: number, minutes: number): number {
  const d = new Date((jour + Math.floor(minutes / 1440)) * JOUR_MS);
  const reste = minutes % 1440;
  return parisWallToUtc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), Math.floor(reste / 60)) + (reste % 60) * MINUTE_MS;
}

// ─── VOCABULAIRE ──────────────────────────────────────────────────────────────

const JOURS = ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
const JOURS_ABREGES = ['lun', 'mar', 'mer', 'jeu', 'ven', 'sam', 'dim'];
const MOIS = ['janvier', 'fevrier', 'mars', 'avril', 'mai', 'juin', 'juillet', 'aout', 'septembre', 'octobre', 'novembre', 'decembre'];
const MOIS_ABREGES: Record<string, number> = { jan: 0, janv: 0, fev: 1, fevr: 1, avr: 3, juil: 6, sept: 8, oct: 9, nov: 10, dec: 11 };
const NOMBRES: Record<string, number> = {
  un: 1, une: 1, premier: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, six: 6, sept: 7, huit: 8, neuf: 9, dix: 10, onze: 11, douze: 12,
  treize: 13, quatorze: 14, quinze: 15, seize: 16, 'dix-sept': 17, 'dix-huit': 18, 'dix-neuf': 19, vingt: 20, 'vingt-et-un': 21,
  'vingt-deux': 22, 'vingt-trois': 23, 'vingt-quatre': 24, 'vingt-cinq': 25, 'vingt-six': 26, 'vingt-sept': 27, 'vingt-huit': 28,
  'vingt-neuf': 29, trente: 30, 'trente-et-un': 31,
};
const NB = `(?:\\d{1,2}|${Object.keys(NOMBRES).sort((a, b) => b.length - a.length).join('|').replace(/-/g, '[- ]')})`;
const nombre = (s: string): number => (/^\d+$/.test(s) ? Number(s) : NOMBRES[s.replace(/ /g, '-')] ?? NaN);

/** Minuscules sans accents, caractère pour caractère : les positions restent celles du texte d'origine (extraction de la raison). */
function normaliser(texte: string): string {
  return [...texte].map(c => {
    if (c === '’' || c === '`' || c === '´') return '\'';
    if (c === '–' || c === '—') return '-';
    if (c === '→') return '>';
    const base = c.normalize('NFD')[0].toLowerCase();
    return base.length === c.length ? base : c;
  }).join('')
    .replace(/(\/)o(\d)/g, '$10$2').replace(/(\d)o(?=[/h: ]|$)/g, '$10');
}

/** Distance d'édition (lettre en trop, manquante, changée ou deux lettres inversées) limitée à « au plus une ». */
function presque(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const [ra, rb] = [a.slice(i), b.slice(i)];
  return ra.slice(1) === rb || ra === rb.slice(1) || ra.slice(1) === rb.slice(1)
    || (ra.length > 1 && ra[0] === rb[1] && ra[1] === rb[0] && ra.slice(2) === rb.slice(2));
}

/** Un mot court toléré à une faute près deviendrait n'importe quoi (« mais » → « mars ») : fautes admises à partir de 5 lettres. */
function indexApprox(mot: string, liste: string[]): number {
  const exact = liste.findIndex(m => m === mot || `${m}s` === mot);
  if (exact >= 0) return exact;
  return mot.length >= 5 ? liste.findIndex(m => m.length >= 5 && presque(mot, m)) : -1;
}

// ─── LEXÈMES ──────────────────────────────────────────────────────────────────

type SpecDate =
  | { k: 'abs'; jour: number }
  | { k: 'dow'; dow: number; n?: number; mod?: 'dernier' | 'prochain' }
  | { k: 'n'; n: number }
  /** `dow` : jour de la semaine écrit avec la date, vérifié pour repérer une incohérence. */
  | { k: 'dm'; d: number; m: number; y?: number; dow?: number };

type Partie = 'matin' | 'midi' | 'aprem' | 'soir' | 'journee';
type Lien = 'a' | 'jusqua' | 'depuis' | 'avant' | 'retour';

type Lexeme =
  | { t: 'date'; spec: SpecDate }
  | { t: 'partie'; partie: Partie }
  | { t: 'heure'; min: number }
  | { t: 'lien'; lien: Lien }
  | { t: 'duree'; jours: number }
  | { t: 'plage'; debut: number; fin: number }
  | { t: 'soirs'; n: number };

const DEBUT_PARTIE: Record<Partie, number> = { matin: 0, midi: 720, aprem: 720, soir: 1080, journee: 0 };
const FIN_PARTIE: Record<Partie, number> = { matin: 720, midi: 840, aprem: 1080, soir: 1440, journee: 1440 };

interface Regle { re: RegExp; f: (m: RegExpExecArray, ctx: Contexte) => Lexeme[] | 'doute' | null }
interface Contexte { aujourdhui: number; passe: boolean; precedent: Lexeme | null; motPrecedent: string }

const date = (spec: SpecDate): Lexeme => ({ t: 'date', spec });
const lien = (l: Lien): Lexeme => ({ t: 'lien', lien: l });
const relatif = (n: number) => (_m: RegExpExecArray, c: Contexte): Lexeme[] => [date({ k: 'abs', jour: c.aujourdhui + n })];

/** `21h`, `21h30`, `21:30`, `21 heures 30` → minutes, ou `null`. */
function minutes(h: string, m: string | undefined): number | null {
  const [hh, mm] = [nombre(h), m ? Number(m) : 0];
  return hh <= 24 && mm < 60 ? (hh * 60 + mm) : null;
}

/** Essayées dans l'ordre à chaque position ; la première qui convient consomme le texte. `y` (sticky) : ancrées à la position courante. */
const REGLES: Regle[] = [
  // Durées qui ne décrivent pas la date de l'absence (« incarcéré pendant 15h », « depuis 3 jours »).
  { re: /pendant \d+ ?(?:h|heures?)\b/y, f: () => [] },
  { re: new RegExp(`depuis ${NB} ?(?:jours?|semaines?|mois|ans?)\\b`, 'y'), f: () => [] },
  { re: /(?:dans|durant) la semaine\b/y, f: () => [] },
  { re: /(?:debut|milieu|fin) de (?:la )?(?:semaine|mois)\b/y, f: () => 'doute' },

  { re: /bonnes? (?:soirees?|journees?|nuits?|semaines?|vacances|week[- ]?ends?)[^\n]*/y, f: () => [] },
  { re: /aujourd ?'? ?h?ui\b/y, f: relatif(0) },

  { re: new RegExp(`dans (${NB}) ?(jours?|semaines?)\\b`, 'y'), f: (m, c) => [date({ k: 'abs', jour: c.aujourdhui + nombre(m[1]) * (m[2].startsWith('s') ? 7 : 1) })] },
  { re: new RegExp(`(?:ces|les) (${NB}) (?:prochains? )?soirs?\\b`, 'y'), f: m => [{ t: 'soirs', n: nombre(m[1]) }] },
  { re: new RegExp(`(?:(?:pendant|pour|ces|les) )?(${NB}) ?(?:prochaine?s? )?(j|jours?|semaines?)\\b`, 'y'), f: m => [{ t: 'duree', jours: nombre(m[1]) * (m[2].startsWith('s') ? 7 : 1) }] },

  { re: /(?:toute )?(?:la )?semaine (?:pro\b|prochaine|qui arrive|suivante)/y, f: (_m, c) => { const l = c.aujourdhui - dow(c.aujourdhui) + 7; return [{ t: 'plage', debut: l, fin: l + 6 }]; } },
  { re: /(?:toute la|cette|de la|de|la) semaine\b/y, f: (_m, c) => [{ t: 'plage', debut: c.aujourdhui, fin: c.aujourdhui - dow(c.aujourdhui) + 6 }] },
  { re: /week[- ]?ends?( prochain| dernier)?\b/y, f: (m, c) => {
    const samedi = c.aujourdhui - dow(c.aujourdhui) + 5;
    if (m[1] === ' dernier') return [{ t: 'plage', debut: samedi - 7, fin: samedi - 6 }];
    // Un samedi ou un dimanche, « ce week-end » est celui en cours.
    return [{ t: 'plage', debut: Math.max(samedi, c.aujourdhui), fin: samedi + 1 }];
  } },

  { re: /apres[- ]demain\b/y, f: relatif(2) },
  { re: /avant[- ]hier\b/y, f: relatif(-2) },
  { re: /hier\b/y, f: relatif(-1) },
  { re: /(?:[cs]e|cette) (?:soir(?:ee)?|nuit)\b/y, f: (_m, c) => [date({ k: 'abs', jour: c.aujourdhui }), { t: 'partie', partie: 'soir' }] },
  { re: /ce matin\b/y, f: (_m, c) => [date({ k: 'abs', jour: c.aujourdhui }), { t: 'partie', partie: 'matin' }] },
  { re: /ce midi\b/y, f: (_m, c) => [date({ k: 'abs', jour: c.aujourdhui }), { t: 'partie', partie: 'midi' }] },
  { re: /cet(?:te)? (?:aprem|apres[- ]midi)\b/y, f: (_m, c) => [date({ k: 'abs', jour: c.aujourdhui }), { t: 'partie', partie: 'aprem' }] },
  { re: /toute la journee\b/y, f: () => [{ t: 'partie', partie: 'journee' }] },
  { re: /(?:aprem|apres[- ]midi)s?\b/y, f: () => [{ t: 'partie', partie: 'aprem' }] },
  { re: /a partir (?:de |du |d')?/y, f: () => [lien('depuis')] },
  { re: /(?:des|apres|depuis)\b/y, f: () => [lien('depuis')] },
  { re: /avant\b/y, f: () => [lien('avant')] },
  { re: /jusqu(?:'?a ?u?|e|')?(?= |\d|$)/y, f: () => [lien('jusqua')] },
  { re: /(?:de )?(?:retour|(?:je )?(?:revien[st]?|rentre))\b/y, f: () => [lien('retour')] },

  // Créneau « 14-16h » : le « h » final vaut pour les deux nombres.
  { re: /(\d{1,2}) ?(?:-|\/|a) ?(\d{1,2}) ?h(\d{2})?\b/y, f: m => {
    const [a, b] = [minutes(m[1], undefined), minutes(m[2], m[3])];
    return a == null || b == null ? 'doute' : [{ t: 'heure', min: a }, lien('a'), { t: 'heure', min: b }];
  } },
  { re: new RegExp(`(\\d{1,2}) ?(?:h|:)(\\d{2})?(?!\\w)|(${NB}) heures?(?: (\\d{2}))?\\b`, 'y'), f: m => {
    if (m[1] && !m[2] && m[0].endsWith(':')) return null;
    const min = minutes(m[1] ?? m[3], m[2] ?? m[4]);
    return min == null ? 'doute' : [{ t: 'heure', min }];
  } },
  { re: /midi\b/y, f: () => [{ t: 'heure', min: 720 }] },
  { re: /minuit\b/y, f: () => [{ t: 'heure', min: 1440 }] },

  { re: /(\d{1,2})([/.-])(\d{1,2})(?:\2(\d{4}|\d{2}))?(?!\d)/y, f: m => {
    const [d, mo] = [Number(m[1]), Number(m[3])];
    if (d < 1 || d > 31) return 'doute';
    if (mo < 1 || mo > 12) return m[2] === '-' && mo <= 31 && !m[4] ? [date({ k: 'n', n: d }), lien('a'), date({ k: 'n', n: mo })] : 'doute';
    // « 5-7 » : le 5 juillet, ou du 5 au 7 ? « 14-1 » et « 05-07 », eux, sont clairs.
    if (m[2] === '-' && !m[4] && m[3].length === 1 && mo > d) return 'doute';
    return [date({ k: 'dm', d, m: mo - 1, y: m[4] ? Number(m[4]) + (m[4].length === 2 ? 2000 : 0) : undefined })];
  } },
  { re: new RegExp(`(${NB})(?:er)? ([a-z]+)`, 'y'), f: m => {
    const mois = MOIS_ABREGES[m[2]] ?? indexApprox(m[2], MOIS);
    return mois >= 0 ? [date({ k: 'dm', d: nombre(m[1]), m: mois })] : null;
  } },
  // Jour de la semaine, suivi ou non de son numéro (« vendredi 8 », « ven 8 ») et d'un mois (« mardi 28 avr », « mardi 28/04 »).
  { re: /([a-z]+)\.? ?(\d{1,2})(?:er)?(?! ?h\b| ?h\d|[:\d]| ?(?:jours?|semaines?|heures?)\b)(?:\/(\d{1,2})(?:\/(\d{4}|\d{2}))?| ([a-z]+))?/y, f: (m) => {
    const j = JOURS_ABREGES.includes(m[1]) ? JOURS_ABREGES.indexOf(m[1]) : indexApprox(m[1], JOURS);
    if (j < 0) return null;
    const n = Number(m[2]);
    const mois = m[3] ? Number(m[3]) - 1 : m[5] ? (MOIS_ABREGES[m[5]] ?? indexApprox(m[5], MOIS)) : -1;
    if (mois >= 0) return [date({ k: 'dm', dow: j, d: n, m: mois, y: m[4] ? Number(m[4]) + (m[4].length === 2 ? 2000 : 0) : undefined })];
    // Le mot qui suit n'est pas un mois : ne pas le consommer.
    if (m[5]) m[0] = m[0].slice(0, -m[5].length - 1);
    return [date({ k: 'dow', dow: j, n })];
  } },
  { re: /([a-z]+)( dernier| prochain| qui arrive)?/y, f: (m, c) => {
    const j = indexApprox(m[1], JOURS);
    if (j >= 0) return [date({ k: 'dow', dow: j, mod: m[2] === ' dernier' ? 'dernier' : m[2] === ' prochain' ? 'prochain' : undefined })];
    if (m[1] === 'demain' || (m[1].length >= 5 && presque(m[1], 'demain'))) { m[0] = m[1]; return [date({ k: 'abs', jour: c.aujourdhui + 1 })]; }
    if (/^(?:soir|soiree|nuit)s?$/.test(m[1])) { m[0] = m[1]; return [{ t: 'partie', partie: 'soir' }]; }
    if (/^matin(?:ee)?s?$/.test(m[1])) { m[0] = m[1]; return [{ t: 'partie', partie: 'matin' }]; }
    if (m[1] === 'a' || m[1] === 'au' || m[1] === 'to') { m[0] = m[1]; return [lien('a')]; }
    return null;
  } },
  { re: /-+>?|>|\/(?= ?\d)/y, f: () => [lien('a')] },
  // Numéro de jour seul : seulement là où un jour est attendu (« le 14 », « du 22 au 25 »).
  { re: new RegExp(`(${NB})(?:er)?(?![\\w/:])`, 'y'), f: (m, c) => {
    const n = nombre(m[1]);
    const attendu = c.precedent?.t === 'lien' || /^(?:le|du|au|les)$/.test(c.motPrecedent);
    return attendu && n >= 1 && n <= 31 ? [date({ k: 'n', n })] : null;
  } },
];

/** Mots qui n'interrompent pas un lien (« jusqu'à | la fin de | mardi », « retour | dans la journée de | dimanche »). */
const PORTEE_LIEN = 3;

function decouper(s: string, ctx: Contexte): { lexemes: Lexeme[]; debut: number; fin: number } | 'doute' {
  const lexemes: Lexeme[] = [];
  let [debut, fin, motsDepuisLien] = [-1, 0, 0];
  let i = 0;
  while (i < s.length) {
    if (/[^a-z0-9>/-]/.test(s[i])) { i++; continue; }
    let consomme = 0;
    ctx.precedent = lexemes[lexemes.length - 1] ?? null;
    for (const { re, f } of REGLES) {
      re.lastIndex = i;
      const m = re.exec(s);
      if (!m) continue;
      const r = f(m, ctx);
      if (r === 'doute') return 'doute';
      if (!r) continue;
      consomme = m[0].length || 1;
      ctx.motPrecedent = '';
      if (r.length) {
        lexemes.push(...r);
        motsDepuisLien = 0;
        if (r.some(l => l.t !== 'lien')) { if (debut < 0) debut = i; fin = i + consomme; }
      }
      break;
    }
    if (!consomme) {
      const mot = /[a-z0-9']+|./y; mot.lastIndex = i;
      const m = mot.exec(s)![0];
      consomme = m.length;
      ctx.motPrecedent = m;
      const dernier = lexemes[lexemes.length - 1];
      if (dernier?.t === 'lien' && !/^(?:le|la|les|du|de|vers|environ|ce|cet|en|l'|d')$/.test(m) && ++motsDepuisLien > PORTEE_LIEN) lexemes.pop();
      // « à » suivi d'un mot quelconque (« à cause de ») n'est pas un lien entre deux dates.
      else if (dernier?.t === 'lien' && dernier.lien === 'a' && motsDepuisLien) { lexemes.pop(); motsDepuisLien = 0; }
    }
    i += consomme;
  }
  return { lexemes, debut, fin };
}

// ─── RÉSOLUTION ───────────────────────────────────────────────────────────────

interface Brouillon {
  d1: SpecDate | null; p1?: Partie; t1?: number;
  d2?: SpecDate; p2?: Partie; t2?: number;
  retour?: boolean; duree?: number; implicite?: boolean;
  plage?: { debut: number; fin: number };
}

/** Premier jour civil ≥ `min` portant ce numéro. */
function prochainNumero(n: number, min: number): number {
  const d = new Date(min * JOUR_MS);
  for (let k = 0; k < 4; k++) {
    const j = jourDe(d.getUTCFullYear(), d.getUTCMonth() + k, n);
    if (j >= min && new Date(j * JOUR_MS).getUTCDate() === n) return j;
  }
  return NaN;
}
function numeroPrecedent(n: number, max: number): number {
  const d = new Date(max * JOUR_MS);
  for (let k = 0; k < 4; k++) {
    const j = jourDe(d.getUTCFullYear(), d.getUTCMonth() - k, n);
    if (j <= max && new Date(j * JOUR_MS).getUTCDate() === n) return j;
  }
  return NaN;
}

/** `NaN` si la date n'existe pas ou se contredit (« samedi 21 » quand le 21 est un dimanche). `min` : pour une fin de période, le début. */
function resoudre(spec: SpecDate, aujourdhui: number, passe: boolean, min: number | null): number {
  if (spec.k === 'abs') return spec.jour;
  if (spec.k === 'dm') {
    const annee = new Date(aujourdhui * JOUR_MS).getUTCFullYear();
    const plancher = min ?? aujourdhui - JOURS_PASSES_MAX;
    for (const y of spec.y != null ? [spec.y] : [annee - 1, annee, annee + 1]) {
      const j = jourDe(y, spec.m, spec.d);
      if (new Date(j * JOUR_MS).getUTCDate() !== spec.d) continue;
      if (spec.y != null || j >= plancher) return spec.dow == null || dow(j) === spec.dow ? j : NaN;
    }
    return NaN;
  }
  if (spec.k === 'n') {
    if (min != null) return prochainNumero(spec.n, min);
    return passe ? numeroPrecedent(spec.n, aujourdhui) : prochainNumero(spec.n, aujourdhui);
  }
  if (spec.n != null) {
    // Le numéro et le jour ensemble désignent un seul mois plausible.
    const plancher = min ?? aujourdhui - JOURS_PASSES_MAX;
    for (let j = plancher; j < plancher + 100; j++) if (dow(j) === spec.dow && new Date(j * JOUR_MS).getUTCDate() === spec.n) return j - plancher > 60 ? NaN : j;
    return NaN;
  }
  if (min != null) return min + ((spec.dow - dow(min) + 7) % 7);
  const ecart = (spec.dow - dow(aujourdhui) + 7) % 7;
  if (spec.mod === 'dernier' || (passe && spec.mod !== 'prochain')) return aujourdhui - ((7 - ecart) % 7 || 7);
  return aujourdhui + (spec.mod === 'prochain' && ecart === 0 ? 7 : ecart);
}

/** « 9h » avec « ce soir » → 21h ; « 2h » avec « ce soir » → 2h la nuit suivante. */
function heureAvecPartie(min: number, partie: Partie | undefined): number {
  if (partie === 'soir' && min < 360) return min + 1440;
  return (partie === 'soir' || partie === 'aprem') && min < 720 ? min + 720 : min;
}

/** `suite` : jour de l'absence précédente d'une même phrase (« lundi et jeudi » : le jeudi qui suit ce lundi). */
function finaliser(b: Brouillon, aujourdhui: number, passe: boolean, suite: number | null = null): Periode | null {
  if (b.plage) return { debut: instantParis(b.plage.debut, 0), fin: instantParis(b.plage.fin, 1440) };
  const d1 = b.d1 ?? { k: 'abs' as const, jour: aujourdhui };
  let j1: number; let j2: number | null = null;
  if (d1.k === 'n' && b.d2 && !b.retour) {
    // « du 21 au 30 » écrit le 23 : la fin est à venir, le début est le 21 qui la précède.
    j2 = resoudre(b.d2, aujourdhui, passe, null);
    j1 = numeroPrecedent(d1.n, j2);
  } else {
    j1 = resoudre(d1, aujourdhui, passe, suite != null && !passe && d1.k === 'dow' ? Math.max(suite, aujourdhui) : null);
    if (b.d2) {
      const memeJour = b.d2.k === 'dow' && b.d2.n == null && b.d2.dow === dow(j1) && d1.k === 'dow' && b.t2 == null;
      j2 = resoudre(b.d2, aujourdhui, passe, memeJour || (b.retour && b.d2.k === 'dow') ? j1 + 1 : j1);
    }
  }
  if (Number.isNaN(j1) || (j2 != null && Number.isNaN(j2))) return null;

  const t1 = b.t1 != null ? heureAvecPartie(b.t1, b.p1) : b.p1 ? DEBUT_PARTIE[b.p1] : 0;
  const debut = instantParis(j1, t1);
  if (b.retour && j2 != null) {
    const t = b.t2 != null ? heureAvecPartie(b.t2, b.p2) : b.p2 ? DEBUT_PARTIE[b.p2] : 0;
    return { debut, fin: instantParis(j2, t) };
  }
  if (j2 != null) {
    const t = b.t2 != null ? heureAvecPartie(b.t2, b.p2) : b.p2 ? FIN_PARTIE[b.p2] : 1440;
    return { debut, fin: instantParis(j2, t) };
  }
  if (b.duree) return { debut, fin: instantParis(j1 + b.duree - 1, 1440) };
  if (b.t2 != null) {
    const t2 = heureAvecPartie(b.t2, b.p1);
    return { debut, fin: instantParis(j1, t2 <= t1 ? t2 + 1440 : t2) };
  }
  return { debut, fin: instantParis(j1, b.p1 && b.t1 == null ? FIN_PARTIE[b.p1] : 1440) };
}

/** Assemble les lexèmes en périodes (voir les cas de `scripts/check-absences.ts`). `null` = structure incomprise. */
function assembler(lexemes: Lexeme[], aujourdhui: number, passe: boolean): Periode[] | null {
  const brouillons: Brouillon[] = [];
  const out: Periode[] = [];
  let b: Brouillon | null = null;
  let l: Lien | null = null;
  const nouveau = (n: Brouillon) => { b = n; brouillons.push(n); };
  const courant = (): Brouillon => { if (!b) nouveau({ d1: null, implicite: true }); return b!; };

  for (const x of lexemes) {
    if (x.t === 'lien') { l = x.lien; continue; }
    if (x.t === 'soirs') {
      if (x.n > 7) return null;
      for (let k = 0; k < x.n; k++) nouveau({ d1: { k: 'abs', jour: aujourdhui + k }, p1: 'soir' });
    } else if (x.t === 'plage') {
      if (l && l !== 'a') return null;
      nouveau({ d1: null, plage: { debut: x.debut, fin: x.fin } });
    } else if (x.t === 'duree') {
      const c = courant();
      if (!c.d2 && !c.plage) c.duree = x.jours;
    } else if (x.t === 'date') {
      const c = b as Brouillon | null;
      if (l === 'a' || l === 'jusqua' || l === 'retour' || (l === 'avant' && !c)) {
        const cible = c && !c.plage && !c.d2 ? c : c && l === 'retour' ? c : null;
        if (c && !cible && l !== 'retour') return null;
        const p = cible ?? courant();
        if (p.plage) { if (l === 'retour') { l = null; continue; } return null; }
        if (l === 'retour' && p.d2) {
          // « du 19 au 20 inclus, retour dimanche » : déjà borné. « jusqu'à demain, retour demain » : ce jour-là n'est plus compté.
          if (JSON.stringify(p.d2) === JSON.stringify(x.spec)) p.retour = true;
          l = null; continue;
        }
        p.d2 = x.spec;
        p.retour = l !== 'a' && l !== 'jusqua';
      } else if (c && c.d1 == null && !c.plage) {
        // Heure ou durée donnée avant sa date : « 2 semaines à partir de demain », « à partir de 22h ce soir ».
        c.d1 = x.spec;
      } else nouveau({ d1: x.spec });
    } else if (x.t === 'partie') {
      const c = courant();
      if (c.plage) { l = null; continue; }
      if (c.d2) c.p2 ??= x.partie; else c.p1 ??= x.partie;
    } else if (x.t === 'heure') {
      const c = courant();
      if (c.plage) return null;
      if (l === 'avant' || l === 'jusqua' || l === 'retour' || c.d2) { if (c.t2 != null) return null; c.t2 = x.min; }
      else if (c.t1 == null) c.t1 = x.min;
      else if (l === 'a' && c.t2 == null) c.t2 = x.min;
      else return null;
    }
    l = null;
  }

  // « Week-end avec madame, pas là vendredi soir et samedi soir » : les jours précis priment.
  const precis = brouillons.filter(x => !x.plage);
  const retenus = precis.length && precis.length < brouillons.length ? precis : brouillons;
  if (!retenus.length || retenus.length > PERIODES_MAX) return null;
  for (const x of retenus) {
    const precedente = out[out.length - 1];
    const p = finaliser(x, aujourdhui, passe, precedente ? jourParis(precedente.debut) : null);
    if (!p || p.fin <= p.debut) return null;
    // Jours consécutifs entiers : « mercredi jeudi vendredi » fait une seule absence.
    if (precedente && precedente.fin === p.debut) precedente.fin = p.fin;
    else out.push(p);
  }
  return out;
}

// ─── LECTURE ──────────────────────────────────────────────────────────────────

const NEGATION = '\\b(?:pas|plus|non|jamais|ni)\\b[^.\\n]{0,25}';
const INTENTION = new RegExp(`${NEGATION}\\b(?:la|present\\w*|dispo\\w*|co|connect\\w*|en jeu|venir)\\b|\\bindispo\\w*|\\breviens?\\b`);
/** Trop courant dans une discussion pour y répondre sans date (« ça sent les vacances »). */
const INTENTION_FAIBLE = /\b(?:retour|vacances?|deplacement|conges?)\b/;
/** Exception, incertitude ou annonce de PRÉSENCE : la période lue serait fausse ou incomplète. */
const DOUTE = /\b(?:sauf|hormis|a part|excepte|uniquement|seulement|peut[- ]?etre|ptet|possiblement|sais pas)\b|(?<!pas |plus )\b(?:je|j') ?(?:suis|serr?ai\w*|passerai\w*)(?! pas (?:la|dispo|en|present|etre))(?: \w+){0,2} (?:la|present\w*|dispo\w*|minimum)\b|\bmais (?:\w+ )?(?:la|dispo\w*|present\w*)(?= ?(?:$|[,.!)\n]|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|demain|apres|ce |le |a partir))|(?<!pas |plus |etre |trop |tres |ni )\bpresent(?:e|s|es)?\b/;
const DISPO_POSITIF = (s: string): boolean => /\bdispo\w*/.test(s) && !new RegExp(`${NEGATION}\\bdispo`).test(s);
/** Un message qui s'adresse aux autres (« ce soir on fait quoi ») n'annonce pas une absence. */
const DISCUSSION = /\?|\b(?:on|nous|vous|qui|quoi|ok|go|event|evenement|reunion|rdv|presence)\b/;
/** Sans mot d'absence, au plus autant de mots autour des dates (« jeudi soir problème perso »). */
const MOTS_LIBRES_MAX = 3;
const PASSE = /\b(?:etais|etait|dernier|derniere|avais|ai pas|n'ai)\b/;

function parleAbsence(s: string): boolean {
  return INTENTION.test(s) || s.split(/[^a-z]+/).some(m => m.length >= 5 && ['absent', 'absente', 'absence'].some(a => presque(m, a) || m === `${a}s`));
}

/** Raison lue dans le texte d'origine : entre parenthèses, sinon ce qui suit les dates, sinon ce qui les précède. */
function lireRaison(texte: string, debut: number, fin: number, parenthese: string | null): string {
  const nettoyer = (r: string) => r.replace(/\s+/g, ' ')
    .replace(/^[\s,;:.!)\-–—]+|[\s,;:(\-–—]+$/g, '')
    .replace(/bonnes? (?:soirée|journée|nuit|vacances|week).*$/i, '')
    .replace(/^(?:(?:inclus?|normalement|au moins|du ?coup|dcp|pareil|la famiglia|les gars|toute la journée|pas l[àa]|car|parce que|pour cause de|pour|raison)(?![\p{L}])[\s:,-]*)+/iu, '')
    .replace(/^[\s,;:.!)\-–—]+|[\s,;:(\-–—]+$/g, '').trim();
  const commentaire = parenthese ? nettoyer(parenthese) : '';
  if (/\p{L}{3}/u.test(commentaire)) return commentaire;
  const apres = nettoyer(texte.slice(fin));
  if (/\p{L}{3}/u.test(apres)) return apres;
  const avant = nettoyer(texte.slice(0, debut)
    .replace(/\b(?:je|j'|ne|n'|serai[st]?|serais|suis|vais|pas|là|la|dispo\w*|indispo\w*|abs\w*|du|de|le|à|partir|jusqu\w*'?|et|être|sera|jser\w*|en|jeu|pareil|\^)(?![\p{L}])/giu, ' '));
  return /\p{L}{3}/u.test(avant) ? avant : '';
}

/**
 * Lit une absence dans `texte`, écrit à l'instant `maintenant`.
 */
export function lireAbsence(texte: string, maintenant: number): LectureAbsence {
  const brut = texte.replace(/<[@#:][^>]*>|https?:\/\/\S+/g, m => ' '.repeat(m.length)).slice(0, 600);
  const s = normaliser(brut);
  const parle = parleAbsence(s);
  const aujourdhui = jourParis(maintenant);
  const passe = PASSE.test(s);

  // Une parenthèse est un commentaire : ses dates ne comptent pas, son contenu devient la raison.
  const paren = /\(([^)]*)\)?/.exec(s);
  const sansParen = paren ? s.slice(0, paren.index) + ' '.repeat(paren[0].length) + s.slice(paren.index + paren[0].length) : s;

  // Ligne par ligne : la première qui contient des dates décrit l'absence, les suivantes la commentent.
  let position = 0;
  for (const ligne of sansParen.split('\n')) {
    const r = decouper(ligne, { aujourdhui, passe, precedent: null, motPrecedent: '' });
    if (r === 'doute') return parle ? { type: 'doute' } : { type: 'ignore' };
    const dates = r.lexemes.filter(x => x.t !== 'lien' && x.t !== 'partie');
    if (dates.length) {
      // Sans mot d'absence, un message n'en est une que s'il commence par sa date (« 22/05 au 30/05 », « samedi 4 juillet »).
      const commenceParDate = /^\W*(?:(?:du|de|le|les|des|pour)\s+)?$/.test(ligne.slice(0, r.debut));
      const annonce = parle || INTENTION_FAIBLE.test(s);
      if (/\?/.test(s) || (!annonce && (!commenceParDate || DISCUSSION.test(s)))) return { type: 'ignore' };
      const motsLibres = ligne.slice(r.fin).split(/[^\p{L}]+/u).filter(m => m.length > 1).length;
      if (!annonce && motsLibres > MOTS_LIBRES_MAX) return { type: 'doute' };
      // « @X absent ce soir » : l'auteur parle de quelqu'un d'autre.
      if (/<@!?\d+>/.test(texte)) return { type: 'doute' };
      if (!annonce && !dates.some(x => x.t === 'date' || x.t === 'plage' || x.t === 'soirs')) return { type: 'ignore' };
      const futurEtHier = /\bhier\b/.test(ligne) && r.lexemes.filter(x => x.t === 'date').length > 1;
      if (DOUTE.test(s) || DISPO_POSITIF(s) || futurEtHier) return { type: 'doute' };
      const periodes = assembler(r.lexemes, aujourdhui, passe);
      if (!periodes) return { type: 'doute' };
      if (periodes.some(p => !dansLesLimites(p, maintenant))) return { type: 'hors_limites' };
      const raison = lireRaison(brut, position + r.debut, position + r.fin, paren ? brut.slice(paren.index + 1, paren.index + 1 + paren[1].length) : null);
      return { type: 'ok', periodes, raison };
    }
    position += ligne.length + 1;
  }
  return parle && !s.includes('?') ? { type: 'doute' } : { type: 'ignore' };
}

/** Une absence commence au plus tôt il y a {@link JOURS_PASSES_MAX} jours et finit au plus tard dans {@link JOURS_FUTURS_MAX} jours. */
export function dansLesLimites(p: Periode, maintenant: number): boolean {
  const aujourdhui = jourParis(maintenant);
  return p.debut >= instantParis(aujourdhui - JOURS_PASSES_MAX, 0) && p.fin <= instantParis(aujourdhui + JOURS_FUTURS_MAX, 1440);
}

/** Heure saisie dans un formulaire (« 20:00 », « 20h30 », « 20 ») → minutes après minuit, ou `null`. */
export function lireHeure(raw: string): number | null {
  const v = raw.trim();
  const r = decouper(normaliser(/^\d{1,2}$/.test(v) ? `${v}h` : v), { aujourdhui: 0, passe: false, precedent: null, motPrecedent: '' });
  if (r === 'doute' || r.lexemes.length !== 1 || r.lexemes[0].t !== 'heure') return null;
  return r.lexemes[0].min;
}

/**
 * Lit les champs du formulaire (« Du », « Au », heures facultatives). Une date
 * de formulaire accepte les mêmes écritures qu'une phrase (« 14/01 »,
 * « demain », « samedi »).
 */
export function lireFormulaire(champs: { du: string; au: string; heureDebut: string; heureFin: string }, maintenant: number, debutConnu?: number): Periode | { erreur: string } {
  const aujourdhui = jourParis(maintenant);
  const lireDate = (raw: string): SpecDate | null => {
    const r = decouper(normaliser(`le ${raw.trim()}`), { aujourdhui, passe: false, precedent: null, motPrecedent: '' });
    if (r === 'doute' || r.lexemes.length !== 1 || r.lexemes[0].t !== 'date') return null;
    return r.lexemes[0].spec;
  };
  const d1 = lireDate(champs.du);
  if (!d1) return { erreur: 'Date de début illisible. Exemples : 14/01, demain, samedi.' };
  const d2 = champs.au.trim() ? lireDate(champs.au) : undefined;
  if (d2 === null) return { erreur: 'Date de fin illisible. Exemples : 16/01, dimanche. Laisse vide pour un seul jour.' };
  const t1 = champs.heureDebut.trim() ? lireHeure(champs.heureDebut) : undefined;
  const t2 = champs.heureFin.trim() ? lireHeure(champs.heureFin) : undefined;
  if (t1 === null || t2 === null) return { erreur: 'Heure illisible. Exemples : 20:00, 20h, 20h30.' };
  const p = finaliser({ d1, d2, t1, t2 }, aujourdhui, false);
  if (!p) return { erreur: 'Cette date n\'existe pas, ou le jour et le numéro ne correspondent pas.' };
  if (p.fin <= p.debut) return { erreur: 'La fin doit être après le début.' };
  // Modifier une longue absence en cours (retour avancé…) garde un début plus ancien que la limite.
  const p0 = debutConnu != null && p.debut >= debutConnu ? { ...p, debut: Math.max(p.debut, maintenant) } : p;
  if (!dansLesLimites(p0, maintenant)) return { erreur: `Une absence commence au plus tôt il y a ${JOURS_PASSES_MAX} jours et finit au plus tard dans ${JOURS_FUTURS_MAX} jours.` };
  return p;
}
