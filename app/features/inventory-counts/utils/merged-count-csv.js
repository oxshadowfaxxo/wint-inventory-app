export function mergedCountCsv(lines) {
  const rows = [
    ["Inventory item ID", "Product", "Variant", "SKU", "Barcode", "Starting", "Counted",
      "Current Shopify", "Review variance", "Status", "Unresolved source", "Committed uncounted"],
    ...lines.map((line) => [
      line.inventoryItemId, line.productTitle, line.variantTitle, line.sku, line.barcode,
      line.startingQuantity, line.countedQuantity, line.reviewShopifyQuantity,
      line.reviewShopifyQuantity == null ? null : line.countedQuantity - line.reviewShopifyQuantity,
      line.status, line.unresolvedSource, line.committedUncounted,
    ]),
  ];
  return rows.map((row) => row.map((value) => {
    const text = typeof value === "string" && /^[\s]*[=+@-]|^[\t\r\n]/.test(value)
      ? "'" + value : String(value ?? "");
    return '"' + text.replaceAll('"', '""') + '"';
  }).join(",")).join("\r\n");
}
