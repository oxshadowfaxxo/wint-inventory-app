/* eslint-env node, es2021 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { PrismaClient } from "@prisma/client";

// The application resolves extensionless imports through Vite.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && !specifier.endsWith(".js") && context.parentURL?.includes("/app/")) {
      return next(specifier + ".js", context);
    }
    return next(specifier, context);
  },
});

assert.notEqual(process.env.NODE_ENV, "production", "Use a development database.");

const db = new PrismaClient({ log: [{ level: "query", emit: "event" }] });
globalThis.prismaGlobal = db;
const { prepareInventoryMerge, createMergedInventoryCount } = await import("../app/features/inventory-counts/services/merge-inventory-counts.server.js");
const { refreshReviewInventory, INVENTORY_LINE_BATCH_SIZE } = await import("../app/features/inventory-counts/services/inventory-count-workflow.server.js");
const { getMergedInventoryQuantities } = await import("../app/features/inventory-counts/services/shopify-inventory.server.js");

let dbStatements = 0;
let shopifyRequests = 0;
let shopifyErrors = 0;
let rollbacks = 0;
db.$on("query", ({ query }) => {
  dbStatements += 1;
  if (query.trim() === "ROLLBACK") rollbacks += 1;
});

function mockAdmin(quantity) {
  return {
    async graphql(_query, { variables: { ids, locationId } }) {
      shopifyRequests += 1;
      try {
        return Response.json({
          data: {
            location: { id: locationId },
            nodes: ids.map((id) => ({
              id,
              tracked: true,
              inventoryLevel: id.startsWith(locationId + "-")
                ? { quantities: [{ name: "on_hand", quantity }] } : null,
            })),
          },
        });
      } catch (error) {
        shopifyErrors += 1;
        throw error;
      }
    },
  };
}

async function measure(operation, run) {
  const previous = { dbStatements, shopifyRequests, shopifyErrors, rollbacks };
  const started = performance.now();
  let result;
  let failure;
  try {
    result = await run();
  } catch (error) {
    failure = error;
  }
  console.log(JSON.stringify({
    operation,
    milliseconds: Math.round(performance.now() - started),
    dbStatements: dbStatements - previous.dbStatements,
    shopifyRequests: shopifyRequests - previous.shopifyRequests,
    shopifyErrors: shopifyErrors - previous.shopifyErrors,
    rollbacks: rollbacks - previous.rollbacks,
    error: failure?.message,
  }));
  if (failure) throw failure;
  return result;
}

async function seedSource(shop, locationId, countNumber, size, fixtures) {
  const source = await db.inventoryCount.create({
    data: {
      shop, countNumber, name: "Benchmark source", area: "Benchmark",
      locationId, locationName: locationId, productTypes: [], status: "REVIEW",
    },
  });
  fixtures.push(source.id);
  for (let offset = 0; offset < size; offset += INVENTORY_LINE_BATCH_SIZE) {
    await db.inventoryCountLine.createMany({
      data: Array.from({ length: Math.min(INVENTORY_LINE_BATCH_SIZE, size - offset) }, (_, index) => {
        const id = locationId + "-" + (offset + index);
        return {
          inventoryCountId: source.id, inventoryItemId: id, productId: id, variantId: id,
          productTitle: "Benchmark product " + id, countedQuantity: 3, status: "COUNTED",
        };
      }),
    });
  }
  return source.id;
}

try {
  for (const size of [500, 1_000, 2_500, 5_000, 10_000, 25_000]) {
    // Each iteration owns a separate synthetic shop. Cleanup targets only its fixtures.
    const shop = "inventory-benchmark-" + randomUUID() + ".invalid";
    const fixtures = [];
    try {
      const sourceIds = [
        await seedSource(shop, "museum", 1, size / 2, fixtures),
        await seedSource(shop, "event", 2, size / 2, fixtures),
      ];
      const { version } = await measure("preview " + size, () => prepareInventoryMerge(shop, sourceIds));
      const { id } = await measure("merge " + size, () => createMergedInventoryCount({
        admin: mockAdmin(10), shop, sourceIds, version,
        configuration: { name: "Benchmark merge", area: "Benchmark", employee: "Benchmark" },
      }));
      fixtures.push(id);
      const created = await db.inventoryCount.findUnique({
        where: { id },
        include: { sources: true, lines: { select: { inventoryItemId: true } } },
      });
      assert.equal(created.countNumber, 3);
      assert.equal(created.sources.length, 2);
      assert.equal(created.lines.length, size);
      const ids = created.lines.map((line) => line.inventoryItemId);
      const { refreshedAt } = await measure("refresh " + size, async () => {
        const quantities = await getMergedInventoryQuantities(mockAdmin(15), created.sources, ids);
        return refreshReviewInventory({ shop, countId: id, quantities });
      });
      const lines = await db.inventoryCountLine.count({
        where: {
          inventoryCountId: id, countedQuantity: 3, startingQuantity: 10,
          reviewShopifyQuantity: 15, reviewShopifyRefreshedAt: refreshedAt,
        },
      });
      assert.equal(lines, size);
      if (size === 25_000) {
        await assert.rejects(measure("reject unavailable refresh " + size, () =>
          refreshReviewInventory({ shop, countId: id, quantities: {} })), /previous snapshot was preserved/);
        const after = await db.inventoryCount.findUnique({ where: { id } });
        assert.deepEqual(after.reviewInventoryRefreshedAt, refreshedAt);
        assert.equal(await db.inventoryCountLine.count({
          where: { inventoryCountId: id, reviewShopifyQuantity: 15, reviewShopifyRefreshedAt: refreshedAt },
        }), size);
      }
    } finally {
      for (const id of fixtures.reverse()) {
        await db.inventoryCount.delete({ where: { id, shop } });
      }
    }
  }
} finally {
  await db.$disconnect();
}
