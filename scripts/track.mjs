import { setTimeout as sleep } from 'node:timers/promises';

// Reconnecting fetch client. Every connection starts with authoritative current state.
export async function track(url, token, onData, signal) {
  let delay = 1500;
  while (!signal.aborted) {
    let res;
    try {
      res = await fetch(url, { headers: { Authorization: 'Bearer ' + token }, signal, redirect: 'error' });
    } catch (error) {
      if (signal.aborted) return;
      if (!(error instanceof TypeError)) throw error;
    }
    if (res && !res.ok) {
      await res.body?.cancel();
      if (res.status !== 429 && res.status < 500) throw new Error('Tracking HTTP ' + res.status);
      delay = Math.max(delay, Number(res.headers.get('Retry-After') || 1)*1000);
    } else if (res) {
      if (!res.headers.get('content-type')?.includes('text/event-stream')) throw new Error('Expected SSE');
      let pending = '';
      const decoder = new TextDecoder();
      const reader = res.body.getReader();
      try {
        while (!signal.aborted) {
          const packet = await reader.read().catch(() => ({ done: true }));
          if (packet.done) break;
          pending += decoder.decode(packet.value, { stream: true });
          const frames = pending.split(/\r?\n\r?\n/);
          pending = frames.pop();
          for (const frame of frames) {
            if (!frame.startsWith('data:')) continue;
            const data = JSON.parse(frame.slice(5));
            delay = 1500;
            onData(data);
            if (['DELIVERED','CANCELLED'].includes(data.status)) return;
          }
        }
      } finally { await reader.cancel().catch(() => {}); }
    }
    await sleep(delay, undefined, { signal }).catch(() => {});
    delay = Math.min(delay*2, 15000);
  }
}
