/**
 * SlotMonitor — Monitors Solana slot progression via Yellowstone gRPC streaming
 * with RPC polling fallback.
 *
 * When a Yellowstone gRPC endpoint is configured, uses a bidirectional gRPC
 * stream for near-zero-latency slot updates. Falls back to RPC polling when
 * gRPC is unavailable.
 *
 * Tracks network conditions including skip rate (from a rolling window of
 * recent slots) and priority fee percentiles (from getRecentPrioritizationFees).
 *
 * @module core/slot-monitor
 */

import { EventEmitter } from 'node:events';
import { Connection } from '@solana/web3.js';
import YellowstoneGrpc from '@triton-one/yellowstone-grpc';
import winston from 'winston';
import type { StackConfig, SlotInfo, NetworkConditions } from '../types.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default polling interval in milliseconds (~1 slot time). */
const DEFAULT_POLL_INTERVAL_MS = 2000;

/** Maximum number of recent slots kept in the rolling window. */
const ROLLING_WINDOW_SIZE = 100;

/** Initial backoff delay for reconnection (ms). */
const INITIAL_BACKOFF_MS = 500;

/** Maximum backoff delay for reconnection (ms). */
const MAX_BACKOFF_MS = 30_000;

/** Backoff multiplier per consecutive failure. */
const BACKOFF_MULTIPLIER = 2;

/** gRPC keepalive interval (ms). */
const GRPC_KEEPALIVE_MS = 10_000;

/** gRPC connect timeout (ms). */
const GRPC_CONNECT_TIMEOUT_MS = 10_000;

/** Maximum gRPC message size (64 MB). */
const GRPC_MAX_MESSAGE_SIZE = 64 * 1024 * 1024;

// ---------------------------------------------------------------------------
// SlotMonitor
// ---------------------------------------------------------------------------

/**
 * Monitors Solana slot progression using Yellowstone gRPC (primary)
 * or RPC polling (fallback).
 *
 * @example
 * ```ts
 * const monitor = new SlotMonitor(connection, config);
 * monitor.on('slot:new', (info) => console.log('New slot', info.slot));
 * await monitor.start();
 * ```
 *
 * @fires SlotMonitor#slot:new     - Emitted for every new processed slot.
 * @fires SlotMonitor#slot:confirmed - Emitted when a slot reaches confirmed.
 * @fires SlotMonitor#slot:finalized - Emitted when a slot reaches finalized.
 */
export class SlotMonitor extends EventEmitter {
  // ---- dependencies -------------------------------------------------------
  private readonly connection: Connection;
  private readonly config: StackConfig;
  private readonly logger: winston.Logger;

  // ---- state --------------------------------------------------------------

  /** Latest observed slot at the *processed* commitment level. */
  public currentSlot = 0;

  /** Latest observed slot at the *confirmed* commitment level. */
  public latestConfirmedSlot = 0;

  /** Latest observed slot at the *finalized* commitment level. */
  public latestFinalizedSlot = 0;

  /** Rolling window of recent processed slots for skip-rate calculation. */
  public readonly recentSlots: number[] = [];

  /** Whether Yellowstone gRPC is connected and streaming. */
  public grpcAvailable = false;

  // ---- internals ----------------------------------------------------------
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private consecutiveFailures = 0;
  private readonly pollIntervalMs: number;

  // Cached priority-fee data (refreshed periodically)
  private cachedAvgFee = 0;
  private cachedMedianFee = 0;
  private cachedP75Fee = 0;
  private lastFeeRefreshTime = 0;

  // gRPC stream reference
  private grpcStream: any = null;
  private grpcClient: any = null;

