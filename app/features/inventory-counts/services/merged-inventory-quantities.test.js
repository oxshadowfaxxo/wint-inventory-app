import assert from "node:assert/strict";
import test from "node:test";
import { getMergedInventoryQuantities } from "./shopify-inventory.server.js";
import { mergedCountCsv } from "../utils/merged-count-csv.js";

function mockAdmin(levels) {
  const calls = [];
  const admin = {
    async graphql(_query, { variables: { ids, locationId } }) {
      calls.push({ ids, locationId });
      return Response.json({
        data: { nodes: ids.map((id) => ({
          id,
          tracked: true,
          inventoryLevel: Object.hasOwn(levels[locationId], id)
            ? { quantities: [{ name: "on_hand", quantity: levels[locationId][id] }] }
            : null,
        })) },
      });
    },
  };
  return { admin, calls };
}

test("merged on-hand quantities sum each unique location using existing batches", async () => {
  const ids = Array.from({ length: 251 }, (_, index) => `item-${index}`);
  const levels = {
    museum: Object.fromEntries(ids.map((id) => [id, 20])),
    event: Object.fromEntries(ids.map((id) => [id, 10])),
  };
  const { admin, calls } = mockAdmin(levels);
  const sources = ["museum", "museum", "event"].map((locationId) => ({ locationId }));

  const totals = await getMergedInventoryQuantities(admin, sources, ids);

  assert.deepEqual(Object.values(totals), ids.map(() => 30));
  assert.deepEqual(calls.map(({ ids, locationId }) => [locationId, ids.length]),
    [["museum", 250], ["museum", 1], ["event", 250], ["event", 1]]);
});

test("an unavailable level makes the total unknown while an explicit zero remains valid", async () => {
  const { admin } = mockAdmin({ museum: { A: 7, B: 0 }, event: { B: 0 } });
  const sources = [{ locationId: "museum" }, { locationId: "event" }];
  assert.deepEqual(await getMergedInventoryQuantities(admin, sources, ["A", "B"]), { A: null, B: 0 });
});

test("an unsuccessful Shopify request propagates an error", async () => {
  const admin = {
    async graphql() {
      return Response.json({ errors: [{ message: "Unavailable" }] });
    },
  };
  await assert.rejects(getMergedInventoryQuantities(admin, [{ locationId: "museum" }], ["A"]), /Unavailable/);
});

test("merged CSV preserves unknown quantities, counted zero and negative variance, and escapes text", () => {
  const line = {
    inventoryItemId: "item",
    productTitle: 'Test, "product"',
    sku: "=1+1",
    countedQuantity: 0,
    reviewShopifyQuantity: 3,
    status: "UNCOUNTED",
    unresolvedSource: true,
    committedUncounted: false,
  };
  const rows = mergedCountCsv([line]).split("\r\n");
  assert.match(rows[1], /"Test, ""product"""/);
  assert.match(rows[1], /"'=1\+1"/);
  assert.match(rows[1], /"","0","3","-3","UNCOUNTED","true","false"$/);
});
