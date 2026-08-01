import { db } from '../db';
import { env } from '../../config/env';
import { OllamaProviderClient, OpenAIProviderClient, ClaudeProviderClient, MockProviderClient, type AiProviderClient, type AiMessage, type AiGenerateResult } from './providers';
import { runWithTenantContext } from '../tenantContext';

export class AiGatewayBlockedError extends Error {
  constructor(public readonly reason: 'phi_disabled' | 'budget_exceeded' | 'provider_not_configured' | 'input_too_large', message: string) {
    super(message);
    this.name = 'AiGatewayBlockedError';
  }
}

// Rough USD per 1k total tokens. Local/mock are free; cloud/hosted are estimates
// for budgeting only (never billed automatically).
const RATES: Record<string, number> = { mock: 0, 'ollama:local': 0, 'ollama:cloud': 0, openai: 0.002, claude: 0.003 };
const MAX_OUTPUT_TOKENS = 1024;
const MAX_PROMPT_BYTES = 128_000;
function estimateCostUsd(provider: string, mode: string | undefined, totalTokens: number | undefined): number {
  if (!totalTokens) return 0;
  const key = provider === 'ollama' ? `ollama:${mode ?? 'local'}` : provider;
  return Number(((totalTokens / 1000) * (RATES[key] ?? 0)).toFixed(6));
}

export interface GatewayGenerateOptions {
  tenantId: string;
  actorUserId?: string | null;
  operation: 'recommendation' | 'morning_briefing' | 'evaluation' | 'advisory';
  messages: AiMessage[];
  jsonMode?: boolean;
  containsPhi?: boolean;
  promptVersion?: string;
}
export interface GatewayGenerateOutput { result: AiGenerateResult; usageLogId: string; estimatedCostUsd: number }

function startOfDay(): Date { const d = new Date(); d.setUTCHours(0, 0, 0, 0); return d; }

function providerRate(provider: AiProviderClient) {
  const key = provider.provider === 'ollama' ? `ollama:${provider.mode ?? 'local'}` : provider.provider;
  return RATES[key] ?? 0;
}

// UTF-8 bytes are a deliberately conservative upper bound for tokenizer units
// for these bounded text prompts. Reserving the full input bound plus the
// provider-enforced output cap lets concurrent requests share one daily budget
// without racing past it.
function requestReservationUsd(provider: AiProviderClient, messages: AiMessage[]) {
  const promptBytes = Buffer.byteLength(JSON.stringify(messages), 'utf8');
  if (promptBytes > MAX_PROMPT_BYTES) {
    throw new AiGatewayBlockedError('input_too_large', 'AI request exceeds the governed prompt-size limit');
  }
  return Number((((promptBytes + MAX_OUTPUT_TOKENS) / 1000) * providerRate(provider)).toFixed(6));
}

function providerFailureCode(error: unknown) {
  const name = error instanceof Error ? error.name.toLowerCase() : '';
  if (name.includes('abort')) return 'provider_timeout';
  return 'provider_request_failed';
}

/**
 * Provider-agnostic AI gateway. Single seam for every AI call:
 *  - API keys come only from backend env, are never logged, never returned.
 *  - PHI is blocked unless AI_ENABLE_PHI=true.
 *  - Daily spend is capped by AI_COST_BUDGET_DAILY_USD.
 *  - Every request/response writes AIUsageLog metadata (no bodies, no PHI).
 */
