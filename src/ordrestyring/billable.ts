import { createHash } from 'node:crypto';
import type { OrdrestyringClient } from './client.js';

/*
 * Billable cases in a fixed form (the gateway's outputSchema for find_billable_cases): the cases Ordrestyring marks
 * as having hours pending and no invoice sent, each with the work on it that is neither invoiced nor on an invoice
 * draft (hours and materials at their sales price), largest amount first. Amounts are numbers rounded to two
 * decimals, dates YYYY-MM-DD in Denmark, ids strings, and a value Ordrestyring does not give is null. Nothing is
 * kept between calls.
 */

/** Ordrestyring's largest page. */
const PAGE_SIZE = 200;
/**
 * At most this many cases are read in one call (a batch); they are ranked by amount and listed `limit` at a time.
 * nextCursor goes on through the batch, then to the next batch, so every case is listed once.
 */
export const MAX_CASES = 1000;
/** At most this many hour or material rows are read for the cases in one call; past it the answer is incomplete. */
export const MAX_WORK_ROWS = 20_000;
/** Case ids per hours or materials query. */
const CASE_CHUNK = 100;
/**
 * Material line types billed as work on the case: materials, other expenses and allowances or charges. Offer lines
 * (OFFER) and on-account lines (ACONTO) are not work.
 */
const BILLED_MATERIAL_TYPES = ['MATERIAL', 'OTHER_EXPENSE', 'ALLOWANCE_CHARGE'] as const;

export interface BillableCasesInput {
  cursor?: string | null;
  limit?: number;
  customerId?: number;
  statusId?: number;
}

