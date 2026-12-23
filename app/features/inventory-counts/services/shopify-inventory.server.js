import { setTimeout as delay } from "node:timers/promises";

export const ALL_PRODUCT_TYPES = "__ALL__";
export const UNCATEGORIZED_PRODUCT_TYPE = "__UNCATEGORIZED__";

async function graphql(admin, query, variables) {
  const response = await admin.graphql(query, { variables });
  const body = await response.json();
  if (body.errors?.length) {
    throw new Error(body.errors.map((error) => error.message).join("; "));
  }
  return body.data;
}

const CURRENT_INVENTORY_QUANTITIES_QUERY = `#graphql
  query CurrentInventoryQuantities($ids: [ID!]!, $locationId: ID!) {
    location(id: $locationId) { id }
    nodes(ids: $ids) {
      ... on InventoryItem {
        id
        tracked
        inventoryLevel(locationId: $locationId) {
          quantities(names: ["on_hand"]) {
            name
            quantity
          }
        }
      }
    }
  }
`;

const INVENTORY_ITEM_BATCH_SIZE = 250;
const INVENTORY_REQUEST_ATTEMPTS = 3;
const MAX_INVENTORY_WAIT_MS = 15_000;

async function waitForInventoryBudget(cost, requested, elapsed = 0) {
  const throttle = cost?.throttleStatus;
  if (!Number.isFinite(requested) || !Number.isFinite(throttle?.currentlyAvailable) || !(throttle.restoreRate > 0)) return;
  const wait = Math.ceil((requested - throttle.currentlyAvailable) / throttle.restoreRate * 1000) - elapsed;
  if (wait > MAX_INVENTORY_WAIT_MS) throw new Error("Shopify inventory rate limit requires a longer wait. Try again later.");
  if (wait > 0) await delay(wait);
}

function retryAfterMs(value) {
  if (value == null) return 0;
  const seconds = Number(value);
  return Math.max(0, Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now()) || 0;
}

async function requestInventoryBatch(admin, variables, query = CURRENT_INVENTORY_QUANTITIES_QUERY) {
  for (let attempt = 0; attempt < INVENTORY_REQUEST_ATTEMPTS; attempt += 1) {
    let body;
    let status;
    let retryAfter;
    let failure;
    try {
      const response = await admin.graphql(query, {
        variables,
        signal: AbortSignal.timeout(15_000),
      });
      status = response.status;
      retryAfter = response.headers.get("retry-after");
      body = await response.json();
    } catch (error) {
      failure = error;
      // The Shopify SDK throws for GraphQL and HTTP errors instead of returning a Response.
      body = error.body ?? error.response?.body;
      status ??= error.status ?? error.response?.code ?? error.response?.status;
      retryAfter ??= error.response?.retryAfter ?? error.response?.headers?.get?.("retry-after");
    }

    const errors = body?.errors?.graphQLErrors ?? body?.errors;
    const graphQLErrors = Array.isArray(errors) ? errors : [];
    const hasErrors = Array.isArray(errors) ? errors.length > 0 : Boolean(errors);
    const codes = graphQLErrors.map((error) => error.extensions?.code);
    const cost = body?.extensions?.cost;
    if (codes.includes("MAX_COST_EXCEEDED") ||
        (codes.includes("THROTTLED") && cost?.requestedQueryCost > cost?.throttleStatus?.maximumAvailable)) {
      return { split: true };
    }
    if (!failure && status >= 200 && status < 300 && !hasErrors && Array.isArray(body?.data?.nodes)) {
      return { data: body.data, cost };
    }
    const transient = status === 429 || status >= 500 ||
      (graphQLErrors.length > 0 && codes.every((code) => code === "THROTTLED" || code === "INTERNAL_SERVER_ERROR")) ||
      (!status && (failure instanceof TypeError || ["AbortError", "TimeoutError", "HttpRequestError"].includes(failure?.constructor.name)));
    if (!transient || attempt === INVENTORY_REQUEST_ATTEMPTS - 1) {
      throw failure ?? new Error(graphQLErrors[0]?.message || `Shopify inventory request failed (HTTP ${status}).`);
    }
    const wait = Math.max(250 * 2 ** attempt, retryAfterMs(retryAfter));
    if (wait > MAX_INVENTORY_WAIT_MS) throw new Error("Shopify inventory rate limit requires a longer wait. Try again later.");
    const receivedAt = Date.now();
    await delay(wait);
    await waitForInventoryBudget(cost, cost?.requestedQueryCost, Date.now() - receivedAt);
  }
}

