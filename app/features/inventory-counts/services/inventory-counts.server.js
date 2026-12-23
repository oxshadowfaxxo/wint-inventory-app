import prisma from "../../../db.server";
import { calculateCountProgress, calculateVariance, getLastActivity } from "../utils/inventory-count-progress";

const countSelect = {
  id: true,
  countNumber: true,
  name: true,
  countType: true,
  locationId: true,
  locationName: true,
  area: true,
  status: true,
  createdBy: true,
  startedAt: true,
  completedAt: true,
  archivedAt: true,
  updatedAt: true,
  createdAt: true,
  lines: {
    select: {
      startingQuantity: true,
      countedQuantity: true,
      status: true,
      committedUncounted: true,
      firstScannedAt: true,
      lastScannedAt: true,
    },
  },
  scanEvents: {
    select: { scannedAt: true },
    orderBy: { scannedAt: "desc" },
    take: 1,
  },
};

export async function getInventoryCounts(shop) {
  return prisma.inventoryCount.findMany({
    where: { shop },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
    select: countSelect,
  });
}

export async function getInventoryCountSummaries(shop) {
  const counts = await getInventoryCounts(shop);
  return counts.map((count) => {
    const progress = calculateCountProgress(count.lines);
    if (count.countType === "MERGED") {
      progress.productsCounted = count.lines.filter((line) => line.status === "COUNTED").length;
      if (count.lines.some((line) => line.startingQuantity == null)) progress.totalQuantity = null;
    }
    return {
      ...count,
      progress,
      variance: progress.totalQuantity == null ? null : calculateVariance(progress.quantityCounted, progress.totalQuantity),
      lastActivity: getLastActivity(count),
      lines: undefined,
      scanEvents: undefined,
    };
  });
}

export async function getInventoryCount(shop, countId) {
  return prisma.inventoryCount.findFirst({
    where: {
      id: countId,
      shop,
    },
    select: {
      id: true,
      countNumber: true,
      name: true,
      countType: true,
      status: true,
      locationId: true,
      locationName: true,
      area: true,
      productTypes: true,
      createdBy: true,
      startedAt: true,
      completedAt: true,
      reviewInventoryRefreshedAt: true,
      archivedAt: true,
      notes: true,
      sources: {
        select: {
          sourceCountId: true,
          sourceCount: { select: { createdBy: true } },
          countNumber: true,
          name: true,
          locationId: true,
          locationName: true,
          area: true,
        },
        orderBy: { countNumber: "asc" },
      },
      lines: {
        select: {
          id: true,
          inventoryItemId: true,
          productId: true,
          variantId: true,
          productTitle: true,
          variantTitle: true,
          sku: true,
          barcode: true,
          startingQuantity: true,
          countedQuantity: true,
          reviewShopifyQuantity: true,
          reviewShopifyRefreshedAt: true,
          status: true,
          committedUncounted: true,
          unresolvedSource: true,
          sourceCountIds: true,
          firstScannedAt: true,
        },
        orderBy: { createdAt: "asc" },
      },
    },
  });
}

export async function findOverlappingCounts({
  shop,
  locationId,
  area,
  productTypes,
}) {
  const candidates = await prisma.inventoryCount.findMany({
    where: {
      shop,
      locationId,
      countType: { not: "MERGED" },
      status: { in: ["DRAFT", "COUNTING", "REVIEW"] },
    },
    select: { id: true, name: true, area: true, productTypes: true },
  });
  const normalizedArea = area.trim().toLocaleLowerCase();
  const selected = new Set(productTypes);
  return candidates.filter((count) => {
    if (count.area.trim().toLocaleLowerCase() !== normalizedArea) return false;
    const existing = Array.isArray(count.productTypes) ? count.productTypes : [];
    return (
      existing.includes("__ALL__") ||
      selected.has("__ALL__") ||
      existing.some((type) => selected.has(type))
    );
  });
}

function formatCountName(countNumber) {
  return `Count: ${String(countNumber).padStart(3, "0")}`;
}

export function createInventoryCount({ shop, configuration, lines }) {
  return createNumberedInventoryCount(shop, () => ({
    locationId: configuration.locationId,
    locationName: configuration.locationName,
    area: configuration.area,
    productTypes: configuration.productTypes,
    countType: configuration.countType || "PRODUCT_TYPE",
    status: "COUNTING",
    createdBy: configuration.employee,
    startedAt: new Date(),
    completedAt: null,
    notes: null,
    lines: { create: lines },
  }));
}

export async function createNumberedInventoryCount(shop, prepare, { writeLines, timeout } = {}) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await prisma.$transaction(
        async (tx) => {
          const latest = await tx.inventoryCount.aggregate({
            where: { shop },
            _max: { countNumber: true },
          });
          const countNumber = (latest._max.countNumber || 0) + 1;
          const count = await tx.inventoryCount.create({
            data: {
              shop,
              countNumber,
              name: formatCountName(countNumber),
              ...await prepare(tx),
            },
            select: { id: true },
          });
          if (writeLines) await writeLines(tx, count.id);
          return count;
        },
        { isolationLevel: "Serializable", timeout },
      );
    } catch (error) {
      if ((error.code === "P2002" || error.code === "P2034") && attempt < 4) {
        continue;
      }
      throw error;
    }
  }
  throw new Error("Unable to allocate an inventory count number.");
}