export interface BillableCase {
  caseId: string;
  caseNumber: string | null;
  name: string | null;
  description: string | null;
  status: string | null;
  statusId: string | null;
  customerId: string | null;
  customerNumber: string | null;
  customerName: string | null;
  customer: {
    id: string | null;
    number: string | null;
    name: string | null;
    email: string | null;
    address: string | null;
    postalCode: string | null;
    city: string | null;
  } | null;
  currency: string | null;
  billableAmount: number | null;
  hoursAmount: number | null;
  materialsAmount: number | null;
  hours: number | null;
  lastActivityDate: string | null;
  daysSinceActivity: number | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface BillableCasesAnswer {
  currency: string | null;
  asOf: string;
  complete: boolean;
  nextCursor: string | null;
  totals: {
    caseCount: number;
    billableAmount: number | null;
    hoursAmount: number | null;
    materialsAmount: number | null;
    hours: number | null;
  };
  cases: BillableCase[];
  readiness: Array<{ caseId: string; readiness: unknown }> | null;
}

interface Page<T> {
  items?: T[] | null;
  hasMorePages?: boolean | null;
  nextCursor?: string | null;
}

interface RawCase {
  id?: number | string | null;
  caseNumber?: string | null;
  projectName?: string | null;
  description?: string | null;
  createdAt?: number | null;
  updatedAt?: number | null;
  status?: { id?: number | null; text?: string | null } | null;
  customer?: {
    id?: number | null;
    number?: string | null;
    name?: string | null;
    email?: string | null;
    address?: string | null;
    postalCode?: string | null;
    city?: string | null;
  } | null;
  economy?: { currency?: { code?: string | null } | null } | null;
}

interface RawHour {
  startTime?: number | null;
  billableHours?: number | null;
  salesPrice?: number | string | null;
  case?: { id?: number | string | null } | null;
}

interface RawMaterial {
  materialDate?: number | null;
  createdAt?: number | null;
  total?: number | string | null;
  case?: { id?: number | string | null } | null;
}

const CASES_QUERY = `
  query OrdrestyringMcpBillableCases($pagination: Pagination!, $filters: CaseFilterInput, $orderBy: [OrderByInput]) {
    result: cases(pagination: $pagination, filters: $filters, orderBy: $orderBy) {
      items {
        id
        caseNumber
        projectName
        description
        createdAt
        updatedAt
        status { id text }
        customer { id number name email address postalCode city }
        economy { currency { code } }
      }
      hasMorePages
      nextCursor
    }
  }
`;

const HOURS_QUERY = `
  query OrdrestyringMcpBillableHours($pagination: Pagination, $filters: HoursFilterInput) {
    result: hours(pagination: $pagination, filters: $filters) {
      items { startTime billableHours salesPrice case { id } }
      hasMorePages
      nextCursor
    }
  }
`;

const MATERIALS_QUERY = `
  query OrdrestyringMcpBillableMaterials($pagination: Pagination, $type: AddedBy!, $filters: CaseMaterialsFilterInput) {
    result: caseMaterials(pagination: $pagination, type: $type, filters: $filters) {
      items { materialDate createdAt total case { id } }
      hasMorePages
      nextCursor
    }
  }
`;

/** The work not yet invoiced on one case; a null sum when a row on it gives no value. */
interface Work {
  hours: number | null;
  hoursAmount: number | null;
  materialsAmount: number | null;
  last: number | null;
}

export async function readBillableCases(
  client: OrdrestyringClient,
  input: BillableCasesInput,
  now: Date = new Date(),
): Promise<BillableCasesAnswer> {
  const limit = input.limit ?? 20;
  const position = parseCursor(input.cursor ?? null);
  const filters: Record<string, unknown> = { hoursPending: true, invoiceSent: false };
  if (input.customerId) filters.customers = [input.customerId];
  if (input.statusId) filters.statuses = [input.statusId];

  // The batch: the cases from the cursor's place in Ordrestyring's list, newest change first, up to MAX_CASES. A
  // continuation within a batch reads the same batch again (nothing is kept between calls).
  const read = await walk<RawCase>(
    client,
    CASES_QUERY,
    { filters, orderBy: [{ field: 'updatedAt', direction: 'DESC' }] },
    position.batch,
    MAX_CASES,
    new Set(position.history),
    // A case listed in an earlier batch, or met again in this one, is the list come round: it is never listed twice.
    { of: entry => caseKey(idOf(entry?.id)), known: new KnownCases(position.listed) },
  );
  const cases = uniqueCases(read.items);

  // The work on them that is neither invoiced nor on a draft.
  const work = new Map<string, Work>();
  const ids = cases.map(entry => entry.caseId);
  let rows = 0;
  let workComplete = true;
  for (let start = 0; start < ids.length && workComplete; start += CASE_CHUNK) {
    const caseIds = ids.slice(start, start + CASE_CHUNK).map(Number);
    const hours = await walk<RawHour>(
      client,
      HOURS_QUERY,
      { filters: { caseIds, isInvoiced: false, isAddedToDraft: false } },
      null,
      MAX_WORK_ROWS - rows,
      new Set(),
    );
    rows += hours.items.length;
    workComplete &&= hours.complete;
    for (const hour of hours.items) {
      const entry = workOf(work, hour.case?.id);
      if (!entry) continue;
      entry.hours = add(entry.hours, numberOf(hour.billableHours));
      entry.hoursAmount = add(entry.hoursAmount, numberOf(hour.salesPrice));
      entry.last = latest(entry.last, numberOf(hour.startTime));
    }
    for (const type of BILLED_MATERIAL_TYPES) {
      if (!workComplete) break;
      const materials = await walk<RawMaterial>(
        client,
        MATERIALS_QUERY,
        { type, filters: { caseIds, isInvoiced: false, draft: false } },
        null,
        MAX_WORK_ROWS - rows,
        new Set(),
      );
      rows += materials.items.length;
      workComplete &&= materials.complete;
      for (const material of materials.items) {
        const entry = workOf(work, material.case?.id);
        if (!entry) continue;
        entry.materialsAmount = add(entry.materialsAmount, numberOf(material.total));
        entry.last = latest(entry.last, numberOf(material.materialDate) ?? numberOf(material.createdAt));
      }
    }
  }

  const asOf = danishDate(now);
  const listed: BillableCase[] = cases.map(entry => {
    // A case without any work not yet invoiced has 0 of everything: the lists were read in full.
    const found = work.get(entry.caseId) ?? { hours: 0, hoursAmount: 0, materialsAmount: 0, last: null };
    const lastActivityDate = found.last !== null ? danishDate(new Date(found.last * 1000)) : null;
    // Without the work read for every case, the amounts are left out rather than shown too low.
    const known = (value: number | null) => (workComplete && value !== null ? round2(value) : null);
    const billable =
      found.hoursAmount === null || found.materialsAmount === null ? null : found.hoursAmount + found.materialsAmount;
    return {
      ...entry,
      billableAmount: known(billable),
      hoursAmount: known(found.hoursAmount),
      materialsAmount: known(found.materialsAmount),
      hours: known(found.hours),
      lastActivityDate: workComplete ? lastActivityDate : null,
      daysSinceActivity: workComplete && lastActivityDate ? daysBetween(lastActivityDate, asOf) : null,
    };
  });
  listed.sort(
    (a, b) =>
      (b.billableAmount ?? -Infinity) - (a.billableAmount ?? -Infinity) ||
      (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') ||
      a.caseId.localeCompare(b.caseId),
  );

  const currencies = new Set(listed.map(entry => entry.currency));
  const currency = currencies.size === 1 ? [...currencies][0]! : null;
  // A sum of every case, or null when one of them is unknown.
  const total = (pick: (entry: BillableCase) => number | null): number | null => {
    if (!workComplete) return null;
    let sum = 0;
    for (const entry of listed) {
      const value = pick(entry);
      if (value === null) return null;
      sum += value;
    }
    return round2(sum);
  };
  // Amounts are summed only when every case has the same currency.
  const money = (pick: (entry: BillableCase) => number | null): number | null =>
    currency !== null || listed.length === 0 ? total(pick) : null;

  // The cases after the ones listed: first the rest of this batch, then the next batch from its start.
  const end = position.offset + limit;
  const nextCursor =
    end < listed.length
      ? makeCursor({ ...position, offset: end })
      : read.nextCursor !== null
        ? nextBatch(position, read)
        : null;

  return {
    currency,
    asOf,
    complete: read.complete && workComplete,
    nextCursor,
    totals: {
      caseCount: listed.length,
      billableAmount: money(entry => entry.billableAmount),
      hoursAmount: money(entry => entry.hoursAmount),
      materialsAmount: money(entry => entry.materialsAmount),
      hours: total(entry => entry.hours),
    },
    cases: listed.slice(position.offset, end),
    readiness: null,
  };
}

/** A null when either is unknown. */
function add(sum: number | null, value: number | null): number | null {
  return sum === null || value === null ? null : sum + value;
}

/**
 * Every page of a query from `cursor` on (from page 1 without one), until `maxRows` rows are read. complete is false
 * when rows were left unread: past maxRows (nextCursor then says where to go on), or when Ordrestyring says there
 * are more pages but gives no new cursor, or a cursor it gave before (in this call or, by `history`, in an earlier
 * one), to read them with (nextCursor is then null: there is no honest place to go on from). `used` holds the
 * fingerprints of the cursors read with. With `rows`, a row whose key is known (from an earlier call, or met
 * before in this one) is the list come round: the reading ends as incomplete, with only the rows not met before, and
 * `keys` holds the keys of the rows read. An answer without a page is an error, never an empty list.
 */
async function walk<T>(
  client: OrdrestyringClient,
  query: string,
  variables: Record<string, unknown>,
  cursor: string | null,
  maxRows: number,
  history: ReadonlySet<string>,
  rows?: { of: (item: T) => string | null; known: { has(key: string): boolean; add(key: string): void } },
): Promise<{ items: T[]; complete: boolean; nextCursor: string | null; used: string[]; keys: string[] }> {
  const items: T[] = [];
  const keys: string[] = [];
  const used: string[] = cursor === null ? [] : [fingerprint(cursor)];
  const seen = new Set<string>([...history, ...used]);
  for (;;) {
    const data = await client.graphql<{ result?: Page<T> | null }>({
      query,
      // Ordrestyring asks for a page or a cursor: page 1 to start, then the cursor it gave.
      variables: { ...variables, pagination: cursor === null ? { limit: PAGE_SIZE, page: 1 } : { limit: PAGE_SIZE, cursor } },
    });
    const page = data?.result;
    if (!page || typeof page !== 'object' || !Array.isArray(page.items)) {
      throw new Error('Ordrestyring answered without the list this tool reads.');
    }
    let cameRound = false;
    for (const item of page.items) {
      const key = rows?.of(item) ?? null;
      if (key !== null && rows) {
        if (rows.known.has(key)) {
          cameRound = true;
          continue;
        }
        rows.known.add(key);
        keys.push(key);
      }
      items.push(item);
    }
    if (cameRound) return { items, complete: false, nextCursor: null, used, keys };
    if (page.hasMorePages !== true) return { items, complete: true, nextCursor: null, used, keys };
    const next = typeof page.nextCursor === 'string' && page.nextCursor !== '' ? page.nextCursor : null;
    if (next === null || seen.has(fingerprint(next))) return { items, complete: false, nextCursor: null, used, keys };
    if (items.length >= maxRows) return { items, complete: false, nextCursor: next, used, keys };
    seen.add(fingerprint(next));
    used.push(fingerprint(next));
    cursor = next;
  }
}

/**
 * Where a call starts: a batch (Ordrestyring's cursor, or null for the first), a place in its ranked cases, the
 * fingerprints of the cursors the earlier batches were read with, and the keys of the cases they listed.
 */
interface Position {
  batch: string | null;
  offset: number;
  history: string[];
  listed: Listed;
}

/** The cases listed in earlier batches: runs of case numbers, and fingerprints of ids that are not numbers. */
interface Listed {
  runs: Array<[number, number]>;
  others: string[];
}

const CURSOR_PREFIX = 'bc1.';
/** A short fingerprint of a cursor or an id (the value itself is not carried). */
function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, 12);
}

