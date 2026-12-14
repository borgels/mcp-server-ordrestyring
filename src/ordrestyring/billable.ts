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
/** Material line types that are billed as work on the case. */
const BILLED_MATERIAL_TYPES = ['MATERIAL', 'OTHER_EXPENSE'] as const;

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

interface Work {
  hours: number;
  hoursAmount: number;
  materialsAmount: number;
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
  const raw: RawCase[] = [];
  let cursor: string | null = input.cursor ?? null;
  let nextCursor: string | null = null;
  for (;;) {
    const page: Page<RawCase> = await readPage<RawCase>(client, CASES_QUERY, {
      pagination: { limit: PAGE_SIZE, cursor },
      filters,
      orderBy: [{ field: 'updatedAt', direction: 'DESC' }],
    });
    raw.push(...(page.items ?? []));
    const more = page.hasMorePages === true && typeof page.nextCursor === 'string' && page.nextCursor !== '';
    if (!more) break;
    if (raw.length >= MAX_CASES) {
      nextCursor = page.nextCursor as string;
      break;
    }
    cursor = page.nextCursor as string;
  }
  const cases = uniqueCases(raw);

  // The work on them that is neither invoiced nor on a draft.
  const work = new Map<string, Work>();
  const ids = cases.map(entry => entry.caseId);
  let rows = 0;
  let workComplete = true;
  const budget = () => MAX_WORK_ROWS - rows;
  for (let start = 0; start < ids.length && workComplete; start += CASE_CHUNK) {
    const caseIds = ids.slice(start, start + CASE_CHUNK).map(Number);
    const hours = await readAll<RawHour>(
      client,
      HOURS_QUERY,
      { filters: { caseIds, isInvoiced: false, isAddedToDraft: false } },
      budget(),
    );
    rows += hours.items.length;
    workComplete &&= hours.complete;
    for (const hour of hours.items) {
      const entry = workOf(work, hour.case?.id);
      if (!entry) continue;
      entry.hours += numberOf(hour.billableHours) ?? 0;
      entry.hoursAmount += numberOf(hour.salesPrice) ?? 0;
      entry.last = latest(entry.last, numberOf(hour.startTime));
    }
    for (const type of BILLED_MATERIAL_TYPES) {
      if (!workComplete) break;
      const materials = await readAll<RawMaterial>(
        client,
        MATERIALS_QUERY,
        { type, filters: { caseIds, isInvoiced: false, draft: false } },
        budget(),
      );
      rows += materials.items.length;
      workComplete &&= materials.complete;
      for (const material of materials.items) {
        const entry = workOf(work, material.case?.id);
        if (!entry) continue;
        entry.materialsAmount += numberOf(material.total) ?? 0;
        entry.last = latest(entry.last, numberOf(material.materialDate) ?? numberOf(material.createdAt));
      }
    }
  }

  const asOf = danishDate(now);
  const listed: BillableCase[] = cases.map(entry => {
    const found = work.get(entry.caseId);
    const lastActivityDate = found?.last != null ? danishDate(new Date(found.last * 1000)) : null;
    return {
      ...entry,
      // Without the work read for every case, a case's amounts are left out rather than shown too low.
      billableAmount: workComplete ? round2((found?.hoursAmount ?? 0) + (found?.materialsAmount ?? 0)) : null,
      hoursAmount: workComplete ? round2(found?.hoursAmount ?? 0) : null,
      materialsAmount: workComplete ? round2(found?.materialsAmount ?? 0) : null,
      hours: workComplete ? round2(found?.hours ?? 0) : null,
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
  // One sum only when every case is in the same currency.
  const sum = (pick: (entry: BillableCase) => number | null): number | null =>
    workComplete && (currency !== null || listed.length === 0)
      ? round2(listed.reduce((total, entry) => total + (pick(entry) ?? 0), 0))
      : null;

  return {
    currency,
    asOf,
    complete: nextCursor === null && workComplete,
    nextCursor,
    totals: {
      caseCount: listed.length,
      billableAmount: sum(entry => entry.billableAmount),
      hoursAmount: sum(entry => entry.hoursAmount),
      materialsAmount: sum(entry => entry.materialsAmount),
      hours: workComplete ? round2(listed.reduce((total, entry) => total + (entry.hours ?? 0), 0)) : null,
    },
    cases: listed.slice(0, limit),
    readiness: null,
  };
}

async function readPage<T>(client: OrdrestyringClient, query: string, variables: Record<string, unknown>): Promise<Page<T>> {
  const data = await client.graphql<{ result?: Page<T> | null }>({ query, variables });
  return data.result ?? {};
}

/** Every page of a query, up to `budget` rows; complete is false when rows were left unread. */
async function readAll<T>(
  client: OrdrestyringClient,
  query: string,
  variables: Record<string, unknown>,
  budget: number,
): Promise<{ items: T[]; complete: boolean }> {
  const items: T[] = [];
  let cursor: string | null = null;
  for (;;) {
    const page: Page<T> = await readPage<T>(client, query, { ...variables, pagination: { limit: PAGE_SIZE, cursor } });
    items.push(...(page.items ?? []));
    const more = page.hasMorePages === true && typeof page.nextCursor === 'string' && page.nextCursor !== '';
    if (!more) return { items, complete: true };
    if (items.length >= budget) return { items, complete: false };
    cursor = page.nextCursor as string;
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
    entry = { hours: 0, hoursAmount: 0, materialsAmount: 0, last: null };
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

function currencyOf(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Z]{3}$/.test(value.trim()) ? value.trim() : null;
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

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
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
  'Find the cases ready for billing review (hours pending, no invoice sent), with the work on each that is neither invoiced nor on an invoice draft: billable hours and the sales value of hours and materials, largest amount first, and when work was last registered. `limit` cases are listed; the totals cover every case read. `includeReadiness` adds invoice readiness for the first 10.';
