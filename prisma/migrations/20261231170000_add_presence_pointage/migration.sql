-- Pointage après l'événement : ajouts seulement, aucune donnée modifiée.
ALTER TABLE "presences" ADD COLUMN "pointee_par" TEXT;
ALTER TABLE "presence_reponses" ADD COLUMN "venu" BOOLEAN;
