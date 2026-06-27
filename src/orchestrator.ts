/**
 * Orchestrator — Main execution engine for the Solana Smart Transaction Stack.
 * 
 * Ties all components together:
 * 1. Initializes services (RPC, slot monitor, leader scheduler, AI agent)
 * 2. Starts network monitoring (RPC polling + optional Yellowstone gRPC)
 * 3. Executes N bundle submissions with lifecycle tracking
 * 4. Injects faults on designated submissions
 * 5. Invokes AI agent for failure reasoning and autonomous retry
 * 6. Writes comprehensive lifecycle logs
 */

import {
  Connection,
  Keypair,
  VersionedTransaction,
} from '@solana/web3.js';
import bs58 from 'bs58';
import winston from 'winston';

import type { StackConfig, TransactionLifecycle, BundleSubmission, FailureInfo, AgentDecision, NetworkConditions } from './types.js';
import { SlotMonitor } from './core/slot-monitor.js';
import { LeaderScheduler } from './core/leader-scheduler.js';
import { TipCalculator } from './core/tip-calculator.js';
import { BundleFactory } from './core/bundle-factory.js';
import { BundleSubmitter } from './core/bundle-submitter.js';
import { LifecycleTracker } from './core/lifecycle-tracker.js';
import { FailureManager } from './core/failure-manager.js';
import { AIAgent } from './ai/ai-agent.js';
import { ReasoningEngine } from './ai/reasoning-engine.js';
import { FaultInjector } from './ai/fault-injector.js';
import { LifecycleStore } from './lifecycle/store.js';

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.printf(({ timestamp, level, message }) =>
      `${timestamp} [Orchestrator] ${level}: ${message}`
    )
  ),
  transports: [new winston.transports.Console()],
});

export class Orchestrator {
  private readonly config: StackConfig;
  private readonly connection: Connection;
  private readonly wallet: Keypair;

  // Core components
  private slotMonitor!: SlotMonitor;
  private leaderScheduler!: LeaderScheduler;
  private tipCalculator!: TipCalculator;
  private bundleFactory!: BundleFactory;
  private bundleSubmitter!: BundleSubmitter;
  private lifecycleTracker!: LifecycleTracker;
  private failureManager!: FailureManager;

  // AI layer
  private aiAgent!: AIAgent;
  private reasoningEngine!: ReasoningEngine;
  private faultInjector!: FaultInjector;

  // Logging & persistence
  private lifecycleStore!: LifecycleStore;

  // State
  private isRunning = false;
  private totalSubmissions = 12; // 10 normal + 2 fault-injected
  private successfulLandings = 0;

  /** Max tip cap visible to the user in safety prompts */
  private static readonly MAX_TIP_SOL = 0.0001;

  constructor(config: StackConfig) {
    this.config = config;
    this.connection = new Connection(config.solanaRpcUrl, {
      commitment: 'confirmed',
      confirmTransactionInitialTimeout: 90000,
    });

    // Parse wallet keypair
    try {
      const secretKey = bs58.decode(config.walletPrivateKey);
      this.wallet = Keypair.fromSecretKey(secretKey);
      logger.info(`Wallet loaded: ${this.wallet.publicKey.toBase58()}`);
    } catch (e) {
      throw new Error(`Failed to parse WALLET_PRIVATE_KEY: ${e}`);
    }
  }

