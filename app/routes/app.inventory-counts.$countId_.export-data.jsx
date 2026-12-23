import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { getExportCosts } from "../features/inventory-counts/services/shopify-inventory.server";

const pageSize = 500;

export async function loader({ request, params }) {
  const { admin, session } = await authenticate.admin(request);
  const after = new URL(request.url).searchParams.get("after");
  const count = await prisma.inventoryCount.findFirst({
    where: { id: params.countId, shop: session.shop },
    select: {
      lines: {
        where: after ? { id: { gt: after } } : {},
        orderBy: { id: "asc" },
        take: pageSize + 1,
        select: { id: true, inventoryItemId: true },
      },
      sources: !after && {
        select: { sourceCountId: true },
      },
    },
  });
  if (!count) throw new Response("Count not found", { status: 404 });

  const sources = {};
  if (count.sources?.length) {
    const ids = count.sources.map((source) => source.sourceCountId);
    const originals = await prisma.inventoryCount.findMany({
      where: { shop: session.shop, id: { in: ids } },
      select: { id: true, createdBy: true, startedAt: true, completedAt: true, notes: true },
    });
    const totals = await prisma.inventoryCountLine.groupBy({
      by: ["inventoryCountId"],
      where: { inventoryCountId: { in: originals.map(({ id }) => id) } },
      _count: { _all: true },
      _sum: { countedQuantity: true },
    });
    for (const original of originals) {
      sources[original.id] = { ...original, variants: 0, units: 0 };
    }
    for (const row of totals) {
      sources[row.inventoryCountId].variants = row._count._all;
      sources[row.inventoryCountId].units = row._sum.countedQuantity;
    }
  }
  const page = count.lines.slice(0, pageSize);
  const costs = await getExportCosts(admin, page.map((line) => line.inventoryItemId));
  return Response.json({
    costs, sources, next: count.lines.length > pageSize ? page.at(-1).id : null,
  }, { headers: { "Cache-Control": "private, no-store" } });
}
