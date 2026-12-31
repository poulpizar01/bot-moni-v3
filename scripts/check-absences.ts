/**
 * @file scripts/check-absences.ts
 * @description Non-régression de la lecture des absences écrites en phrase
 * (`src/absence-parser.ts`). Formulations calquées sur celles réellement
 * utilisées dans un salon d'absences : abréviations, fautes, « retour
 * dimanche », numéros de jour sans mois… Sans base ni Discord.
 *
 * Lancer : `npx tsx scripts/check-absences.ts`.
 */
import { lireAbsence, lireFormulaire } from '../src/absence-parser';
import { parisWallToUtc } from '../src/paris-time';

/** Jeudi 31/12/2026 à 15h, sauf mention contraire. */
const MAINTENANT = parisWallToUtc(2026, 11, 31, 15);

const fmt = (ms: number) => {
  const p = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
  const g = (t: string) => p.find(x => x.type === t)!.value;
  return `${g('day')}/${g('month')} ${g('hour')}:${g('minute')}`;
};

/** [phrase, périodes attendues ou type de refus, raison attendue]. Fin exclue : une journée entière finit à 00:00 le lendemain. */
const CAS: Array<[string, string, string?]> = [
  ["absent aujourd'hui 14h-16h", '31/12 14:00 > 31/12 16:00'],
  ["absent aujourd'hui 14-16h", '31/12 14:00 > 31/12 16:00'],
  ["absent aujourd'hui de 14:00 à 16:00", '31/12 14:00 > 31/12 16:00'],
  ["absent aujourd'hui 14h/16h", '31/12 14:00 > 31/12 16:00'],
  ['pas là samedi', '02/01 00:00 > 03/01 00:00'],
  ['abscent lundi et mardi, boulot', '04/01 00:00 > 06/01 00:00', 'boulot'],
  ['absent lundi et jeudi', '04/01 00:00 > 05/01 00:00 | 07/01 00:00 > 08/01 00:00'],
  ['absent de vendredi 20h à dimanche midi', '01/01 20:00 > 03/01 12:00'],
  ['pas dispo demain avant 22h', '01/01 00:00 > 01/01 22:00'],
  ["j'étais pas là mardi dernier", '29/12 00:00 > 30/12 00:00'],
  ["j'étais pas là mardi", '29/12 00:00 > 30/12 00:00'],
  ['je reviens lundi', '31/12 00:00 > 04/01 00:00'],
  ['pas dispo du 14 au 16, examens', '14/01 00:00 > 17/01 00:00', 'examens'],
  ['absent ce soir à partir de 22h', '31/12 22:00 > 01/01 00:00'],
  ['absent à partir de 22h ce soir', '31/12 22:00 > 01/01 00:00'],
  ['absent ce soir de 20h à 2h', '31/12 20:00 > 01/01 02:00'],
  ['pas la ce soir jusqu\'à 22h30', '31/12 18:00 > 31/12 22:30'],
  ['absent demain à neuf heures du soir', '01/01 21:00 > 02/01 00:00'],
  ['abssent demian', '01/01 00:00 > 02/01 00:00'],
  ['absent samdi 2 janvié', '02/01 00:00 > 03/01 00:00'],
  ['absent le quatorze janvier', '14/01 00:00 > 15/01 00:00'],
  ['absente 14.01.27', '14/01 00:00 > 15/01 00:00'],
  ['absent 14-01', '14/01 00:00 > 15/01 00:00'],
  ['absent 14-1', '14/01 00:00 > 15/01 00:00'],
  ['absent 5-7', 'doute'],
  ['absent le 1er février', '01/02 00:00 > 02/02 00:00'],
  ['absent hier, malade', '30/12 00:00 > 31/12 00:00', 'malade'],
  ['absent ce week-end boulot', '02/01 00:00 > 04/01 00:00', 'boulot'],
  ['absent la semaine prochaine', '04/01 00:00 > 11/01 00:00'],
  ['absent pendant 3 jours', '31/12 00:00 > 03/01 00:00'],
  ['absent 2 semaine a partir de demain', '01/01 00:00 > 15/01 00:00'],
  ['ven 8 - mar 12', '08/01 00:00 > 13/01 00:00'],
  ['VENDREDI 8 TO LUNDI 11', '08/01 00:00 > 12/01 00:00'],
  ['samedi retour dimanche', '02/01 00:00 > 03/01 00:00'],
  ['vendredi 8 soir - retour dimanche 10 soir', '08/01 18:00 > 10/01 18:00'],
  ['samedi 2 a partir de 17h a dimanche 3 a 15h', '02/01 17:00 > 03/01 15:00'],
  ['Pas là ces 3 soirs (je bosse de nuit)', '31/12 18:00 > 01/01 00:00 | 01/01 18:00 > 02/01 00:00 | 02/01 18:00 > 03/01 00:00', 'je bosse de nuit'],
  ["Absent jusqu'à demain, retour demain", '31/12 00:00 > 01/01 00:00'],
  ['Absents demain toute la journée et soirée', '01/01 00:00 > 02/01 00:00'],
  ['Pas dispo ce soir je revien que demain bonne soirée les copains', '31/12 18:00 > 01/01 00:00', ''],
  ['absent aujourd\'hui mais la chaleur est insupportable', '31/12 00:00 > 01/01 00:00'],
  // Doute : jamais d'enregistrement deviné.
  ['Absent toute la semaine sauf mardi', 'doute'],
  ['absent samedi (peut être retour samedi soir)', 'doute'],
  ['je serai pas trop là ces prochains temps', 'doute'],
  ['je serais la que vendredi', 'ignore'],
  ['absent samedi 8 janvier 2027 enfin samedi 9 ou 10', 'doute'],
  ['absent samedi 7', 'doute'],
  ['dispo samedi', 'ignore'],
  ['absent lundi mais là mardi', 'doute'],
  ['<@123456789012345678> absent ce soir', 'doute'],
  ['absent 45/01', 'doute'],
  ['absent le 10/12', 'hors_limites'],
  // Discussion : aucune réponse.
  ['ce soir on fait quoi', 'ignore'],
  ['absent ce soir ?', 'ignore'],
  ['Joyeux anniversaire !!!!', 'ignore'],
  ['Ça sent les vacances ça profite', 'ignore'],
  ['mais t\'es malade', 'ignore'],
];

