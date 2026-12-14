import { Transaction, p2pkh, SigHash } from '@scure/btc-signer';
import { hexToBytes, bytesToHex } from '@noble/hashes/utils';
import { sha256 } from '@noble/hashes/sha256';
import * as secp256k1 from 'secp256k1';
import { base58check } from '@scure/base';
import axios from 'axios';
import type { ConfirmationStatus } from './chain-read';
import { API_CONFIG, TX_SIZE, TIME, TX_LIMITS } from '../constants';

export const TXID_HEX_REGEX = /^[a-f0-9]{64}$/i;

export class InvalidTransactionIdError extends Error {
  constructor(public readonly txid: string) {
    super(`Invalid Bitcoin transaction id: ${txid}`);
    this.name = 'InvalidTransactionIdError';
  }
}

export interface UTXO {
  txid: string;
  vout: number;
  status: {
    confirmed: boolean;
    block_height?: number;
    block_hash?: string;
    block_time?: number;
  };
  value: number;
}

export interface FeeRates {
  fastestFee: number;
  halfHourFee: number;
  hourFee: number;
  economyFee: number;
  minimumFee: number;
}

export interface MempoolBlock {
  blockSize: number;
  blockVSize: number;
  nTx: number;
  totalFees: number;
  medianFee: number;
  feeRange: number[];
}

export interface SignedTransaction {
  hex: string;
  txid: string;
  fee: number;
  vsize: number;
}

const MEMPOOL_API = process.env.MEMPOOL_API || API_CONFIG.MEMPOOL.DEFAULT_URL;
const COUNTERPARTY_API = process.env.COUNTERPARTY_API || API_CONFIG.COUNTERPARTY.DEFAULT_URL;

/**
 * Convert WIF private key to hex
 * For mainnet P2PKH addresses (starting with 1)
 */
