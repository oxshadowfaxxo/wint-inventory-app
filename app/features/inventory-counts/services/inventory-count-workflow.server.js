import prisma from "../../../db.server";

export class InventoryCountWorkflowError extends Error {
  constructor(message, code = "INVALID_TRANSITION") {
    super(message);
    this.name = "InventoryCountWorkflowError";
    this.code = code;
  }
}

const transitionTargets = {
  continue: { from: ["DRAFT", "REVIEW"], to: "COUNTING" },
  save: { from: ["COUNTING"], to: "DRAFT" },
  complete: { from: ["REVIEW"], to: "COMPLETED" },
};

export async function transitionInventoryCount({ shop, countId, transition, notes }) {
  const rule = transitionTargets[transition];
  if (!rule) throw new InventoryCountWorkflowError("Unknown inventory count action.");

  const result = await prisma.inventoryCount.updateMany({
    where: {
      id: countId, shop, status: { in: rule.from },
      ...(transition !== "complete" ? { countType: { not: "MERGED" } } : {}),
    },
    data: {
      status: rule.to,
      ...(transition === "save" && typeof notes === "string" ? { notes } : {}),
      ...(rule.to === "COMPLETED" ? { completedAt: new Date() } : {}),
    },
  });
  if (result.count !== 1) {
    throw new InventoryCountWorkflowError(
      "This count is no longer in a status that allows that action.",
    );
  }
}

const neverCountedWhere = {
  committedUncounted: false,
  countedQuantity: 0,
  firstScannedAt: null,
  status: "UNCOUNTED",
};

export async function getUncountedSummary(shop, countId) {
  const count = await prisma.inventoryCount.findFirst({
    where: { id: countId, shop, status: "COUNTING", countType: { not: "MERGED" } },
    select: {
      lines: {
        where: neverCountedWhere,
        select: { startingQuantity: true },
      },
    },
  });
  if (!count) {
    throw new InventoryCountWorkflowError(
      "This count is no longer in counting mode.",
    );
  }
  return {
    variants: count.lines.length,
    expectedQuantity: count.lines.reduce(
      (sum, line) => sum + (line.startingQuantity ?? 0),
      0,
    ),
  };
}

export async function finishInventoryCount({ shop, countId, commitUncounted, notes }) {
  return prisma.$transaction(async (tx) => {
    const count = await tx.inventoryCount.findFirst({
      where: { id: countId, shop, status: "COUNTING", countType: { not: "MERGED" } },
      select: {
        lines: {
          where: neverCountedWhere,
          select: { id: true, startingQuantity: true },
        },
      },
    });
    if (!count) {
      throw new InventoryCountWorkflowError(
        "This count is no longer in counting mode.",
      );
    }
    const summary = {
      variants: count.lines.length,
      expectedQuantity: count.lines.reduce(
        (sum, line) => sum + (line.startingQuantity ?? 0),
        0,
      ),
    };
    if (summary.variants > 0 && !commitUncounted) {
      if (typeof notes === "string") {
        const saved = await tx.inventoryCount.updateMany({
          where: { id: countId, shop, status: "COUNTING", countType: { not: "MERGED" } },
          data: { notes },
        });
        if (saved.count !== 1) {
          throw new InventoryCountWorkflowError(
            "This count is no longer in counting mode.",
          );
        }
      }
      return summary;
    }

    if (summary.variants > 0) {
      await tx.inventoryCountLine.updateMany({
        where: {
          inventoryCountId: countId,
          id: { in: count.lines.map((line) => line.id) },
          ...neverCountedWhere,
        },
        data: { committedUncounted: true },
      });
    }
    const updated = await tx.inventoryCount.updateMany({
      where: { id: countId, shop, status: "COUNTING", countType: { not: "MERGED" } },
      data: { status: "REVIEW", ...(typeof notes === "string" ? { notes } : {}) },
    });
    if (updated.count !== 1) {
      throw new InventoryCountWorkflowError(
        "This count is no longer in counting mode.",
      );
    }
    return null;
  });
}

export const INVENTORY_LINE_BATCH_SIZE = 2_000;

function reviewQuantity(quantities, inventoryItemId) {
  const value = Object.hasOwn(quantities, inventoryItemId) ? quantities[inventoryItemId] : null;
  return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647 ? value : null;
}

