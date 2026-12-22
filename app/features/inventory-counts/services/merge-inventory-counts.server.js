import { createHash } from "node:crypto";
import prisma from "../../../db.server";
import { createNumberedInventoryCount } from "./inventory-counts.server";
import { getMergedInventoryQuantities } from "./shopify-inventory.server";
import { InventoryCountWorkflowError } from "./inventory-count-workflow.server";
import { mergeSourceStatuses } from "../utils/merge-eligibility";
import { isInventoryCountLineResolved } from "../utils/inventory-count-progress";

// Keep createMany below Prisma’s PostgreSQL bind-parameter budget.
const MERGED_LINE_INSERT_BATCH_SIZE = 1_500;

const metadataFields = [
  "inventoryItemId", "productId", "variantId", "productTitle", "variantTitle",
  "vendor", "productType", "sku", "barcode",
];

export async function prepareInventoryMerge(shop, sourceIds, db = prisma) {
  if (sourceIds.length < 2 || sourceIds.some((id) => !id) ||
      new Set(sourceIds).size !== sourceIds.length) {
    throw new InventoryCountWorkflowError("Select at least two distinct source counts.");
  }
  const counts = await db.inventoryCount.findMany({
    where: {
      shop,
      id: { in: sourceIds },
      status: { in: mergeSourceStatuses },
      countType: { not: "MERGED" },
    },
    select: {
      id: true, countNumber: true, name: true, locationId: true,
      locationName: true, area: true, startedAt: true, createdAt: true,
      lines: {
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        select: {
          ...Object.fromEntries(metadataFields.map((field) => [field, true])),
          updatedAt: true,
          countedQuantity: true,
          status: true,
          committedUncounted: true,
          firstScannedAt: true,
        },
      },
    },
    orderBy: { countNumber: "asc" },
  });
  if (counts.length !== sourceIds.length || counts.some((count) => !count.locationId)) {
    throw new InventoryCountWorkflowError("Select only eligible Review or Completed counts from this shop.");
  }

  const sources = counts.map(({ id, countNumber, name, locationId, locationName, area }) =>
    ({ sourceCountId: id, countNumber, name, locationId, locationName, area }),
  );
  const locationCount = new Set(sources.map((source) => source.locationId)).size;
  const dates = new Set(counts.map((count) =>
    (count.startedAt ?? count.createdAt).toISOString().slice(0, 10),
  ));
  const items = new Map();
  let totalCounted = 0;
  let sameLocationOverlap = false;
  let hasUncounted = false;
  for (const count of counts) {
    for (const line of count.lines) {
      const id = line.inventoryItemId;
      const item = items.get(id) ?? {
        latest: line, quantity: 0, locations: new Set(), sourceCountIds: [],
        unresolved: false, committed: false,
      };
      const quantity = line.countedQuantity;
      if (!Number.isInteger(quantity) || quantity < 0 || item.quantity + quantity > 2147483647) {
        throw new InventoryCountWorkflowError("A counted quantity is invalid or exceeds the supported range.");
      }
      if (item.locations.has(count.locationId)) sameLocationOverlap = true;
      item.locations.add(count.locationId);
      item.sourceCountIds.push(count.id);
      item.quantity += quantity;
      totalCounted += quantity;
      item.unresolved ||= !isInventoryCountLineResolved(line);
      item.committed ||= line.committedUncounted;
      hasUncounted ||= item.unresolved || item.committed;
      if (line.updatedAt > item.latest.updatedAt) item.latest = line;
      items.set(id, item);
    }
  }

  const lines = Array.from(items.values(), (item) => ({
    ...Object.fromEntries(metadataFields.map((key) => [key, item.latest[key]])),
    sourceCountIds: item.sourceCountIds,
    countedQuantity: item.quantity,
    status: item.unresolved || item.committed ? "UNCOUNTED" : "COUNTED",
    unresolvedSource: item.unresolved,
    committedUncounted: item.committed,
  }));
  const summary = {
    countNumbers: sources.map((source) => source.countNumber),
    locationCount,
    variants: lines.length,
    totalCounted,
    overlappingVariants: [...items.values()].filter((item) => item.sourceCountIds.length > 1).length,
    sameLocationOverlap,
    differentDates: dates.size > 1,
    hasUncounted,
  };
  const version = createHash("sha256")
    .update(JSON.stringify({ sources, lines, summary }))
    .digest("hex");
  return { sources, lines, summary, version };
}

export async function createMergedInventoryCount({ admin, shop, sourceIds, version, configuration }) {
  const snapshot = await prepareInventoryMerge(shop, sourceIds);
  const verifyVersion = (current) => {
    if (current.version !== version) {
      throw new InventoryCountWorkflowError("The source counts changed. Preview the merge again.");
    }
  };
  verifyVersion(snapshot);
  const quantities = await getMergedInventoryQuantities(
    admin, snapshot.sources, snapshot.lines.map((line) => line.inventoryItemId),
  );
  const refreshedAt = new Date();
  const lines = snapshot.lines.map((line) => ({
    ...line,
    startingQuantity: quantities[line.inventoryItemId],
    reviewShopifyQuantity: quantities[line.inventoryItemId],
    reviewShopifyRefreshedAt: refreshedAt,
  }));
  return createNumberedInventoryCount(shop, async (tx) => {
    const current = await prepareInventoryMerge(shop, sourceIds, tx);
    verifyVersion(current);
    const multiple = current.summary.locationCount > 1;
    return {
      name: configuration.name,
      locationId: multiple ? null : current.sources[0].locationId,
      locationName: multiple
        ? `Multiple Locations (${current.summary.locationCount})`
        : current.sources[0].locationName,
      area: configuration.area,
      productTypes: [],
      countType: "MERGED",
      status: "REVIEW",
      createdBy: configuration.employee,
      startedAt: refreshedAt,
      reviewInventoryRefreshedAt: refreshedAt,
      sources: { create: current.sources },
    };
  }, {
    timeout: 30_000,
    async writeLines(tx, countId) {
      for (let offset = 0; offset < lines.length; offset += MERGED_LINE_INSERT_BATCH_SIZE) {
        await tx.inventoryCountLine.createMany({
          data: lines.slice(offset, offset + MERGED_LINE_INSERT_BATCH_SIZE)
            .map((line) => ({ ...line, inventoryCountId: countId })),
        });
      }
    },
  });
}
