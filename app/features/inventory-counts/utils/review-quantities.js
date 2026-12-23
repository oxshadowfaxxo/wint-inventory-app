export function inventoryChange({ startingQuantity, reviewShopifyQuantity }) {
  if (startingQuantity == null || reviewShopifyQuantity == null) return null;
  return reviewShopifyQuantity - startingQuantity;
}

export function reviewVariance(line) {
  const change = inventoryChange(line);
  if (change == null) return null;
  const adjustedCount = line.countedQuantity + change;
  return adjustedCount - line.reviewShopifyQuantity;
}