  /**
   * Initialize all components.
   */
  async initialize(): Promise<void> {
    logger.info('═══════════════════════════════════════════════════');
    logger.info('  MADDA-TRACK — Solana Smart Transaction Stack');
    logger.info(`  Network: ${this.config.solanaNetwork}`);
    logger.info(`  RPC: ${this.config.solanaRpcUrl}`);
    logger.info(`  Wallet: ${this.wallet.publicKey.toBase58()}`);
    logger.info(`  gRPC: ${this.config.yellowstoneGrpcEndpoint ? 'ENABLED' : 'disabled (RPC polling)'}`);
    logger.info('═══════════════════════════════════════════════════');

    // Check wallet balance
    const balance = await this.connection.getBalance(this.wallet.publicKey);
    const solBalance = balance / 1e9;
    logger.info(`Wallet balance: ${solBalance.toFixed(6)} SOL`);

    // Mainnet safety guard
    if (this.config.solanaNetwork === 'mainnet-beta') {
      logger.warn('╔═══════════════════════════════════════════════════╗');
      logger.warn('║  ⚠️  MAINNET MODE — REAL SOL WILL BE SPENT        ║');
      logger.warn('╚═══════════════════════════════════════════════════╝');
      logger.warn(`  Wallet: ${this.wallet.publicKey.toBase58()}`);
      logger.warn(`  Balance: ${solBalance.toFixed(6)} SOL`);
      logger.warn(`  Max tip per tx: ${Orchestrator.MAX_TIP_SOL} SOL (100,000 lamports)`);
      logger.warn(`  Jito endpoint: ${this.config.jitoBlockEngineUrl}`);

      if (solBalance < 0.001) {
        throw new Error(
          `Insufficient mainnet balance: ${solBalance} SOL. Need at least 0.001 SOL for tips + fees.`
        );
      }
    }

    if (solBalance < 0.01 && this.config.solanaNetwork === 'devnet') {
      logger.warn(`Low wallet balance! Need at least 0.01 SOL for submissions.`);
      logger.info('Requesting devnet airdrop...');
      try {
        const airdropSig = await this.connection.requestAirdrop(
          this.wallet.publicKey,
          2 * 1e9 // 2 SOL
        );
        await this.connection.confirmTransaction(airdropSig, 'confirmed');
        const newBalance = await this.connection.getBalance(this.wallet.publicKey);
        logger.info(`Airdrop complete. New balance: ${newBalance / 1e9} SOL`);
      } catch (e) {
        logger.error(`Airdrop failed: ${e}. You may need to manually fund the wallet.`);
      }
    }

    // Initialize core components
    this.slotMonitor = new SlotMonitor(this.connection, this.config);
    this.leaderScheduler = new LeaderScheduler(this.connection, this.slotMonitor);
    this.tipCalculator = new TipCalculator(this.connection, this.slotMonitor, this.config.solanaNetwork);
    this.bundleFactory = new BundleFactory(this.connection, this.wallet, this.config);
    this.bundleSubmitter = new BundleSubmitter(this.connection, this.config);
    this.lifecycleTracker = new LifecycleTracker(this.connection);
    this.failureManager = new FailureManager();

    // Initialize AI layer
    this.reasoningEngine = new ReasoningEngine();
    this.aiAgent = new AIAgent(this.config, this.reasoningEngine);
    this.faultInjector = new FaultInjector();

    // Initialize persistence (SQLite)
    this.lifecycleStore = new LifecycleStore(this.config.logDir);

    logger.info('All components initialized');
  }