export async function refreshReviewInventory({ shop, countId, quantities }) {
  const refreshedAt = new Date();
  return prisma.$transaction(async (tx) => {
    // Lock the parent before reading or writing its lines. The status predicate
    // is rechecked after any concurrent transition holding the same row lock.
    const updated = await tx.inventoryCount.updateMany({
      where: { id: countId, shop, status: "REVIEW" },
      data: { reviewInventoryRefreshedAt: refreshedAt },
    });
    const count = await tx.inventoryCount.findFirst({
      where: { id: countId, shop },
      select: {
        countType: true,
        lines: { select: { id: true, inventoryItemId: true } },
      },
    });
    if (!count) {
      throw new InventoryCountWorkflowError("Inventory count not found.", "NOT_FOUND");
    }
    if (!updated.count) {
      throw new InventoryCountWorkflowError("This count is no longer in review.", "NOT_IN_REVIEW");
    }

    const rows = count.lines.map(({ id, inventoryItemId }) => ({
      id,
      quantity: reviewQuantity(quantities, inventoryItemId),
    }));
    if (count.countType === "MERGED" && rows.some((row) => row.quantity === null)) {
      throw new InventoryCountWorkflowError(
        "Some Shopify quantities are unavailable. The previous snapshot was preserved.",
      );
    }

    for (let offset = 0; offset < rows.length; offset += INVENTORY_LINE_BATCH_SIZE) {
      const batch = JSON.stringify(rows.slice(offset, offset + INVENTORY_LINE_BATCH_SIZE));
      await tx.$executeRaw`
        UPDATE "InventoryCountLine" AS line
        SET "reviewShopifyQuantity" = batch.quantity,
            "reviewShopifyRefreshedAt" = ${refreshedAt},
            "updatedAt" = ${refreshedAt}
        FROM jsonb_to_recordset(${batch}::jsonb) AS batch(id text, quantity integer)
        WHERE line."inventoryCountId" = ${countId} AND line.id = batch.id
      `;
    }
    return { refreshedAt };
  }, { timeout: 30_000 });
}

export function friendlyWorkflowError(error) {
  if (error instanceof InventoryCountWorkflowError) return error.message;
  console.error("Inventory count workflow failed", {
    code: error.code,
    message: error.message,
    stack: error.stack,
  });
  return "The inventory count could not be updated. Please try again.";
}

async function incrementScannedLine({ shop, countId, lineId }) {
  return prisma.$transaction(async (tx) => {
    const line = await tx.inventoryCountLine.findFirst({
      where: {
        id: lineId,
        inventoryCountId: countId,
        inventoryCount: { shop, status: "COUNTING", countType: { not: "MERGED" } },
      },
      select: { id: true, productTitle: true, variantTitle: true, firstScannedAt: true },
    });
    if (!line) {
      throw new InventoryCountWorkflowError("This count is not currently in counting mode.");
    }
    const now = new Date();
    return tx.inventoryCountLine.update({
      where: { id: line.id },
      data: {
        countedQuantity: { increment: 1 },
        firstScannedAt: line.firstScannedAt ?? now,
        lastScannedAt: now,
        status: "COUNTED",
        committedUncounted: false,
      },
      select: { id: true, productTitle: true, variantTitle: true, countedQuantity: true },
    });
  });
}

export async function scanInventoryCountBarcode({ shop, countId, barcode }) {
  const trimmedBarcode = String(barcode ?? "").trim();
  if (!trimmedBarcode) {
    throw new InventoryCountWorkflowError("Scan or enter a barcode.", "BARCODE_REQUIRED");
  }

  const count = await prisma.inventoryCount.findFirst({
      where: { id: countId, shop },
      select: { id: true, status: true, countType: true },
    });
  if (!count || count.status !== "COUNTING" || count.countType === "MERGED") {
      throw new InventoryCountWorkflowError(
        count ? "This count is not currently in counting mode." : "Inventory count not found.",
      );
  }
  const matches = await prisma.inventoryCountLine.findMany({
      where: { inventoryCountId: count.id, barcode: trimmedBarcode },
      select: { id: true, productTitle: true, variantTitle: true, firstScannedAt: true },
    });
  if (matches.length > 1) {
    return {
      duplicate: true,
      barcode: trimmedBarcode,
      message: `Multiple products in this count use barcode ${trimmedBarcode}.`,
      // firstScannedAt is intentionally omitted from duplicate-match responses.
      // eslint-disable-next-line no-unused-vars
      matchingProducts: matches.map(({ firstScannedAt: _firstScannedAt, ...line }) => line),
    };
  }
  if (matches.length === 1) {
    const line = await incrementScannedLine({ shop, countId, lineId: matches[0].id });
    return { line, barcode: trimmedBarcode };
  }
  throw new InventoryCountWorkflowError("Barcode not found in current count.", "BARCODE_NOT_FOUND");
}

const MAX_COUNTED_QUANTITY = 2147483647;

function parseQuantity(value) {
  const text = String(value ?? "");
  if (!/^\d+$/.test(text)) {
    throw new InventoryCountWorkflowError(
      "Enter a whole-number quantity of 0 or greater.",
      "INVALID_QUANTITY",
    );
  }
  const quantity = Number(text);
  if (!Number.isSafeInteger(quantity) || quantity > MAX_COUNTED_QUANTITY) {
    throw new InventoryCountWorkflowError(
      "Enter a whole-number quantity of 0 or greater.",
      "INVALID_QUANTITY",
    );
  }
  return quantity;
}

