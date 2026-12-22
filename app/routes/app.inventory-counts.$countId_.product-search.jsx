import { authenticate } from "../shopify.server";
import { getInventoryCount } from "../features/inventory-counts/services/inventory-counts.server";
import { searchShopifyVariants } from "../features/inventory-counts/services/shopify-inventory.server";

const searchFailure = {
  searched: true,
  error: "Could not search Shopify products. Please try again.",
};

// Scanning or editing a count does not change Shopify's catalog.
export const shouldRevalidate = () => false;

export async function loader({ request, params }) {
  const { admin, session } = await authenticate.admin(request);
  const search = new URL(request.url).searchParams.get("search")?.trim();
  if (!search)
    return { searched: true, error: "Enter a Shopify product search." };

  try {
    const count = await getInventoryCount(session.shop, params.countId);
    if (!count || count.status !== "COUNTING" || count.countType === "MERGED") {
      return { searched: true, error: "This count is not in counting mode." };
    }
    const results = await searchShopifyVariants(
      admin,
      count.locationId,
      search,
    );
    return { searched: true, results };
  } catch (error) {
    if (error instanceof Response) throw error;
    return searchFailure;
  }
}

export async function clientLoader({ request, serverLoader }) {
  try {
    return await serverLoader();
  } catch (error) {
    // Leave redirects and Shopify reauthentication to the router.
    if (
      request.signal.aborted ||
      error?.status === 401 ||
      error?.status === 403 ||
      (error?.status >= 300 && error.status < 400)
    ) {
      throw error;
    }
    return searchFailure;
  }
}