const EXPORT_COSTS_QUERY = `#graphql
  query InventoryExportCosts($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on InventoryItem { id unitCost { amount currencyCode } }
    }
  }
`;

export async function getExportCosts(admin, itemIds) {
  const ids = [...new Set(itemIds)];
  const costs = {};
  let size = INVENTORY_ITEM_BATCH_SIZE;
  for (let offset = 0; offset < ids.length;) {
    const batch = ids.slice(offset, offset + size);
    try {
      const result = await requestInventoryBatch(admin, { ids: batch }, EXPORT_COSTS_QUERY);
      if (result.split && size > 1) {
        size = Math.floor(size / 2);
        continue;
      }
      for (const item of result.data?.nodes ?? []) {
        const cost = item?.unitCost;
        if (cost?.currencyCode !== "USD" || cost.amount == null || String(cost.amount).trim() === "") continue;
        const amount = Number(cost.amount);
        if (Number.isFinite(amount)) costs[item.id] = amount;
      }
    } catch (error) {
      if (error instanceof Response) throw error;
      // Cost access is optional. The workbook flags missing prices as incomplete.
      console.warn("Inventory export cost batch unavailable", { size: batch.length });
    }
    offset += batch.length;
  }
  return costs;
}

async function readLocationQuantities(admin, locationId, ids, budget, unstockedQuantity) {
  const quantities = Object.fromEntries(ids.map((id) => [id, null]));
  for (let offset = 0; offset < ids.length;) {
    const batch = ids.slice(offset, offset + budget.batchSize);
    if (budget.cost) {
      await waitForInventoryBudget(budget.cost, budget.cost.requestedQueryCost, Date.now() - budget.receivedAt);
    }
    const result = await requestInventoryBatch(admin, { ids: batch, locationId });
    if (result.split) {
      if (batch.length === 1) throw new Error("Shopify inventory query exceeds the available cost limit.");
      budget.batchSize = Math.floor(batch.length / 2);
      continue;
    }
    if (result.data.location?.id !== locationId) {
      throw new Error("A Shopify inventory location is no longer available.");
    }
    budget.cost = result.cost;
    budget.receivedAt = Date.now();
    for (const item of result.data.nodes) {
      if (!item?.id || item.tracked !== true || !Object.hasOwn(quantities, item.id)) continue;
      if (item.inventoryLevel === null) {
        quantities[item.id] = unstockedQuantity;
        continue;
      }
      const onHand = item.inventoryLevel?.quantities?.find((entry) => entry.name === "on_hand")?.quantity;
      if (isInventoryInteger(onHand)) quantities[item.id] = onHand;
    }
    offset += batch.length;
  }
  return quantities;
}

function isInventoryInteger(value) {
  return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
}

export function getCurrentInventoryQuantities(admin, locationId, inventoryItemIds) {
  const ids = [...new Set(inventoryItemIds.filter(Boolean))];
  return readLocationQuantities(admin, locationId, ids, { batchSize: INVENTORY_ITEM_BATCH_SIZE }, null);
}

export async function getMergedInventoryQuantities(admin, sources, inventoryItemIds) {
  const locationIds = [...new Set(sources.map((source) => source.locationId))];
  const ids = [...new Set(inventoryItemIds.filter(Boolean))];
  if (ids.length && (!locationIds.length || locationIds.some((id) => !id))) {
    throw new Error("A Shopify inventory location is no longer available.");
  }
  const totals = Object.fromEntries(ids.map((id) => [id, 0]));
  const budget = { batchSize: INVENTORY_ITEM_BATCH_SIZE };
  for (const locationId of locationIds) {
    const quantities = await readLocationQuantities(admin, locationId, ids, budget, 0);
    for (const id of ids) {
      totals[id] = totals[id] == null || quantities[id] == null ? null : totals[id] + quantities[id];
    }
  }
  for (const id of ids) {
    if (!isInventoryInteger(totals[id])) totals[id] = null;
  }
  return totals;
}

export async function getActiveLocations(admin) {
  const locations = [];
  let after = null;
  do {
    const data = await graphql(
      admin,
      `#graphql
        query InventoryCountLocations($after: String) {
          locations(first: 100, after: $after, query: "active:true") {
            nodes { id name isActive }
            pageInfo { hasNextPage endCursor }
          }
        }`,
      { after },
    );
    locations.push(...data.locations.nodes.filter((location) => location.isActive));
    after = data.locations.pageInfo.hasNextPage
      ? data.locations.pageInfo.endCursor
      : null;
  } while (after);
  return locations;
}

