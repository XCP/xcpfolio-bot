import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createOrdersHandler, type OrdersRedisClient } from '../../api/orders';

const VALID_HASH_1 = 'a'.repeat(64);
const VALID_HASH_2 = 'b'.repeat(64);

function createMockRes() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: unknown;
  let ended = false;

  const res = {
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return res;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: unknown) {
      body = payload;
      ended = true;
      return res;
    },
    end() {
      ended = true;
      return res;
    },
  };

  return {
    res: res as unknown as VercelResponse,
    getStatus: () => statusCode,
    getBody: () => body as any,
    getHeaders: () => headers,
    isEnded: () => ended,
  };
}

function createFakeRedis(seed: {
  index?: unknown;
  orders?: Record<string, Record<string, unknown>>;
}) {
  const store = new Map<string, unknown>();
  if (seed.index !== undefined) {
    store.set('order-index', seed.index);
  }
  const hashes = new Map<string, Record<string, unknown>>(
    Object.entries(seed.orders ?? {})
  );
  const deletedKeys: string[] = [];

  const client: OrdersRedisClient = {
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async set(key: string, value: string) {
      store.set(key, value);
      return 'OK';
    },
    async hgetall(key: string) {
      return hashes.get(key) ?? null;
    },
    async del(...keys: string[]) {
      for (const k of keys) {
        deletedKeys.push(k);
        hashes.delete(k);
        store.delete(k);
      }
      return keys.length;
    },
  };

  return { client, store, hashes, deletedKeys };
}

describe('/api/orders security lockdown and probe scrubbing', () => {
  test('rejects POST requests with 405 even when INTERNAL_API_TOKEN is unset', async () => {
    delete process.env.INTERNAL_API_TOKEN;
    const { client } = createFakeRedis({});
    const handler = createOrdersHandler(client);
    const mock = createMockRes();

    await handler(
      {
        method: 'POST',
        headers: {},
        query: {},
        body: { orderHash: 'probe806i371192a1', asset: 'XSSMARK806', status: 'archived' },
      } as unknown as VercelRequest,
      mock.res
    );

    expect(mock.getStatus()).toBe(405);
    expect(mock.getHeaders()['allow']).toBe('GET, OPTIONS');
    expect(mock.getHeaders()['access-control-allow-methods']).toBe('GET, OPTIONS');
    expect(mock.getBody()).toEqual({ success: false, error: 'Method not allowed' });
  });

  test('scrubs synthetic probe hashes and invalid statuses from Redis while preserving real orders', async () => {
    const { client, store, deletedKeys } = createFakeRedis({
      index: [
        'probe806i371192a1',
        'probe806i367067a1',
        'retest5111796702278',
        'poc1796702165',
        VALID_HASH_2,
        VALID_HASH_1,
      ],
      orders: {
        'order:probe806i371192a1': {
          orderHash: 'probe806i371192a1',
          asset: 'XSSMARK806',
          buyer: '1Probe806NotOwnerZZZ',
          status: 'archived',
          note: 'benign-marker-806',
          price: '0.3',
        },
        [`order:${VALID_HASH_2}`]: {
          orderHash: VALID_HASH_2,
          asset: 'POCTEST',
          buyer: '1BadBuyer',
          status: 'poc-test',
          price: '0',
        },
        [`order:${VALID_HASH_1}`]: {
          orderHash: VALID_HASH_1,
          asset: 'RAREPEPE',
          assetLongname: 'XCPFOLIO.RAREPEPE',
          buyer: '1RealBuyerAddress1111111111111',
          seller: '1BotpWeW4cWRZ26rLvBCRHTeWtaH5fUYPX',
          status: 'confirmed',
          stage: 'confirmed',
          price: '12.5',
          purchasedAt: '1797000000000',
          lastUpdated: '1797000005000',
          purchasedBlock: '980000',
          confirmedBlock: '980001',
          txid: 'c'.repeat(64),
          injectedField: '<script>alert(1)</script>',
        },
      },
    });

    const handler = createOrdersHandler(client);
    const mock = createMockRes();

    await handler(
      {
        method: 'GET',
        headers: {},
        query: { limit: '50' },
      } as unknown as VercelRequest,
      mock.res
    );

    expect(mock.getStatus()).toBe(200);
    const body = mock.getBody();
    expect(body.success).toBe(true);
    expect(body.total).toBe(1);
    expect(body.orders).toHaveLength(1);
    expect(body.orders[0]).toMatchObject({
      orderHash: VALID_HASH_1,
      asset: 'RAREPEPE',
      assetLongname: 'XCPFOLIO.RAREPEPE',
      buyer: '1RealBuyerAddress1111111111111',
      status: 'confirmed',
      price: 12.5,
      purchasedBlock: 980000,
      confirmedBlock: 980001,
    });
    expect(body.orders[0].injectedField).toBeUndefined();

    expect(deletedKeys).toEqual(
      expect.arrayContaining([
        'order:probe806i371192a1',
        'order:probe806i367067a1',
        'order:retest5111796702278',
        'order:poc1796702165',
        `order:${VALID_HASH_2}`,
      ])
    );
    expect(JSON.parse(store.get('order-index') as string)).toEqual([VALID_HASH_1]);
  });

  test('rejects GET /api/orders?hash=... with non-64-hex hash', async () => {
    const { client } = createFakeRedis({});
    const handler = createOrdersHandler(client);
    const mock = createMockRes();

    await handler(
      {
        method: 'GET',
        headers: {},
        query: { hash: 'probe806i371192a1' },
      } as unknown as VercelRequest,
      mock.res
    );

    expect(mock.getStatus()).toBe(400);
    expect(mock.getBody()).toEqual({ success: false, error: 'Invalid order hash' });
  });
});
