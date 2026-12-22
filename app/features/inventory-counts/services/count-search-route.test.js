import assert from "node:assert/strict";
import process from "node:process";
import test from "node:test";
import { createRequestHandler } from "react-router";
import { createServer } from "vite";

const origin = "https://localhost:3458";
const path = "/app/inventory-counts/sheet/count";
const add = {
  intent: "add-product",
  countId: "sheet",
  variantId: "gid://shopify/ProductVariant/123",
};
function submission(target, fields = add) {
  return new Request(target + path + ".data", {
    method: "POST",
    headers: { origin },
    body: new URLSearchParams(fields),
  });
}

test("only the configured development proxy can forward a cross-origin count POST", async (t) => {
  const original = process.env;
  t.after(() => {
    process.env = original;
  });
  async function config(mode, url = origin) {
    process.env = { ...original, NODE_ENV: mode, SHOPIFY_APP_URL: url };
    return (
      await import(
        "../../../../react-router.config.js?" + mode + encodeURIComponent(url)
      )
    ).default;
  }
  const dev = await config("development");
  const prod = await config("production");
  const tunnel = "https://current.trycloudflare.com";
  const tunneled = await config("development", tunnel);
  assert.deepEqual(dev.allowedActionOrigins, ["localhost:3458"]);
  assert.deepEqual(prod.allowedActionOrigins, []);
  let calls = 0;
  let received;
  async function action({ request }) {
    calls++;
    assert.equal(request.method, "POST");
    assert.equal(new URL(request.url).pathname, path);
    assert.match(
      request.headers.get("content-type"),
      /^application\/x-www-form-urlencoded/,
    );
    received = Object.fromEntries(await request.formData());
    return { ok: true };
  }
  async function send(config, target, from = origin, fields = add) {
    const handler = createRequestHandler(
      {
        allowedActionOrigins: config.allowedActionOrigins,
        routeDiscovery: { manifestPath: "/__manifest" },
        future: {},
        routes: {
          root: { id: "root", path: "/", module: { default() {} } },
          count: {
            id: "count",
            parentId: "root",
            path: "app/inventory-counts/:countId/count",
            module: { action },
          },
        },
        entry: { module: { handleError() {} } },
        assets: { routes: {} },
        ssr: true,
      },
      "development",
    );
    const request = submission(target, fields);
    request.headers.set("origin", from);
    const response = await handler(request);
    await response.text();
    return response.status;
  }
  const local = "http://localhost:57068";
  assert.equal(await send(prod, local), 400);
  assert.equal(await send(dev, local, "https://localhost:3459"), 400);
  assert.equal(
    await send(tunneled, local, "https://other.trycloudflare.com"),
    400,
  );
  assert.equal(
    await send(await config("production", tunnel), local, tunnel),
    400,
  );
  assert.equal(calls, 0);
  assert.equal(await send(dev, local), 200);
  assert.equal(
    await send(prod, "https://app.example", "https://app.example"),
    200,
  );
  for (const fields of [
    add,
    { intent: "scan-barcode", countId: "sheet", barcode: "123" },
    { intent: "increment-line", countId: "sheet", lineId: "line" },
    { intent: "remove-count-lines", countId: "sheet", lineIds: "line" },
    { intent: "save", notes: "" },
    { intent: "finish", notes: "" },
  ]) {
    assert.equal(await send(tunneled, local, tunnel, fields), 200);
    assert.deepEqual(received, fields);
  }
});

async function routeFixtures(t) {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
    plugins: [
      {
        name: "count-search-fixtures",
        enforce: "pre",
        load(id) {
          if (id.endsWith("/app/shopify.server.js"))
            return "export const authenticate = {}";
          if (id.endsWith("/app/db.server.js")) return "export default {}";
        },
      },
    ],
  });
  t.after(() => vite.close());
  const { authenticate } = await vite.ssrLoadModule("/app/shopify.server.js");
  const { default: db } = await vite.ssrLoadModule("/app/db.server.js");
  return { vite, authenticate, db };
}

test("catalog GET authenticates, returns inline errors, and preserves redirects", async (t) => {
  const { vite, authenticate, db } = await routeFixtures(t);
  const { clientLoader, loader } = await vite.ssrLoadModule(
    "/app/routes/app.inventory-counts.$countId_.product-search.jsx",
  );
  db.inventoryCount = {
    findFirst: () => ({ status: "COUNTING", locationId: "loc" }),
  };
  let failing = true;
  const request = new Request(
    origin + "/app/inventory-counts/sheet/product-search?search=Mug",
  );
  authenticate.admin = async (received) => {
    assert.equal(received, request);
    assert.equal(received.bodyUsed, false);
    return {
      session: { shop: "shop" },
      admin: {
        graphql: async () => {
          if (failing) throw new Error("upstream failure");
          return {
            json: async () => ({
              data: { products: { nodes: [] }, productVariants: { nodes: [] } },
            }),
          };
        },
      },
    };
  };
  const invoke = () => loader({ request, params: { countId: "sheet" } });
  const failure = await invoke();
  assert.match(failure.error, /Could not search Shopify/);
  failing = false;
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await invoke(), { results: [], searched: true });
  }
  const reject = (error) =>
    clientLoader({
      request,
      serverLoader: async () => {
        throw error;
      },
    });
  assert.deepEqual(await reject(new Error("Bad Request")), failure);
  const redirect = Response.redirect(origin + "/auth");
  await assert.rejects(reject(redirect), (error) => error === redirect);
  const unauthorized = new Response(null, { status: 401 });
  await assert.rejects(reject(unauthorized), (error) => error === unauthorized);
});

