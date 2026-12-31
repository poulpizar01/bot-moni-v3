/**
 * @file src/modules/absences.ts
 * @description Absences déclarées (salon `absences`), par formulaire ou par
 * une simple phrase écrite dans le salon (« absent de vendredi 20h à dimanche »).
 *
 * - Aucune validation : une absence compte dès qu'elle est déclarée. Déclarée
 *   en retard, elle est marquée « après coup » ; un admin peut la retirer.
 * - **Phrase** : lue par `absence-parser.ts`. Comprise, l'absence est
 *   enregistrée, une confirmation (Corriger / Annuler) remplace le message du
 *   membre et s'efface au bout de 10 min. Date incomprise : rien n'est
 *   enregistré, le message reste et le formulaire est proposé.
 * - **Curseur unique** (`absences_last_msg`) : temps réel, démarrage et
 *   reconnexion font la même chose, traiter tout ce qui suit le dernier message
 *   lu. Rien n'est donc perdu pendant un arrêt, ni compté deux fois : l'absence
 *   et le curseur sont écrits dans la même transaction.
 * - Les présences concernées, closes comprises, sont réaffichées à chaque
 *   changement (voir modules/presences.ts).
 */
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, DiscordAPIError, EmbedBuilder, LabelBuilder, MessageFlags, ModalBuilder,
  RESTJSONErrorCodes, SnowflakeUtil, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle, UserSelectMenuBuilder,
  type ButtonInteraction, type Client, type InteractionReplyOptions, type Message, type ModalSubmitInteraction,
  type StringSelectMenuInteraction, type UserSelectMenuInteraction,
} from 'discord.js';
import * as db from '../db';
import * as configStore from '../config-store';
import { JOURS_FUTURS_MAX, JOURS_PASSES_MAX, instantParis, jourParis, lireAbsence, lireFormulaire, type Periode } from '../absence-parser';
import { programmerSuppression, supprimerExpires } from '../delayed-delete';
import { fetchPagesAfter } from '../discord-fetch';
import { estMembre, isAdmin } from '../permissions';
import { upsertPanel } from '../permanent-message';
import { SerialRunner } from '../serial';
import { formatJour, formatMinutes, lister, minutesParis, presencesCorrigees, rafraichirEntre } from './presences';

const PANEL_TITLE = '🚫 Absences';
const PANEL_SETTING_KEY = 'absences_message_id';
const CURSEUR_KEY = 'absences_last_msg';
const EPHEMERES_KEY = 'absences_confirmations';
const COULEUR = 0xc2405e;
const JOUR_MS = 86_400_000;
const CONFIRMATION_MS = 10 * 60_000;
const TERMINEES_JOURS = 7;
const RAISON_MAX = 200;

// ─── AFFICHAGE ────────────────────────────────────────────────────────────────

/** « lundi 04/01 (journée entière) », « lundi 04/01 de 14:00 à 16:00 », « du lundi 04/01 20:00 au mercredi 06/01 ». */
export function formatPeriode({ debut, fin }: Periode): string {
  const [j1, j2] = [jourParis(debut), jourParis(fin - 1)];
  const [h1, h2] = [minutesParis(debut), minutesParis(fin)]; // 0 = minuit : aucune heure à préciser
  if (j1 !== j2) return `du ${formatJour(j1)}${h1 ? ` ${formatMinutes(h1)}` : ''} au ${formatJour(j2)}${h2 ? ` ${formatMinutes(h2)}` : ''}`;
  if (h1 && h2) return `${formatJour(j1)} de ${formatMinutes(h1)} à ${formatMinutes(h2)}`;
  if (h1) return `${formatJour(j1)} à partir de ${formatMinutes(h1)}`;
  return h2 ? `${formatJour(j1)} jusqu'à ${formatMinutes(h2)}` : `${formatJour(j1)} (journée entière)`;
}

const decrire = (a: db.AbsenceRow): string =>
  `${formatPeriode(a)}${a.raison ? ` : ${a.raison}` : ''}${a.apresCoup ? ' *(déclarée après coup)*' : ''}`;

/** Dernier panneau publié par guilde : le passage périodique n'édite le message que si une absence a changé de rubrique. */
const publies = new Map<string, string>();

