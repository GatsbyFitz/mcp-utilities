// ---------------------------------------------------------------------------
// Reading observations out of a sheet, given a mapping
// ---------------------------------------------------------------------------
// The AER republishes these workbooks every quarter and the layout drifts, so
// a model infers the mapping. This file is the other half of that split, and
// the division is deliberate:
//
//   the model decides what a column *means*; this code reads what is *in* it.
//
// The model never emits a value. Not mainly for cost, though a Schedule 3
// workbook is thousands of rows — because a transcribed number can be wrong in
// a way nothing downstream detects. A hallucinated disconnection count for a
// named retailer, served through a tool that reports exact totals, is a
// fabricated regulatory statistic with a confident total attached. A wrong
// *mapping*, by contrast, is wrong consistently and a spot check catches it.
//
// Everything here is pure and works against `SheetLike`, not ExcelJS, so the
// half that has to be exactly right is verified with a plain object and no
// network, credentials or model in the loop.

import {
  blockLabelKind,
  canonicalCustomerType,
  canonicalDimensions,
  canonicalFuel,
  canonicalJurisdiction,
} from "@/lib/aerDimensions";
import { isAnnualPeriodLabel, normalizePeriodLabel } from "@/lib/aerPerformance";

/** The minimum a sheet has to offer. Adapted from ExcelJS at the call site. */
export interface SheetLike {
  name: string;
  rowCount: number;
  /** Cell value at a 1-based row and a column letter, or null when empty. */
  cell(row: number, column: string): string | number | null;
}

export interface SheetMapping {
  /**
   * 1-based row holding the metric names.
   *
   * Named `metricRow` rather than `headerRow` because a real AER sheet has
   * two header rows and calling either one "the header" is what produced the
   * original mistake.
   */
  metricRow: number;
  /**
   * 1-based row holding a period label per data column, or 0 when the sheet
   * reports one period.
   *
   * This is the discovery that forced the redesign. A Schedule 2 sheet looks
   * like this:
   *
   *   row 4:  National | Customer numbers | Customer numbers | ... | Market share
   *   row 5:  Retailer | Q4 2022-23       | Q1 2023-24       | ... | Q4 2022-23
   *
   * The columns are **quarters**, and one workbook carries five of them. Read
   * as one header row of metrics, the five "Customer numbers" columns collapse
   * onto a single `(period, retailer, metric, …)` key and four are silently
   * overwritten — leaving a real number from the wrong quarter under a
   * correct-looking label. 0 means the old single-period shape, which some
   * sheets in the same workbook still use.
   */
  periodRow: number;
  /** Column letters for dimensions that vary row by row. */
  dimensions: {
    retailer: string;
    jurisdiction?: string;
    fuel?: string;
    customerType?: string;
  };
  /**
   * Dimensions stated once for the whole sheet, as cell references.
   *
   * The other half of the same discovery: fuel sits in `B3`, customer segment
   * in `C3` and jurisdiction in `A4` — above the table, not in a column. Read
   * as absent, every row gets null for all three, and the Residential, Small
   * Business and Large sheets of one workbook share keys and overwrite each
   * other.
   */
  sheetDimensions?: {
    jurisdiction?: string;
    fuel?: string;
    customerType?: string;
  };
  /**
   * Rows that state a dimension per *column group*, which is the third shape
   * these sheets use and the one this mapping could not express.
   *
   * `Switch# Standard to Market` has four header levels, not two:
   *
   *   row 3:  (blank) | Electricity ... | Gas ...        <- fuel, per group
   *   row 4:  Residential x10 | Small Business x10 | Large x10
   *   row 5:  the measure
   *   row 6:  the quarter per column
   *
   * Read without row 4, the Residential, Small Business and Large groups all
   * write the same `(retailer, metric, period, …)` key and two thirds of the
   * sheet is silently overwritten — the stacked-block failure again, turned
   * ninety degrees. It is why six of Schedule 2's fifteen sheets were
   * rejected once `mappingProblems` started refusing a guaranteed collision.
   *
   * A dimension here is resolved by carrying the nearest label at or to the
   * **left** forward, because that is how the sheet reads: `B3` says
   * "Electricity" and means it for every column up to `AJ3`, which says
   * "Gas". The same carry-forward as the block attribution, along the other
   * axis.
   */
  dimensionRows?: {
    jurisdiction?: number;
    fuel?: number;
    customerType?: number;
  };
  metrics: {
    /** Column letter. */
    column: string;
    /** The header exactly as the workbook wrote it. */
    raw: string;
    /** Canonical key, stable across quarters. */
    metric: string;
  }[];
  /** Anything the model wants to say about how it read the sheet. */
  notes?: string;
}

/** "A" → 1, "AA" → 27. */
export function columnIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

