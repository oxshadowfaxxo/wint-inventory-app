ALTER TYPE "InventoryCountType" ADD VALUE 'MERGED';

ALTER TABLE "InventoryCount" ALTER COLUMN "locationId" DROP NOT NULL;
ALTER TABLE "InventoryCountLine" ADD COLUMN "unresolvedSource" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "InventoryCountSource" (
    "mergedCountId" TEXT NOT NULL,
    "sourceCountId" TEXT NOT NULL,
    "countNumber" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "locationName" TEXT NOT NULL,
    "area" TEXT NOT NULL,
    CONSTRAINT "InventoryCountSource_pkey" PRIMARY KEY ("mergedCountId", "sourceCountId"),
    CONSTRAINT "InventoryCountSource_mergedCountId_fkey" FOREIGN KEY ("mergedCountId") REFERENCES "InventoryCount"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "InventoryCountSource_sourceCountId_fkey" FOREIGN KEY ("sourceCountId") REFERENCES "InventoryCount"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "InventoryCountSource_sourceCountId_idx" ON "InventoryCountSource"("sourceCountId");
