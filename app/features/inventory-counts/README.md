# Inventory counts

The authenticated inventory-count feature provides the list, two-step New Count workflow, dedicated counting mode, and read-only detail preview.

## Unified count list and archive

`/app/inventory-counts` displays DRAFT, COUNTING, REVIEW, COMPLETED, and CANCELLED records in one compact All Counts table. Search matches count number, location, area, employee, and status. The `status` URL parameter preserves the selected status filter, and `archived=show` preserves archived visibility across reloads. Archived counts are hidden by default and display an Archived badge when shown.

All list columns are sortable. Count, progress, quantity, and variance use numeric comparisons; dates use timestamps; text uses case-insensitive, locale-aware natural comparison. The default order is Last activity descending. Filtering is applied in archive, search, status, then sort order.

DRAFT, COUNTING, REVIEW, COMPLETED, and historical CANCELLED counts can all be archived. Archiving is the way to hide an abandoned count from the active list and records `archivedAt` without changing status or deleting the count, its lines, scans, notes, or events. Incomplete counts use stronger confirmation copy. Unarchive clears only `archivedAt`, restores list visibility, and preserves the current status. Both operations authenticate, scope by shop and count ID, validate the current database state, and require confirmation in the list UI.

## New Count workflow

Every count stores an explicit `countType`: `PRODUCT_TYPE` (the default for existing records) or `BLANK_SCAN`. Product Type Count retains the frozen, preloaded workflow described below. Blank Scan Count requires only location, area, and employee; its preview reports zero starting products and quantity, and creation writes a `COUNTING` count with zero lines without reading the product catalog for a snapshot.

`/app/inventory-counts/new` first loads active locations and product types from the authenticated shop through the GraphQL Admin API. The employee selects a location and product-type scope and enters a trimmed, count-specific area and employee name. Preview reads Shopify without writing to PostgreSQL. Create revalidates the choices, fetches a fresh snapshot, creates the count as `COUNTING`, records `startedAt`, and redirects to `/app/inventory-counts/:countId/count`; browser-provided totals are never trusted.

Locations come from the paginated `locations` connection and inactive locations are excluded. Product types are derived from cursor-paginated active product variants. `__ALL__` represents all product types and `__UNCATEGORIZED__` represents a blank product type.

The scope includes only ACTIVE products, tracked inventory items, and variants with an inventory level at the selected location. Zero-on-hand variants and variants without a SKU or barcode remain in scope. DRAFT/ARCHIVED products, untracked items, and variants not stocked at the location are excluded.

Expected quantity comes only from the location inventory level's named `on_hand` quantity. A missing `on_hand` value fails the entire operation. Every line stores a frozen integer `startingQuantity`; later Shopify changes do not update it.

Count numbers are integers scoped by shop and displayed with three-digit padding. A serializable transaction calculates the next value and creates the count plus all lines atomically. The `[shop, countNumber]` unique constraint and retry handling make concurrent allocation safe and prevent reuse of historical numbers.

Before preview and creation, active DRAFT, COUNTING, and REVIEW counts are compared by shop, location, normalized (trimmed, case-insensitive) area, and intersecting product-type scope. `__ALL__` overlaps every scope. A warning names matches and creation requires explicit confirmation.

## Status workflow

All transitions are authenticated, scoped by count ID and shop, and guarded by the current database status. `COUNTING` can be saved to `DRAFT` or finished to `REVIEW`. `DRAFT` can continue to `COUNTING`. `REVIEW` can return to `COUNTING` or complete without Shopify changes. `COMPLETED` and historical `CANCELLED` records are terminal and read-only. Cancel Count is no longer a user action, so the application does not create new CANCELLED records.

A line is unresolved only when it remains `UNCOUNTED`, has `countedQuantity` zero, has no `firstScannedAt`, and is not `committedUncounted`. Finishing with unresolved lines requires confirmation. Confirmed lines retain `UNCOUNTED`, zero quantity, and null scan timestamps while `committedUncounted = true` records the audit distinction. They count as resolved in progress without being represented as physical scans.

Existing CANCELLED records remain visible, filterable, archivable, and restorable for historical compatibility. Their stored statuses and existing cancellation notes are not rewritten.

## Manual counting and product search

Counting mode provides row-scoped decrease, direct-entry, and increase controls. Updates are saved immediately through React Router fetchers and server-side serializable transactions. Increment and decrement read the database quantity instead of trusting browser state. Quantities are PostgreSQL integers from 0 through 2,147,483,647; negative, blank, decimal, and out-of-range values are rejected.

The first manual edit sets `firstScannedAt`, every edit updates `lastScannedAt`, the line becomes `COUNTED`, and `committedUncounted` is cleared. A manual count of zero therefore has a first-count timestamp and `COUNTED` status, while a never-counted zero remains `UNCOUNTED` without a first-count timestamp.

The unified Scan Barcode - or Search Current Counts field searches only the count's frozen lines in the browser, case-insensitively and partially across product title, variant title, SKU, and barcode. Results rank exact barcode, exact SKU, partial barcode, partial SKU, product title, then variant title, and show at most 10 rows plus the total match count. It never queries or modifies Shopify.