/** 1 → "A", 27 → "AA". */
export function columnLetters(index: number): string {
  let s = "";
  let n = index;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/**
 * The dimension a column inherits from a header row, by carrying the nearest
 * label at or to its left forward.
 *
 * The AER does not merge these cells across the group — `B3` holds
 * "Electricity" and `C3` through `AI3` are simply empty — so a direct read
 * returns nothing for all but the first column of each group. A human reads
 * it by looking left, and so does this.
 *
 * Bounded by `firstColumn` so a label outside the table cannot leak into it,
 * and it stops at the first non-empty cell rather than scanning to column A.
 */
export function columnGroupLabel(
  sheet: SheetLike,
  row: number,
  column: string,
  firstColumn: string
): string | null {
  const start = columnIndex(column);
  const floor = columnIndex(firstColumn);
  for (let i = start; i >= floor; i--) {
    const value = text(sheet.cell(row, columnLetters(i)));
    if (value) return value;
  }
  return null;
}

/**
 * The dimension a column inherits from a header row, resolved by *vocabulary*
 * rather than by position.
 *
 * `columnGroupLabel` takes the nearest label at or to the left, which is right
 * when a row labels one dimension and wrong when it labels two. Schedule 4
 * writes both into row 3, interleaved, at the first two columns of every
 * group:
 *
 *   row 1 | B: Back to Contents | M: Annual        | Y: Quarterly | AJ: Annual
 *   row 3 | B: Residential  C: Electricity  |  Y: Residential  Z: Gas
 *
 * Carried forward by position, `fuel` for column B resolves to "Residential" —
 * the segment, sitting one column to the *left* of the fuel it was meant to
 * find. Every group then reads as the same fuel, the Electricity and Gas
 * blocks of one sheet write one key, and `mappingProblems` refuses the sheet
 * for a collision the resolution manufactured. Eleven of Schedule 4's fifteen
 * sheets, every release.
 *
 * So a group's labels are read as a *set*: the run of adjacent non-empty cells
 * the column belongs to, of which the one that canonicalises to the dimension
 * being asked for is the answer. Within the run the nearest at or to the left
 * still wins, which is what keeps the dominant Schedule 3 shape — a row whose
 * label is repeated in every column of each group — reading exactly as it does
 * today; only when nothing at or to the left of the column answers for that
 * dimension does it take the nearest to the right *inside the same run*, which
 * is the interleaved pair above and nothing else.
 *
 * And when no cell in the run canonicalises at all, it falls back to the plain
 * carry-forward. A sheet that states a fuel in wording the vocabulary does not
 * know still reads as it did, raw value intact: this only ever corrects a
 * label that was being read as the wrong dimension.
 */
/**
 * Whether a header cell answers for a dimension at all.
 *
 * The closed vocabularies are the only thing that can tell a fuel label from a
 * segment label sitting beside it, which is the whole reason the resolution
 * above asks. `canonicalJurisdiction` is deliberately strict about state names
 * colliding with retailer names, and that strictness is what makes it usable
 * here.
 */
const answersJurisdiction = (raw: string) => canonicalJurisdiction(raw) !== null;
const answersFuel = (raw: string) => canonicalFuel(raw) !== null;
const answersCustomerType = (raw: string) => canonicalCustomerType(raw) !== null;

export function columnGroupLabelFor(
  sheet: SheetLike,
  row: number,
  column: string,
  firstColumn: string,
  answers: (raw: string) => boolean
): string | null {
  const start = columnIndex(column);
  const floor = columnIndex(firstColumn);

  // The nearest non-empty cell at or to the left anchors the group.
  let anchor = -1;
  for (let i = start; i >= floor; i--) {
    if (text(sheet.cell(row, columnLetters(i)))) {
      anchor = i;
      break;
    }
  }
  if (anchor < 0) return null;

  // The maximal run of adjacent non-empty cells containing it. Bounded on the
  // left by the table and on the right by the first blank, so a run cannot
  // run on into the next group — the blanks between groups are what separate
  // them in this shape.
  let from = anchor;
  while (from - 1 >= floor && text(sheet.cell(row, columnLetters(from - 1)))) from--;
  let to = anchor;
  while (text(sheet.cell(row, columnLetters(to + 1)))) to++;

  let left: string | null = null;
  let right: string | null = null;
  for (let i = from; i <= to; i++) {
    const value = text(sheet.cell(row, columnLetters(i)));
    if (!value || !answers(value)) continue;
    if (i <= start) left = value;
    else if (right === null) right = value;
  }

  return left ?? right ?? text(sheet.cell(row, columnLetters(anchor)));
}

/** "B3" → { column: "B", row: 3 }, or null. */
export function parseCellRef(ref: string): { column: string; row: number } | null {
  const m = String(ref).trim().toUpperCase().match(/^([A-Z]{1,3})([1-9]\d{0,6})$/);
  return m ? { column: m[1], row: Number(m[2]) } : null;
}

/** The first row of data, below whichever header row sits lowest. */
export function firstDataRow(mapping: SheetMapping): number {
  return Math.max(mapping.metricRow, mapping.periodRow) + 1;
}

export interface Observation {
  /**
   * The period this number measures, from the column's own header, or null
   * when the sheet states one period and the release label is it.
   */
  periodLabel: string | null;
  /** Canonical key, stable across quarters. What a query filters on. */
  retailer: string;
  /** Exactly as the workbook wrote it, so a wrong fold is recomputable. */
  retailerRaw: string;
  jurisdiction: string | null;
  jurisdictionRaw: string | null;
  fuel: string | null;
  fuelRaw: string | null;
  customerType: string | null;
  customerTypeRaw: string | null;
  metric: string;
  metricRaw: string;
  value: number;
  sheetName: string;
  /** e.g. "E42" — the cell this number came out of. */
  cellRef: string;
}

/** Rows read per sheet. A guard against a runaway `rowCount`, not a real limit. */
export const MAX_ROWS_PER_SHEET = 20_000;

/** Column letters are what a mapping names, since that is how a person reads a sheet. */
const COLUMN = /^[A-Z]{1,3}$/;

/**
 * How far right a sheet's title block is read for a stated dimension.
 *
 * The AER writes these in the top-left corner — `A3` the period span, `B3`
 * and `C3` the fuel and the segment in one order or the other. Eight columns
 * is well past that and still nowhere near the measurement columns of a
 * sixty-seven column sheet, so a metric header cannot be read as a dimension.
 */
const TITLE_BLOCK_COLUMNS = 8;

function text(value: string | number | null): string {
  return value === null || value === undefined ? "" : String(value).trim();
}

/**
 * A cell as a number, or null when it is not one.
 *
 * Deliberately refuses to coerce. `""` and `"n/a"` becoming `0` would be the
 * worst possible failure here — a retailer that did not report something would
 * silently acquire a zero, and zeros average and sum like any other number.
 * Percentages and thousands separators are unwrapped because AER writes them,
 * but anything else that does not parse cleanly is skipped.
 */
export function numericValue(value: string | number | null): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const raw = text(value);
  if (!raw) return null;

  const cleaned = raw.replace(/,/g, "").replace(/\$/g, "").trim();
  // A lone dash or an explicit "not applicable" is an absence, not a zero.
  if (/^(-|–|—|n\/?a|nil|not applicable)$/i.test(cleaned)) return null;

  const percent = cleaned.endsWith("%");
  const body = percent ? cleaned.slice(0, -1) : cleaned;
  if (!/^-?\d*\.?\d+$/.test(body)) return null;

  const parsed = Number(body);
  if (!Number.isFinite(parsed)) return null;
  return percent ? parsed / 100 : parsed;
}