function wifToPrivateKey(wif: string): string {
  try {
    // Decode base58check
    const decoded = base58check(sha256).decode(wif);
    
    // First byte is version (0x80 for mainnet, 0xef for testnet)
    // Last byte might be compression flag (0x01)
    const hasCompressionFlag = decoded.length === 34;
    
    // Extract private key (32 bytes)
    const privateKey = decoded.slice(1, 33);
    
    return bytesToHex(privateKey);
  } catch (error) {
    throw new Error(`Invalid WIF private key: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Bitcoin service for P2PKH addresses
 * Handles transaction signing, broadcasting, and fee management
 */
export class BitcoinService {
  private isTestnet: boolean;

  constructor(network: 'mainnet' | 'testnet' = 'mainnet') {
    this.isTestnet = network === 'testnet';
  }

  /**
   * Get current block height from mempool.space
   */
  async getCurrentBlockHeight(): Promise<number> {
    try {
      const response = await axios.get<number>(`${MEMPOOL_API}/blocks/tip/height`);
      return response.data;
    } catch (error) {
      console.error('Error fetching block height:', error);
      throw new Error('Failed to fetch block height');
    }
  }

  /**
   * Fetch UTXOs for a given address
   */
  async fetchUTXOs(address: string): Promise<UTXO[]> {
    try {
      const response = await axios.get<UTXO[]>(`${MEMPOOL_API}/address/${address}/utxo`);
      return response.data;
    } catch (error) {
      console.error(`Error fetching UTXOs for address ${address}:`, error);
      throw new Error('Failed to fetch UTXOs');
    }
  }

  /**
   * Format UTXOs for Counterparty API inputs_set parameter
   */
  formatInputsSet(utxos: UTXO[]): string {
    return utxos.map(utxo => `${utxo.txid}:${utxo.vout}`).join(',');
  }

  /**
   * Fetch raw transaction hex
   */
  async fetchRawTransaction(txid: string): Promise<string> {
    try {
      // Try Counterparty API first
      const response = await axios.get<{ result: any }>(
        `${COUNTERPARTY_API}/bitcoin/transactions/${txid}`
      );
      
      if (response.data?.result?.hex) {
        return response.data.result.hex;
      }
      
      // Fallback to mempool.space
      const mempoolResponse = await axios.get(`${MEMPOOL_API}/tx/${txid}/hex`);
      return mempoolResponse.data;
    } catch (error) {
      console.error(`Error fetching raw transaction for ${txid}:`, error);
      throw new Error(`Failed to fetch raw transaction: ${txid}`);
    }
  }

  /**
   * Get recommended fee rates
   */
  async getFeeRates(): Promise<FeeRates> {
    try {
      const response = await axios.get<FeeRates>(`${MEMPOOL_API}/v1/fees/recommended`);
      return response.data;
    } catch (error) {
      console.warn('Failed to fetch fee rates, using fallback');
      return {
        fastestFee: 20,
        halfHourFee: 15,
        hourFee: 10,
        economyFee: 5,
        minimumFee: 1
      };
    }
  }

  /**
   * Get optimal fee rate for 1-block confirmation target
   */
  async getOptimalFeeRate(): Promise<number> {
    const fees = await this.getFeeRates();
    // Target 1-block confirmation
    return fees.fastestFee;
  }

  /**
   * Get actual minimum fee rate from mempool-blocks endpoint.
   *
   * Goal: pay as little as possible when the mempool is quiet (sub-1 sat/vB is
   * fine and intentional), but DON'T fall behind the live mempool floor when
   * there's a real backlog — otherwise our tx sits at the back of the queue and
   * can stall or get evicted as the mempool grows.
   *
   * Strategy:
   * - 0 projected blocks (empty mempool): use the hard floor.
   * - 1 projected block (≤ ~1 block of backlog): use that block's minimum fee
   *   plus a small buffer — already a near-term inclusion rate.
   * - 2+ projected blocks (genuine backlog): take the same base estimate but
   *   floor it at mempool.space's low-priority `economyFee` so we track the live
   *   floor instead of lowballing the furthest-out projected block.
   */
  async getActualMinimumFeeRate(): Promise<number> {
    const HARD_FLOOR = TX_LIMITS.MIN_FEE_RATE_FLOOR; // sat/vB

    try {
      const response = await axios.get<MempoolBlock[]>(`${MEMPOOL_API}/v1/fees/mempool-blocks`);
      const blocks = response.data;

      // Mempool essentially empty — cheapest possible.
      if (!blocks || blocks.length === 0) {
        return HARD_FLOOR;
      }

      // Base estimate: lowest fee in the last projected block + 10% buffer.
      // feeRange is [min, 10th, 25th, 50th, 75th, 90th, max]
      const lastBlock = blocks[blocks.length - 1];
      const minFee = lastBlock.feeRange?.[0];
      let rate = (minFee !== undefined && minFee > 0) ? minFee * 1.1 : HARD_FLOOR;

      // Backlog of more than one block → the back-of-queue rate above is too low
      // to keep up. Floor at the live low-priority economyFee.
      if (blocks.length > 1) {
        try {
          const fees = await this.getFeeRates();
          if (fees.economyFee > 0) {
            rate = Math.max(rate, fees.economyFee);
          }
        } catch {
          // economyFee unavailable — keep the base estimate
        }
      }

      return Math.max(rate, HARD_FLOOR);
    } catch (error) {
      console.warn('Failed to fetch mempool-blocks, using fallback fee rate');
      return 1;
    }
  }

  /**
   * Sign a raw transaction for P2PKH address
   */
  async signTransaction(
    rawTransaction: string,
    sourceAddress: string,
    privateKeyWIF: string,
    sequenceNumber: number = 0xfffffffd  // RBF enabled by default
  ): Promise<SignedTransaction> {
    try {
      // Convert WIF to hex
      const privateKeyHex = wifToPrivateKey(privateKeyWIF);
      const privateKeyBytes = hexToBytes(privateKeyHex);
      const pubkeyBytes = secp256k1.publicKeyCreate(privateKeyBytes, true); // compressed
      
      // Create P2PKH payment script
      const payment = p2pkh(pubkeyBytes);

      // Fetch UTXOs for the address with retry
      let utxos = await this.fetchUTXOs(sourceAddress);
      if (!utxos || utxos.length === 0) {
        await new Promise(resolve => setTimeout(resolve, TIME.SECOND));
        utxos = await this.fetchUTXOs(sourceAddress);
        if (!utxos || utxos.length === 0) {
          throw new Error('No UTXOs found for source address');
        }
      }

      // Parse the raw transaction
      const rawTxBytes = hexToBytes(rawTransaction);
      const parsedTx = Transaction.fromRaw(rawTxBytes, {
        allowUnknownInputs: true,
        allowUnknownOutputs: true,
        allowLegacyWitnessUtxo: true,
        disableScriptCheck: true
      });

      // Create new transaction for signing
      const tx = new Transaction({
        allowUnknownInputs: true,
        allowUnknownOutputs: true,
        allowLegacyWitnessUtxo: true,
        disableScriptCheck: true
      });

      // Process inputs
      let totalIn = 0;
      for (let i = 0; i < parsedTx.inputsLength; i++) {
        const input = parsedTx.getInput(i);
        if (!input?.txid || input.index === undefined) {
          throw new Error(`Invalid input at index ${i}`);
        }

        const txidHex = bytesToHex(input.txid);
        const utxo = utxos.find(u => u.txid === txidHex && u.vout === input.index);
        
        if (!utxo) {
          // Try fetching fresh UTXOs once more
          console.warn(`UTXO not found for ${txidHex}:${input.index}, retrying...`);
          await new Promise(resolve => setTimeout(resolve, TIME.SECOND));
          const freshUtxos = await this.fetchUTXOs(sourceAddress);
          const freshUtxo = freshUtxos.find(u => u.txid === txidHex && u.vout === input.index);
          
          if (!freshUtxo) {
            throw new Error(`UTXO not found for input ${i}: ${txidHex}:${input.index}`);
          }
          utxos = freshUtxos;
        }

        // Fetch the previous transaction for P2PKH
        const rawPrevTx = await this.fetchRawTransaction(txidHex);
        
        // Add input with nonWitnessUtxo for P2PKH
        tx.addInput({
          txid: input.txid,
          index: input.index,
          sequence: sequenceNumber,  // Use provided sequence (RBF enabled)
          sighashType: SigHash.ALL,
          nonWitnessUtxo: hexToBytes(rawPrevTx)
        });

        const foundUtxo = utxos.find(u => u.txid === txidHex && u.vout === input.index);
        if (foundUtxo) {
          totalIn += foundUtxo.value;
        }
      }

      // Add outputs
      let totalOut = 0;
      for (let i = 0; i < parsedTx.outputsLength; i++) {
        const output = parsedTx.getOutput(i);
        tx.addOutput({
          script: output.script,
          amount: output.amount,
        });
        totalOut += Number(output.amount);
      }

      // Sign and finalize
      tx.sign(privateKeyBytes);
      tx.finalize();

      // Get signed hex and calculate metadata
      const signedHex = tx.hex;
      const vsize = Math.ceil(signedHex.length / 2);
      const fee = totalIn - totalOut;

      // Calculate txid (double SHA256 of raw tx, reversed)
      const txBytes = hexToBytes(signedHex);
      const hash1 = sha256(txBytes);
      const hash2 = sha256(hash1);
      const txid = bytesToHex(hash2.reverse());

      return {
        hex: signedHex,
        txid,
        fee,
        vsize
      };
    } catch (error) {
      console.error('Error signing transaction:', error);
      throw new Error(`Failed to sign transaction: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Broadcast a signed transaction with multiple endpoints
   */
  async broadcastTransaction(signedTxHex: string): Promise<string> {
    const endpoints = [
      {
        name: 'counterparty',
        url: `${COUNTERPARTY_API}/bitcoin/transactions?signedhex=${encodeURIComponent(signedTxHex)}`,
        method: 'GET' as const,
        extractTxid: (response: any) => response.data?.result
      },
      {
        name: 'mempool',
        url: `${MEMPOOL_API}/tx`,
        method: 'POST' as const,
        data: signedTxHex,
        headers: { 'Content-Type': 'text/plain' },
        extractTxid: (response: any) => response.data
      },
      {
        name: 'blockstream',
        url: `${API_CONFIG.BLOCKSTREAM.DEFAULT_URL}/tx`,
        method: 'POST' as const,
        data: signedTxHex,
        headers: { 'Content-Type': 'text/plain' },
        extractTxid: (response: any) => response.data
      }
    ];

    let lastError: Error | null = null;

    for (const endpoint of endpoints) {
      try {
        const config: any = {
          method: endpoint.method,
          url: endpoint.url,
          headers: endpoint.headers || {}
        };

        if (endpoint.data) {
          config.data = endpoint.data;
        }

        const response = await axios(config);
        const txid = endpoint.extractTxid(response);
        
        if (txid) {
          console.log(`Transaction broadcast successful via ${endpoint.name}: ${txid}`);
          return txid;
        }
      } catch (error) {
        lastError = error as Error;
        
        // Check for "already in mempool" type errors
        if (axios.isAxiosError(error) && error.response?.data) {
          const errorMsg = JSON.stringify(error.response.data).toLowerCase();
          if (errorMsg.includes('already') || errorMsg.includes('mempool')) {
            // Try to extract txid from error message
            const match = errorMsg.match(/[a-f0-9]{64}/);
            if (match) {
              console.log(`Transaction already in mempool: ${match[0]}`);
              return match[0];
            }
          }
          
          // Log the actual error response for debugging
          console.error(`Failed to broadcast via ${endpoint.name}:`, {
            status: error.response.status,
            statusText: error.response.statusText,
            error: error.response.data
          });
        } else {
          console.error(`Failed to broadcast via ${endpoint.name}:`, error instanceof Error ? error.message : String(error));
        }
      }
    }

    throw new Error(`Failed to broadcast transaction: ${lastError?.message || 'Unknown error'}`);
  }

  /**
   * Check if a transaction is in the mempool
   */
  async isInMempool(txid: string): Promise<boolean> {
    try {
      const response = await axios.get(`${MEMPOOL_API}/tx/${txid}`);
      return response.data && !response.data.status?.confirmed;
    } catch (error) {
      return false;
    }
  }

  /**
   * Get the count of unconfirmed transactions for an address
   */
  async getUnconfirmedTxCount(address: string): Promise<number> {
    try {
      // Get all transactions for the address
      const response = await axios.get(`${MEMPOOL_API}/address/${address}/txs`);
      const txs = response.data || [];
      
      // Count unconfirmed transactions
      return txs.filter((tx: any) => !tx.status?.confirmed).length;
    } catch (error) {
      console.error('Error getting unconfirmed tx count:', error);
      return 0;
    }
  }

  /**
   * Check if address has too many unconfirmed transactions
   */
  async hasReachedMempoolLimit(address: string, limit: number = 25): Promise<boolean> {
    const count = await this.getUnconfirmedTxCount(address);
    return count >= limit;
  }

  /**
   * Get transaction details
   */
  async getTransaction(txid: string): Promise<any> {
    try {
      const response = await axios.get(`${MEMPOOL_API}/tx/${txid}`);
      return response.data;
    } catch (error) {
      throw new Error(`Transaction not found: ${txid}`);
    }
  }

  async getCanonicalBlockHash(height: number): Promise<string | null> {
    try {
      const response = await axios.get<string>(`${MEMPOOL_API}/block-height/${height}`, { timeout: 15000 });
      const hash = response.data.trim();
      if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid Bitcoin block hash');
      return hash;
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === 404) return null;
      throw error;
    }
  }

  async getConfirmationStatus(txid: string): Promise<ConfirmationStatus | null> {
    if (!TXID_HEX_REGEX.test(txid)) {
      throw new InvalidTransactionIdError(txid);
    }
    try {
      const response = await axios.get<ConfirmationStatus>(`${MEMPOOL_API}/tx/${txid}/status`, { timeout: 15000 });
      if (typeof response.data?.confirmed !== 'boolean') throw new Error('Invalid transaction status');
      return response.data;
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === 404) return null;
      if (axios.isAxiosError(error) && error.response?.status === 400) throw new InvalidTransactionIdError(txid);
      throw error;
    }
  }

  /**
   * Estimate transaction fee for P2PKH
   * P2PKH: ~148 bytes per input, ~34 bytes per output, ~10 bytes overhead
   */
  async estimateFee(
    numInputs: number,
    numOutputs: number,
    feeRate?: number
  ): Promise<number> {
    if (!feeRate) {
      feeRate = await this.getOptimalFeeRate();
    }

    const estimatedSize = TX_SIZE.OVERHEAD + (TX_SIZE.INPUT * numInputs) + (TX_SIZE.OUTPUT * numOutputs);
    return Math.ceil(estimatedSize * feeRate);
  }
}
