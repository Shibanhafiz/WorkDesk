-- Stage A cleanup: drop the legacy plaintext invitation token column.
-- tokenHash lookup is the only remaining read path; every invitation already
-- carries a valid unique SHA-256 tokenHash before this migration runs.
DROP INDEX "Invitation_token_key";
DROP INDEX "Invitation_token_idx";
ALTER TABLE "Invitation" DROP COLUMN "token";
