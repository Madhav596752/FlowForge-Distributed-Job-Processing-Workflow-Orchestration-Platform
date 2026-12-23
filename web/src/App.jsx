import { useQuery } from '@tanstack/react-query';

/**
 * @typedef {Object} DependencyCheck
 * @property {'up' | 'down'} status
 * @property {number} latencyMs
 * @property {string} [error]
 */

/**
 * @typedef {Object} ReadinessResponse
 * @property {boolean} ready
 * @property {string} [reason]
 * @property {Record<string, DependencyCheck>} [checks]
 */

/**
 * /ready answers 503 with a JSON body when not ready — that's data, not a fetch failure.
 * @returns {Promise<ReadinessResponse>}
 */
async function fetchReadiness() {
  const res = await fetch('/api/ready');
  if (res.status !== 200 && res.status !== 503) {
    throw new Error(`API responded ${res.status}`);
  }
  return await res.json();
}

/**
 * @param {{ ok: boolean }} props
 */
function Dot({ ok }) {
  return <span className={`inline-block h-2.5 w-2.5 rounded-full ${ok ? 'bg-emerald-400' : 'bg-rose-500'}`} />;
}

export function App() {
  const readiness = useQuery({
    queryKey: ['readiness'],
    queryFn: fetchReadiness,
    refetchInterval: 5_000,
    retry: false,
  });

  return (
    <main className="mx-auto max-w-2xl p-8">
      <h1 className="text-3xl font-semibold tracking-tight">FlowForge</h1>
      <p className="mt-1 text-slate-400">System status</p>

      <section className="mt-8 rounded-xl border border-slate-800 bg-slate-900 p-6">
        {readiness.isPending && <p className="text-slate-400">Checking API…</p>}

        {readiness.isError && (
          <p className="flex items-center gap-2">
            <Dot ok={false} /> API unreachable: {readiness.error.message}
          </p>
        )}

        {readiness.data && (
          <>
            <p className="flex items-center gap-2 text-lg">
              <Dot ok={readiness.data.ready} />
              API is{' '}
              {readiness.data.ready
                ? 'ready'
                : `not ready${readiness.data.reason ? ` (${readiness.data.reason})` : ''}`}
            </p>
            <ul className="mt-4 space-y-2">
              {Object.entries(readiness.data.checks ?? {}).map(([name, check]) => (
                <li key={name} className="flex items-center justify-between rounded-lg bg-slate-800/60 px-4 py-2">
                  <span className="flex items-center gap-2 capitalize">
                    <Dot ok={check.status === 'up'} /> {name}
                  </span>
                  <span className="text-sm text-slate-400">
                    {check.status === 'up' ? `${check.latencyMs} ms` : check.error}
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
    </main>
  );
}
