import axios from 'axios';
import { freshCounterpartyUrl } from './chain-read';
import { NotificationLevel, NotificationService } from './notifications';
import { Order, Issuance, Block } from '../types';
import { UTXO } from './bitcoin';
import { API_CONFIG, API_RETRY, ASSET_CONFIG, STATUS } from '../constants';

const API_BASE = process.env.COUNTERPARTY_API || API_CONFIG.COUNTERPARTY.DEFAULT_URL;

const warnedProtocolStatuses = new Set<string>();

export class CounterpartyProtocolError extends Error {
  public readonly protocolStatus: string;
  public readonly requiredVersion?: string;
  public readonly httpStatus?: number;
  public readonly errorCode?: string;

  constructor(
    message: string,
    protocolStatus: string,
    requiredVersion?: string,
    options?: { httpStatus?: number; errorCode?: string }
  ) {
    super(message);
    this.name = 'CounterpartyProtocolError';
    this.protocolStatus = protocolStatus;
    this.requiredVersion = requiredVersion;
    this.httpStatus = options?.httpStatus;
    this.errorCode = options?.errorCode;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function getHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }

  if (typeof (headers as { get?: unknown }).get === 'function') {
    const value = (headers as { get: (key: string) => unknown }).get(name);
    if (value !== undefined && value !== null) {
      const first = Array.isArray(value) ? value[0] : value;
      if (first !== undefined && first !== null) {
        const trimmed = String(first).trim();
        if (trimmed) return trimmed;
      }
    }
  }

  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === target && value !== undefined && value !== null) {
      const first = Array.isArray(value) ? value[0] : value;
      if (first !== undefined && first !== null) {
        const trimmed = String(first).trim();
        if (trimmed) return trimmed;
      }
    }
  }

  return undefined;
}

function extractProtocolHeaders(headers: unknown): {
  protocolStatus?: string;
  requiredVersion?: string;
} {
  const rawStatus = getHeader(headers, 'x-counterparty-protocol-status');
  const requiredVersion = getHeader(headers, 'x-counterparty-required-version');
  return {
    protocolStatus: rawStatus ? rawStatus.toLowerCase() : undefined,
    requiredVersion,
  };
}

function getProtocolErrorCode(
  data: unknown
): 'protocol_upgrade_required' | 'protocol_status_unknown' | undefined {
  if (!data || typeof data !== 'object') {
    return undefined;
  }

  const rawError = (data as Record<string, unknown>).error;
  const candidates: unknown[] = [rawError];
  if (rawError && typeof rawError === 'object') {
    const errObj = rawError as Record<string, unknown>;
    candidates.push(errObj.code, errObj.error, errObj.type);
  }

  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const normalized = candidate.trim().toLowerCase();
      if (
        normalized === 'protocol_upgrade_required' ||
        normalized === 'protocol_status_unknown'
      ) {
        return normalized;
      }
    }
  }

  return undefined;
}

function warnOncePerIsolate(
  protocolStatus: 'stale' | 'bypassed',
  endpoint: string,
  requiredVersion?: string
): void {
  if (warnedProtocolStatuses.has(protocolStatus)) {
    return;
  }
  warnedProtocolStatuses.add(protocolStatus);
  const versionNote = requiredVersion ? ` (required version: ${requiredVersion})` : '';
  console.warn(
    `[Counterparty API] Protocol compatibility status is '${protocolStatus}'${versionNote} on ${endpoint}`
  );
}

async function notifyProtocolOnce(
  dedupeKey: string,
  cooldownSeconds: number,
  message: string,
  level: NotificationLevel,
  details: Record<string, unknown>
): Promise<void> {
  try {
    await NotificationService.sendOnce(dedupeKey, cooldownSeconds, message, level, details);
  } catch (error) {
    console.error(`[Counterparty API] Failed to send '${dedupeKey}' notification:`, error);
  }
}

