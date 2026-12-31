/**
 * @file src/modules/presences.ts
 * @description Présences (salon `presences`) : un responsable publie une date
 * et des informations, chaque membre répond Présent / En retard / Absent avec
 * un bouton, le bot relance ceux qui n'ont pas répondu.
 *
 * - **Attendus** : les porteurs du rôle membre (`/config role set membre`).
 *   Sans ce rôle, aucune présence ne peut être publiée : le bot ne saurait pas
 *   qui relancer.
 * - **Responsables** : rôle `presences` ou admin (`permissions.peutGererPresences`).
 * - **Absence déclarée** (modules/absences.ts) : superposée à la lecture, jamais
 *   recopiée dans les réponses. Elle vaut réponse (ni ping ni message privé),
 *   sauf si la personne a explicitement répondu Présent ou En retard.
 * - **Relances** : ping par bouton ; messages privés automatiques aux horaires
 *   de `/config presence rappels`. Si plusieurs rappels sont dus (bot arrêté),
 *   un seul part. Un membre qui bloque les messages privés est mentionné dans
 *   le salon à la place.
 * - **Pointage** : une fois la présence close, un responsable signale les seuls
 *   écarts entre ce qui était annoncé et qui est venu. Sans pointage, les
 *   réponses font foi.
 * - **Message supprimé à la main** : la présence est annulée, au lieu d'être
 *   repostée ou de continuer à relancer dans le vide.
 *
 * Les boutons de réponse marchent aussi dans le message privé, où
 * l'interaction n'a pas de `guildId` : leur `customId` porte la guilde, et
 * l'appartenance au groupe est revérifiée à chaque clic.
 */
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, DiscordAPIError, EmbedBuilder, LabelBuilder, MessageFlags, ModalBuilder,
  RESTJSONErrorCodes, SlashCommandBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle, UserSelectMenuBuilder,
  type ButtonInteraction, type ChatInputCommandInteraction, type Client, type GuildMember, type InteractionReplyOptions,
  type MessageCreateOptions, type ModalSubmitInteraction, type SendableChannels, type StringSelectMenuInteraction, type UserSelectMenuInteraction,
} from 'discord.js';
import * as db from '../db';
import * as configStore from '../config-store';
import { estMembre, peutGererPresences } from '../permissions';
import { fetchMessageOrNull, findRecentByTitle, upsertPanel } from '../permanent-message';
import { SerialRunner } from '../serial';
import { instantParis, jourParis, lireHeure } from '../absence-parser';
import { getSemaineAffichee } from './planning';
import { majRecap } from './suivi-presences';

const PANEL_TITLE = '📅 Présences';
const PANEL_SETTING_KEY = 'presences_message_id';
const COULEUR = 0xc2405e;
const COULEUR_CLOSE = 0x4e5058;

const MINUTE_MS = 60_000;
const INFORMATIONS_MAX = 1000;
const JOURS_PROPOSES = 25; // plafond Discord d'un menu déroulant
const OUVERTES_MAX = 20;
const RECURRENCES_MAX = 10;
const ARRIVEES_MIN = [15, 30, 60, 90, 120];
/** Un champ d'embed est limité à 1024 caractères. */
const CHAMP_MAX = 1000;
/** Deux clics rapprochés sur « Mentionner » ne pinguent pas deux fois. */
const PING_DELAI_MS = 60_000;

const JOURS = ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];

/** Refus à montrer tel quel à l'utilisateur. */
class Refus extends Error {}

// ─── FORMATS ──────────────────────────────────────────────────────────────────

const deux = (n: number): string => String(n).padStart(2, '0');
const jourSemaine = (jour: number): number => (((jour + 3) % 7) + 7) % 7;

export function formatJour(jour: number): string {
  const d = new Date(jour * 86_400_000);
  return `${JOURS[jourSemaine(jour)]} ${deux(d.getUTCDate())}/${deux(d.getUTCMonth() + 1)}`;
}
export const formatMinutes = (min: number): string => `${deux(Math.floor(min / 60))}:${deux(min % 60)}`;

/** Minutes écoulées depuis minuit, heure de Paris. */
export function minutesParis(ms: number): number {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
  const g = (t: string) => Number(p.find(x => x.type === t)!.value);
  return g('hour') * 60 + g('minute');
}
export const formatHeure = (ms: number): string => formatMinutes(minutesParis(ms));
const formatDate = (ms: number): string => `${formatJour(jourParis(ms))} à ${formatHeure(ms)}`;

/** 90 → « 1 h 30 », 30 → « 30 min ». */
export function formatDelai(min: number): string {
  if (min < 60) return `${min} min`;
  return min % 60 ? `${Math.floor(min / 60)} h ${deux(min % 60)}` : `${min / 60} h`;
}

/** Liste séparée par `sep`, coupée avant la limite d'un champ d'embed. */
export function lister(elements: string[], sep: string): string {
  let out = '';
  for (let i = 0; i < elements.length; i++) {
    if (out.length + elements[i].length + sep.length > CHAMP_MAX) return `${out}${sep}… et ${elements.length - i} autres`;
    out += (out ? sep : '') + elements[i];
  }
  return out || '—';
}

// ─── ÉTAT D'UNE PRÉSENCE ──────────────────────────────────────────────────────

/** Discord limite la lecture complète des membres : au plus une par guilde sur cette durée, le cache suit les changements entre-temps. */
const LECTURE_MEMBRES_MS = 15 * 60_000;
const lecturesMembres = new Map<string, number>();

export async function membresAttendus(client: Client, guildId: string): Promise<Map<string, GuildMember>> {
  const roleId = configStore.get(guildId).MEMBER_ROLE_ID;
  const guild = client.guilds.cache.get(guildId);
  if (!roleId || !guild) return new Map();
  if (Date.now() - (lecturesMembres.get(guildId) ?? 0) > LECTURE_MEMBRES_MS) {
    await guild.members.fetch();
    lecturesMembres.set(guildId, Date.now());
  }
  return new Map(guild.members.cache.filter(m => !m.user.bot && m.roles.cache.has(roleId)));
}

