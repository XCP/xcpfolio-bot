import axios from 'axios';
import { CounterpartyProtocolError, CounterpartyService } from '../../src/services/counterparty';
import { NotificationService } from '../../src/services/notifications';

jest.mock('axios');

describe('CounterpartyService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('getOpenOrderAssets', () => {
    it('loads all open orders in pages of 250', async () => {
      const firstPage = Array.from({ length: 250 }, (_, index) => ({
        give_asset_info: { asset_longname: `XCPFOLIO.ASSET${index}` }
      }));
      const secondPage = [
        { give_asset_info: { asset_longname: 'XCPFOLIO.ASSET250' } },
        { give_asset_info: { asset_longname: 'XCPFOLIO.ASSET251' } }
      ];

      (axios as unknown as jest.Mock)
        .mockResolvedValueOnce({ data: { result: firstPage } })
        .mockResolvedValueOnce({ data: { result: secondPage } });

      const service = new CounterpartyService('https://counterparty.test/v2');
      const assets = await service.getOpenOrderAssets('1TestAddress');

      expect(assets.size).toBe(252);
      expect(axios).toHaveBeenCalledTimes(2);
      expect((axios as unknown as jest.Mock).mock.calls[0][0].url).toContain(
        'limit=250&offset=0'
      );
      expect((axios as unknown as jest.Mock).mock.calls[1][0].url).toContain(
        'limit=250&offset=250'
      );
    });

    it('retries an aborted response stream that started with HTTP 200', async () => {
      const timeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((callback: () => void) => {
        callback();
        return 0 as any;
      }) as typeof setTimeout);
      (axios.isAxiosError as unknown as jest.Mock).mockReturnValue(true);

      const abortedStreamError = Object.assign(new Error('stream has been aborted'), {
        code: 'ERR_BAD_RESPONSE',
        response: { status: 200, statusText: 'OK', data: undefined },
        config: { url: 'https://counterparty.test/v2/addresses/1TestAddress/orders' }
      });

      (axios as unknown as jest.Mock)
        .mockRejectedValueOnce(abortedStreamError)
        .mockResolvedValueOnce({ data: { result: [] } });

      const service = new CounterpartyService('https://counterparty.test/v2');
      const assets = await service.getOpenOrderAssets('1TestAddress');

      expect(assets.size).toBe(0);
      expect(axios).toHaveBeenCalledTimes(2);
      timeoutSpy.mockRestore();
    });
  });

  describe('composeTransfer', () => {
    it('uses Counterparty v2 sat_per_vbyte fee parameter', async () => {
      (axios as unknown as jest.Mock).mockResolvedValueOnce({
        data: { result: { rawtransaction: 'raw-tx' } }
      });

      const service = new CounterpartyService('https://counterparty.test/v2');
      const rawTransaction = await service.composeTransfer(
        '1SellerAddress',
        'GENX',
        '1BuyerAddress',
        1
      );

      expect(rawTransaction).toBe('raw-tx');
      const url = (axios as unknown as jest.Mock).mock.calls[0][0].url;
      expect(url).toContain('sat_per_vbyte=1');
      expect(url).not.toContain('fee_rate=');
    });
  });

  describe('protocol compatibility handling (Counterparty Core v11.6.0)', () => {
    it('fails fast without retrying on 503 with incompatible protocol status', async () => {
      const sendOnceSpy = jest.spyOn(NotificationService, 'sendOnce').mockResolvedValue();
      (axios.isAxiosError as unknown as jest.Mock).mockReturnValue(true);

      const incompatibleError = Object.assign(new Error('Service Unavailable'), {
        response: {
          status: 503,
          statusText: 'Service Unavailable',
          headers: {
            'x-counterparty-protocol-status': 'incompatible',
            'x-counterparty-required-version': '11.7.0',
          },
          data: {
            error: 'protocol_upgrade_required',
            message: 'Node requires Counterparty Core 11.7.0',
          },
        },
        config: { url: 'https://counterparty.test/v2/blocks?limit=1' },
      });

      (axios as unknown as jest.Mock).mockRejectedValueOnce(incompatibleError);

      const service = new CounterpartyService('https://counterparty.test/v2');
      let thrown: unknown;
      try {
        await service.getCurrentBlock();
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(CounterpartyProtocolError);
      const protocolErr = thrown as CounterpartyProtocolError;
      expect(protocolErr.protocolStatus).toBe('incompatible');
      expect(protocolErr.requiredVersion).toBe('11.7.0');
      expect(axios).toHaveBeenCalledTimes(1);
      expect(sendOnceSpy).toHaveBeenCalledTimes(1);
      expect(sendOnceSpy).toHaveBeenCalledWith(
        'counterparty-protocol-incompatible',
        6 * 3600,
        expect.stringContaining('incompatible'),
        'critical',
        expect.objectContaining({
          protocolStatus: 'incompatible',
          requiredVersion: '11.7.0',
        })
      );

      sendOnceSpy.mockRestore();
    });

    it('fails fast without retrying on 503 with unknown protocol status (case-insensitive header)', async () => {
      const sendOnceSpy = jest.spyOn(NotificationService, 'sendOnce').mockRejectedValue(new Error('Redis down'));
      (axios.isAxiosError as unknown as jest.Mock).mockReturnValue(true);

      const unknownStatusError = Object.assign(new Error('Service Unavailable'), {
        response: {
          status: 503,
          statusText: 'Service Unavailable',
          headers: {
            'X-COUNTERPARTY-PROTOCOL-STATUS': 'unknown',
          },
          data: {
            error: 'protocol_status_unknown',
          },
        },
        config: { url: 'https://counterparty.test/v2/blocks?limit=1' },
      });

      (axios as unknown as jest.Mock).mockRejectedValueOnce(unknownStatusError);

      const service = new CounterpartyService('https://counterparty.test/v2');
      let thrown: unknown;
      try {
        await service.getCurrentBlock();
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(CounterpartyProtocolError);
      const protocolErr = thrown as CounterpartyProtocolError;
      expect(protocolErr.protocolStatus).toBe('unknown');
      expect(axios).toHaveBeenCalledTimes(1);
      expect(sendOnceSpy).toHaveBeenCalledTimes(1);

      sendOnceSpy.mockRestore();
    });

    it('still retries ordinary 503 responses without protocol-blocking headers or error codes', async () => {
      const timeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((callback: () => void) => {
        callback();
        return 0 as any;
      }) as typeof setTimeout);
      const sendOnceSpy = jest.spyOn(NotificationService, 'sendOnce').mockResolvedValue();
      (axios.isAxiosError as unknown as jest.Mock).mockReturnValue(true);

      const transient503 = Object.assign(new Error('Service Unavailable'), {
        response: {
          status: 503,
          statusText: 'Service Unavailable',
          headers: {},
          data: { error: { message: 'temporarily overloaded' } },
        },
        config: { url: 'https://counterparty.test/v2/blocks?limit=1' },
      });

      (axios as unknown as jest.Mock)
        .mockRejectedValueOnce(transient503)
        .mockResolvedValueOnce({ data: { result: [{ block_index: 900000 }] } });

      const service = new CounterpartyService('https://counterparty.test/v2');
      const block = await service.getCurrentBlock();

      expect(block).toEqual({ block_index: 900000 });
      expect(axios).toHaveBeenCalledTimes(2);
      expect(sendOnceSpy).not.toHaveBeenCalled();

      timeoutSpy.mockRestore();
      sendOnceSpy.mockRestore();
    });

    it('succeeds on 200 with upgrade_pending header and notifies via NotificationService.sendOnce', async () => {
      const sendOnceSpy = jest.spyOn(NotificationService, 'sendOnce').mockResolvedValue();

      (axios as unknown as jest.Mock).mockResolvedValueOnce({
        headers: {
          'x-counterparty-protocol-status': 'upgrade_pending',
          'X-COUNTERPARTY-REQUIRED-VERSION': '11.7.0',
        },
        data: { result: [{ block_index: 900001 }] },
      });

      const service = new CounterpartyService('https://counterparty.test/v2');
      const block = await service.getCurrentBlock();

      expect(block).toEqual({ block_index: 900001 });
      expect(axios).toHaveBeenCalledTimes(1);
      expect(sendOnceSpy).toHaveBeenCalledTimes(1);
      expect(sendOnceSpy).toHaveBeenCalledWith(
        'counterparty-upgrade-pending',
        24 * 3600,
        expect.stringContaining('11.7.0'),
        'warning',
        expect.objectContaining({
          protocolStatus: 'upgrade_pending',
          requiredVersion: '11.7.0',
        })
      );

      sendOnceSpy.mockRestore();
    });

    it('warns once per isolate for stale and bypassed protocol statuses', async () => {
      const warnSpy = jest.spyOn(console, 'warn');

      (axios as unknown as jest.Mock)
        .mockResolvedValueOnce({
          headers: { 'x-counterparty-protocol-status': 'stale' },
          data: { result: [{ block_index: 900002 }] },
        })
        .mockResolvedValueOnce({
          headers: { 'x-counterparty-protocol-status': 'stale' },
          data: { result: [{ block_index: 900003 }] },
        })
        .mockResolvedValueOnce({
          headers: { 'x-counterparty-protocol-status': 'bypassed' },
          data: { result: [{ block_index: 900004 }] },
        })
        .mockResolvedValueOnce({
          headers: { 'x-counterparty-protocol-status': 'bypassed' },
          data: { result: [{ block_index: 900005 }] },
        });

      const service = new CounterpartyService('https://counterparty.test/v2');
      await service.getCurrentBlock();
      await service.getCurrentBlock();
      await service.getCurrentBlock();
      await service.getCurrentBlock();

      const staleWarns = warnSpy.mock.calls.filter(([msg]) =>
        String(msg).includes("'stale'")
      );
      const bypassedWarns = warnSpy.mock.calls.filter(([msg]) =>
        String(msg).includes("'bypassed'")
      );

      expect(staleWarns).toHaveLength(1);
      expect(bypassedWarns).toHaveLength(1);
    });
  });
});