export interface ComposeIssuanceParams {
  source: string;
  asset: string;
  quantity: number;
  transfer_destination?: string;
  divisible?: boolean;
  description?: string;
  lock?: boolean;
  reset?: boolean;
  encoding?: 'auto' | 'opreturn' | 'multisig' | 'pubkeyhash';
  sat_per_vbyte?: number;
  inputs_set?: string;
  dust_return_pubkey?: string;
  validate?: boolean;
  allow_unconfirmed_inputs?: boolean;
}

export interface ComposeResponse {
  rawtransaction: string;
  btc_in: number;
  btc_out: number;
  btc_change: number;
  btc_fee: number;
  data: string;
  params: any;
  name: string;
}

export interface BroadcastResponse {
  tx_hash: string;
}

export interface AssetInfo {
  asset: string;
  asset_id: string;
  asset_longname: string | null;
  issuer: string;
  owner: string;
  divisible: boolean;
  locked: boolean;
  supply: number;
  description: string;
  description_locked: boolean;
  first_issuance_block_index?: number;
  last_issuance_block_index?: number;
}

/**
 * Counterparty API service
 * Handles all interactions with the Counterparty protocol
 */
export class CounterpartyService {
  private apiBase: string;

  constructor(apiBase?: string) {
    this.apiBase = apiBase || API_BASE;
  }

  private async handleResponseProtocolHeaders(
    headers: unknown,
    endpoint: string
  ): Promise<void> {
    const { protocolStatus, requiredVersion } = extractProtocolHeaders(headers);
    if (!protocolStatus) {
      return;
    }

    if (protocolStatus === 'upgrade_pending') {
      const versionNote = requiredVersion ? ` (required version: ${requiredVersion})` : '';
      console.warn(
        `[Counterparty API] Protocol upgrade pending${versionNote} on ${endpoint}`
      );
      await notifyProtocolOnce(
        'counterparty-upgrade-pending',
        24 * 3600,
        `⚠️ Counterparty Core protocol upgrade pending${versionNote}`,
        'warning',
        {
          protocolStatus,
          ...(requiredVersion ? { requiredVersion } : {}),
          endpoint,
          apiBase: this.apiBase,
        }
      );
    } else if (protocolStatus === 'stale' || protocolStatus === 'bypassed') {
      warnOncePerIsolate(protocolStatus, endpoint, requiredVersion);
    }
  }

