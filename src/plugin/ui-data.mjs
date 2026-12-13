import { useEffect, useState } from 'react';

import { efficiencyView } from './ui-efficiency.mjs';
export { efficiencyView } from './ui-efficiency.mjs';

/** Use authenticated routes so native Decisions carry the actual viewer identity. */
export function useGraphData(companyId, issueId, runId, projectId) {
  const [result, setResult] = useState(null);
  const [revision, setRevision] = useState(0);
  const query = companyId && new URLSearchParams({
    companyId, ...(issueId && { issueId }), ...(runId && { runId }),
  }).toString();

  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(`/api/plugins/pohlee.polyforge-graph/api/graph?${query}`, {
          credentials: 'same-origin', signal: controller.signal,
        });
        const body = await response.json().catch(() => null);
        if (!response.ok || !body) throw new Error(body?.error || `Graph data unavailable (HTTP ${response.status}).`);
        const data = { ...body, efficiency: efficiencyView(body.efficiency, { companyId, projectId }) };
        if (!controller.signal.aborted) setResult({ query, revision, projectId, data, error: null });
      } catch (error) {
        if (!controller.signal.aborted) setResult({ query, revision, projectId, data: null, error: error.message });
      }
    }
    void load();
    return () => controller.abort();
  }, [query, revision, companyId, projectId]);

  const current = query && result?.query === query && result.revision === revision && result.projectId === projectId ? result : null;
  return { data: current?.data ?? null, error: current?.error ?? null,
    loading: Boolean(query && !current), refresh: () => setRevision(value => value + 1) };
}