/**
 * Everything wrong with a mapping, as messages.
 *
 * Returned as prose because the only consumer is the repair prompt, which has
 * to read them. Checked against the sheet rather than in the abstract: a
 * mapping that names a column holding no header, or points at the wrong row,
 * is the failure that would otherwise produce thousands of plausible-looking
 * rows attributed to the wrong metric.
 */
export function mappingProblems(sheet: SheetLike, mapping: SheetMapping): string[] {
  const problems: string[] = [];

  if (!Number.isInteger(mapping.metricRow) || mapping.metricRow < 1) {
    problems.push(`metricRow must be a positive row number, got ${mapping.metricRow}`);
    return problems;
  }
  if (mapping.metricRow > sheet.rowCount) {
    problems.push(`metricRow ${mapping.metricRow} is past the end of the sheet (${sheet.rowCount} rows)`);
    return problems;
  }
  // 0 is the single-period shape. Anything else must be a real row, and must
  // not be the metric row — one row cannot be both the measure and the
  // quarter, and accepting that would reintroduce the collapse this redesign
  // exists to prevent.
  if (!Number.isInteger(mapping.periodRow) || mapping.periodRow < 0) {
    problems.push(`periodRow must be 0 or a positive row number, got ${mapping.periodRow}`);
    return problems;
  }
  if (mapping.periodRow > 0) {
    if (mapping.periodRow > sheet.rowCount) {
      problems.push(`periodRow ${mapping.periodRow} is past the end of the sheet (${sheet.rowCount} rows)`);
      return problems;
    }
    if (mapping.periodRow === mapping.metricRow) {
      problems.push(`periodRow and metricRow are both ${mapping.metricRow} — one row cannot be both`);
      return problems;
    }
  }

  const retailer = mapping.dimensions?.retailer;
  if (!retailer || !COLUMN.test(retailer)) {
    problems.push(`dimensions.retailer must be a column letter, got ${JSON.stringify(retailer)}`);
  }

  for (const [name, column] of Object.entries(mapping.dimensions ?? {})) {
    if (column && !COLUMN.test(column)) {
      problems.push(`dimensions.${name} is not a column letter: ${JSON.stringify(column)}`);
    }
  }

  for (const [name, ref] of Object.entries(mapping.sheetDimensions ?? {})) {
    if (!ref) continue;
    const parsed = parseCellRef(ref);
    if (!parsed) {
      problems.push(`sheetDimensions.${name} is not a cell reference: ${JSON.stringify(ref)}`);
      continue;
    }
    // A sheet-level dimension pointing at an empty cell is worse than one
    // left out: it reads as "this sheet says nothing" when the real answer is
    // "we looked in the wrong place", and every row silently loses the
    // dimension.
    if (!text(sheet.cell(parsed.row, parsed.column))) {
      problems.push(`sheetDimensions.${name} points at ${ref}, which is empty`);
    }
  }

  if (!Array.isArray(mapping.metrics) || mapping.metrics.length === 0) {
    problems.push("metrics is empty — no column was identified as a measure");
    return problems;
  }

  const seen = new Set<string>();
  for (const entry of mapping.metrics) {
    if (!COLUMN.test(entry.column ?? "")) {
      problems.push(`metric ${JSON.stringify(entry.raw)} has an invalid column ${JSON.stringify(entry.column)}`);
      continue;
    }
    if (!entry.metric || !entry.raw) {
      problems.push(`column ${entry.column} is missing a metric name`);
      continue;
    }
    if (seen.has(entry.column)) {
      problems.push(`column ${entry.column} is mapped more than once`);
    }
    seen.add(entry.column);

    // The header the mapping claims is there must actually be there. This is
    // the check that catches a metricRow off by one, which otherwise reads a
    // whole sheet against the wrong labels.
    const header = text(sheet.cell(mapping.metricRow, entry.column));
    if (!header) {
      problems.push(
        `column ${entry.column} is mapped to ${JSON.stringify(entry.raw)} but row ${mapping.metricRow} is empty there`
      );
    } else if (numericValue(header) !== null) {
      // A numeric "header" means metricRow is pointing at data — the classic
      // off-by-one. The empty check above misses it precisely because a data
      // row is not empty, and left alone it reads the whole sheet against
      // labels that are really measurements.
      problems.push(
        `row ${mapping.metricRow} column ${entry.column} holds the number ${header}, not a header — metricRow looks like it points at data`
      );
    }

    // When the columns are quarters, every mapped column must carry one. A
    // column whose period cell is blank or unparseable would otherwise be
    // dropped silently at extraction; named here, it is a mapping to fix.
    if (mapping.periodRow > 0) {
      const periodCell = text(sheet.cell(mapping.periodRow, entry.column));
      if (!periodCell) {
        problems.push(
          `column ${entry.column} has no period in row ${mapping.periodRow} — the columns were read as quarters`
        );
      } else if (isAnnualPeriodLabel(periodCell)) {
        // Not a problem with the mapping. These sheets really do carry an
        // annual block to the right of the quarterly one, and `extractRows`
        // drops those columns. Treating it as a failure cost all six of
        // Schedule 2's main sheets on the first real ingest.
        continue;
      } else if (!normalizePeriodLabel(periodCell)) {
        problems.push(
          `column ${entry.column} period ${JSON.stringify(periodCell)} is not a quarter this app can read`
        );
      }
    }
  }

  // Two mapped columns that would write the same observation key collide on
  // `aer_performance_observation_idx`, and the later silently replaces the
  // earlier — columns vanish with no error raised and no gap left to notice.
  //
  // Not hypothetical: `canonicalMetric` stripped `%` with the rest of the
  // punctuation, so a count column and its percentage column shared a key on
  // the "Types of contracts" sheet and twelve metrics lost one of each pair.
  // That is fixed at the source, and this is the guard that would have caught
  // it — and catches the next one, whatever produces it.
  //
  // The key includes the period, so on a quarters-as-columns sheet the same
  // metric across five columns is the normal shape and only a repeat *within*
  // one quarter is a collision. Annual columns are left out because
  // `extractRows` drops them before anything is written.
  // The colliding columns' own headers, because the key alone cannot say
  // whether the sheet really repeats one measure across groups or whether two
  // different measures were handed the same key. Those need opposite fixes.
  const claimed = new Map<string, { column: string; raw: string }>();
  const firstMapped = mapping.metrics.reduce(
    (lowest, entry) =>
      COLUMN.test(entry.column ?? "") && columnIndex(entry.column) < columnIndex(lowest)
        ? entry.column
        : lowest,
    mapping.metrics.find((e) => COLUMN.test(e.column ?? ""))?.column ?? "A"
  );
  for (const entry of mapping.metrics) {
    if (!entry.metric || !COLUMN.test(entry.column ?? "")) continue;
    let period = "";
    if (mapping.periodRow > 0) {
      const cell = text(sheet.cell(mapping.periodRow, entry.column));
      if (!cell || isAnnualPeriodLabel(cell)) continue;
      period = normalizePeriodLabel(cell) ?? "";
    }
    // The per-column dimensions belong in the key, or this refuses the very
    // sheets `dimensionRows` exists to read: three groups of the same metric
    // and the same quarter are a collision only if nothing distinguishes
    // them, and the group header is what does.
    const rows_ = mapping.dimensionRows;
    const group = rows_
      ? [
          rows_.jurisdiction
            ? columnGroupLabelFor(sheet, rows_.jurisdiction, entry.column, firstMapped, answersJurisdiction)
            : "",
          rows_.fuel ? columnGroupLabelFor(sheet, rows_.fuel, entry.column, firstMapped, answersFuel) : "",
          rows_.customerType
            ? columnGroupLabelFor(sheet, rows_.customerType, entry.column, firstMapped, answersCustomerType)
            : "",
        ].join("|")
      : "";
    const key = `${entry.metric}@${period}@${group}`;
    const claim = claimed.get(key);
    if (claim) {
      const prior = claim.column;
      const priorRaw = claim.raw;
      // What the mapping read, and what the sheet holds, are different
      // questions, and this message only ever answered the first. A rejection
      // reading "in Residential Residential" says the resolved group was the
      // same for both columns; it does not say whether that is because the
      // model named one header row twice, or because no row above tells the
      // two columns apart at all. Those call for opposite responses — fix the
      // mapping, or accept that the columns really are one series — and from
      // the message alone they are indistinguishable. Three separate attempts
      // to diagnose Schedule 3 and 4's rejected sheets stalled there.
      //
      // So the rejection now names the rows the mapping asked for, and every
      // header row above the metrics whose carried-forward label actually
      // differs between the two columns. A row listed is a candidate for
      // `dimensionRows`; none listed is the sheet saying there is nothing to
      // name, and the collision is real.
      const namedRows = mapping.dimensionRows
        ? (["jurisdiction", "fuel", "customerType"] as const)
            .filter((k) => mapping.dimensionRows?.[k])
            .map((k) => `${k}=row ${mapping.dimensionRows?.[k]}`)
            .join(", ")
        : "";
      //
      // Two things that reading cost a whole release to learn. A row that
      // labels only the *second* group — blank over the first block, "Gas"
      // over the next — is the commonest shape `dimensionRows` exists for,
      // and requiring both sides to be non-empty reported it as nothing to
      // name. And where no row differs, "nothing tells them apart" still does
      // not say whether the rows above are blank or uniformly labelled: the
      // first means the dimension is absent from the sheet, the second that
      // it is stated outside the mapped columns. So every row above the
      // metrics is accounted for, as a difference or as what both columns
      // carry.
      const distinguishing: string[] = [];
      const shared: string[] = [];
      for (let r = 1; r < mapping.metricRow; r++) {
        const left = columnGroupLabel(sheet, r, prior, firstMapped);
        const right = columnGroupLabel(sheet, r, entry.column, firstMapped);
        const show = (v: string | null) => (v ? JSON.stringify(v) : "blank");
        if (left !== right) {
          distinguishing.push(`row ${r} (${show(left)} vs ${show(right)})`);
        } else {
          shared.push(`row ${r}=${show(left)}`);
        }
      }
      problems.push(
        `columns ${prior} and ${entry.column} both map to metric ${JSON.stringify(entry.metric)}` +
          ` (${prior} is ${JSON.stringify(priorRaw)}, ${entry.column} is ${JSON.stringify(entry.raw)})` +
          (period ? ` for ${period}` : "") +
          (group.replace(/\|/g, "") ? ` in ${group.replace(/\|+/g, " ").trim()}` : "") +
          " — one would silently overwrite the other" +
          (namedRows ? `. dimensionRows named ${namedRows}` : "") +
          (distinguishing.length
            ? `. Distinguished by ${distinguishing.join(", ")}`
            : `. No header row above row ${mapping.metricRow} tells them apart` +
              (shared.length ? ` (both carry ${shared.join(", ")})` : "")) +
          (mapping.dimensionRows
            ? ""
            : ". If a header row above distinguishes these column groups, name it in dimensionRows")
      );
    } else {
      claimed.set(key, { column: entry.column, raw: entry.raw });
    }
  }

  return problems;
}