/** The key a case is known by in a cursor: its number, or the fingerprint of an id that is not a number. */
function caseKey(id: string | null): string | null {
  if (id === null) return null;
  return /^\d{1,15}$/.test(id) ? String(Number(id)) : `f${fingerprint(id)}`;
}

/** The cursor to the next batch: it carries the cursors and cases so far, so nothing is listed twice. */
function nextBatch(position: Position, read: { nextCursor: string | null; used: string[]; keys: string[] }): string | null {
  if (read.nextCursor === null) return null;
  const listed = new KnownCases(position.listed);
  for (const key of read.keys) listed.add(key);
  return makeCursor({ batch: read.nextCursor, offset: 0, history: [...position.history, ...read.used], listed: listed.toListed() });
}

/**
 * The cases known from earlier batches, kept as runs of numbers (never expanded, so a long list stays small), with
 * the cases met in this call added on.
 */
class KnownCases {
  private readonly runs: Array<[number, number]>;
  private readonly added = new Set<string>();

  constructor(listed: Listed) {
    this.runs = listed.runs;
    for (const other of listed.others) this.added.add(other);
  }

  has(key: string): boolean {
    if (this.added.has(key)) return true;
    if (key.startsWith('f')) return false;
    const value = Number(key);
    let low = 0;
    let high = this.runs.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const [start, end] = this.runs[middle]!;
      if (value < start) high = middle - 1;
      else if (value > end) low = middle + 1;
      else return true;
    }
    return false;
  }

  add(key: string): void {
    this.added.add(key);
  }

  /** The runs and the added numbers merged into runs again. */
  toListed(): Listed {
    const numbers = [...this.added].filter(key => !key.startsWith('f')).map(Number).sort((a, b) => a - b);
    const merged: Array<[number, number]> = [];
    const all = [...this.runs, ...numbers.map(value => [value, value] as [number, number])].sort((a, b) => a[0] - b[0]);
    for (const [start, end] of all) {
      const last = merged[merged.length - 1];
      if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    return { runs: merged, others: [...this.added].filter(key => key.startsWith('f')) };
  }
}

