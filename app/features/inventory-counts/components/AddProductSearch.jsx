/* eslint-disable react/prop-types */
import { useFetcher } from "react-router";

function AddProductResult({ countId, result, alreadyInCount }) {
  const fetcher = useFetcher();
  const busy = fetcher.state !== "idle";
  const added = fetcher.data?.added === true;
  return (
    <s-box padding="base" borderWidth="base" borderRadius="base">
      <s-stack direction="block" gap="small">
        <s-text>Variant: {result.variantTitle || "—"}</s-text>
        <s-text>
          SKU: {result.sku || "—"} · Barcode: {result.barcode || "—"}
        </s-text>
        <s-text>Product type: {result.productType || "Uncategorized"}</s-text>
        <s-text>Current on-hand: {result.startingQuantity}</s-text>
        <s-button
          type="button"
          disabled={busy || alreadyInCount || added}
          onClick={() => {
            if (busy || alreadyInCount || added) return;
            fetcher.submit(
              { intent: "add-product", countId, variantId: result.variantId },
              { method: "post" },
            );
          }}
        >
          {alreadyInCount || added ? "Already in count" : "Add"}
        </s-button>
        {added && (
          <s-text tone="success">Variant added to the count.</s-text>
        )}
        {fetcher.data?.error && (
          <s-text tone="critical">{fetcher.data.error}</s-text>
        )}
      </s-stack>
    </s-box>
  );
}

export function AddProductSearch({ countId, existingVariantIds }) {
  const fetcher = useFetcher();
  const results = fetcher.data?.results || [];
  const groups = new Map();
  for (const variant of results) {
    if (!groups.has(variant.productId)) groups.set(variant.productId, []);
    groups.get(variant.productId).push(variant);
  }
  return (
    <div style={{ overflowWrap: "anywhere" }}>
      <fetcher.Form
        method="get"
        action={`/app/inventory-counts/${encodeURIComponent(countId)}/product-search`}
      >
        <label style={{ display: "grid", gap: 6, maxWidth: 560 }}>
          <strong>Search Shopify products</strong>
          <input
            name="search"
            placeholder="Search by barcode, SKU, or product title"
            required
          />
        </label>
        <div style={{ marginTop: 12 }}>
          <s-button
            type="button"
            disabled={fetcher.state !== "idle"}
            onClick={(event) => event.currentTarget.closest("form").requestSubmit()}
          >
            Search Shopify
          </s-button>
        </div>
      </fetcher.Form>
      {fetcher.data?.error && (
        <s-banner tone="critical">{fetcher.data.error}</s-banner>
      )}
      {fetcher.data?.searched &&
        results.length === 0 &&
        !fetcher.data?.error && (
          <s-paragraph>No Shopify products matched your search.</s-paragraph>
        )}
      {results.length > 0 && (
        <s-stack direction="block" gap="base">
          {Array.from(groups, ([productId, variants]) => (
            <details key={productId}>
              <summary style={{ cursor: "pointer", paddingBlock: 12 }}>
                <strong>{variants[0].productTitle}</strong> ({variants.length})
              </summary>
              <s-stack direction="block" gap="small">
                {variants.map((result) => (
                  <AddProductResult
                    key={result.variantId}
                    countId={countId}
                    result={result}
                    alreadyInCount={existingVariantIds.includes(
                      result.variantId,
                    )}
                  />
                ))}
              </s-stack>
            </details>
          ))}
        </s-stack>
      )}
    </div>
  );
}