export type StatutRetenu = 'present' | 'retard' | 'absent' | 'declare' | 'faux_bond' | 'muet';

/** Ce qui compte pour une personne : le pointage d'abord, puis venir l'emporte sur l'absence déclarée, qui l'emporte sur tout le reste. `faux_bond` : annoncé, mais pas venu. */
export function statutRetenu(r: Pick<db.PresenceReponseRow, 'statut' | 'venu'> | undefined, absenceDeclaree: boolean): StatutRetenu {
  const annonce = r?.statut === 'present' || r?.statut === 'retard';
  if (annonce && r.venu !== false) return r.statut as 'present' | 'retard';
  if (r?.venu) return 'present';
  if (absenceDeclaree) return 'declare';
  if (annonce) return 'faux_bond';
  return r?.statut === 'absent' ? 'absent' : 'muet';
}

interface Etat {
  presents: string[]; retards: Array<{ userId: string; arrivee: number | null }>;
  absents: string[]; declares: string[]; fauxBonds: string[]; muets: string[];
}

/** Réponses, absences déclarées et membres attendus réunis. Close : les attendus sont ceux inscrits à la clôture. */
async function lireEtat(client: Client, guildId: string, p: db.PresenceRow): Promise<Etat> {
  const [reponses, absentsDeclares] = await Promise.all([db.getPresenceReponses(guildId, p.id), db.getAbsentsA(guildId, p.date)]);
  const attendus = p.close || p.annulee ? reponses.map(r => r.userId) : [...(await membresAttendus(client, guildId)).keys()];
  const etat: Etat = { presents: [], retards: [], absents: [], declares: [], fauxBonds: [], muets: [] };
  const parPersonne = new Map(reponses.map(r => [r.userId, r]));
  // Répondants d'abord : l'ordre d'affichage est celui des réponses.
  for (const userId of new Set([...parPersonne.keys(), ...attendus])) {
    const r = parPersonne.get(userId);
    switch (statutRetenu(r, absentsDeclares.has(userId))) {
      case 'present': etat.presents.push(userId); break;
      case 'retard': etat.retards.push({ userId, arrivee: r!.arrivee }); break;
      case 'absent': etat.absents.push(userId); break;
      case 'declare': etat.declares.push(userId); break;
      case 'faux_bond': etat.fauxBonds.push(userId); break;
      case 'muet': etat.muets.push(userId);
    }
  }
  return etat;
}

/** Présence ouverte la plus proche, réponses et muets compris — `null` si aucune n'est lancée. */
export async function prochainePresence(client: Client, guildId: string) {
  const [p] = await db.getPresencesOuvertes(guildId);
  if (!p) return null;
  const e = await lireEtat(client, guildId, p);
  const de = (statut: StatutRetenu, ids: string[]) => ids.map(userId => ({ userId, statut, arrivee: null as number | null }));
  return {
    id: p.id, date: p.date, informations: p.informations,
    reponses: [
      ...de('present', e.presents), ...e.retards.map(r => ({ userId: r.userId, statut: 'retard' as StatutRetenu, arrivee: r.arrivee })),
      ...de('absent', e.absents), ...de('declare', e.declares), ...de('faux_bond', e.fauxBonds), ...de('muet', e.muets),
    ],
  };
}

const titreDe = (p: db.PresenceRow): string => `📅 Présence — ${formatDate(p.date)}`;
const lienDe = (guildId: string, p: db.PresenceRow): string => `https://discord.com/channels/${guildId}/${p.channelId}/${p.messageId}`;

function boutonsReponse(guildId: string, id: number): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`pres_rep:${guildId}:${id}:present`).setLabel('Présent').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`pres_rep:${guildId}:${id}:retard`).setLabel('En retard').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`pres_rep:${guildId}:${id}:absent`).setLabel('Absent').setStyle(ButtonStyle.Danger),
  );
}

async function construireMessage(client: Client, guildId: string, p: db.PresenceRow) {
  const e = await lireEtat(client, guildId, p);
  const m = (id: string) => `<@${id}>`;
  const absents = [...e.absents.map(m), ...e.declares.map(id => `${m(id)} (déclaré)`), ...e.fauxBonds.map(id => `${m(id)} (dit présent, pas venu)`)];
  const embed = new EmbedBuilder()
    .setTitle(p.annulee ? `🚫 Présence annulée — ${formatDate(p.date)}` : titreDe(p))
    .setColor(p.annulee || p.close ? COULEUR_CLOSE : COULEUR)
    .setDescription(p.informations);
  if (!p.annulee) {
    embed.addFields(
      { name: `✅ Présents (${e.presents.length})`, value: lister(e.presents.map(m), '\n'), inline: true },
      { name: `⏳ En retard (${e.retards.length})`, value: lister(e.retards.map(r => `${m(r.userId)}${r.arrivee ? ` (${formatHeure(r.arrivee)})` : ''}`), '\n'), inline: true },
      { name: `❌ Absents (${absents.length})`, value: lister(absents, '\n'), inline: true },
      { name: `Sans réponse (${e.muets.length})`, value: lister(e.muets.map(m), ', ') },
    );
  }
  const rappels = configStore.get(guildId).PRESENCE_RAPPELS;
  const auteur = client.guilds.cache.get(guildId)?.members.cache.get(p.auteurId)?.displayName;
  const pied = [
    p.close ? 'Présence terminée' : p.annulee ? null : rappels.length ? `Rappels en message privé : ${rappels.map(formatDelai).join(', ')} avant` : null,
    p.close && p.pointeePar ? 'Pointage fait' : null,
    p.recurrenceId ? 'Présence récurrente' : auteur ? `Lancée par ${auteur}` : null,
  ].filter(Boolean).join(' · ');
  if (pied) embed.setFooter({ text: pied });

  const components = p.annulee ? [] : p.close ? [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`pres_pointer:${p.id}`).setLabel('Pointer qui est venu').setStyle(ButtonStyle.Secondary)),
  ] : [
    boutonsReponse(guildId, p.id),
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`pres_ping:${p.id}`).setLabel('Mentionner les sans réponse').setEmoji('🔔').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`pres_gerer:${p.id}`).setLabel('Gérer').setStyle(ButtonStyle.Secondary),
    ),
  ];
  return { embeds: [embed], components };
}

