/**
 * @file src/api/routes/presences.ts
 * @description Lecture seule des présences, même règle d'accès que sur
 * Discord : un admin voit tout le groupe, un membre seulement sa propre ligne.
 * Le suivi (`/`, `/:userId`) ne porte que sur les présences closes ; `/avenir`
 * donne la prochaine présence ouverte et les absents du moment.
 *
 * `?week=` désigne ici la semaine ISO telle quelle, du lundi au dimanche — pas
 * la période de paie du dimanche 19h utilisée par `/api/quotas` et `/api/ventes`.
 *
 * Fabrique `presencesRouter(client)` : les membres attendus et les noms de
 * ceux qui n'ont encore rien déclaré au bot viennent du serveur Discord.
 */
import { Router, type Request, type Response } from 'express';
import type { Client } from 'discord.js';
import * as db from '../../db';
import { lireEvolution, lireSuivi, lundiDe } from '../../modules/suivi-presences';
import { membresAttendus, prochainePresence } from '../../modules/presences';
import { instantParis } from '../../absence-parser';
import { isoWeekLabelOf } from '../../paris-time';
import { requireSelfOrAdmin } from '../auth';
import { avecNoms } from '../noms';
import { parseIsoWeek } from '../week';

const SEMAINES_EVOLUTION = 8;

export default function presencesRouter(client: Client): Router {
  const router = Router();

  /** Nom en jeu, sinon pseudo connu du bot, sinon nom affiché sur le serveur. */
  async function nommer<T extends { userId: string }>(guildId: string, lignes: T[]): Promise<Array<T & { name: string | null }>> {
    const membres = client.guilds.cache.get(guildId)?.members.cache;
    return (await avecNoms(guildId, lignes)).map(l => ({ ...l, name: l.name ?? membres?.get(l.userId)?.displayName ?? null }));
  }

  async function repondre(req: Request, res: Response, userId?: string): Promise<void> {
    const guildId = req.apiUser!.guildId;
    let lundi = lundiDe(Date.now());
    if (req.query.week !== undefined) {
      const semaine = parseIsoWeek(String(req.query.week));
      if (!semaine) { res.status(400).json({ error: 'week invalide — format attendu : AAAA-Www (ex. 2026-W37).' }); return; }
      lundi = lundiDe(semaine.until);
    }
    const [{ presences, membres, arrivees }, evolution] = await Promise.all([
      lireSuivi(guildId, lundi, 1, userId), lireEvolution(guildId, lundi, SEMAINES_EVOLUTION, userId),
    ]);
    const lignes = membres.map(({ statuts, ...m }) => ({
      ...m,
      reponses: presences.filter(p => statuts[p.id]).map(p => ({ presenceId: p.id, statut: statuts[p.id], arrivee: arrivees.get(`${p.id}:${m.userId}`) ?? null })),
    }));
    res.json({
      range: { since: instantParis(lundi, 0), until: instantParis(lundi + 7, 0) },
      presences: presences.map(p => ({ id: p.id, date: p.date, informations: p.informations, pointee: p.pointeePar != null })),
      membres: await nommer(guildId, lignes),
      evolution: evolution.map(e => ({ week: isoWeekLabelOf(instantParis(e.lundi + 6, 19 * 60)), presences: e.presences, taux: e.taux })),
    });
  }

  /** GET /api/presences?week= — tout le groupe pour un admin, sa propre ligne pour un membre. */
  router.get('/', (req, res) => repondre(req, res, req.apiUser!.isAdmin ? undefined : req.apiUser!.id));

  /** GET /api/presences/avenir — admin : prochaine présence ouverte et absents du moment. Le motif d'une absence n'est pas exposé. */
  router.get('/avenir', async (req, res) => {
    if (!req.apiUser!.isAdmin) { res.status(403).json({ error: 'Réservé aux admins.' }); return; }
    const guildId = req.apiUser!.guildId;
    const maintenant = Date.now();
    const [prochaine, absences, attendus] = await Promise.all([
      prochainePresence(client, guildId), db.getAbsencesDepuis(guildId, maintenant), membresAttendus(client, guildId),
    ]);
    // Triées par début : une absence qui prolonge la précédente (ou la chevauche) repousse la fin annoncée.
    const fins = new Map<string, number>();
    for (const a of absences) {
      if (attendus.has(a.userId) && a.debut <= (fins.get(a.userId) ?? maintenant)) fins.set(a.userId, Math.max(fins.get(a.userId) ?? 0, a.fin));
    }
    res.json({
      prochaine: prochaine && { ...prochaine, reponses: await nommer(guildId, prochaine.reponses) },
      absents: await nommer(guildId, [...fins].map(([userId, fin]) => ({ userId, fin }))),
    });
  });

  /** GET /api/presences/:userId?week= — un joueur précis, soi-même ou admin. */
  router.get('/:userId', requireSelfOrAdmin, (req, res) => repondre(req, res, String(req.params.userId)));

  return router;
}
