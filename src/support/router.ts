import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Database } from '../db/database';
import { classify, delay, safeQuestion, Tool, tracking } from './intent';

const tools = [
  [tracking,'Read current status, location and arrival estimate.'],
  [delay,'Check reported lateness, an unexpected wait or delay.'],
].map(([name,description]) => ({
  type:'function', function:{ name,description, parameters:{type:'object',properties:{},additionalProperties:false} },
}));

export function decodeTool(payload: unknown): Tool | null {
  const response = payload as {choices?: {message?: {tool_calls?: {
    type?: string; function?: { name?: string; arguments?: string }
  }[]}}[]};
  const calls = response?.choices?.[0]?.message?.tool_calls;
  if (!Array.isArray(calls) || calls.length !== 1 || calls[0]?.type !== 'function') return null;
  const fn = calls[0].function;
  if (fn?.name !== tracking && fn?.name !== delay) return null;
  if (typeof fn.arguments !== 'string' || !/^\s*\{\s*\}\s*$/.test(fn.arguments)) return null;
  return fn.name;
}

class QuotaReached extends Error {}

@Injectable()
export class SupportRouter {
  private retryAt = 0;
  constructor(private database: Database) {}

  private async reserve() {
    // Charge both windows or neither. Release both locks before the network call.
    await this.database.db.transaction(async tx => {
      for (const [window,cap] of [['minute', 8], ['day', 90]] as const) {
        const result = await tx.execute(sql`
          INSERT INTO quota_windows(scope,window_start,used)
          VALUES (${'groq:'+window},date_trunc(${window},now(),'UTC'),1)
          ON CONFLICT (scope,window_start) DO UPDATE SET used=quota_windows.used+1
          WHERE quota_windows.used < ${cap} RETURNING used`);
        if (!result.rowCount) throw new QuotaReached();
      }
    });
  }

  async choose(question: string) {
    const local = classify(question);
    const fallback = (reason: string) => ({ tool:local, mode:'local', reason });
    if (!local) return fallback('clarification');
    const prompt = safeQuestion(question);
    if (!prompt) return fallback('privacy');
    // A saved credential alone is never consent to make a metered request.
    if (process.env.ENABLE_GROQ !== 'true') return fallback('disabled');
    const key = process.env.GROQ_API_KEY;
    if (!key) return fallback('not_configured');
    if (Date.now()<this.retryAt) return fallback('cooldown');
    try {
      await this.reserve();
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions',{
        method:'POST', redirect:'error', signal:AbortSignal.timeout(2500),
        headers:{ Authorization:'Bearer '+key, 'Content-Type':'application/json' },
        body:JSON.stringify({
          model:'openai/gpt-oss-20b', temperature:0, max_completion_tokens:256,
          messages:[
            { role:'system',content:'Select exactly one read-only tool for the question. Call it with {}. Never answer directly.' },
            { role:'user',content:prompt },
          ],
          tools, tool_choice:'required',
        }),
      });
      if (!response.ok) {
        if (response.status===429) {
          const seconds = Number(response.headers.get('retry-after')) || 60;
          this.retryAt = Date.now()+Math.min(3600,Math.max(1,seconds))*1000;
        }
        await response.body?.cancel();
        return fallback('provider_http_'+response.status);
      }
      const tool = decodeTool(await response.json());
      if (!tool) return fallback('invalid_selection');
      // For the two contract questions, a contradictory choice is a provider error.
      // For paraphrases the provider chooses freely between the same scoped reads.
      if (['where is my order','why is it late'].includes(prompt) && tool !== local) {
        return fallback('invalid_selection');
      }
      return { tool, mode:'groq', reason:null };
    } catch (err) {
      return fallback(err instanceof QuotaReached ? 'quota' : 'provider_unavailable');
    }
  }
}
