/**
 * Shared type definitions for the Solana Smart Transaction Stack
 */

// ============================================================================
// Network & Configuration
// ============================================================================

export type SolanaNetwork = 'devnet' | 'mainnet-beta';
export type CommitmentStage = 'submitted' | 'processed' | 'confirmed' | 'finalized';

export interface StackConfig {
  solanaRpcUrl: string;
  solanaNetwork: SolanaNetwork;
  /** Optional secondary mainnet RPC for tip data fetching */
  mainnetRpcUrl?: string;
  yellowstoneGrpcEndpoint?: string;
  yellowstoneGrpcToken?: string;
  jitoBlockEngineUrl: string;
  walletPrivateKey: string;
  /** Anthropic API key for Claude Sonnet 4 agent */
  anthropicApiKey: string;
  logLevel: string;
  logDir: string;
}

// ============================================================================
// Slot & Leader Monitoring
// ============================================================================

export interface SlotInfo {
  slot: number;
  timestamp: number;
  parent: number;
  status: CommitmentStage;
}

export interface LeaderWindow {
  /** Validator identity pubkey */
  leader: string;
  /** First slot of the 4-slot leader window */
  startSlot: number;
  /** Last slot of the 4-slot leader window */
  endSlot: number;
  /** Whether this leader runs Jito-Solana */
  isJitoValidator: boolean;
}

export interface NetworkConditions {
  currentSlot: number;
  latestConfirmedSlot: number;
  latestFinalizedSlot: number;
  /** Estimated skip rate over recent slots (0-1) */
  skipRate: number;
  /** Average priority fee in micro-lamports */
  avgPriorityFee: number;
  /** Median priority fee in micro-lamports */
  medianPriorityFee: number;
  /** 75th percentile priority fee */
  p75PriorityFee: number;
  /** Timestamp of this snapshot */
  timestamp: number;
}

// ============================================================================
// Tip Calculation
// ============================================================================

export interface TipRecommendation {
  /** Recommended tip in lamports */
  amount: number;
  /** Urgency level that produced this recommendation */
  urgency: 'low' | 'medium' | 'high';
  /** Percentile used (p25, p50, p75, p95) */
  percentile: string;
  /** Current network conditions at time of calculation */
  networkConditions: NetworkConditions;
  /** Reasoning for this tip amount */
  reasoning: string;
}

// ============================================================================
// Bundle / Transaction
// ============================================================================

export interface BundleSubmission {
  /** Unique bundle ID (from Jito or generated for devnet) */
  bundleId: string;
  /** Transaction signatures in the bundle */
  signatures: string[];
  /** Blockhash used */
  blockhash: string;
  /** Last valid block height for this blockhash */
  lastValidBlockHeight: number;
  /** Tip amount in lamports */
  tipAmountLamports: number;
  /** Tip account public key */
  tipAccount: string;
  /** Slot at time of submission */
  submissionSlot: number;
  /** Timestamp of submission */
  submittedAt: string;
  /** Whether this submission used fault injection */
  faultInjected: boolean;
  /** Type of fault injected, if any */
  faultType?: 'stale_blockhash' | 'low_tip' | 'invalid_tip_account' | 'low_compute_limit' | 'missing_tip_tx' | 'account_lock_conflict' | 'blockhash_not_found';
}

// ============================================================================
// Lifecycle Tracking
// ============================================================================

export interface LifecycleStage {
  stage: CommitmentStage;
  timestamp: string;
  slot: number;
  /** Milliseconds since previous stage (observation time — may be 0 if stages
   *  are discovered in the same poll cycle) */
  deltaFromPreviousMs?: number;
  /** Estimated real latency based on slot numbers (slot_diff × 400ms).
   *  More accurate than deltaFromPreviousMs when multiple stages are
   *  discovered simultaneously. */
  slotDeltaEstimateMs?: number;
}

export interface TransactionLifecycle {
  /** Primary transaction signature */
  signature: string;
  /** Associated bundle submission */
  bundle: BundleSubmission;
  /** Ordered lifecycle stages */
  stages: LifecycleStage[];
  /** Current stage */
  currentStage: CommitmentStage;
  /** Whether lifecycle is complete (finalized or failed) */
  isComplete: boolean;
}

