/* eslint-disable react/prop-types */
import { useState } from "react";
import { Form } from "react-router";
import { AllCountsTable } from "./AllCountsTable";
import { formatInventoryCountNumber } from "../utils/inventory-count-number";

export function MergeInventoryCountForm({ counts, actionData, busy, onBack }) {
  const merge = actionData?.merge;
  const [selectedIds, setSelectedIds] = useState(merge?.sourceIds ?? []);
  const [editingPreview, setEditingPreview] = useState(null);
  const summary = merge === editingPreview ? null : merge?.summary;

  return (
    <Form method="post">
      <input type="hidden" name="countType" value="MERGED" />
      <input type="hidden" name="intent" value={summary ? "create" : "preview"} />
      {summary && <input type="hidden" name="mergeVersion" value={merge.version} />}
      {(summary ? merge.sourceIds : selectedIds).map((id) => (
        <input key={id} type="hidden" name="sourceId" value={id} />
      ))}
      <s-section heading={summary ? "Confirm merged count" : "Merge Existing Counts"}>
        <s-stack direction="block" gap="base">
          {actionData?.error && <s-banner tone="critical">{actionData.error}</s-banner>}
          <label>Count name <input name="name" defaultValue={merge?.configuration.name} required /></label>
          <label>Area <input name="area" defaultValue={merge?.configuration.area} required /></label>
          <label>Employee <input name="employee" defaultValue={merge?.configuration.employee} required /></label>
          {summary ? (
            <>
              <s-text>{summary.countNumbers.length} source counts ({summary.countNumbers.map(formatInventoryCountNumber).join(", ")})</s-text>
              <s-text>Shopify locations: {summary.locationCount}</s-text>
              <s-text>Unique variants: {summary.variants}</s-text>
              <s-text>Total counted quantity: {summary.totalCounted}</s-text>
              <s-text>Overlapping variants: {summary.overlappingVariants}</s-text>
              {summary.sameLocationOverlap && (
                <s-banner tone="warning">Some variants overlap within a Shopify location. Verify that the same physical merchandise was counted only once.</s-banner>
              )}
              {summary.differentDates && <s-banner tone="warning">The source counts were started on different dates.</s-banner>}
              {summary.hasUncounted && <s-banner tone="warning">Some source products are unresolved or were committed as uncounted.</s-banner>}
            </>
          ) : (
            <>
              <s-text>Select at least two Review or Completed counts. Use the Archived filter to find archived sources.</s-text>
              <div role="status">{selectedIds.length} counts selected</div>
              <AllCountsTable counts={counts} mergeSelection={selectedIds} onMergeSelection={setSelectedIds} />
            </>
          )}
          <s-stack direction="inline" gap="base">
            <s-button type="button" onClick={summary ? () => setEditingPreview(merge) : onBack}>
              {summary ? "Edit selection" : "Back to count types"}
            </s-button>
            <s-button variant="primary" type="submit" {...(!summary && selectedIds.length < 2 ? { disabled: true } : {})} {...(busy ? { loading: true } : {})}>
              {summary ? "Create merged count" : "Preview merge"}
            </s-button>
          </s-stack>
        </s-stack>
      </s-section>
    </Form>
  );
}
