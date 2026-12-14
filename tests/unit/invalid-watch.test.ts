import axios from 'axios';
import { BitcoinService, InvalidTransactionIdError } from '../../src/services/bitcoin';
import { FulfillmentProcessor } from '../../src/services/fulfillment';
import { CounterpartyService } from '../../src/services/counterparty';
import { StateManager } from '../../src/services/state';
import { OrderHistoryService } from '../../src/services/order-history';

jest.mock('axios');
jest.mock('../../src/services/counterparty');
jest.mock('../../src/services/state');
jest.mock('../../src/services/order-history');
jest.mock('../../src/services/notifications');

describe('Poisoned delivery watch cleanup', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('throws InvalidTransactionIdError without calling mempool.space for non-64-hex txids', async () => {
    const bitcoin = new BitcoinService('mainnet');
    await expect(bitcoin.getConfirmationStatus('probe-txid-zzz')).rejects.toBeInstanceOf(
      InvalidTransactionIdError
    );
    expect(axios.get).not.toHaveBeenCalled();
  });

  it('removes poisoned delivery watches without reopening or failing the cron run', async () => {
    const processor = new FulfillmentProcessor({
      xcpfolioAddress: '1BotpWeW4cWRZ26rLvBCRHTeWtaH5fUYPX',
      privateKey: 'unused',
    });
    const counterparty = jest.mocked((CounterpartyService as jest.Mock).mock.instances.at(-1));
    const state = jest.mocked((StateManager as jest.Mock).mock.instances.at(-1));
    const history = jest.mocked((OrderHistoryService as jest.Mock).mock.instances.at(-1));

    const watches: Record<string, { txid: string }> = {
      probe806i371192a1: { txid: 'probe-txid-zzz' },
    };

    jest.spyOn((processor as any).bitcoin, 'getUnconfirmedTxCount').mockResolvedValue(0);
    jest.spyOn((processor as any).bitcoin, 'getCurrentBlockHeight').mockResolvedValue(980085);
    jest.spyOn((processor as any).bitcoin, 'getCanonicalBlockHash').mockResolvedValue('a'.repeat(64));
    counterparty.getCurrentBlock.mockResolvedValue({ block_index: 980085, block_hash: 'a'.repeat(64) });
    counterparty.getMempoolTransfers.mockResolvedValue([]);
    counterparty.getMempoolBuyOrders.mockResolvedValue([]);
    counterparty.getFilledXCPFOLIOOrders.mockResolvedValue([]);
    state.getLastCleanup.mockResolvedValue(980085);
    state.getProcessedOrders.mockResolvedValue(new Set());
    state.getDeliveryRetries.mockResolvedValue([]);
    state.getDeliveryWatches.mockImplementation(async () => ({ ...watches }));
    state.finishDeliveryWatch.mockImplementation(async (hash: string) => {
      delete watches[hash];
    });
    history.getOrders.mockResolvedValue([
      {
        orderHash: 'probe806i367067a1',
        asset: 'PROBE806',
        price: 0,
        buyer: '1Probe806',
        seller: '1Bot',
        status: 'confirming',
        txid: 'probe-txid-2',
        purchasedAt: 0,
        lastUpdated: 0,
      },
    ]);

    const results = await processor.process();
    expect(results).toEqual([]);
    expect(state.watchDelivery).not.toHaveBeenCalled();
    expect(state.finishDeliveryWatch).toHaveBeenCalledWith('probe806i371192a1', false);
    expect(watches).toEqual({});
    expect(axios.get).not.toHaveBeenCalled();
  });
});
