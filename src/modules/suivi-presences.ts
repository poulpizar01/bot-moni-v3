/**
 * @file src/modules/suivi-presences.ts
 * @description Suivi des présences closes : tableau de la semaine, taux sur
 * 4 semaines, fiche d'un membre, récapitulatif posté dans le salon `bilan`.
 *
 * - **Semaine = lundi au dimanche** (décision explicite de l'utilisateur), pas
 *   la semaine de paie du dimanche 19h.
 * - **Accès** : `/presences` et le salon `bilan` pour les responsables ; un
 *   membre ne voit que sa propre fiche (bouton « Mon Suivi », API).
 * - Tout est recalculé à la lecture depuis les réponses et les absences : une
 *   absence déclarée après coup corrige le suivi, et le récapitulatif déjà
 *   posté est réécrit.
 * - **Venue** = présent ou en retard, rapporté aux présences hors absences déclarées.
 */
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags, RESTJSONErrorCodes, SlashCommandBuilder, UserSelectMenuBuilder, escapeMarkdown,
  type ButtonInteraction, type ChatInputCommandInteraction, type Client, type UserSelectMenuInteraction,
} from 'discord.js';
import * as db from '../db';
import * as configStore from '../config-store';
import { instantParis, jourParis } from '../absence-parser';
import { buildChunkedEmbeds } from '../embed-chunks';
import { isAdmin } from '../permissions';
import { upsertPanel } from '../permanent-message';
import { formatHeure, formatJour, membresAttendus, statutRetenu, type StatutRetenu } from './presences';

const COULEUR = 0xc2405e;
const SEMAINES_FICHE = 4;
const DERNIERES = 6;
const ICONES: Record<StatutRetenu, string> = { present: '✅', retard: '⏳', absent: '❌', declare: '🚫', faux_bond: '👻', muet: '❔' };
const LIBELLES: Record<StatutRetenu, string> = { present: 'présent', retard: 'en retard', absent: 'absent', declare: 'absence déclarée', faux_bond: 'dit présent, pas venu', muet: 'sans réponse' };
const LEGENDE = '-# ✅ présent · ⏳ en retard · ❌ absent · 🚫 absence déclarée · 👻 dit présent, pas venu · ❔ sans réponse · ▫️ pas encore membre\n-# Le compte ignore les absences déclarées.';

// ─── CALCUL ───────────────────────────────────────────────────────────────────

/** Lundi (numéro de jour civil) de la semaine qui contient `ms`, heure de Paris. */
export function lundiDe(ms: number): number {
  const jour = jourParis(ms);
  return jour - ((((jour + 3) % 7) + 7) % 7);
}

export interface LigneMembre {
  userId: string;
  statuts: Record<number, StatutRetenu>;
  compte: Record<StatutRetenu, number>;
  /** Présences où il est venu, sur celles où il était attendu sans absence déclarée — `taux` en %, `null` si aucune. */
  venues: number; attendues: number; taux: number | null;
}
export interface Suivi {
  presences: db.PresenceRow[];
  membres: LigneMembre[];
  arrivees: Map<string, number>;
}

/** Présences closes du lundi `lundi` et des `semaines` suivantes, membre par membre, du plus assidu au moins assidu. */
export async function lireSuivi(guildId: string, lundi: number, semaines = 1, userId?: string): Promise<Suivi> {
  const [debut, fin] = [instantParis(lundi, 0), instantParis(lundi + semaines * 7, 0)];
  const closes = (await db.getPresencesEntre(guildId, debut, fin)).filter(p => p.close);
  const [reponses, absences] = closes.length
    ? await Promise.all([db.getReponsesDe(guildId, closes.map(p => p.id), userId), db.getAbsencesDepuis(guildId, debut, userId)]) : [[], []];

  const dates = new Map(closes.map(p => [p.id, p.date]));
  const membres = new Map<string, LigneMembre>();
  const arrivees = new Map<string, number>();
  for (const r of reponses) {
    const date = dates.get(r.presenceId)!;
    const statut = statutRetenu(r, absences.some(a => a.userId === r.userId && a.debut <= date && a.fin > date));
    let m = membres.get(r.userId);
    if (!m) membres.set(r.userId, m = { userId: r.userId, statuts: {}, compte: { present: 0, retard: 0, absent: 0, declare: 0, faux_bond: 0, muet: 0 }, venues: 0, attendues: 0, taux: null });
    m.statuts[r.presenceId] = statut;
    m.compte[statut]++;
    if (statut === 'retard' && r.arrivee) arrivees.set(`${r.presenceId}:${r.userId}`, r.arrivee);
  }
  for (const m of membres.values()) {
    m.venues = m.compte.present + m.compte.retard;
    m.attendues = m.venues + m.compte.absent + m.compte.faux_bond + m.compte.muet;
    m.taux = m.attendues ? Math.round((100 * m.venues) / m.attendues) : null;
  }
  // Une personne qui n'a que des absences déclarées n'a pas de taux : classée après les autres.
  const tries = [...membres.values()].sort((a, b) => (b.taux ?? -1) - (a.taux ?? -1) || b.venues - a.venues || a.userId.localeCompare(b.userId));
  return { presences: closes, membres: tries, arrivees };
}

