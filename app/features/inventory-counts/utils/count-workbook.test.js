import assert from "node:assert/strict";
import test from "node:test";
import ExcelJS from "exceljs";
import { buildCountWorkbook } from "./count-workbook.js";
import { getExportCosts } from "../services/shopify-inventory.server.js";

const line = {
  inventoryItemId: "a", productTitle: "=1+1", variantTitle: "Blue", sku: "0012",
  barcode: "000034", startingQuantity: 7, countedQuantity: 5, reviewShopifyQuantity: 6,
  status: "COUNTED",
};
const count = {
  countNumber: 15, countType: "PRODUCT_TYPE", name: "Winter", area: "Main",
  locationName: "Shop", createdBy: "Alice", status: "REVIEW", notes: "One\nTwo",
  startedAt: "2026-07-01T14:30:00Z", reviewInventoryRefreshedAt: "2026-07-02T14:30:00Z",
  lines: [line],
};
const values = (sheet, row) => sheet.getRow(row).values.slice(1);
const summaryOf = (book) => Object.fromEntries(book.worksheets[0].getSheetValues().slice(1)
  .filter(Boolean).map((row) => [row[1], row[2]]));

async function reopen(book) {
  const bytes = await book.xlsx.writeBuffer();
  const result = new ExcelJS.Workbook();
  await result.xlsx.load(bytes);
  return result;
}

test("standard workbook round trip preserves headers, text, dates, money and net totals", async () => {
  const book = await reopen(buildCountWorkbook({ ...count, lines: [
    line, { ...line, inventoryItemId: "b", countedQuantity: 8 },
    { ...line, inventoryItemId: "c", countedQuantity: 7 },
  ] }, { a: 12.5, b: 15, c: 20 }));
  assert.deepEqual(book.worksheets.map((s) => s.name), ["Count Summary", "Inventory Details"]);
  const sheet = book.worksheets[1];
  assert.equal(sheet.views[0].ySplit, 1);
  assert.deepEqual(values(sheet, 1), [
    "Count Number", "Count Name", "Count Area", "Product", "Variant", "SKU", "Barcode",
    "Cost", "Starting Shopify", "Counted", "Refreshed Shopify", "Inventory Change",
    "Variance", "Variance Cost", "Status",
  ]);
  assert.deepEqual(values(sheet, 2), [
    "015", "Winter", "Main", "=1+1", "Blue", "0012", "000034", 12.5, 7, 5, 6, -1, -2, -25, "COUNTED",
  ]);
  assert.match(sheet.getCell("H2").numFmt, /\$/);
  assert.equal(sheet.getCell("N3").value, 15);
  assert.equal(sheet.getCell("N4").value, 0);
  const summary = summaryOf(book);
  assert.equal(summary["Count Number"], "015");
  assert.equal(summary["Date Started"].getUTCHours(), new Date(count.startedAt).getHours());
  assert.equal(summary.Notes, count.notes);
  assert.equal(summary["Products with Inventory Changes"], 3);
  assert.equal(summary["Products with Variance"], 2);
  assert.equal(summary["Total Shortage Cost"], 25);
  assert.equal(summary["Total Overage Cost"], 15);
  assert.equal(summary["Net Variance Cost"], -10);
  assert.equal(summary["Net Variance"], -1);
});

test("merged sources use original employees, missing records and independent totals", async () => {
  const book = await reopen(buildCountWorkbook({ ...count, countType: "MERGED", sources: [
    { sourceCountId: "x", countNumber: 2, name: "Morning", area: "North", locationName: "Shop" },
    { sourceCountId: "y", countNumber: 3 },
  ] }, {}, { x: { createdBy: "Sam", variants: 1, units: 3, notes: "Checked" } }));
  assert.deepEqual(book.worksheets.map((s) => s.name), ["Count Summary", "Inventory Details", "Source Counts"]);
  const sheet = book.worksheets[2];
  assert.equal(sheet.views[0].ySplit, 1);
  assert.deepEqual(values(sheet, 1), [
    "Source Count Number", "Source Count Name", "Shopify Location", "Count Area",
    "Counted By", "Date Started", "Date Completed", "Total Product Variants", "Total Units Counted", "Notes",
  ]);
  assert.deepEqual(values(sheet, 2).slice(0, 5), ["002", "Morning", "Shop", "North", "Sam"]);
  assert.deepEqual(values(sheet, 2).slice(7), [1, 3, "Checked"]);
  assert.equal(sheet.getCell("E3").value, "Unknown");
  assert.equal(summaryOf(book)["Total Product Variants"], 1);
  assert.equal(summaryOf(book)["Total Units Counted"], 5);
  assert.match(summaryOf(book)["Financial totals"], /Incomplete/);
  for (const cell of ["H2", "N2"]) assert.equal(book.worksheets[1].getCell(cell).value, null);
});

test("partial counts are visible but excluded, explicit zero and free items remain numeric", () => {
  const book = buildCountWorkbook({ ...count, lines: [
    { ...line, status: "UNCOUNTED", countedQuantity: 0, committedUncounted: true },
    { ...line, status: "UNCOUNTED", unresolvedSource: true },
    { ...line, countedQuantity: 0, reviewShopifyQuantity: 0 },
    { ...line, reviewShopifyQuantity: null },
  ] }, { a: 0 });
  const sheet = book.worksheets[1];
  for (const cell of ["J2", "M2", "N2", "M3", "N3", "M5"]) assert.equal(sheet.getCell(cell).value, null);
  assert.equal(sheet.getCell("J3").value, 5);
  assert.deepEqual(values(sheet, 4).slice(7, 14), [0, 7, 0, 0, -7, -7, -0]);
  assert.equal(summaryOf(book)["Total Shortage Units"], 7);
});

test("unrefreshed count uses frozen variance and leaves refresh cells blank", () => {
  const sheet = buildCountWorkbook({ ...count, reviewInventoryRefreshedAt: null,
    lines: [{ ...line, reviewShopifyQuantity: null }] }).worksheets[1];
  assert.equal(sheet.getCell("K2").value, null);
  assert.equal(sheet.getCell("L2").value, null);
  assert.equal(sheet.getCell("M2").value, -2);
});

test("costs use unique batches, ignore missing and foreign amounts, and retain zero", async () => {
  const calls = [];
  const admin = { async graphql(query, { variables: { ids } }) {
    assert.match(query, /unitCost/);
    calls.push(ids.length);
    return Response.json({ data: { nodes: ids.map((id) => ({
      id, unitCost: id === "1" ? null : { amount: id, currencyCode: id === "2" ? "CAD" : "USD" },
    })) } });
  } };
  const costs = await getExportCosts(admin, [...Array.from({ length: 501 }, (_, i) => String(i)), "0"]);
  assert.deepEqual(calls, [250, 250, 1]);
  assert.equal(costs["0"], 0);
  assert.equal(costs["1"], undefined);
  assert.equal(costs["2"], undefined);
  assert.equal(costs["500"], 500);
});