export async function initPermanentMessage(client: Client, guildId: string, seulementSiChange = false): Promise<void> {
  const channelId = configStore.has(guildId) ? configStore.get(guildId).CHANNELS.absences : null;
  if (!channelId) return;
  try {
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel?.isSendable()) return;
    const construire = async () => {
      const now = Date.now();
      const liste = await db.getAbsencesDepuis(guildId, now - TERMINEES_JOURS * JOUR_MS);
      const champ = (name: string, l: db.AbsenceRow[]) => ({ name: `${name} (${l.length})`, value: lister(l.map(a => `<@${a.userId}> ${decrire(a)}`), '\n') });
      const embed = new EmbedBuilder().setTitle(PANEL_TITLE).setColor(COULEUR)
        .setDescription('Signale ton absence avec le bouton, ou écris-la simplement ici :\n> *absent de vendredi 20h à dimanche, week-end en famille*\n'
          + `Tu peux aussi déclarer après coup, jusqu'à ${JOURS_PASSES_MAX} jours en arrière.`)
        .addFields(
          champ('En ce moment', liste.filter(a => a.debut <= now && a.fin > now)),
          champ('À venir', liste.filter(a => a.debut > now)),
          champ('Terminées récemment', liste.filter(a => a.fin <= now).reverse()),
        );
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId('abs_signaler').setLabel('Signaler une absence').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId('abs_mes').setLabel('Mes absences').setStyle(ButtonStyle.Secondary),
      );
      return { embeds: [embed], components: [row] };
    };
    const empreinte = async () => `${channelId}${JSON.stringify((await construire()).embeds[0].toJSON())}`;
    const avant = await empreinte();
    if (seulementSiChange && publies.get(guildId) === avant) return;
    await upsertPanel(channel, guildId, PANEL_SETTING_KEY, PANEL_TITLE, construire, { enBas: true });
    publies.set(guildId, avant);
  } catch (err) {
    console.error(`[absences] initPermanentMessage(${guildId}):`, (err as Error).message);
  }
}

/** Passage périodique : confirmations arrivées à échéance, absences commencées ou terminées entre-temps. */
export async function tick(client: Client, guildId: string): Promise<void> {
  await supprimerExpires(client, guildId, EPHEMERES_KEY);
  await initPermanentMessage(client, guildId, true);
}

async function apresChangement(client: Client, guildId: string, periodes: Periode[]): Promise<void> {
  await initPermanentMessage(client, guildId);
  for (const p of periodes) await rafraichirEntre(client, guildId, p.debut, p.fin);
}

// ─── ENREGISTREMENT ───────────────────────────────────────────────────────────

/** Vrai si la période a commencé un jour antérieur, ou couvre une présence déjà passée. */
async function estApresCoup(guildId: string, p: Periode, quand: number): Promise<boolean> {
  if (p.debut < instantParis(jourParis(quand), 0)) return true;
  return p.debut < quand && (await db.getPresencesEntre(guildId, p.debut, Math.min(p.fin, quand))).length > 0;
}

async function texteConfirmation(guildId: string, absences: db.AbsenceRow[]): Promise<string> {
  let corrigees = 0;
  for (const a of absences) corrigees += await presencesCorrigees(guildId, a.userId, a.debut, a.fin);
  const suite = corrigees ? `\n${corrigees} présence${corrigees > 1 ? 's' : ''} passée${corrigees > 1 ? 's' : ''} corrigée${corrigees > 1 ? 's' : ''} en « absence déclarée ».` : '';
  const quoi = absences.length > 1 ? `${absences.length} absences enregistrées` : 'Absence enregistrée';
  return `✅ <@${absences[0].userId}> ${quoi} :\n${absences.map(a => `- ${decrire(a)}`).join('\n')}${suite}`;
}

function boutonsConfirmation(ids: number[]): ActionRowBuilder<ButtonBuilder> {
  const suffixe = ids.join('-');
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`abs_corriger:${suffixe}`).setLabel('Corriger').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`abs_annuler:${suffixe}`).setLabel(ids.length > 1 ? 'Annuler ces absences' : 'Annuler l\'absence').setStyle(ButtonStyle.Danger),
  );
}

// ─── PHRASES ÉCRITES DANS LE SALON ────────────────────────────────────────────

const lectures = new SerialRunner();