// ─── MESSAGE D'UNE PRÉSENCE ───────────────────────────────────────────────────

const ecritures = new SerialRunner();
const enFile = new Set<string>();

async function salon(client: Client, channelId: string): Promise<SendableChannels | null> {
  const channel = await client.channels.fetch(channelId).catch(() => null);
  return channel?.isSendable() ? channel : null;
}

async function ecrireMessage(client: Client, guildId: string, id: number): Promise<void> {
  const p = await db.getPresence(guildId, id);
  if (!p) return;
  const channel = await salon(client, p.channelId);
  if (!channel) return;
  const payload = await construireMessage(client, guildId, p);
  if (p.messageId) {
    try {
      await channel.messages.edit(p.messageId, payload);
    } catch (err) {
      if (!(err instanceof DiscordAPIError) || err.code !== RESTJSONErrorCodes.UnknownMessage) throw err;
      await annulerSiMessageSupprime(client, guildId, p);
    }
    return;
  }
  if (p.close || p.annulee) return;
  // Arrêt entre la création et l'enregistrement de l'ID : le message est peut-être déjà dans le salon.
  const existant = await findRecentByTitle(channel, titreDe(p));
  const message = existant ?? await channel.send(annonce(guildId, payload));
  await db.setPresenceMessage(guildId, id, message.id);
}

function annonce(guildId: string, payload: Awaited<ReturnType<typeof construireMessage>>): MessageCreateOptions {
  const roleId = configStore.get(guildId).MEMBER_ROLE_ID!;
  return { content: `<@&${roleId}>`, ...payload, allowedMentions: { roles: [roleId] } };
}

async function annulerSiMessageSupprime(client: Client, guildId: string, p: db.PresenceRow): Promise<void> {
  if (p.close || p.annulee || !(await db.annulerPresence(guildId, p.id))) return;
  console.log(`[presences] Message de la présence ${p.id} supprimé (${guildId}) — présence annulée.`);
  await initPermanentMessage(client, guildId);
}

/** Réécrit le message d'une présence. Une rafale de réponses ne donne qu'une écriture : celle en attente lira l'état le plus récent. */
function rafraichir(client: Client, guildId: string, id: number): Promise<void> {
  const key = `${guildId}:${id}`;
  if (enFile.has(key)) return Promise.resolve();
  enFile.add(key);
  return ecritures.run(key, async () => {
    enFile.delete(key);
    await ecrireMessage(client, guildId, id);
  }).catch(err => console.error(`[presences] message ${id} (${guildId}):`, (err as Error).message));
}

/** Absence ajoutée, modifiée ou retirée sur [`debut`, `fin`[ : les présences de la période changent, closes comprises. */
export async function rafraichirEntre(client: Client, guildId: string, debut: number, fin: number): Promise<void> {
  for (const p of await db.getPresencesEntre(guildId, debut, fin)) {
    await rafraichir(client, guildId, p.id);
    if (p.close) await majRecap(client, guildId, p.date, false);
  }
}

/** Les horaires de rappel figurent au pied de chaque présence. */
export async function rafraichirOuvertes(client: Client, guildId: string): Promise<void> {
  for (const p of await db.getPresencesOuvertes(guildId)) await rafraichir(client, guildId, p.id);
}

/** Présences déjà closes de la période où cette personne comptait absente ou sans réponse : celles qu'une absence déclarée après coup corrige. */
export async function presencesCorrigees(guildId: string, userId: string, debut: number, fin: number): Promise<number> {
  let n = 0;
  for (const p of await db.getPresencesEntre(guildId, debut, fin)) {
    if (!p.close) continue;
    const r = (await db.getPresenceReponses(guildId, p.id)).find(x => x.userId === userId);
    if (r && ['absent', 'muet', 'faux_bond'].includes(statutRetenu(r, false))) n++;
  }
  return n;
}

async function publier(client: Client, guildId: string, data: { date: number; informations: string; auteurId: string; recurrenceId?: number }): Promise<db.PresenceRow> {
  const c = configStore.get(guildId);
  if (!c.CHANNELS.presences) throw new Refus('Aucun salon de présence configuré — un administrateur doit faire `/config channel set role:presences`.');
  if (!c.MEMBER_ROLE_ID) throw new Refus('Aucun rôle membre configuré — un administrateur doit faire `/config role set cible:membre`.');
  const channel = await salon(client, c.CHANNELS.presences);
  if (!channel) throw new Refus('Le salon de présence est introuvable ou le bot ne peut pas y écrire.');
  if ((await db.getPresencesOuvertes(guildId)).length >= OUVERTES_MAX) throw new Refus(`Il y a déjà ${OUVERTES_MAX} présences ouvertes.`);

  const p = await db.creerPresence(guildId, { ...data, channelId: channel.id });
  try {
    const message = await channel.send(annonce(guildId, await construireMessage(client, guildId, p)));
    await db.setPresenceMessage(guildId, p.id, message.id);
    return { ...p, messageId: message.id };
  } catch (err) {
    await db.annulerPresence(guildId, p.id);
    throw err;
  }
}

// ─── PANNEAU ──────────────────────────────────────────────────────────────────

const decrireRecurrence = (r: db.PresenceRecurrenceRow): string =>
  `${[...r.jours].sort().map(j => JOURS[j]).join(', ')} à ${formatMinutes(r.heureMin)} (publiée à ${formatMinutes(r.publicationMin)})`;