/**
 * The dimensions a sheet states once, above its table, rather than per row.
 *
 * Separate from `extractRows` so the resolution is loggable: a dimension that
 * resolves to null here is not an error anywhere, and the whole class of
 * failure this function exists for — fuel and segment silently absent, six
 * sheets sharing one observation key — is invisible unless something reports
 * what the sheet said and what it was read as. `extractAndStore` logs the
 * result per sheet for exactly that reason.
 *
 * `titleLabels` is what was read, verbatim, so a wrong fold or a missed one
 * can be diagnosed from a run's log without the workbook in hand.
 */
export function sheetLevelDimensions(
  sheet: SheetLike,
  mapping: SheetMapping
): {
  jurisdiction: string | null;
  fuel: string | null;
  customerType: string | null;
  titleLabels: string[];
} {
  // Stated once above the table, so read once rather than per row.
  const sheetDim = (ref?: string): string | null => {
    if (!ref) return null;
    const parsed = parseCellRef(ref);
    if (!parsed) return null;
    return text(sheet.cell(parsed.row, parsed.column)) || null;
  };
  // ---------------------------------------------------------------------
  // Where the first block says what it is
  // ---------------------------------------------------------------------
  // The first block of a stacked sheet names its own scope at
  // `(metricRow, retailer column)` — `A4` in both schedules looked at:
  //
  //   Schedule 2, Res Elec Cust#s & Mkt Contr   A4 = National
  //   Schedule 3, Disconnections Resi           A4 = National
  //
  // `inferMappings` reported that cell as `jurisdictionCell` for Schedule 2
  // and did not for Schedule 3, which is the whole difference between those
  // two workbooks here. Left null, every row of the first block stored a null
  // jurisdiction while the blocks below it stored real codes — so the national
  // figure sat in neither scope, `jurisdiction: "National"` matched nothing,
  // and a sum over the lot came back exactly double (1,320 at
  // `Disconnections Resi!F8` plus the 1,320 its NSW, SA and QLD blocks make).
  //
  // So the cell is read directly when the mapping did not name it. This is not
  // an inference about what an unlabelled block means: it reads what the sheet
  // says, in the one place both schedules say it, and **uses it only if it
  // canonicalises to a real jurisdiction**. `A5` holds "Retailer" on these
  // same sheets and resolves to nothing, which is exactly the behaviour
  // wanted — a cell that is not a jurisdiction is not treated as one.
  //
  // It only ever fills a null. A mapping that names the cell still wins, so
  // nothing that reads correctly today changes.
  const statedJurisdiction = (): string | null => {
    const column = mapping.dimensions?.retailer;
    if (!column || !COLUMN.test(column) || mapping.metricRow < 1) return null;
    const label = text(sheet.cell(mapping.metricRow, column));
    if (!label) return null;
    return canonicalJurisdiction(label) ? label : null;
  };
  // ---------------------------------------------------------------------
  // The same omission, for fuel and customer segment
  // ---------------------------------------------------------------------
  // `jurisdictionCell` was the first of these the model failed to relay, and
  // it was not the last. On the Q4 2025-26 Schedule 2 workbook `inferMappings`
  // returned "" for `fuelCell` *and* `customerTypeCell` on every sheet, and
  // the sheets say both plainly:
  //
  //   Res Elec Cust#s & Mkt Contr      B3 = Electricity   C3 = Residential
  //   SmLBiz Elec Cust#s & Mkt Contr   B3 = Electricity   C3 = Small Business
  //
  // Left null, all six `Cust#s & Mkt Contr` sheets wrote the same
  // `(retailer, metric, period, jurisdiction)` key with no fuel and no
  // segment to tell them apart: 33,212 of 90,968 observations overwrote
  // another and five of the six sheets were discarded, with the surviving
  // "customer_numbers" for a retailer's national residential electricity
  // reading 1,158 — large gas customers — against a true ~1.5 million.
  //
  // So the same treatment: read what the sheet says. Not from a fixed cell,
  // because the order of those cells already drifted once — Schedule 2 writes
  // fuel then segment, Schedule 3 writes segment then fuel — but by scanning
  // the title block above the table and asking the closed vocabularies which
  // of the two each label is. Order-independent by construction, so the drift
  // that produced the jurisdiction omission cannot produce this one.
  //
  // Two bounds keep it honest. It reads only rows above the header, so no
  // data cell can be mistaken for a sheet-level label; and it is used **only
  // when exactly one** value of that dimension appears, because a title block
  // naming two fuels does not say which one the table is about, and a guess
  // there is a wrong attribution on every row of the sheet.
  //
  // As with jurisdiction, it only ever fills a null: a mapping that names the
  // cell still wins, a per-row column still wins over both, and nothing that
  // reads correctly today changes.
  const statedAbove = <T,>(canonical: (raw: string | null) => T | null): string | null => {
    if (mapping.metricRow < 2) return null;
    const found = new Map<T, string>();
    for (let row = 1; row < mapping.metricRow; row++) {
      for (let i = 1; i <= TITLE_BLOCK_COLUMNS; i++) {
        const raw = text(sheet.cell(row, columnLetters(i)));
        if (!raw) continue;
        const key = canonical(raw);
        if (key !== null && !found.has(key)) found.set(key, raw);
      }
    }
    return found.size === 1 ? [...found.values()][0] : null;
  };
  const titleLabels: string[] = [];
  if (mapping.metricRow >= 2) {
    for (let row = 1; row < mapping.metricRow; row++) {
      for (let i = 1; i <= TITLE_BLOCK_COLUMNS; i++) {
        const column = columnLetters(i);
        const raw = text(sheet.cell(row, column));
        if (raw) titleLabels.push(`${column}${row}=${raw}`);
      }
    }
  }

  // A named cell wins, but only once it says something. `inferMappings` named
  // one cell — "Gas - Large Customers" — as *both* `fuelCell` and
  // `customerTypeCell`, and because `sheetDim` returns any non-empty text, the
  // `??` never fell through: the title-block fallback added for exactly this
  // failure was unreachable on every sheet of the workbook that motivated it.
  // So a named cell has to canonicalise to count, the way `statedJurisdiction`
  // already requires of the cell it reads. Its text is still kept as the raw
  // when nothing better resolves, because a wrong fold can only ever be
  // recomputed from the string the workbook used.
  const stated = <T,>(
    ref: string | undefined,
    canonical: (raw: string | null) => T | null,
  ): string | null => {
    const named = sheetDim(ref);
    if (named !== null && canonical(named) !== null) return named;
    return statedAbove(canonical) ?? named;
  };

  return {
    jurisdiction: sheetDim(mapping.sheetDimensions?.jurisdiction) ?? statedJurisdiction(),
    fuel: stated(mapping.sheetDimensions?.fuel, canonicalFuel),
    customerType: stated(mapping.sheetDimensions?.customerType, canonicalCustomerType),
    titleLabels,
  };
}