/** Runs of case numbers as text: base36 gap from the last run's end, and `~` with the run's length less one. */
function packRuns(runs: Array<[number, number]>): string {
  let last = -1;
  return runs
    .map(([start, end]) => {
      const gap = (start - last).toString(36);
      last = end;
      return end > start ? `${gap}~${(end - start).toString(36)}` : gap;
    })
    .join('.');
}

function unpackRuns(text: string): Array<[number, number]> | null {
  if (text === '') return [];
  const runs: Array<[number, number]> = [];
  let last = -1;
  for (const run of text.split('.')) {
    const match = /^([0-9a-z]{1,11})(?:~([0-9a-z]{1,11}))?$/.exec(run);
    if (!match) return null;
    const start = last + parseInt(match[1]!, 36);
    const end = start + (match[2] === undefined ? 0 : parseInt(match[2], 36));
    if (start <= last || !Number.isSafeInteger(end)) return null;
    runs.push([start, end]);
    last = end;
  }
  return runs;
}

/** The cursor this tool gives: the position as base64url JSON, so it can be given back as it is. */
function makeCursor(position: Position): string {
  const { batch, offset, history, listed } = position;
  const json = JSON.stringify({ b: batch, o: offset, h: history, n: packRuns(listed.runs), x: listed.others });
  return CURSOR_PREFIX + Buffer.from(json, 'utf8').toString('base64url');
}