  /**
   * Run the full transaction submission pipeline.
   */
  async run(): Promise<void> {
    if (this.isRunning) {
      logger.warn('Orchestrator is already running');
      return;
    }

    this.isRunning = true;

    try {
      await this.initialize();

      // Start monitoring
      logger.info('Starting slot monitoring...');
      await this.slotMonitor.start();

      // Wait briefly for network conditions to stabilize
      logger.info('Waiting for network conditions to stabilize (5 seconds)...');
      await this.sleep(5000);

      // Refresh leader schedule
      logger.info('Fetching leader schedule...');
      await this.leaderScheduler.initialize();

      // Refresh tip data
      logger.info('Fetching initial fee data...');
      await this.tipCalculator.refreshFeeData();

      // Log initial network conditions
      const conditions = await this.slotMonitor.getNetworkConditions();
      logger.info(
        `Network conditions: slot=${conditions.currentSlot} ` +
        `skipRate=${conditions.skipRate.toFixed(3)} ` +
        `avgFee=${conditions.avgPriorityFee}μl`
      );

      // Execute submissions
      logger.info('');
      logger.info('═══════════════════════════════════════════════════');
      logger.info(`  STARTING ${this.totalSubmissions} SUBMISSIONS`);
      logger.info('═══════════════════════════════════════════════════');

      for (let i = 0; i < this.totalSubmissions; i++) {
        logger.info('');
        logger.info(`──── Submission ${i + 1}/${this.totalSubmissions} ────`);

        try {
          await this.executeSubmission(i);
        } catch (e) {
          logger.error(`Submission ${i + 1} encountered an unrecoverable error: ${e}`);
        }

        // Brief delay between submissions
        if (i < this.totalSubmissions - 1) {
          const delay = 6000 + Math.random() * 2000;
          logger.info(`Waiting ${Math.round(delay)}ms before next submission...`);
          await this.sleep(delay);
        }
      }

      // Generate final report
      logger.info('');
      logger.info('═══════════════════════════════════════════════════');
      logger.info('  ALL SUBMISSIONS COMPLETE');
      logger.info('═══════════════════════════════════════════════════');

      const entries = this.lifecycleStore.getEntries();
      const successCount = entries.filter((e) => e.status === 'success').length;
      const failCount = entries.filter((e) => e.status === 'failed').length;
      logger.info(`Results: ${successCount} success, ${failCount} failed out of ${entries.length}`);
      logger.info(`SQLite DB: ${this.config.logDir}/lifecycle.db`);

      // Also export JSON for compatibility
      this.lifecycleStore.exportToFile(`${this.config.logDir}/lifecycle.json`);

    } finally {
      await this.shutdown();
    }
  }

  /**
   * Run a single submission — no fault injection, no batch loop.
   *
   * Ideal for mainnet testing: sends exactly 1 transaction (devnet) or
   * 1 Jito bundle (mainnet), tracks its lifecycle, records it to SQLite,
   * and exits.
   */
  async runSingle(): Promise<void> {
    if (this.isRunning) {
      logger.warn('Orchestrator is already running');
      return;
    }

    this.isRunning = true;

    try {
      await this.initialize();

      // Start monitoring
      logger.info('Starting slot monitoring...');
      await this.slotMonitor.start();

      logger.info('Waiting for network conditions to stabilize (3 seconds)...');
      await this.sleep(3000);

      // Refresh leader schedule + fee data
      await this.leaderScheduler.initialize();
      await this.tipCalculator.refreshFeeData();

      const conditions = await this.slotMonitor.getNetworkConditions();
      logger.info(
        `Network: slot=${conditions.currentSlot} ` +
        `skipRate=${conditions.skipRate.toFixed(3)} ` +
        `avgFee=${conditions.avgPriorityFee}μl`
      );

      logger.info('');
      logger.info('═══════════════════════════════════════════════════');
      logger.info('  SINGLE SUBMISSION');
      logger.info(`  Network: ${this.config.solanaNetwork}`);
      logger.info(`  Mode: ${this.config.solanaNetwork === 'mainnet-beta' ? 'JITO BUNDLE' : 'RPC (devnet)'}`);
      logger.info('═══════════════════════════════════════════════════');

      // Disable fault injection for single-shot mode
      this.faultInjector.disable();

      try {
        await this.executeSubmission(0);
      } catch (e) {
        logger.error(`Submission failed: ${e}`);
      }

      // Report
      const entries = this.lifecycleStore.getEntries();
      const latest = entries[entries.length - 1];
      if (latest) {
        logger.info('');
        logger.info('─── Result ───');
        logger.info(`  Status: ${latest.status}`);
        logger.info(`  Signature: ${latest.transactionSignature}`);
        logger.info(`  Tip: ${latest.tipAmountLamports} lamports`);
        if (latest.latencyTotalMs) {
          logger.info(`  Latency: ${latest.latencyTotalMs}ms`);
        }
        if (latest.failureClassification) {
          logger.info(`  Failure: ${latest.failureClassification} — ${latest.failureDetails}`);
        }
        if (latest.aiDecisions.length > 0) {
          logger.info(`  AI decisions: ${latest.aiDecisions.length}`);
        }
      }

      logger.info(`SQLite DB: ${this.config.logDir}/lifecycle.db`);
      this.lifecycleStore.exportToFile(`${this.config.logDir}/lifecycle.json`);

    } finally {
      await this.shutdown();
    }
  }