  /**
   * Make a request to the Counterparty API with retry for transient errors
   */
  private async request<T>(
    endpoint: string,
    method: 'GET' | 'POST' = 'GET',
    data?: any
  ): Promise<T> {
    const url = `${this.apiBase}${endpoint}`;
    const config: any = {
      method,
      url,
      timeout: 30000,
      headers: {
        'Content-Type': 'application/json',
      }
    };

    if (method === 'POST' && data) {
      config.data = data;
    }

    let lastError: Error | undefined;

    for (let attempt = 0; attempt <= API_RETRY.MAX_RETRIES; attempt++) {
      try {
        if (method === 'GET') config.url = freshCounterpartyUrl(url);
        if (attempt === 0) {
          console.log(`[Counterparty API] ${method} ${url}`);
          if (data) {
            console.log('[Counterparty API] Request body:', JSON.stringify(data, null, 2));
          }
        } else {
          console.log(`[Counterparty API] Retry ${attempt}/${API_RETRY.MAX_RETRIES} ${method} ${url}`);
        }

        const response = await axios(config);
        await this.handleResponseProtocolHeaders(response.headers, endpoint);

        if (response.data.error) {
          throw new Error(response.data.error.message || 'API error');
        }

        return response.data.result;
      } catch (error) {
        if (axios.isAxiosError(error)) {
          const status = error.response?.status;
          const { protocolStatus, requiredVersion: headerRequiredVersion } =
            extractProtocolHeaders(error.response?.headers);
          const protocolErrorCode = getProtocolErrorCode(error.response?.data);
          const dataRequiredVersion =
            typeof error.response?.data?.required_version === 'string' &&
            error.response.data.required_version.trim()
              ? error.response.data.required_version.trim()
              : undefined;
          const requiredVersion = headerRequiredVersion || dataRequiredVersion;

          if (protocolStatus === 'stale' || protocolStatus === 'bypassed') {
            warnOncePerIsolate(protocolStatus, endpoint, requiredVersion);
          }

          const isProtocolBlockedStatus =
            status === 503 &&
            (protocolStatus === 'incompatible' || protocolStatus === 'unknown');
          const isProtocolBlockedCode =
            protocolErrorCode === 'protocol_upgrade_required' ||
            protocolErrorCode === 'protocol_status_unknown';

          if (isProtocolBlockedStatus || isProtocolBlockedCode) {
            const effectiveStatus =
              protocolStatus === 'incompatible' || protocolStatus === 'unknown'
                ? protocolStatus
                : protocolErrorCode === 'protocol_upgrade_required'
                  ? 'incompatible'
                  : 'unknown';

            const detail =
              error.response?.data?.message ||
              (typeof error.response?.data?.error === 'object'
                ? error.response?.data?.error?.message
                : undefined) ||
              (typeof error.response?.data?.error === 'string'
                ? error.response?.data?.error
                : undefined) ||
              error.message;

            const versionPart = requiredVersion ? `, requiredVersion=${requiredVersion}` : '';
            const errorMessage =
              effectiveStatus === 'incompatible'
                ? `Counterparty protocol upgrade required (status=${effectiveStatus}${versionPart}): ${detail}`
                : `Counterparty protocol status unknown (status=${effectiveStatus}${versionPart}): ${detail}`;

            console.error('[Counterparty API] Protocol compatibility block (failing fast, no retry):', {
              status,
              protocolStatus: effectiveStatus,
              requiredVersion,
              errorCode: protocolErrorCode,
              endpoint,
              url: error.config?.url,
            });

            await notifyProtocolOnce(
              'counterparty-protocol-incompatible',
              6 * 3600,
              `🚨 Counterparty API blocked (${effectiveStatus}${requiredVersion ? `, required ${requiredVersion}` : ''})`,
              'critical',
              {
                protocolStatus: effectiveStatus,
                ...(requiredVersion ? { requiredVersion } : {}),
                ...(protocolErrorCode ? { errorCode: protocolErrorCode } : {}),
                httpStatus: status ?? 'unknown',
                endpoint,
                apiBase: this.apiBase,
              }
            );

            throw new CounterpartyProtocolError(errorMessage, effectiveStatus, requiredVersion, {
              httpStatus: status,
              errorCode: protocolErrorCode,
            });
          }

          const isRetryableStatus = status !== undefined &&
            (API_RETRY.RETRYABLE_STATUS_CODES as readonly number[]).includes(status);
          // Axios reports prematurely closed response bodies as ERR_BAD_RESPONSE.
          // In that case the upstream headers may still contain HTTP 200 even
          // though no complete response body was delivered.
          const isRetryableTransportError = status === undefined || status === 200;

          // Retry transient HTTP failures as well as aborted/failed transports.
          if ((isRetryableStatus || isRetryableTransportError) && attempt < API_RETRY.MAX_RETRIES) {
            const delay = Math.min(
              API_RETRY.BASE_DELAY * Math.pow(2, attempt),
              API_RETRY.MAX_DELAY
            );
            const failure = status !== undefined
              ? `${status} ${error.response?.statusText || ''}`.trim()
              : error.code || 'network error';
            console.warn(`[Counterparty API] ${failure} (${error.message}) - retrying in ${(delay / 1000).toFixed(1)}s...`);
            await new Promise(resolve => setTimeout(resolve, delay));
            lastError = new Error(`Counterparty API error: ${error.response?.data?.error?.message || error.message}`);
            continue;
          }

          console.error('[Counterparty API] Error response:', {
            status,
            statusText: error.response?.statusText,
            data: error.response?.data,
            url: error.config?.url
          });
          const errorMessage = error.response?.data?.error?.message || error.message;
          throw new Error(`Counterparty API error: ${errorMessage}`);
        }
        throw error;
      }
    }

    // All retries exhausted
    throw lastError || new Error('Counterparty API error: max retries exceeded');
  }

  /**
   * Get current block info
   */
  async getCurrentBlock(): Promise<Block> {
    const blocks = await this.request<Block[]>('/blocks?limit=1');
    return blocks[0];
  }