/** Taux de venue (tous membres confondus, ou une seule personne) semaine par semaine, de la plus ancienne à celle de `lundi`. `taux` nul : personne n'était attendu. */
export async function lireEvolution(guildId: string, lundi: number, semaines: number, userId?: string): Promise<Array<{ lundi: number; presences: number; taux: number | null }>> {
  const debut = lundi - (semaines - 1) * 7;
  const { presences, membres } = await lireSuivi(guildId, debut, semaines, userId);
  return Array.from({ length: semaines }, (_, i) => {
    const l = debut + i * 7;
    const closes = presences.filter(p => lundiDe(p.date) === l);
    const statuts = closes.flatMap(p => membres.map(m => m.statuts[p.id])).filter(s => s && s !== 'declare');
    const venues = statuts.filter(s => s === 'present' || s === 'retard').length;
    return { lundi: l, presences: closes.length, taux: statuts.length ? Math.round((100 * venues) / statuts.length) : null };
  });
}

// ─── AFFICHAGE ────────────────────────────────────────────────────────────────

const nomDe = (client: Client, guildId: string, userId: string): string => {
  const nom = client.guilds.cache.get(guildId)?.members.cache.get(userId)?.displayName;
  return nom ? escapeMarkdown(nom) : `<@${userId}>`;
};
const resume = (informations: string): string => escapeMarkdown(informations.replace(/\s+/g, ' ').slice(0, 40)) + (informations.length > 40 ? '…' : '');
const titreSemaine = (lundi: number): string => `semaine du ${formatJour(lundi)} au ${formatJour(lundi + 6)}`;

/** Deux embeds au plus, sous les 6000 caractères qu'un message peut porter au total : le récapitulatif doit rester un seul message, réécrit en place. */
const decouper = (title: string, tete: string[], lignes: string[]) =>
  buildChunkedEmbeds([{ lines: tete }, { lines: lignes }], { title, color: COULEUR, charBudget: 2700, maxEmbeds: 2 });

async function embedsSemaine(client: Client, guildId: string, lundi: number, titre: string): Promise<EmbedBuilder[]> {
  const { presences, membres } = await lireSuivi(guildId, lundi);
  if (!presences.length) return [new EmbedBuilder().setTitle(titre).setColor(COULEUR).setDescription('*Aucune présence terminée cette semaine.*')];
  const tete = [
    ...presences.map((p, i) => `**${i + 1}.** ${formatJour(jourParis(p.date))} ${formatHeure(p.date)} · ${resume(p.informations)}`),
    LEGENDE, '',
  ];
  const lignes = membres.map(m => `${presences.map(p => (m.statuts[p.id] ? ICONES[m.statuts[p.id]] : '▫️')).join('')} ${nomDe(client, guildId, m.userId)} · ${m.venues}/${m.attendues}`);
  return decouper(titre, tete, lignes);
}