  /**
   * Execute a single submission (with optional fault injection and AI-driven retry).
   *
   * Routes to the appropriate submission path:
   *  - **Devnet**: single tx via `sendRawTransaction()`
   *  - **Mainnet**: 2-tx Jito bundle via Block Engine (`sendBundle`)
   */
  private async executeSubmission(index: number): Promise<void> {
    const isMainnet = this.config.solanaNetwork === 'mainnet-beta';

    // Check for fault injection
    const fault = this.faultInjector.shouldInjectFault(index, this.totalSubmissions);

    if (fault.inject) {
      logger.warn(`⚠️  FAULT INJECTION ACTIVE: ${fault.faultType}`);
      logger.info(this.faultInjector.getFaultDescription(fault.faultType!));
    }

    // Calculate dynamic tip
    const urgency = fault.inject && fault.faultType === 'low_tip' ? 'low' as const : 'medium' as const;
    const tipRecommendation = await this.tipCalculator.calculateTip(urgency);
    const tipAmount = fault.inject && fault.faultType === 'low_tip' ? 1000 : tipRecommendation.amount;

    logger.info(`Tip: ${tipAmount} lamports (${tipRecommendation.reasoning})`);

    // Build the initial transaction/bundle
    const options = {
      staleBlockhash: fault.inject && fault.faultType === 'stale_blockhash',
    };

    // Track state across retries
    let signature: string = '';
    let lifecycle: TransactionLifecycle | undefined;
    let failure: FailureInfo | undefined;
    let retryCount = 0;
    const maxRetries = 3;
    const decisions: AgentDecision[] = [];

    // Build initial submission
    let currentBundle: VersionedTransaction[] | undefined;
    let currentTransaction: VersionedTransaction | undefined;
    let currentSubmission: BundleSubmission;

    if (isMainnet) {
      const result = await this.bundleFactory.createJitoBundle(tipAmount, index + 1, options);
      currentBundle = result.bundle;
      currentSubmission = result.submission;
    } else {
      const result = await this.bundleFactory.createSubmission(tipAmount, index + 1, options);
      currentTransaction = result.transaction;
      currentSubmission = result.submission;
    }

    // Update submission with fault info
    currentSubmission.faultInjected = fault.inject;
    currentSubmission.faultType = fault.faultType;

    logger.info(`Bundle ID: ${currentSubmission.bundleId}`);
    logger.info(`Blockhash: ${currentSubmission.blockhash.slice(0, 20)}...`);
    if (isMainnet) {
      logger.info(`Tip account: ${currentSubmission.tipAccount}`);
      logger.info(`Tip amount: ${currentSubmission.tipAmountLamports} lamports`);
    }

    // Submission + retry loop
    while (retryCount <= maxRetries) {
      try {
        // Submit via the appropriate path
        let submissionSlot: number;

        if (isMainnet && currentBundle) {
          const result = await this.bundleSubmitter.submitJitoBundle(
            currentBundle,
            currentSubmission,
          );
          submissionSlot = result.slot;
          // For lifecycle tracking, use the payload tx signature (first in bundle)
          signature = bs58.encode(currentBundle[0].signatures[0]);
          logger.info(`Jito bundle sent: ${result.bundleId}`);
        } else if (currentTransaction) {
          const result = await this.bundleSubmitter.submitTransaction(
            currentTransaction,
            currentSubmission,
          );
          signature = result.signature;
          submissionSlot = result.slot;
          logger.info(`Transaction sent: ${signature.slice(0, 20)}...`);
        } else {
          throw new Error('No transaction or bundle to submit');
        }

        logger.info(`Submission slot: ${submissionSlot}`);

        // Start tracking lifecycle
        lifecycle = this.lifecycleTracker.trackTransaction(signature, currentSubmission);

        // Wait for confirmation (or failure)
        try {
          lifecycle = await this.lifecycleTracker.waitForConfirmation(signature, 'confirmed');
          logger.info(`✅ Transaction confirmed at slot ${lifecycle.stages.find(s => s.stage === 'confirmed')?.slot}`);

          // Skip finalized tracking to conserve RPC rate limits
          logger.info(`Skipping finalized tracking to conserve RPC rate limits`);

          // Update landing rate
          this.successfulLandings++;
          const landingRate = this.successfulLandings / (index + 1);
          this.tipCalculator.updateLandingRate(landingRate);

          // Record success
          const networkConditions = await this.slotMonitor.getNetworkConditions();
          this.lifecycleStore.recordEntry(lifecycle, undefined, decisions, networkConditions);

          // Clean up
          this.lifecycleTracker.stopTracking(signature);

          return; // Success — exit the retry loop

        } catch (confirmError) {
          // Transaction failed to confirm
          failure = this.failureManager.classifyError(confirmError);
          failure.retryCount = retryCount;

          logger.warn(
            `❌ Transaction failed: ${failure.category} — ${failure.details}`
          );

          // Invoke AI agent for failure reasoning
          const networkConditions = await this.slotMonitor.getNetworkConditions();
          const agentContext = {
            lifecycle: lifecycle!,
            failure,
            networkConditions,
            previousDecisions: decisions,
            landingRate: this.successfulLandings / Math.max(index, 1),
          };

          logger.info('🤖 Invoking AI agent for failure analysis...');
          const decision = await this.aiAgent.analyzeFailure(agentContext);
          decisions.push(decision);

          logger.info(`🤖 AI Decision: ${decision.action} (confidence: ${decision.confidence})`);
          logger.info(`🤖 Reasoning: ${decision.reasoning}`);

          if (decision.action === 'abort') {
            logger.info('AI agent decided to abort. Recording failure.');
            this.lifecycleStore.recordEntry(lifecycle!, failure, decisions, networkConditions);
            return;
          }

          if (decision.action === 'wait' && decision.modifications?.delayMs) {
            logger.info(`AI agent decided to wait ${decision.modifications.delayMs}ms before retry`);
            await this.sleep(decision.modifications.delayMs);
          }

          if (decision.action === 'retry' || decision.action === 'retry_modified') {
            retryCount++;
            if (retryCount > maxRetries) {
              logger.warn('Max retries exceeded. Recording failure.');
              this.lifecycleStore.recordEntry(lifecycle!, failure, decisions, networkConditions);
              return;
            }

            logger.info(`🔄 Retrying (attempt ${retryCount}/${maxRetries})...`);

            // Apply AI-recommended modifications
            let newTip = tipAmount;
            if (decision.modifications?.newTipAmount) {
              newTip = decision.modifications.newTipAmount;
              logger.info(`  Tip adjusted: ${tipAmount} → ${newTip} lamports`);
            }

            // Rebuild for the appropriate network
            if (isMainnet) {
              const rebuild = await this.bundleFactory.createJitoBundle(
                newTip, index + 1, { staleBlockhash: false }
              );
              currentBundle = rebuild.bundle;
              currentSubmission = rebuild.submission;
              currentTransaction = undefined;
            } else {
              const rebuild = await this.bundleFactory.createSubmission(
                newTip, index + 1, { staleBlockhash: false }
              );
              currentTransaction = rebuild.transaction;
              currentSubmission = rebuild.submission;
              currentBundle = undefined;
            }
            currentSubmission.faultInjected = false; // Retry is clean

            // Stop tracking old signature
            this.lifecycleTracker.stopTracking(signature);

            continue; // Retry the loop
          }
        }
      } catch (submitError) {
        // Submission itself failed (network error, etc.)
        failure = this.failureManager.classifyError(submitError);
        failure.retryCount = retryCount;

        logger.error(`Submission error: ${failure.category} — ${failure.details}`);

        // For submission errors, let AI agent decide
        const networkConditions = await this.slotMonitor.getNetworkConditions();

        // Create a minimal lifecycle for logging
        const minimalLifecycle: TransactionLifecycle = {
          signature: 'submission_failed',
          bundle: currentSubmission,
          stages: [{
            stage: 'submitted',
            timestamp: new Date().toISOString(),
            slot: networkConditions.currentSlot,
          }],
          currentStage: 'submitted',
          isComplete: true,
        };

        const agentContext = {
          lifecycle: minimalLifecycle,
          failure,
          networkConditions,
          previousDecisions: decisions,
          landingRate: this.successfulLandings / Math.max(index, 1),
        };

        const decision = await this.aiAgent.analyzeFailure(agentContext);
        decisions.push(decision);

        if (decision.action === 'retry' || decision.action === 'retry_modified') {
          retryCount++;
          if (retryCount <= maxRetries) {
            const newTip = decision.modifications?.newTipAmount || tipAmount;
            if (isMainnet) {
              const rebuild = await this.bundleFactory.createJitoBundle(
                newTip, index + 1, { staleBlockhash: false }
              );
              currentBundle = rebuild.bundle;
              currentSubmission = rebuild.submission;
              currentTransaction = undefined;
            } else {
              const rebuild = await this.bundleFactory.createSubmission(
                newTip, index + 1, { staleBlockhash: false }
              );
              currentTransaction = rebuild.transaction;
              currentSubmission = rebuild.submission;
              currentBundle = undefined;
            }
            continue;
          }
        }

        this.lifecycleStore.recordEntry(minimalLifecycle, failure, decisions, networkConditions);
        return;
      }

      // If we reach here without continuing (no retry needed), break
      break;
    }
  }

