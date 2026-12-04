-- Requests filed by the CRM through POST /api/requests carry the CRM's own key,
-- so a retried call finds the request it already made instead of filing a second.
ALTER TABLE "Task" ADD COLUMN "externalKey" TEXT;
CREATE UNIQUE INDEX "Task_externalKey_key" ON "Task"("externalKey");