export async function updateInventoryLineQuantity({
  shop,
  countId,
  lineId,
  intent,
  submittedQuantity,
}) {
  return prisma.$transaction(async (tx) => {
    const line = await tx.inventoryCountLine.findFirst({
      where: {
        id: lineId,
        inventoryCountId: countId,
        inventoryCount: { shop, status: "COUNTING", countType: { not: "MERGED" } },
      },
      select: { id: true, countedQuantity: true, firstScannedAt: true },
    });
    if (!line) {
      const count = await tx.inventoryCount.findFirst({
        where: { id: countId, shop },
        select: { status: true },
      });
      throw new InventoryCountWorkflowError(
        count && count.status !== "COUNTING"
          ? "This count is not in counting mode."
          : "Inventory line not found.",
      );
    }

    let quantity;
    if (intent === "increment-line") {
      if (line.countedQuantity >= MAX_COUNTED_QUANTITY) {
        throw new InventoryCountWorkflowError(
          "Enter a whole-number quantity of 0 or greater.",
        );
      }
      quantity = line.countedQuantity + 1;
    } else if (intent === "decrement-line") {
      quantity = Math.max(0, line.countedQuantity - 1);
    } else if (intent === "set-line-quantity") {
      quantity = parseQuantity(submittedQuantity);
    } else {
      throw new InventoryCountWorkflowError("Unknown quantity action.");
    }

    const now = new Date();
    return tx.inventoryCountLine.update({
      where: { id: line.id },
      data: {
        countedQuantity: quantity,
        firstScannedAt: line.firstScannedAt ?? now,
        lastScannedAt: now,
        status: "COUNTED",
        committedUncounted: false,
      },
      select: { id: true, countedQuantity: true },
    });
  }, { isolationLevel: "Serializable" });
}

export async function addProductToInventoryCount({ shop, countId, variant }) {
  try {
    return await prisma.$transaction(async (tx) => {
      const count = await tx.inventoryCount.findFirst({
        where: { id: countId, shop, status: "COUNTING", countType: { not: "MERGED" } },
        select: { id: true },
      });
      if (!count) {
        throw new InventoryCountWorkflowError(
          "This count is not in counting mode.",
        );
      }
      const duplicate = await tx.inventoryCountLine.findUnique({
        where: {
          inventoryCountId_inventoryItemId: {
            inventoryCountId: countId,
            inventoryItemId: variant.inventoryItemId,
          },
        },
        select: { id: true },
      });
      if (duplicate) {
        throw new InventoryCountWorkflowError(
          "This product is already in the count.",
          "DUPLICATE_VARIANT",
        );
      }
      return tx.inventoryCountLine.create({
        data: {
          inventoryCountId: countId,
          ...variant,
          countedQuantity: 0,
          status: "UNCOUNTED",
          firstScannedAt: null,
          lastScannedAt: null,
          committedUncounted: false,
        },
        select: { id: true },
      });
    });
  } catch (error) {
    if (error.code === "P2002") {
      throw new InventoryCountWorkflowError(
        "This product is already in the count.",
        "DUPLICATE_VARIANT",
      );
    }
    throw error;
  }
}

export async function removeInventoryCountLines({ shop, countId, lineIds }) {
  const selectedIds = [...new Set(lineIds.filter(Boolean))];
  if (selectedIds.length === 0) {
    throw new InventoryCountWorkflowError(
      "Select at least one product to remove.",
      "EMPTY_SELECTION",
    );
  }

  return prisma.$transaction(async (tx) => {
    const count = await tx.inventoryCount.findFirst({
      where: { id: countId, shop },
      select: {
        status: true,
        countType: true,
        _count: { select: { lines: true } },
        lines: {
          where: { id: { in: selectedIds } },
          select: { id: true },
        },
      },
    });
    if (!count || count.status !== "COUNTING" || count.countType === "MERGED") {
      throw new InventoryCountWorkflowError(
        "This count is not in counting mode.",
      );
    }
    if (count.lines.length !== selectedIds.length) {
      throw new InventoryCountWorkflowError(
        "One or more selected products were not found in this count.",
      );
    }
    if (
      count.countType === "PRODUCT_TYPE" &&
      selectedIds.length >= count._count.lines
    ) {
      throw new InventoryCountWorkflowError(
        "An inventory count must contain at least one product.",
      );
    }
    const result = await tx.inventoryCountLine.deleteMany({
      where: { inventoryCountId: countId, id: { in: selectedIds } },
    });
    if (result.count !== selectedIds.length) {
      throw new InventoryCountWorkflowError(
        "The selected products could not be removed.",
      );
    }
    return result.count;
  }, { isolationLevel: "Serializable" });
}

export async function setInventoryCountArchived({ shop, countId, archived }) {
  return prisma.$transaction(async (tx) => {
    const count = await tx.inventoryCount.findFirst({
      where: { id: countId, shop },
      select: { archivedAt: true },
    });
    if (!count) {
      throw new InventoryCountWorkflowError("Inventory count not found.");
    }
    if (archived) {
      if (count.archivedAt) {
        throw new InventoryCountWorkflowError("This count is already archived.");
      }
    } else if (!count.archivedAt) {
      throw new InventoryCountWorkflowError("This count is not archived.");
    }

    const result = await tx.inventoryCount.updateMany({
      where: {
        id: countId,
        shop,
        ...(archived ? { archivedAt: null } : { archivedAt: { not: null } }),
      },
      data: { archivedAt: archived ? new Date() : null },
    });
    if (result.count !== 1) {
      throw new InventoryCountWorkflowError(
        "The inventory count archive state could not be updated.",
      );
    }
  });
}
