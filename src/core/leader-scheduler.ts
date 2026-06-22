/**
 * LeaderScheduler — Tracks the Solana leader schedule and identifies
 * Jito leader windows.
 *
 * The scheduler fetches the full leader schedule from the cluster once per
 * epoch, builds a slot→leader lookup, and cross-references with a known set
 * of Jito validator identities to flag Jito-capable slots.
 *
 * Consumers can query:
 *   - Who is the leader for a given slot?
 *   - What are the next N leader windows?
 *   - Is a given slot inside a Jito leader window?
 *   - When is the next upcoming Jito slot?
 *
 * The class also emits `leader:jito-window` events via SlotMonitor's
 * `slot:new` hook so other components can react proactively.
 *
 * @module core/leader-scheduler
 */

import { EventEmitter } from 'node:events';
import { Connection } from '@solana/web3.js';
import winston from 'winston';
import type { LeaderWindow } from '../types.js';
import type { SlotMonitor } from './slot-monitor.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Known Jito-Solana validator identity public keys.
 *
 * These are real mainnet Jito validator identities. Extend this list as new
 * Jito validators come online.
 */
const KNOWN_JITO_VALIDATORS: ReadonlySet<string> = new Set([
  // Official Jito Foundation validators
  'J1to3yUfAJZR3SuanpMCSkpTEJZG3yncYMmfGEgh8Rtv',
  'J1to2NAwSFpGcrLbNFbQkiYLnMEkfUQ3xoYAcsKGx6c',
  'J1to1yufRnoWn81KYg1XkTWzmKjnYSnmE2VY8DGUJ9Qv',
  // Major Jito-enabled validators (top stake weight)
  'mrgn2vsZ3EjcwnLrf4gMzGxEBR1tkSGa7STok4YKB4G',   // Marinade
  'LAinEtNLgpmCP9Rvsf5Hn8W6EhNiKLZQpe1LMkme7KJ',   // Laine
  'ChoruxJxPhPjT3zfKgBfqYUqmRR7DRxiGFqiCqS8SLKZ',  // Chorus One
  'Certusm1sa411sMpV9FPqU5dXAYhmmhygvxJ23S6hJ24',   // Certus One
  'stk5AkhCiy4QLRBNq3Zk8MFMxKJTMsagQzkGaEtPM1a',    // Stakeconomy
  'he1iusmfkpAdwvFb64XPjnrcCHToa6pemuFApXXAzEoW',    // Helius
  'tEsTL8G8drugWztoCKkMz61ihDvRbuTjFgP2ot5oh3f',     // TestLedger
  'dv1ZAGvdsz5hHLwWXsVnM94hWf1pjbKVau1QVkaMJ92',    // DV1
  'dv2eQHeP4RFrJZ6UhY62chtSmhsJg2vXGU3Z1BkqaGN',    // DV2
  'dv3qDFk1DTF36Z62bNvrCXe9sKATA6xvVy6A798xxAS',    // DV3
  'dv4ACNkpYPcE3aKmYDqZm9G5EB3J4MRoeE7WNDRBVJB',    // DV4
  'Ninja1spj6n9t5hVYgF3PdnYz2PLnkt7rvaw3firmjs',    // Ninja
  'pumpkinVix13gZuHTxj7yCrMWcRkmb4Hz4xRdWtETwE',    // Pumpkin
]);


/** Solana assigns each leader a contiguous window of 4 slots. */
const SLOTS_PER_LEADER = 4;

/** How many slots ahead to scan when looking for Jito windows. */
const JITO_SCAN_AHEAD_SLOTS = 200;

// ---------------------------------------------------------------------------
// LeaderScheduler
// ---------------------------------------------------------------------------

export class LeaderScheduler extends EventEmitter {
  // ---- dependencies -------------------------------------------------------
  private readonly connection: Connection;
  private readonly slotMonitor: SlotMonitor;
  private readonly logger: winston.Logger;

  // ---- cached schedule state ----------------------------------------------

