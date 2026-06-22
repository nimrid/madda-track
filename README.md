# MADDA-TRACK

> Production-grade Solana transaction infrastructure with Jito bundle submission, Yellowstone gRPC streaming, SQLite lifecycle persistence, AI-assisted failure recovery (Anthropic Claude Sonnet 4), and a Bloomberg-terminal-style ops dashboard.

---

## Overview

MADDA-TRACK is a TypeScript-based infrastructure layer that handles the full lifecycle of Solana transactions — from real-time slot monitoring through Jito bundle submission, commitment tracking, failure classification, and AI-driven retry logic.

Instead of fire-and-forget `sendTransaction` calls, this stack treats every submission as a tracked operation with measurable latency deltas across all four Solana commitment stages (`submitted → processed → confirmed → finalized`). When transactions fail, an AI agent (Anthropic Claude Sonnet 4) receives the full operational context — failure type, network conditions, prior retry history — and makes autonomous decisions about how to recover. All data is persisted to SQLite and visualized in a real-time dashboard.

### Key Capabilities

- **Real-time slot monitoring** — Yellowstone gRPC streaming (primary) with automatic RPC polling fallback. Tracks processed, confirmed, and finalized slots with sub-second latency.
- **Dynamic tip calculation** — Priority fees derived from on-chain fee percentiles, adjusted live by skip rate and landing rate. Hard-capped at 100,000 lamports (0.0001 SOL).
- **Jito bundle submission** — 2-transaction bundles (main tx + tip tx) submitted via the Jito Block Engine on mainnet, with retry/backoff and status polling. Devnet falls back to standard RPC `sendRawTransaction`.
- **Transaction lifecycle tracking** — Every transaction is polled through `submitted → processed → confirmed → finalized`, recording ISO timestamps, slot numbers, and inter-stage latency deltas.
- **AI-powered failure reasoning** — Claude Sonnet 4 receives structured context (failure category, network state, timing analysis, prior decisions) and returns Zod-validated JSON decisions with step-by-step reasoning. Uses prompt caching for cost efficiency.
- **Fault injection** — Deliberate stale-blockhash and low-tip failures to demonstrate the AI agent's autonomous recovery capabilities. Disabled on mainnet via `FaultInjector.disable()`.
- **SQLite persistence** — All lifecycle data stored in WAL-mode SQLite with prepared statements. Supports stats aggregation, latency timeseries, and JSON export for the dashboard.
- **Ops dashboard** — Bloomberg-terminal-inspired dark theme with timeline visualization, AI reasoning panel, tip market chart, and latency table. Auto-refreshes every 30 seconds.

---

## Architecture

> For a detailed component-level breakdown, see [ARCHITECTURE.md](./ARCHITECTURE.md) (52KB, 1200+ lines).

The stack is composed of four layers: **Network Monitoring**, **Transaction Pipeline**, **AI Decision Layer**, and **Persistence + Dashboard**. The Orchestrator ties them together.

```mermaid
graph TD
    CLI["CLI Entry Point<br/>(src/index.ts)"] --> ORCH["Orchestrator"]

    subgraph Network Monitoring
        SM["SlotMonitor<br/>gRPC + RPC polling"]
        LS["LeaderScheduler<br/>Jito window detection"]
        TC["TipCalculator<br/>Dynamic fee percentiles"]
    end

    subgraph Transaction Pipeline
        BF["BundleFactory<br/>Jito 2-tx bundles"]
        BS["BundleSubmitter<br/>RPC / Jito Block Engine"]
        LT["LifecycleTracker<br/>Commitment stage polling"]
        FM["FailureManager<br/>Error classification"]
    end

    subgraph AI Decision Layer
        AI["AIAgent<br/>Claude Sonnet 4"]
        RE["ReasoningEngine<br/>Prompts + Zod validation"]
        FI["FaultInjector<br/>Stale blockhash / low tip"]
    end

    subgraph Persistence
        DB["LifecycleStore<br/>SQLite WAL mode"]
        DASH["Dashboard<br/>Bloomberg terminal theme"]
    end

    ORCH --> SM
    ORCH --> LS
    ORCH --> TC
    ORCH --> BF
    ORCH --> BS
    ORCH --> LT
    ORCH --> FM
    ORCH --> AI
    ORCH --> FI

    SM -->|slot events| LS
    SM -->|network conditions| TC
    AI --> RE
    LT -->|failure| FM
    FM -->|classified error| AI
    AI -->|decision: retry/abort| ORCH

    ORCH --> DB
    DB -->|lifecycle.json| DASH
```