  /**
   * Get orders for an address with pagination support
   */
  async getOrdersByAddress(
    address: string,
    status: string = 'all',
    limit: number = 100,
    offset: number = 0
  ): Promise<Order[]> {
    const params = new URLSearchParams({
      status,
      verbose: 'true',  // Get asset_info with longnames
      limit: limit.toString(),
      offset: offset.toString(),
      sort: 'block_index:desc',
    });

    return this.request<Order[]>(`/addresses/${address}/orders?${params}`);
  }

  /**
   * Get order matches for a specific order
   */
  async getOrderMatches(orderHash: string): Promise<any[]> {
    const params = new URLSearchParams({
      verbose: 'true'
    });

    return this.request<any[]>(`/orders/${orderHash}/matches?${params}`);
  }

  /**
   * Get orders by asset (both buy and sell orders for this asset)
   */
  async getOrdersByAsset(asset: string, status: string = 'open'): Promise<Order[]> {
    const params = new URLSearchParams({
      status,
      verbose: 'true',
      limit: '1000'
    });
    
    return this.request<Order[]>(`/assets/${asset}/orders?${params}`);
  }

  /**
   * Get all filled XCPFOLIO orders
   */
  async getFilledXCPFOLIOOrders(address: string): Promise<Order[]> {
    const allOrders: Order[] = [];
    let offset = 0;
    const limit = 100;
    let hasMore = true;

    while (hasMore) {
      const orders = await this.getOrdersByAddress(address, 'filled', limit, offset);
      
      // Filter for XCPFOLIO.* subassets using longname or fallback
      const xcpfolioOrders = orders.filter(order => {
        const assetName = order.give_asset_info?.asset_longname || order.give_asset;
        return assetName.startsWith(ASSET_CONFIG.XCPFOLIO_PREFIX) && order.status === STATUS.FILLED;
      });

      allOrders.push(...xcpfolioOrders);

      // Check if we should continue
      if (orders.length < limit) {
        hasMore = false;
      } else {
        offset += limit;
      }
    }

    return allOrders;
  }

  /**
   * Get issuances for an asset
   */
  async getAssetIssuances(asset: string): Promise<Issuance[]> {
    const params = new URLSearchParams({
      verbose: 'true',  // Include block_time in response
      limit: '100',
    });

    return this.request<Issuance[]>(`/assets/${asset}/issuances?${params}`);
  }

  /**
   * Check if asset has been transferred to an address (confirmed or unconfirmed)
   */
  async isAssetTransferredTo(
    asset: string,
    toAddress: string,
    fromAddress: string
  ): Promise<boolean> {
    try {
      // addresses/events only covers confirmed events; mempool is checked separately below
      const params = new URLSearchParams({
        addresses: fromAddress,
        event_name: 'ASSET_ISSUANCE',
        verbose: 'true',
        limit: '500'
      });

      const response = await this.request<any[]>(
        `/addresses/events?${params.toString()}`,
        'GET'
      );

      // Look for a transfer of this asset to the buyer
      const hasTransfer = response.some(event => {
        const p = event.params;
        return p?.asset === asset &&
               p?.quantity === 0 && // Transfer (not issuance)
               p?.transfer_destination === toAddress;
      });

      if (hasTransfer) {
        console.log(`Found transfer: ${asset} -> ${toAddress} (confirmed)`);
        return true;
      }

      return this.hasUnconfirmedTransfer(asset, toAddress, fromAddress);
    } catch (error) {
      if (error instanceof CounterpartyProtocolError) {
        throw error;
      }
      console.error('Error checking for asset transfer:', error);
      // Fallback to original method
      const issuances = await this.getAssetIssuances(asset);
      return issuances.some(issuance => 
        issuance.transfer === true &&
        issuance.source === fromAddress &&
        issuance.issuer === toAddress
      );
    }
  }

