-- CreateTable
CREATE TABLE "presences" (
    "guild_id" TEXT NOT NULL,
    "id" SERIAL NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "informations" TEXT NOT NULL,
    "auteur_id" TEXT NOT NULL,
    "channel_id" TEXT NOT NULL,
    "message_id" TEXT,
    "recurrence_id" INTEGER,
    "rappels_jusqua" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "annulee_at" TIMESTAMP(3),
    "cloture_at" TIMESTAMP(3),

    CONSTRAINT "presences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "presence_reponses" (
    "guild_id" TEXT NOT NULL,
    "presence_id" INTEGER NOT NULL,
    "user_id" TEXT NOT NULL,
    "statut" TEXT NOT NULL,
    "arrivee" TIMESTAMP(3),
    "repondu_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "presence_reponses_pkey" PRIMARY KEY ("guild_id","presence_id","user_id")
);

-- CreateTable
CREATE TABLE "presence_recurrences" (
    "guild_id" TEXT NOT NULL,
    "id" SERIAL NOT NULL,
    "jours" INTEGER[],
    "heure_min" INTEGER NOT NULL,
    "publication_min" INTEGER NOT NULL,
    "informations" TEXT NOT NULL,
    "auteur_id" TEXT NOT NULL,
    "actif" BOOLEAN NOT NULL DEFAULT true,
    "derniere_date" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "presence_recurrences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "absences" (
    "guild_id" TEXT NOT NULL,
    "id" SERIAL NOT NULL,
    "user_id" TEXT NOT NULL,
    "debut" TIMESTAMP(3) NOT NULL,
    "fin" TIMESTAMP(3) NOT NULL,
    "raison" TEXT NOT NULL DEFAULT '',
    "apres_coup" BOOLEAN NOT NULL DEFAULT false,
    "auteur_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "absences_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "presences_guild_id_date_idx" ON "presences"("guild_id", "date");

-- CreateIndex
CREATE INDEX "presence_reponses_guild_id_user_id_idx" ON "presence_reponses"("guild_id", "user_id");

-- CreateIndex
CREATE INDEX "presence_recurrences_guild_id_idx" ON "presence_recurrences"("guild_id");

-- CreateIndex
CREATE INDEX "absences_guild_id_fin_idx" ON "absences"("guild_id", "fin");

-- CreateIndex
CREATE INDEX "absences_guild_id_user_id_idx" ON "absences"("guild_id", "user_id");