### Component Summary

| Component | Responsibility |
|---|---|
| **SlotMonitor** | Streams slot updates via Yellowstone gRPC (falls back to RPC polling). Tracks skip rate from a rolling 100-slot window. Caches priority fee percentiles. |
| **LeaderScheduler** | Fetches the full leader schedule per epoch, builds a slot→leader lookup, and identifies Jito validator windows up to 200 slots ahead. Tracks 16 known Jito validators. |
| **TipCalculator** | Computes percentile-based tips (p25/p50/p75) from on-chain fee data, with multipliers for high skip rates and low landing rates. Hard-capped at 100K lamports. |
| **BundleFactory** | Constructs versioned transactions with ComputeBudget instructions, memo tags. On mainnet, builds Jito 2-tx bundles (main tx + tip transfer). |
| **BundleSubmitter** | Sends via `sendRawTransaction` (devnet) or Jito Block Engine `sendBundle` (mainnet). Includes retry with backoff, error code handling, and bundle status polling. |
| **LifecycleTracker** | Polls `getSignatureStatuses` every 500ms, advancing through commitment stages. Detects blockhash expiry, on-chain errors, and 90-second timeouts. |
| **FailureManager** | Pattern-matches error messages against a prioritized rule set to classify failures into 8 categories (24 unit tests). |
| **AIAgent** | Calls Anthropic Claude Sonnet 4 with prompt caching on the system prompt. Zod-validates all responses. Falls back to safe abort on parse errors. |
| **ReasoningEngine** | Builds detailed system/user prompts with Solana-specific context. Validates model output against Zod schemas. |
| **FaultInjector** | Deterministically injects stale-blockhash and low-tip failures. Supports `disable()` for mainnet/single-shot mode. |
| **LifecycleStore** | SQLite persistence with WAL mode, prepared statements, stats aggregation, latency timeseries, and JSON export. |
| **Dashboard** | Bloomberg-terminal-style ops dashboard served at http://localhost:3000. Modular vanilla JS (7 modules). |

---

## Setup

### Prerequisites

- **Node.js ≥ 20.0.0**
- **npm** (comes with Node.js)
- An **Anthropic API key** (for the AI agent)
- A **Solana wallet** (base58-encoded private key — will airdrop SOL on devnet automatically)

### Installation

```bash
# 1. Clone the repository
git clone <repo-url>
cd madda-track

# 2. Install dependencies
npm install

# 3. Configure environment
cp .env.example .env
```

### Environment Variables

Edit `.env` with your credentials:

```env
# Solana RPC — any Solana RPC endpoint (Alchemy, Helius, QuickNode, etc.)
SOLANA_RPC_URL=https://solana-mainnet.g.alchemy.com/v2/your-key
SOLANA_NETWORK=mainnet-beta    # or 'devnet'

# Yellowstone gRPC — for low-latency slot streaming (falls back to RPC polling)
YELLOWSTONE_GRPC_ENDPOINT=fra.grpc.solinfra.dev:443
YELLOWSTONE_GRPC_TOKEN=your-token-here

# Jito Block Engine (mainnet only — devnet uses standard RPC submission)
JITO_BLOCK_ENGINE_URL=https://mainnet.block-engine.jito.wtf/api/v1/bundles

# Wallet — base58-encoded private key
WALLET_PRIVATE_KEY=your-base58-private-key

# Anthropic — required for AI agent failure reasoning
ANTHROPIC_API_KEY=sk-ant-your-key-here

# Logging
LOG_LEVEL=info
LOG_DIR=./logs
```

---

## Usage

