/**
 * @file src/delayed-delete.ts
 * @description Suppression différée de messages du bot. L'échéance est gardée
 * en base (un `Setting` JSON par usage) et traitée par un cron, jamais par un
 * minuteur en mémoire qu'un redémarrage ferait oublier.
 */
import type { Client, Message } from 'discord.js';
import * as db from './db';
import { SerialRunner } from './serial';

interface EnAttente { channelId: string; messageId: string; deleteAt: number }

/** Les lectures-écritures d'une même liste passent une par une. */
const files = new SerialRunner();

async function lire(guildId: string, key: string): Promise<EnAttente[]> {
  const raw = await db.getSetting(guildId, key);
  if (!raw) return [];
  try { return JSON.parse(raw) as EnAttente[]; } catch { return []; }
}

export async function programmerSuppression(guildId: string, key: string, message: Message, deleteAt: number): Promise<void> {
  await files.run(`${guildId}:${key}`, async () => {
    const list = await lire(guildId, key);
    list.push({ channelId: message.channelId, messageId: message.id, deleteAt });
    await db.setSetting(guildId, key, JSON.stringify(list));
  });
}

/** Supprime les messages arrivés à échéance. Un message déjà effacé à la main compte comme supprimé ; une autre erreur le garde pour le passage suivant. */
export async function supprimerExpires(client: Client, guildId: string, key: string): Promise<void> {
  await files.run(`${guildId}:${key}`, async () => {
    const list = await lire(guildId, key);
    if (!list.length) return;
    const now = Date.now();
    const restants: EnAttente[] = [];
    for (const m of list) {
      if (m.deleteAt > now) { restants.push(m); continue; }
      try {
        const channel = await client.channels.fetch(m.channelId).catch(() => null);
        if (channel?.isTextBased()) await channel.messages.delete(m.messageId);
      } catch (err) {
        const code = (err as { code?: number }).code;
        if (code !== 10008 && code !== 10003) restants.push(m); // message ou salon inconnu : rien à supprimer
      }
    }
    if (restants.length === list.length) return;
    if (restants.length) await db.setSetting(guildId, key, JSON.stringify(restants));
    else await db.deleteSetting(guildId, key);
  });
}