export async function initPermanentMessage(client: Client, guildId: string): Promise<void> {
  const channelId = configStore.has(guildId) ? configStore.get(guildId).CHANNELS.presences : null;
  if (!channelId) return;
  try {
    const channel = await salon(client, channelId);
    if (!channel) return;
    await upsertPanel(channel, guildId, PANEL_SETTING_KEY, PANEL_TITLE, async () => {
      const [ouvertes, recurrences] = await Promise.all([db.getPresencesOuvertes(guildId), db.getPresenceRecurrences(guildId)]);
      const embed = new EmbedBuilder().setTitle(PANEL_TITLE).setColor(COULEUR)
        .setDescription('Réponds avec les boutons sous chaque présence. Pour prévenir d\'une absence à l\'avance, passe par le salon des absences.')
        .addFields({ name: 'À venir', value: lister(ouvertes.map(p => (p.messageId ? `[${formatDate(p.date)}](${lienDe(guildId, p)})` : formatDate(p.date))), '\n') });
      if (recurrences.length) embed.addFields({ name: 'Récurrentes', value: lister(recurrences.map(r => `${r.actif ? '🔁' : '⏸️'} ${decrireRecurrence(r)}`), '\n') });
      return { embeds: [embed], components: [boutonsResponsable()] };
    }, { enBas: true });
  } catch (err) {
    console.error(`[presences] initPermanentMessage(${guildId}):`, (err as Error).message);
  }
}

function boutonsResponsable(): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId('pres_nouvelle').setLabel('Nouvelle présence').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('pres_recurrences').setLabel('Présences récurrentes').setStyle(ButtonStyle.Secondary),
  );
}

// ─── FORMULAIRES ──────────────────────────────────────────────────────────────

const champTexte = (id: string, style: TextInputStyle, max: number, valeur?: string): TextInputBuilder => {
  const t = new TextInputBuilder().setCustomId(id).setStyle(style).setRequired(true).setMaxLength(max);
  return valeur ? t.setValue(valeur) : t;
};
const champInformations = (valeur?: string): LabelBuilder => new LabelBuilder().setLabel('Informations')
  .setTextInputComponent(champTexte('informations', TextInputStyle.Paragraph, INFORMATIONS_MAX, valeur));

interface ValeursPresence { jour: number; heure?: string; informations: string }

function modalPresence(customId: string, titre: string, valeurs?: ValeursPresence): ModalBuilder {
  const aujourdhui = jourParis(Date.now());
  const choisi = valeurs?.jour ?? aujourdhui;
  const options = Array.from({ length: JOURS_PROPOSES }, (_, i) => {
    const jour = aujourdhui + i;
    const label = formatJour(jour);
    return { label: (i === 0 ? `Aujourd'hui (${label})` : i === 1 ? `Demain (${label})` : label[0].toUpperCase() + label.slice(1)), value: String(jour), default: jour === choisi };
  });
  return new ModalBuilder().setCustomId(customId).setTitle(titre).addLabelComponents(
    new LabelBuilder().setLabel('Jour').setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId('jour').setRequired(true).addOptions(options)),
    new LabelBuilder().setLabel('Heure').setDescription('Exemples : 21:00, 21h, 21h30')
      .setTextInputComponent(champTexte('heure', TextInputStyle.Short, 8, valeurs?.heure)),
    champInformations(valeurs?.informations),
  );
}

function modalRecurrence(r?: db.PresenceRecurrenceRow): ModalBuilder {
  return new ModalBuilder().setCustomId(`modal_pres_rec:${r?.id ?? 0}`).setTitle(r ? 'Modifier la récurrence' : 'Nouvelle récurrence').addLabelComponents(
    new LabelBuilder().setLabel('Jours').setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId('jours').setRequired(true)
      .setMinValues(1).setMaxValues(7).addOptions(JOURS.map((label, i) => ({ label: label[0].toUpperCase() + label.slice(1), value: String(i), default: !!r?.jours.includes(i) })))),
    new LabelBuilder().setLabel('Heure de la présence').setDescription('Exemples : 21:00, 21h, 21h30')
      .setTextInputComponent(champTexte('heure', TextInputStyle.Short, 8, r && formatMinutes(r.heureMin))),
    new LabelBuilder().setLabel('Heure de publication').setDescription('Le jour même, avant la présence')
      .setTextInputComponent(champTexte('publication', TextInputStyle.Short, 8, r ? formatMinutes(r.publicationMin) : '12:00')),
    champInformations(r?.informations),
  );
}

/** Heure d'un champ de formulaire, entre 00:00 et 23:59. */
function lireHeureJour(raw: string): number {
  const min = lireHeure(raw);
  if (min == null || min >= 1440) throw new Refus('Heure illisible. Exemples : 21:00, 21h, 21h30.');
  return min;
}

function lireDate(interaction: ModalSubmitInteraction): number {
  const jour = Number(interaction.fields.getStringSelectValues('jour')[0]);
  const aujourdhui = jourParis(Date.now());
  if (!Number.isInteger(jour) || jour < aujourdhui || jour > aujourdhui + JOURS_PROPOSES) throw new Refus('Ce jour n\'est plus proposé — rouvre le formulaire.');
  const date = instantParis(jour, lireHeureJour(interaction.fields.getTextInputValue('heure')));
  if (date <= Date.now()) throw new Refus('Cette heure est déjà passée.');
  return date;
}

function lireInformations(interaction: ModalSubmitInteraction): string {
  const v = interaction.fields.getTextInputValue('informations').trim();
  if (!v) throw new Refus('Les informations sont obligatoires.');
  return v.slice(0, INFORMATIONS_MAX);
}

// ─── INTERACTIONS ─────────────────────────────────────────────────────────────

type Interaction = ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction | UserSelectMenuInteraction | ChatInputCommandInteraction;
const ephemere = (content: string): InteractionReplyOptions => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

/** Exécute une action de responsable ; un {@link Refus} est montré tel quel, toute autre erreur remonte au routeur. */
async function enResponsable(interaction: Interaction, fn: (guildId: string) => Promise<void>): Promise<void> {
  const guildId = interaction.guildId!;
  if (!peutGererPresences(guildId, interaction.member)) {
    await interaction.reply(ephemere('❌ Réservé aux responsables des présences.'));
    return;
  }
  try {
    await fn(guildId);
  } catch (err) {
    if (!(err instanceof Refus)) throw err;
    const content = `❌ ${err.message}`;
    if (interaction.deferred) await interaction.editReply(content);
    else await interaction.reply(ephemere(content));
  }
}