  /**
   * Non-blocking: continue tracking a confirmed transaction to finalized.
   */
  private async trackToFinalized(signature: string): Promise<void> {
    try {
      const finalLifecycle = await this.lifecycleTracker.waitForConfirmation(signature, 'finalized');
      const finalizedStage = finalLifecycle.stages.find(s => s.stage === 'finalized');
      if (finalizedStage) {
        logger.info(
          `✅ Transaction finalized at slot ${finalizedStage.slot} ` +
          `(+${finalizedStage.deltaFromPreviousMs}ms from confirmed)`
        );
        // The lifecycle is updated in-place by the tracker, flush to persist
        this.lifecycleStore.flush();
      }
    } catch (e) {
      logger.warn(`Failed to track to finalized: ${e}`);
    }
  }

  /**
   * Run slot monitoring only (no submissions).
   */
  async monitor(): Promise<void> {
    await this.initialize();
    logger.info('Starting monitor-only mode. Press Ctrl+C to stop.');

    await this.slotMonitor.start();
    await this.leaderScheduler.initialize();

    this.slotMonitor.on('slot:new', async (info) => {
      const conditions = await this.slotMonitor.getNetworkConditions();
      const leader = this.leaderScheduler.getCurrentLeader(info.slot);
      const isJito = this.leaderScheduler.isJitoLeaderWindow(info.slot);
      process.stdout.write(
        `\rSlot: ${info.slot} | Confirmed: ${conditions.latestConfirmedSlot} | ` +
        `Finalized: ${conditions.latestFinalizedSlot} | ` +
        `Skip: ${(conditions.skipRate * 100).toFixed(1)}% | ` +
        `Leader: ${leader?.slice(0, 12) || 'unknown'}... ${isJito ? '(JITO)' : ''}`
      );
    });

    // Keep running until SIGINT
    await new Promise<void>((resolve) => {
      process.on('SIGINT', () => {
        logger.info('\nShutting down monitor...');
        resolve();
      });
    });

    await this.shutdown();
  }

  /**
   * Clean shutdown of all components.
   */
  private async shutdown(): Promise<void> {
    this.isRunning = false;
    logger.info('Shutting down...');

    if (this.slotMonitor) {
      this.slotMonitor.stop();
    }

    if (this.lifecycleStore) {
      this.lifecycleStore.close();
    }

    logger.info('Shutdown complete.');
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
