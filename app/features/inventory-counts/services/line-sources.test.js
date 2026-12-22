import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { reconstructMissingSources } from "./line-sources.server.js";

test("merged lines retain zero and overlapping sources at 25,000 items", async (t) => {
  const vite = await createServer({
    configFile: false,
    plugins: [{
      name: "table-test-router",
      transform(code, id) {
        if (id.endsWith("/CountLinesTable.jsx")) {
          return code + '\nexport { MemoryRouter } from "react-router"';
        }
      },
    }],
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  t.after(() => vite.close());
  const root = "/app/features/inventory-counts";
  const { prepareInventoryMerge } = await vite.ssrLoadModule(root + "/services/merge-inventory-counts.server.js");
  const { CountLinesTable, MemoryRouter } = await vite.ssrLoadModule(root + "/components/CountLinesTable.jsx");
  const items = Array.from({ length: 25000 }, (_, i) => ({
    id: String(i), inventoryItemId: String(i), countedQuantity: 0, status: "COUNTED", productTitle: "Item",
  }));
  const counts = [
    { id: "a", countNumber: 1, name: "Shelf", createdAt: new Date(), locationId: "L", lines: items },
    { id: "b", countNumber: 2, name: " ", createdAt: new Date(), locationId: "L", lines: [items[0]] },
  ];
  const snapshot = await prepareInventoryMerge("shop", ["a", "b"], {
    inventoryCount: { findMany: async () => counts },
  });
  counts[1].lines = [items[1]];
  assert.equal(await reconstructMissingSources(snapshot, "shop", {}), false);
  assert.equal(snapshot.lines.length, 25000);
  assert.deepEqual(snapshot.lines[0].sourceCountIds, ["a", "b"]);
  assert.deepEqual(snapshot.lines[1].sourceCountIds, ["a"]);
  const render = (sources) => renderToStaticMarkup(createElement(MemoryRouter, {},
    createElement(CountLinesTable, {
      lines: snapshot.lines.slice(0, 2), sources, countStatus: "REVIEW", sortingDisabled: true,
    })));
  const html = render(snapshot.sources);
  assert.match(html, /Source Count/);
  assert.match(html, /href="\/app\/inventory-counts\/a"[^>]*>Shelf<\/a>, <a [^>]*href="\/app\/inventory-counts\/b"[^>]*>002<\/a>/);
  assert.equal(html.split(">Shelf</a>").length, 3);
  assert.doesNotMatch(render(), /Source Count/);
});

test("legacy references use one shop-scoped lookup including archived counts", async () => {
  const count = {
    sources: [{ sourceCountId: "a" }],
    lines: [{ inventoryItemId: "1" }, { inventoryItemId: "2" }],
  };
  let calls = 0;
  await reconstructMissingSources(count, "shop", {
    inventoryCountLine: { async findMany({ where }) {
      calls++;
      assert.deepEqual(where, { inventoryCountId: { in: ["a"] }, inventoryCount: { shop: "shop" } });
      return [{ inventoryItemId: "1", inventoryCountId: "a" }];
    } },
  });
  assert.equal(calls, 1);
  assert.deepEqual(count.lines.map((line) => line.sourceCountIds), [["a"], []]);
});
