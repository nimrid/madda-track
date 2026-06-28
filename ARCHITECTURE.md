# MADDA-TRACK — Architecture

> A production-grade Solana transaction infrastructure stack that monitors the network in real time, submits transactions intelligently via Jito bundles, tracks outcomes across commitment levels, and uses an AI agent (Anthropic Claude Sonnet 4) for autonomous operational decisions. Persists all data to SQLite and visualizes it in a Bloomberg-terminal-inspired dashboard.

---

## Table of Contents

1. [System Overview](#1-system-overview)
2. [Architecture Diagram](#2-architecture-diagram)
3. [Key Components](#3-key-components)
4. [Data Flow](#4-data-flow)
5. [Infrastructure Decisions](#5-infrastructure-decisions)
6. [Failure Handling Strategy](#6-failure-handling-strategy)
7. [AI Agent Responsibilities](#7-ai-agent-responsibilities)
8. [Commitment Level Strategy](#8-commitment-level-strategy)
9. [Project Structure](#9-project-structure)

---

## 1. System Overview

The Solana Smart Transaction Stack is a vertically integrated infrastructure system designed to solve the hard problems of transacting on Solana reliably at scale: slot-accurate network monitoring, intelligent fee calculation, bundle construction, multi-stage lifecycle tracking, and — critically — autonomous failure recovery driven by an AI reasoning engine.

The stack operates as a pipeline. Raw network telemetry flows in from Yellowstone gRPC streams and Solana RPC endpoints. That data is consumed by a chain of specialized components — each responsible for one concern — that collectively produce, submit, track, and (when necessary) retry transactions. An AI agent powered by Anthropic's Claude Sonnet 4 sits at the top of the failure-recovery loop, analyzing failures with full network context and making structured, auditable decisions about how to proceed.

### Design Principles

| Principle | Implementation |
|---|---|
| **Single Responsibility** | Each component owns exactly one concern (monitoring, scheduling, calculation, submission, tracking, classification, reasoning). |
| **Event-Driven Decoupling** | Components communicate via Node.js `EventEmitter`, never through direct method calls on siblings. |
| **Observable by Default** | Every state transition, decision, and failure is logged with timestamps, slots, and latency deltas — both as machine-readable JSON and human-readable summaries. |
| **Graceful Degradation** | Yellowstone gRPC falls back to RPC polling. AI agent errors fall back to safe abort decisions. Network errors trigger exponential backoff. |
| **Never Hardcode Fees** | Tip amounts are always computed from live on-chain `getRecentPrioritizationFees()` data, adjusted dynamically for skip rate and landing rate. |

---

## 2. Architecture Diagram

### Full System Architecture

```mermaid
graph TB
    subgraph External["External Infrastructure"]
        GRPC["Yellowstone gRPC<br/>solana-mainnet.g.alchemy.com"]
        RPC["Solana RPC<br/>JSON-RPC Endpoint"]
        JITO["Jito Block Engine<br/>mainnet.block-engine.jito.wtf"]
        ANT["Anthropic API<br/>Claude Sonnet 4"]
    end

    subgraph DataLayer["Data Layer"]
        SM["SlotMonitor<br/>━━━━━━━━━━━<br/>• gRPC streaming (primary)<br/>• RPC polling @ 400ms (fallback)<br/>• Rolling window skip rate<br/>• Priority fee percentiles"]
        LS["LeaderScheduler<br/>━━━━━━━━━━━<br/>• Epoch-aware schedule cache<br/>• slot→leader lookup<br/>• Jito validator identification"]
    end

    subgraph CoreStack["Core Transaction Pipeline"]
        TC["TipCalculator<br/>━━━━━━━━━━━<br/>• Percentile-based (p25/p50/p75)<br/>• Skip rate adjustment<br/>• Landing rate adjustment"]
        BF["BundleFactory<br/>━━━━━━━━━━━<br/>• Versioned transactions (v0)<br/>• ComputeBudget + Memo<br/>• Jito 2-tx bundles (mainnet)<br/>• 10M lamport tip cap"]
        BS["BundleSubmitter<br/>━━━━━━━━━━━<br/>• sendRawTransaction (devnet)<br/>• Jito sendBundle (mainnet)<br/>• Retry with backoff (HTTP/RPC)<br/>• Bundle status polling"]
        LT["LifecycleTracker<br/>━━━━━━━━━━━<br/>• 500ms status polling<br/>• Stage progression events<br/>• 90s hard timeout"]
        FM["FailureManager<br/>━━━━━━━━━━━<br/>• Regex-based classification<br/>• Prioritized rule matching<br/>• 8 failure categories"]
    end

    subgraph AILayer["AI Reasoning Layer"]
        RE["ReasoningEngine<br/>━━━━━━━━━━━<br/>• Prompt construction<br/>• Zod schema validation<br/>• Safe default fallbacks"]
        AI["AIAgent<br/>━━━━━━━━━━━<br/>• Anthropic Claude Sonnet 4<br/>• Prompt caching (system)<br/>• Zod-validated decisions"]
        FI["FaultInjector<br/>━━━━━━━━━━━<br/>• 7 failure modes<br/>• Deterministic scheduling<br/>• Mainnet-validated"]
    end

    subgraph Persistence["Persistence + Observability"]
        LS_DB["LifecycleStore (SQLite)<br/>━━━━━━━━━━━<br/>• WAL mode, prepared stmts<br/>• Stats aggregation<br/>• JSON export"]
        DASH["Dashboard<br/>━━━━━━━━━━━<br/>• Bloomberg terminal theme<br/>• Timeline + AI panel<br/>• Tip chart + latency table"]
    end

    ORCH["Orchestrator<br/>━━━━━━━━━━━<br/>• Pipeline coordination<br/>• Retry loop (max 3)<br/>• Devnet/mainnet routing<br/>• runSingle() + run()"]

    %% External connections
    GRPC -->|"gRPC bidirectional stream<br/>slot updates at all commitments"| SM
    RPC -->|"getSlot() × 3 commitments<br/>getRecentPrioritizationFees()"| SM
    RPC -->|"getLeaderSchedule()<br/>getEpochInfo()"| LS
    RPC -->|"getLatestBlockhash('confirmed')<br/>getSlot('confirmed')"| BF
    RPC -->|"sendRawTransaction()"| BS
    JITO -->|"sendBundle JSON-RPC"| BS
    RPC -->|"getSignatureStatuses()<br/>getBlockHeight()"| LT
    ANT -->|"messages.create()<br/>prompt caching + Zod"| AI

    %% Internal data flow
    SM -->|"slot:new / slot:confirmed<br/>slot:finalized events"| LS
    SM -->|"NetworkConditions snapshot"| TC
    SM -->|"NetworkConditions snapshot"| ORCH

    LS -->|"Leader identity<br/>Jito window detection"| ORCH

    ORCH -->|"urgency level"| TC
    TC -->|"TipRecommendation<br/>(amount + reasoning)"| ORCH
    ORCH -->|"tip + options"| BF
    BF -->|"VersionedTransaction<br/>+ BundleSubmission"| ORCH
    ORCH -->|"signed tx + metadata"| BS
    BS -->|"signature + slot"| ORCH
    ORCH -->|"signature + bundle"| LT
    LT -->|"tx:confirmed / tx:failed"| ORCH

    %% Failure path
    ORCH -->|"caught error"| FM
    FM -->|"FailureInfo<br/>(category + details)"| ORCH
    ORCH -->|"AgentContext<br/>(failure + network + history)"| AI
    AI -->|"prompt pair"| RE
    RE -->|"systemPrompt + userPrompt"| AI
    AI -->|"AgentDecision<br/>(action + reasoning + mods)"| ORCH

    %% Fault injection
    FI -->|"FaultCheckResult"| ORCH

    %% Logging
    ORCH -->|"lifecycle + failure<br/>+ decisions + network"| LS_DB
    LS_DB -->|"lifecycle.json export"| DASH

    %% Styling
    classDef external fill:#1a1a2e,stroke:#e94560,color:#eee,stroke-width:2px
    classDef data fill:#16213e,stroke:#0f3460,color:#eee,stroke-width:2px
    classDef core fill:#0f3460,stroke:#533483,color:#eee,stroke-width:2px
    classDef ai fill:#533483,stroke:#e94560,color:#eee,stroke-width:2px
    classDef logging fill:#2d4059,stroke:#ea5455,color:#eee,stroke-width:2px
    classDef orch fill:#e94560,stroke:#fff,color:#fff,stroke-width:3px

    class GRPC,RPC,JITO,ANT external
    class SM,LS data
    class TC,BF,BS,LT,FM core
    class RE,AI,FI ai
    class LS_DB,DASH logging
    class ORCH orch
```

### Component Interaction Map

```mermaid
graph LR
    subgraph EventBus["EventEmitter Bus"]
        E1["slot:new"]
        E2["slot:confirmed"]
        E3["slot:finalized"]
        E4["leader:jito-window"]
        E5["tx:submitted"]
        E6["tx:processed"]
        E7["tx:confirmed"]
        E8["tx:finalized"]
        E9["tx:failed"]
        E10["agent:decision"]
    end

    SM["SlotMonitor"] --> E1 & E2 & E3
    LS["LeaderScheduler"] --> E4
    LT["LifecycleTracker"] --> E5 & E6 & E7 & E8 & E9

    E1 --> LS
    E7 --> ORCH["Orchestrator"]
    E9 --> ORCH

    classDef event fill:#2d4059,stroke:#ea5455,color:#eee
    classDef comp fill:#0f3460,stroke:#533483,color:#eee
    class E1,E2,E3,E4,E5,E6,E7,E8,E9,E10 event
    class SM,LS,LT,ORCH comp
```

---

## 3. Key Components

### 3.1 SlotMonitor

**Module**: `src/core/slot-monitor.ts` · **Extends**: `EventEmitter`

The SlotMonitor is the foundational data source for the entire stack. It maintains a real-time view of Solana's slot progression across all three commitment levels and computes derived signals (skip rate, priority fee percentiles) that downstream components consume.

**Primary Path — Yellowstone gRPC Streaming**

When a Yellowstone gRPC endpoint is configured (e.g., `solana-mainnet.g.alchemy.com`), the monitor opens a bidirectional gRPC stream using `@triton-one/yellowstone-grpc`. The subscription request covers slot updates at all commitment levels:

```
commitment: 0 (PROCESSED)
filterByCommitment: false  → receives PROCESSED, CONFIRMED, FINALIZED
```

This delivers near-zero-latency slot updates — typically under 100ms from the validator publishing the slot to the monitor receiving it. The gRPC stream also handles:

- **Keepalive**: `grpc.keepalive_time_ms = 15_000` prevents idle disconnects.
- **Reconnection**: On stream error, waits 3 seconds and attempts reconnection. If reconnection fails, falls back to RPC polling transparently.
- **Ping/Pong**: Responds to gRPC ping frames to maintain connection health.

**Fallback Path — RPC Polling**

When gRPC is unavailable, the monitor polls three `getSlot()` calls in parallel — one per commitment level — every **400ms** (approximately one Solana slot time):

```typescript
const [processedSlot, confirmedSlot, finalizedSlot] = await Promise.all([
  connection.getSlot('processed'),
  connection.getSlot('confirmed'),
  connection.getSlot('finalized'),
]);
```

RPC failures trigger exponential backoff: starting at 500ms, multiplied by 2× per consecutive failure, capped at 30 seconds.

**Skip Rate Calculation**

The monitor maintains a rolling window of the last 100 processed slots. Skip rate is computed by examining gaps between consecutive entries:

```
skipRate = skippedSlots / totalGap
```

A gap of `N` between consecutive observed slots means `N - 1` slots were skipped. This metric directly influences tip calculation — higher skip rates warrant higher tips.

**Priority Fee Caching**

Calls `getRecentPrioritizationFees()` periodically (every 5s in gRPC mode, every poll cycle in RPC mode) and caches computed percentiles (average, median, p75) for efficient access by the TipCalculator.

**Emitted Events**

| Event | Payload | When |
|---|---|---|
| `slot:new` | `SlotInfo` | New processed slot exceeds previous high |
| `slot:confirmed` | `SlotInfo` | New confirmed slot exceeds previous high |
| `slot:finalized` | `SlotInfo` | New finalized slot exceeds previous high |

---

### 3.2 LeaderScheduler

**Module**: `src/core/leader-scheduler.ts` · **Extends**: `EventEmitter`

The LeaderScheduler fetches and caches the Solana leader schedule on a per-epoch basis, then cross-references each leader slot with a set of known Jito validator identities to identify optimal bundle submission windows.

**Schedule Lifecycle**

1. On initialization, calls `getEpochInfo()` to determine the current epoch and its start slot.
2. Fetches the full leader schedule via `getLeaderSchedule()`, which returns a map of `validator → slotIndices[]`.
3. Inverts this into a `Map<absoluteSlot, validatorPubkey>` for O(1) lookups.
4. Listens for `slot:new` events and re-fetches on epoch boundaries.

**Jito Validator Identification**

A hardcoded set of known Jito-Solana validator identity keys is maintained:

```typescript
const KNOWN_JITO_VALIDATORS: ReadonlySet<string> = new Set([
  'J1to3yUfAJZR3SuanpMCSkpTEJZG3yncYMmfGEgh8Rtv',
  'J1to2NAwSFpGcrLbNFbQkiYLnMEkfUQ3xoYAcsKGx6c',
  'J1to1yufRnoWn81KYg1XkTWzmKjnYSnmE2VY8DGUJ9Qv',
]);
```

When the monitor detects that the *next* slot is assigned to a Jito validator, it emits a `leader:jito-window` event. This allows the Orchestrator to time bundle submissions to coincide with Jito leader windows on mainnet — the only slots where Jito bundles can land.

**Public API**

| Method | Purpose |
|---|---|
| `getCurrentLeader(slot)` | Return the validator identity for a specific slot |
| `getNextLeaders(slot, count)` | Return the next N leader windows (4 slots each) |
| `isJitoLeaderWindow(slot)` | Check if a slot is led by a known Jito validator |
| `getNextJitoSlot(slot)` | Scan up to 200 slots ahead for the next Jito slot |

---

### 3.3 TipCalculator

**Module**: `src/core/tip-calculator.ts`

The TipCalculator computes dynamic Jito tip amounts by combining on-chain fee data with two live feedback signals. Tips are **never hardcoded** — they adapt to current network conditions in real time.

**Calculation Pipeline**

```mermaid
graph LR
    A["getRecentPrioritizationFees()"] --> B["Rolling Window<br/>(50 entries)"]
    B --> C["Percentile Selection<br/>p25 / p50 / p75"]
    C --> D["Floor Enforcement<br/>Mainnet: 2M–3M / Devnet: 5K–25K"]
    D --> E["Skip Rate Multiplier<br/>≥20%: ×1.5 / ≥10%: ×1.25 / ≥5%: ×1.1"]
    E --> F["Landing Rate Multiplier<br/><30%: ×2.0 / <50%: ×1.5 / <70%: ×1.2"]
    F --> G["Final Tip<br/>(lamports)"]

    classDef step fill:#0f3460,stroke:#533483,color:#eee
    class A,B,C,D,E,F,G step
```

**Urgency Levels**

| Urgency | Percentile | Devnet Floor | Mainnet Floor |
|---|---|---|---|
| `low` | p25 | 5,000 lamports | 2,000,000 lamports |
| `medium` | p50 | 10,000 lamports | 2,500,000 lamports |
| `high` | p75 | 25,000 lamports | 3,000,000 lamports |

The mainnet floors are significantly higher than devnet because Jito's relayer has an undocumented spam filter that silently drops low-value bundles (see [Jito Tip Filter Discovery](#jito-tip-filter-discovery) below). The hard cap is **10,000,000 lamports** (0.01 SOL) on mainnet and **100,000 lamports** on devnet.

**Adjustment Multipliers**

The base tip is scaled by two independent multipliers that compound:

*Skip Rate Adjustment* — when the network skip rate (from SlotMonitor's rolling window) exceeds thresholds:

| Skip Rate ≥ | Multiplier |
|---|---|
| 20% | ×1.5 |
| 10% | ×1.25 |
| 5% | ×1.1 |

*Landing Rate Adjustment* — when the Orchestrator-reported landing rate drops:

| Landing Rate < | Multiplier |
|---|---|
| 30% | ×2.0 |
| 50% | ×1.5 |
| 70% | ×1.2 |

Each tip recommendation includes a full reasoning string documenting which adjustments were applied and why, making the calculation fully auditable.

---

### 3.4 BundleFactory

**Module**: `src/core/bundle-factory.ts`

The BundleFactory constructs signed versioned transactions (v0) for submission. It operates in two modes based on the target network.

**Devnet Mode** (current)

Builds a four-instruction transaction:

1. **`ComputeBudgetProgram.setComputeUnitPrice`** — sets the priority fee in micro-lamports per compute unit, derived from the tip amount: `microLamportsPerCU = ⌈(tipAmount × 1,000,000) / 200,000⌉`
2. **`ComputeBudgetProgram.setComputeUnitLimit`** — caps compute units at 200,000
3. **`SystemProgram.transfer`** — self-transfer of 0 lamports (ensures the transaction has a real on-chain instruction)
4. **Memo instruction** — writes `SmartTxStack submission #N at slot S` via Memo Program v2 for explorer visibility

**Mainnet Mode**

Constructs a separate tip transaction transferring SOL to one of eight known Jito tip accounts, randomly selected per bundle:

```
96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5
HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe
Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY
ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49
DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh
ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt
DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL
3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT
```

**Blockhash Strategy**

- **Fresh path**: Fetches blockhash at `confirmed` commitment via `getLatestBlockhash('confirmed')`. This preserves ~95% of the validity window (~150 slots ≈ 60s).
- **Stale path** (fault injection): Fetches a real blockhash but sets `lastValidBlockHeight = 0`, forcing immediate expiry detection without waiting for natural expiry.

**Versioned Transactions**

All transactions use the v0 message format (`compileToV0Message()`), providing forward compatibility with Address Lookup Tables for future instruction batching and reduced transaction size.

---

### 3.5 BundleSubmitter

**Module**: `src/core/bundle-submitter.ts`

Handles the actual network submission of signed transactions, with separate paths for devnet and mainnet.

**Devnet**: `sendRawTransaction`

```typescript
await connection.sendRawTransaction(serialized, {
  skipPreflight: false,         // Simulation errors surface immediately
  preflightCommitment: 'confirmed',
  maxRetries: 0,                // Retries are self-managed by Orchestrator
});
```

Key design choice: `maxRetries: 0` prevents the Solana web3.js library from retrying internally. The Orchestrator owns the retry loop and needs full control over when and how retries happen — especially since retries may involve parameter modifications recommended by the AI agent.

**Mainnet**: Jito Block Engine JSON-RPC

Posts bundles to the Jito Block Engine as base-58 encoded transaction arrays:

```json
{
  "jsonrpc": "2.0",
  "method": "sendBundle",
  "params": [["<base58-tx-1>", "<base58-tx-2>"]]
}
```

The endpoint URL is configurable via `JITO_BLOCK_ENGINE_URL`, defaulting to `https://mainnet.block-engine.jito.wtf/api/v1/bundles`.

---

### 3.6 LifecycleTracker

**Module**: `src/core/lifecycle-tracker.ts` · **Extends**: `EventEmitter`

The LifecycleTracker is the observability backbone of the stack. After a transaction is submitted, it polls `getSignatureStatuses()` every **500ms** to detect stage transitions and records precise timestamps and slot numbers at each step.

**Tracked Stages**

```
submitted → processed → confirmed → finalized
```

Each stage transition records:
- ISO timestamp
- Slot number
- Delta (ms) from the previous stage

**Failure Detection**

Three failure conditions are detected during polling:

| Condition | Detection Method | Result |
|---|---|---|
| **Blockhash expiry** | `getBlockHeight('confirmed') > lastValidBlockHeight` before `processed` | `BLOCKHASH_EXPIRED` |
| **On-chain error** | `status.err` is non-null in `getSignatureStatuses` | Error is classified |
| **Timeout** | 90-second `setTimeout` fires before finalization | `TIMEOUT` |

**Waiter Pattern**

The tracker implements a waiter pattern for callers that need to block until a specific commitment is reached:

```typescript
const lifecycle = tracker.trackTransaction(sig, submission);
const confirmed = await tracker.waitForConfirmation(sig, 'confirmed');
```

Multiple waiters can register for different targets on the same transaction. Waiters are resolved when their target stage is reached, or rejected on failure/timeout.

**Concurrent Tracking**

Multiple transactions can be tracked simultaneously. Each is stored in an internal `Map<string, TrackedEntry>` with its own polling interval and timeout timer.

---

### 3.7 FailureManager

**Module**: `src/core/failure-manager.ts`

The FailureManager classifies raw errors — whether from RPC rejections, on-chain execution failures, or timeouts — into one of eight actionable categories.

**Classification Rules**

Rules are evaluated in priority order; the **first match wins**:

| Priority | Category | Trigger Patterns |
|---|---|---|
| 1 | `BLOCKHASH_EXPIRED` | `BlockhashNotFound`, `TransactionExpiredBlockheightExceeded`, `blockhash.*not found` |
| 2 | `COMPUTE_EXCEEDED` | `ComputationalBudgetExceeded`, `exceeded CU meter`, `compute budget` |
| 3 | `INSUFFICIENT_FUNDS` | `insufficient funds`, `insufficient lamports`, `0x1` |
| 4 | `BUNDLE_FAILURE` | `bundle`, `simulation failed`, `bundle rejected` |
| 5 | `NETWORK_ERROR` | `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `429`, `503` |
| 6 | `TIMEOUT` | `timeout`, `timed out`, `TransactionExpiredTimeoutError` |
| 7 | `FEE_TOO_LOW` | Inferred: timeout after retries (not pattern-matched) |
| 8 | `UNKNOWN` | No rule matched |

**Log-Aware Classification**

Rules can optionally inspect transaction log lines (from the Solana runtime) in addition to error messages, catching cases where the error message is generic but the logs contain the specific failure reason.

**Timeout Reclassification**

The `classifyTimeout()` method implements a heuristic: the first timeout is classified as `TIMEOUT` (benefit of the doubt), but subsequent timeouts on the same transaction are reclassified as `FEE_TOO_LOW` — the inference being that if the transaction didn't land after multiple attempts, the priority fee is not competitive.

---

### 3.8 AIAgent

**Module**: `src/ai/ai-agent.ts`

The AIAgent is an autonomous operator that analyzes transaction failures and makes corrective decisions. It uses Anthropic's Claude Sonnet 4 (`claude-sonnet-4-20250514`) with prompt caching on the system prompt and Zod schema validation for structured output.

**Architecture**

```mermaid
graph TB
    CTX["AgentContext<br/>━━━━━━━━━━━<br/>• TransactionLifecycle<br/>• FailureInfo<br/>• NetworkConditions<br/>• Previous decisions<br/>• Landing rate"] --> RE["ReasoningEngine<br/>━━━━━━━━━━━<br/>buildFailureAnalysisPrompt()"]

    RE --> |"systemPrompt +<br/>userPrompt"| CONV["Conversation History<br/>━━━━━━━━━━━<br/>Per-transaction<br/>multi-turn context"]

    CONV --> ANT["Anthropic API<br/>━━━━━━━━━━━<br/>Claude Sonnet 4<br/>temperature: 0.3<br/>max_tokens: 1024<br/>prompt caching: system"]

    ANT --> PARSE["ReasoningEngine<br/>━━━━━━━━━━━<br/>parseAgentResponse()<br/>validateDecision()"]

    PARSE --> DEC["AgentDecision<br/>━━━━━━━━━━━<br/>• action<br/>• reasoning<br/>• modifications<br/>• confidence"]

    classDef input fill:#533483,stroke:#e94560,color:#eee
    classDef process fill:#0f3460,stroke:#533483,color:#eee
    classDef output fill:#e94560,stroke:#fff,color:#fff

    class CTX input
    class RE,CONV,ANT,PARSE process
    class DEC output
```

**Multi-Turn Reasoning**

The agent maintains per-transaction conversation history (`Map<signature, ConversationMessage[]>`). When a transaction fails multiple times, the model sees all previous attempts and decisions, enabling it to reason about why earlier strategies didn't work and try different approaches.

**Decision Schema**

```typescript
interface AgentDecision {
  action: 'retry' | 'retry_modified' | 'abort' | 'wait';
  reasoning: string;           // Natural language reasoning chain
  modifications?: {
    refreshBlockhash: boolean;  // Fetch new blockhash
    newTipAmount?: number;      // Adjusted tip (lamports)
    delayMs?: number;           // Wait before retry
    adjustComputeUnits?: number;// Changed CU limit
  };
  confidence: number;          // 0.0 – 1.0
  timestamp: string;           // ISO 8601
  model: string;               // 'claude-sonnet-4-20250514'
  tokensUsed?: number;
}
```

**Error Resilience**

If the Anthropic API call fails (network error, rate limit, invalid response), the agent returns a safe default:

```typescript
{ action: 'abort', reasoning: 'AI agent error: ...', confidence: 0 }
```

This ensures the retry pipeline never blocks on AI infrastructure issues.

---

### 3.9 ReasoningEngine

**Module**: `src/ai/reasoning-engine.ts`

The ReasoningEngine is the prompt engineering and response parsing layer that sits between the AIAgent and the Anthropic API. It constructs rich, context-laden prompts and validates model outputs against Zod schemas.

**System Prompt**

The system prompt teaches the model about:
- Solana blockhash mechanics (150-slot validity window)
- Commitment levels and their properties
- All eight failure categories and their typical causes
- The four available actions and when each is appropriate
- The exact JSON response schema expected

**User Prompt Construction**

For failure analysis, the user prompt includes:

| Section | Data |
|---|---|
| Transaction Details | Signature, bundle ID, blockhash, tip amount, submission slot, fault injection status |
| Failure Context | Error category, raw error, details, logs, retry count |
| Timing Analysis | Slots since submission, estimated blockhash age, expiry likelihood |
| Network Conditions | Current/confirmed/finalized slots, skip rate, fee percentiles |
| Historical Performance | Landing rate |
| Previous Decisions | Full action/reasoning/confidence for all prior attempts |
| Lifecycle Stages | All stages reached with timestamps and deltas |

**Response Validation**

Parsed decisions are validated against these rules:
1. `action` must be one of the four allowed values
2. `reasoning` must be a non-empty string
3. `confidence` must be in [0, 1]
4. `retry_modified` actions **must** specify at least one modification

Invalid decisions fall back to `{ action: 'abort', confidence: 0 }`.

---

### 3.10 FaultInjector

**Module**: `src/ai/fault-injector.ts`

The FaultInjector deliberately creates failure scenarios for the AI agent to demonstrate its reasoning capabilities. Injection is deterministic and transparent.

**Injection Strategy**

Given N total submissions (default 15), the FaultInjector activates when N ≥ 7 (the `MIN_SUBMISSIONS_FOR_FAULTS` threshold). The last 7 submissions are faulted:

| Submission | Fault Type | What It Injects |
|---|---|---|
| N−7 | `account_lock_conflict` | Simulates a transaction trying to write-lock a heavily contended account |
| N−6 | `blockhash_not_found` | Submits a completely fabricated blockhash (`111...1`) |
| N−5 | `invalid_tip_account` | Tips a random keypair instead of a whitelisted Jito account |
| N−4 | `missing_tip_tx` | Omits the tip transaction from the bundle entirely |
| N−3 | `low_compute_limit` | Sets ComputeUnitLimit to 50 CUs, causing simulation failure |
| N−2 | `stale_blockhash` | Uses `lastValidBlockHeight = 0`, forcing immediate expiry |
| N−1 | `low_tip` | Forces tip to 1,000 lamports |

**Expected AI Agent Responses (Validated on Mainnet)**

| Fault | Jito Response | Error Surfaced | Expected AI Action |
|---|---|---|---|
| `account_lock_conflict` | `200 OK` (silently dropped) | `BLOCKHASH_EXPIRED` | `retry_modified` with fresh blockhash |
| `blockhash_not_found` | `200 OK` (silently dropped) | `BLOCKHASH_EXPIRED` | `retry_modified` with fresh blockhash |
| `invalid_tip_account` | `HTTP 400` (rejected) | `UNKNOWN` (Jito error) | `abort` — fatal config error |
| `missing_tip_tx` | `HTTP 400` (rejected) | `UNKNOWN` (Jito error) | `abort` — fatal config error |
| `low_compute_limit` | `200 OK` (silently dropped) | `BLOCKHASH_EXPIRED` | `retry_modified` with fresh blockhash |
| `stale_blockhash` | `200 OK` (silently dropped) | `BLOCKHASH_EXPIRED` | `retry_modified` with `refreshBlockhash: true` |
| `low_tip` | `200 OK` (silently dropped) | `BLOCKHASH_EXPIRED` | `retry_modified` with `newTipAmount` increased |

> **Key Discovery**: On mainnet, Jito's Block Engine does **not** return simulation errors to the caller. Bundles with compute budget overflows, account lock conflicts, or fabricated blockhashes are all accepted (`200 OK`) and then silently dropped internally. Only structural bundle errors (missing tip tx, invalid tip account) produce an immediate `HTTP 400`. This means that to the submitter, simulation failures are indistinguishable from being out-bid on the tip — both manifest as `BLOCKHASH_EXPIRED` after a ~60-second timeout.

---

### 3.11 LifecycleStore (SQLite)

**Module**: `src/lifecycle/store.ts`

The LifecycleStore replaces the earlier JSON-file-based LifecycleLogger with a production-grade SQLite persistence layer. It uses WAL mode for concurrent reads and prepared statements for performance.

**Database**: `logs/lifecycle.db`

**Tables**

| Table | Purpose |
|---|---|
| `bundles` | One row per submission — all lifecycle fields, latencies, failure info, network context |
| `ai_decisions` | One row per AI agent decision — linked to bundle via `bundle_id` |

**Key Methods**

| Method | Returns |
|---|---|
| `recordEntry()` | Writes a `LifecycleLogEntry` + its AI decisions to SQLite |
| `getEntries()` | All entries as `LifecycleLogEntry[]` |
| `getStats()` | Aggregate stats (total, successes, failures, faults, avg latency, avg tip, landing rate, failure breakdown) |
| `getLatencyTimeseries()` | Per-entry latency data for charting |
| `exportJSON()` / `exportToFile()` | JSON export for the dashboard (`logs/lifecycle.json`) |

**Logged Fields per Entry**

Each `LifecycleLogEntry` captures:
- Bundle metadata (ID, signature, tip, blockhash)
- Per-stage timestamps and slots (submitted, processed, confirmed, finalized)
- Latency deltas between stages (ms)
- Total end-to-end latency
- Success/failure status with classification
- All AI agent decisions with full reasoning chains
- Network context at submission time (skip rate, fee, slot)
- Fault injection metadata

---

### 3.12 Dashboard

**Directory**: `dashboard/`

A Bloomberg-terminal-inspired ops dashboard that reads `logs/lifecycle.json` and visualizes the full transaction lifecycle. Built with vanilla HTML/CSS/JS (no frameworks), served by a lightweight Node HTTP server.

**Architecture**

```
dashboard/
├── index.html              # Lean markup (no inline CSS/JS)
├── styles.css              # Design system: #0a0a0a bg, #00ff88 Solana green
├── js/
│   ├── app.js              # Entry point: data loading, refresh, wiring
│   ├── utils.js            # Shared: truncate, formatNumber, escapeHtml
│   ├── stats.js            # Stats bar KPI renderer (8 cards)
│   ├── timeline.js         # Lifecycle timeline bars + stage width calc
│   ├── ai-panel.js         # AI reasoning panel (decisions, confidence)
│   ├── chart.js            # SVG tip market bar chart
│   └── table.js            # Latency table with anomaly highlighting
├── serve.ts                # HTTP server (syncs lifecycle.json from logs/)
└── generate-sample.ts      # Sample data generator (12 entries)
```

**Panels**

| Panel | Description |
|---|---|
| Stats Bar | 8 KPIs: total, confirmed, failed, avg tip, avg latency, faults, skip rate, latency range |
| Timeline | Horizontal color-coded bars (submitted → processed → confirmed → finalized) per bundle |
| AI Panel | Click any bundle → agent decisions with confidence bars, modifications, network context |
| Tip Chart | SVG bar chart of last 15 bundles, green/red by outcome |
| Latency Table | Sortable table with Solscan links, anomaly highlighting (>10s = orange) |

**Run**: `npm run dashboard` → http://localhost:3000

---

### 3.13 Orchestrator

**Module**: `src/orchestrator.ts`

The Orchestrator is the top-level execution engine that ties all components together. It manages the full lifecycle from initialization through submission, tracking, failure recovery, and persistence. Supports two execution modes: `run()` (full 12-submission pipeline with fault injection) and `runSingle()` (single submission, no faults — ideal for mainnet).

**Initialization Sequence**

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant C as Connection
    participant SM as SlotMonitor
    participant LS as LeaderScheduler
    participant TC as TipCalculator
    participant BF as BundleFactory
    participant BS as BundleSubmitter
    participant LT as LifecycleTracker
    participant FM as FailureManager
    participant AI as AIAgent
    participant RE as ReasoningEngine
    participant FI as FaultInjector
    participant LS_DB as LifecycleStore

    O->>C: new Connection(rpcUrl, {confirmed, 90s timeout})
    O->>O: Parse wallet from WALLET_PRIVATE_KEY
    O->>C: getBalance() — check wallet funding
    alt Balance < 0.01 SOL (devnet)
        O->>C: requestAirdrop(2 SOL)
    end

    O->>SM: new SlotMonitor(connection, config)
    O->>LS: new LeaderScheduler(connection, slotMonitor)
    O->>TC: new TipCalculator(connection, slotMonitor)
    O->>BF: new BundleFactory(connection, wallet, config)
    O->>BS: new BundleSubmitter(connection, config)
    O->>LT: new LifecycleTracker(connection)
    O->>FM: new FailureManager()
    O->>RE: new ReasoningEngine()
    O->>AI: new AIAgent(config, reasoningEngine)
    O->>FI: new FaultInjector()
    O->>LS_DB: new LifecycleStore(logDir)

    O->>SM: start() — begin gRPC/RPC monitoring
    Note over O: Wait 5s for network stabilization
    O->>LS: initialize() — fetch leader schedule
    O->>TC: refreshFeeData() — pre-warm fee window
```

**Retry Loop**

The Orchestrator implements a max-3-retry loop per submission:

```mermaid
graph TD
    START["Start Submission"] --> FAULT{"Fault Injection?"}
    FAULT -->|Yes| INJECT["Apply fault<br/>(stale blockhash or low tip)"]
    FAULT -->|No| CALC
    INJECT --> CALC["Calculate Tip<br/>(TipCalculator)"]
    CALC --> BUILD["Build Transaction<br/>(BundleFactory)"]
    BUILD --> SUBMIT["Submit Transaction<br/>(BundleSubmitter)"]
    SUBMIT --> TRACK["Track Lifecycle<br/>(LifecycleTracker)"]
    TRACK --> WAIT{"Wait for<br/>Confirmation"}

    WAIT -->|"✅ Confirmed"| SUCCESS["Log Success<br/>Track to Finalized (async)"]
    WAIT -->|"❌ Failed"| CLASSIFY["Classify Error<br/>(FailureManager)"]

    CLASSIFY --> AIAGENT["Invoke AI Agent<br/>(AIAgent)"]
    AIAGENT --> DECISION{"AI Decision?"}

    DECISION -->|"abort"| LOGFAIL["Log Failure"]
    DECISION -->|"wait"| DELAY["Wait delayMs"] --> RETRY
    DECISION -->|"retry / retry_modified"| RETRY{"Retries ≤ 3?"}

    RETRY -->|Yes| APPLY["Apply Modifications<br/>• Refresh blockhash<br/>• Adjust tip<br/>• Adjust CU"] --> BUILD
    RETRY -->|No| LOGFAIL

    SUBMIT -->|"Submission Error"| SUBMERR["Classify Error"] --> AIAGENT

    classDef success fill:#27ae60,stroke:#fff,color:#fff
    classDef fail fill:#e74c3c,stroke:#fff,color:#fff
    classDef process fill:#0f3460,stroke:#533483,color:#eee
    classDef decision fill:#533483,stroke:#e94560,color:#eee

    class SUCCESS success
    class LOGFAIL fail
    class START,INJECT,CALC,BUILD,SUBMIT,TRACK,CLASSIFY,AIAGENT,DELAY,APPLY,SUBMERR process
    class FAULT,WAIT,DECISION,RETRY decision
```

---

## 4. Data Flow

### 4.1 Successful Submission Flow

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant TC as TipCalculator
    participant SM as SlotMonitor
    participant BF as BundleFactory
    participant RPC as Solana RPC
    participant BS as BundleSubmitter
    participant LT as LifecycleTracker
    participant LS_DB as LifecycleStore

    O->>TC: calculateTip('medium')
    TC->>SM: getNetworkConditions()
    SM-->>TC: {skipRate: 0.03, avgFee: 1200, p75Fee: 2500}
    TC->>RPC: getRecentPrioritizationFees()
    RPC-->>TC: fee entries[]
    TC-->>O: {amount: 10000, reasoning: "p50 base + skip adj"}

    O->>BF: createSubmission(10000, submissionNumber)
    BF->>RPC: getLatestBlockhash('confirmed')
    RPC-->>BF: {blockhash, lastValidBlockHeight}
    BF->>RPC: getSlot('confirmed')
    RPC-->>BF: currentSlot
    BF-->>O: {transaction: VersionedTransaction, submission: BundleSubmission}

    O->>BS: submitTransaction(transaction, submission)
    BS->>RPC: sendRawTransaction(serialized, {skipPreflight: false})
    RPC-->>BS: signature
    BS-->>O: {signature, slot}

    O->>LT: trackTransaction(signature, submission)
    LT-->>O: lifecycle (live reference)
    O->>LT: waitForConfirmation(signature, 'confirmed')

    loop Every 500ms
        LT->>RPC: getSignatureStatuses([signature])
        LT->>RPC: getBlockHeight('confirmed')
    end

    Note over LT: Status: processed
    LT-->>LT: advanceStage('processed', slot)
    LT->>LT: emit('tx:processed')

    Note over LT: Status: confirmed
    LT-->>LT: advanceStage('confirmed', slot)
    LT->>LT: emit('tx:confirmed')
    LT-->>O: lifecycle (confirmed)

    O->>LS_DB: recordEntry(lifecycle, undefined, [], networkConditions)
    LS_DB->>LS_DB: Write to SQLite + export lifecycle.json

    Note over O: Continue tracking to finalized (non-blocking)
    O->>LT: waitForConfirmation(signature, 'finalized')
    LT-->>O: lifecycle (finalized, async)
```

### 4.2 Failure + AI Retry Flow

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant FI as FaultInjector
    participant BF as BundleFactory
    participant BS as BundleSubmitter
    participant LT as LifecycleTracker
    participant FM as FailureManager
    participant AI as AIAgent
    participant RE as ReasoningEngine
    participant ANT as Anthropic API
    participant LS_DB as LifecycleStore

    O->>FI: shouldInjectFault(10, 12)
    FI-->>O: {inject: true, faultType: 'stale_blockhash'}

    O->>BF: createSubmission(tip, n, {staleBlockhash: true})
    Note over BF: lastValidBlockHeight = 0
    BF-->>O: {transaction, submission}

    O->>BS: submitTransaction(transaction, submission)
    BS-->>O: {signature, slot}

    O->>LT: trackTransaction(signature, submission)
    O->>LT: waitForConfirmation(signature, 'confirmed')

    Note over LT: getBlockHeight() > 0 → EXPIRED
    LT->>LT: handleBlockhashExpired()
    LT-->>O: reject(Error: 'Blockhash expired')

    O->>FM: classifyError(error)
    FM-->>O: {category: 'BLOCKHASH_EXPIRED', details: '...'}

    O->>O: Build AgentContext with failure + network + history

    O->>AI: analyzeFailure(agentContext)
    AI->>RE: buildFailureAnalysisPrompt(context)
    RE-->>AI: {systemPrompt, userPrompt}
    AI->>ANT: messages.create({model: 'claude-sonnet-4-20250514', prompt caching})
    ANT-->>AI: Zod-validated JSON response
    AI->>RE: parseAgentResponse(response)
    RE-->>AI: validated AgentDecision

    AI-->>O: {action: 'retry_modified', reasoning: 'Blockhash expired...', modifications: {refreshBlockhash: true, newTipAmount: 15000}, confidence: 0.9}

    Note over O: Apply AI recommendations
    O->>LT: stopTracking(oldSignature)
    O->>BF: createSubmission(15000, n, {staleBlockhash: false})
    BF-->>O: {newTransaction, newSubmission}

    O->>BS: submitTransaction(newTransaction, newSubmission)
    BS-->>O: {newSignature, slot}

    O->>LT: trackTransaction(newSignature, newSubmission)
    O->>LT: waitForConfirmation(newSignature, 'confirmed')
    LT-->>O: lifecycle (confirmed ✅)

    O->>LS_DB: recordEntry(lifecycle, undefined, [aiDecision], networkConditions)
```

---

## 5. Infrastructure Decisions

### 5.1 Yellowstone gRPC over Pure RPC Polling

| Dimension | Yellowstone gRPC | RPC Polling |
|---|---|---|
| **Latency** | ~50–100ms from validator | ~400ms+ (poll interval + RPC round trip) |
| **Bandwidth** | Server-push, minimal overhead | 3× `getSlot()` calls per cycle |
| **Reliability** | Persistent stream with keepalive | Subject to rate limits |
| **Commitment Levels** | All levels in single subscription | Requires separate calls |
| **Fallback** | Automatic → RPC polling on failure | Primary mode |

The gRPC path provides ~4× lower latency for slot detection, which directly improves the stack's ability to time submissions relative to leader windows and detect blockhash expiry early.

### 5.2 Confirmed Commitment for Blockhash Fetching

```mermaid
graph LR
    subgraph Validity["Blockhash Validity Window (~150 slots)"]
        A["Slot 0<br/>Block produced"] --> B["Slot 150<br/>Blockhash expires"]
    end

    subgraph Confirmed["Using 'confirmed' blockhash"]
        C["Fetch<br/>~2s lag"] --> D["~148 slots<br/>remaining<br/>(~95% window)"]
    end

    subgraph Finalized["Using 'finalized' blockhash"]
        E["Fetch<br/>~32 slot lag"] --> F["~118 slots<br/>remaining<br/>(~79% window)"]
    end

    classDef good fill:#27ae60,stroke:#fff,color:#fff
    classDef warn fill:#f39c12,stroke:#fff,color:#fff

    class D good
    class F warn
```

Using `confirmed` commitment for `getLatestBlockhash()` preserves ~95% of the blockhash validity window versus `finalized` which loses ~15–20% due to the ~32-slot finalization lag. Since confirmed blockhashes have supermajority vote support, the revert risk is negligible (~0.02% under normal conditions).

### 5.3 Dual Confirmation Strategy

The stack uses two complementary confirmation mechanisms:

1. **Stream-based (primary)**: Yellowstone gRPC slot updates detect when a transaction's slot reaches confirmed/finalized commitment.
2. **RPC polling (fallback)**: `getSignatureStatuses()` every 500ms provides explicit per-signature confirmation independent of the slot stream.

This dual approach ensures confirmation detection even when one path experiences issues.

### 5.4 EventEmitter Pattern for Decoupled Communication

Components never call methods on sibling components directly. Instead:

- **SlotMonitor** emits `slot:new`, `slot:confirmed`, `slot:finalized`
- **LeaderScheduler** listens to `slot:new` and emits `leader:jito-window`
- **LifecycleTracker** emits `tx:processed`, `tx:confirmed`, `tx:finalized`, `tx:failed`

This decoupling means components can be tested in isolation, replaced, or extended without modifying callers.

### 5.5 Versioned Transactions (v0)

All transactions use the v0 message format via `compileToV0Message()`. While the current implementation doesn't use Address Lookup Tables, the v0 format provides:

- Forward compatibility with lookup table integration
- Ability to reference up to 256 accounts via lookup tables (vs. 35 in legacy)
- Reduced transaction size for complex instruction sets

### 5.6 Zero Internal Retries

`sendRawTransaction` is called with `maxRetries: 0`. The Solana web3.js library's built-in retry logic is disabled because:

1. The Orchestrator needs full control over retry timing
2. Retries may require parameter modifications (new blockhash, adjusted tip)
3. AI agent decisions must be applied between attempts
4. Each retry attempt needs independent lifecycle tracking

---

## 6. Failure Handling Strategy

### 6.1 Decision Tree

```mermaid
graph TD
    ERROR["Transaction Error<br/>or Timeout"] --> CLASSIFY["FailureManager.classifyError()"]

    CLASSIFY --> CAT{"Error Category"}

    CAT -->|"BLOCKHASH_EXPIRED"| BH["AI Agent Analysis"]
    CAT -->|"FEE_TOO_LOW"| FEE["AI Agent Analysis"]
    CAT -->|"COMPUTE_EXCEEDED"| CU["AI Agent Analysis"]
    CAT -->|"BUNDLE_FAILURE"| BUN["AI Agent Analysis"]
    CAT -->|"NETWORK_ERROR"| NET["AI Agent Analysis"]
    CAT -->|"TIMEOUT"| TO["AI Agent Analysis"]
    CAT -->|"INSUFFICIENT_FUNDS"| INS["AI Agent Analysis"]
    CAT -->|"UNKNOWN"| UNK["AI Agent Analysis"]

    BH --> BH_D["Typical AI Decision:<br/>retry_modified<br/>• refreshBlockhash: true<br/>• Recalculate tip<br/>• confidence: 0.85–0.95"]
    FEE --> FEE_D["Typical AI Decision:<br/>retry_modified<br/>• newTipAmount: increased<br/>• refreshBlockhash: true<br/>• confidence: 0.7–0.85"]
    CU --> CU_D["Typical AI Decision:<br/>retry_modified<br/>• adjustComputeUnits: higher<br/>• confidence: 0.6–0.8"]
    NET --> NET_D["Typical AI Decision:<br/>wait + retry<br/>• delayMs: 2000–5000<br/>• confidence: 0.5–0.7"]
    TO --> TO_D["Typical AI Decision:<br/>retry_modified<br/>• Increase tip if retry > 0<br/>• confidence: 0.5–0.7"]
    BUN --> BUN_D["Typical AI Decision:<br/>retry_modified or abort<br/>• Depends on error details<br/>• confidence: varies"]
    INS --> INS_D["Typical AI Decision:<br/>abort<br/>• Unrecoverable<br/>• confidence: 0.95"]
    UNK --> UNK_D["Typical AI Decision:<br/>abort or retry<br/>• Conservative approach<br/>• confidence: 0.3–0.5"]

    BH_D --> RETRY{"Retries ≤ 3?"}
    FEE_D --> RETRY
    CU_D --> RETRY
    NET_D --> RETRY
    TO_D --> RETRY
    BUN_D --> RETRY
    INS_D --> LOG["Log & Record"]
    UNK_D --> RETRY

    RETRY -->|"Yes"| EXEC["Execute Retry<br/>with Modifications"]
    RETRY -->|"No"| LOG

    EXEC --> NEXT["Next Submission<br/>Attempt"]

    classDef error fill:#e74c3c,stroke:#fff,color:#fff
    classDef classify fill:#2d4059,stroke:#ea5455,color:#eee
    classDef decision fill:#533483,stroke:#e94560,color:#eee
    classDef action fill:#0f3460,stroke:#533483,color:#eee
    classDef success fill:#27ae60,stroke:#fff,color:#fff
    classDef terminal fill:#7f8c8d,stroke:#fff,color:#fff

    class ERROR error
    class CLASSIFY,CAT classify
    class BH,FEE,CU,BUN,NET,TO,INS,UNK decision
    class BH_D,FEE_D,CU_D,NET_D,TO_D,BUN_D,INS_D,UNK_D action
    class EXEC,NEXT success
    class LOG terminal
```

### 6.2 Retry Mechanics

| Parameter | Value | Rationale |
|---|---|---|
| Max retries | 3 | Balances recovery probability against resource waste |
| Backoff | AI-determined `delayMs` | Model analyzes network state to pick optimal wait |
| Blockhash | Always refreshed on retry | Eliminates the most common failure mode |
| Tip adjustment | AI-recommended | Model weighs cost vs. landing probability |
| Clean retry | `faultInjected = false` | Retries are always "clean" — no re-injection |

### 6.3 Full Reasoning Chain

Every failure-recovery cycle produces a complete audit trail:

```
1. Error occurs → raw error string captured
2. FailureManager → category + human-readable details
3. AgentContext assembled → failure + network + history + landing rate
4. AI Agent → prompt sent to Claude Sonnet 4
5. Response parsed → action + reasoning + modifications + confidence
6. Decision logged → full reasoning visible in logs
7. Modifications applied → new transaction built
8. Retry executed → tracked independently
```

All decisions are persisted in `lifecycle.json` with their reasoning chains, enabling post-hoc analysis and model improvement.

---

## 7. AI Agent Responsibilities

### 7.1 Failure Reasoning

The AI agent receives a complete `AgentContext` that includes:

- **What failed**: Error category, raw message, transaction logs
- **When it failed**: Slots since submission, estimated blockhash age
- **Network state**: Skip rate, fee percentiles, confirmed/finalized slots
- **History**: All previous decisions for this transaction, overall landing rate
- **Lifecycle progress**: Which commitment stages were reached before failure

The model is explicitly instructed to reason step-by-step, weigh tradeoffs, and explain *why* it chose an action — not just *what* action to take.

### 7.2 Autonomous Retry Decisions

The agent decides:

1. **Whether to retry** — abort if unrecoverable (insufficient funds) or confidence is too low
2. **What to modify** — refresh blockhash, adjust tip amount, change compute budget, add delay
3. **How confident it is** — a 0–1 score reflecting expected success probability

Critically, this is **not sequential automation**. The model:
- Analyzes the cost of a higher tip against the probability of landing
- Considers whether the failure was transient (network blip) or structural (wrong parameters)
- Evaluates whether previous retry strategies failed and should be changed
- Accounts for the number of remaining retries before recommending aggressive modifications

### 7.3 Multi-Turn Context

For transactions that fail multiple times, the agent maintains a per-transaction conversation history. This means on the second retry, the model sees:

```
System: [Solana infrastructure knowledge]
User:   [First failure context — BLOCKHASH_EXPIRED]
Agent:  [Decision: retry_modified, refreshBlockhash: true]
User:   [Second failure context — TIMEOUT after retry]
Agent:  [Decision: retry_modified, newTipAmount: 25000]  ← Escalates strategy
```

### 7.4 Observability

Every AI decision is logged with:

| Field | Purpose |
|---|---|
| `action` | What the agent decided |
| `reasoning` | Full natural-language reasoning chain |
| `confidence` | How sure the agent is |
| `modifications` | Specific parameter changes |
| `model` | Which model was used (`claude-sonnet-4-20250514`) |
| `tokensUsed` | API cost tracking |
| `timestamp` | When the decision was made |

### 7.5 Fault Injection Verification

The FaultInjector ensures the agent handles **seven** real failure scenarios across two categories:

**Recoverable Failures** (AI should retry with modifications):
1. **Account Lock Conflict** → Agent must detect timeout, rebuild with fresh blockhash
2. **Blockhash Not Found** → Agent must detect fabricated hash, retry with real blockhash
3. **Low Compute Limit** → Agent must detect timeout, rebuild transaction
4. **Stale Blockhash** → Agent must detect `BLOCKHASH_EXPIRED`, recommend blockhash refresh
5. **Low Tip** → Agent must detect `BLOCKHASH_EXPIRED`, recommend tip increase

**Fatal Failures** (AI should abort):
6. **Invalid Tip Account** → Agent must recognize Jito HTTP 400 as non-retryable
7. **Missing Tip Transaction** → Agent must recognize Jito HTTP 400 as non-retryable

These are not synthetic test cases — they are real transactions submitted to the Solana network that actually fail and must be recovered (or correctly abandoned).

### 7.6 Jito Tip Filter Discovery

During mainnet fault injection testing (June 2026), we discovered that Jito's relayer applies an **undocumented minimum tip threshold** for non-MEV bundles. Bundles with tips below approximately **2,500,000 lamports** (~0.0025 SOL) are silently dropped from the relayer queue — the API returns `200 OK` but the bundle is never forwarded to validators.

This was confirmed through isolated variable testing:
- **Region-pinning alone** (NY endpoint + 50K tip): Failed
- **High tip alone** (global endpoint + 5.5M tip): Succeeded
- **Conclusion**: Tip magnitude, not geographic routing, is the decisive factor

The stack's mainnet tip floors (2M–3M lamports) are calibrated to exceed this threshold.

---

## 8. Commitment Level Strategy

| Level | Latency | Durability | Usage in Stack |
|---|---|---|---|
| **processed** | ~400ms | May revert — block included but not voted on | Slot streaming via `SlotMonitor`, earliest signal for new slot detection |
| **confirmed** | ~1–2s | Supermajority voted (~66%+ stake) — revert probability <0.02% | Blockhash fetching (`getLatestBlockhash`), transaction confirmation target, `preflightCommitment` |
| **finalized** | ~13s | Irreversible — 31+ confirmed slots passed | Final verification only, tracked asynchronously after confirmed |

### Why Confirmed Is the Default

```mermaid
graph LR
    subgraph Timeline["Slot Timeline"]
        P["Processed<br/>t+0ms"] --> C["Confirmed<br/>t+~1500ms"] --> F["Finalized<br/>t+~13000ms"]
    end

    subgraph Usage["Stack Usage"]
        P2["SlotMonitor<br/>slot:new events"] -.-> P
        C2["Blockhash fetching<br/>Transaction confirmation<br/>Preflight simulation"] -.-> C
        F2["Final verification<br/>(async, non-blocking)"] -.-> F
    end

    classDef fast fill:#27ae60,stroke:#fff,color:#fff
    classDef balanced fill:#2980b9,stroke:#fff,color:#fff
    classDef slow fill:#8e44ad,stroke:#fff,color:#fff

    class P,P2 fast
    class C,C2 balanced
    class F,F2 slow
```

The stack uses `confirmed` as its operational commitment level because it provides the optimal tradeoff: low revert risk (~0.02%), fast enough for responsive transaction management (~1.5s), and preserves ~95% of the blockhash validity window. Finalized commitment is only awaited asynchronously after a transaction is already confirmed.

---

## 9. Project Structure

```
madda-track/
├── src/
│   ├── index.ts                    # CLI entry point (run | monitor | submit)
│   ├── config.ts                   # Environment variable loader + validation
│   ├── orchestrator.ts             # Main execution engine (run + runSingle)
│   ├── types.ts                    # Shared type definitions
│   │
│   ├── core/
│   │   ├── slot-monitor.ts         # Yellowstone gRPC + RPC polling
│   │   ├── leader-scheduler.ts     # Epoch-aware leader schedule + Jito detection (16 validators)
│   │   ├── tip-calculator.ts       # Dynamic tip calculation (100K lamport hard cap)
│   │   ├── bundle-factory.ts       # Versioned tx + Jito 2-tx bundle construction
│   │   ├── bundle-submitter.ts     # RPC + Jito Block Engine (retry, error codes, timeouts)
│   │   ├── lifecycle-tracker.ts    # Multi-stage confirmation tracking
│   │   ├── failure-manager.ts      # Error classification rules (24 unit tests)
│   │   └── failure-manager.test.ts # Unit tests for failure classifier
│   │
│   ├── ai/
│   │   ├── ai-agent.ts             # Anthropic Claude Sonnet 4 agent (prompt caching)
│   │   ├── reasoning-engine.ts     # Prompt construction + Zod validation
│   │   └── fault-injector.ts       # Deliberate failure injection (disable() for mainnet)
│   │
│   └── lifecycle/
│       ├── store.ts                # SQLite persistence (WAL mode, prepared stmts)
│       └── store.test.ts           # Integration tests (26 tests)
│
├── dashboard/
│   ├── index.html                  # Dashboard markup
│   ├── styles.css                  # Bloomberg terminal dark theme
│   ├── js/                         # Modular JS (app, utils, stats, timeline, ai-panel, chart, table)
│   ├── serve.ts                    # HTTP server
│   └── generate-sample.ts          # Sample data generator
│
├── logs/
│   ├── lifecycle.db                # SQLite database (auto-created)
│   └── lifecycle.json              # JSON export for dashboard
│
├── package.json                    # Dependencies: @solana/web3.js, @anthropic-ai/sdk, better-sqlite3, etc.
├── tsconfig.json                   # ES2022 target, NodeNext module resolution
├── .env                            # Runtime configuration (mainnet-beta + Alchemy gRPC)
└── ARCHITECTURE.md                 # ← This document
```

### Dependencies

| Package | Version | Purpose |
|---|---|---|
| `@solana/web3.js` | ^1.98.0 | Solana RPC client, transaction construction, keypair management |
| `@triton-one/yellowstone-grpc` | ^5.0.8 | Yellowstone gRPC client for low-latency slot streaming |
| `@anthropic-ai/sdk` | ^0.104.1 | Anthropic API client for Claude Sonnet 4 AI agent |
| `better-sqlite3` | ^12.10.0 | SQLite3 driver with WAL mode for lifecycle persistence |
| `zod` | ^3.25.67 | Schema validation for AI agent decision parsing |
| `bs58` | ^6.0.0 | Base-58 encoding/decoding for signatures and keys |
| `winston` | ^3.17.0 | Structured logging with component-level prefixes |
| `dotenv` | ^16.4.7 | Environment variable loading from `.env` files |

### Runtime Requirements

- **Node.js**: ≥ 20.0.0
- **TypeScript**: ^5.7.0 (ES2022 target, NodeNext module resolution)
- **Network**: Solana RPC endpoint (Alchemy) + Yellowstone gRPC (Alchemy) + Jito Block Engine
- **API Keys**: Anthropic API key (for AI agent), wallet private key (base-58)
- **Storage**: SQLite database auto-created at `logs/lifecycle.db`
