import { useEffect, useState } from "react";
import {
  Form,
  Link,
  isRouteErrorResponse,
  useActionData,
  useLoaderData,
  useNavigate,
  useRouteError,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { CountLinesTable } from "../features/inventory-counts/components/CountLinesTable";
import { ReviewCountProducts } from "../features/inventory-counts/components/ReviewCountProducts";
import detailStyles from "../features/inventory-counts/components/count-detail.module.css";
import prisma from "../db.server";
import { reconstructMissingSources } from "../features/inventory-counts/services/line-sources.server";
import { getInventoryCount } from "../features/inventory-counts/services/inventory-counts.server";
import {
  calculateCountProgress,
  calculateVariance,
} from "../features/inventory-counts/utils/inventory-count-progress";
import { formatInventoryCountNumber } from "../features/inventory-counts/utils/inventory-count-number";
import {
  friendlyWorkflowError,
  refreshReviewInventory,
  setInventoryCountArchived,
  transitionInventoryCount,
} from "../features/inventory-counts/services/inventory-count-workflow.server";
import { getCurrentInventoryQuantities, getMergedInventoryQuantities } from "../features/inventory-counts/services/shopify-inventory.server";

const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

function formatDateTime(value) {
  return value ? dateTimeFormatter.format(new Date(value)) : "—";
}

function formatVariance(variance) {
  if (variance == null) return "—";
  return variance > 0 ? `+${variance}` : String(variance);
}

export const loader = async ({ request, params }) => {
  const { session } = await authenticate.admin(request);
  const count = params.countId
    ? await getInventoryCount(session.shop, params.countId)
    : null;

  if (!count) {
    throw new Response("Inventory count not found.", { status: 404 });
  }

  const progress = calculateCountProgress(count.lines);
  const merged = count.countType === "MERGED";
  if (merged) {
    progress.productsCounted = count.lines.filter((line) => line.status === "COUNTED").length;
    if (count.lines.some((line) => line.startingQuantity == null)) progress.totalQuantity = null;
  }
  const currentExpected = merged && count.lines.every((line) => line.reviewShopifyQuantity != null)
    ? count.lines.reduce((total, line) => total + line.reviewShopifyQuantity, 0)
    : null;

  return {
    count: {
      ...count,
      countNumber: formatInventoryCountNumber(count.countNumber),
      progress,
      variance: merged && (currentExpected == null || progress.totalQuantity == null)
        ? null
        : calculateVariance(progress.quantityCounted, progress.totalQuantity),
      currentExpected,
      reconstructedSources: merged && await reconstructMissingSources(count, session.shop, prisma),
    },
    initialRefreshFailed:
      new URL(request.url).searchParams.get("reviewRefresh") === "failed",
  };
};

export const action = async ({ request, params }) => {
  const { admin, session, redirect } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");
  const countId = params.countId;
  if (!countId) return { error: "Inventory count not found." };
  try {
    if (intent === "refresh-shopify-inventory") {
      const count = await getInventoryCount(session.shop, countId);
      if (!count) return { error: "Inventory count not found." };
      if (count.status !== "REVIEW") {
        return { error: "This count is no longer in review." };
      }
      let quantities;
      try {
        const ids = count.lines.map((line) => line.inventoryItemId);
        quantities = count.countType === "MERGED"
          ? await getMergedInventoryQuantities(admin, count.sources, ids)
          : await getCurrentInventoryQuantities(admin, count.locationId, ids);
      } catch (shopifyError) {
        console.error("Manual Shopify review inventory refresh failed", {
          shop: session.shop,
          countId,
          message: shopifyError.message,
        });
        return {
          error:
            "Shopify quantities could not be refreshed. Any previous review snapshot was preserved; please try again.",
        };
      }
      await refreshReviewInventory({
        shop: session.shop,
        countId,
        quantities,
      });
      return { message: "Shopify quantities refreshed." };
    }
    if (intent === "continue" || intent === "return-to-counting") {
      await transitionInventoryCount({
        shop: session.shop,
        countId,
        transition: "continue",
      });
      return redirect(`/app/inventory-counts/${countId}/count`);
    }
    if (intent === "archive" || intent === "restore") {
      const count = await getInventoryCount(session.shop, countId);
      if (count?.countType !== "MERGED") return { error: "Choose a valid inventory count action." };
      await setInventoryCountArchived({ shop: session.shop, countId, archived: intent === "archive" });
      return { message: intent === "archive" ? "Count archived." : "Count restored." };
    }
    if (intent === "complete") {
      if (formData.get("confirmComplete") !== "yes") {
        return {
          error: "Confirm completion without changing Shopify inventory.",
        };
      }
      await transitionInventoryCount({
        shop: session.shop,
        countId,
        transition: "complete",
      });
      return redirect(`/app/inventory-counts/${countId}`);
    }
    return { error: "Choose a valid inventory count action." };
  } catch (error) {
    return { error: friendlyWorkflowError(error) };
  }
};

export default function InventoryCountDetailPage() {
  const { count, initialRefreshFailed } = useLoaderData();
  const actionData = useActionData();
  const merged = count.countType === "MERGED";
  const navigate = useNavigate();
  const [exporting, setExporting] = useState(false);
  const [exportFailed, setExportFailed] = useState(false);
  async function exportCount() {
    if (exporting) return;
    setExporting(true);
    setExportFailed(false);
    try {
      const { downloadCountWorkbook } = await import("../features/inventory-counts/utils/count-workbook");
      await downloadCountWorkbook(count);
    } catch {
      setExportFailed(true);
    } finally {
      setExporting(false);
    }
  }
  const [compactActions, setCompactActions] = useState(false);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 50rem)");
    const update = () => setCompactActions(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  // Desktop buttons must remain direct children of s-page, without a DOM wrapper.
  const reviewActions = [
    {
      label: "Refresh Shopify Quantities",
      onClick: () => document.getElementById("refresh-shopify-form")?.requestSubmit(),
    },
    ...(!merged ? [{
      label: "Return to Counting",
      onClick: () => document.getElementById("return-to-counting-form")?.requestSubmit(),
    }] : []),
    { label: "Back to Counts", onClick: () => navigate("/app/inventory-counts") },
  ].map(({ label, onClick }) => (
    <s-button
      key={label}
      slot={compactActions ? undefined : "secondary-actions"}
      onClick={onClick}
    >
      {label}
    </s-button>
  ));

  return (
    <s-page heading={`Count: ${count.countNumber}`}>
      {count.status === "REVIEW" ? (
        compactActions ? (
          <>
            <s-button
              slot="secondary-actions"
              icon="menu-horizontal"
              accessibilityLabel="Count actions"
              commandFor="review-count-actions-menu"
            />
            <s-menu id="review-count-actions-menu" accessibilityLabel="Count actions">
              {reviewActions}
            </s-menu>
          </>
        ) : reviewActions
      ) : (
        <s-button
          slot="secondary-actions"
          onClick={() => navigate("/app/inventory-counts")}
        >
          Back to Counts
        </s-button>
      )}
      {count.status === "REVIEW" && (
        <>
          <Form method="post" id="refresh-shopify-form" hidden>
            <input
              type="hidden"
              name="intent"
              value="refresh-shopify-inventory"
            />
          </Form>
          {!merged && (
            <Form method="post" id="return-to-counting-form" hidden>
              <input type="hidden" name="intent" value="return-to-counting" />
            </Form>
          )}
        </>
      )}
      {!merged && count.status === "DRAFT" && (
        <>
          <s-button
            slot="primary-action"
            variant="primary"
            onClick={() =>
              document.getElementById("continue-counting-form")?.requestSubmit()
            }
          >
            Continue Counting
          </s-button>
          <Form method="post" id="continue-counting-form" hidden>
            <input type="hidden" name="intent" value="continue" />
          </Form>
        </>
      )}
      {!merged && count.status === "COUNTING" && (
        <s-button
          slot="primary-action"
          variant="primary"
          onClick={() =>
            navigate(`/app/inventory-counts/${count.id}/count`)
          }
        >
          Continue Counting
        </s-button>
      )}
      {actionData?.error && (
        <s-banner tone="critical">{actionData.error}</s-banner>
      )}
      {initialRefreshFailed && !actionData?.message && !actionData?.error && (
        <s-banner tone="critical">
          Shopify quantities could not be refreshed. The count remains in review; try again below.
        </s-banner>
      )}
      {actionData?.message && (
        <s-banner tone="success">{actionData.message}</s-banner>
      )}

      <s-section heading="Count summary">
        <s-stack direction="block" gap="base">
          <s-stack direction="inline" gap="large">
            <s-text>
              Status: <s-badge>{count.status}</s-badge>
            </s-text>
            <s-badge>{merged ? "Merged Count" : "Read-only preview"}</s-badge>
            {count.archivedAt && merged && <s-badge tone="attention">Archived</s-badge>}
            <s-text>Location: {count.locationName}</s-text>
            <s-text>Area: {count.area}</s-text>
            <s-text>Employee: {count.createdBy || "Not assigned"}</s-text>
            {merged ? <s-text>{count.name}</s-text> : <s-text>Count Type: {count.countType === "BLANK_SCAN" ? "Blank Scan" : "Product Type"}</s-text>}
          </s-stack>
          {count.countType === "PRODUCT_TYPE" && <s-text>
            Product types:{" "}
            {count.productTypes.includes("__ALL__")
              ? "All product types"
              : count.productTypes
                  .map((type) =>
                    type === "__UNCATEGORIZED__" ? "Uncategorized" : type,
                  )
                  .join(", ")}
          </s-text>}
          <div className={detailStyles.timestamps}>
            <s-text>Started: {formatDateTime(count.startedAt)}</s-text>
            <s-text>
              Refreshed: {formatDateTime(count.reviewInventoryRefreshedAt)}
            </s-text>
            <s-text>Completed: {formatDateTime(count.completedAt)}</s-text>
          </div>
          <s-stack direction="inline" gap="large">
            <s-text>{count.countType === "BLANK_SCAN" ? `Unique variants added: ${count.progress.totalProducts}` : `Products: ${count.progress.productsCounted} of ${count.progress.totalProducts}`}</s-text>
            <s-text>{count.countType === "BLANK_SCAN" ? `Total physically counted quantity: ${count.progress.quantityCounted}` : `Quantity: ${count.progress.quantityCounted} of ${count.progress.totalQuantity ?? "—"}`}</s-text>
            {count.countType === "BLANK_SCAN" && <s-text>Total Shopify starting quantity: {count.progress.totalQuantity}</s-text>}
            {merged && <s-text>Refreshed Shopify: {count.currentExpected ?? "—"}</s-text>}
            <s-text>Variance: {formatVariance(count.variance)}</s-text>
          </s-stack>
          <s-stack direction="block" gap="small">
            <s-button type="button" disabled={exporting} onClick={exportCount}>
              {exporting ? "Preparing Excel workbook..." : "Export to Excel"}
            </s-button>
            {exportFailed && <s-banner tone="critical">Could not export this count. Reload the page and try again.</s-banner>}
          </s-stack>
        </s-stack>
      </s-section>

      {count.status === "REVIEW" && (
        <s-section heading="Complete Count">
          <s-stack direction="block" gap="base">
            <Form method="post">
              <input type="hidden" name="intent" value="complete" />
              <label>
                <input
                  type="checkbox"
                  name="confirmComplete"
                  value="yes"
                  required
                />{" "}
                Confirm completion without changing Shopify inventory
              </label>
              <div style={{ marginTop: 12 }}>
                <s-button variant="primary" type="submit">
                  Complete without changing Shopify inventory
                </s-button>
              </div>
            </Form>
            <s-button disabled>
              Complete and apply approved inventory adjustments
            </s-button>
            <s-text>
              Shopify inventory adjustments are not available yet.
            </s-text>
          </s-stack>
        </s-section>
      )}

      {merged && (
        <>
          <s-section heading="Source Counts">
            {count.reconstructedSources && (
              <p>
                Some product references were reconstructed from current source counts
                and may differ from the original merge. A dash means no match was found.
              </p>
            )}
            <ul>
              {count.sources.map((source) => (
                <li key={source.sourceCountId}>
                  <Link to={`/app/inventory-counts/${source.sourceCountId}`}>
                    {formatInventoryCountNumber(source.countNumber)} — {source.name}
                  </Link>
                  {" · "}{source.locationName}{" · "}{source.area}
                  {" · "}Counted by: {source.sourceCount?.createdBy?.trim() || "Unknown"}
                </li>
              ))}
            </ul>
            {count.lines.some((line) => line.status === "UNCOUNTED") && (
              <s-banner tone="warning">Some source products are unresolved or were committed as uncounted. Their totals may be incomplete.</s-banner>
            )}
            {count.currentExpected == null && (
              <s-banner tone="warning">Shopify did not return some expected quantities. Affected quantities and variances are shown as unavailable.</s-banner>
            )}
          </s-section>
          <s-section heading="Manage merged count">
            <Form method="post">
              <input type="hidden" name="intent" value={count.archivedAt ? "restore" : "archive"} />
              <s-stack direction="inline" gap="base">
                <s-button type="submit">{count.archivedAt ? "Restore Count" : "Archive Count"}</s-button>
              </s-stack>
            </Form>
          </s-section>
        </>
      )}

      <s-section heading="Products">
        {count.lines.length === 0 ? (
          <s-paragraph>No products in this inventory count.</s-paragraph>
        ) : count.status === "REVIEW" || merged ? (
          <ReviewCountProducts
            key={count.id}
            lines={count.lines}
            searchable={merged}
            sources={merged ? count.sources : undefined}
          />
        ) : (
          <CountLinesTable key={count.id} lines={count.lines} countStatus={count.status} />
        )}
      </s-section>

      <s-section heading="Notes">
        <s-box
          padding="base"
          borderWidth="base"
          borderRadius="base"
          background="subdued"
        >
          <s-paragraph className={detailStyles.notes}>
            {count.notes?.trim() || "No notes added."}
          </s-paragraph>
        </s-box>
      </s-section>

    </s-page>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();
  const navigate = useNavigate();

  if (isRouteErrorResponse(error) && error.status === 404) {
    return (
      <s-page heading="Inventory count not found">
        <s-section>
          <s-paragraph>Inventory count not found.</s-paragraph>
          <s-button onClick={() => navigate("/app/inventory-counts")}>
            Back to Inventory Counts
          </s-button>
        </s-section>
      </s-page>
    );
  }

  return boundary.error(error);
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
