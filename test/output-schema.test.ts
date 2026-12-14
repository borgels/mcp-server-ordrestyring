// Answers in a fixed form (outputSchema): find_billable_cases declares the form, and every answer it gives fits it.
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createOrdrestyringGateway,
  ordrestyringGatewayTools,
  ordrestyringToolCatalog,
  type GatewayJsonObject,
  type GatewayToolResult,
} from '../src/gateway.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { round2 } from '../src/ordrestyring/billable.js';
import { OrdrestyringClient } from '../src/ordrestyring/client.js';
import { createServer } from '../src/server.js';
import { mockSchema } from './schema-fixture.js';

const TOKEN = 'tenant-a-token-0123456789abcdef';
const BASE = 'https://example.test';

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('ORDRESTYRING_ENABLE_WRITES', '');
  vi.stubEnv('ORDRESTYRING_AUDIT_LOG', '');
  vi.stubEnv('ORDRESTYRING_POLICY_PATH', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function form(): GatewayJsonObject {
  const schema = ordrestyringGatewayTools.find(tool => tool.name === 'find_billable_cases')?.outputSchema;
  if (!schema) throw new Error('find_billable_cases has no outputSchema');
  return schema;
}

function expectFits(data: unknown): void {
  const result = new AjvJsonSchemaValidator().getValidator(form() as never)(data);
  expect(result.valid, result.errorMessage).toBe(true);
}

/** Unix seconds at noon UTC on a date. */
const at = (date: string) => Date.parse(`${date}T12:00:00Z`) / 1000;

interface World {
  cases: Array<Record<string, unknown>>;
  hours: Array<Record<string, unknown>>;
  materials: Record<string, Array<Record<string, unknown>>>;
}

function world(): World {
  const customer = (id: number, name: string) => ({
    id,
    number: String(1000 + id),
    name,
    email: `${name.toLowerCase().replace(/\W+/g, '')}@example.com`,
    address: 'Skovvej 1',
    postalCode: '8000',
    city: 'Aarhus',
  });
  return {
    cases: [
      {
        id: 11,
        caseNumber: '2401',
        projectName: null,
        description: 'Nyt tag på carport\nAftalt med kunden',
        createdAt: at('2026-10-01'),
        updatedAt: at('2026-12-10'),
        status: { id: 3, text: 'Afsluttet' },
        customer: customer(5, 'Havnehuse A/S'),
        economy: { currency: { code: 'DKK' } },
      },
      {
        id: 12,
        caseNumber: '2402',
        projectName: 'Skolen, etape 2',
        description: 'Ventilation',
        createdAt: at('2026-09-15'),
        updatedAt: at('2026-12-01'),
        status: { id: 2, text: 'I gang' },
        customer: customer(6, 'Byens Skole'),
        economy: { currency: { code: 'DKK' } },
      },
      {
        id: 13,
        caseNumber: null,
        projectName: null,
        description: null,
        createdAt: null,
        updatedAt: null,
        status: null,
        customer: null,
        economy: null,
      },
    ],
    hours: [
      { startTime: at('2026-12-08'), billableHours: 7.5, salesPrice: 4125, case: { id: 11 } },
      { startTime: at('2026-12-09'), billableHours: 3.333, salesPrice: '1833.15', case: { id: 11 } },
      { startTime: at('2026-11-20'), billableHours: 2, salesPrice: 1100, case: { id: 12 } },
    ],
    materials: {
      MATERIAL: [
        { materialDate: at('2026-12-11'), createdAt: at('2026-12-11'), total: 2400.5, case: { id: 11 } },
        { materialDate: null, createdAt: at('2026-11-25'), total: '12400.00', case: { id: 12 } },
      ],
      OTHER_EXPENSE: [{ materialDate: at('2026-11-02'), createdAt: at('2026-11-02'), total: 350, case: { id: 12 } }],
    },
  };
}

interface Sent {
  operationName: string;
  query: string;
  variables: Record<string, any>;
}

function upstream(data: World, pageSize = 200, override?: (operationName: string, cursor: string | null | undefined) => unknown) {
  const sent: Sent[] = [];
  const page = (rows: unknown[], cursor: string | null | undefined) => {
    const start = cursor ? Number(cursor) : 0;
    const items = rows.slice(start, start + pageSize);
    const more = start + pageSize < rows.length;
    return { items, hasMorePages: more, nextCursor: more ? String(start + pageSize) : null };
  };
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string; variables?: Record<string, any> };
    const query = body.query ?? '';
    const operationName = /query\s+(\w+)/.exec(query)?.[1] ?? '';
    const variables = body.variables ?? {};
    sent.push({ operationName, query, variables });
    const cursor = variables.pagination?.cursor as string | null | undefined;
    let result: unknown;
    const replaced = override?.(operationName, cursor);
    if (replaced !== undefined) {
      return json({ data: { result: replaced } });
    }
    if (query.includes('__schema')) {
      return json({ data: { __schema: mockSchema() } });
    } else if (operationName === 'OrdrestyringMcpBillableCases') {
      result = page(data.cases, cursor);
    } else if (operationName === 'OrdrestyringMcpBillableHours') {
      const ids = new Set(variables.filters.caseIds as number[]);
      result = page(data.hours.filter(row => ids.has((row.case as { id: number }).id)), cursor);
    } else if (operationName === 'OrdrestyringMcpBillableMaterials') {
      const ids = new Set(variables.filters.caseIds as number[]);
      const rows = data.materials[variables.type as string] ?? [];
      result = page(rows.filter(row => ids.has((row.case as { id: number }).id)), cursor);
    } else {
      result = { id: 1 };
    }
    return json({ data: { result } });
  });
  return { fetchImpl, sent };
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function gateway(fetchImpl: typeof fetch) {
  return createOrdrestyringGateway({ apiToken: TOKEN, baseUrl: BASE, fetchImpl, policy: {} });
}