/** Boutons de réponse, du salon comme du message privé (seuls à pouvoir arriver sans `guildId`). */
export const estReponse = (customId: string): boolean => customId.startsWith('pres_rep:') || customId.startsWith('pres_arr:');

async function handleReponse(interaction: ButtonInteraction): Promise<void> {
  const [type, guildId, idBrut, valeur] = interaction.customId.split(':');
  const id = Number(idBrut);
  if ((interaction.guildId && interaction.guildId !== guildId) || !configStore.has(guildId)) {
    await interaction.reply(ephemere('❌ Indisponible pour le moment, réessaie dans quelques minutes.'));
    return;
  }
  const guild = interaction.client.guilds.cache.get(guildId);
  const member = await guild?.members.fetch(interaction.user.id).catch(() => null);
  if (!member || !estMembre(guildId, member)) {
    await interaction.reply(ephemere('❌ Réservé aux membres du groupe.'));
    return;
  }
  const p = await db.getPresence(guildId, id);
  const arrivee = type === 'pres_arr' ? Number(valeur) * MINUTE_MS : null;
  const statut = type === 'pres_arr' ? 'retard' : valeur;
  const valide = p && ['present', 'retard', 'absent'].includes(statut)
    && (arrivee == null || ARRIVEES_MIN.some(m => p.date + m * MINUTE_MS === arrivee));
  if (!valide || !(await db.repondrePresence(guildId, id, member.id, statut as db.StatutReponse, arrivee))) {
    const fini = '⌛ Cette présence est terminée, annulée ou décalée : ta réponse n\'est pas enregistrée.';
    if (interaction.guildId) await interaction.reply(ephemere(fini));
    else await interaction.update({ content: fini, components: [] });
    return;
  }

  const texte = statut === 'present' ? '✅ C\'est noté : **présent**.'
    : statut === 'absent' ? '❌ C\'est noté : **absent**. Tu ne seras pas relancé.'
      : arrivee ? `⏳ C'est noté : **en retard**, arrivée vers ${formatHeure(arrivee)}.` : '⏳ C\'est noté : **en retard**. Tu arrives vers quelle heure ?';
  const heures = statut === 'retard' && !arrivee ? [new ActionRowBuilder<ButtonBuilder>().addComponents(ARRIVEES_MIN.map(m => {
    const t = p.date + m * MINUTE_MS;
    return new ButtonBuilder().setCustomId(`pres_arr:${guildId}:${id}:${t / MINUTE_MS}`).setLabel(formatHeure(t)).setStyle(ButtonStyle.Secondary);
  }))] : [];
  if (!interaction.guildId) await interaction.update({ content: texte, components: [...heures, boutonsReponse(guildId, id)] });
  else if (type === 'pres_arr') await interaction.update({ content: texte, components: [] });
  else await interaction.reply({ ...ephemere(texte), components: heures });
  await rafraichir(interaction.client, guildId, id);
}

async function presenceOuverte(guildId: string, id: number): Promise<db.PresenceRow> {
  const p = await db.getPresence(guildId, id);
  if (!p || p.close || p.annulee) throw new Refus('Cette présence est déjà terminée ou annulée.');
  return p;
}

const derniersPings = new Map<string, number>();

async function mentionner(client: Client, p: db.PresenceRow, guildId: string, userIds: string[]): Promise<void> {
  const channel = await salon(client, p.channelId);
  if (!channel) throw new Refus('Le salon de présence est introuvable.');
  for (let i = 0; i < userIds.length; i += 50) {
    const lot = userIds.slice(i, i + 50);
    const qui = lot.length > 1 ? `${lot.length} membres n'ont pas encore répondu` : '1 membre n\'a pas encore répondu';
    await channel.send({
      content: `🔔 ${qui} pour [${formatDate(p.date)}](${lienDe(guildId, p)}) : ${lot.map(id => `<@${id}>`).join(', ')}`,
      allowedMentions: { users: lot }, flags: MessageFlags.SuppressEmbeds,
    });
  }
}