/**
 * The position in a cursor. One this tool gave is read as it is, and a broken one is an error, never a silent start
 * from the top. Any other cursor is taken as Ordrestyring's own (as the tool gave before 0.7.0): the list goes on
 * from it, and Ordrestyring answers a cursor it does not know with an error.
 */
function parseCursor(cursor: string | null): Position {
  if (cursor === null) return { batch: null, offset: 0, history: [], listed: { runs: [], others: [] } };
  if (!cursor.startsWith(CURSOR_PREFIX)) return { batch: cursor, offset: 0, history: [], listed: { runs: [], others: [] } };
  const invalid = () => new Error('The cursor is not one find_billable_cases gave. Leave it out to start from the top.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor.slice(CURSOR_PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  const { b, o, h, n, x } = (parsed ?? {}) as { b?: unknown; o?: unknown; h?: unknown; n?: unknown; x?: unknown };
  const batchOk = b === null || (typeof b === 'string' && b !== '');
  const fingerprints = (value: unknown, prefix: string) =>
    Array.isArray(value) && value.every(entry => typeof entry === 'string' && new RegExp(`^${prefix}[\\w-]{12}$`).test(entry));
  const runs = typeof n === 'string' ? unpackRuns(n) : null;
  if (!batchOk || !fingerprints(h, '') || !fingerprints(x, 'f') || runs === null) throw invalid();
  if (typeof o !== 'number' || !Number.isSafeInteger(o) || o < 0) throw invalid();
  return {
    batch: b as string | null,
    offset: o,
    history: h as string[],
    listed: { runs, others: x as string[] },
  };
}

function uniqueCases(raw: RawCase[]): Array<Omit<BillableCase, 'billableAmount' | 'hoursAmount' | 'materialsAmount' | 'hours' | 'lastActivityDate' | 'daysSinceActivity'>> {
  const seen = new Set<string>();
  const cases = [];
  for (const entry of raw) {
    const caseId = idOf(entry?.id);
    if (caseId === null || seen.has(caseId)) continue;
    seen.add(caseId);
    const customer = entry.customer ?? null;
    cases.push({
      caseId,
      caseNumber: textOf(entry.caseNumber),
      name: textOf(entry.projectName) ?? firstLine(entry.description),
      description: textOf(entry.description),
      status: textOf(entry.status?.text),
      statusId: idOf(entry.status?.id),
      customerId: idOf(customer?.id),
      customerNumber: textOf(customer?.number),
      customerName: textOf(customer?.name),
      customer: customer
        ? {
            id: idOf(customer.id),
            number: textOf(customer.number),
            name: textOf(customer.name),
            email: textOf(customer.email),
            address: textOf(customer.address),
            postalCode: textOf(customer.postalCode),
            city: textOf(customer.city),
          }
        : null,
      currency: currencyOf(entry.economy?.currency?.code),
      createdAt: dateOf(entry.createdAt),
      updatedAt: dateOf(entry.updatedAt),
    });
  }
  return cases;
}

function workOf(work: Map<string, Work>, id: unknown): Work | undefined {
  const caseId = idOf(id);
  if (caseId === null) return undefined;
  let entry = work.get(caseId);
  if (!entry) {
    entry = { hours: 0, hoursAmount: 0, materialsAmount: 0, last: null } as Work;
    work.set(caseId, entry);
  }
  return entry;
}

function idOf(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  return null;
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function firstLine(value: unknown): string | null {
  const text = textOf(value);
  if (text === null) return null;
  const line = text.split(/\r?\n/)[0]!.trim();
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

/** An ISO 4217 code, or null. */
function currencyOf(value: unknown): string | null {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return CURRENCIES.has(code) ? code : null;
}

/** A number from Ordrestyring's Float or Money (a number or a numeric string). */
function numberOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value.trim());
  return null;
}

function latest(current: number | null, next: number | null): number | null {
  if (next === null || next <= 0) return current;
  return current === null || next > current ? next : current;
}

function dateOf(unix: unknown): string | null {
  const seconds = numberOf(unix);
  return seconds === null || seconds <= 0 ? null : danishDate(new Date(seconds * 1000));
}

/**
 * Rounded half away from zero to two decimals on the decimal value: the sum is first cut to nine decimals, so the
 * binary error of adding up (10.07499…) does not decide the rounding, then rounded as text (10.075 becomes 10.08).
 */
export function round2(value: number): number {
  if (!Number.isFinite(value)) return value;
  const abs = Math.abs(Number(value.toFixed(9)));
  const rounded = Number(`${Math.round(Number(`${abs}e2`))}e-2`);
  return Number.isFinite(rounded) ? Math.sign(value) * rounded + 0 : Math.round(value * 100) / 100;
}

/** The date in Denmark, YYYY-MM-DD. */
export function danishDate(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Copenhagen',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function daysBetween(from: string, to: string): number {
  return Math.max(0, Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000));
}

