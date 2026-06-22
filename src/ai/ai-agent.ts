/**
 * AIAgent — Uses Anthropic's Claude Sonnet 4 to make autonomous operational
 * decisions about transaction failures and retries.
 *
 * Key features:
 * - **Prompt caching**: The system prompt (~1.5K tokens) is cached using
 *   Anthropic's prompt caching feature, reducing cost by ~90% on repeat calls.
 * - **Zod validation**: All model outputs are validated with Zod schemas.
 * - **Multi-turn reasoning**: Per-transaction conversation history enables
 *   the model to reason about why earlier strategies didn't work.
 * - **Graceful degradation**: Any API error falls back to a safe abort decision.
 *
 * @module ai/ai-agent
 */

import Anthropic from '@anthropic-ai/sdk';
import winston from 'winston';
import type {
  AgentContext,
  AgentDecision,
  NetworkConditions,
  StackConfig,
  TipRecommendation,
} from '../types.js';
import { ReasoningEngine, FAILURE_ANALYSIS_SYSTEM_PROMPT, TIP_SYSTEM_PROMPT } from './reasoning-engine.js';

// ============================================================================
// Types
// ============================================================================

/** A single message in the conversation history (Anthropic format). */
interface ConversationMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** Cumulative token usage tracker. */
interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  totalTokens: number;
  callCount: number;
}

// ============================================================================
// AIAgent
// ============================================================================

/**
 * Autonomous AI agent powered by Claude Sonnet 4 that analyses Solana
 * transaction failures and decides on corrective actions.
 *
 * @example
 * ```ts
 * const agent = new AIAgent(config, new ReasoningEngine());
 * const decision = await agent.analyzeFailure(agentContext);
 * console.log(decision.action, decision.reasoning);
 * ```
 */
export class AIAgent {
  private readonly client: Anthropic;
  private readonly reasoningEngine: ReasoningEngine;
  private readonly model: string;
  private readonly logger: winston.Logger;

  /**
   * Per-transaction conversation history keyed by transaction signature.
   * Enables multi-turn reasoning across retries for the same transaction.
   */
  private readonly conversationHistory: Map<string, ConversationMessage[]> = new Map();

