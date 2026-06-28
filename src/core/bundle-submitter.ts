/**
 * BundleSubmitter — Handles submission of transactions and Jito bundles.
 *
 * Two submission paths:
 *   - **Devnet**: `sendRawTransaction()` via RPC with preflight checks.
 *   - **Mainnet**: POST Jito-compatible bundles to the Block Engine JSON-RPC
 *     endpoint (`sendBundle`), with structured error handling and retry logic
 *     for transient Block Engine failures.
 *
 * @module core/bundle-submitter
 */

import {
  Connection,
  VersionedTransaction,
} from '@solana/web3.js';
import bs58 from 'bs58';
import { createLogger, format, transports } from 'winston';

import type { StackConfig, BundleSubmission } from '../types.js';

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

const logger = createLogger({
  level: 'debug',
  format: format.combine(
    format.timestamp(),
    format.printf(({ timestamp, level, message, ...meta }) => {
      const extra = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
      return `${timestamp} [BundleSubmitter] ${level}: ${message}${extra}`;
    }),
  ),
  transports: [new transports.Console()],
});

// ---------------------------------------------------------------------------
// Jito Block Engine error types
// ---------------------------------------------------------------------------

/**
 * Known Jito Block Engine error codes.
 * https://jito-labs.gitbook.io/mev/searcher-resources/json-rpc-api
 */
const JITO_ERROR_CODES: Record<number, string> = {
  [-32000]: 'Bundle simulation failed',
  [-32001]: 'Internal error',
  [-32002]: 'Bundle rejected — tip too low',
  [-32003]: 'Bundle rejected — transactions conflict',
  [-32004]: 'Bundle rejected — too many bundles in flight',
  [-32005]: 'Bundle rejected — blockhash not found',
  [-32006]: 'Bundle rejected — slot expired',
};

// ---------------------------------------------------------------------------
// BundleSubmitter
// ---------------------------------------------------------------------------

/**
 * Submits signed transactions (devnet) or Jito bundles (mainnet) to the network.
 */
export class BundleSubmitter {
  private readonly connection: Connection;
  private readonly config: StackConfig;

  constructor(connection: Connection, config: StackConfig) {
    this.connection = connection;
    this.config = config;
    logger.info('BundleSubmitter initialised', {
      network: config.solanaNetwork,
      jitoEndpoint: config.jitoBlockEngineUrl,
    });
  }

  // -----------------------------------------------------------------------
  // Devnet: single transaction via RPC
  // -----------------------------------------------------------------------

  /**
   * Submit a signed transaction to the Solana cluster via RPC.
   * Used for devnet submissions.
   *
   * @param transaction - A fully-signed versioned transaction.
   * @param submission  - The BundleSubmission metadata.
   * @returns The base-58 encoded signature and the slot at submission time.
   */
  async submitTransaction(
    transaction: VersionedTransaction,
    submission: BundleSubmission,
  ): Promise<{ signature: string; slot: number }> {
    const serialized = transaction.serialize();
    const signature = bs58.encode(transaction.signatures[0]);

    logger.info('Submitting transaction via RPC', {
      bundleId: submission.bundleId,
      signature: signature.slice(0, 16) + '…',
      faultInjected: submission.faultInjected,
    });

    const submittedAt = Date.now();

    try {
      const txSignature = await this.connection.sendRawTransaction(serialized, {
        skipPreflight: false,
        preflightCommitment: 'confirmed',
        maxRetries: 0,
      });

      const slot = await this.connection.getSlot('confirmed');
      const elapsedMs = Date.now() - submittedAt;

      logger.info('Transaction accepted by RPC', {
        signature: txSignature,
        slot,
        elapsedMs,
      });

      return { signature: txSignature, slot };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      logger.error('Transaction submission failed', {
        signature,
        bundleId: submission.bundleId,
        error: msg,
      });
      throw error;
    }
  }

  // -----------------------------------------------------------------------
  // Mainnet: Jito bundle via Block Engine JSON-RPC
  // -----------------------------------------------------------------------