// ============================================================================
// Failure Classification
// ============================================================================

export type FailureCategory =
  | 'BLOCKHASH_EXPIRED'
  | 'FEE_TOO_LOW'
  | 'COMPUTE_EXCEEDED'
  | 'BUNDLE_FAILURE'
  | 'INSUFFICIENT_FUNDS'
  | 'NETWORK_ERROR'
  | 'LEADER_SKIPPED'
  | 'SIMULATION_FAILED'
  | 'TIMEOUT'
  | 'UNKNOWN';

export interface FailureInfo {
  category: FailureCategory;
  /** Raw error message */
  rawError: string;
  /** Parsed error details */
  details: string;
  /** Whether this failure type is retryable */
  is_retryable: boolean;
  /** Suggested slots to wait before retry (0 = immediately) */
  suggested_wait_slots: number;
  /** Transaction logs if available */
  logs?: string[];
  /** Slot at time of failure */
  failureSlot?: number;
  /** How many retries have been attempted */
  retryCount: number;
}

// ============================================================================
// AI Agent
// ============================================================================

export interface AgentContext {
  /** The failed transaction lifecycle */
  lifecycle: TransactionLifecycle;
  /** Failure information */
  failure: FailureInfo;
  /** Current network conditions */
  networkConditions: NetworkConditions;
  /** Previous decisions made for this transaction */
  previousDecisions: AgentDecision[];
  /** Historical landing rate */
  landingRate: number;
}

export interface AgentDecision {
  /** What action to take */
  action: 'retry' | 'retry_modified' | 'abort' | 'wait';
  /** Natural language reasoning chain */
  reasoning: string;
  /** Specific modifications to apply on retry */
  modifications?: {
    refreshBlockhash: boolean;
    newTipAmount?: number;
    delayMs?: number;
    adjustComputeUnits?: number;
  };
  /** Agent's confidence in this decision (0-1) */
  confidence: number;
  /** ISO timestamp */
  timestamp: string;
  /** Model used */
  model: string;
  /** Token usage */
  tokensUsed?: number;
}

// ============================================================================
// Lifecycle Log Entry (Final Output)
// ============================================================================

export interface LifecycleLogEntry {
  /** Unique bundle ID */
  bundleId: string;
  /** Primary transaction signature */
  transactionSignature: string;
  /** Tip amount in lamports */
  tipAmountLamports: number;
  /** Tip account public key */
  tipAccount: string;
  /** Blockhash used */
  blockhash: string;

  // Lifecycle timestamps and slots
  submittedAt: string;
  submittedSlot: number;

  processedAt?: string;
  processedSlot?: number;

  confirmedAt?: string;
  confirmedSlot?: number;

  finalizedAt?: string;
  finalizedSlot?: number;

  // Latency deltas (milliseconds)
  latencySubmittedToProcessedMs?: number;
  latencyProcessedToConfirmedMs?: number;
  latencyConfirmedToFinalizedMs?: number;
  latencyTotalMs?: number;

  // Outcome
  status: 'success' | 'failed';
  failureClassification?: FailureCategory;
  failureDetails?: string;

  // AI agent decisions
  aiDecisions: AgentDecision[];
  retryCount: number;

  // Network context at submission
  networkContext: {
    skipRate: number;
    avgFeeMicrolamports: number;
    clusterSlot: number;
  };

  // Fault injection info
  faultInjected: boolean;
  faultType?: string;
}

// ============================================================================
// Event Types
// ============================================================================

export interface StackEvents {
  'slot:new': (info: SlotInfo) => void;
  'slot:confirmed': (info: SlotInfo) => void;
  'slot:finalized': (info: SlotInfo) => void;
  'leader:window': (window: LeaderWindow) => void;
  'leader:jito-window': (window: LeaderWindow) => void;
  'tx:submitted': (lifecycle: TransactionLifecycle) => void;
  'tx:processed': (lifecycle: TransactionLifecycle) => void;
  'tx:confirmed': (lifecycle: TransactionLifecycle) => void;
  'tx:finalized': (lifecycle: TransactionLifecycle) => void;
  'tx:failed': (lifecycle: TransactionLifecycle, failure: FailureInfo) => void;
  'agent:decision': (decision: AgentDecision, context: AgentContext) => void;
}