  /**
   * Create a new SlotMonitor.
   *
   * @param connection - Solana JSON-RPC connection.
   * @param config     - Stack-wide configuration.
   * @param pollIntervalMs - Polling interval override (defaults to 400 ms).
   */
  constructor(
    connection: Connection,
    config: StackConfig,
    pollIntervalMs: number = DEFAULT_POLL_INTERVAL_MS,
  ) {
    super();
    this.connection = connection;
    this.config = config;
    this.pollIntervalMs = pollIntervalMs;

    this.logger = winston.createLogger({
      level: config.logLevel ?? 'info',
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.printf(({ timestamp, level, message, ...meta }) => {
          const extra = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
          return `${timestamp} [SlotMonitor] ${level}: ${message}${extra}`;
        }),
      ),
      transports: [new winston.transports.Console()],
    });
  }

  // =========================================================================
  // Lifecycle
  // =========================================================================

  /**
   * Start the slot monitoring.
   *
   * Attempts Yellowstone gRPC first if configured, falls back to RPC polling.
   */
  async start(): Promise<void> {
    if (this.running) {
      this.logger.warn('SlotMonitor already running — ignoring duplicate start()');
      return;
    }

    this.running = true;

    // Try to start gRPC streaming first
    if (this.config.yellowstoneGrpcEndpoint) {
      try {
        await this.startGrpcStream();
        this.logger.info('Yellowstone gRPC streaming active');
        // Also start a slow RPC poll for priority fees (every 5 seconds)
        this.pollTimer = setInterval(() => {
          void this.refreshPriorityFees();
        }, 5000);
        return;
      } catch (err) {
        this.logger.warn(`Failed to start gRPC stream, falling back to RPC polling: ${(err as Error).message}`);
        this.grpcAvailable = false;
      }
    }

    // Fallback: RPC polling
    this.logger.info('Starting RPC polling mode', { pollIntervalMs: this.pollIntervalMs });
    await this.poll();

    this.pollTimer = setInterval(() => {
      void this.poll();
    }, this.pollIntervalMs);
  }

  /**
   * Stop monitoring and clean up resources.
   */
  stop(): void {
    if (!this.running) return;

    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }

    // Close gRPC stream
    if (this.grpcStream) {
      try {
        this.grpcStream.cancel();
      } catch (_) {
        // ignore cleanup errors
      }
      this.grpcStream = null;
    }
    this.grpcAvailable = false;

    this.logger.info('SlotMonitor stopped');
  }

  // =========================================================================
  // Yellowstone gRPC Streaming
  // =========================================================================

  /**
   * Connect to Yellowstone gRPC and subscribe to slot updates.
   */
  private async startGrpcStream(): Promise<void> {
    let endpoint = this.config.yellowstoneGrpcEndpoint!;
    const token = this.config.yellowstoneGrpcToken || undefined;

    // Normalize endpoint: strip trailing slashes
    endpoint = endpoint.replace(/\/+$/, '');

    this.logger.info(`Connecting to Yellowstone gRPC: ${endpoint}`);

    // Create the client — handle CJS/ESM interop
    const ClientClass = (YellowstoneGrpc as any).default || YellowstoneGrpc;
    this.grpcClient = new ClientClass(endpoint, token, {
      // v5 SDK uses camelCase channel options
      grpcHttp2KeepAliveInterval: GRPC_KEEPALIVE_MS,
      grpcKeepAliveTimeout: GRPC_KEEPALIVE_MS,
      grpcKeepAliveWhileIdle: true,
      grpcConnectTimeout: GRPC_CONNECT_TIMEOUT_MS,
      grpcMaxDecodingMessageSize: GRPC_MAX_MESSAGE_SIZE,
      grpcTcpNodelay: true,
    });

    // Connect the client first
    this.logger.debug('Calling gRPC connect()...');
    try {
      await this.grpcClient.connect();
    } catch (err) {
      const msg = (err as Error).message || String(err);
      this.logger.error(`gRPC connect() failed: ${msg}`);
      throw new Error(`gRPC connect failed: ${msg}`);
    }
    this.logger.debug('gRPC connect() succeeded');

    // Verify connection with a ping
    try {
      const pong = await this.grpcClient.ping(1);
      this.logger.info('gRPC connection verified via ping', { pong: JSON.stringify(pong) });
    } catch (err) {
      this.logger.warn(`gRPC ping failed (non-fatal): ${(err as Error).message}`);
    }

    // Open a bidirectional subscribe stream
    this.logger.debug('Opening gRPC subscribe stream...');
    const stream = await this.grpcClient.subscribe();
    this.grpcStream = stream;

    // Build the subscription request EXACTLY as required by Alchemy
    const request = {
      slots: { slots: {} },
      commitment: 1,
      accounts: {},
      transactions: {},
      blocks: {},
      blocksMeta: {},
      entry: {},
      transactionsStatus: {},
      accountsDataSlice: []
    };

    // Send subscription request
    await new Promise<void>((resolve, reject) => {
      stream.write(request, (err: any) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });

    this.grpcAvailable = true;
    this.logger.info('Yellowstone gRPC subscription active');

    // Handle incoming data
    stream.on('data', (update: any) => {
      try {
        if (update.ping) {
          // Reply to server pings to keep connection alive (must include empty objects to prevent v5 encode crash)
          stream.write({
            slots: {},
            accounts: {},
            transactions: {},
            transactionsStatus: {},
            blocks: {},
            blocksMeta: {},
            entry: {},
            commitment: 1,
            accountsDataSlice: [],
            ping: { id: update.ping.id || 1 },
          });
        }
        if (update.slot) {
          this.logger.debug(`[gRPC] Received slot: ${update.slot.slot}`);
        }
        this.handleGrpcUpdate(update);
      } catch (err) {
        this.logger.error(`Error handling gRPC update: ${(err as Error).message}`);
      }
    });

    stream.on('error', (err: any) => {
      this.logger.error(`gRPC stream error: ${err.message}`);
      this.grpcAvailable = false;

      // Attempt reconnection
      if (this.running) {
        this.logger.info('Attempting gRPC reconnection in 3 seconds...');
        setTimeout(() => {
          if (this.running) {
            void this.startGrpcStream().catch((e) => {
              this.logger.error(`gRPC reconnection failed: ${(e as Error).message}`);
              // Fall back to RPC polling
              this.logger.info('Falling back to RPC polling');
              this.pollTimer = setInterval(() => void this.poll(), this.pollIntervalMs);
            });
          }
        }, 3000);
      }
    });

    stream.on('end', () => {
      this.logger.warn('gRPC stream ended');
      this.grpcAvailable = false;
    });
  }

  /**
   * Process a single update from the Yellowstone gRPC stream.
   */
  private handleGrpcUpdate(update: any): void {
    // Handle slot updates
    if (update.slot) {
      const slot = Number(update.slot.slot);
      const status = update.slot.status;
      const now = Date.now();

      // status values from gRPC:
      // 0 = PROCESSED, 1 = CONFIRMED, 2 = FINALIZED
      if (status === 0 || status === 'SLOT_UPDATE_STATUS_PROCESSED') {
        if (slot > this.currentSlot) {
          const prevSlot = this.currentSlot;
          this.currentSlot = slot;
          this.pushRecentSlot(slot);

          const info: SlotInfo = {
            slot,
            timestamp: now,
            parent: prevSlot,
            status: 'processed',
          };
          this.emit('slot:new', info);
        }
      } else if (status === 1 || status === 'SLOT_UPDATE_STATUS_CONFIRMED') {
        if (slot > this.latestConfirmedSlot) {
          this.latestConfirmedSlot = slot;

          const info: SlotInfo = {
            slot,
            timestamp: now,
            parent: slot - 1,
            status: 'confirmed',
          };
          this.emit('slot:confirmed', info);
        }
      } else if (status === 2 || status === 'SLOT_UPDATE_STATUS_FINALIZED' || status === 'SLOT_UPDATE_STATUS_ROOTED') {
        if (slot > this.latestFinalizedSlot) {
          this.latestFinalizedSlot = slot;

          const info: SlotInfo = {
            slot,
            timestamp: now,
            parent: slot - 1,
            status: 'finalized',
          };
          this.emit('slot:finalized', info);
        }
      }
    }

    // Handle ping — respond with pong
    if (update.pong) {
      // Connection is alive, no action needed
    }
  }

  // =========================================================================
  // RPC Polling (fallback)
  // =========================================================================

  /**
   * Single poll cycle — fetches slots at each commitment level and emits
   * events when values change. On RPC failure, backs off exponentially.
   */
  private pollCount = 0;

  private async poll(): Promise<void> {
    try {
      this.pollCount++;

      // Primary poll: just get confirmed slot (1 RPC call)
      const confirmedSlot = await this.connection.getSlot('confirmed');

      // Reset backoff on success.
      this.consecutiveFailures = 0;

      const now = Date.now();

      // Use confirmed slot as a proxy for processed slot too
      if (confirmedSlot > this.currentSlot) {
        const prevSlot = this.currentSlot;
        this.currentSlot = confirmedSlot;
        this.pushRecentSlot(confirmedSlot);

        const info: SlotInfo = {
          slot: confirmedSlot,
          timestamp: now,
          parent: prevSlot,
          status: 'processed',
        };
        this.emit('slot:new', info);
      }

      // Update confirmed
      if (confirmedSlot > this.latestConfirmedSlot) {
        this.latestConfirmedSlot = confirmedSlot;

        const info: SlotInfo = {
          slot: confirmedSlot,
          timestamp: now,
          parent: confirmedSlot - 1,
          status: 'confirmed',
        };
        this.emit('slot:confirmed', info);
      }

      // Fetch finalized slot less frequently (every 5th poll) to save RPC calls
      if (this.pollCount % 5 === 0) {
        try {
          const finalizedSlot = await this.connection.getSlot('finalized');
          if (finalizedSlot > this.latestFinalizedSlot) {
            this.latestFinalizedSlot = finalizedSlot;

            const info: SlotInfo = {
              slot: finalizedSlot,
              timestamp: now,
              parent: finalizedSlot - 1,
              status: 'finalized',
            };
            this.emit('slot:finalized', info);
          }
        } catch {
          // Non-critical, will retry on next 5th poll
        }
      }

      // Fee refresh is handled by getNetworkConditions throttle — no need here
    } catch (err) {
      this.consecutiveFailures += 1;
      const backoff = Math.min(
        INITIAL_BACKOFF_MS * Math.pow(BACKOFF_MULTIPLIER, this.consecutiveFailures - 1),
        MAX_BACKOFF_MS,
      );
      this.logger.error('RPC poll failed — backing off', {
        error: (err as Error).message,
        consecutiveFailures: this.consecutiveFailures,
        nextRetryMs: backoff,
      });

      await this.sleep(backoff);
    }
  }

  // =========================================================================
  // Priority fee helpers
  // =========================================================================

  /**
   * Fetch recent prioritization fees from the cluster and cache computed
   * percentiles (avg, median, p75).
   */
  private async refreshPriorityFees(): Promise<void> {
    try {
      const feeEntries = await this.connection.getRecentPrioritizationFees();

      if (feeEntries.length === 0) return;

      const fees = feeEntries
        .map((e) => e.prioritizationFee)
        .sort((a, b) => a - b);

      this.cachedAvgFee = Math.round(fees.reduce((s, f) => s + f, 0) / fees.length);
      this.cachedMedianFee = percentile(fees, 0.5);
      this.cachedP75Fee = percentile(fees, 0.75);
    } catch (err) {
      this.logger.warn('Failed to refresh priority fees', {
        error: (err as Error).message,
      });
    }
  }

  // =========================================================================
  // Public getters
  // =========================================================================

  /**
   * Build a snapshot of current network conditions.
   *
   * @returns A {@link NetworkConditions} snapshot.
   */
  async getNetworkConditions(): Promise<NetworkConditions> {
    // Throttle fee refreshes to at most once every 10 seconds
    const now = Date.now();
    if (now - this.lastFeeRefreshTime > 10_000) {
      await this.refreshPriorityFees();
      this.lastFeeRefreshTime = now;
    }

    return {
      currentSlot: this.currentSlot,
      latestConfirmedSlot: this.latestConfirmedSlot,
      latestFinalizedSlot: this.latestFinalizedSlot,
      skipRate: this.calculateSkipRate(),
      avgPriorityFee: this.cachedAvgFee,
      medianPriorityFee: this.cachedMedianFee,
      p75PriorityFee: this.cachedP75Fee,
      timestamp: Date.now(),
    };
  }

  // =========================================================================
  // Internal helpers
  // =========================================================================

  /**
   * Append a slot number to the rolling window.
   */
  private pushRecentSlot(slot: number): void {
    this.recentSlots.push(slot);
    while (this.recentSlots.length > ROLLING_WINDOW_SIZE) {
      this.recentSlots.shift();
    }
  }

  /**
   * Calculate skip rate from the rolling window.
   *
   * A "skip" is detected when consecutive entries differ by more than 1.
   *
   * @returns Skip rate as a number between 0 and 1.
   */
  private calculateSkipRate(): number {
    if (this.recentSlots.length < 2) return 0;

    let skippedSlots = 0;
    let totalGap = 0;

    for (let i = 1; i < this.recentSlots.length; i++) {
      const gap = this.recentSlots[i] - this.recentSlots[i - 1];
      if (gap > 1) {
        skippedSlots += gap - 1;
      }
      totalGap += gap;
    }

    return totalGap === 0 ? 0 : skippedSlots / totalGap;
  }

  /** Promise-based sleep utility. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

/**
 * Compute a percentile value from a **sorted** array of numbers.
 */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.ceil(p * sorted.length) - 1);
  return sorted[idx];
}
