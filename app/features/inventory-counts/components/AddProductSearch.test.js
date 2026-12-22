import assert from "node:assert/strict";
import { createRequire } from "node:module";
import process from "node:process";
import test from "node:test";
import { build } from "esbuild";

// Use an externally installed Playwright without adding app dependencies.
const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require("playwright"));
} catch (error) {
  if (error.code !== "MODULE_NOT_FOUND") throw error;
}

test(
  "Add Products submissions",
  {
    skip: !chromium && "Provide Playwright on NODE_PATH for browser coverage",
  },
  async (t) => {
    const browser = await chromium.launch({
      executablePath: process.env.CHROME_PATH,
    });
    t.after(() => browser.close());
    const bundle = await build({
      bundle: true,
      write: false,
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      stdin: {
        loader: "jsx",
        resolveDir: import.meta.dirname,
        contents: `
        import { createRoot } from "react-dom/client";
        import { createMemoryRouter, RouterProvider, useLoaderData } from "react-router";
        import { AddProductSearch } from "./AddProductSearch";
        window.calls = [];
        const variants = ["Red","Blue"].map((variantTitle, index) => ({
          productId:"product", productTitle:"Mug", variantTitle,
          variantId:"gid://shopify/ProductVariant/" + (123 + index), startingQuantity:index
        }));
        const ids = [];
        function Count() {
          const added = useLoaderData();
          return <><output>{added.length}</output><AddProductSearch countId="sheet" existingVariantIds={added} /></>;
        }
        const record = async ({request}) => {
          const fields = request.method === "POST" ? Object.fromEntries(await request.formData()) : null;
          window.calls.push([request.method, request.url, fields, request.headers.get("content-type")]);
          if (fields) {
            if (window.failAdd) return {error:"Could not add variant."};
            ids.push(fields.variantId);
            return {added:true};
          }
          if (new URL(request.url).searchParams.get("search") === "Mug") return {searched:true, results:variants};
          return {searched:true, results:[]};
        };
        window.router = createMemoryRouter([
          {path:"/app/inventory-counts/:countId/count", action:record,
           loader:()=>[...ids],element:<Count />},
          {path:"/app/inventory-counts/:countId/product-search", loader:record,shouldRevalidate:()=>false},
        ], {initialEntries:["/app/inventory-counts/sheet/count?embedded=1"]});
        createRoot(document.querySelector("main")).render(<RouterProvider router={window.router} />);
      `,
      },
    });
    for (const trigger of ["Enter", "Search Shopify"]) {
      await t.test(trigger, async () => {
        const page = await browser.newPage();
        await page.setContent("<main></main>");
        await page.addScriptTag({ content: bundle.outputFiles[0].text });
        const input = page.locator('input[name="search"]');
        await input.fill("Mug & #12");
        if (trigger === "Enter") await input.press("Enter");
        else await page.getByText("Search Shopify", { exact: true }).click();
        await page
          .getByText("No Shopify products matched your search.")
          .waitFor();
        const { calls, location } = await page.evaluate(() => ({
          calls: window.calls,
          location: window.router.state.location,
        }));
        assert.equal(
          location.pathname + location.search,
          "/app/inventory-counts/sheet/count?embedded=1",
        );
        assert.equal(calls.length, 1);
        assert.equal(calls[0][0], "GET");
        const url = new URL(calls[0][1]);
        assert.equal(
          url.pathname,
          "/app/inventory-counts/sheet/product-search",
        );
        assert.deepEqual([...url.searchParams], [["search", "Mug & #12"]]);
        await page.close();
      });
    }
    await t.test(
      "Add targets one variant per click and stays on the count after a failure",
      async () => {
        const page = await browser.newPage();
        await page.setContent("<main></main>");
        await page.addScriptTag({ content: bundle.outputFiles[0].text });
        const input = page.locator('input[name="search"]');
        await input.fill("Mug");
        await input.press("Enter");
        await page.locator("summary").click();
        const buttons = page.locator("details s-button");
        await buttons.nth(1).click();
        await page.getByText("Variant added to the count.").waitFor();
        assert.equal(await page.locator("output").textContent(), "1");
        await buttons.nth(1).click();
        await page.evaluate(() => {
          window.failAdd = true;
        });
        await buttons.first().click();
        await page.getByText("Could not add variant.").waitFor();
        await page.evaluate(() => {
          window.failAdd = false;
        });
        await buttons.first().click();
        await page.locator("output", { hasText: "2" }).waitFor();
        const calls = await page.evaluate(() => window.calls);
        assert.equal(calls.length, 4);
        for (const [i, id] of [124, 123, 123].entries()) {
          const [method, url, fields, type] = calls[i + 1];
          assert.equal(method, "POST");
          assert.equal(
            new URL(url).pathname,
            "/app/inventory-counts/sheet/count",
          );
          assert.match(type, /^application\/x-www-form-urlencoded/);
          assert.deepEqual(fields, {
            intent: "add-product",
            countId: "sheet",
            variantId: "gid://shopify/ProductVariant/" + id,
          });
        }
        await page.close();
      },
    );
  },
);