/** The tool's description, shared by the MCP server and the gateway. */
export const FIND_BILLABLE_CASES_DESCRIPTION =
  'Find the cases ready for billing review (hours pending, no invoice sent), with the work on each that is neither invoiced nor on an invoice draft: billable hours and the sales value of hours and materials (also other expenses and allowances or charges), largest amount first, and when work was last registered. Reads up to 1,000 billable cases per call and lists `limit` of them; the totals cover the cases read. Give `nextCursor` as `cursor` to list the next ones, until it is null: every case comes once while the list does not change between the calls. `complete: false` means not everything could be read. `includeReadiness` adds invoice readiness for the first 10 listed.';

/*
 * The fixed form of find_billable_cases (outputSchema): amounts are numbers rounded to two decimals in the cases'
 * currency, dates YYYY-MM-DD in Denmark, ids strings, and a value Ordrestyring does not give is null. Checked against
 * the answers in test/output-schema.test.ts, over the gateway and over an MCP client.
 */
const outputDate = { type: 'string', pattern: String.raw`^\d{4}-\d{2}-\d{2}$` };
const nullDate = { type: ['string', 'null'], pattern: String.raw`^\d{4}-\d{2}-\d{2}$` };
const nullText = { type: ['string', 'null'] };
const nullAmount = {
  type: ['number', 'null'],
  description: 'Rounded to two decimals. Null when not all work on the cases could be read, or a line gives no value.',
};
const nullCurrency = { type: ['string', 'null'], pattern: '^[A-Z]{3}$' };

