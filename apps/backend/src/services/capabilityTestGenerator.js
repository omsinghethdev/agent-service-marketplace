// Capability test generator for `data_analysis` (PRD.md FR-9).
//
// Pure and deterministic: the same seed always yields the same dataset and
// expected answer, so any issued test can be reproduced from its stored seed.
// Values use one decimal place and are processed as integer tenths, so the
// expected answer is computed exactly (no floating-point rounding drift).

export const GENERATOR_VERSION = 1;
export const RESULT_FIELDS = ['count', 'mean', 'median', 'min', 'max'];

const REGIONS = ['north', 'south', 'east', 'west', 'central'];
const ROW_COUNT = 50;
const MIN_TENTHS = 10; // 1.0
const MAX_TENTHS = 999; // 99.9

export const INSTRUCTIONS =
  "For each region in the CSV, compute count, mean, median, min and max of 'value'. " +
  'Return { "<region>": { "count": <integer>, "mean": <decimal>, "median": <decimal>, "min": <decimal>, "max": <decimal> } } ' +
  'with one entry per region. Round decimals to 2 places. Decimals may be JSON numbers or numeric strings.';

const decimal = { type: ['number', 'string'] };

export const EXPECTED_OUTPUT_SCHEMA = {
  type: 'object',
  minProperties: 1,
  additionalProperties: {
    type: 'object',
    required: RESULT_FIELDS,
    additionalProperties: false,
    properties: { count: { type: 'integer', minimum: 0 }, mean: decimal, median: decimal, min: decimal, max: decimal },
  },
};

// mulberry32: small, fast, seedable PRNG returning floats in [0, 1).
function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(items, random) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function formatTenths(tenths) {
  return `${Math.floor(tenths / 10)}.${tenths % 10}`;
}

// Integer hundredths → "12.40" (exact; values are always positive here).
function formatHundredths(hundredths) {
  return `${Math.floor(hundredths / 100)}.${String(hundredths % 100).padStart(2, '0')}`;
}

// Exact statistics from rows of { region, tenths }.
export function computeExpected(rows) {
  const byRegion = new Map();
  for (const { region, tenths } of rows) {
    if (!byRegion.has(region)) byRegion.set(region, []);
    byRegion.get(region).push(tenths);
  }

  const expected = {};
  for (const region of [...byRegion.keys()].sort()) {
    const values = byRegion.get(region).sort((a, b) => a - b);
    const count = values.length;
    const sum = values.reduce((total, value) => total + value, 0);
    const middle = Math.floor(count / 2);
    const medianHundredths = count % 2 === 1 ? values[middle] * 10 : (values[middle - 1] + values[middle]) * 5;

    expected[region] = {
      count,
      mean: formatHundredths(Math.round((sum * 10) / count)),
      median: formatHundredths(medianHundredths),
      min: formatHundredths(values[0] * 10),
      max: formatHundredths(values[count - 1] * 10),
    };
  }
  return expected;
}

export function generateCapabilityTest(seed) {
  const random = createRandom(seed);
  const regionCount = 3 + Math.floor(random() * 3); // 3–5 regions
  const regions = shuffle(REGIONS, random).slice(0, regionCount);
  const randomTenths = () => MIN_TENTHS + Math.floor(random() * (MAX_TENTHS - MIN_TENTHS + 1));

  // Every region gets at least one row; the rest are distributed randomly.
  const rows = regions.map((region) => ({ region, tenths: randomTenths() }));
  while (rows.length < ROW_COUNT) {
    rows.push({ region: regions[Math.floor(random() * regions.length)], tenths: randomTenths() });
  }
  const shuffled = shuffle(rows, random);

  const content = `region,value\n${shuffled.map((row) => `${row.region},${formatTenths(row.tenths)}`).join('\n')}\n`;

  return {
    generatorVersion: GENERATOR_VERSION,
    seed,
    instructions: INSTRUCTIONS,
    dataset: { format: 'csv', content },
    expectedOutputSchema: EXPECTED_OUTPUT_SCHEMA,
    expected: computeExpected(shuffled),
  };
}
