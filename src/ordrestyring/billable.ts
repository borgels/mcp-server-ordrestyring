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
/** At most this many cases are read in one call; past it the answer says complete: false and gives nextCursor. */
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
  const filters: Record<string, unknown> = { hoursPending: true, invoiceSent: false };
  if (input.customerId) filters.customers = [input.customerId];
  if (input.statusId) filters.statuses = [input.statusId];

  // The cases, newest change first, up to MAX_CASES.
  const read = await walk<RawCase>(
    client,
    CASES_QUERY,
    { filters, orderBy: [{ field: 'updatedAt', direction: 'DESC' }] },
    input.cursor ?? null,
    MAX_CASES,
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
      (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''),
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

  return {
    currency,
    asOf,
    complete: read.complete && workComplete,
    nextCursor: read.nextCursor,
    totals: {
      caseCount: listed.length,
      billableAmount: money(entry => entry.billableAmount),
      hoursAmount: money(entry => entry.hoursAmount),
      materialsAmount: money(entry => entry.materialsAmount),
      hours: total(entry => entry.hours),
    },
    cases: listed.slice(0, limit),
    readiness: null,
  };
}

/** A null when either is unknown. */
function add(sum: number | null, value: number | null): number | null {
  return sum === null || value === null ? null : sum + value;
}

/**
 * Every page of a query from `cursor` on, until `maxRows` rows are read. complete is false when rows were left
 * unread: past maxRows (nextCursor then says where to go on), or when Ordrestyring says there are more pages but
 * gives no new cursor to read them with. An answer without a page is an error, never an empty list.
 */
async function walk<T>(
  client: OrdrestyringClient,
  query: string,
  variables: Record<string, unknown>,
  cursor: string | null,
  maxRows: number,
): Promise<{ items: T[]; complete: boolean; nextCursor: string | null }> {
  const items: T[] = [];
  const seen = new Set<string>(cursor === null ? [] : [cursor]);
  for (;;) {
    const data = await client.graphql<{ result?: Page<T> | null }>({
      query,
      variables: { ...variables, pagination: { limit: PAGE_SIZE, cursor } },
    });
    const page = data?.result;
    if (!page || typeof page !== 'object' || !Array.isArray(page.items)) {
      throw new Error('Ordrestyring answered without the list this tool reads.');
    }
    items.push(...page.items);
    if (page.hasMorePages !== true) return { items, complete: true, nextCursor: null };
    const next = typeof page.nextCursor === 'string' && page.nextCursor !== '' ? page.nextCursor : null;
    if (next === null || seen.has(next)) return { items, complete: false, nextCursor: null };
    if (items.length >= maxRows) return { items, complete: false, nextCursor: next };
    seen.add(next);
    cursor = next;
  }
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
  'Find the cases ready for billing review (hours pending, no invoice sent), with the work on each that is neither invoiced nor on an invoice draft: billable hours and the sales value of hours and materials, largest amount first, and when work was last registered. Reads up to 1,000 billable cases per call and lists the largest `limit` of them; the totals cover every case read, and `nextCursor`, given as `cursor`, sums the cases after them. `includeReadiness` adds invoice readiness for the first 10.';