let echecs = 0;
const verifier = (nom: string, obtenu: string, attendu: string) => {
  if (obtenu === attendu) return;
  echecs++;
  console.error(`❌ ${nom}\n   attendu : ${attendu}\n   obtenu  : ${obtenu}`);
};

for (const [phrase, attendu, raison] of CAS) {
  const r = lireAbsence(phrase, MAINTENANT);
  verifier(phrase, r.type === 'ok' ? r.periodes.map(p => `${fmt(p.debut)} > ${fmt(p.fin)}`).join(' | ') : r.type, attendu);
  if (raison !== undefined && r.type === 'ok') verifier(`${phrase} (raison)`, r.raison, raison);
}

const FORMULAIRE: Array<[[string, string, string, string], string]> = [
  [['30/12', '', '20:00', ''], '30/12 20:00 > 31/12 00:00'],
  [['14/01', '16/01', '', ''], '14/01 00:00 > 17/01 00:00'],
  [['14/01/2027', '16', '18h', '12h'], '14/01 18:00 > 16/01 12:00'],
  [['samedi', '', '22', '2'], '02/01 22:00 > 03/01 02:00'],
  [['16/01', '14/01', '', ''], 'erreur'],
  [['1/12', '', '', ''], 'erreur'],
  [['31/02', '', '', ''], 'erreur'],
  [['bientôt', '', '', ''], 'erreur'],
  [['14/01', '', '25:00', ''], 'erreur'],
];
for (const [[du, au, heureDebut, heureFin], attendu] of FORMULAIRE) {
  const r = lireFormulaire({ du, au, heureDebut, heureFin }, MAINTENANT);
  verifier(`formulaire ${JSON.stringify([du, au, heureDebut, heureFin])}`, 'erreur' in r ? 'erreur' : `${fmt(r.debut)} > ${fmt(r.fin)}`, attendu);
}

// Passage à l'heure d'été (dimanche 28/03/2027, journée de 23 h).
const ete = lireAbsence('absent dimanche', parisWallToUtc(2027, 2, 26, 12));
verifier('heure d\'été', ete.type === 'ok' ? String((ete.periodes[0].fin - ete.periodes[0].debut) / 3_600_000) : ete.type, '23');

if (echecs) { console.error(`\n${echecs} échec(s).`); process.exit(1); }
console.log(`✅ ${CAS.length + FORMULAIRE.length + 1} lectures d'absence conformes.`);
