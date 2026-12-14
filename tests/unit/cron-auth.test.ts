jest.mock('../../dist/services/fulfillment', () => ({ FulfillmentProcessor: jest.fn() }));
jest.mock('../../dist/services/confirmation-monitor', () => ({ ConfirmationMonitor: jest.fn() }));
jest.mock('../../dist/services/order-maintenance', () => ({ OrderMaintenanceService: jest.fn() }));
jest.mock('../../dist/services/notifications', () => ({ NotificationService: { sendOnce: jest.fn() } }));
jest.mock('../../dist/services/prices', () => ({ loadPrices: jest.fn(() => new Map()) }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const cronHandler = require('../../api/cron.js');

function createMockRes() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: unknown;
  const res = {
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = v;
      return res;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: unknown) {
      body = payload;
      return res;
    },
  };
  return { res, getStatus: () => statusCode, getBody: () => body, getHeaders: () => headers };
}

describe('/api/cron auth and method checks', () => {
  const originalSecret = process.env.CRON_SECRET;

  afterEach(() => {
    if (originalSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalSecret;
  });

  it('rejects unsupported HTTP methods with 405', async () => {
    process.env.CRON_SECRET = 'secret-123';
    const mock = createMockRes();
    await cronHandler({ method: 'DELETE', headers: {} }, mock.res);
    expect(mock.getStatus()).toBe(405);
    expect(mock.getHeaders()['allow']).toBe('GET, POST');
  });

  it('rejects missing Authorization header with 401 when CRON_SECRET is set', async () => {
    process.env.CRON_SECRET = 'secret-123';
    const mock = createMockRes();
    await cronHandler({ method: 'GET', headers: {} }, mock.res);
    expect(mock.getStatus()).toBe(401);
    expect(mock.getBody()).toEqual({ success: false, error: 'Unauthorized' });
  });

  it('rejects mismatched bearer token with 401 when CRON_SECRET is set', async () => {
    process.env.CRON_SECRET = 'secret-123';
    const mock = createMockRes();
    await cronHandler({ method: 'GET', headers: { authorization: 'Bearer wrong-token' } }, mock.res);
    expect(mock.getStatus()).toBe(401);
    expect(mock.getBody()).toEqual({ success: false, error: 'Unauthorized' });
  });
});