  /**
   * Compose an issuance transfer transaction
   */
  async composeTransfer(
    source: string,
    asset: string,
    destination: string,
    feeRate: number,
    encoding: 'auto' | 'opreturn' | 'multisig' | 'pubkeyhash' = 'auto',
    validate: boolean = true  // Set to false for RBF transactions
  ): Promise<string> {
    // Build query parameters for issuance transfer
    const params = new URLSearchParams({
      asset,
      quantity: '0', // 0 for ownership transfer
      transfer_destination: destination,
      description: '', // Empty description for transfer
      sat_per_vbyte: feeRate.toString(),
      encoding,
      validate: validate.toString(),
      allow_unconfirmed_inputs: 'true'
    });

    // In v2 API, compose endpoints use query parameters
    const response = await this.request<ComposeResponse>(
      `/addresses/${source}/compose/issuance?${params.toString()}`,
      'GET'
    );

    return response.rawtransaction;
  }

  /**
   * Compose an issuance with full parameters
   */
  async composeIssuance(params: ComposeIssuanceParams): Promise<ComposeResponse> {
    // Extract source from params for v2 API path
    const { source, ...restParams } = params;
    return this.request<ComposeResponse>(`/addresses/${source}/compose/issuance`, 'POST', restParams);
  }

  /**
   * Broadcast a signed transaction
   */
  async broadcastTransaction(signedTx: string): Promise<string> {
    const response = await this.request<BroadcastResponse>(
      '/broadcast',
      'POST',
      { signed_tx: signedTx }
    );

    return response.tx_hash;
  }

  /**
   * Get asset info including ownership
   */
  async getAssetInfo(asset: string): Promise<AssetInfo> {
    return this.request<AssetInfo>(`/assets/${asset}`);
  }

  /**
   * Get address balances
   */
  async getAddressBalances(address: string): Promise<any[]> {
    return this.request<any[]>(`/addresses/${address}/balances`);
  }