Add Products combines exact and prefix barcode and SKU matches with case-insensitive product title word prefixes. Title search considers up to 20 parent products. Each variant query returns up to 50 candidates. Results are deduplicated by variant and grouped under expandable product titles. Only active, tracked variants stocked at the count location with a named `on_hand` quantity are shown. The selected variant is fetched and validated again on Add. Its current `on_hand` becomes the frozen `startingQuantity`; zero is valid. Extra products may be outside the original product-type scope and do not change `InventoryCount.productTypes`.

`InventoryCount.createdBy` is currently assumed to be the employee making all manual edits and product additions. Separate editor audit records are not yet stored.

## Scan Barcode - or Search Current Counts

Both Product Type and Blank Scan counts require an existing line before scanning. A miss returns “Barcode not found in current count.” without querying Shopify or writing a line. The scanner clears, retains focus, and uses the existing error sound.

Manual Add Products behaves consistently in either mode: it captures current Shopify `on_hand`, creates an `UNCOUNTED` line with quantity zero, and does not represent a physical scan. A later scan increments it to one. Blank Scan progress reports unique variants added, physical quantity counted, summed frozen Shopify starting quantity, and variance; it does not imply a predefined product universe.

Counting mode uses one Scan Barcode - or Search Current Counts combobox for USB/Bluetooth scanners and manual product lookup. Exact barcode plus Enter has priority and invokes the authenticated scan action. Partial text displays an accessible listbox; Arrow Up and Arrow Down move the active option, Escape closes it, and Enter selects the active result when there is no exact barcode match.

The authenticated `scan-barcode` action scopes the count by ID and session shop, requires `COUNTING`, trims the value, and first uses exact barcode equality against existing count lines. A single match is updated with Prisma's atomic `countedQuantity: { increment: 1 }`. The first scan timestamp is set once, the last scan timestamp is refreshed, status becomes `COUNTED`, and `committedUncounted` is cleared. Product Type counts preserve the existing not-found/Add Product flow and do not automatically expand their sheet.

Selecting a manual result never changes quantity. It collapses the result panel and uses the stable line ID to scroll to and temporarily highlight the row at its current sorted position. The employee can then use the existing quantity control. Exact scans use the same row-location behavior after loader revalidation updates quantities, progress, variance, and status.

Scans are queued in order and sent one at a time, so rapid repeated scans are not debounced or collapsed. Duplicate exact barcodes are still resolved by the server and change neither line. During Remove Products mode, barcode increments are disabled while manual lookup remains available and may only locate/highlight a row. Add Products remains the explicit Shopify-catalog search path for empty local results.

## Removing products

While a count is `COUNTING`, Remove Products enables a temporary client-side selection mode. Row checkboxes select individual frozen lines, and Select All affects all displayed rows. Cancellation clears the selection without changing PostgreSQL.

Removal requires confirmation and may include uncounted, counted, originally snapshotted, or manually added lines. Product Type counts must retain at least one line; Blank Scan counts may return to an empty sheet. The server verifies the authenticated shop, `COUNTING` status, and ownership of every submitted line ID before deleting only those `InventoryCountLine` records. React Router then revalidates the count so variant, expected, counted, variance, and visible-row totals recalculate from the remaining lines.

Removing a line never changes Shopify inventory, the Shopify product, the count number, or the stored original `productTypes` scope. Related `InventoryScanEvent` records are preserved because the line relation uses `onDelete: SetNull`; their `inventoryCountLineId` becomes null. Removed-line details are not yet copied into a dedicated removal audit table.

## Product table sorting

Counting and read-only product tables share client-side sorting for Product, Variant, SKU, Barcode, Expected, Counted, Variance, and Status. Headers cycle ascending, descending, then back to the original loader order; Reset Sort is also available while sorting is active. Text comparisons are case-insensitive, locale-aware, and numeric-aware. Blank text values appear after populated values ascending and before them descending. Expected, counted, and variance columns use numeric values.

The unified lookup does not filter or reorder the table, so active sorting remains unchanged when a result is selected. Removal selections remain keyed by line ID when rows reorder.

## Current limitations

- Camera, offline, vibration, and batch barcode scanning are not implemented.
- Use Add Products before scanning a new variant in either count type.
- Separate editor audit records are not implemented.
- Shopify inventory is never written.
- Export to Excel downloads Count-NNN.xlsx for standard and merged counts. Current USD unit costs are read in batches at export time. Incomplete cost coverage is flagged. Unconfirmed lines are excluded from variance, and partial physical units remain visible. Merged totals use consolidated lines only.

## Merge existing counts

On **New Inventory Count**, select **Merge Existing Counts**. Choose at least two Review or Completed counts from the current shop. The Archived filter includes archived sources with those statuses. Selections persist across search, sort and status filters. Draft, Counting, Cancelled and merged counts are ineligible. Enter a count name, area and employee, then review the source count numbers, number of locations, totals and overlap warnings before creating the count.

