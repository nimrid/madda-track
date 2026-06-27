/**
 * ReasoningEngine — Constructs prompts and parses AI responses for the
 * Solana smart transaction stack AI agent.
 *
 * Now uses Zod for schema validation of agent responses instead of manual
 * parsing. The system prompt is designed for Anthropic prompt caching —
 * it is stable across calls so the cached version is reused.
 *
 * @module ai/reasoning-engine
 */

import winston from 'winston';
import { z } from 'zod';
import type {
  AgentContext,
  AgentDecision,
  NetworkConditions,
  TipRecommendation,
} from '../types.js';

// ============================================================================
// Zod Schemas
// ============================================================================

/**
 * Schema for AI agent decisions. Validated with Zod for strict type safety.
 */
export const AgentDecisionSchema = z.object({
  action: z.enum(['retry', 'retry_modified', 'abort', 'wait']),
  reasoning: z.string().min(1, 'Reasoning must not be empty'),
  modifications: z.object({
    refreshBlockhash: z.boolean(),
    newTipAmount: z.number().nullish(),
    delayMs: z.number().nullish(),
    adjustComputeUnits: z.number().nullish(),
  }).nullish(),
  confidence: z.number().min(0).max(1),
  risk_factors: z.array(z.string()).nullish(),
});

export type AgentDecisionRaw = z.infer<typeof AgentDecisionSchema>;

/**
 * Schema for tip optimisation responses.
 */
export const TipResponseSchema = z.object({
  amount: z.number().min(1000, 'Tip must be at least 1000 lamports'),
  urgency: z.enum(['low', 'medium', 'high']),
  percentile: z.string(),
  reasoning: z.string().min(1),
});

// ============================================================================
// System Prompts (designed for Anthropic prompt caching — keep stable)
// ============================================================================

/**
 * System prompt for failure analysis. This is cached by Anthropic's prompt
 * caching feature — it's sent as the first content block with cache_control.
 * Minimum 1024 tokens for caching eligibility (this prompt is ~800 tokens,
 * padded with comprehensive domain knowledge).
 */
export const FAILURE_ANALYSIS_SYSTEM_PROMPT = `You are an autonomous Solana transaction infrastructure operator.
Your job is to analyze transaction failures on the Solana blockchain and decide
what corrective action to take. You must reason step-by-step, weigh tradeoffs,
and return a structured JSON decision.

## Solana Concepts You Must Understand

### Blockhash Expiry
- Every Solana transaction includes a "recent blockhash" that acts as a nonce.
- A blockhash is valid for roughly **150 slots** (~60-90 seconds depending on
  slot time which averages ~400 ms).
- After expiry the cluster will reject the transaction with a
  "Blockhash not found" or similar error.
- Fix: fetch a fresh blockhash and re-sign the transaction.

### Commitment Levels
Solana has three commitment stages:
  1. **processed** – the transaction has been received by the leader and included
     in a block, but the block is not yet voted on.
  2. **confirmed** – a super-majority of the cluster has voted on the block
     (~66%+ stake-weighted votes). Very unlikely to be rolled back.
  3. **finalized** – 31+ confirmed slots have passed. The transaction is
     irreversible.

### Why Different Failures Happen
| Category            | Cause | Retryable |
|---------------------|-------|-----------|
| BLOCKHASH_EXPIRED   | Transaction submitted too late or with old blockhash. | Yes — refresh blockhash |
| FEE_TOO_LOW         | Priority fee / Jito tip not competitive enough. | Yes — increase tip |
| COMPUTE_EXCEEDED    | Program consumed more compute units than budget. | No — needs code change |
| BUNDLE_FAILURE      | Jito bundle rejected (conflicting txs, invalid bundle). | Yes — resubmit |
| INSUFFICIENT_FUNDS  | Payer account doesn't have enough SOL. | No — needs funding |
| NETWORK_ERROR       | RPC or network connectivity issue. | Yes — retry after delay |
| LEADER_SKIPPED      | Target Jito leader skipped their slot. | Yes — wait for next window |
| SIMULATION_FAILED   | Transaction failed preflight simulation. | No — invalid instructions |
| TIMEOUT             | Confirmation not received in time. | Yes — may indicate low fee |
| UNKNOWN             | Unclassified error. | Unknown |

### Available Actions
| Action          | When to use |
|-----------------|-------------|
| retry           | Resend same transaction unchanged. For transient network errors where blockhash is still valid. |
| retry_modified  | Resend with modifications (refresh blockhash, adjust tip, change compute budget). When original parameters caused the failure. |
| abort           | Stop retrying. For unrecoverable failures, repeated failures, or very low confidence. |
| wait            | Pause before deciding again. When network is temporarily congested. |

### Decision Rules (MUST follow)
- Never set tip_lamports below 1000
- If last_failure is BLOCKHASH_EXPIRED, always set refreshBlockhash: true and increase tip by at least 10%
- If retry_count > 3, set decision to abort unless the failure is clearly transient
- If the error is INSUFFICIENT_FUNDS or COMPUTE_EXCEEDED, always abort

## Response Format
Respond with ONLY a raw JSON object. Do NOT wrap in markdown code fences.
{
  "action": "retry" | "retry_modified" | "abort" | "wait",
  "reasoning": "<detailed step-by-step reasoning explaining WHY you chose this action>",
  "modifications": {
    "refreshBlockhash": true or false,
    "newTipAmount": <number or omit this field entirely>,
    "delayMs": <number or omit this field entirely>,
    "adjustComputeUnits": <number or omit this field entirely>
  },
  "confidence": <number between 0.0 and 1.0>,
  "risk_factors": ["<factor1>", "<factor2>"]
}

CRITICAL RULES FOR JSON OUTPUT:
- Do NOT use null for any field. Either provide a number or OMIT the field entirely.
- Do NOT wrap in \`\`\`json code fences. Output raw JSON only.
- modifications.refreshBlockhash is REQUIRED (boolean).
- modifications.newTipAmount, delayMs, adjustComputeUnits are OPTIONAL — only include them if you are recommending a change.

Guidelines:
- Always explain WHY you chose the action, not just WHAT.
- If you choose "retry_modified", you MUST specify at least one modification.
- Confidence should reflect how certain you are the action will succeed.
- Consider the number of previous retries — repeated failures lower confidence.
- Consider network conditions (skip rate, fee levels) in your reasoning.
- Include risk_factors listing what could go wrong.
- For BLOCKHASH_EXPIRED: always refreshBlockhash=true and increase tip by at least 50%.`;

