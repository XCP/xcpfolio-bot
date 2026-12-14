/**
 * Read-only Vercel Serverless API endpoint for order tracking.
 * Orders are written exclusively by the fulfillment worker directly to Upstash Redis.
 */

import { Redis } from '@upstash/redis';
import type { VercelRequest, VercelResponse } from '@vercel/node';

const ORDER_KEY_PREFIX = 'order';
const ORDER_INDEX_KEY = 'order-index';
const ORDER_TTL_SECONDS = 60 * 60 * 24 * 7;
const MAX_ORDERS = 100;
const ORDER_HASH_REGEX = /^[0-9a-f]{64}$/i;

const VALID_ORDER_STATUSES = new Set([
  'unconfirmed',
  'listing',
  'pending',
  'processing',
  'broadcasting',
  'confirming',
  'confirmed',
  'failed',
  'permanently_failed',
]);

export interface OrdersRedisClient {
  get(key: string): Promise<unknown>;
  set(key: string, value: string, opts?: { ex?: number }): Promise<unknown>;
  hgetall(key: string): Promise<Record<string, unknown> | null>;
  del(...keys: string[]): Promise<unknown>;
}

let defaultRedis: OrdersRedisClient | null = null;

function getDefaultRedis(): OrdersRedisClient {
  if (!defaultRedis) {
    defaultRedis = new Redis({
      url: process.env.KV_REST_API_URL!,
      token: process.env.KV_REST_API_TOKEN!,
    }) as unknown as OrdersRedisClient;
  }
  return defaultRedis;
}

export function isValidOrderHash(value: unknown): value is string {
  return typeof value === 'string' && ORDER_HASH_REGEX.test(value);
}

function parseOptionalNumber(value: unknown, integer = true): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const num = typeof value === 'number'
    ? value
    : typeof value === 'string'
      ? (integer ? parseInt(value, 10) : parseFloat(value))
      : NaN;
  return Number.isFinite(num) ? num : undefined;
}

function parseOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function sanitizeOrderRecord(
  hash: string,
  raw: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  if (!isValidOrderHash(hash) || !raw || typeof raw !== 'object') {
    return null;
  }

  const status = parseOptionalString(raw.status);
  if (!status || !VALID_ORDER_STATUSES.has(status)) {
    return null;
  }

  const asset = parseOptionalString(raw.asset);
  const buyer = parseOptionalString(raw.buyer);
  if (!asset || !buyer) {
    return null;
  }

  const order: Record<string, unknown> = {
    orderHash: isValidOrderHash(raw.orderHash) ? raw.orderHash : hash,
    asset,
    price: parseOptionalNumber(raw.price, false) ?? 0,
    buyer,
    status,
    purchasedAt: parseOptionalNumber(raw.purchasedAt, true) ?? 0,
    lastUpdated: parseOptionalNumber(raw.lastUpdated, true) ?? 0,
  };

  const optionalStrings: Array<[string, unknown]> = [
    ['matchHash', raw.matchHash],
    ['assetLongname', raw.assetLongname],
    ['seller', raw.seller],
    ['stage', raw.stage],
    ['orderType', raw.orderType],
    ['confirmedBlockHash', raw.confirmedBlockHash],
    ['txid', raw.txid],
    ['error', raw.error],
  ];

  for (const [key, value] of optionalStrings) {
    const parsed = parseOptionalString(value);
    if (parsed !== undefined) {
      order[key] = parsed;
    }
  }

  const optionalNumbers: Array<[string, unknown]> = [
    ['purchasedBlock', raw.purchasedBlock],
    ['confirmedBlock', raw.confirmedBlock],
    ['broadcastAt', raw.broadcastAt],
    ['deliveredAt', raw.deliveredAt],
    ['confirmedAt', raw.confirmedAt],
    ['confirmations', raw.confirmations],
    ['retryCount', raw.retryCount],
  ];

  for (const [key, value] of optionalNumbers) {
    const parsed = parseOptionalNumber(value, true);
    if (parsed !== undefined) {
      order[key] = parsed;
    }
  }

  return order;
}

function parseOrderIndex(indexData: unknown): string[] {
  if (!indexData) return [];
  if (Array.isArray(indexData)) {
    return indexData.filter((item): item is string => typeof item === 'string');
  }
  if (typeof indexData === 'string') {
    const parsed = JSON.parse(indexData);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  }
  return [];
}

async function scrubInvalidEntries(
  redis: OrdersRedisClient,
  invalidHashes: string[],
  validHashes: string[]
): Promise<void> {
  if (invalidHashes.length > 0) {
    await Promise.allSettled(
      invalidHashes.map((hash) => redis.del(`${ORDER_KEY_PREFIX}:${hash}`))
    );
  }
  await redis.set(ORDER_INDEX_KEY, JSON.stringify(validHashes.slice(0, MAX_ORDERS)), {
    ex: ORDER_TTL_SECONDS,
  });
}

