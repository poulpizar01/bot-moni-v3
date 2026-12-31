/**
 * @file src/permanent-message.ts
 * @description Création/édition des messages permanents (Stock Général,
 * panneau d'activités, armurerie, taxes, documentation) et des publications
 * à ne jamais poster deux fois, partagées par tous les modules.
 *
 * Un message permanent est retrouvé par son ID stocké en base, puis, à
 * défaut, par le titre de son embed parmi les derniers messages du salon :
 * un arrêt du process entre l'envoi et l'écriture de l'ID ne laisse donc pas
 * un panneau orphelin doublé d'un second. Seule l'erreur Discord "message
 * inconnu" vaut suppression — une erreur passagère (5xx, timeout) remonte à
 * l'appelant au lieu de faire recréer un panneau qui existe toujours. Les
 * rafraîchissements d'un même panneau sont exécutés l'un après l'autre.
 */
import { DiscordAPIError, RESTJSONErrorCodes, type Message, type SendableChannels, type BaseMessageOptions } from 'discord.js';
import * as db from './db';
import { SerialRunner } from './serial';

const RECENT_MESSAGES_SCANNED = 50;

const panels = new SerialRunner();

/** Récupère un message par ID — `null` s'il a été supprimé, erreur propagée dans tous les autres cas. */
export async function fetchMessageOrNull(channel: SendableChannels, messageId: string): Promise<Message | null> {
  try {
    return await channel.messages.fetch(messageId);
  } catch (err) {
    if (err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.UnknownMessage) return null;
    throw err;
  }
}

/** Dernier message du bot dans le salon dont le premier embed porte ce titre, ou `null`. */
export async function findRecentByTitle(channel: SendableChannels, title: string): Promise<Message | null> {
  const recent = await channel.messages.fetch({ limit: RECENT_MESSAGES_SCANNED });
  return recent.find(m => m.author.id === channel.client.user.id && m.embeds[0]?.title === title) ?? null;
}

/**
 * Édite le message permanent identifié par `settingKey` (ID stocké) ou par
 * `title` (titre de son premier embed), ou le crée s'il n'existe plus.
 * `build` est appelé au moment de l'écriture, pas à la mise en file : le
 * contenu publié reflète l'état le plus récent.
 *
 * `enBas` : si d'autres messages ont été postés depuis, le panneau est supprimé
 * puis reposté en dernier. Supprimé D'ABORD : un arrêt entre les deux le fait
 * recréer au passage suivant, alors que l'ordre inverse laisserait deux panneaux.
 */
export function upsertPanel(
  channel: SendableChannels, guildId: string, settingKey: string, title: string, build: () => Promise<BaseMessageOptions>,
  { enBas = false }: { enBas?: boolean } = {},
): Promise<void> {
  return panels.run(`${guildId}:${settingKey}`, async () => {
    const payload = await build();
    const storedId = await db.getSetting(guildId, settingKey);
    let message = storedId ? await fetchMessageOrNull(channel, storedId) : null;

    if (!message) {
      message = await findRecentByTitle(channel, title);
      if (message) await db.setSetting(guildId, settingKey, message.id);
    }

    if (message) {
      const dernier = enBas ? (await channel.messages.fetch({ limit: 1 })).first() : null;
      if (!dernier || dernier.id === message.id) {
        await message.edit(payload);
        return;
      }
      await channel.messages.delete(message.id);
    }
    const created = await channel.send(payload);
    await db.setSetting(guildId, settingKey, created.id);
  });
}

const DELAI_REDESCENTE_MS = 5_000;
const redescentes = new Map<string, NodeJS.Timeout>();

/** Un message vient d'arriver sous un panneau `enBas` : `rafraichir` est appelé une fois le salon redevenu calme, pas à chaque message d'une conversation. */
export function programmerRedescente(channelId: string, rafraichir: () => Promise<void>): void {
  clearTimeout(redescentes.get(channelId));
  redescentes.set(channelId, setTimeout(() => {
    redescentes.delete(channelId);
    void rafraichir().catch(err => console.error(`[permanent-message] redescente (${channelId}) :`, (err as Error).message));
  }, DELAI_REDESCENTE_MS));
}

/**
 * Poste une publication (bilan, paie…) sauf si un message du bot portant le
 * même titre figure déjà parmi les derniers du salon : un arrêt entre l'envoi
 * et l'enregistrement de l'étape ne la fait pas reposter. Une publication en
 * plusieurs messages est reconnue par le titre de son premier.
 */
export async function sendOnce(channel: SendableChannels, messages: BaseMessageOptions[], title: string): Promise<void> {
  if (await findRecentByTitle(channel, title)) return;
  for (const message of messages) await channel.send(message);
}