export async function handleButton(interaction: ButtonInteraction): Promise<void> {
  if (estReponse(interaction.customId)) return handleReponse(interaction);
  await enResponsable(interaction, async guildId => {
    const [action, idBrut] = interaction.customId.split(':');
    const id = Number(idBrut);
    const { client } = interaction;
    switch (action) {
      case 'pres_nouvelle':
        await interaction.showModal(modalPresence('modal_pres_nouvelle', 'Nouvelle présence'));
        return;
      case 'pres_ping': {
        const p = await presenceOuverte(guildId, id);
        const key = `${guildId}:${id}`;
        if (Date.now() - (derniersPings.get(key) ?? 0) < PING_DELAI_MS) throw new Refus('Les sans réponse viennent d\'être mentionnés.');
        derniersPings.set(key, Date.now());
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
          const { muets } = await lireEtat(client, guildId, p);
          if (muets.length) await mentionner(client, p, guildId, muets);
          await interaction.editReply(muets.length ? `🔔 ${muets.length} membre(s) mentionné(s).` : '✅ Tout le monde a répondu.');
        } catch (err) {
          derniersPings.delete(key);
          throw err;
        }
        return;
      }
      case 'pres_gerer': {
        const p = await presenceOuverte(guildId, id);
        await interaction.reply({ ...ephemere(`Présence de ${formatDate(p.date)} :`), components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(`pres_modif:${id}`).setLabel('Modifier').setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId(`pres_annuler:${id}`).setLabel('Annuler la présence').setStyle(ButtonStyle.Danger),
        )] });
        return;
      }
      case 'pres_modif': {
        const p = await presenceOuverte(guildId, id);
        await interaction.showModal(modalPresence(`modal_pres_modif:${id}`, 'Modifier la présence', { jour: jourParis(p.date), heure: formatHeure(p.date), informations: p.informations }));
        return;
      }
      case 'pres_planning': {
        const objectifs = await objectifsAVenir(guildId);
        if (!objectifs.length) throw new Refus('La semaine affichée n\'a aucun objectif à venir placé sur un jour précis.');
        await interaction.reply({ ...ephemere('Pour quel objectif ?'), components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder().setCustomId('pres_select_planning').setPlaceholder('Objectif du planning').addOptions(objectifs.slice(0, 25).map(({ o, jour }) => (
            { label: `${formatJour(jour)}${o.horaire ? ` [${o.horaire}]` : ''} — ${o.titre}`.slice(0, 100), value: String(o.id) }))))] });
        return;
      }
      case 'pres_pointer':
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await interaction.editReply(await vuePointage(client, guildId, await presenceClose(guildId, id)));
        return;
      case 'pres_pointok': case 'pres_pointraz':
        await interaction.deferUpdate();
        await presenceClose(guildId, id);
        if (action === 'pres_pointraz') await db.effacerPointage(guildId, id);
        else await db.pointerPresence(guildId, id, [], true, interaction.user.id);
        await interaction.editReply(action === 'pres_pointok' ? { content: '✅ Pointage enregistré.', embeds: [], components: [] } : await vuePointage(client, guildId, await presenceClose(guildId, id)));
        await apresPointage(client, guildId, id);
        return;
      case 'pres_annuler': {
        const p = await presenceOuverte(guildId, id);
        await interaction.update({ content: `Annuler la présence de ${formatDate(p.date)} ? Plus personne ne sera relancé.`, components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(`pres_annulerok:${id}`).setLabel('Oui, annuler la présence').setStyle(ButtonStyle.Danger),
        )] });
        return;
      }
      case 'pres_annulerok':
        if (!(await db.annulerPresence(guildId, id))) throw new Refus('Cette présence est déjà terminée ou annulée.');
        await interaction.update({ content: '✅ Présence annulée.', components: [] });
        await rafraichir(client, guildId, id);
        await initPermanentMessage(client, guildId);
        return;
      case 'pres_recurrences':
        await interaction.reply({ ...ephemere(''), ...await vueRecurrences(guildId) });
        return;
      case 'pres_recajout':
        await interaction.showModal(modalRecurrence());
        return;
      case 'pres_recmodif': case 'pres_recpause': case 'pres_recsuppr': {
        const r = (await db.getPresenceRecurrences(guildId)).find(x => x.id === id);
        if (!r) throw new Refus('Cette récurrence n\'existe plus.');
        if (action === 'pres_recmodif') { await interaction.showModal(modalRecurrence(r)); return; }
        if (action === 'pres_recpause') await db.modifierPresenceRecurrence(guildId, id, { actif: !r.actif });
        else await db.supprimerPresenceRecurrence(guildId, id);
        await interaction.update(await vueRecurrences(guildId, action === 'pres_recpause' ? id : undefined));
        await initPermanentMessage(client, guildId);
      }
    }
  });
}

/** Liste des récurrences, avec les actions de celle qui est choisie. */
async function vueRecurrences(guildId: string, choisie?: number) {
  const list = await db.getPresenceRecurrences(guildId);
  const components: Array<ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>> = [];
  if (list.length) {
    components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder()
      .setCustomId('pres_select_rec').setPlaceholder('Récurrence à modifier')
      .addOptions(list.slice(0, 25).map(r => ({ label: decrireRecurrence(r).slice(0, 100), description: r.informations.replace(/\s+/g, ' ').slice(0, 100), value: String(r.id), default: r.id === choisie })))));
  }
  const r = list.find(x => x.id === choisie);
  const boutons = r ? [
    new ButtonBuilder().setCustomId(`pres_recmodif:${r.id}`).setLabel('Modifier').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`pres_recpause:${r.id}`).setLabel(r.actif ? 'Mettre en pause' : 'Reprendre').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`pres_recsuppr:${r.id}`).setLabel('Supprimer').setStyle(ButtonStyle.Danger),
  ] : [];
  if (list.length < RECURRENCES_MAX) boutons.push(new ButtonBuilder().setCustomId('pres_recajout').setLabel('Ajouter').setStyle(ButtonStyle.Success));
  if (boutons.length) components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(boutons));
  const lignes = list.map(x => `${x.actif ? '🔁' : '⏸️'} ${decrireRecurrence(x)}`);
  return { content: `**Présences récurrentes**\n${lignes.join('\n') || 'Aucune pour le moment.'}\n-# Une modification ne touche pas les présences déjà publiées.`, components };
}

// ─── DEPUIS LE PLANNING ───────────────────────────────────────────────────────

/** Objectifs de la semaine affichée par le planning, placés sur un jour que le formulaire peut proposer. */
async function objectifsAVenir(guildId: string): Promise<Array<{ o: db.PlanningRow; jour: number }>> {
  const aujourdhui = jourParis(Date.now());
  return (await db.getPlanningsForWeek(guildId, await getSemaineAffichee(guildId)))
    .flatMap(o => (o.jour == null ? [] : [{ o, jour: jourObjectif(o) }]))
    .filter(({ jour }) => jour >= aujourdhui && jour < aujourdhui + JOURS_PROPOSES);
}

/** La semaine du planning s'ouvre le dimanche à 19h : son lundi est le lendemain. */
const jourObjectif = (o: db.PlanningRow): number => jourParis(o.weekStart) + 1 + o.jour!;

/** L'horaire d'un objectif est libre (« 21h-23h », « vers 21h30 ») : sa première heure, ou rien si elle n'est pas claire. */
function heureObjectif(horaire: string | null): string | undefined {
  const brut = /\d{1,2}\s*[h:]\s*(?:\d{2})?/i.exec(horaire ?? '')?.[0].trim();
  const min = brut ? lireHeure(brut) : null;
  return min != null && min < 1440 ? formatMinutes(min) : undefined;
}

// ─── POINTAGE ─────────────────────────────────────────────────────────────────