async function getRecentOrders(
  redis: OrdersRedisClient,
  limit: number
): Promise<Record<string, unknown>[]> {
  try {
    const indexData = await redis.get(ORDER_INDEX_KEY);

    let rawIndex: string[] = [];
    if (indexData) {
      try {
        rawIndex = parseOrderIndex(indexData);
      } catch (parseError) {
        console.error('Failed to parse order index:', parseError);
        return [];
      }
    }

    const validHashes: string[] = [];
    const seenValid = new Set<string>();
    const invalidHashes: string[] = [];
    let indexNeedsRewrite = false;

    for (const hash of rawIndex) {
      if (!isValidOrderHash(hash)) {
        invalidHashes.push(hash);
        indexNeedsRewrite = true;
        continue;
      }
      if (seenValid.has(hash)) {
        indexNeedsRewrite = true;
        continue;
      }
      seenValid.add(hash);
      validHashes.push(hash);
    }

    const orderHashes = validHashes.slice(0, limit);
    const orders: Record<string, unknown>[] = [];
    const invalidRecordHashes: string[] = [];

    for (const hash of orderHashes) {
      const rawOrder = await redis.hgetall(`${ORDER_KEY_PREFIX}:${hash}`);
      if (!rawOrder || Object.keys(rawOrder).length === 0) {
        continue;
      }

      const sanitized = sanitizeOrderRecord(hash, rawOrder);
      if (!sanitized) {
        invalidRecordHashes.push(hash);
        indexNeedsRewrite = true;
        continue;
      }

      orders.push(sanitized);
    }

    if (indexNeedsRewrite) {
      const invalidSet = new Set(invalidRecordHashes);
      const cleanedValidHashes = validHashes.filter((h) => !invalidSet.has(h));
      try {
        await scrubInvalidEntries(
          redis,
          [...invalidHashes, ...invalidRecordHashes],
          cleanedValidHashes
        );
      } catch (scrubError) {
        console.error('Error scrubbing invalid order entries:', scrubError);
      }
    }

    orders.sort((a, b) => {
      const blockA = typeof a.purchasedBlock === 'number' ? a.purchasedBlock : 0;
      const blockB = typeof b.purchasedBlock === 'number' ? b.purchasedBlock : 0;
      if (blockA && blockB) {
        return blockB - blockA;
      }
      const updatedA = typeof a.lastUpdated === 'number' ? a.lastUpdated : 0;
      const updatedB = typeof b.lastUpdated === 'number' ? b.lastUpdated : 0;
      return updatedB - updatedA;
    });

    return orders;
  } catch (error) {
    console.error('Error getting recent orders:', error);
    return [];
  }
}

async function getOrder(
  redis: OrdersRedisClient,
  orderHash: string
): Promise<Record<string, unknown> | null> {
  if (!isValidOrderHash(orderHash)) {
    return null;
  }
  try {
    const rawOrder = await redis.hgetall(`${ORDER_KEY_PREFIX}:${orderHash}`);
    return sanitizeOrderRecord(orderHash, rawOrder);
  } catch (error) {
    console.error('Error getting order:', error);
    return null;
  }
}

export function createOrdersHandler(redisClient?: OrdersRedisClient) {
  return async function handler(req: VercelRequest, res: VercelResponse) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (req.method === 'OPTIONS') {
      return res.status(200).end();
    }

    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET, OPTIONS');
      return res.status(405).json({
        success: false,
        error: 'Method not allowed',
      });
    }

    try {
      const redis = redisClient ?? getDefaultRedis();

      if (req.query.hash !== undefined) {
        const hash = Array.isArray(req.query.hash) ? req.query.hash[0] : req.query.hash;
        if (!isValidOrderHash(hash)) {
          return res.status(400).json({
            success: false,
            error: 'Invalid order hash',
          });
        }

        const order = await getOrder(redis, hash);
        if (!order) {
          return res.status(404).json({
            success: false,
            error: 'Order not found',
          });
        }

        return res.status(200).json({
          success: true,
          order,
        });
      }

      const rawLimit = Array.isArray(req.query.limit) ? req.query.limit[0] : req.query.limit;
      const parsedLimit = parseInt(rawLimit || '50', 10);
      const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1
        ? Math.min(parsedLimit, MAX_ORDERS)
        : 50;

      const orders = await getRecentOrders(redis, limit);

      return res.status(200).json({
        success: true,
        orders,
        total: orders.length,
        timestamp: Date.now(),
      });
    } catch (error) {
      console.error('API error:', error);
      return res.status(500).json({
        success: false,
        error: 'Internal server error',
      });
    }
  };
}

export default createOrdersHandler();
