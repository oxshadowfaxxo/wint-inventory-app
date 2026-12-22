export async function reconstructMissingSources(count, shop, db) {
  const missing = new Map();
  for (const line of count.lines) {
    if (line.sourceCountIds == null) missing.set(line.inventoryItemId, line);
  }
  if (!missing.size) return false;

  const rows = await db.inventoryCountLine.findMany({
    where: {
      inventoryCountId: { in: count.sources.map((source) => source.sourceCountId) },
      inventoryCount: { shop },
    },
    select: { inventoryItemId: true, inventoryCountId: true },
    orderBy: { inventoryCount: { countNumber: "asc" } },
  });
  for (const line of missing.values()) line.sourceCountIds = [];
  for (const row of rows) {
    missing.get(row.inventoryItemId)?.sourceCountIds.push(row.inventoryCountId);
  }
  return true;
}