/**
 * Every observation the mapping names, read from the sheet.
 *
 * Rows below the header until the sheet runs out. A row with no retailer is
 * the end of a block or a spacer, not data; a cell that is not a number is
 * skipped rather than coerced.
 */
export function extractRows(sheet: SheetLike, mapping: SheetMapping): Observation[] {
  const rows: Observation[] = [];
  const start = firstDataRow(mapping);
  const limit = Math.min(sheet.rowCount, start - 1 + MAX_ROWS_PER_SHEET);

  const {
    jurisdiction: sheetJurisdiction,
    fuel: sheetFuel,
    customerType: sheetCustomerType,
  } = sheetLevelDimensions(sheet, mapping);

  // One lookup per column, not per cell: the period of column F is the same
  // for all three hundred retailers below it.
  const periodByColumn = new Map<string, string | null>();
  const annualColumns: string[] = [];
  if (mapping.periodRow > 0) {
    for (const entry of mapping.metrics) {
      const raw = text(sheet.cell(mapping.periodRow, entry.column));
      // An annual column is skipped rather than stored: it is the sum of the
      // quarters beside it, and an aggregate filed as an observation inflates
      // every total computed over the set. Collected so the count can be
      // reported — a silent drop of twenty columns is indistinguishable from a
      // mapping that never found them.
      if (raw && isAnnualPeriodLabel(raw)) {
        annualColumns.push(entry.column);
        continue;
      }
      periodByColumn.set(entry.column, raw ? normalizePeriodLabel(raw) : null);
    }
  }
  if (annualColumns.length > 0) {
    console.log(
      `[extractRows] ${sheet.name}: skipped ${annualColumns.length} annual column(s) ` +
        `(${annualColumns.slice(0, 8).join(", ")}${annualColumns.length > 8 ? ", …" : ""}) ` +
        `— they aggregate the quarters beside them`
    );
  }

  // ---------------------------------------------------------------------
  // The sheet is several tables, not one
  // ---------------------------------------------------------------------
  // Every AER data sheet stacks tables vertically, divided by a row whose
  // first column holds a label and whose value columns are empty. `Res Elec
  // Cust#s & Mkt Contr` has fourteen such rows across 323: a note, a
  // "Jurisdictions" divider, five jurisdictions, a "Tier 1 Retailers"
  // divider, then National and the same five again for a subset.
  //
  // Read as one table — which is how it looked through a fixture that stopped
  // at row 30 — every block lands on the same observation key and the
  // uniqueness index keeps whichever was written last. That is how AGL's
  // national figure came to be its South Australian Tier 1 figure: wrong by
  // 80%, with a cell reference attached, and nothing downstream able to tell.
  //
  // So the jurisdiction comes from the block a row sits in. The sheet-level
  // cell is the *first* block's label and nothing more; it seeds this and is
  // then overwritten by each header.
  // Per-column dimensions, resolved once: they depend on the column, not the
  // row. `columnGroupLabel` carries the nearest label at or to the left
  // forward, because the AER leaves the rest of each group's cells empty.
  const firstMetricColumn =
    mapping.metrics.length > 0
      ? mapping.metrics.reduce(
          (lowest, entry) =>
            columnIndex(entry.column) < columnIndex(lowest) ? entry.column : lowest,
          mapping.metrics[0].column
        )
      : "A";
  const columnDims = new Map<
    string,
    { jurisdiction: string | null; fuel: string | null; customerType: string | null }
  >();
  if (mapping.dimensionRows) {
    const { jurisdiction: jRow, fuel: fRow, customerType: cRow } = mapping.dimensionRows;
    for (const entry of mapping.metrics) {
      columnDims.set(entry.column, {
        jurisdiction: jRow ? columnGroupLabelFor(sheet, jRow, entry.column, firstMetricColumn, answersJurisdiction) : null,
        fuel: fRow ? columnGroupLabelFor(sheet, fRow, entry.column, firstMetricColumn, answersFuel) : null,
        customerType: cRow
          ? columnGroupLabelFor(sheet, cRow, entry.column, firstMetricColumn, answersCustomerType)
          : null,
      });
    }
  }

  let blockJurisdiction: string | null = sheetJurisdiction;
  // Set once a scope divider is passed. Everything after re-describes a
  // subset of retailers, which this schema cannot distinguish from the whole
  // population, so it is dropped rather than merged into figures it would
  // collide with.
  let scopeEnded = false;
  const dropped = { scope: 0, unknown: 0, blocks: [] as string[] };

  /**
   * A label row rather than a data row: something in the retailer column and
   * no value anywhere the mapping expects one.
   *
   * Decided from the mapped columns rather than a fixed few, because the
   * value columns differ per sheet and a header that happened to have a
   * number in column B would otherwise read as data.
   */
  const isBlockHeader = (row: number): boolean =>
    mapping.metrics.every((entry) => numericValue(sheet.cell(row, entry.column)) === null);

  for (let row = start; row <= limit; row++) {
    const retailerRaw = text(sheet.cell(row, mapping.dimensions.retailer));
    if (!retailerRaw) continue;

    if (isBlockHeader(row)) {
      const { kind, jurisdiction } = blockLabelKind(retailerRaw);
      if (kind === "jurisdiction") {
        // The label as the workbook wrote it, not the canonical code, so
        // `jurisdiction_raw` keeps the spelling — the same discipline the
        // retailer and fuel columns follow. `canonicalDimensions` reduces it.
        blockJurisdiction = retailerRaw;
        dropped.blocks.push(`${jurisdiction}@${row}`);
      } else if (kind === "scope") {
        // Not reset per block: the rest of the sheet is in this scope.
        scopeEnded = true;
      } else if (kind === "unknown") {
        // An unrecognised header must not leave the previous jurisdiction in
        // place — rows below it would be attributed to a jurisdiction they do
        // not belong to, which is invisible, where a gap is not.
        blockJurisdiction = null;
        dropped.unknown++;
      }
      // A divider carries no attribution and deliberately changes nothing.
      continue;
    }

    if (scopeEnded) {
      dropped.scope++;
      continue;
    }

    // A column wins over the sheet-level cell: if a sheet both states a fuel
    // above the table and breaks it down per row, the row is the finer truth.
    // A column still wins where a sheet has one: that is the finer truth. With
    // no column, the block the row sits in decides — not the sheet-level cell,
    // which names only the first block.
    const jurisdictionRaw = mapping.dimensions.jurisdiction
      ? text(sheet.cell(row, mapping.dimensions.jurisdiction)) || null
      : blockJurisdiction;
    const fuelRaw = mapping.dimensions.fuel
      ? text(sheet.cell(row, mapping.dimensions.fuel)) || null
      : sheetFuel;
    const customerTypeRaw = mapping.dimensions.customerType
      ? text(sheet.cell(row, mapping.dimensions.customerType)) || null
      : sheetCustomerType;

    const dims = canonicalDimensions(retailerRaw, jurisdictionRaw, fuelRaw, customerTypeRaw);

    // A "Total" or "All retailers" row is not an observation. Stored, it would
    // be summed together with the parts it is the total of, and every total
    // `search_aer_performance` reports would come back roughly double — with
    // the exactness the tool advertises.
    if (dims.skip) continue;

    for (const entry of mapping.metrics) {
      const value = numericValue(sheet.cell(row, entry.column));
      if (value === null) continue;

      // When the columns are quarters, a column whose header does not parse
      // as one is skipped rather than filed under the release's period. That
      // would be a real number under the wrong three months, which is the
      // failure this whole shape exists to prevent.
      let periodLabel: string | null = null;
      if (mapping.periodRow > 0) {
        periodLabel = periodByColumn.get(entry.column) ?? null;
        if (!periodLabel) continue;
      }

      // Precedence, most specific first: a per-row column, then the column's
      // own group header, then the sheet-level cell or block. A sheet uses one
      // shape or the other for a given dimension; where it somehow has both,
      // the per-row column stays the finer truth because it varies per row.
      const group = columnDims.get(entry.column);
      const cellDims = group
        ? canonicalDimensions(
            retailerRaw,
            mapping.dimensions.jurisdiction ? jurisdictionRaw : group.jurisdiction ?? jurisdictionRaw,
            mapping.dimensions.fuel ? fuelRaw : group.fuel ?? fuelRaw,
            mapping.dimensions.customerType
              ? customerTypeRaw
              : group.customerType ?? customerTypeRaw
          )
        : dims;

      rows.push({
        periodLabel,
        retailer: cellDims.retailer,
        retailerRaw: cellDims.retailerRaw,
        jurisdiction: cellDims.jurisdiction,
        jurisdictionRaw: cellDims.jurisdictionRaw,
        fuel: cellDims.fuel,
        fuelRaw: cellDims.fuelRaw,
        customerType: cellDims.customerType,
        customerTypeRaw: cellDims.customerTypeRaw,
        metric: entry.metric,
        metricRaw: entry.raw,
        value,
        sheetName: sheet.name,
        cellRef: `${entry.column}${row}`,
      });
    }
  }

  // Said out loud rather than left as a smaller number than expected. A
  // silently dropped scope section looks exactly like a sheet that was shorter
  // than it is.
  if (dropped.scope > 0 || dropped.unknown > 0) {
    console.log(
      `[extractRows] ${sheet.name}: dropped ${dropped.scope} row(s) after a retailer-scope ` +
        `divider and ${dropped.unknown} row(s) under an unrecognised block header` +
        (dropped.blocks.length > 0 ? `; blocks read: ${dropped.blocks.join(", ")}` : "")
    );
  }

  return rows;
}


/**
 * The headers actually on the sheet, for the inference prompt and for the
 * mapping to be checked against.
 */
export function headersAt(sheet: SheetLike, headerRow: number, columns: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const column of columns) {
    const header = text(sheet.cell(headerRow, column));
    if (header) out[column] = header;
  }
  return out;
}