/** Traite tous les messages du salon postérieurs au curseur. Un curseur posé pour un autre salon (ou absent) repart de maintenant : l'historique d'un salon n'est jamais relu. */
export function lireSalon(client: Client, guildId: string): Promise<void> {
  return lectures.run(guildId, async () => {
    if (!configStore.has(guildId)) return;
    const channelId = configStore.get(guildId).CHANNELS.absences;
    if (!channelId) return;
    const [salonLu, dernier] = (await db.getSetting(guildId, CURSEUR_KEY))?.split(':') ?? [];
    if (salonLu !== channelId || !dernier) {
      await db.setSetting(guildId, CURSEUR_KEY, `${channelId}:${SnowflakeUtil.generate()}`);
      return;
    }
    const channel = await client.channels.fetch(channelId);
    if (!channel?.isTextBased()) return;
    for await (const page of fetchPagesAfter(channel, dernier)) {
      for (const message of page) await traiterMessage(client, guildId, message);
    }
  });
}

async function traiterMessage(client: Client, guildId: string, message: Message): Promise<void> {
  const curseur = { key: CURSEUR_KEY, value: `${message.channelId}:${message.id}` };
  const lecture = message.author.bot || message.system ? null : lireAbsence(message.content, message.createdTimestamp);
  if (!lecture || lecture.type === 'ignore' || !(await auteurEstMembre(client, guildId, message.author.id))) {
    await db.setSetting(guildId, curseur.key, curseur.value);
    return;
  }

  if (lecture.type !== 'ok') {
    await db.setSetting(guildId, curseur.key, curseur.value);
    const texte = lecture.type === 'doute'
      ? 'Je n\'ai pas compris les dates de ton absence, rien n\'est enregistré. Remplis le formulaire, ou réécris par exemple : *absent samedi de 14h à 16h*.'
      : `Rien n'est enregistré : une absence commence au plus tôt il y a ${JOURS_PASSES_MAX} jours et finit au plus tard dans ${JOURS_FUTURS_MAX} jours.`;
    await repondre(guildId, message, texte, new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId('abs_signaler').setLabel('Remplir le formulaire').setStyle(ButtonStyle.Primary)));
    return;
  }

  const raison = lecture.raison.slice(0, RAISON_MAX);
  const absences = await db.ajouterAbsences(guildId, await Promise.all(lecture.periodes.map(async p => ({
    ...p, userId: message.author.id, auteurId: message.author.id, raison, apresCoup: await estApresCoup(guildId, p, message.createdTimestamp),
  }))), curseur);
  const confirme = await repondre(guildId, message, await texteConfirmation(guildId, absences), boutonsConfirmation(absences.map(a => a.id)));
  // Le message du membre n'est retiré que si la confirmation le remplace.
  if (confirme) {
    await message.delete().catch(err => {
      if ((err as DiscordAPIError).code !== RESTJSONErrorCodes.UnknownMessage) {
        console.error(`[absences] suppression du message (${guildId}) — permission « Gérer les messages » ?`, (err as Error).message);
      }
    });
  }
  await apresChangement(client, guildId, absences);
}

async function auteurEstMembre(client: Client, guildId: string, userId: string): Promise<boolean> {
  try {
    return estMembre(guildId, await client.guilds.cache.get(guildId)!.members.fetch(userId));
  } catch (err) {
    if (err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.UnknownMember) return false;
    throw err;
  }
}

/** Réponse temporaire du bot. Un échec d'envoi est sans conséquence sur ce qui est déjà enregistré : `false`, jamais une erreur. */
async function repondre(guildId: string, message: Message, texte: string, row: ActionRowBuilder<ButtonBuilder>): Promise<boolean> {
  if (!message.channel.isSendable()) return false;
  try {
    const content = texte.includes(`<@${message.author.id}>`) ? texte : `<@${message.author.id}> ${texte}`;
    const envoye = await message.channel.send({ content, components: [row], allowedMentions: { users: [message.author.id] } });
    await programmerSuppression(guildId, EPHEMERES_KEY, envoye, Date.now() + CONFIRMATION_MS);
    return true;
  } catch (err) {
    console.error(`[absences] réponse (${guildId}):`, (err as Error).message);
    return false;
  }
}

// ─── FORMULAIRE ET LISTE ──────────────────────────────────────────────────────