  /**
   * Submit a Jito-compatible bundle to the Block Engine.
   *
   * Sends an array of base-58-encoded signed transactions to the Jito Block
   * Engine's `sendBundle` JSON-RPC method. Includes:
   *  - Structured error handling with human-readable Jito error messages.
   *  - Automatic retry (up to 2 times) for transient Block Engine errors.
   *  - Detailed logging of the bundle lifecycle.
   *
   * @param transactions - Array of signed versioned transactions (payload + tip).
   * @param submission   - The BundleSubmission metadata.
   * @returns The bundle ID from the Block Engine (or our generated one).
   */
  async submitJitoBundle(
    transactions: VersionedTransaction[],
    submission: BundleSubmission,
  ): Promise<{ bundleId: string; slot: number }> {
    if (this.config.solanaNetwork !== 'mainnet-beta') {
      logger.warn('Jito bundle submission skipped — not on mainnet', {
        bundleId: submission.bundleId,
        network: this.config.solanaNetwork,
      });
      // Fallback: submit the payload tx (first in bundle) via RPC
      const result = await this.submitTransaction(transactions[0], submission);
      return { bundleId: submission.bundleId, slot: result.slot };
    }

    // Encode all transactions as base64
    const encodedTxs = transactions.map((tx) => Buffer.from(tx.serialize()).toString('base64'));

    logger.info('Submitting Jito bundle', {
      bundleId: submission.bundleId,
      txCount: transactions.length,
      tipLamports: submission.tipAmountLamports,
      tipAccount: submission.tipAccount.slice(0, 12) + '…',
      endpoint: this.config.jitoBlockEngineUrl,
    });

    const maxRetries = 2;
    let lastError: Error | null = null;

    // Rate limiting state
    if (!(this as any)._lastJitoSubmitTime) {
      (this as any)._lastJitoSubmitTime = 0;
    }

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        // Enforce 1 request per second per region
        const now = Date.now();
        const elapsedSinceLastSubmit = now - (this as any)._lastJitoSubmitTime;
        if (elapsedSinceLastSubmit < 1500) {
          const waitTime = 1500 - elapsedSinceLastSubmit;
          logger.info(`Throttling Jito request for ${waitTime}ms to respect 1 req/sec limit`);
          await new Promise(r => setTimeout(r, waitTime));
        }
        (this as any)._lastJitoSubmitTime = Date.now();

        const payload = {
          jsonrpc: '2.0',
          id: Date.now(),
          method: 'sendBundle',
          params: [encodedTxs, { encoding: 'base64' }],
        };

        const submittedAt = Date.now();

        const response = await fetch(this.config.jitoBlockEngineUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(15_000), // 15s timeout
        });

        const elapsedMs = Date.now() - submittedAt;

        // Handle HTTP-level errors
        if (!response.ok) {
          const body = await response.text().catch(() => '<empty>');
          const httpError = new Error(
            `Jito Block Engine HTTP ${response.status}: ${body.slice(0, 200)}`
          );

          // Retry on 429 (rate limit) and 5xx (server errors)
          if (response.status === 429 || response.status >= 500) {
            lastError = httpError;
            const delay = (attempt + 1) * 1500;
            logger.warn(`Jito HTTP error (attempt ${attempt + 1}), retrying in ${delay}ms`, {
              status: response.status,
              body: body.slice(0, 100),
            });
            await new Promise((r) => setTimeout(r, delay));
            continue;
          }

          throw httpError;
        }

        // Parse JSON-RPC response
        const result = (await response.json()) as {
          result?: string;
          error?: { code?: number; message: string };
        };