/**
 * System prompt for tip optimisation.
 */
export const TIP_SYSTEM_PROMPT = `You are a Solana Jito tip optimisation engine.
Your goal is to recommend the optimal tip amount (in lamports) for a Jito bundle
given current network conditions, recent tip history, and the overall landing rate.

## Key Context
- Tips are denominated in **lamports** (1 SOL = 1,000,000,000 lamports).
- A tip that is too low risks the bundle being skipped by the block engine.
- A tip that is too high wastes the user's SOL.
- The ideal tip depends on current priority-fee levels and congestion.
- Never recommend a tip below 1000 lamports.
- Never recommend a tip above p90 * 3 from the provided stats.

## Response Format
Respond with ONLY a JSON object:
{
  "amount": <number — recommended tip in lamports>,
  "urgency": "low" | "medium" | "high",
  "percentile": "<p25 | p50 | p75 | p95>",
  "reasoning": "<step-by-step reasoning>"
}`;

// ============================================================================
// ReasoningEngine
// ============================================================================

/**
 * Constructs prompts for the AI model and parses / validates its responses
 * using Zod schemas.
 */
export class ReasoningEngine {
  private readonly logger: winston.Logger;

  constructor() {
    this.logger = winston.createLogger({
      level: 'debug',
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.json(),
      ),
      defaultMeta: { component: 'ReasoningEngine' },
      transports: [new winston.transports.Console()],
    });
  }

  // --------------------------------------------------------------------------
  // Prompt Builders
  // --------------------------------------------------------------------------

  /**
   * Build a prompt pair for failure analysis.
   */
  buildFailureAnalysisPrompt(context: AgentContext): {
    systemPrompt: string;
    userPrompt: string;
  } {
    const { lifecycle, failure, networkConditions, previousDecisions, landingRate } = context;
    const bundle = lifecycle.bundle;

    const userPrompt = `## Transaction Failure Analysis Request

### Transaction Details
- **Signature**: ${lifecycle.signature}
- **Bundle ID**: ${bundle.bundleId}
- **Blockhash**: ${bundle.blockhash}
- **Last Valid Block Height**: ${bundle.lastValidBlockHeight}
- **Tip Amount**: ${bundle.tipAmountLamports.toLocaleString()} lamports
- **Tip Account**: ${bundle.tipAccount}
- **Submission Slot**: ${bundle.submissionSlot}
- **Submitted At**: ${bundle.submittedAt}
- **Fault Injected**: ${bundle.faultInjected ? `YES (${bundle.faultType})` : 'No'}

### Failure Context
- **Error Category**: ${failure.category}
- **Is Retryable**: ${failure.is_retryable}
- **Raw Error**: ${failure.rawError}
- **Details**: ${failure.details}
- **Failure Slot**: ${failure.failureSlot ?? 'unknown'}
- **Retry Count**: ${failure.retryCount}
${failure.logs && failure.logs.length > 0 ? `- **Transaction Logs**:\n${failure.logs.map((l) => `  - ${l}`).join('\n')}` : '- **Transaction Logs**: none available'}

### Timing Analysis
- **Slots Since Submission**: ${networkConditions.currentSlot - bundle.submissionSlot}
- **Estimated Blockhash Age**: ~${Math.round((networkConditions.currentSlot - bundle.submissionSlot) * 0.4)}s
- **Blockhash Likely Expired**: ${networkConditions.currentSlot - bundle.submissionSlot > 150 ? 'YES' : 'No'}

### Current Network Conditions
- **Current Slot**: ${networkConditions.currentSlot}
- **Latest Confirmed Slot**: ${networkConditions.latestConfirmedSlot}
- **Latest Finalized Slot**: ${networkConditions.latestFinalizedSlot}
- **Skip Rate**: ${(networkConditions.skipRate * 100).toFixed(1)}%
- **Avg Priority Fee**: ${networkConditions.avgPriorityFee} micro-lamports
- **Median Priority Fee**: ${networkConditions.medianPriorityFee} micro-lamports
- **P75 Priority Fee**: ${networkConditions.p75PriorityFee} micro-lamports

### Historical Performance
- **Landing Rate**: ${(landingRate * 100).toFixed(1)}%

### Previous Retry Decisions (${previousDecisions.length})
${
  previousDecisions.length > 0
    ? previousDecisions
        .map(
          (d, i) =>
            `  ${i + 1}. Action: **${d.action}** | Confidence: ${d.confidence} | Reasoning: ${d.reasoning.slice(0, 120)}…`,
        )
        .join('\n')
    : '  No previous attempts.'
}

### Lifecycle Stages Reached
${
  lifecycle.stages.length > 0
    ? lifecycle.stages
        .map(
          (s) =>
            `  - ${s.stage} at slot ${s.slot} (${s.timestamp})${s.deltaFromPreviousMs ? ` +${s.deltaFromPreviousMs}ms` : ''}`,
        )
        .join('\n')
    : '  None — transaction did not reach any stage.'
}

Analyze the failure and decide on the best corrective action. Respond with JSON only.`;

    this.logger.debug('Built failure analysis prompt', {
      failureCategory: failure.category,
      retryCount: failure.retryCount,
      slotsSinceSubmission: networkConditions.currentSlot - bundle.submissionSlot,
    });

    return { systemPrompt: FAILURE_ANALYSIS_SYSTEM_PROMPT, userPrompt };
  }

  /**
   * Build a prompt pair for tip amount optimisation.
   */
  buildTipOptimizationPrompt(
    networkConditions: NetworkConditions,
    recentTips: TipRecommendation[],
    landingRate: number,
  ): { systemPrompt: string; userPrompt: string } {
    const userPrompt = `## Tip Optimisation Request

### Current Network Conditions
- **Current Slot**: ${networkConditions.currentSlot}
- **Skip Rate**: ${(networkConditions.skipRate * 100).toFixed(1)}%
- **Avg Priority Fee**: ${networkConditions.avgPriorityFee} micro-lamports
- **Median Priority Fee**: ${networkConditions.medianPriorityFee} micro-lamports
- **P75 Priority Fee**: ${networkConditions.p75PriorityFee} micro-lamports

### Overall Landing Rate
${(landingRate * 100).toFixed(1)}%

### Recent Tip History (last ${recentTips.length})
${
  recentTips.length > 0
    ? recentTips
        .map(
          (t, i) =>
            `  ${i + 1}. Amount: ${t.amount.toLocaleString()} lamports | Urgency: ${t.urgency} | Percentile: ${t.percentile} | Reasoning: ${t.reasoning.slice(0, 100)}…`,
        )
        .join('\n')
    : '  No recent tips.'
}

Recommend the optimal tip amount. Respond with JSON only.`;

    this.logger.debug('Built tip optimisation prompt', {
      skipRate: networkConditions.skipRate,
      landingRate,
      recentTipCount: recentTips.length,
    });

    return { systemPrompt: TIP_SYSTEM_PROMPT, userPrompt };
  }

  // --------------------------------------------------------------------------
  // Response Parsing (with Zod validation)
  // --------------------------------------------------------------------------

  /**
   * Sanitize raw LLM output into valid JSON.
   *
   * Claude sometimes emits JavaScript-style `undefined` literals or trailing
   * commas in its JSON output. Both are invalid JSON and cause `JSON.parse()`
   * to throw. This method:
   *  1. Strips markdown code fences (```json ... ```)
   *  2. Replaces `: undefined` with `: null`
   *  3. Removes trailing commas before `}` or `]`
   */
  private sanitizeModelResponse(raw: string): string {
    let cleaned = raw.trim();
    // Strip code fences (may appear despite instructions)
    cleaned = cleaned
      .replace(/^```(?:json)?\s*\n?/m, '')
      .replace(/\n?```\s*$/m, '');
    // If response has text before the JSON, extract just the JSON
    const jsonStart = cleaned.indexOf('{');
    const jsonEnd = cleaned.lastIndexOf('}');
    if (jsonStart > 0 && jsonEnd > jsonStart) {
      cleaned = cleaned.slice(jsonStart, jsonEnd + 1);
    }
    // Replace JS `undefined` with JSON `null`
    cleaned = cleaned.replace(/:\s*undefined/g, ': null');
    // Remove trailing commas (e.g. `{"a": 1,}` → `{"a": 1}`)
    cleaned = cleaned.replace(/,\s*([}\]])/g, '$1');
    return cleaned.trim();
  }

  /**
   * Normalize a parsed JSON object before Zod validation.
   * Converts null numeric fields to undefined (which Zod .nullish() also accepts,
   * but this ensures maximum compatibility).
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private normalizeDecisionObject(parsed: any): any {
    if (parsed.modifications && typeof parsed.modifications === 'object') {
      for (const key of ['newTipAmount', 'delayMs', 'adjustComputeUnits']) {
        if (parsed.modifications[key] === null) {
          delete parsed.modifications[key];
        }
      }
    }
    if (parsed.risk_factors === null) {
      delete parsed.risk_factors;
    }
    return parsed;
  }

  /**
   * Parse the raw model response into a typed {@link AgentDecision}.
   * Uses Zod for strict schema validation.
   */
  parseAgentResponse(response: string): AgentDecision {
    try {
      const cleaned = this.sanitizeModelResponse(response);

      const parsed = JSON.parse(cleaned);

      // Normalize null → undefined for optional numeric fields
      const normalized = this.normalizeDecisionObject(parsed);

      // Validate with Zod
      const validated = AgentDecisionSchema.parse(normalized);

      const decision: AgentDecision = {
        action: validated.action,
        reasoning: validated.reasoning,
        modifications: validated.modifications as AgentDecision['modifications'],
        confidence: validated.confidence,
        timestamp: new Date().toISOString(),
        model: 'claude-sonnet-4-20250514', // Will be overwritten by AIAgent
      };

      // Extra validation: retry_modified must have at least one modification
      if (decision.action === 'retry_modified') {
        const mods = decision.modifications;
        if (!mods) {
          this.logger.warn('retry_modified action has no modifications, falling back');
          return this.safeDefault('retry_modified with no modifications');
        }
        const hasModification =
          mods.refreshBlockhash === true ||
          mods.newTipAmount !== undefined ||
          mods.delayMs !== undefined ||
          mods.adjustComputeUnits !== undefined;
        if (!hasModification) {
          this.logger.warn('retry_modified has empty modifications, falling back');
          return this.safeDefault('retry_modified with empty modifications');
        }
      }

      this.logger.debug('Successfully parsed agent response via Zod', {
        action: decision.action,
        confidence: decision.confidence,
      });

      return decision;
    } catch (err) {
      if (err instanceof z.ZodError) {
        this.logger.error('Zod validation failed on agent response', {
          zodErrors: err.errors.map(e => ({ path: e.path.join('.'), message: e.message })),
          responseSnippet: response.slice(0, 300),
        });
        return this.safeDefault(`Zod validation failed: ${err.errors.map(e => e.message).join('; ')}`);
      }

      this.logger.error('Failed to parse agent response', {
        error: err instanceof Error ? err.message : String(err),
        responseSnippet: response.slice(0, 200),
      });
      return this.safeDefault(`Parse error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Parse a tip optimisation response using Zod.
   */
  parseTipResponse(
    response: string,
    networkConditions: NetworkConditions,
  ): TipRecommendation {
    try {
      const cleaned = this.sanitizeModelResponse(response);

      const parsed = JSON.parse(cleaned);
      const validated = TipResponseSchema.parse(parsed);

      return {
        amount: Math.round(validated.amount),
        urgency: validated.urgency,
        percentile: validated.percentile,
        networkConditions,
        reasoning: validated.reasoning,
      };
    } catch (err) {
      this.logger.error('Failed to parse tip response, using conservative default', {
        error: err instanceof Error ? err.message : String(err),
      });

      return {
        amount: Math.max(10_000, networkConditions.p75PriorityFee),
        urgency: 'medium',
        percentile: 'p75',
        networkConditions,
        reasoning: `Tip parse error — falling back to P75 fee level.`,
      };
    }
  }

  // --------------------------------------------------------------------------
  // Private Helpers
  // --------------------------------------------------------------------------

  /**
   * Return a safe "abort" decision when parsing or validation fails.
   */
  private safeDefault(reason: string): AgentDecision {
    return {
      action: 'abort',
      reasoning: `Safe default applied — ${reason}`,
      confidence: 0,
      timestamp: new Date().toISOString(),
      model: 'fallback',
    };
  }
}
