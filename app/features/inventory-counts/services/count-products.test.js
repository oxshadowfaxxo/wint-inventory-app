import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import {
  searchShopifyVariants,
  getShopifyVariantForAddition,
} from "./shopify-inventory.server.js";
import { searchInventoryCountLines } from "../utils/inventory-count-search.js";

const catalog = ["Red", "Blue"].map((title, index) => ({
  id: "variant" + index,
  title,
  barcode: "1234" + index,
  sku: "MUG-" + title,
  product: { id: "11", title: "Garden Mug", status: "ACTIVE" },
  inventoryItem: {
    id: "item" + index,
    tracked: true,
    inventoryLevel: { quantities: [{ name: "on_hand", quantity: index * 5 }] },
  },
}));

const admin = {
  async graphql(operation, { variables: { query, variantId } }) {
    let data;
    if (variantId) {
      data = { productVariant: catalog.find((v) => v.id === variantId) };
    } else if (operation.includes("CountProductsByTitle")) {
      data = {
        products: {
          nodes: /title:gard\*/i.test(query)
            ? [{ legacyResourceId: "11" }]
            : [],
        },
      };
    } else {
      const nodes = catalog.filter(
        (v) =>
          query.includes("product_id:11") ||
          ["sku", "barcode"].some((field) => {
            const term = query.split(field + ":")[1].split(/[ )]/)[0];
            return term.endsWith("*")
              ? v[field].startsWith(term.slice(0, -1))
              : term === JSON.stringify(v[field]);
          }),
      );
      data = { productVariants: { nodes } };
    }
    return { json: async () => ({ data }) };
  },
};

test("catalog title, SKU and barcode prefixes, exact results and zero inventory", async () => {
  for (const term of ["gArD", "MUG-", "1234"]) {
    const results = await searchShopifyVariants(admin, "loc", term);
    assert.deepEqual(
      results.map((v) => v.startingQuantity),
      [0, 5],
    );
  }
  for (const term of ["MUG-Red", "12340"]) {
    const results = await searchShopifyVariants(admin, "loc", term);
    assert.deepEqual(
      results.map((v) => v.variantId),
      ["variant0"],
    );
  }
});

test("manual additions freeze one variant and scans only update existing lines", async () => {
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name === "../../../db.server")
        return {
          shortCircuit: true,
          url: "data:text/javascript,export default {}",
        };
      return next(name, context);
    },
  });
  const { default: db } =
    await import("data:text/javascript,export default {}");
  const { addProductToInventoryCount, scanInventoryCountBarcode } =
    await import("./inventory-count-workflow.server.js");
  hooks.deregister();
  const lines = [];
  let countType = "BLANK_SCAN";
  db.$transaction = (fn) => fn(db);
  db.inventoryCount = {
    findFirst: () => ({ id: "sheet", status: "COUNTING", countType }),
  };
  db.inventoryCountLine = {
    findUnique: ({ where }) =>
      lines.find(
        (line) =>
          line.inventoryItemId ===
          where.inventoryCountId_inventoryItemId.inventoryItemId,
      ),
    create: ({ data }) => lines.push({ id: "line", ...data }),
    findMany: ({ where }) =>
      lines.filter(
        (line) =>
          line.barcode === where.barcode &&
          line.inventoryCountId === where.inventoryCountId,
      ),
    findFirst: () => lines[0],
    update: ({ data }) =>
      Object.assign(lines[0], data, {
        countedQuantity:
          lines[0].countedQuantity + data.countedQuantity.increment,
      }),
  };
  const args = { shop: "shop", countId: "sheet" };
  const variant = await getShopifyVariantForAddition(admin, "loc", "variant0");
  await addProductToInventoryCount({ ...args, variant });
  await assert.rejects(addProductToInventoryCount({ ...args, variant }), {
    code: "DUPLICATE_VARIANT",
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].countedQuantity, 0);
  for (const term of ["garden", "red", "MUG-r", "234"])
    assert.deepEqual(searchInventoryCountLines(lines, term), lines);
  assert.deepEqual(searchInventoryCountLines(lines, "Blue"), []);
  await scanInventoryCountBarcode({ ...args, barcode: "12340" });
  assert.equal(lines[0].countedQuantity, 1);
  assert.ok(lines[0].firstScannedAt && lines[0].lastScannedAt);
  assert.equal(lines[0].startingQuantity, 0);
  const before = structuredClone(lines);
  for (countType of ["BLANK_SCAN", "PRODUCT_TYPE"]) {
    for (const barcode of ["12341", "invalid", "123400"]) {
      await assert.rejects(scanInventoryCountBarcode({ ...args, barcode }), {
        code: "BARCODE_NOT_FOUND",
        message: "Barcode not found in current count.",
      });
    }
  }
  assert.deepEqual(lines, before);
});
