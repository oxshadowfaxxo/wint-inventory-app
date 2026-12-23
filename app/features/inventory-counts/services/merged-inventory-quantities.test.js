import assert from "node:assert/strict";
import test from "node:test";
import { getCurrentInventoryQuantities, getMergedInventoryQuantities } from "./shopify-inventory.server.js";
import { mergedCountCsv } from "../utils/merged-count-csv.js";

function mockAdmin(levels) {
  const calls = [];
  const admin = {
    async graphql(_query, { variables: { ids, locationId } }) {
      calls.push({ ids, locationId });
      return Response.json({
        data: {
          location: levels[locationId] ? { id: locationId } : null,
          nodes: ids.map((id) => {
            const value = levels[locationId]?.[id];
            if (value === "deleted") return null;
            return {
              id,
              tracked: value !== "untracked",
              inventoryLevel: value === "missing-quantity" ? { quantities: [] }
                : Number.isInteger(value) ? { quantities: [{ name: "on_hand", quantity: value }] } : null,
            };
          }),
        },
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

test("unstocked tracked items contribute zero only to merged totals", async () => {
  const { admin } = mockAdmin({
    museum: { A: 7, B: 0, C: 4, D: 4, E: 4 },
    event: { B: 0, C: "deleted", D: "untracked", E: "missing-quantity" },
  });
  const sources = [{ locationId: "museum" }, { locationId: "event" }];
  const ids = ["A", "B", "C", "D", "E"];
  assert.deepEqual(await getMergedInventoryQuantities(admin, sources, ids),
    { A: 7, B: 0, C: null, D: null, E: null });
  assert.deepEqual(await getCurrentInventoryQuantities(admin, "event", ids),
    { A: null, B: 0, C: null, D: null, E: null });
  await assert.rejects(getMergedInventoryQuantities(admin, [{ locationId: "missing" }], ids),
    /location is no longer available/);
});

test("Shopify batches split when requested cost exceeds the limit", async () => {
  const { admin, calls } = mockAdmin({ museum: { A: 5, B: 10 } });
  const costLimited = {
    graphql(query, options) {
      if (options.variables.ids.length > 1) {
        return Response.json({ errors: [{ extensions: { code: "MAX_COST_EXCEEDED" } }] });
      }
      return admin.graphql(query, options);
    },
  };
  assert.deepEqual(await getCurrentInventoryQuantities(costLimited, "museum", ["A", "B"]), { A: 5, B: 10 });
  assert.equal(calls.length, 2);
});

test("GraphQL SDK throttling and HTTP 503 can recover within the retry budget", async () => {
  const { admin } = mockAdmin({ museum: { A: 5 } });
  let attempts = 0;
  const transient = {
    async graphql(query, options) {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error("Throttled"), {
          response: { status: 200 },
          body: {
            errors: { graphQLErrors: [{ extensions: { code: "THROTTLED" } }] },
            extensions: { cost: { requestedQueryCost: 4, throttleStatus: { currentlyAvailable: 0, maximumAvailable: 100, restoreRate: 100 } } },
          },
        });
      }
      if (attempts === 2) return new Response(null, { status: 503 });
      return admin.graphql(query, options);
    },
  };
  assert.deepEqual(await getCurrentInventoryQuantities(transient, "museum", ["A"]), { A: 5 });
  assert.equal(attempts, 3);
});

test("successful responses pace the next batch using Shopify's remaining budget", async () => {
  let attempts = 0;
  const admin = { async graphql(_query, { variables: { ids, locationId } }) {
    attempts += 1;
    return Response.json({
      data: { location: { id: locationId }, nodes: ids.map((id) => ({ id, tracked: false })) },
      extensions: { cost: { requestedQueryCost: 20, throttleStatus: { currentlyAvailable: 0, restoreRate: 1 } } },
    });
  } };
  const locations = [{ locationId: "museum" }, { locationId: "event" }];
  await assert.rejects(getMergedInventoryQuantities(admin, locations, ["A"]), /rate limit/);
  assert.equal(attempts, 1);
});

test("persistent HTTP throttling stops at three attempts", async () => {
  let attempts = 0;
  const admin = { async graphql() {
    attempts += 1;
    return new Response(null, { status: 429, headers: { "Retry-After": "0" } });
  } };
  await assert.rejects(getCurrentInventoryQuantities(admin, "museum", ["A"]));
  assert.equal(attempts, 3);
});

test("an unsuccessful Shopify request propagates an error", async () => {
  let attempts = 0;
  const admin = {
    async graphql() {
      attempts += 1;
      return Response.json({ errors: [{ message: "Unavailable", extensions: { code: "ACCESS_DENIED" } }] });
    },
  };
  await assert.rejects(getMergedInventoryQuantities(admin, [{ locationId: "museum" }], ["A"]), /Unavailable/);
  assert.equal(attempts, 1);
});

test("merged CSV preserves counted zero and negative variance, and escapes text", () => {
  const line = {
    inventoryItemId: "item",
    productTitle: 'Test, "product"',
    sku: "=1+1",
    countedQuantity: 0,
    startingQuantity: 5,
    reviewShopifyQuantity: 3,
    status: "UNCOUNTED",
    unresolvedSource: true,
    committedUncounted: false,
  };
  const rows = mergedCountCsv([line]).split("\r\n");
  assert.match(rows[1], /"Test, ""product"""/);
  assert.match(rows[1], /"'=1\+1"/);
  assert.match(rows[1], /"5","0","3","-2","-5","UNCOUNTED","true","false"$/);
});