async function presenceClose(guildId: string, id: number): Promise<db.PresenceRow> {
  const p = await db.getPresence(guildId, id);
  if (!p?.close) throw new Refus('Le pointage se fait une fois la présence terminée.');
  return p;
}

async function vuePointage(client: Client, guildId: string, p: db.PresenceRow) {
  const e = await lireEtat(client, guildId, p);
  const venus = [...e.presents, ...e.retards.map(r => r.userId)];
  const m = (id: string) => `<@${id}>`;
  const menu = (id: string, placeholder: string) => new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(
    new UserSelectMenuBuilder().setCustomId(`${id}:${p.id}`).setPlaceholder(placeholder).setMinValues(1).setMaxValues(25));
  return {
    embeds: [new EmbedBuilder().setTitle(`Pointage — ${formatDate(p.date)}`).setColor(COULEUR)
      .setDescription('Sans correction, chacun compte comme il a répondu : signale seulement les différences. Chaque choix est enregistré tout de suite ; l\'autre menu permet de revenir en arrière.')
      .addFields(
        { name: `Venus (${venus.length})`, value: lister(venus.map(m), ', ') },
        { name: `Dit présent, pas venu (${e.fauxBonds.length})`, value: lister(e.fauxBonds.map(m), ', ') },
      )],
    components: [
      menu('pres_select_venu', 'Est venu sans l\'avoir annoncé'),
      menu('pres_select_pasvenu', 'N\'est pas venu alors qu\'il s\'était dit présent'),
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`pres_pointok:${p.id}`).setLabel('Tout est juste').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`pres_pointraz:${p.id}`).setLabel('Effacer le pointage').setStyle(ButtonStyle.Secondary),
      ),
    ],
  };
}

async function apresPointage(client: Client, guildId: string, id: number): Promise<void> {
  const p = await db.getPresence(guildId, id);
  if (!p) return;
  await rafraichir(client, guildId, id);
  await majRecap(client, guildId, p.date, false);
}

export async function handleUserSelect(interaction: UserSelectMenuInteraction): Promise<void> {
  await enResponsable(interaction, async guildId => {
    const [action, idBrut] = interaction.customId.split(':');
    const id = Number(idBrut);
    const { client } = interaction;
    await interaction.deferUpdate();
    const p = await presenceClose(guildId, id);
    // Quelqu'un qui a répondu puis quitté le groupe reste pointable ; un inconnu, un bot ou un invité, non.
    const connus = new Set([...(await membresAttendus(client, guildId)).keys(), ...(await db.getPresenceReponses(guildId, id)).map(r => r.userId)]);
    const choisis = interaction.values.filter(u => connus.has(u));
    if (choisis.length) await db.pointerPresence(guildId, id, choisis, action === 'pres_select_venu', interaction.user.id);
    const ignores = interaction.values.length - choisis.length;
    await interaction.editReply({ content: ignores ? `⚠️ ${ignores} personne(s) ignorée(s) : pas membre du groupe.` : '', ...await vuePointage(client, guildId, p) });
    if (choisis.length) await apresPointage(client, guildId, id);
  });
}

export async function handleStringSelect(interaction: StringSelectMenuInteraction): Promise<void> {
  await enResponsable(interaction, async guildId => {
    if (interaction.customId === 'pres_select_planning') {
      const choix = (await objectifsAVenir(guildId)).find(({ o }) => o.id === Number(interaction.values[0]));
      if (!choix) throw new Refus('Cet objectif n\'existe plus ou est passé.');
      const { o, jour } = choix;
      await interaction.showModal(modalPresence('modal_pres_nouvelle', 'Nouvelle présence', {
        jour, heure: heureObjectif(o.horaire), informations: o.description ? `${o.titre}\n${o.description}` : o.titre,
      }));
      return;
    }
    await interaction.update(await vueRecurrences(guildId, Number(interaction.values[0])));
  });
}

export async function handleModal(interaction: ModalSubmitInteraction): Promise<void> {
  await enResponsable(interaction, async guildId => {
    const [type, idBrut] = interaction.customId.split(':');
    const id = Number(idBrut);
    const { client } = interaction;

    if (type === 'modal_pres_rec') {
      const jours = [...new Set(interaction.fields.getStringSelectValues('jours').map(Number))].filter(j => Number.isInteger(j) && j >= 0 && j < 7).sort();
      if (!jours.length) throw new Refus('Choisis au moins un jour.');
      const data = {
        jours, informations: lireInformations(interaction),
        heureMin: lireHeureJour(interaction.fields.getTextInputValue('heure')),
        publicationMin: lireHeureJour(interaction.fields.getTextInputValue('publication')),
      };
      if (data.publicationMin >= data.heureMin) throw new Refus('La publication doit avoir lieu avant l\'heure de la présence, le jour même.');
      if (id) {
        if (!(await db.modifierPresenceRecurrence(guildId, id, data))) throw new Refus('Cette récurrence n\'existe plus.');
      } else {
        if ((await db.getPresenceRecurrences(guildId)).length >= RECURRENCES_MAX) throw new Refus(`Au plus ${RECURRENCES_MAX} récurrences.`);
        await db.creerPresenceRecurrence(guildId, { ...data, auteurId: interaction.user.id });
      }
      await interaction.reply({ ...ephemere(''), ...await vueRecurrences(guildId) });
      await initPermanentMessage(client, guildId);
      return;
    }

    const date = lireDate(interaction);
    const informations = lireInformations(interaction);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (type === 'modal_pres_modif') {
      const avant = await presenceOuverte(guildId, id);
      if (!(await db.modifierPresence(guildId, id, { date, informations }))) throw new Refus('Cette présence est déjà terminée ou annulée.');
      await interaction.editReply('✅ Présence modifiée.');
      await rafraichir(client, guildId, id);
      if (avant.date !== date) await annoncerReport(client, guildId, avant, date);
    } else {
      const p = await publier(client, guildId, { date, informations, auteurId: interaction.user.id });
      await interaction.editReply(`✅ Présence publiée : ${lienDe(guildId, p)}`);
    }
    await initPermanentMessage(client, guildId);
  });
}