async function embeds4Semaines(client: Client, guildId: string, lundi: number): Promise<EmbedBuilder[]> {
  const debut = lundi - (SEMAINES_FICHE - 1) * 7;
  const titre = `📊 Présences — du ${formatJour(debut)} au ${formatJour(lundi + 6)}`;
  const { presences, membres } = await lireSuivi(guildId, debut, SEMAINES_FICHE);
  if (!presences.length) return [new EmbedBuilder().setTitle(titre).setColor(COULEUR).setDescription('*Aucune présence terminée sur ces 4 semaines.*')];
  // Un taux sur la durée ne concerne que ceux qui font encore partie du groupe.
  const actuels = await membresAttendus(client, guildId);
  const lignes = membres.filter(m => actuels.has(m.userId)).map(m => {
    const n = Math.round((m.taux ?? 0) / 10);
    return `\`${'█'.repeat(n)}${'░'.repeat(10 - n)} ${m.taux == null ? '  — ' : `${String(m.taux).padStart(3)}%`}\` **${nomDe(client, guildId, m.userId)}** · ❌ ${m.compte.absent} · 🚫 ${m.compte.declare}${m.compte.faux_bond ? ` · 👻 ${m.compte.faux_bond}` : ''} · ❔ ${m.compte.muet}`;
  });
  const moyenne = membres.reduce((n, m) => n + m.venues, 0) / presences.length;
  const tete = [
    `**${presences.length}** présence${presences.length > 1 ? 's' : ''} · **${moyenne.toFixed(1).replace('.', ',')}** venue${moyenne >= 2 ? 's' : ''} en moyenne`,
    '-# % = venues (à l\'heure ou en retard) hors absences déclarées · ❌ absent · 🚫 absence déclarée · 👻 dit présent, pas venu · ❔ sans réponse', '',
  ];
  return decouper(titre, tete, lignes);
}

/** Fiche d'un membre sur les 4 dernières semaines, semaine en cours comprise. */
export async function embedFiche(client: Client, guildId: string, userId: string, titre = '📅 Mes Présences'): Promise<EmbedBuilder> {
  const { presences, membres: [m], arrivees } = await lireSuivi(guildId, lundiDe(Date.now()) - (SEMAINES_FICHE - 1) * 7, SEMAINES_FICHE, userId);
  const embed = new EmbedBuilder().setTitle(titre).setColor(COULEUR).setFooter({ text: `Période : ${SEMAINES_FICHE} dernières semaines, du lundi au dimanche` });
  if (!m) return embed.setDescription('*Aucune présence terminée sur la période.*');
  const dernieres = presences.filter(p => m.statuts[p.id]).slice(-DERNIERES).reverse().map(p => {
    const s = m.statuts[p.id];
    const arrivee = arrivees.get(`${p.id}:${userId}`);
    const detail = s === 'retard' && arrivee ? ` (arrivée ${formatHeure(arrivee)})` : s === 'present' ? '' : ` (${LIBELLES[s]})`;
    return `${ICONES[s]} ${formatJour(jourParis(p.date))} · ${resume(p.informations)}${detail}`;
  });
  return embed
    .setDescription(m.taux == null ? 'Uniquement des absences déclarées.' : `**${m.taux} %** de venue (${m.venues} sur ${m.attendues})`)
    .addFields(
      { name: '✅ Présent', value: String(m.compte.present), inline: true },
      { name: '⏳ En retard', value: String(m.compte.retard), inline: true },
      { name: '❌ Absent', value: `${m.compte.absent}${m.compte.declare ? ` (+ ${m.compte.declare} déclarée${m.compte.declare > 1 ? 's' : ''})` : ''}`, inline: true },
      { name: '❔ Sans réponse', value: String(m.compte.muet), inline: true },
      ...(m.compte.faux_bond ? [{ name: '👻 Dit présent, pas venu', value: String(m.compte.faux_bond), inline: true }] : []),
      { name: 'Dernières présences', value: dernieres.join('\n').slice(0, 1024) },
    );
}

// ─── RÉCAPITULATIF (salon `bilan`) ────────────────────────────────────────────

const cleRecap = (lundi: number): string => `presences_recap_${lundi}`;

/**
 * Poste ou réécrit le récapitulatif de la semaine de `lundi`. Sans présence
 * terminée, rien n'est posté. Une présence prévue plus tard dans la semaine
 * (dimanche soir) est annoncée, puis ajoutée au même message à sa clôture.
 */
export async function publierRecap(client: Client, guildId: string, lundi: number): Promise<void> {
  const channelId = configStore.get(guildId).CHANNELS.bilan;
  if (!channelId) return;
  const semaine = await db.getPresencesEntre(guildId, instantParis(lundi, 0), instantParis(lundi + 7, 0));
  if (!semaine.some(p => p.close)) return;
  // Salon supprimé : rien à publier. Toute autre erreur remonte, pour que l'étape de publication soit retentée.
  const channel = await client.channels.fetch(channelId).catch(err => {
    if ((err as { code?: unknown }).code === RESTJSONErrorCodes.UnknownChannel) return null;
    throw err;
  });
  if (!channel?.isSendable()) return;
  const titre = `📅 Présences — ${titreSemaine(lundi)}`;
  await upsertPanel(channel, guildId, cleRecap(lundi), titre, async () => {
    const embeds = await embedsSemaine(client, guildId, lundi, titre);
    const reste = (await db.getPresencesOuvertes(guildId)).filter(p => lundiDe(p.date) === lundi);
    if (reste.length) embeds[embeds.length - 1].setFooter({ text: `Sera complété après la présence de ${reste.map(p => `${formatJour(jourParis(p.date))} ${formatHeure(p.date)}`).join(', ')}` });
    return { embeds };
  });
}