The server matches lines by Shopify inventory item ID and sums counted quantities. Product metadata comes from the most recently updated source line. Source counts and scans remain independent. Explicitly counted zeros remain counted. A variant with any unresolved or committed-uncounted contribution is marked uncounted and carries the applicable warning, even when another source contributed a positive quantity. Source dates are compared by UTC day using the start timestamp, with creation time as the fallback.

The merged count opens in Review. Source links and snapshot labels appear in **Source Counts**. Product search, filters, sorting, variance, Excel export, completion, archive and restore are available. The counting page and server workflows reject starting, rescanning, changing quantities, adding or removing lines, and recounting merged products.

### Decisions and operational limits

- Merging creates one new numbered count with its lines and source links in a serializable transaction. Revalidation prevents using stale previews. Source labels and real location IDs are saved at creation. Multi-location counts have a null parent location ID and display **Multiple Locations (X)**. The composite source key prevents duplicate links. The existing unique inventory-item constraint on count lines remains in force.
- Shopify expected quantities come from the existing batched `on_hand` query. The first snapshot initializes Starting and Refreshed Shopify. Each unique location is queried once per item and location quantities are summed. Source starting quantities are never used for the merged baseline. Refresh updates the latest Shopify quantity and the review timestamp while the count is in Review. Shopify writes are not part of this workflow.
- A tracked Shopify item with no active inventory level at a confirmed source location contributes zero to a merged total. Unknown or deleted items, untracked items, and active levels without a usable `on_hand` value leave the total unavailable. A failed Shopify request or unavailable location stops creation or refresh. An incomplete merged refresh preserves the prior snapshot and reports an error. Ordinary single-location review retains its blank value for unstocked items.
- Deploy the migration with `npm run db:migrate` and regenerate Prisma Client with `npx prisma generate`. Use `npm run db:status` to check migration history. If the earlier review-snapshot migration is recorded as pending but its columns already exist, compare the database schema first and reconcile that migration only after verifying all three columns match.

### Development store check

Use `winterthur-test.myshopify.com` with an isolated development database. Create counts in two areas of a shared location with one overlapping, one unique and one uncounted item. Include an archived source. Preview the merge, confirm selection persists across filters, then check product search, sorting, variance and downloading the workbook. Verify that reloading or refreshing leaves the counted totals and originals intact. Complete, archive and restore the merged count. When two active Shopify locations are available, repeat across both and compare expected quantities to the sum of the two on-hand levels for each stocked item.

## Large inventory counts

Review refresh locks the shop-scoped Review count and writes the parent timestamp and all line snapshots in one PostgreSQL transaction. Parameterized updates carry up to 2,000 line quantities per statement. The transaction preserves starting and counted quantities. Merged creation inserts up to 1,500 lines per Prisma batch in the existing serializable transaction for source validation, numbering, and source links. The smaller insertion batch keeps Prisma from splitting statements at its PostgreSQL bind-parameter limit. These changes require no schema migration.

Shopify inventory reads use sequential batches of up to 250 IDs. The next request uses the last reported query cost and throttle budget. Oversized requests shrink and retry the same IDs. Throttling and transient errors get up to three attempts, honoring retry timing when provided. An individual request or required wait is bounded at 15 seconds. Permanent GraphQL errors stop the operation. [Shopify API limits](https://shopify.dev/docs/api/usage/limits)

### Development benchmark

Run `node --env-file=.env scripts/benchmark-inventory-counts.mjs` against a confirmed development PostgreSQL database. It uses two synthetic locations and mocked Shopify responses. Setup, assertions, and fixture cleanup are outside the timings. SQL statement counts include transaction control. Each row is one run on development Neon.

| Unique items | Preview ms / SQL | Merge ms / SQL | Refresh ms / SQL | Mock Shopify calls per merge or refresh |
| ---: | ---: | ---: | ---: | ---: |
| 500 | 114 / 2 | 487 / 12 | 170 / 6 | 4 |
| 1,000 | 67 / 2 | 941 / 12 | 139 / 6 | 8 |
| 2,500 | 155 / 2 | 1,041 / 13 | 266 / 7 | 20 |
| 5,000 | 190 / 2 | 2,063 / 15 | 407 / 8 | 40 |
| 10,000 | 344 / 2 | 3,498 / 18 | 615 / 11 | 80 |
| 25,000 | 670 / 2 | 6,973 / 28 | 1,331 / 18 | 200 |

All normal runs completed with zero transaction rollbacks and zero mock Shopify errors. The intentional incomplete refresh at 25,000 items rolled back after 275 ms and five SQL statements. The previous line quantities and timestamp were verified after rollback. Automated tests also cover throttle recovery, bounded retries, cost-driven batch shrinking, and permanent GraphQL errors.

The live check on `winterthur-test.myshopify.com` verified `on_hand` for 47 items at its one active location. Both the ordinary and merged paths returned the same values. Shopify reported four requested and actual cost points per request. Multi-location behavior at scale was verified with mocked responses.

### Remaining limits

Merge and refresh still run within the initiating request, and the review page still loads all lines. Real Shopify latency and pacing can dominate total time as the number of items and locations grows. The database writes have a 30-second transaction timeout. The benchmark measures application and database time with no real Shopify network latency, and browser rendering at these sizes was outside the benchmark.
