/**
 * BundleFactory — Constructs transactions and bundles for submission.
 *
 * Operates in two modes:
 *   - **Devnet**: Builds regular versioned transactions with a memo + self-transfer,
 *     priority fee via ComputeBudgetProgram, and submits through RPC.
 *   - **Mainnet**: Constructs Jito-compatible bundles containing a payload
 *     transaction and a separate tip transfer to one of eight official Jito
 *     tip accounts.
 *
 * @module core/bundle-factory
 */

import {
  Connection,
  Keypair,
  TransactionMessage,
  VersionedTransaction,
  ComputeBudgetProgram,
  SystemProgram,
  TransactionInstruction,
  PublicKey,
} from '@solana/web3.js';
import bs58 from 'bs58';
import { createLogger, format, transports } from 'winston';

import type { StackConfig, BundleSubmission } from '../types.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Solana Memo Program v2 address */
const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');

/** Jito tip accounts (mainnet — one is chosen at random per bundle) */
const JITO_TIP_ACCOUNTS: string[] = [
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5',
  'HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe',
  'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY',
  'ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49',
  'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh',
  'ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt',
  'DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL',
  '3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT',
];

/** Default compute-unit limit for devnet transactions */
const DEFAULT_CU_LIMIT = 200_000;

/**
 * Hard tip cap in lamports. No single submission will ever tip more than this.
 * 100,000 lamports = 0.0001 SOL ≈ $0.015 at $150/SOL.
 * This protects against runaway AI tip escalation.
 */
const MAX_TIP_LAMPORTS = 100_000;

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

const logger = createLogger({
  level: 'debug',
  format: format.combine(
    format.timestamp(),
    format.printf(({ timestamp, level, message, ...meta }) => {
      const extra = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
      return `${timestamp} [BundleFactory] ${level}: ${message}${extra}`;
    }),
  ),
  transports: [new transports.Console()],
});

// ---------------------------------------------------------------------------
// BundleFactory
// ---------------------------------------------------------------------------

/**
 * Constructs versioned transactions (devnet) or Jito-compatible bundles (mainnet).
 *
 * @example
 * ```ts
 * const factory = new BundleFactory(connection, wallet, config);
 * // Devnet: single transaction
 * const { transaction, submission } = await factory.createSubmission(5000, 1);
 * // Mainnet: bundle with tip transfer
 * const { bundle, submission } = await factory.createJitoBundle(10000, 1);
 * ```
 */
export class BundleFactory {
  private readonly connection: Connection;
  private readonly wallet: Keypair;
  private readonly config: StackConfig;