        // Handle JSON-RPC-level errors
        if (result.error) {
          const code = result.error.code ?? 0;
          const knownError = JITO_ERROR_CODES[code];
          const errorMsg = knownError
            ? `${knownError}: ${result.error.message}`
            : `Jito RPC error (${code}): ${result.error.message}`;

          const jitoError = new Error(errorMsg);

          // Transient errors: -32001 (internal), -32004 (too many bundles)
          const isTransient = code === -32001 || code === -32004;
          if (isTransient && attempt < maxRetries) {
            lastError = jitoError;
            const delay = (attempt + 1) * 2000;
            logger.warn(`Jito transient error (attempt ${attempt + 1}), retrying in ${delay}ms`, {
              code,
              message: result.error.message,
            });
            await new Promise((r) => setTimeout(r, delay));
            continue;
          }

          throw jitoError;
        }

        // Success — extract the returned bundle ID
        const returnedBundleId = result.result ?? submission.bundleId;
        const slot = await this.connection.getSlot('confirmed');

        logger.info('Jito bundle accepted by Block Engine', {
          returnedBundleId,
          ourBundleId: submission.bundleId,
          slot,
          elapsedMs,
          attempt: attempt + 1,
        });

        return { bundleId: returnedBundleId, slot };
      } catch (error: unknown) {
        lastError = error instanceof Error ? error : new Error(String(error));

        // Check for timeout / network errors that are retryable
        const isTimeoutOrNetwork =
          lastError.name === 'AbortError' ||
          lastError.message.includes('fetch failed') ||
          lastError.message.includes('ECONNREFUSED') ||
          lastError.message.includes('ECONNRESET');

        if (isTimeoutOrNetwork && attempt < maxRetries) {
          const delay = (attempt + 1) * 2000;
          logger.warn(`Jito network error (attempt ${attempt + 1}), retrying in ${delay}ms`, {
            error: lastError.message.slice(0, 100),
          });
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }

        // Non-retryable error — throw immediately
        if (!isTimeoutOrNetwork) {
          logger.error('Jito bundle submission failed (non-retryable)', {
            bundleId: submission.bundleId,
            error: lastError.message,
          });
          throw lastError;
        }
      }
    }

    // Exhausted all retries
    logger.error('Jito bundle submission failed after all retries', {
      bundleId: submission.bundleId,
      error: lastError?.message,
    });
    throw lastError || new Error('Jito bundle submission failed after retries');
  }

  // -----------------------------------------------------------------------
  // Bundle status check (optional — for polling bundle landing)
  // -----------------------------------------------------------------------

  /**
   * Check the status of a submitted Jito bundle.
   *
   * @param bundleId - The bundle ID returned by `submitJitoBundle()`.
   * @returns The bundle status from the Block Engine.
   */
  async getBundleStatus(bundleId: string): Promise<{
    status: 'landed' | 'pending' | 'failed' | 'unknown';
    slot?: number;
    error?: string;
  }> {
    if (this.config.solanaNetwork !== 'mainnet-beta') {
      return { status: 'unknown' };
    }

    try {
      const payload = {
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'getBundleStatuses',
        params: [[bundleId]],
      };

      const response = await fetch(this.config.jitoBlockEngineUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });

      if (!response.ok) {
        return { status: 'unknown', error: `HTTP ${response.status}` };
      }

      const result = (await response.json()) as {
        result?: { value: Array<{
          bundle_id: string;
          transactions: string[];
          slot: number;
          confirmation_status: string;
          err?: { InstructionError?: unknown };
        }> };
        error?: { message: string };
      };

      if (result.error || !result.result?.value?.length) {
        return { status: 'unknown', error: result.error?.message };
      }

      const bundleInfo = result.result.value.find(
        (b) => b.bundle_id === bundleId
      );

      if (!bundleInfo) {
        return { status: 'pending' };
      }

      if (bundleInfo.err) {
        return {
          status: 'failed',
          slot: bundleInfo.slot,
          error: JSON.stringify(bundleInfo.err),
        };
      }

      const confirmStatus = bundleInfo.confirmation_status;
      if (confirmStatus === 'finalized' || confirmStatus === 'confirmed') {
        return { status: 'landed', slot: bundleInfo.slot };
      }

      return { status: 'pending', slot: bundleInfo.slot };
    } catch (err) {
      return {
        status: 'unknown',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