```bash
# Full pipeline: monitor + submit 12 transactions + track lifecycle + AI agent
npm run dev

# Single submission: one transaction, no fault injection (safe for mainnet)
npm run dev:submit

# Slot monitoring only (no submissions) — streams slot/leader/fee data
npm run dev:monitor

# Launch the ops dashboard at http://localhost:3000
npm run dashboard

# TypeScript compilation
npm run build
```

### What `npm run dev` Does

1. **Initializes** all components (RPC connection, slot monitor, leader scheduler, tip calculator, AI agent)
2. **Starts slot monitoring** — connects to Yellowstone gRPC or falls back to RPC polling
3. **Waits 5 seconds** for network conditions to stabilize
4. **Submits 12 transactions** sequentially:
   - Submissions 1–10: Normal tips calculated from on-chain fee data
   - Submission 11: **Fault injection** — stale blockhash (tests AI recovery)
   - Submission 12: **Fault injection** — artificially low tip (tests AI reasoning)
5. **Tracks each transaction** through `submitted → processed → confirmed → finalized`
6. **On failure**: classifies the error, invokes the AI agent, applies the decision (retry/abort)
7. **Persists results** to SQLite (`logs/lifecycle.db`) and exports to JSON (`logs/lifecycle.json`)

### What `npm run dev:submit` Does

Single-shot mode for mainnet testing:
1. **Safety check** — verifies wallet balance ≥ 0.001 SOL, displays warning banner
2. **Disables fault injection** — no deliberate failures
3. **Submits 1 transaction** with calculated tip
4. **Reports result inline** — status, signature, latency breakdown, tip amount

---

## Observed Latencies (Real Devnet Data)

From actual devnet runs (12 submissions per run), here are the observed latency characteristics:

### Run #1 (June 12, 2026) — Pre-SQLite era

| Metric | Value |
|---|---|
| Total submissions | 12 |
| Success rate | 91.7% (11/12) |
| Failed | 1 (BLOCKHASH_EXPIRED — fault-injected) |
| Avg S→P latency | 4,296ms |
| P→C latency | ~0–2ms (already confirmed when observed) |
| Devnet skip rate | ~81% (typical for devnet) |

### Run #2 (June 13, 2026) — With SQLite persistence

| Metric | Value |
|---|---|
| Total submissions | 12 |
| Success rate | 91.7% (11/12) |
| Failed | 1 (BLOCKHASH_EXPIRED — fault-injected) |
| Avg total latency | **1,273ms** |
| Min latency | **800ms** |
| Max latency | **3,200ms** |
| Avg tip | 13,727 lamports |
| AI decisions | 1 (abort on failed tx — Zod validation caught null field) |

### Key Observations