  constructor(connection: Connection, wallet: Keypair, config: StackConfig) {
    this.connection = connection;
    this.wallet = wallet;
    this.config = config;
    logger.info('BundleFactory initialised', {
      network: config.solanaNetwork,
      wallet: this.wallet.publicKey.toBase58(),
      maxTipCap: MAX_TIP_LAMPORTS,
    });
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Create a signed versioned transaction for **devnet** submission.
   *
   * This builds a self-transfer + memo transaction with a priority fee.
   * No real SOL leaves the wallet (the transfer is 0 lamports to self).
   *
   * @param tipAmount         - Priority-fee tip in lamports.
   * @param submissionNumber  - Sequential submission counter.
   * @param options           - Optional overrides.
   */
  async createSubmission(
    tipAmount: number,
    submissionNumber: number,
    options: { staleBlockhash?: boolean } = {},
  ): Promise<{ transaction: VersionedTransaction; submission: BundleSubmission }> {
    // Enforce tip cap
    const cappedTip = this.enforceTipCap(tipAmount);
    const stale = options.staleBlockhash ?? false;

    logger.info(`Creating devnet submission #${submissionNumber}`, {
      tipAmount: cappedTip,
      staleBlockhash: stale,
    });

    // 1. Obtain blockhash
    const { blockhash, lastValidBlockHeight } = stale
      ? await this.getStaleBlockhash()
      : await this.getFreshBlockhash();

    // 2. Determine current slot
    const currentSlot = await this.connection.getSlot('confirmed');

    // 3. Build instructions
    const instructions = this.buildDevnetInstructions(
      cappedTip,
      submissionNumber,
      currentSlot,
    );

    // 4. Compile into versioned transaction
    const messageV0 = new TransactionMessage({
      payerKey: this.wallet.publicKey,
      recentBlockhash: blockhash,
      instructions,
    }).compileToV0Message();

    const transaction = new VersionedTransaction(messageV0);
    transaction.sign([this.wallet]);

    // 5. Build submission metadata
    const signature = bs58.encode(transaction.signatures[0]);
    const tipAccount = this.pickTipAccount();
    const bundleId = `devnet-${Date.now()}-${submissionNumber}`;

    const submission: BundleSubmission = {
      bundleId,
      signatures: [signature],
      blockhash,
      lastValidBlockHeight,
      tipAmountLamports: cappedTip,
      tipAccount,
      submissionSlot: currentSlot,
      submittedAt: new Date().toISOString(),
      faultInjected: stale,
      faultType: stale ? 'stale_blockhash' : undefined,
    };

    logger.info(`Devnet submission #${submissionNumber} built`, {
      signature,
      blockhash: blockhash.slice(0, 12) + '…',
      lastValidBlockHeight,
      stale,
    });

    return { transaction, submission };
  }

  /**
   * Create a **mainnet Jito bundle** — an array of signed versioned transactions:
   *
   *   1. **Payload transaction**: self-transfer + memo (same as devnet, but
   *      tagged as mainnet).
   *   2. **Tip transaction**: SOL transfer from wallet to a randomly chosen
   *      Jito tip account. This is the "bid" that incentivises the Jito
   *      validator to include your bundle.
   *
   * The tip transaction is only executed if the payload transaction lands.
   * Both share the same blockhash to ensure atomicity.
   *
   * @param tipAmount         - Tip in **lamports** (will be capped at MAX_TIP_LAMPORTS).
   * @param submissionNumber  - Sequential submission counter.
   * @param options           - Optional overrides.
   */
  async createJitoBundle(
    tipAmount: number,
    submissionNumber: number,
    options: { staleBlockhash?: boolean } = {},
  ): Promise<{ bundle: VersionedTransaction[]; submission: BundleSubmission }> {
    // Enforce hard tip cap
    const cappedTip = this.enforceTipCap(tipAmount);
    const stale = options.staleBlockhash ?? false;

    logger.info(`Creating mainnet Jito bundle #${submissionNumber}`, {
      tipAmount: cappedTip,
      originalTip: tipAmount,
      capped: tipAmount !== cappedTip,
      staleBlockhash: stale,
    });

    // 1. Obtain blockhash (shared across both transactions)
    const { blockhash, lastValidBlockHeight } = stale
      ? await this.getStaleBlockhash()
      : await this.getFreshBlockhash();

    // 2. Current slot
    const currentSlot = await this.connection.getSlot('confirmed');

    // 3. Pick a tip account
    const tipAccount = this.pickTipAccount();
    const tipAccountPubkey = new PublicKey(tipAccount);

    // 4. Build PAYLOAD transaction (self-transfer + memo)
    const payloadInstructions = this.buildMainnetPayloadInstructions(
      submissionNumber,
      currentSlot,
    );
    const payloadMessage = new TransactionMessage({
      payerKey: this.wallet.publicKey,
      recentBlockhash: blockhash,
      instructions: payloadInstructions,
    }).compileToV0Message();
    const payloadTx = new VersionedTransaction(payloadMessage);
    payloadTx.sign([this.wallet]);

    // 5. Build TIP transaction (SOL transfer to Jito tip account)
    const tipInstructions = this.buildTipInstructions(
      tipAccountPubkey,
      cappedTip,
      submissionNumber,
    );
    const tipMessage = new TransactionMessage({
      payerKey: this.wallet.publicKey,
      recentBlockhash: blockhash,
      instructions: tipInstructions,
    }).compileToV0Message();
    const tipTx = new VersionedTransaction(tipMessage);
    tipTx.sign([this.wallet]);

    // 6. Build submission metadata
    const payloadSig = bs58.encode(payloadTx.signatures[0]);
    const tipSig = bs58.encode(tipTx.signatures[0]);
    const bundleId = `jito-${Date.now()}-${submissionNumber}`;

    const submission: BundleSubmission = {
      bundleId,
      signatures: [payloadSig, tipSig],
      blockhash,
      lastValidBlockHeight,
      tipAmountLamports: cappedTip,
      tipAccount,
      submissionSlot: currentSlot,
      submittedAt: new Date().toISOString(),
      faultInjected: stale,
      faultType: stale ? 'stale_blockhash' : undefined,
    };

    logger.info(`Jito bundle #${submissionNumber} built`, {
      payloadSig: payloadSig.slice(0, 16) + '…',
      tipSig: tipSig.slice(0, 16) + '…',
      tipAccount: tipAccount.slice(0, 12) + '…',
      tipAmount: cappedTip,
      blockhash: blockhash.slice(0, 12) + '…',
    });

    // Bundle order matters: payload first, tip second
    return { bundle: [payloadTx, tipTx], submission };
  }

  // -------------------------------------------------------------------------
  // Instruction helpers
  // -------------------------------------------------------------------------

  /**
   * Build the instruction set for a devnet transaction.
   *
   * Order:
   *  1. ComputeBudgetProgram.setComputeUnitPrice — priority fee
   *  2. ComputeBudgetProgram.setComputeUnitLimit — fixed CU cap
   *  3. SystemProgram.transfer — self-transfer (0 lamports)
   *  4. Memo instruction — human-readable tag
   */
  private buildDevnetInstructions(
    tipAmount: number,
    submissionNumber: number,
    currentSlot: number,
  ): TransactionInstruction[] {
    const microLamportsPerCU = Math.ceil((tipAmount * 1_000_000) / DEFAULT_CU_LIMIT);

    const setPrice = ComputeBudgetProgram.setComputeUnitPrice({
      microLamports: microLamportsPerCU,
    });

    const setLimit = ComputeBudgetProgram.setComputeUnitLimit({
      units: DEFAULT_CU_LIMIT,
    });

    const selfTransfer = SystemProgram.transfer({
      fromPubkey: this.wallet.publicKey,
      toPubkey: this.wallet.publicKey,
      lamports: 0,
    });

    const memoText = `MaddaTrack #${submissionNumber} slot=${currentSlot} devnet`;
    const memoInstruction = new TransactionInstruction({
      keys: [{ pubkey: this.wallet.publicKey, isSigner: true, isWritable: true }],
      programId: MEMO_PROGRAM_ID,
      data: Buffer.from(memoText, 'utf-8'),
    });

    return [setPrice, setLimit, selfTransfer, memoInstruction];
  }

  /**
   * Build the payload instructions for a **mainnet** Jito bundle.
   *
   * This is the "real work" transaction — in our case a self-transfer + memo
   * (same as devnet but tagged as mainnet). In a real product this would be
   * a swap, NFT mint, etc.
   *
   * No priority fee is set on the payload because the Jito tip in the
   * separate tip transaction handles block inclusion incentive.
   */
  private buildMainnetPayloadInstructions(
    submissionNumber: number,
    currentSlot: number,
  ): TransactionInstruction[] {
    // Minimal compute budget (payload is simple)
    const setLimit = ComputeBudgetProgram.setComputeUnitLimit({
      units: DEFAULT_CU_LIMIT,
    });

    // Self-transfer as our placeholder payload
    const selfTransfer = SystemProgram.transfer({
      fromPubkey: this.wallet.publicKey,
      toPubkey: this.wallet.publicKey,
      lamports: 0,
    });

    // Memo for explorer visibility
    const memoText = `MaddaTrack #${submissionNumber} slot=${currentSlot} mainnet`;
    const memoInstruction = new TransactionInstruction({
      keys: [{ pubkey: this.wallet.publicKey, isSigner: true, isWritable: true }],
      programId: MEMO_PROGRAM_ID,
      data: Buffer.from(memoText, 'utf-8'),
    });

    return [setLimit, selfTransfer, memoInstruction];
  }

  /**
   * Build the Jito tip transfer instructions.
   *
   * This is a simple SOL transfer from the wallet to one of Jito's eight
   * official tip accounts. The tip amount is the "bid" — Jito validators
   * prioritise bundles with higher tips.
   *
   * @param tipAccountPubkey - One of the eight Jito tip accounts.
   * @param tipLamports      - Amount in lamports to transfer.
   * @param submissionNumber - For logging / memo purposes.
   */
  private buildTipInstructions(
    tipAccountPubkey: PublicKey,
    tipLamports: number,
    submissionNumber: number,
  ): TransactionInstruction[] {
    // Minimal compute budget for the tip transaction
    const setLimit = ComputeBudgetProgram.setComputeUnitLimit({
      units: 50_000, // tip transfers are trivial
    });

    // The actual SOL transfer to the tip account
    const tipTransfer = SystemProgram.transfer({
      fromPubkey: this.wallet.publicKey,
      toPubkey: tipAccountPubkey,
      lamports: tipLamports,
    });

    // Optional memo for our own tracking (some builders skip this)
    const memoText = `MaddaTrack tip ${tipLamports}L #${submissionNumber}`;
    const memoInstruction = new TransactionInstruction({
      keys: [{ pubkey: this.wallet.publicKey, isSigner: true, isWritable: true }],
      programId: MEMO_PROGRAM_ID,
      data: Buffer.from(memoText, 'utf-8'),
    });

    return [setLimit, tipTransfer, memoInstruction];
  }

  // -------------------------------------------------------------------------
  // Blockhash helpers
  // -------------------------------------------------------------------------

  /**
   * Fetch a fresh blockhash at `confirmed` commitment.
   */
  private async getFreshBlockhash(): Promise<{
    blockhash: string;
    lastValidBlockHeight: number;
  }> {
    const { blockhash, lastValidBlockHeight } =
      await this.connection.getLatestBlockhash('confirmed');
    logger.debug('Fresh blockhash obtained', {
      blockhash: blockhash.slice(0, 12) + '…',
      lastValidBlockHeight,
    });
    return { blockhash, lastValidBlockHeight };
  }

  /**
   * Create a deliberately **stale** blockhash for fault-injection testing.
   *
   * Strategy: fetch a real blockhash then set `lastValidBlockHeight` to 0 so
   * that validation immediately considers it expired.
   */
  private async getStaleBlockhash(): Promise<{
    blockhash: string;
    lastValidBlockHeight: number;
  }> {
    const { blockhash } =
      await this.connection.getLatestBlockhash('confirmed');

    const lastValidBlockHeight = 0;

    logger.warn('Stale blockhash generated (fault injection)', {
      blockhash: blockhash.slice(0, 12) + '…',
      lastValidBlockHeight,
    });

    return { blockhash, lastValidBlockHeight };
  }

  // -------------------------------------------------------------------------
  // Utility
  // -------------------------------------------------------------------------

  /**
   * Enforce the hard tip cap. Logs a warning if the tip was reduced.
   */
  private enforceTipCap(tipAmount: number): number {
    if (tipAmount > MAX_TIP_LAMPORTS) {
      logger.warn(`Tip capped: ${tipAmount} → ${MAX_TIP_LAMPORTS} lamports`, {
        originalTip: tipAmount,
        maxTip: MAX_TIP_LAMPORTS,
      });
      return MAX_TIP_LAMPORTS;
    }
    return Math.max(1_000, tipAmount); // Floor: 1000 lamports minimum
  }

  /**
   * Pick a random Jito tip account.
   */
  private pickTipAccount(): string {
    const idx = Math.floor(Math.random() * JITO_TIP_ACCOUNTS.length);
    return JITO_TIP_ACCOUNTS[idx];
  }

  /**
   * Get the list of known Jito tip accounts.
   */
  static getTipAccounts(): readonly string[] {
    return JITO_TIP_ACCOUNTS;
  }

  /**
   * Get the current hard tip cap.
   */
  static getMaxTipLamports(): number {
    return MAX_TIP_LAMPORTS;
  }
}
