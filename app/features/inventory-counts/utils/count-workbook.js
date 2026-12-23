import ExcelJS from "exceljs";
import { formatInventoryCountNumber } from "./inventory-count-number.js";
import { calculateVariance } from "./inventory-count-progress.js";
import { inventoryChange, reviewVariance } from "./review-quantities.js";

const usd = '"$"#,##0.00;-"$"#,##0.00;"$"0.00';
const dateFormat = "mmm d, yyyy h:mm AM/PM";

// Excel dates have no timezone. Keep the local clock time shown on the count page.
function localDate(value) {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000);
}

function table(book, name, headers, formats) {
  const sheet = book.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.addRow(headers).font = { bold: true };
  for (const [column, format] of Object.entries(formats)) {
    sheet.getColumn(column).numFmt = format;
  }
  return sheet;
}

function sizeColumns(sheet) {
  for (const column of sheet.columns) {
    let width = 12;
    column.eachCell((cell) => {
      const length = cell.value instanceof Date ? 25
        : cell.numFmt === usd ? 18 : cell.text.length + 3;
      width = Math.max(width, length);
    });
    const limit = sheet.name === "Count Summary" ? 72 : 50;
    column.width = Math.min(limit, width);
    if (width > limit) column.alignment = { wrapText: true, vertical: "top" };
  }
}

function addSources(book, snapshots, originals) {
  const sheet = table(book, "Source Counts", [
    "Source Count Number", "Source Count Name", "Shopify Location", "Count Area",
    "Counted By", "Date Started", "Date Completed", "Total Product Variants",
    "Total Units Counted", "Notes",
  ], { A: "@", F: dateFormat, G: dateFormat });
  for (const source of snapshots) {
    const original = originals[source.sourceCountId] ?? source.sourceCount;
    sheet.addRow([
      source.countNumber == null ? null : formatInventoryCountNumber(source.countNumber),
      source.name, source.locationName, source.area, original?.createdBy?.trim() || "Unknown",
      localDate(original?.startedAt), localDate(original?.completedAt),
      original?.variants, original?.units, original?.notes,
    ]);
  }
  sheet.getColumn("J").alignment = { wrapText: true };
}

export function buildCountWorkbook(count, costs = {}, originals = {}) {
  const book = new ExcelJS.Workbook();
  const summary = book.addWorksheet("Count Summary");
  const details = table(book, "Inventory Details", [
    "Count Number", "Count Name", "Count Area", "Product", "Variant", "SKU", "Barcode",
    "Cost", "Starting Shopify", "Counted", "Refreshed Shopify", "Inventory Change",
    "Variance", "Variance Cost", "Status",
  ], { A: "@", F: "@", G: "@", H: usd, N: usd });
  const number = formatInventoryCountNumber(count.countNumber);
  let units = 0, changed = 0, different = 0, short = 0, over = 0;
  let shortageCost = 0, overageCost = 0, missingCosts = 0, omitted = 0;
  // Merged lines are already consolidated by inventory item. Never sum source rows here.
  for (const line of count.lines) {
    const cost = costs[line.inventoryItemId] ?? null;
    const change = inventoryChange(line);
    const unresolved = line.status === "UNCOUNTED" || line.unresolvedSource || line.committedUncounted;
    const counted = unresolved && !line.countedQuantity ? null : line.countedQuantity;
    let variance = null;
    if (!unresolved && counted != null && line.startingQuantity != null) {
      variance = line.reviewShopifyQuantity == null && !count.reviewInventoryRefreshedAt
        ? calculateVariance(counted, line.startingQuantity)
        : reviewVariance(line);
    }
    const amount = variance == null || cost == null ? null : variance * cost;
    units += counted ?? 0;
    if (change) changed++;
    if (variance == null) omitted++;
    if (variance) different++;
    if (cost == null) missingCosts++;
    if (variance < 0) {
      short -= variance;
      if (amount != null) shortageCost -= amount;
    } else if (variance > 0) {
      over += variance;
      if (amount != null) overageCost += amount;
    }
    details.addRow([
      number, count.name, count.area, line.productTitle, line.variantTitle,
      line.sku == null ? null : String(line.sku), line.barcode == null ? null : String(line.barcode),
      cost, line.startingQuantity, counted, line.reviewShopifyQuantity, change, variance,
      amount, line.status,
    ]);
  }

  function section(title) {
    if (summary.rowCount) summary.addRow([]);
    summary.addRow([title]).font = { bold: true, size: 12 };
  }
  function field(name, value, format) {
    const row = summary.addRow([name, value]);
    if (format) row.getCell(2).numFmt = format;
    return row.getCell(2);
  }
  section("General Count Information");
  field("Count Number", number, "@");
  field("Count Name", count.name);
  field("Count Type", count.countType.replaceAll("_", " "));
  field("Shopify Location", count.locationName);
  field("Count Area", count.area);
  field("Counted By", count.createdBy?.trim() || "Unknown");
  field("Date Started", localDate(count.startedAt), dateFormat);
  field("Date Refreshed", localDate(count.reviewInventoryRefreshedAt), dateFormat);
  field("Date Completed", localDate(count.completedAt), dateFormat);
  field("Status", count.status);
  field("Notes", count.notes).alignment = { wrapText: true };
  section("Inventory Summary");
  field("Total Product Variants", count.lines.length);
  field("Total Units Counted", units);
  field("Products with Inventory Changes", changed);
  field("Products with Variance", different);
  field("Total Shortage Units", short);
  field("Total Overage Units", over);
  field("Net Variance", over - short);
  if (omitted) field("Excluded from variance", omitted + " uncounted, unresolved or missing snapshot lines.");
  section("Financial Summary");
  field("Cost basis", "Current Shopify unit cost (USD) at export. Historical cost is unavailable.");
  if (missingCosts) field("Financial totals", "Incomplete. " + missingCosts + " lines lack a USD cost. Only known costs are included.");
  field("Total Shortage Cost", shortageCost, usd);
  field("Total Overage Cost", overageCost, usd);
  field("Net Variance Cost", overageCost - shortageCost, usd);
  if (count.countType === "MERGED") addSources(book, count.sources ?? [], originals);
  book.eachSheet(sizeColumns);
  return book;
}

export async function downloadCountWorkbook(count) {
  const costs = {}, originals = {};
  const url = new URL("/app/inventory-counts/" + encodeURIComponent(count.id) + "/export-data", window.location.origin);
  let next;
  do {
    if (next) url.searchParams.set("after", next);
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error("Could not load export data");
    const page = await response.json();
    Object.assign(costs, page.costs);
    Object.assign(originals, page.sources);
    next = page.next;
  } while (next);
  const bytes = await buildCountWorkbook(count, costs, originals).xlsx.writeBuffer();
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([bytes], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  }));
  link.download = "Count-" + formatInventoryCountNumber(count.countNumber) + ".xlsx";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}