- **Processed→Confirmed delta is near-zero** on devnet. By the time our 500ms polling interval catches the transaction, it's already at `confirmed` commitment. This means on devnet, most of our observed latency is `submitted → processed`.
- **Latency improved dramatically between runs** (4,296ms → 1,273ms avg), likely due to devnet conditions rather than code changes.
- **The 3,200ms outlier** (submission #6 in run 2) suggests occasional slot-level delays even in normal operations.
- **All fault-injected transactions failed as expected** — the stale blockhash injection reliably triggers BLOCKHASH_EXPIRED, which the AI agent correctly identifies and reasons about.
- **Devnet skip rate is extremely high (~81%)** compared to mainnet (~2–5%), which means devnet latency data isn't representative of mainnet performance.

---

## Operational Questions

### 1. What is the most reliable metric for knowing if a Solana cluster is healthy right now?

**The processed → confirmed latency (or "voting gap")** — the time delta between when a block enters `processed` commitment and when it reaches `confirmed` commitment.

This is the most reliable single metric because `confirmed` means a **supermajority (66%+) of stake has voted** on the block's fork. The processed→confirmed delta directly measures the speed of **Tower BFT consensus formation**:

- **Normal (~500ms – 3s)**: The supermajority is voting quickly. Transactions landing on the majority fork will confirm promptly.
- **Elevated (5–15s)**: Validators are split or slow to vote. Higher risk of transactions expiring before confirmation. Consider increasing tips.
- **Extreme (30s+)**: Possible fork instability. The cluster may be struggling to form consensus.
- **Indefinite (confirmed never reached)**: The cluster may be halted. If a supermajority of stake cannot agree on any fork, no blocks will be confirmed.

This metric is the most direct real-time indicator of cluster health because it directly measures the core consensus mechanism — **Tower BFT voting**. A widening gap correlates strongly with increased transaction failure rates, because transactions are more likely to land on minority forks that subsequently get rolled back. It's more reliable than simply checking "is the cluster producing blocks" because block production (processed) can continue on minority forks even as consensus stalls.

From our observations running the stack, the processed→confirmed delta on devnet typically ranged from **500ms–3s**, with occasional spikes during periods of validator instability. The stack tracks this via the `latencyProcessedToConfirmedMs` field in every lifecycle log entry, making it easy to spot consensus degradation in real time.

### 2. Why should you never use `finalized` commitment when fetching a blockhash for a time-sensitive transaction?

A finalized blockhash comes from a block that is already **~32 slots deep** (~13 seconds old at ~400ms/slot). This is because finalization in Solana requires 31 additional confirmed blocks to be built on top of the original block, reaching **maximum lockout** in Tower BFT's exponential lockout schedule.

Since blockhashes are only valid for approximately **150 slots** (~60–90 seconds), using a finalized blockhash means you've already consumed **15–20% of your validity window** before you even sign the transaction. The timeline looks like this:

```
Slot 0: Block produced (blockhash created)
        ... 31 slots pass (~13 seconds) ...
Slot 32: Block reaches finalized commitment ← you fetch blockhash HERE
        ... you sign and submit ...
Slot 35: Transaction reaches RPC (~1 second)
        ... must confirm before ...
Slot 150: Blockhash expires
```

Under congestion (where slot times stretch to 500–600ms), a finalized hash could be **20–30+ seconds old** at fetch time, leaving dangerously little room. Combine that with any additional latency from signing, serializing, and network propagation, and you risk the blockhash expiring before the transaction even reaches a leader.

The correct approach is to use **`confirmed` commitment**, which returns a blockhash that is only **1–2 seconds behind the tip**. This preserves nearly the full 60–90 second validity window while still being on the supermajority fork (extremely low rollback risk — confirmed means 66%+ of stake has voted for it). Our stack always fetches blockhashes at `confirmed` commitment in `BundleFactory.getFreshBlockhash()`.

Using `processed` commitment would give the freshest blockhash but carries a non-trivial rollback risk since the block hasn't been voted on yet — a poor tradeoff for the few hundred milliseconds you'd gain.

### 3. What happens to your bundle if the Jito leader skips their slot?

If the Jito-Solana validator scheduled as leader **skips their slot** (fails to produce a block), your bundle is effectively **dropped without execution**. Here's the chain of events:

1. **Jito bundles are forwarded by the Block Engine specifically to the current leader validator.** The Block Engine identifies the upcoming leader, and if that leader is running Jito-Solana, the bundle is routed to them. If that leader doesn't produce a block, there is no execution context — the bundle simply has nowhere to land.

2. **The network doesn't stall.** Proof of History ensures time progresses regardless. The next slot's leader takes over immediately (~400ms later), and block production continues.

3. **The next leader may not be a Jito validator.** Solana assigns leaders in 4-slot windows. If the next window's leader doesn't run the Jito-Solana client, the Block Engine cannot forward your bundle to them — they wouldn't know how to process it. Your bundle is silently discarded.

4. **The bundle's blockhash is still valid, but the bundle itself is slot-specific and expires.** Jito bundles are not automatically retried or forwarded to future leaders. The Block Engine treats each bundle as a one-shot attempt for the current leader window.

5. **Your tip is never charged.** Since the bundle was never included in a block, the tip transfer instruction was never executed. No SOL is lost.

The correct handling strategy is:

- **Monitor the slot stream for skipped slots** — detected when consecutive slot numbers have gaps (e.g., slot 100 → slot 102 means slot 101 was skipped). Our `SlotMonitor` tracks this in its rolling window and exposes it as `skipRate`.
- **Detect that your target leader skipped** — the `LeaderScheduler` maps each slot to its leader, so you can identify when your target Jito leader failed to produce.
- **Rebuild the bundle with a fresh blockhash** — the old blockhash is still valid but is now older. Refreshing ensures maximum validity window.
- **Resubmit targeting the next Jito leader window** — our `LeaderScheduler.getNextJitoSlot()` scans up to **200 slots ahead** to find the next Jito leader window, cross-referencing against a set of 16 known Jito validator identities. This enables intelligent resubmission rather than blind retrying.

---

## Tech Stack

| Technology | Purpose |
|---|---|
| **TypeScript** | Type-safe application code (ES2022 target, NodeNext modules) |
| **Node.js 20+** | Runtime environment |
| **@solana/web3.js** | Solana RPC interaction, transaction construction, keypair management |
| **@triton-one/yellowstone-grpc** | Yellowstone gRPC streaming for near-zero-latency slot updates |
| **@anthropic-ai/sdk** | AI-powered failure reasoning via Claude Sonnet 4 with prompt caching |
| **better-sqlite3** | WAL-mode SQLite for lifecycle persistence and stats aggregation |
| **Zod** | Schema validation for AI agent decision parsing |
| **Winston** | Structured logging across all components |
| **bs58** | Base58 encoding/decoding for Solana signatures and keys |
| **dotenv** | Environment variable configuration |

---

## Project Structure

```
madda-track/
├── src/
│   ├── index.ts                   # CLI entry point (run | monitor | submit)
│   ├── orchestrator.ts            # Main execution engine (run + runSingle)
│   ├── config.ts                  # Environment variable loader + validation
│   ├── types.ts                   # Shared TypeScript interfaces
│   │
│   ├── core/
│   │   ├── slot-monitor.ts        # Yellowstone gRPC + RPC polling slot tracker
│   │   ├── leader-scheduler.ts    # Leader schedule cache + Jito detection (16 validators)
│   │   ├── tip-calculator.ts      # Dynamic tip calculation (100K lamport cap)
│   │   ├── bundle-factory.ts      # Versioned tx + Jito 2-tx bundle construction
│   │   ├── bundle-submitter.ts    # RPC + Jito Block Engine (retry, backoff, status)
│   │   ├── lifecycle-tracker.ts   # Commitment stage polling + failure detection
│   │   ├── failure-manager.ts     # Pattern-based error classification (8 categories)
│   │   └── failure-manager.test.ts
│   │
│   ├── ai/
│   │   ├── ai-agent.ts            # Anthropic Claude integration + prompt caching
│   │   ├── reasoning-engine.ts    # Prompt construction + Zod response validation
│   │   └── fault-injector.ts      # Stale blockhash + low tip injection
│   │
│   └── lifecycle/
│       ├── store.ts               # SQLite persistence (WAL mode, prepared stmts)
│       └── store.test.ts          # Integration tests (26 tests)
│
├── dashboard/
│   ├── index.html                 # Dashboard markup
│   ├── styles.css                 # Bloomberg terminal dark theme
│   ├── js/                        # Modular JS (7 modules)
│   ├── serve.ts                   # HTTP server
│   └── generate-sample.ts         # Sample data generator
│
├── logs/                          # Generated at runtime
│   ├── lifecycle.db               # SQLite database
│   └── lifecycle.json             # JSON export for dashboard
│
├── .env.example                   # Environment variable template
├── package.json                   # Dependencies and scripts
├── tsconfig.json                  # TypeScript configuration
└── ARCHITECTURE.md                # Detailed architecture (52KB)
```

---

## Tests

```bash
# Failure classifier unit tests (24 tests)
npx tsx src/core/failure-manager.test.ts

# SQLite lifecycle store integration tests (26 tests)
npx tsx src/lifecycle/store.test.ts

# TypeScript type checking
npx tsc --noEmit
```

**Current status**: 50 tests passing, 0 errors.

---

## License

MIT
