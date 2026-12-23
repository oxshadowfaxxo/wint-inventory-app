import { inventoryChange, reviewVariance } from "./review-quantities.js";

export function mergedCountCsv(lines) {
  const rows = [
    ["Inventory item ID", "Product", "Variant", "SKU", "Barcode", "Starting", "Counted",
      "Refreshed Shopify", "Inventory Change", "Variance", "Status", "Unresolved source", "Committed uncounted"],
    ...lines.map((line) => [
      line.inventoryItemId, line.productTitle, line.variantTitle, line.sku, line.barcode,
      line.startingQuantity, line.countedQuantity, line.reviewShopifyQuantity,
      inventoryChange(line), reviewVariance(line),
      line.status, line.unresolvedSource, line.committedUncounted,
    ]),
  ];
  return rows.map((row) => row.map((value) => {
    const text = typeof value === "string" && /^[\s]*[=+@-]|^[\t\r\n]/.test(value)
      ? "'" + value : String(value ?? "");
    return '"' + text.replaceAll('"', '""') + '"';
  }).join(",")).join("\r\n");
}