function formulaire(userId: string, a?: db.AbsenceRow): ModalBuilder {
  const date = (jour: number) => new Date(jour * JOUR_MS).toISOString().slice(0, 10).split('-').reverse().join('/');
  const heure = (ms: number) => (minutesParis(ms) ? formatMinutes(minutesParis(ms)) : '');
  const [j1, j2] = a ? [jourParis(a.debut), jourParis(a.fin - 1)] : [0, 0];
  const champ = (id: string, label: string, description: string, requis: boolean, max: number, valeur = '') => {
    const input = new TextInputBuilder().setCustomId(id).setStyle(TextInputStyle.Short).setRequired(requis).setMaxLength(max);
    if (valeur) input.setValue(valeur);
    return new LabelBuilder().setLabel(label).setDescription(description).setTextInputComponent(input);
  };
  return new ModalBuilder().setCustomId(`modal_abs:${a?.id ?? 0}:${userId}`).setTitle(a ? 'Modifier l\'absence' : 'Signaler une absence').addLabelComponents(
    champ('du', 'Du', 'Exemples : 14/01, demain, samedi', true, 30, a && date(j1)),
    champ('au', 'Au (facultatif)', 'Vide = un seul jour', false, 30, a && j2 !== j1 ? date(j2) : ''),
    champ('heure_debut', 'Heure de début (facultatif)', 'Le premier jour. Vide = dès le matin', false, 10, a && heure(a.debut)),
    champ('heure_fin', 'Heure de fin (facultatif)', 'Le dernier jour. Vide = jusqu\'au soir', false, 10, a && heure(a.fin)),
    champ('raison', 'Raison (facultatif)', 'Visible par tous dans le salon', false, RAISON_MAX, a?.raison),
  );
}

/** Absences d'une personne, avec les actions de celle qui est choisie. */
async function vueAbsences(guildId: string, userId: string, admin: boolean, choisie?: number, note = '') {
  const liste = (await db.getAbsencesDepuis(guildId, Date.now() - JOURS_PASSES_MAX * JOUR_MS, userId)).slice(-25);
  const components: Array<ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder> | ActionRowBuilder<UserSelectMenuBuilder>> = [];
  if (liste.length) {
    components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder()
      .setCustomId(`abs_select_liste:${userId}`).setPlaceholder('Absence à modifier ou supprimer')
      .addOptions(liste.map(a => ({ label: formatPeriode(a).slice(0, 100), ...(a.raison ? { description: a.raison.slice(0, 100) } : {}), value: String(a.id), default: a.id === choisie })))));
  }
  const boutons = liste.some(a => a.id === choisie) ? [
    new ButtonBuilder().setCustomId(`abs_modif:${choisie}`).setLabel('Modifier').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`abs_suppr:${choisie}`).setLabel('Supprimer').setStyle(ButtonStyle.Danger),
  ] : [];
  boutons.push(new ButtonBuilder().setCustomId(`abs_ajout:${userId}`).setLabel('Ajouter').setStyle(ButtonStyle.Success));
  components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(boutons));
  if (admin) {
    components.push(new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(
      new UserSelectMenuBuilder().setCustomId('abs_select_membre').setPlaceholder('Admin : gérer les absences d\'un membre')));
  }
  const lignes = liste.map(a => `- ${a.fin <= Date.now() ? '~~' : ''}${decrire(a)}${a.fin <= Date.now() ? '~~' : ''}`);
  const content = `${note ? `${note}\n` : ''}**Absences de <@${userId}>**\n${lister(lignes, '\n').replace(/^—$/, 'Aucune absence à venir ou récente.')}`;
  return { content, components, allowedMentions: { parse: [] as never[] } };
}

// ─── INTERACTIONS ─────────────────────────────────────────────────────────────

type Interaction = ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction | UserSelectMenuInteraction;
const ephemere = (content: string): InteractionReplyOptions => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

/** Chacun gère ses propres absences ; un admin, celles de tout le monde. Répond lui-même en cas de refus. */
async function autorise(interaction: Interaction, userId: string): Promise<boolean> {
  const guildId = interaction.guildId!;
  if (isAdmin(guildId, interaction.member)) return true;
  if (interaction.user.id === userId && estMembre(guildId, interaction.member)) return true;
  await interaction.reply(ephemere(interaction.user.id === userId ? '❌ Réservé aux membres du groupe.' : '❌ Tu ne peux gérer que tes propres absences.'));
  return false;
}

const disparue = (interaction: Interaction) => interaction.reply(ephemere('❌ Cette absence n\'existe plus.'));