/** The fixed form of find_billable_cases (MCP outputSchema), on the MCP server and in the gateway alike. */
export const BILLABLE_CASES_OUTPUT = {
  type: 'object',
  properties: {
    currency: { ...nullCurrency, description: 'The currency of every case listed (ISO 4217); null when they differ or none is given.' },
    asOf: { ...outputDate, description: "Today's date in Denmark." },
    complete: {
      type: 'boolean',
      description: 'False when not every billable case, or not all work on the cases read, could be read in this call: more than 1,000 cases (nextCursor goes on to them), or Ordrestyring gave no way on to the rest of a list. The totals cover the cases read.',
    },
    nextCursor: {
      ...nullText,
      description:
        'Give it as cursor to list the next cases: first the rest of the cases read (largest amount first), then the next 1,000 billable cases. Every case comes once while the list does not change between the calls. Null when there are no more to list.',
    },
    totals: {
      type: 'object',
      properties: {
        caseCount: { type: 'integer', minimum: 0, description: 'Billable cases read in this call (up to 1,000), also those not listed in cases[].' },
        billableAmount: { ...nullAmount, description: 'Sales value of the hours and materials not invoiced and not on a draft. Null when the cases are in different currencies, not all work could be read, or a line gives no amount.' },
        hoursAmount: nullAmount,
        materialsAmount: nullAmount,
        hours: { ...nullAmount, description: 'Billable hours not invoiced and not on a draft.' },
      },
      required: ['caseCount', 'billableAmount', 'hoursAmount', 'materialsAmount', 'hours'],
      additionalProperties: false,
    },
    cases: {
      type: 'array',
      description: 'Largest billable amount first, at most limit cases, from the place the cursor gives.',
      items: {
        type: 'object',
        properties: {
          caseId: { type: 'string' },
          caseNumber: nullText,
          name: { ...nullText, description: "The case's title: the project name, or the first line of the description." },
          description: nullText,
          status: nullText,
          statusId: nullText,
          customerId: nullText,
          customerNumber: nullText,
          customerName: nullText,
          customer: {
            type: ['object', 'null'],
            properties: {
              id: nullText,
              number: nullText,
              name: nullText,
              email: nullText,
              address: nullText,
              postalCode: nullText,
              city: nullText,
            },
            required: ['id', 'number', 'name', 'email', 'address', 'postalCode', 'city'],
            additionalProperties: false,
          },
          currency: nullCurrency,
          billableAmount: nullAmount,
          hoursAmount: nullAmount,
          materialsAmount: nullAmount,
          hours: nullAmount,
          lastActivityDate: { ...nullDate, description: 'The latest hour or material not yet invoiced.' },
          daysSinceActivity: { type: ['integer', 'null'], minimum: 0 },
          createdAt: nullDate,
          updatedAt: nullDate,
        },
        required: [
          'caseId', 'caseNumber', 'name', 'description', 'status', 'statusId', 'customerId', 'customerNumber',
          'customerName', 'customer', 'currency', 'billableAmount', 'hoursAmount', 'materialsAmount', 'hours',
          'lastActivityDate', 'daysSinceActivity', 'createdAt', 'updatedAt',
        ],
        additionalProperties: false,
      },
    },
    readiness: {
      type: ['array', 'null'],
      description: 'With includeReadiness: invoice readiness of the first cases listed (at most 10); otherwise null.',
      items: {
        type: 'object',
        properties: { caseId: { type: 'string' }, readiness: { type: 'object' } },
        required: ['caseId', 'readiness'],
        additionalProperties: false,
      },
    },
  },
  required: ['currency', 'asOf', 'complete', 'nextCursor', 'totals', 'cases', 'readiness'],
  additionalProperties: false,
};