const text = (result: GatewayToolResult) => result.content.map(entry => entry.text).join('\n');
const data = (result: GatewayToolResult) => result.structuredContent as Record<string, any>;

describe('the declared form', () => {
  it('is on find_billable_cases only, object-rooted, in the definitions and the catalog alike', () => {
    expect(ordrestyringGatewayTools.filter(tool => tool.outputSchema).map(tool => tool.name)).toEqual([
      'find_billable_cases',
    ]);
    expect(form().type).toBe('object');
    expect(ordrestyringToolCatalog.find(entry => entry.name === 'find_billable_cases')?.outputSchema).toEqual(form());
  });

  it('keeps the input of find_billable_cases as it was', () => {
    const input = ordrestyringGatewayTools.find(tool => tool.name === 'find_billable_cases')!.inputSchema;
    expect(Object.keys(input.properties as object).sort()).toEqual(
      ['cursor', 'customerId', 'includeReadiness', 'limit', 'statusId'].sort(),
    );
    expect(input.required ?? []).toEqual([]);
  });
});

describe('find_billable_cases', () => {
  it('sums the work not invoiced per case, largest amount first, in the form', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T09:00:00Z'));
    const api = upstream(world());
    const result = await gateway(api.fetchImpl).callTool('find_billable_cases', {});
    expect(result.isError, text(result)).toBeUndefined();
    const answer = data(result);
    expectFits(answer);
    expect(answer.currency).toBeNull(); // the third case gives no currency
    expect(answer.asOf).toBe('2026-12-14');
    expect(answer.complete).toBe(true);
    expect(answer.nextCursor).toBeNull();
    expect(answer.readiness).toBeNull();
    expect(answer.totals).toEqual({ caseCount: 3, billableAmount: null, hoursAmount: null, materialsAmount: null, hours: 12.83 });
    expect(answer.cases.map((entry: { caseId: string }) => entry.caseId)).toEqual(['12', '11', '13']);
    expect(answer.cases[0]).toEqual({
      caseId: '12',
      caseNumber: '2402',
      name: 'Skolen, etape 2',
      description: 'Ventilation',
      status: 'I gang',
      statusId: '2',
      customerId: '6',
      customerNumber: '1006',
      customerName: 'Byens Skole',
      customer: {
        id: '6',
        number: '1006',
        name: 'Byens Skole',
        email: 'byensskole@example.com',
        address: 'Skovvej 1',
        postalCode: '8000',
        city: 'Aarhus',
      },
      currency: 'DKK',
      billableAmount: 13850,
      hoursAmount: 1100,
      materialsAmount: 12750,
      hours: 2,
      lastActivityDate: '2026-11-25',
      daysSinceActivity: 19,
      createdAt: '2026-09-15',
      updatedAt: '2026-12-01',
    });
    expect(answer.cases[1]).toMatchObject({
      name: 'Nyt tag på carport',
      billableAmount: 8358.65,
      hoursAmount: 5958.15,
      materialsAmount: 2400.5,
      hours: 10.83,
      lastActivityDate: '2026-12-11',
      daysSinceActivity: 3,
    });
    expect(answer.cases[2]).toMatchObject({
      caseNumber: null,
      name: null,
      customer: null,
      customerName: null,
      currency: null,
      billableAmount: 0,
      hours: 0,
      lastActivityDate: null,
      daysSinceActivity: null,
    });
    // The text holds the same data.
    expect(JSON.parse(text(result))).toEqual(answer);

    // Only billable cases, never invoiced or drafted work, and only reads.
    const cases = api.sent.find(call => call.operationName === 'OrdrestyringMcpBillableCases')!;
    expect(cases.variables.filters).toEqual({ hoursPending: true, invoiceSent: false });
    for (const call of api.sent.filter(entry => entry.operationName === 'OrdrestyringMcpBillableHours')) {
      expect(call.variables.filters).toMatchObject({ isInvoiced: false, isAddedToDraft: false });
    }
    const materialTypes = api.sent
      .filter(entry => entry.operationName === 'OrdrestyringMcpBillableMaterials')
      .map(call => {
        expect(call.variables.filters).toMatchObject({ isInvoiced: false, draft: false });
        return call.variables.type;
      });
    expect(materialTypes).toEqual(['MATERIAL', 'OTHER_EXPENSE', 'ALLOWANCE_CHARGE']);
    // Ordrestyring asks for a page or a cursor: page 1 to start, never more than 200 rows.
    for (const call of api.sent) expect(call.variables.pagination).toEqual({ limit: 200, page: 1 });

    // The GraphQL documents: the lists and fields this tool relies on, with the filters as variables.
    expect(cases.query).toMatch(/cases\(pagination: \$pagination, filters: \$filters, orderBy: \$orderBy\)/);
    expect(cases.query).toMatch(/hasMorePages\s+nextCursor/);
    expect(cases.variables.orderBy).toEqual([{ field: 'updatedAt', direction: 'DESC' }]);
    const hours = api.sent.find(call => call.operationName === 'OrdrestyringMcpBillableHours')!;
    expect(hours.query).toMatch(/hours\(pagination: \$pagination, filters: \$filters\)/);
    expect(hours.query).toMatch(/items \{ startTime billableHours salesPrice case \{ id \} \}/);
    expect(hours.variables.filters.caseIds.sort()).toEqual([11, 12, 13]);
    const materials = api.sent.find(call => call.operationName === 'OrdrestyringMcpBillableMaterials')!;
    expect(materials.query).toMatch(/caseMaterials\(pagination: \$pagination, type: \$type, filters: \$filters\)/);
    expect(materials.query).toMatch(/items \{ materialDate createdAt total case \{ id \} \}/);
  });

  it('gives one currency and the summed amounts when every case has the same currency', async () => {
    const one = world();
    one.cases = one.cases.slice(0, 2);
    const answer = data(await gateway(upstream(one).fetchImpl).callTool('find_billable_cases', { limit: 1 }));
    expectFits(answer);
    expect(answer.currency).toBe('DKK');
    expect(answer.totals).toEqual({
      caseCount: 2,
      billableAmount: 22208.65,
      hoursAmount: 7058.15,
      materialsAmount: 15150.5,
      hours: 12.83,
    });
    expect(answer.cases).toHaveLength(1);
    expect(answer.cases[0].caseId).toBe('12');
  });

  it('passes customer and status on as filters', async () => {
    const api = upstream(world());
    const answer = data(await gateway(api.fetchImpl).callTool('find_billable_cases', { customerId: 5, statusId: 3 }));
    expectFits(answer);
    const cases = api.sent.find(call => call.operationName === 'OrdrestyringMcpBillableCases')!;
    expect(cases.variables.filters).toEqual({ hoursPending: true, invoiceSent: false, customers: [5], statuses: [3] });
  });

  it('reads every page, and nextCursor lists every case exactly once, past 1,000 too, without anything kept', async () => {
    const many = world();
    // 1,100 cases, each with its own amount, so the ranking differs from Ordrestyring's order.
    many.cases = Array.from({ length: 1100 }, (_, index) => ({ ...many.cases[0], id: 100 + index }));
    many.hours = many.cases.map((entry, index) => ({
      startTime: at('2026-12-01'),
      billableHours: 1,
      salesPrice: (index * 37) % 1100,
      case: { id: entry.id },
    }));
    many.materials = {};
    const api = upstream(many);
    const first = data(await gateway(api.fetchImpl).callTool('find_billable_cases', { limit: 300 }));
    expectFits(first);
    expect(first.complete).toBe(false);
    expect(first.totals.caseCount).toBe(1000);
    expect(first.cases).toHaveLength(300);
    expect(typeof first.nextCursor).toBe('string');
    // The work is read in chunks of 100 cases.
    expect(api.sent.filter(call => call.operationName === 'OrdrestyringMcpBillableHours')).toHaveLength(10);

    // Each call is a new gateway: nothing is kept between the calls, the cursor alone says where to go on.
    const seen: number[] = [];
    const amounts: number[] = [];
    let answer = first;
    let calls = 1;
    for (;;) {
      for (const entry of answer.cases) {
        seen.push(Number(entry.caseId));
        amounts.push(entry.billableAmount);
      }
      if (answer.nextCursor === null) break;
      answer = data(await gateway(upstream(many).fetchImpl).callTool('find_billable_cases', { cursor: answer.nextCursor, limit: 300 }));
      expectFits(answer);
      calls += 1;
      expect(calls).toBeLessThan(10);
    }
    expect(seen).toHaveLength(1100);
    expect(new Set(seen).size).toBe(1100);
    expect([...seen].sort((a, b) => a - b)).toEqual(Array.from({ length: 1100 }, (_, index) => 100 + index));
    // Largest first within each 1,000: the first 1,000 listed are ranked by amount.
    const firstBatch = amounts.slice(0, 1000);
    expect(firstBatch).toEqual([...firstBatch].sort((a, b) => b - a));
    // The last call reads the last 100 cases from Ordrestyring's own cursor, and is complete.
    expect(answer.complete).toBe(true);
    expect(answer.totals.caseCount).toBe(100);
  });

  it('turns down a cursor it did not give, rather than start from the top', async () => {
    const own = (value: unknown) => `bc1.${Buffer.from(JSON.stringify(value)).toString('base64url')}`;
    for (const cursor of ['bc1.not-json', own({ b: null, o: -1, h: [], n: '', x: [] }), own({ b: null, o: 0 }), own({ b: null, o: 0, h: ['x'], n: '', x: [] }), own({ b: null, o: 0, h: [], n: '5.!', x: [] })]) {
      const result = await gateway(upstream(world()).fetchImpl).callTool('find_billable_cases', { cursor });
      expect(result.isError, cursor).toBe(true);
      expect(text(result)).toMatch(/cursor/);
    }
  });

  it('takes a cursor from Ordrestyring itself, as the tool gave before, and goes on from it', async () => {
    const many = world();
    many.cases = Array.from({ length: 300 }, (_, index) => ({ ...many.cases[0], id: 100 + index }));
    many.hours = [];
    many.materials = {};
    const api = upstream(many);
    const answer = data(await gateway(api.fetchImpl).callTool('find_billable_cases', { cursor: '200', limit: 500 }));
    expectFits(answer);
    expect(answer.totals.caseCount).toBe(100);
    expect(api.sent.find(call => call.operationName === 'OrdrestyringMcpBillableCases')!.variables.pagination).toEqual({ limit: 200, cursor: '200' });
  });

  it('stops, without a case twice, when Ordrestyring\'s list comes round again in a later batch', async () => {
    const round = world();
    round.cases = Array.from({ length: 2000 }, (_, index) => ({ ...round.cases[0], id: 100 + index }));
    round.hours = [];
    round.materials = {};
    // Pages of 200 whose cursors go round: after the last page, '0' gives the first page again, then '200', ...
    const cycling = () =>
      upstream(round, 200, (name, cursor) => {
        if (name !== 'OrdrestyringMcpBillableCases') return undefined;
        const start = cursor ? Number(cursor) : 0;
        return { items: round.cases.slice(start, start + 200), hasMorePages: true, nextCursor: String((start + 200) % 2000) };
      });
    const seen: string[] = [];
    let cursor: string | null = null;
    let last: Record<string, any> = {};
    for (let call = 0; call < 10; call += 1) {
      last = data(await gateway(cycling().fetchImpl).callTool('find_billable_cases', { cursor, limit: 500 }));
      expectFits(last);
      seen.push(...last.cases.map((entry: { caseId: string }) => entry.caseId));
      cursor = last.nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(last.complete).toBe(false);
    expect(seen).toHaveLength(2000);
    expect(new Set(seen).size).toBe(2000);
  });

  it('never lists a case twice when the list comes round with shifted pages', async () => {
    const round = world();
    round.cases = Array.from({ length: 1100 }, (_, index) => ({ ...round.cases[0], id: 100 + index }));
    round.hours = [];
    round.materials = {};
    // Pages of 200 that wrap round the 1,100 cases, so no page or cursor is ever the same twice before it is too late.
    const shifted = () =>
      upstream(round, 200, (name, cursor) => {
        if (name !== 'OrdrestyringMcpBillableCases') return undefined;
        const start = cursor ? Number(cursor) : 0;
        const items = Array.from({ length: 200 }, (_, index) => round.cases[(start + index) % 1100]);
        return { items, hasMorePages: true, nextCursor: String((start + 200) % 1100) };
      });
    const seen: string[] = [];
    let cursor: string | null = null;
    let last: Record<string, any> = {};
    for (let call = 0; call < 12; call += 1) {
      last = data(await gateway(shifted().fetchImpl).callTool('find_billable_cases', { cursor, limit: 500 }));
      expectFits(last);
      seen.push(...last.cases.map((entry: { caseId: string }) => entry.caseId));
      cursor = last.nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(last.complete).toBe(false);
    expect(seen).toHaveLength(1100);
    expect(new Set(seen).size).toBe(1100);
  });

  it('goes on past 50,000 cases with ids far apart, every case once', async () => {
    const huge = world();
    huge.cases = Array.from({ length: 51_001 }, (_, index) => ({ ...huge.cases[0], id: 100 + index * 3 }));
    huge.hours = [];
    huge.materials = {};
    let cursor: string | null = null;
    let count = 0;
    const ids = new Set<string>();
    let last: Record<string, any> = {};
    for (let call = 0; call < 120; call += 1) {
      last = data(await gateway(upstream(huge).fetchImpl).callTool('find_billable_cases', { cursor, limit: 500 }));
      for (const entry of last.cases) ids.add(entry.caseId);
      count += last.cases.length;
      cursor = last.nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(last.complete).toBe(true);
    expect(count).toBe(51_001);
    expect(ids.size).toBe(51_001);
  }, 120_000);

  it('keeps the cursor short: the cases of earlier batches as runs of numbers', async () => {
    const many = world();
    many.cases = Array.from({ length: 1500 }, (_, index) => ({ ...many.cases[0], id: 100 + index }));
    many.hours = [];
    many.materials = {};
    const first = data(await gateway(upstream(many).fetchImpl).callTool('find_billable_cases', { limit: 500 }));
    const second = data(await gateway(upstream(many).fetchImpl).callTool('find_billable_cases', { cursor: first.nextCursor, limit: 500 }));
    const third = data(await gateway(upstream(many).fetchImpl).callTool('find_billable_cases', { cursor: second.nextCursor, limit: 500 }));
    // The cursor to the second batch carries the 1,000 cases of the first as one run.
    expect(second.nextCursor.length).toBeLessThan(300);
    expect(third.cases).toHaveLength(500);
    expect(third.nextCursor).toBeNull();
    expect(third.complete).toBe(true);
  });

  it('goes on from Ordrestyring\'s cursor, not page 1, after the first 1,000', async () => {
    const many = world();
    many.cases = Array.from({ length: 1001 }, (_, index) => ({ ...many.cases[0], id: 100 + index }));
    many.hours = [];
    many.materials = {};
    const first = data(await gateway(upstream(many).fetchImpl).callTool('find_billable_cases', { limit: 500 }));
    const second = data(await gateway(upstream(many).fetchImpl).callTool('find_billable_cases', { cursor: first.nextCursor, limit: 500 }));
    const api = upstream(many);
    const third = data(await gateway(api.fetchImpl).callTool('find_billable_cases', { cursor: second.nextCursor, limit: 500 }));
    expect(third.cases.map((entry: { caseId: string }) => entry.caseId)).toEqual(['1100']);
    expect(third.nextCursor).toBeNull();
    const pages = api.sent.filter(call => call.operationName === 'OrdrestyringMcpBillableCases');
    expect(pages.map(call => call.variables.pagination)).toEqual([{ limit: 200, cursor: '1000' }]);
  });

  it('leaves the amounts out, not too low, when not all work could be read', async () => {
    const busy = world();
    busy.hours = Array.from({ length: 20_200 }, () => ({ startTime: at('2026-12-01'), billableHours: 1, salesPrice: 500, case: { id: 11 } }));
    const answer = data(await gateway(upstream(busy).fetchImpl).callTool('find_billable_cases', {}));
    expectFits(answer);
    expect(answer.complete).toBe(false);
    expect(answer.nextCursor).toBeNull();
    expect(answer.totals).toMatchObject({ caseCount: 3, billableAmount: null, hours: null });
    expect(answer.cases.every((entry: { billableAmount: unknown }) => entry.billableAmount === null)).toBe(true);
  });

  it('says complete: false, never true, when Ordrestyring says there are more pages but gives no new cursor', async () => {
    const noCursor = upstream(world(), 200, name =>
      name === 'OrdrestyringMcpBillableCases' ? { items: world().cases.slice(0, 1), hasMorePages: true, nextCursor: null } : undefined,
    );
    const first = data(await gateway(noCursor.fetchImpl).callTool('find_billable_cases', {}));
    expectFits(first);
    expect(first.complete).toBe(false);
    expect(first.nextCursor).toBeNull();

    // The same cursor again: stop, without counting the cases or their work twice.
    const loop = upstream(world(), 200, name =>
      name === 'OrdrestyringMcpBillableCases' ? { items: world().cases.slice(0, 1), hasMorePages: true, nextCursor: 'same' } : undefined,
    );
    const second = data(await gateway(loop.fetchImpl).callTool('find_billable_cases', {}));
    expectFits(second);
    expect(second.complete).toBe(false);
    expect(second.totals.caseCount).toBe(1);
    expect(loop.sent.filter(call => call.operationName === 'OrdrestyringMcpBillableCases')).toHaveLength(2);
  });

  it('is an error, not an empty list, when the answer has no page', async () => {
    const api = upstream(world(), 200, name => (name === 'OrdrestyringMcpBillableCases' ? null : undefined));
    const result = await gateway(api.fetchImpl).callTool('find_billable_cases', {});
    expect(result.isError).toBe(true);
  });

  it('gives null, not 0, for an amount a line does not give, and leaves the other cases as they are', async () => {
    const gaps = world();
    gaps.hours.push({ startTime: at('2026-12-10'), billableHours: 2, salesPrice: null, case: { id: 11 } });
    gaps.materials.ALLOWANCE_CHARGE = [{ materialDate: at('2026-11-30'), createdAt: at('2026-11-30'), total: 99.95, case: { id: 12 } }];
    const answer = data(await gateway(upstream(gaps).fetchImpl).callTool('find_billable_cases', {}));
    expectFits(answer);
    const byId = new Map(answer.cases.map((entry: { caseId: string }) => [entry.caseId, entry]));
    expect(byId.get('11')).toMatchObject({ billableAmount: null, hoursAmount: null, materialsAmount: 2400.5, hours: 12.83 });
    expect(byId.get('12')).toMatchObject({ billableAmount: 13949.95, materialsAmount: 12849.95, lastActivityDate: '2026-11-30' });
    expect(answer.totals.billableAmount).toBeNull();
    expect(answer.totals.hours).toBe(14.83);
  });

  it('takes only real currency codes', async () => {
    const odd = world();
    odd.cases = odd.cases.slice(0, 1).map(entry => ({ ...entry, economy: { currency: { code: 'ZZZ' } } }));
    const answer = data(await gateway(upstream(odd).fetchImpl).callTool('find_billable_cases', {}));
    expectFits(answer);
    expect(answer.cases[0].currency).toBeNull();
  });

  it('adds readiness for the largest cases when asked, still in the form', async () => {
    const answer = data(await gateway(upstream(world()).fetchImpl).callTool('find_billable_cases', { includeReadiness: true, limit: 2 }));
    expectFits(answer);
    expect(answer.readiness.map((entry: { caseId: string }) => entry.caseId)).toEqual(['12', '11']);
  });

  it('an error from Ordrestyring is an error result, not an answer out of form', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => json({ errors: [{ message: 'validation' }] }));
    const result = await gateway(fetchImpl).callTool('find_billable_cases', {});
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  });
});