/** Les réponses déjà données sont conservées : tout le monde doit savoir que l'heure a changé. */
async function annoncerReport(client: Client, guildId: string, avant: db.PresenceRow, date: number): Promise<void> {
  const roleId = configStore.get(guildId).MEMBER_ROLE_ID;
  const channel = await salon(client, avant.channelId);
  if (!channel || !roleId) return;
  await channel.send({
    content: `🕒 <@&${roleId}> La présence de ${formatDate(avant.date)} est décalée à **[${formatDate(date)}](${lienDe(guildId, avant)})**. Change ta réponse si besoin.`,
    allowedMentions: { roles: [roleId] }, flags: MessageFlags.SuppressEmbeds,
  });
}

// ─── COMMANDE ─────────────────────────────────────────────────────────────────

export function getCommands() {
  return [{
    data: new SlashCommandBuilder().setName('presence').setDescription('Lancer une présence ou gérer les présences récurrentes')
      .addSubcommand(s => s.setName('nouvelle').setDescription('Publier une nouvelle présence'))
      .addSubcommand(s => s.setName('recurrentes').setDescription('Voir et modifier les présences récurrentes')),
  }];
}

export async function handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
  await enResponsable(interaction, async guildId => {
    if (interaction.options.getSubcommand() === 'nouvelle') await interaction.showModal(modalPresence('modal_pres_nouvelle', 'Nouvelle présence'));
    else await interaction.reply({ ...ephemere(''), ...await vueRecurrences(guildId) });
  });
}

// ─── CRON (chaque minute) ─────────────────────────────────────────────────────

const enCours = new Set<string>();

/** Publie les récurrences dues, clôt les présences passées, envoie les rappels dus. Un passage peut durer plus d'une minute (messages privés un par un) : jamais deux à la fois. */
export async function tick(client: Client, guildId: string): Promise<void> {
  if (enCours.has(guildId)) return;
  enCours.add(guildId);
  try {
    await publierRecurrences(client, guildId);
    let changement = false;
    for (const p of await db.getPresencesOuvertes(guildId)) {
      try {
        if (p.date <= Date.now()) {
          const attendus = [...(await membresAttendus(client, guildId)).keys()];
          if (await db.cloturerPresence(guildId, p.id, attendus)) {
            changement = true;
            await rafraichir(client, guildId, p.id);
            await majRecap(client, guildId, p.date, true);
          }
        } else if (p.messageId) await envoyerRappel(client, guildId, p);
        // Publication interrompue : la minute laisse à celle en cours le temps d'enregistrer son message.
        else if (Date.now() - p.createdAt > MINUTE_MS) await rafraichir(client, guildId, p.id);
      } catch (err) {
        console.error(`[presences] présence ${p.id} (${guildId}):`, (err as Error).message);
      }
    }
    if (changement) await initPermanentMessage(client, guildId);
  } finally {
    enCours.delete(guildId);
  }
}

async function publierRecurrences(client: Client, guildId: string): Promise<void> {
  const now = Date.now();
  const jour = jourParis(now);
  let publiee = false;
  for (const r of await db.getPresenceRecurrences(guildId)) {
    if (!r.actif || !r.jours.includes(jourSemaine(jour))) continue;
    const date = instantParis(jour, r.heureMin);
    if (now < instantParis(jour, r.publicationMin) || now >= date) continue;
    // Comparé au jour, pas à l'heure : modifier l'heure d'une récurrence déjà publiée aujourd'hui n'en publie pas une seconde.
    if (r.derniereDate != null && jourParis(r.derniereDate) >= jour) continue;
    if (!(await db.reserverRecurrence(guildId, r.id, date))) continue;
    try {
      await publier(client, guildId, { date, informations: r.informations, auteurId: r.auteurId, recurrenceId: r.id });
      publiee = true;
    } catch (err) {
      await db.libererRecurrence(guildId, r.id, date, r.derniereDate);
      console.error(`[presences] récurrence ${r.id} (${guildId}):`, (err as Error).message);
    }
  }
  if (publiee) await initPermanentMessage(client, guildId);
}

async function envoyerRappel(client: Client, guildId: string, p: db.PresenceRow): Promise<void> {
  const now = Date.now();
  const du = configStore.get(guildId).PRESENCE_RAPPELS.some(min => {
    const t = p.date - min * MINUTE_MS;
    return t > p.rappelsJusqua && t <= now;
  });
  if (!du) return;
  const channel = await salon(client, p.channelId);
  if (!channel) return;
  if (!(await fetchMessageOrNull(channel, p.messageId!))) return annulerSiMessageSupprime(client, guildId, p);
  const attendus = await membresAttendus(client, guildId);
  const { muets } = await lireEtat(client, guildId, p);
  if (!(await db.reserverRappel(guildId, p.id, p.rappelsJusqua, now)) || !muets.length) return;

  const guild = client.guilds.cache.get(guildId);
  const embed = new EmbedBuilder().setTitle('🔔 Tu n\'as pas encore répondu').setColor(COULEUR)
    .setDescription(`**Présence de ${formatDate(p.date)}** (<t:${Math.floor(p.date / 1000)}:R>)\n${p.informations}`)
    .setFooter({ text: guild?.name ?? 'Présences' });
  const boutons = boutonsReponse(guildId, p.id)
    .addComponents(new ButtonBuilder().setLabel('Voir la présence').setStyle(ButtonStyle.Link).setURL(lienDe(guildId, p)));
  const injoignables: string[] = [];
  for (const userId of muets) {
    try {
      await attendus.get(userId)?.send({ embeds: [embed], components: [boutons] });
    } catch (err) {
      injoignables.push(userId);
      if (!(err instanceof DiscordAPIError) || err.code !== RESTJSONErrorCodes.CannotSendMessagesToThisUser) {
        console.error(`[presences] message privé à ${userId} (${guildId}):`, (err as Error).message);
      }
    }
  }
  if (injoignables.length) await mentionner(client, p, guildId, injoignables);
}
