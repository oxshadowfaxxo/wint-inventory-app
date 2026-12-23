import assert from "node:assert/strict";
import test from "node:test";
import { inventoryChange, reviewVariance } from "./review-quantities.js";
import { defaultReviewFilters, filterReviewCountLines } from "./review-count-filters.js";
import { mergedCountCsv } from "./merged-count-csv.js";

for (const [scenario, countedQuantity, reviewShopifyQuantity, change, variance] of [
  ["one sold", 7, 6, -1, 0],
  ["two sold", 7, 5, -2, 0],
  ["two received", 7, 9, 2, 0],
  ["shortage", 6, 6, -1, -1],
  ["overage", 8, 6, -1, 1],
  ["no movement", 7, 7, 0, 0],
  ["sold out", 7, 0, -7, 0],
]) {
  test(scenario, () => {
    const line = Object.freeze({ startingQuantity: 7, countedQuantity, reviewShopifyQuantity });
    assert.equal(inventoryChange(line), change);
    assert.equal(reviewVariance(line), variance);
  });
}

test("repeated refreshes use the frozen zero baseline", () => {
  const line = { startingQuantity: 0, countedQuantity: 1 };
  for (const quantity of [4, 3, 3, 0]) {
    line.reviewShopifyQuantity = quantity;
    assert.equal(inventoryChange(line), quantity);
    assert.equal(reviewVariance(line), 1);
  }
});

test("missing snapshots leave change and variance unavailable in merged exports", () => {
  for (const [startingQuantity, reviewShopifyQuantity] of [[null, 3], [7, null]]) {
    const line = { startingQuantity, reviewShopifyQuantity, countedQuantity: 0, status: "UNCOUNTED" };
    assert.equal(inventoryChange(line), null);
    assert.equal(reviewVariance(line), null);
    assert.match(mergedCountCsv([line]), /,"","","UNCOUNTED"/);
  }
});

test("movements do not reverse variance filters or sort order", () => {
  const short = { startingQuantity: 7, countedQuantity: 5, reviewShopifyQuantity: 0 };
  const over = { startingQuantity: 7, countedQuantity: 8, reviewShopifyQuantity: 12 };
  const filter = (settings) => filterReviewCountLines([over, short], {
    ...defaultReviewFilters(), ...settings,
  });
  assert.deepEqual(filter({ showOnly: "shortages" }), [short]);
  assert.deepEqual(filter({ sort: { column: "reviewVariance", direction: "asc" } }), [short, over]);
  assert.deepEqual(filter({ sort: { column: "absoluteVariance", direction: "desc" } }), [short, over]);
});