  /**
   * Slot → leader identity pubkey lookup built from the raw schedule.
   *
   * Keyed by *absolute* slot number.  Re-populated every epoch change.
   */
  private slotToLeader: Map<number, string> = new Map();

  /** Epoch for which the current cached schedule is valid. */
  private cachedEpoch = -1;

  /** First slot of the cached epoch. */
  private epochStartSlot = 0;

  /** Number of slots per epoch (retrieved from `getEpochInfo`). */
  private slotsPerEpoch = 0;

  /** Whether the initial schedule load has completed. */
  private initialized = false;

  /**
   * Create a new LeaderScheduler.
   *
   * @param connection  - Solana JSON-RPC connection.
   * @param slotMonitor - A running {@link SlotMonitor} instance used to track
   *                      the current slot and receive slot events.
   */
  constructor(connection: Connection, slotMonitor: SlotMonitor) {
    super();
    this.connection = connection;
    this.slotMonitor = slotMonitor;

    this.logger = winston.createLogger({
      level: 'info',
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.printf(({ timestamp, level, message, ...meta }) => {
          const extra = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
          return `${timestamp} [LeaderScheduler] ${level}: ${message}${extra}`;
        }),
      ),
      transports: [new winston.transports.Console()],
    });

    // Listen for new processed slots so we can:
    //  1. Detect epoch boundaries and refresh the schedule.
    //  2. Emit Jito-window-approaching events.
    this.slotMonitor.on('slot:new', (info) => {
      void this.onNewSlot(info.slot);
    });
  }

  // =========================================================================
  // Initialization
  // =========================================================================

  /**
   * Perform the initial leader schedule fetch.
   *
   * Should be called once after construction (and after SlotMonitor has
   * started) so the schedule is available before any queries.
   */
  async initialize(): Promise<void> {
    await this.refreshScheduleIfNeeded();
    this.initialized = true;
    this.logger.info('LeaderScheduler initialized', {
      epoch: this.cachedEpoch,
      scheduleSize: this.slotToLeader.size,
    });
  }

  // =========================================================================
  // Public API
  // =========================================================================

  /**
   * Get the leader identity for a given slot.
   *
   * @param slot - Absolute slot number.
   * @returns The leader's base-58 identity pubkey, or `null` if not in the
   *          cached schedule.
   */
  getCurrentLeader(slot: number): string | null {
    return this.slotToLeader.get(slot) ?? null;
  }

  /**
   * Get the next `count` leader windows starting from `currentSlot`.
   *
   * A "leader window" is a contiguous run of {@link SLOTS_PER_LEADER} slots
   * assigned to the same validator.
   *
   * @param currentSlot - The slot to start scanning from.
   * @param count       - Number of leader windows to return.
   * @returns An array of {@link LeaderWindow} objects.
   */
  getNextLeaders(currentSlot: number, count: number): LeaderWindow[] {
    const windows: LeaderWindow[] = [];
    let slot = currentSlot;

    while (windows.length < count) {
      const leader = this.slotToLeader.get(slot);
      if (!leader) {
        // Past the end of our cached schedule — stop scanning.
        break;
      }

      // Walk forward to find the extent of this leader's window.
      const startSlot = slot;
      while (
        this.slotToLeader.get(slot) === leader &&
        slot - startSlot < SLOTS_PER_LEADER
      ) {
        slot++;
      }

      windows.push({
        leader,
        startSlot,
        endSlot: slot - 1,
        isJitoValidator: KNOWN_JITO_VALIDATORS.has(leader),
      });
    }

    return windows;
  }

  /**
   * Check whether a given slot falls inside a Jito validator's leader window.
   *
   * @param slot - Absolute slot number.
   * @returns `true` if the leader for that slot is a known Jito validator.
   */
  isJitoLeaderWindow(slot: number): boolean {
    const leader = this.slotToLeader.get(slot);
    return leader !== undefined && KNOWN_JITO_VALIDATORS.has(leader);
  }

  /**
   * Scan ahead from `currentSlot` to find the next slot led by a Jito
   * validator.
   *
   * @param currentSlot - Slot to start scanning from.
   * @returns The next Jito-led slot number, or `null` if none found within
   *          the scan-ahead window.
   */
  getNextJitoSlot(currentSlot: number): number | null {
    for (let offset = 1; offset <= JITO_SCAN_AHEAD_SLOTS; offset++) {
      const slot = currentSlot + offset;
      if (this.isJitoLeaderWindow(slot)) {
        return slot;
      }
    }
    return null;
  }

  // =========================================================================
  // Internal: slot event handler
  // =========================================================================

  /**
   * Called on every `slot:new` event from the SlotMonitor.
   *
   * Responsibilities:
   *  1. Refresh the schedule if the epoch has changed.
   *  2. Emit a `leader:jito-window` event when a Jito window is imminent.
   */
  private async onNewSlot(slot: number): Promise<void> {
    try {
      await this.refreshScheduleIfNeeded();

      // Emit a Jito-window event if the *next* slot is a Jito leader slot.
      if (this.isJitoLeaderWindow(slot + 1)) {
        const leader = this.slotToLeader.get(slot + 1)!;

        // Find the start of that leader's window.
        let windowStart = slot + 1;
        while (
          windowStart > 0 &&
          this.slotToLeader.get(windowStart - 1) === leader
        ) {
          windowStart--;
        }

        const window: LeaderWindow = {
          leader,
          startSlot: windowStart,
          endSlot: windowStart + SLOTS_PER_LEADER - 1,
          isJitoValidator: true,
        };

        this.emit('leader:jito-window', window);
      }
    } catch (err) {
      this.logger.error('Error in onNewSlot handler', {
        slot,
        error: (err as Error).message,
      });
    }
  }

  // =========================================================================
  // Internal: schedule refresh
  // =========================================================================

  /**
   * Refresh the leader schedule cache if the current epoch has changed.
   *
   * Uses `getEpochInfo()` to detect epoch transitions, then fetches the full
   * leader schedule and inverts it into a slot→leader map.
   */
  private async refreshScheduleIfNeeded(): Promise<void> {
    const epochInfo = await this.connection.getEpochInfo();

    if (epochInfo.epoch === this.cachedEpoch) {
      return; // Still in the same epoch — no refresh needed.
    }

    this.logger.info('Epoch changed — refreshing leader schedule', {
      previousEpoch: this.cachedEpoch,
      newEpoch: epochInfo.epoch,
    });

    this.cachedEpoch = epochInfo.epoch;
    this.slotsPerEpoch = epochInfo.slotsInEpoch;
    this.epochStartSlot = epochInfo.absoluteSlot - epochInfo.slotIndex;

    // Fetch the raw leader schedule for the current epoch.
    const rawSchedule = await this.connection.getLeaderSchedule();
    if (!rawSchedule) {
      this.logger.warn('getLeaderSchedule() returned null');
      return;
    }

    // Build slot → leader map.
    // The raw schedule maps validatorPubkey → array of slot *indices* within
    // the epoch.  Convert those to absolute slot numbers.
    const newMap = new Map<number, string>();

    for (const [validator, slotIndices] of Object.entries(rawSchedule)) {
      for (const idx of slotIndices) {
        const absoluteSlot = this.epochStartSlot + idx;
        newMap.set(absoluteSlot, validator);
      }
    }

    this.slotToLeader = newMap;

    this.logger.info('Leader schedule cached', {
      epoch: this.cachedEpoch,
      entries: newMap.size,
      jitoValidatorsInSchedule: this.countJitoEntries(newMap),
    });
  }

  /**
   * Count how many slots in the schedule are assigned to Jito validators.
   */
  private countJitoEntries(map: Map<number, string>): number {
    let count = 0;
    for (const leader of map.values()) {
      if (KNOWN_JITO_VALIDATORS.has(leader)) count++;
    }
    return count;
  }
}