  /**
   * Check if an order is valid and can be fulfilled
   */
  async validateOrder(order: Order): Promise<{
    valid: boolean;
    reason?: string;
    asset?: string;
  }> {
    try {
      // Check if the order is truly filled
      if (order.status !== STATUS.FILLED) {
        return { valid: false, reason: 'Order not filled' };
      }

      // Get the actual asset name from longname or fallback
      const xcpfolioAsset = order.give_asset_info?.asset_longname || order.give_asset;
      
      // Check if it's an XCPFOLIO asset
      if (!xcpfolioAsset.startsWith(ASSET_CONFIG.XCPFOLIO_PREFIX)) {
        return { valid: false, reason: 'Not an XCPFOLIO asset' };
      }

      // Extract the actual asset name
      const assetName = xcpfolioAsset.replace(ASSET_CONFIG.XCPFOLIO_PREFIX, '');

      // Check if the asset exists and we own it
      try {
        const assetInfo = await this.getAssetInfo(assetName);
        
        // Check if asset exists
        if (!assetInfo) {
          return { valid: false, reason: `Asset ${assetName} does not exist` };
        }

        // Return valid with asset name
        return { valid: true, asset: assetName };
        
      } catch (error) {
        return { valid: false, reason: `Asset ${assetName} validation failed: ${error instanceof Error ? error.message : String(error)}` };
      }

    } catch (error) {
      return { valid: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Get recent transfers for an address
   */
  async getRecentTransfers(
    address: string,
    limit: number = 100
  ): Promise<Issuance[]> {
    const params = new URLSearchParams({
      limit: limit.toString(),
      sort: 'block_index:desc',
    });

    const issuances = await this.request<Issuance[]>(
      `/addresses/${address}/issuances?${params}`
    );

    return issuances.filter(i => i.transfer === true);
  }

  /**
   * Get unconfirmed buy orders for XCPFOLIO assets from mempool
   * These are orders where someone is trying to buy an XCPFOLIO asset with XCP
   */
  async getMempoolBuyOrders(): Promise<any[]> {
    try {
      const params = new URLSearchParams({
        verbose: 'true'
      });
      
      const events = await this.request<any[]>(`/mempool/events/OPEN_ORDER?${params}`);
      
      // Filter for orders where someone is buying (getting) XCPFOLIO.* assets
      return events.filter(event => {
        const assetLongname = event.params?.get_asset_info?.asset_longname;
        const giveAsset = event.params?.give_asset;
        
        // Check if they're getting an XCPFOLIO asset and giving XCP
        return assetLongname && 
               assetLongname.startsWith(ASSET_CONFIG.XCPFOLIO_PREFIX) &&
               giveAsset === 'XCP';
      });
    } catch (error) {
      console.error('Error fetching mempool buy orders:', error);
      return [];
    }
  }

  /**
   * Get pending orders that might need fulfillment
   */
  async getPendingFulfillments(
    xcpfolioAddress: string,
    lastProcessedBlock?: number
  ): Promise<Order[]> {
    const orders = await this.getFilledXCPFOLIOOrders(xcpfolioAddress);
    
    if (lastProcessedBlock) {
      return orders.filter(o => o.block_index > lastProcessedBlock);
    }
    
    return orders;
  }

  /**
   * Get unconfirmed events from mempool for our address
   */
  async getMempoolTransfers(source: string): Promise<any[]> {
    try {
      // Use the addresses/mempool endpoint to get all unconfirmed events
      const params = new URLSearchParams({
        addresses: source,
        verbose: 'true'
      });
      
      const response = await this.request<any[]>(
        `/addresses/mempool?${params.toString()}`,
        'GET'
      );
      
      // Filter for asset issuance transfers (ownership changes)
      return response.filter(event => {
        return event.event === 'ASSET_ISSUANCE' &&
               event.params?.asset_events === 'transfer' &&
               event.params?.transfer === true;
      });
    } catch (error) {
      console.error('Error fetching mempool transfers:', error);
      return [];
    }
  }

  /**
   * Compose a DEX order transaction
   */
  async composeOrder(
    source: string,
    giveAsset: string,
    giveQuantity: number,
    getAsset: string,
    getQuantity: bigint,
    expiration: number,
    satPerVbyte: number,
    inputsSet?: string  // Optional: specify UTXOs to use (format: "txid:vout,txid:vout")
  ): Promise<string> {
    const params = new URLSearchParams({
      give_asset: giveAsset,
      give_quantity: giveQuantity.toString(),
      get_asset: getAsset,
      get_quantity: getQuantity.toString(),
      expiration: expiration.toString(),
      fee_required: '0',
      sat_per_vbyte: satPerVbyte.toString(),
      exclude_utxos_with_balances: 'true'
      // Note: removed allow_unconfirmed_inputs to avoid stale UTXO selection
    });

    // If inputs_set provided, use those specific UTXOs
    if (inputsSet) {
      params.set('inputs_set', inputsSet);
    }

    const response = await this.request<ComposeResponse>(
      `/addresses/${source}/compose/order?${params.toString()}`,
      'GET'
    );

    return response.rawtransaction;
  }

  /**
   * Get XCPFOLIO.* subasset balances for an address
   * Returns only assets with balance > 0 (meaning order expired or never listed)
   * Handles pagination for large portfolios (1000+ assets)
   */
  async getXcpfolioBalances(address: string): Promise<Map<string, number>> {
    const balances = new Map<string, number>();
    const limit = 1000;
    let offset = 0;
    let hasMore = true;

    while (hasMore) {
      const params = new URLSearchParams({
        limit: limit.toString(),
        offset: offset.toString(),
        verbose: 'true'
      });

      const data = await this.request<any[]>(`/addresses/${address}/balances?${params}`);

      for (const b of (data || [])) {
        // Only care about XCPFOLIO.* subassets with balance > 0
        if (b.asset_longname?.startsWith(ASSET_CONFIG.XCPFOLIO_PREFIX) && b.quantity > 0) {
          const name = b.asset_longname.replace(ASSET_CONFIG.XCPFOLIO_PREFIX, '');
          balances.set(name, b.quantity);
        }
      }

      // Check if we should continue
      if (!data || data.length < limit) {
        hasMore = false;
      } else {
        offset += limit;
      }
    }

    return balances;
  }

  /**
   * Get all confirmed open orders for an address
   * (unconfirmed orders come from getMempoolOrderAssets - callers combine both)
   * Returns Set of asset names that already have orders
   * Handles pagination for large portfolios (1000+ orders)
   */
  async getOpenOrderAssets(address: string): Promise<Set<string>> {
    const assets = new Set<string>();
    // Keep each verbose response small enough to avoid intermittent upstream
    // stream aborts while still walking every open order via pagination.
    const limit = 250;
    let offset = 0;
    let hasMore = true;

    while (hasMore) {
      const params = new URLSearchParams({
        status: 'open',
        verbose: 'true',
        limit: limit.toString(),
        offset: offset.toString()
      });

      const orders = await this.request<Order[]>(`/addresses/${address}/orders?${params}`);

      for (const order of (orders || [])) {
        const assetLongname = order.give_asset_info?.asset_longname;
        if (assetLongname?.startsWith(ASSET_CONFIG.XCPFOLIO_PREFIX)) {
          const name = assetLongname.replace(ASSET_CONFIG.XCPFOLIO_PREFIX, '');
          assets.add(name);
        }
      }

      // Check if we should continue
      if (!orders || orders.length < limit) {
        hasMore = false;
      } else {
        offset += limit;
      }
    }

    return assets;
  }

  /**
   * Get our most recently opened sell order for a specific asset (any status).
   * Used to detect deliberate delisting: if our latest order for the asset was
   * cancelled, it should not be re-listed automatically.
   *
   * Note: block_index on an order is when it was OPENED, so sorting by it
   * finds the most recently opened order, which is what we want here.
   */
  async getLatestSellOrder(giveAsset: string, source: string): Promise<Order | null> {
    // /assets/{asset}/orders returns an EMPTY list (not an error) for subasset
    // longnames - orders are only indexed under the numeric asset name, so
    // resolve the longname first (confirmed against Counterparty v11.2.0).
    const info = await this.getAssetInfo(giveAsset);

    const params = new URLSearchParams({
      status: 'all',
      verbose: 'true',
      limit: '1000'
    });

    const orders = await this.request<Order[]>(`/assets/${info.asset}/orders?${params}`);

    const ours = (orders || []).filter(o =>
      o.source === source &&
      (o.give_asset === info.asset || o.give_asset_info?.asset_longname === giveAsset)
    );

    if (ours.length === 0) {
      return null;
    }

    ours.sort((a, b) => (b.block_index - a.block_index) || (b.tx_index - a.tx_index));
    return ours[0];
  }

  /**
   * Get unconfirmed ORDER events from mempool for our address
   * This catches orders that are broadcast but not yet in the orders table
   */
  async getMempoolOrderAssets(address: string): Promise<Set<string>> {
    const assets = new Set<string>();

    try {
      const params = new URLSearchParams({
        addresses: address,
        verbose: 'true'
      });

      const events = await this.request<any[]>(`/addresses/mempool?${params}`);

      for (const event of (events || [])) {
        // Look for ORDER or OPEN_ORDER events
        if (event.event === 'OPEN_ORDER' || event.event === 'ORDER') {
          const assetLongname = event.params?.give_asset_info?.asset_longname || event.params?.give_asset;
          if (assetLongname?.startsWith(ASSET_CONFIG.XCPFOLIO_PREFIX)) {
            const name = assetLongname.replace(ASSET_CONFIG.XCPFOLIO_PREFIX, '');
            assets.add(name);
            console.log(`[Mempool] Found pending order for ${name}`);
          }
        }
      }
    } catch (error) {
      console.error('Error fetching mempool orders:', error);
    }

    return assets;
  }

  /**
   * Check if a transfer is already in mempool or confirmed
   */
  async hasUnconfirmedTransfer(asset: string, destination: string, source: string): Promise<boolean> {
    try {
      // Check mempool for unconfirmed transfers
      const mempoolTransfers = await this.getMempoolTransfers(source);
      
      const exists = mempoolTransfers.some(transfer => {
        return transfer.params?.asset === asset &&
               transfer.params?.issuer === destination;  // issuer is the new owner for transfers
      });
      
      if (exists) {
        console.log(`Found unconfirmed transfer in mempool: ${asset} -> ${destination}`);
        return true;
      }
      
      return false;
    } catch (error) {
      console.error('Error checking for unconfirmed transfer:', error);
      return false;
    }
  }
}