export const aiGateway = {
  resolveProvider(): AiProviderClient {
    switch (env.AI_PROVIDER) {
      case 'ollama':
        if (env.OLLAMA_MODE === 'cloud' && !env.OLLAMA_API_KEY) {
          throw new AiGatewayBlockedError('provider_not_configured', 'AI_PROVIDER=ollama cloud mode requires OLLAMA_API_KEY');
        }
        return new OllamaProviderClient();
      case 'openai':
        // Wired, but fail with a clear, actionable, TYPED error (not a raw throw)
        // when the required key is absent — callers catch AiGatewayBlockedError
        // and degrade gracefully; health-check surfaces the same message.
        if (!env.OPENAI_API_KEY) throw new AiGatewayBlockedError('provider_not_configured', 'AI_PROVIDER=openai but OPENAI_API_KEY is not set');
        return new OpenAIProviderClient();
      case 'claude':
        if (!env.CLAUDE_API_KEY) throw new AiGatewayBlockedError('provider_not_configured', 'AI_PROVIDER=claude but CLAUDE_API_KEY is not set');
        return new ClaudeProviderClient();
      case 'mock': return new MockProviderClient();
      default:
        throw new AiGatewayBlockedError('provider_not_configured', `AI provider "${env.AI_PROVIDER}" is not configured in this build`);
    }
  },

  async todaySpendUsd(tenantId: string): Promise<number> {
    const agg = await db.aIUsageLog.aggregate({
      where: { tenantId, createdAt: { gte: startOfDay() }, status: { in: ['reserved', 'ok', 'error'] } },
      _sum: { estimatedCostUsd: true },
    });
    return Number(agg._sum.estimatedCostUsd ?? 0);
  },

  async generate(opts: GatewayGenerateOptions): Promise<GatewayGenerateOutput> {
    // 1) PHI guard.
    if (opts.containsPhi && !env.AI_ENABLE_PHI) {
      await db.aIUsageLog.create({ data: { tenantId: opts.tenantId, provider: env.AI_PROVIDER, model: '-', operation: opts.operation, status: 'blocked', phiIncluded: false, error: 'PHI blocked: AI_ENABLE_PHI=false', actorUserId: opts.actorUserId ?? null, promptVersion: opts.promptVersion } });
      throw new AiGatewayBlockedError('phi_disabled', 'Refusing to send PHI to AI while AI_ENABLE_PHI=false');
    }
    let provider: AiProviderClient;
    try {
      provider = this.resolveProvider();
    } catch (error) {
      await db.aIUsageLog.create({ data: {
        tenantId: opts.tenantId, provider: env.AI_PROVIDER, model: '-', operation: opts.operation,
        status: 'blocked', error: 'provider_not_configured', actorUserId: opts.actorUserId ?? null,
        promptVersion: opts.promptVersion,
      } });
      throw error;
    }

    let reservationUsd: number;
    try {
      reservationUsd = requestReservationUsd(provider, opts.messages);
    } catch (error) {
      await db.aIUsageLog.create({ data: {
        tenantId: opts.tenantId, provider: provider.provider, mode: provider.mode,
        model: provider.defaultModel(), operation: opts.operation, status: 'blocked',
        error: 'input_too_large', actorUserId: opts.actorUserId ?? null, promptVersion: opts.promptVersion,
      } });
      throw error;
    }

    // 2) Atomically reserve the conservative request ceiling. The UTC-day and
    // tenant lock are stable across processes, preventing concurrent overspend.
    const reservation = await runWithTenantContext(opts.tenantId, async tx => {
      const day = startOfDay();
      const dayKey = day.toISOString().slice(0, 10);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ai-budget:${opts.tenantId}:${dayKey}`}, 0))`;
      const aggregate = await tx.aIUsageLog.aggregate({
        where: { tenantId: opts.tenantId, createdAt: { gte: day }, status: { in: ['reserved', 'ok', 'error'] } },
        _sum: { estimatedCostUsd: true },
      });
      const spent = Number(aggregate._sum.estimatedCostUsd ?? 0);
      const blocked = env.AI_COST_BUDGET_DAILY_USD <= 0 || spent + reservationUsd > env.AI_COST_BUDGET_DAILY_USD;
      return tx.aIUsageLog.create({
        data: {
          tenantId: opts.tenantId, provider: provider.provider, mode: provider.mode,
          model: provider.defaultModel(), operation: opts.operation,
          status: blocked ? 'blocked' : 'reserved',
          estimatedCostUsd: blocked ? 0 : reservationUsd,
          error: blocked ? 'budget_exceeded' : null,
          actorUserId: opts.actorUserId ?? null, promptVersion: opts.promptVersion,
        },
        select: { id: true, status: true },
      });
    });
    if (reservation.status === 'blocked') {
      throw new AiGatewayBlockedError('budget_exceeded', `Daily AI cost budget ($${env.AI_COST_BUDGET_DAILY_USD}) reached`);
    }

    try {
      const result = await provider.generate({ messages: opts.messages, operation: opts.operation, jsonMode: opts.jsonMode });
      const estimatedCostUsd = estimateCostUsd(result.provider, result.mode, result.usage.totalTokens);
      const reservationExceeded = estimatedCostUsd > reservationUsd + 0.000001;
      await db.aIUsageLog.update({
        where: { id: reservation.id },
        data: {
          provider: result.provider, mode: result.mode, model: result.model,
          status: reservationExceeded ? 'error' : 'ok',
          error: reservationExceeded ? 'provider_usage_exceeded_reservation' : null,
          phiIncluded: !!opts.containsPhi && env.AI_ENABLE_PHI,
          promptTokens: result.usage.promptTokens, completionTokens: result.usage.completionTokens,
          totalTokens: result.usage.totalTokens, estimatedCostUsd,
          latencyMs: result.latencyMs,
        },
      });
      if (reservationExceeded) throw new Error('AI provider usage exceeded the governed reservation');
      return { result, usageLogId: reservation.id, estimatedCostUsd };
    } catch (e) {
      // Retain the conservative reservation on ambiguous failures: the remote
      // provider may have consumed tokens before the timeout. Store only a
      // stable classification, never provider text that could echo PHI/secrets.
      await db.aIUsageLog.updateMany({
        where: { id: reservation.id, tenantId: opts.tenantId, status: 'reserved' },
        data: { status: 'error', error: providerFailureCode(e) },
      });
      throw e;
    }
  },

  async healthCheck(
    tenantId: string,
    actorUserId?: string | null,
    auditContext?: { requestId: string; ipAddress: string; userAgent?: string },
  ) {
    let provider: AiProviderClient;
    try { provider = this.resolveProvider(); }
    catch (e) {
      const result = {
        provider: env.AI_PROVIDER, mode: env.AI_PROVIDER === 'ollama' ? env.OLLAMA_MODE : undefined,
        healthy: false, verified: false, message: (e as Error).message, model: null, configured: false,
      };
      await runWithTenantContext(tenantId, async tx => {
        await tx.aIUsageLog.create({ data: {
          tenantId, provider: result.provider, mode: result.mode ?? null, model: '-', operation: 'health_check',
          status: 'error', error: 'provider_not_configured', actorUserId: actorUserId ?? null,
        } });
        if (auditContext) await tx.auditEvent.create({ data: {
          tenantId, actorUserId: actorUserId ?? null,
          action: 'ai.provider.health_check', resource: 'aiProvider', resourceId: result.provider,
          requestId: auditContext.requestId, ipAddress: auditContext.ipAddress,
          userAgent: auditContext.userAgent,
          metadata: { healthy: false, verified: false, configured: false, mode: result.mode ?? null },
        } });
      });
      return result;
    }
    const started = Date.now();
    const health = await provider.healthCheck();
    const result = {
      provider: provider.provider, mode: provider.mode, healthy: health.healthy,
      verified: health.verification === 'live', message: health.message,
      model: health.model ?? provider.defaultModel(), configured: true,
    };
    await runWithTenantContext(tenantId, async tx => {
      await tx.aIUsageLog.create({ data: {
        tenantId, provider: provider.provider, mode: provider.mode,
        model: result.model, operation: 'health_check',
        status: health.healthy ? 'ok' : 'error', error: health.healthy ? null : 'provider_health_check_failed',
        latencyMs: Date.now() - started, actorUserId: actorUserId ?? null,
      } });
      if (auditContext) await tx.auditEvent.create({ data: {
        tenantId, actorUserId: actorUserId ?? null,
        action: 'ai.provider.health_check', resource: 'aiProvider', resourceId: result.provider,
        requestId: auditContext.requestId, ipAddress: auditContext.ipAddress,
        userAgent: auditContext.userAgent,
        metadata: {
          healthy: result.healthy, verified: result.verified,
          configured: result.configured, mode: result.mode,
        },
      } });
    });
    return result;
  },
};