test("the count action freezes the selected location quantity and retains scanned lines on reopen", async (t) => {
  const { vite, authenticate, db } = await routeFixtures(t);
  const { action, loader, clientAction } = await vite.ssrLoadModule(
    "/app/routes/app.inventory-counts.$countId_.count.jsx",
  );
  const params = { countId: "sheet" };
  const lines = [];
  const lookups = [];
  const session = { shop: "store.example" };
  const admin = {
    async graphql(_query, { variables }) {
      lookups.push(variables);
      const { variantId } = variables;
      const variant = {
        id: variantId,
        barcode: variantId === add.variantId ? "123" : "124",
        product: { id: "p", title: "Mug", status: "ACTIVE" },
        inventoryItem: {
          id: "item-" + variantId,
          tracked: true,
          inventoryLevel: {
            quantities: [
              {
                name: "on_hand",
                quantity: variantId === add.variantId ? 5 : 0,
              },
            ],
          },
        },
      };
      return { json: async () => ({ data: { productVariant: variant } }) };
    },
  };
  let authenticated;
  authenticate.admin = async (request) => {
    authenticated = request;
    return { session, admin };
  };
  db.$transaction = (fn) => fn(db);
  db.inventoryCount = {
    findFirst: ({ where }) => {
      if (where.shop !== session.shop || where.id !== params.countId)
        return null;
      return {
        id: "sheet",
        countNumber: 1,
        status: "COUNTING",
        countType: "PRODUCT_TYPE",
        locationId: "loc",
        lines: structuredClone(lines),
      };
    },
  };
  db.inventoryCountLine = {
    findUnique: ({ where }) =>
      lines.find(
        (line) =>
          line.inventoryItemId ===
          where.inventoryCountId_inventoryItemId.inventoryItemId,
      ),
    create: ({ data }) => lines.push({ id: String(lines.length), ...data }),
    findMany: ({ where }) =>
      lines.filter((line) => line.barcode === where.barcode),
    findFirst: ({ where }) => lines.find((line) => line.id === where.id),
    update: ({ where, data }) => {
      const line = lines.find((item) => item.id === where.id);
      return Object.assign(line, data, {
        countedQuantity: line.countedQuantity + data.countedQuantity.increment,
      });
    },
  };
  async function post(fields) {
    const request = submission(origin, fields);
    const result = await action({ request, params });
    assert.equal(authenticated, request);
    return result;
  }
  assert.ok((await post({ ...add, countId: "other" })).error);
  assert.ok(
    (await post({ ...add, variantId: "gid://shopify/Product/123" })).error,
  );
  assert.equal(lookups.length, 0);
  assert.equal((await post(add)).added, true);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].countedQuantity, 0);
  assert.equal(
    (await post({ intent: "scan-barcode", countId: "sheet", barcode: "123" }))
      .scan.line.countedQuantity,
    1,
  );
  const scanned = structuredClone(lines[0]);
  const second = { ...add, variantId: "gid://shopify/ProductVariant/124" };
  assert.equal((await post(second)).added, true);
  assert.match((await post(second)).error, /already in the count/);
  assert.deepEqual(
    lookups,
    [add, second, second].map(({ variantId }) => ({
      locationId: "loc",
      variantId,
    })),
  );
  const { count } = await loader({
    request: new Request(origin + path),
    params,
  });
  assert.deepEqual(count.lines[0], scanned);
  assert.deepEqual(
    count.lines.map((line) => [
      line.variantId,
      line.startingQuantity,
      line.countedQuantity,
    ]),
    [
      [add.variantId, 5, 1],
      [second.variantId, 0, 0],
    ],
  );
  const reject = (fields, error) =>
    clientAction({
      request: submission(origin, fields),
      serverAction: async () => {
        throw error;
      },
    });
  assert.match(
    (await reject(add, new Error("Bad Request"))).data.error,
    /Could not confirm/,
  );
  const redirect = Response.redirect(origin + "/auth");
  await assert.rejects(reject(add, redirect), (error) => error === redirect);
  await assert.rejects(
    reject({ intent: "save" }, new Error("save failed")),
    /save failed/,
  );
});
