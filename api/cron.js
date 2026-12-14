// Vercel serverless function entry point for cron job
const crypto = require('crypto');
const { FulfillmentProcessor } = require('../dist/services/fulfillment');
const { ConfirmationMonitor } = require('../dist/services/confirmation-monitor');
const { OrderMaintenanceService } = require('../dist/services/order-maintenance');
const { NotificationService } = require('../dist/services/notifications');
const { loadPrices } = require('../dist/services/prices');

function isAuthorizedCronRequest(req) {
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (!cronSecret) {
    return true;
  }
  const expected = `Bearer ${cronSecret}`;
  const provided = typeof req.headers?.authorization === 'string' ? req.headers.authorization : '';
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

module.exports = async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  if (!isAuthorizedCronRequest(req)) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }

  console.log('Cron job triggered:', new Date().toISOString());

  try {
    // Build config from environment variables
    const config = {
      xcpfolioAddress: process.env.XCPFOLIO_ADDRESS,
      privateKey: process.env.XCPFOLIO_PRIVATE_KEY,
      network: process.env.NETWORK || 'mainnet',
      dryRun: process.env.DRY_RUN === 'true',
      maxMempoolTxs: parseInt(process.env.MAX_MEMPOOL_TXS || '25'),
      composeCooldown: parseInt(process.env.COMPOSE_COOLDOWN || '10000'),
      maxPreBroadcastRetries: parseInt(process.env.MAX_RETRIES || '10'),
      rbfEnabled: process.env.RBF_ENABLED !== 'false',
      stuckTxThreshold: parseInt(process.env.STUCK_TX_THRESHOLD || '3'),
      maxTotalFeeSats: parseInt(process.env.MAX_TOTAL_FEE_SATS || '10000'),
      maxFeeRateForNewTx: parseInt(process.env.MAX_FEE_RATE_FOR_NEW_TX || '100')
    };

    const processor = new FulfillmentProcessor(config);

    // Run order processing (this includes tracking mempool orders)
    const results = await processor.process();

    // Also check confirmations for pending orders
    const confirmationMonitor = new ConfirmationMonitor(processor.orderHistory);
    await confirmationMonitor.checkConfirmations();

    // Order maintenance: run every invocation (duplicate prevention is handled by
    // distributed lock + 3-layer per-asset checks in OrderMaintenanceService)
    const runMaintenance = process.env.ORDER_MAINTENANCE_ENABLED !== 'false';

    let maintenanceResults = [];
    if (runMaintenance) {
      console.log('Running order maintenance...');
      const prices = loadPrices();

      if (prices.size > 0) {
        const maintenanceConfig = {
          xcpfolioAddress: process.env.XCPFOLIO_ADDRESS,
          privateKey: process.env.XCPFOLIO_PRIVATE_KEY,
          network: process.env.NETWORK || 'mainnet',
          dryRun: process.env.DRY_RUN === 'true',
          maxMempoolTxs: parseInt(process.env.MAX_MEMPOOL_TXS || '25'),
          orderExpiration: parseInt(process.env.ORDER_EXPIRATION || '0'), // 0 = indefinite
          waitAfterBroadcast: parseInt(process.env.WAIT_AFTER_BROADCAST || '2000'),
          relistCancelled: process.env.RELIST_CANCELLED === 'true' // default: respect manual cancels
        };

        const maintenance = new OrderMaintenanceService(maintenanceConfig);
        maintenance.setPrices(prices);
        maintenanceResults = await maintenance.run();
        console.log(`Order maintenance: ${maintenanceResults.filter(r => r.success).length} orders created`);
      } else {
        console.log('No prices loaded, skipping order maintenance');
      }
    }

    // Log summary
    console.log(`Processed ${results.length} orders, checking confirmations for pending orders`);

    res.status(200).json({
      success: true,
      timestamp: new Date().toISOString(),
      message: 'Order processing and confirmation check completed',
      fulfillment: results.length,
      maintenance: maintenanceResults.length
    });
  } catch (error) {
    console.error('Error in cron job:', error);
    await NotificationService.sendOnce('cron-failure', 3600, '🔥 Cron run failed', 'error', {
      error: error.message
    });
    res.status(500).json({
      success: false,
      error: error.message,
      timestamp: new Date().toISOString()
    });
  }
};