describe('the key never in an answer', () => {
  it('withholds an answer that redaction would put out of form, rather than give a number as text', async () => {
    const leaky = world();
    // 123456 is a piece of the key: as an amount it would be redacted to text.
    leaky.hours = [{ startTime: at('2026-12-08'), billableHours: 1, salesPrice: 123456, case: { id: 11 } }];
    const result = await gateway(upstream(leaky).fetchImpl).callTool('find_billable_cases', {});
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/fixed form/);
    expect(text(result)).not.toMatch(/123456/);
  });
});

describe('dates in Denmark', () => {
  it('counts the day of work and today in Danish time, around midnight and summer time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // 00:30 in Denmark on 2026-03-30 (summer time from 2026-03-29), still the 29th in UTC.
    vi.setSystemTime(new Date('2026-03-29T22:30:00Z'));
    const late = world();
    late.cases = late.cases.slice(0, 1);
    late.materials = {};
    // 23:30 UTC on 2026-03-28 is 00:30 on the 29th in Denmark (winter time, UTC+1).
    late.hours = [{ startTime: Date.parse('2026-03-28T23:30:00Z') / 1000, billableHours: 1, salesPrice: 100, case: { id: 11 } }];
    const answer = data(await gateway(upstream(late).fetchImpl).callTool('find_billable_cases', {}));
    expectFits(answer);
    expect(answer.asOf).toBe('2026-03-30');
    expect(answer.cases[0]).toMatchObject({ lastActivityDate: '2026-03-29', daysSinceActivity: 1 });
  });
});

