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
import { round2 } from '../src/ordrestyring/billable.js';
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
    sent.push({ operationName, variables });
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
    // Every page starts with a cursor: null for the first, as Ordrestyring asks, never more than 200 rows.
    for (const call of api.sent) expect(call.variables.pagination).toMatchObject({ limit: 200 });
    expect(cases.variables.pagination).toEqual({ limit: 200, cursor: null });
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

  it('reads every page, and says complete: false with nextCursor past 1,000 cases', async () => {
    const many = world();
    many.cases = Array.from({ length: 1100 }, (_, index) => ({ ...many.cases[0], id: 100 + index }));
    many.hours = [];
    many.materials = {};
    const api = upstream(many);
    const answer = data(await gateway(api.fetchImpl).callTool('find_billable_cases', {}));
    expectFits(answer);
    expect(answer.complete).toBe(false);
    expect(answer.nextCursor).toBe('1000');
    expect(answer.totals.caseCount).toBe(1000);
    expect(answer.cases).toHaveLength(20);
    // The work is read in chunks of 100 cases.
    expect(api.sent.filter(call => call.operationName === 'OrdrestyringMcpBillableHours')).toHaveLength(10);

    const rest = data(await gateway(upstream(many).fetchImpl).callTool('find_billable_cases', { cursor: answer.nextCursor, limit: 500 }));
    expectFits(rest);
    expect(rest.complete).toBe(true);
    expect(rest.totals.caseCount).toBe(100);
    // The continuation sums exactly the cases after the first 1,000, each once.
    const ids = rest.cases.map((entry: { caseId: string }) => Number(entry.caseId)).sort((a: number, b: number) => a - b);
    expect(ids).toEqual(Array.from({ length: 100 }, (_, index) => 1100 + index));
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

describe('rounding', () => {
  it('rounds half away from zero on the decimal value, also after adding up', () => {
    expect(round2(10.075)).toBe(10.08);
    expect(round2(1.005)).toBe(1.01);
    expect(round2(-10.075)).toBe(-10.08);
    expect(round2(0.1 + 0.2)).toBe(0.3);
    expect(round2(4125 + 1833.15)).toBe(5958.15);
    expect(Object.is(round2(-0.001), 0)).toBe(true);
  });
});
