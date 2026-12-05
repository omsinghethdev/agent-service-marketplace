// The data_analysis service, computed in code (PRD.md §7): per-region count,
// mean, median, min and max of `value` from a "region,value" CSV. The same
// function answers the capability test (FR-9).
export const MAX_ROWS = 10_000;
export const RESULT_FIELDS = ['region', 'count', 'mean', 'median', 'min', 'max', 'summary'];

export class DatasetError extends Error {}

export function parseDataset(csv) {
  if (typeof csv !== 'string' || csv.trim() === '') throw new DatasetError('dataset is empty');
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  if (header.replace(/\s/g, '').toLowerCase() !== 'region,value') throw new DatasetError('header must be "region,value"');
  if (lines.length === 0) throw new DatasetError('dataset has no rows');
  if (lines.length > MAX_ROWS) throw new DatasetError(`dataset has more than ${MAX_ROWS} rows`);
  return lines.map((line, i) => {
    const parts = line.split(',');
    const region = parts[0]?.trim();
    const value = Number(parts[1]);
    if (parts.length !== 2 || !region || parts[1].trim() === '' || !Number.isFinite(value)) {
      throw new DatasetError(`row ${i + 2} is not "region,number"`);
    }
    return { region, value };
  });
}

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

// Returns { [region]: { count, mean, median, min, max } }, regions in first-seen order.
export function computeStats(rows) {
  const groups = new Map();
  for (const { region, value } of rows) {
    if (!groups.has(region)) groups.set(region, []);
    groups.get(region).push(value);
  }
  const result = {};
  for (const [region, values] of groups) {
    values.sort((a, b) => a - b);
    const n = values.length;
    const mid = Math.floor(n / 2);
    result[region] = {
      count: n,
      mean: round2(values.reduce((sum, v) => sum + v, 0) / n),
      median: round2(n % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2),
      min: values[0],
      max: values[n - 1],
    };
  }
  return result;
}