/**
 * Une présence de la semaine de `date` vient d'être close, ou corrigée par une
 * absence. Avant le dimanche 19h, le récapitulatif n'est pas encore dû ; pour
 * une correction, seul un récapitulatif déjà posté est réécrit.
 */
export async function majRecap(client: Client, guildId: string, date: number, cloture: boolean): Promise<void> {
  const lundi = lundiDe(date);
  if (Date.now() < instantParis(lundi + 6, 19 * 60)) return;
  if (!cloture && !(await db.getSetting(guildId, cleRecap(lundi)))) return;
  await publierRecap(client, guildId, lundi).catch(err => console.error(`[suivi-presences] récapitulatif (${guildId}):`, (err as Error).message));
}

// ─── COMMANDE /presences ──────────────────────────────────────────────────────

type Vue = 's' | 'm';

export function getCommands() {
  return [{
    data: new SlashCommandBuilder().setName('presences').setDescription('Suivi des présences : semaine, 4 semaines, fiche d\'un membre (admin)')
      .addUserOption(o => o.setName('membre').setDescription('Ouvrir directement la fiche de ce membre')),
  }];
}

async function vueSuivi(client: Client, guildId: string, vue: Vue, lundi: number) {
  const bouton = (tag: string, v: Vue, l: number, label: string, actif = false) => new ButtonBuilder()
    .setCustomId(`suivi_vue:${tag}:${v}:${l}`).setLabel(label).setStyle(actif ? ButtonStyle.Primary : ButtonStyle.Secondary);
  return {
    embeds: vue === 's' ? await embedsSemaine(client, guildId, lundi, `📊 Présences — ${titreSemaine(lundi)}`) : await embeds4Semaines(client, guildId, lundi),
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        bouton('prec', vue, lundi - 7, '◀ Précédente'),
        bouton('sem', 's', lundi, 'Semaine', vue === 's'),
        bouton('mois', 'm', lundi, '4 semaines', vue === 'm'),
        bouton('suiv', vue, lundi + 7, 'Suivante ▶').setDisabled(lundi >= lundiDe(Date.now())),
      ),
      new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(new UserSelectMenuBuilder().setCustomId('suivi_select_membre').setPlaceholder('Fiche d\'un membre')),
    ],
  };
}

async function refuse(interaction: ChatInputCommandInteraction | ButtonInteraction | UserSelectMenuInteraction): Promise<boolean> {
  if (isAdmin(interaction.guildId!, interaction.member)) return false;
  await interaction.reply({ content: '❌ Réservé aux admins. Ta propre fiche est dans le bouton « Mon Suivi ».', flags: MessageFlags.Ephemeral });
  return true;
}

const ficheDe = (client: Client, guildId: string, userId: string) => embedFiche(client, guildId, userId, `📅 Présences — ${nomDe(client, guildId, userId)}`);

export async function handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
  if (await refuse(interaction)) return;
  const guildId = interaction.guildId!;
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const vue = await vueSuivi(interaction.client, guildId, 's', lundiDe(Date.now()));
  const cible = interaction.options.getUser('membre');
  await interaction.editReply(cible ? { ...vue, embeds: [await ficheDe(interaction.client, guildId, cible.id)] } : vue);
}

export async function handleButton(interaction: ButtonInteraction): Promise<void> {
  if (await refuse(interaction)) return;
  const [, , vue, lundi] = interaction.customId.split(':');
  await interaction.deferUpdate();
  await interaction.editReply(await vueSuivi(interaction.client, interaction.guildId!, vue as Vue, Number(lundi)));
}

export async function handleUserSelect(interaction: UserSelectMenuInteraction): Promise<void> {
  if (await refuse(interaction)) return;
  await interaction.update({ embeds: [await ficheDe(interaction.client, interaction.guildId!, interaction.values[0])] });
}