describe('over an MCP client', () => {
  it('advertises the form and answers with structuredContent on the MCP server too', async () => {
    const api = upstream(world());
    const server = createServer({
      client: new OrdrestyringClient({ apiToken: TOKEN, baseUrl: BASE, fetchImpl: api.fetchImpl, credentialEnv: {} }),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
    const { tools } = await mcp.listTools();
    expect(tools.filter(tool => tool.outputSchema).map(tool => tool.name)).toEqual(['ordrestyring_find_billable_cases']);
    const listed = tools.find(tool => tool.name === 'ordrestyring_find_billable_cases')!;
    expect(listed.outputSchema?.required).toEqual(form().required);
    const result = await mcp.callTool({ name: 'ordrestyring_find_billable_cases', arguments: { limit: 2 } });
    expect(result.isError).toBeFalsy();
    expectFits(result.structuredContent);
    const answer = result.structuredContent as Record<string, any>;
    expect(answer.cases.map((entry: { caseId: string }) => entry.caseId)).toEqual(['12', '11']);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toEqual(answer);
    await mcp.close();
  });
});

describe('rounding', () => {
  it('rounds half away from zero on the decimal value, also after adding up', () => {
    expect(round2(10.075)).toBe(10.08);
    expect(round2(1.005)).toBe(1.01);
    expect(round2(-10.075)).toBe(-10.08);
    expect(round2(0.1 + 0.2)).toBe(0.3);
    expect(round2(4125 + 1833.15)).toBe(5958.15);
    expect(round2(-1.005)).toBe(-1.01);
    expect(round2(-0.1 - 0.2)).toBe(-0.3);
    expect(round2([0.1, 0.2, 0.3, 10.075].reduce((sum, value) => sum + value, 0))).toBe(10.68);
    expect(Object.is(round2(-0.001), 0)).toBe(true);
  });
});
