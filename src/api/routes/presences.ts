/**
 * @file src/api/routes/presences.ts
 * @description Lecture seule du suivi des présences closes, même règle d'accès
 * que sur Discord : un admin voit tout le groupe, un membre seulement sa
 * propre ligne.
 *
 * `?week=` désigne ici la semaine ISO telle quelle, du lundi au dimanche — pas
 * la période de paie du dimanche 19h utilisée par `/api/quotas` et `/api/ventes`.
 */
import { Router, type Request, type Response } from 'express';
import { lireSuivi, lundiDe } from '../../modules/suivi-presences';
import { instantParis } from '../../absence-parser';
import { requireSelfOrAdmin } from '../auth';
import { avecNoms } from '../noms';
import { parseIsoWeek } from '../week';

const router = Router();

async function repondre(req: Request, res: Response, userId?: string): Promise<void> {
  const guildId = req.apiUser!.guildId;
  let lundi = lundiDe(Date.now());
  if (req.query.week !== undefined) {
    const semaine = parseIsoWeek(String(req.query.week));
    if (!semaine) { res.status(400).json({ error: 'week invalide — format attendu : AAAA-Www (ex. 2026-W37).' }); return; }
    lundi = lundiDe(semaine.until);
  }
  const { presences, membres, arrivees } = await lireSuivi(guildId, lundi, 1, userId);
  const lignes = membres.map(({ statuts, ...m }) => ({
    ...m,
    reponses: presences.filter(p => statuts[p.id]).map(p => ({ presenceId: p.id, statut: statuts[p.id], arrivee: arrivees.get(`${p.id}:${m.userId}`) ?? null })),
  }));
  res.json({
    range: { since: instantParis(lundi, 0), until: instantParis(lundi + 7, 0) },
    presences: presences.map(p => ({ id: p.id, date: p.date, informations: p.informations, pointee: p.pointeePar != null })),
    membres: await avecNoms(guildId, lignes),
  });
}

/** GET /api/presences?week= — tout le groupe pour un admin, sa propre ligne pour un membre. */
router.get('/', (req, res) => repondre(req, res, req.apiUser!.isAdmin ? undefined : req.apiUser!.id));

/** GET /api/presences/:userId?week= — un joueur précis, soi-même ou admin. */
router.get('/:userId', requireSelfOrAdmin, (req, res) => repondre(req, res, String(req.params.userId)));

export default router;
