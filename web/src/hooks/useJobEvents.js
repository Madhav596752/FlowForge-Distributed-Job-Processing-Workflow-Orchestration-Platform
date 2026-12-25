import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

/**
 * Subscribe to `/api/events` Server-Sent Events using `fetch` + `ReadableStream`
 * so `X-API-Key` stays in request headers (never in URLs).
 * Automatically updates TanStack Query caches for real-time Overview & Jobs views.
 * @param {{ apiKey: string, profileId: string }} params
 * @returns {{ streamStatus: 'idle' | 'connecting' | 'connected' | 'disconnected' }}
 */
export function useJobEvents({ apiKey, profileId }) {
  const queryClient = useQueryClient();
  const [streamStatus, setStreamStatus] = useState('idle');

  useEffect(() => {
    if (!apiKey) {
      setStreamStatus('idle');
      return undefined;
    }

    let cancelled = false;
    /** @type {AbortController | null} */
    let ac = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let reconnectTimer = null;

    const connect = async () => {
      if (cancelled) return;
      ac = new AbortController();
      setStreamStatus('connecting');

      try {
        const res = await fetch('/api/events', {
          headers: { 'X-API-Key': apiKey, Accept: 'text/event-stream' },
          signal: ac.signal,
        });
        if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);

        setStreamStatus('connected');
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!cancelled) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';

          for (const frame of frames) {
            if (!frame.trim() || frame.startsWith(':')) continue;
            let eventName = 'message';
            let dataLine = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
            }
            if (eventName === 'snapshot' && dataLine) {
              const snapshot = JSON.parse(dataLine);
              queryClient.setQueryData(['overview-stats', profileId], snapshot);
              void queryClient.invalidateQueries({ queryKey: ['jobs-list'] });
              void queryClient.invalidateQueries({ queryKey: ['workflows-list'] });
              void queryClient.invalidateQueries({ queryKey: ['workflow-detail'] });
            }
          }
        }
      } catch (err) {
        if (cancelled || (err instanceof Error && err.name === 'AbortError')) return;
        setStreamStatus('disconnected');
      }

      if (!cancelled) {
        setStreamStatus('disconnected');
        reconnectTimer = setTimeout(() => void connect(), 3_000);
      }
    };

    void connect();

    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ac?.abort();
    };
  }, [apiKey, profileId, queryClient]);

  return { streamStatus };
}