  /** Cumulative token usage across all API calls. */
  private readonly tokenUsage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    totalTokens: 0,
    callCount: 0,
  };

  /**
   * Create a new AIAgent.
   *
   * @param config          - Stack configuration (must include `anthropicApiKey`).
   * @param reasoningEngine - The {@link ReasoningEngine} used to build prompts
   *                          and parse responses.
   * @param model           - Anthropic model identifier. Defaults to
   *                          `claude-sonnet-4-5`.
   */
  constructor(
    config: StackConfig,
    reasoningEngine: ReasoningEngine,
    model: string = 'claude-sonnet-4-5',
  ) {
    this.client = new Anthropic({ apiKey: config.anthropicApiKey });
    this.reasoningEngine = reasoningEngine;
    this.model = model;

    this.logger = winston.createLogger({
      level: config.logLevel || 'info',
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.json(),
      ),
      defaultMeta: { component: 'AIAgent', model: this.model },
      transports: [new winston.transports.Console()],
    });

    this.logger.info('AIAgent initialised with Anthropic Claude', { model: this.model });
  }

  // --------------------------------------------------------------------------
  // Public API
  // --------------------------------------------------------------------------

  /**
   * Analyse a transaction failure and decide on the best corrective action.
   *
   * Uses Anthropic prompt caching to cache the system prompt (~1.5K tokens),
   * which reduces input token costs by ~90% on subsequent calls.
   */
  async analyzeFailure(context: AgentContext): Promise<AgentDecision> {
    const txSignature = context.lifecycle.signature;
    const startTime = Date.now();

    this.logger.info('Analysing transaction failure', {
      signature: txSignature,
      failureCategory: context.failure.category,
      retryCount: context.failure.retryCount,
    });

    try {
      // Build prompts via reasoning engine
      const { systemPrompt, userPrompt } =
        this.reasoningEngine.buildFailureAnalysisPrompt(context);

      // Get or create conversation history for multi-turn reasoning
      const history = this.getOrCreateHistory(txSignature);

      // Add the new user message
      history.push({ role: 'user', content: userPrompt });

      // Call Anthropic with prompt caching
      const response = await this.callAnthropic(systemPrompt, history);

      // Record assistant reply in history for multi-turn reasoning
      history.push({ role: 'assistant', content: response });

      // Parse and validate with Zod
      const decision = this.reasoningEngine.parseAgentResponse(response);

      // Stamp with actual model and token info
      decision.model = this.model;
      decision.timestamp = new Date().toISOString();
      decision.tokensUsed = this.tokenUsage.totalTokens;

      this.logger.info('AI decision made', {
        signature: txSignature,
        action: decision.action,
        confidence: decision.confidence,
        reasoning: decision.reasoning.slice(0, 200),
        durationMs: Date.now() - startTime,
        totalTokensUsed: this.tokenUsage.totalTokens,
        cacheReadTokens: this.tokenUsage.cacheReadInputTokens,
      });

      return decision;
    } catch (err) {
      this.logger.error('AI failure analysis failed, returning safe abort', {
        signature: txSignature,
        error: err instanceof Error ? err.message : String(err),
      });

      return {
        action: 'abort',
        reasoning: `AI agent error: ${err instanceof Error ? err.message : String(err)}. Aborting to be safe.`,
        confidence: 0,
        timestamp: new Date().toISOString(),
        model: this.model,
      };
    }
  }

  /**
   * Use the AI to reason about the optimal Jito tip amount.
   */
  async optimizeTip(
    networkConditions: NetworkConditions,
    recentTips: TipRecommendation[],
    landingRate: number,
  ): Promise<TipRecommendation> {
    this.logger.info('Optimising tip amount via AI', {
      skipRate: networkConditions.skipRate,
      landingRate,
    });

    try {
      const { systemPrompt, userPrompt } =
        this.reasoningEngine.buildTipOptimizationPrompt(
          networkConditions,
          recentTips,
          landingRate,
        );

      const messages: ConversationMessage[] = [
        { role: 'user', content: userPrompt },
      ];

      const response = await this.callAnthropic(systemPrompt, messages);

      // Parse the tip response using reasoning engine's Zod-validated parser
      const parsed = this.reasoningEngine.parseTipResponse(response, networkConditions);

      this.logger.info('AI tip recommendation', {
        amount: parsed.amount,
        urgency: parsed.urgency,
        percentile: parsed.percentile,
        reasoning: parsed.reasoning.slice(0, 150),
      });

      return parsed;
    } catch (err) {
      this.logger.error('AI tip optimisation failed, returning conservative default', {
        error: err instanceof Error ? err.message : String(err),
      });

      // Conservative fallback: use P75 priority fee
      return {
        amount: Math.max(10_000, networkConditions.p75PriorityFee),
        urgency: 'medium',
        percentile: 'p75',
        networkConditions,
        reasoning: `AI tip optimisation failed (${err instanceof Error ? err.message : 'unknown error'}). Falling back to P75 fee level.`,
      };
    }
  }

  /**
   * Get cumulative token usage across all API calls.
   */
  getTokenUsage(): Readonly<TokenUsage> {
    return { ...this.tokenUsage };
  }

  /**
   * Clear conversation history for a specific transaction, or all.
   */
  clearHistory(signature?: string): void {
    if (signature) {
      this.conversationHistory.delete(signature);
      this.logger.debug('Cleared conversation history', { signature });
    } else {
      this.conversationHistory.clear();
      this.logger.debug('Cleared all conversation histories');
    }
  }

  // --------------------------------------------------------------------------
  // Private Helpers
  // --------------------------------------------------------------------------

  /**
   * Get or create conversation history for a transaction (no system message —
   * system is passed separately to Anthropic API).
   */
  private getOrCreateHistory(signature: string): ConversationMessage[] {
    let history = this.conversationHistory.get(signature);
    if (!history) {
      history = [];
      this.conversationHistory.set(signature, history);
    }
    return history;
  }

  /**
   * Call Anthropic's Messages API with prompt caching on the system prompt.
   *
   * The system prompt is marked with `cache_control: { type: "ephemeral" }`
   * which tells Anthropic to cache it. On subsequent calls within the cache
   * TTL (5 minutes), the cached system prompt tokens are charged at ~10%
   * of the normal rate.
   *
   * @param systemPrompt - The system prompt to cache.
   * @param messages     - The conversation messages.
   * @returns The raw text response from Claude.
   */
  private async callAnthropic(
    systemPrompt: string,
    messages: ConversationMessage[],
  ): Promise<string> {
    this.logger.debug('Calling Anthropic', {
      model: this.model,
      messageCount: messages.length,
    });

    const maxRetries = 2;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const response = await this.client.messages.create({
          model: this.model,
          max_tokens: 1024,
          // System prompt with cache_control for prompt caching
          system: [
            {
              type: 'text' as const,
              text: systemPrompt,
              cache_control: { type: 'ephemeral' as const },
            },
          ],
          messages: messages.map((m) => ({
            role: m.role,
            content: m.content,
          })),
        });

        // Track token usage including cache metrics
        if (response.usage) {
          const usage = response.usage;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const usageAny = usage as any;
          this.tokenUsage.inputTokens += usage.input_tokens ?? 0;
          this.tokenUsage.outputTokens += usage.output_tokens ?? 0;
          this.tokenUsage.cacheCreationInputTokens += usageAny.cache_creation_input_tokens ?? 0;
          this.tokenUsage.cacheReadInputTokens += usageAny.cache_read_input_tokens ?? 0;
          this.tokenUsage.totalTokens +=
            (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0);
        }
        this.tokenUsage.callCount += 1;

        // Extract text from the response
        const textBlock = response.content.find((c) => c.type === 'text');
        if (!textBlock || textBlock.type !== 'text') {
          throw new Error('Anthropic returned no text content');
        }

        const content = textBlock.text;

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const usageLog = response.usage as any;
        this.logger.debug('Anthropic response received', {
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
          cacheRead: usageLog?.cache_read_input_tokens ?? 0,
          responseLength: content.length,
          attempt,
        });

        return content;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));

        // Retry on transient errors (429, 500, 502, 503)
        const isRetryable =
          lastError.message.includes('429') ||
          lastError.message.includes('500') ||
          lastError.message.includes('502') ||
          lastError.message.includes('503') ||
          lastError.message.includes('overloaded');

        if (isRetryable && attempt < maxRetries) {
          const delay = (attempt + 1) * 2000; // 2s, 4s
          this.logger.warn(`Anthropic API error (attempt ${attempt + 1}/${maxRetries + 1}), retrying in ${delay}ms`, {
            error: lastError.message.slice(0, 200),
          });
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }

        throw lastError;
      }
    }

    throw lastError || new Error('Anthropic call failed after retries');
  }
}