async function getActiveVariantNodes(admin) {
  const variants = [];
  let after = null;
  do {
    const data = await graphql(
      admin,
      `#graphql
        query InventoryCountVariants($after: String) {
          productVariants(first: 100, after: $after, query: "product_status:active") {
            nodes {
              id title sku barcode
              product { id title status productType vendor }
              inventoryItem { id tracked }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
      { after },
    );
    variants.push(...data.productVariants.nodes);
    after = data.productVariants.pageInfo.hasNextPage
      ? data.productVariants.pageInfo.endCursor
      : null;
  } while (after);
  return variants;
}

export async function getProductTypes(admin) {
  const variants = await getActiveVariantNodes(admin);
  const types = new Set();
  let hasUncategorized = false;
  for (const variant of variants) {
    const value = variant.product.productType?.trim();
    if (value) types.add(value);
    else hasUncategorized = true;
  }
  return {
    productTypes: [...types].sort((a, b) => a.localeCompare(b)),
    hasUncategorized,
  };
}

function selectedTypeMatches(productType, selectedTypes) {
  if (selectedTypes.includes(ALL_PRODUCT_TYPES)) return true;
  const normalized = productType?.trim();
  if (!normalized) return selectedTypes.includes(UNCATEGORIZED_PRODUCT_TYPE);
  return selectedTypes.includes(normalized);
}

const INVENTORY_SNAPSHOT_QUERY = `#graphql
  query InventorySnapshot($cursor: String, $locationId: ID!) {
    productVariants(
      first: 100
      after: $cursor
      query: "product_status:active"
    ) {
      nodes {
        id
        title
        sku
        barcode
        product {
          id
          title
          status
          productType
          vendor
        }
        inventoryItem {
          id
          tracked
          inventoryLevel(locationId: $locationId) {
            location {
              id
              name
            }
            quantities(names: ["on_hand"]) {
              name
              quantity
            }
          }
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

export async function getInventorySnapshot(admin, locationId, selectedTypes) {
  const lines = [];
  const missingQuantities = [];
  let cursor = null;

  do {
    const data = await graphql(
      admin,
      INVENTORY_SNAPSHOT_QUERY,
      { cursor, locationId },
    );

    for (const variant of data.productVariants.nodes) {
      if (
        variant.product.status !== "ACTIVE" ||
        !variant.inventoryItem?.tracked ||
        !selectedTypeMatches(variant.product.productType, selectedTypes)
      ) {
        continue;
      }

      const inventoryLevel = variant.inventoryItem.inventoryLevel;
      if (!inventoryLevel) continue;

      const onHandEntry = inventoryLevel.quantities?.find(
        (entry) => entry.name === "on_hand",
      );
      const onHandQuantity = onHandEntry?.quantity;
      if (!Number.isInteger(onHandQuantity)) {
        missingQuantities.push(`${variant.product.title} — ${variant.title}`);
        continue;
      }

      lines.push({
        inventoryItemId: variant.inventoryItem.id,
        productId: variant.product.id,
        variantId: variant.id,
        productTitle: variant.product.title,
        variantTitle: variant.title || null,
        vendor: variant.product.vendor || null,
        productType: variant.product.productType?.trim() || null,
        sku: variant.sku?.trim() || null,
        barcode: variant.barcode?.trim() || null,
        startingQuantity: onHandQuantity,
        countedQuantity: 0,
        status: "UNCOUNTED",
        firstScannedAt: null,
        lastScannedAt: null,
      });
    }

    cursor = data.productVariants.pageInfo.hasNextPage
      ? data.productVariants.pageInfo.endCursor
      : null;
  } while (cursor);

  if (missingQuantities.length) {
    const error = new Error(`Missing on_hand for: ${missingQuantities.join(", ")}`);
    error.code = "MISSING_ON_HAND";
    throw error;
  }
  return lines;
}

export function summarizeSnapshot(lines) {
  return {
    totalVariants: lines.length,
    totalExpectedQuantity: lines.reduce((sum, line) => sum + line.startingQuantity, 0),
    zeroQuantityVariants: lines.filter((line) => line.startingQuantity === 0).length,
    withoutBarcodes: lines.filter((line) => !line.barcode).length,
    withoutSkus: lines.filter((line) => !line.sku).length,
  };
}

const ADD_PRODUCT_VARIANTS_QUERY = `#graphql
  query AddProductVariants($query: String!, $locationId: ID!) {
    productVariants(first: 50, query: $query) {
      nodes {
        id
        title
        sku
        barcode
        product { id title productType vendor status }
        inventoryItem {
          id
          tracked
          inventoryLevel(locationId: $locationId) {
            quantities(names: ["on_hand"]) { name quantity }
          }
        }
      }
    }
  }
`;

const ADD_PRODUCT_VARIANT_QUERY = `#graphql
  query AddProductVariant($variantId: ID!, $locationId: ID!) {
    productVariant(id: $variantId) {
      id
      title
      sku
      barcode
      product { id title productType vendor status }
      inventoryItem {
        id
        tracked
        inventoryLevel(locationId: $locationId) {
          quantities(names: ["on_hand"]) { name quantity }
        }
      }
    }
  }
`;

const PRODUCT_TITLE_QUERY = `#graphql
  query CountProductsByTitle($query: String!) {
    products(first: 20, query: $query) {
      nodes { legacyResourceId }
    }
  }
`;

function quoteSearchValue(value) {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function normalizeAddProductVariant(variant) {
  const inventoryLevel = variant.inventoryItem?.inventoryLevel;
  const onHandEntry = inventoryLevel?.quantities?.find(
    (entry) => entry.name === "on_hand",
  );
  if (
    variant.product.status !== "ACTIVE" ||
    !variant.inventoryItem?.tracked ||
    !inventoryLevel ||
    !Number.isInteger(onHandEntry?.quantity)
  ) {
    return null;
  }
  return {
    inventoryItemId: variant.inventoryItem.id,
    productId: variant.product.id,
    variantId: variant.id,
    productTitle: variant.product.title,
    variantTitle: variant.title || null,
    vendor: variant.product.vendor || null,
    productType: variant.product.productType?.trim() || null,
    sku: variant.sku?.trim() || null,
    barcode: variant.barcode?.trim() || null,
    startingQuantity: onHandEntry.quantity,
  };
}

async function searchVariants(admin, locationId, searchQuery) {
  const data = await graphql(admin, ADD_PRODUCT_VARIANTS_QUERY, {
    query: searchQuery,
    locationId,
  });
  return data.productVariants.nodes;
}

export async function searchShopifyVariants(admin, locationId, rawSearch) {
  const search = rawSearch.trim();
  if (!search) return [];
  const quoted = quoteSearchValue(search);
  const prefix = search.replace(/[\\:()"'*]/g, "\\$&");
  const code = /\s/.test(search) ? quoted : prefix;
  const title = prefix.split(/\s+/).map((word) => "title:" + word + "*").join(" AND ");
  // Search parent titles separately so option names don't substitute for product titles.
  const [exact, partial, parents] = await Promise.all([
    searchVariants(admin, locationId, `product_status:active AND (barcode:${quoted} OR sku:${quoted})`),
    searchVariants(admin, locationId, `product_status:active AND (barcode:${code}* OR sku:${code}*)`),
    graphql(admin, PRODUCT_TITLE_QUERY, { query: "status:active AND " + title }),
  ]);
  const products = parents.products.nodes.map((node) => "product_id:" + node.legacyResourceId);
  const byTitle = products.length
    ? await searchVariants(admin, locationId, `product_status:active AND (${products.join(" OR ")})`)
    : [];
  const groups = [exact, partial, byTitle];
  const results = [];
  const seen = new Set();
  for (const group of groups) {
    for (const variant of group) {
      if (seen.has(variant.id)) continue;
      const normalized = normalizeAddProductVariant(variant);
      if (!normalized) continue;
      seen.add(variant.id);
      results.push(normalized);
    }
  }
  return results;
}

export async function getShopifyVariantForAddition(admin, locationId, variantId) {
  const data = await graphql(admin, ADD_PRODUCT_VARIANT_QUERY, {
    variantId,
    locationId,
  });
  const variant = data.productVariant;
  if (!variant || variant.product.status !== "ACTIVE") {
    const error = new Error("Product is no longer active.");
    error.userMessage = "Product is no longer active.";
    throw error;
  }
  if (!variant.inventoryItem?.tracked) {
    const error = new Error("Inventory tracking is disabled.");
    error.userMessage = "Inventory tracking is not enabled for this product.";
    throw error;
  }
  if (!variant.inventoryItem.inventoryLevel) {
    const error = new Error("Variant is not stocked at the count location.");
    error.userMessage = "Product is not stocked at this location.";
    throw error;
  }
  const normalized = normalizeAddProductVariant(variant);
  if (!normalized) {
    const error = new Error("Missing Shopify on_hand quantity.");
    error.userMessage = "Shopify on-hand quantity could not be loaded.";
    throw error;
  }
  return normalized;
}
