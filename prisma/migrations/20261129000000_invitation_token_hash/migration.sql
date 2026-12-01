-- Stage A compatibility: add tokenHash and allow legacy plaintext token to be nulled.
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;

CREATE TABLE "new_Invitation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "token" TEXT,
    "tokenHash" TEXT,
    "workspaceId" TEXT NOT NULL,
    "email" TEXT,
    "role" TEXT NOT NULL DEFAULT 'MEMBER',
    "specialization" TEXT,
    "invitedById" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "acceptedAt" DATETIME,
    "rejectedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Invitation_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

INSERT INTO "new_Invitation" (
    "id", "token", "tokenHash", "workspaceId", "email", "role", "specialization",
    "invitedById", "expiresAt", "acceptedAt", "rejectedAt", "createdAt", "updatedAt"
)
SELECT
    "id", "token", NULL, "workspaceId", "email", "role", "specialization",
    "invitedById", "expiresAt", "acceptedAt", "rejectedAt", "createdAt", "updatedAt"
FROM "Invitation";

DROP TABLE "Invitation";
ALTER TABLE "new_Invitation" RENAME TO "Invitation";

CREATE UNIQUE INDEX "Invitation_token_key" ON "Invitation"("token");
CREATE UNIQUE INDEX "Invitation_tokenHash_key" ON "Invitation"("tokenHash");
CREATE INDEX "Invitation_token_idx" ON "Invitation"("token");
CREATE INDEX "Invitation_tokenHash_idx" ON "Invitation"("tokenHash");
CREATE INDEX "Invitation_workspaceId_idx" ON "Invitation"("workspaceId");

PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;