export async function handleButton(interaction: ButtonInteraction): Promise<void> {
  const guildId = interaction.guildId!;
  const { client, user } = interaction;
  const [action, arg] = interaction.customId.split(':');

  if (action === 'abs_signaler' || action === 'abs_ajout') {
    const cible = arg ?? user.id;
    if (await autorise(interaction, cible)) await interaction.showModal(formulaire(cible));
    return;
  }
  if (action === 'abs_mes') {
    if (await autorise(interaction, user.id)) await interaction.reply({ flags: MessageFlags.Ephemeral, ...await vueAbsences(guildId, user.id, isAdmin(guildId, interaction.member)) });
    return;
  }

  const absences = (await Promise.all((arg ?? '').split('-').map(id => db.getAbsence(guildId, Number(id) || 0)))).filter(a => a != null);
  if (!absences.length) { await disparue(interaction); return; }
  const { userId } = absences[0];
  if (!(await autorise(interaction, userId))) return;
  const admin = isAdmin(guildId, interaction.member);

  if (action === 'abs_modif' || (action === 'abs_corriger' && absences.length === 1)) {
    await interaction.showModal(formulaire(userId, absences[0]));
  } else if (action === 'abs_corriger') {
    await interaction.reply({ flags: MessageFlags.Ephemeral, ...await vueAbsences(guildId, userId, admin) });
  } else if (action === 'abs_suppr' || action === 'abs_annuler') {
    for (const a of absences) await db.supprimerAbsence(guildId, a.id);
    if (action === 'abs_suppr') await interaction.update(await vueAbsences(guildId, userId, admin, undefined, '✅ Absence supprimée.'));
    else await interaction.update({ content: `🗑️ <@${userId}> Absence annulée.`, components: [], allowedMentions: { parse: [] } });
    await apresChangement(client, guildId, absences);
  }
}

export async function handleStringSelect(interaction: StringSelectMenuInteraction): Promise<void> {
  const userId = interaction.customId.split(':')[1];
  if (!(await autorise(interaction, userId))) return;
  await interaction.update(await vueAbsences(interaction.guildId!, userId, isAdmin(interaction.guildId!, interaction.member), Number(interaction.values[0])));
}

export async function handleUserSelect(interaction: UserSelectMenuInteraction): Promise<void> {
  const userId = interaction.values[0];
  if (!(await autorise(interaction, userId))) return;
  await interaction.update(await vueAbsences(interaction.guildId!, userId, isAdmin(interaction.guildId!, interaction.member)));
}

export async function handleModal(interaction: ModalSubmitInteraction): Promise<void> {
  const guildId = interaction.guildId!;
  const { client } = interaction;
  const [, idBrut, userId] = interaction.customId.split(':');
  const id = Number(idBrut);
  if (!(await autorise(interaction, userId))) return;
  const avant = id ? await db.getAbsence(guildId, id) : null;
  if (id && avant?.userId !== userId) { await disparue(interaction); return; }
  if (!avant && !(await auteurEstMembre(client, guildId, userId))) {
    await interaction.reply(ephemere('❌ Cette personne n\'a pas le rôle membre.'));
    return;
  }

  const champ = (nom: string) => interaction.fields.getTextInputValue(nom).trim();
  const now = Date.now();
  const p = lireFormulaire({ du: champ('du'), au: champ('au'), heureDebut: champ('heure_debut'), heureFin: champ('heure_fin') }, now, avant?.debut);
  if ('erreur' in p) { await interaction.reply(ephemere(`❌ ${p.erreur}`)); return; }

  const raison = champ('raison').slice(0, RAISON_MAX);
  // Raccourcir une absence annoncée à temps ne la rend pas « après coup ».
  const apresCoup = avant && p.debut >= avant.debut && p.fin <= avant.fin ? avant.apresCoup : await estApresCoup(guildId, p, now);
  let absence: db.AbsenceRow;
  if (avant) {
    if (!(await db.modifierAbsence(guildId, id, { ...p, raison, apresCoup }))) { await disparue(interaction); return; }
    absence = { ...avant, ...p, raison, apresCoup };
  } else {
    [absence] = await db.ajouterAbsences(guildId, [{ ...p, userId, raison, apresCoup, auteurId: interaction.user.id }]);
  }

  const texte = await texteConfirmation(guildId, [absence]);
  const depuisListe = interaction.isFromMessage() && interaction.message.flags.has(MessageFlags.Ephemeral);
  if (interaction.isFromMessage() && depuisListe) {
    await interaction.update(await vueAbsences(guildId, userId, isAdmin(guildId, interaction.member), undefined, texte));
  } else if (interaction.isFromMessage() && avant) {
    await interaction.update({ content: texte, components: [boutonsConfirmation([id])], allowedMentions: { parse: [] } });
  } else {
    await interaction.reply(ephemere(texte));
  }
  await apresChangement(client, guildId, avant ? [avant, absence] : [absence]);
}
