export const mergeSourceStatuses = ["REVIEW", "COMPLETED"];

export function isMergeSource(count) {
  return count.countType !== "MERGED" && mergeSourceStatuses.includes(count.status);
}
