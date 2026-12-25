import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';

const NODE_WIDTH = 188;
const NODE_HEIGHT = 76;
const COL_GAP = 72;
const ROW_GAP = 28;
const PAD_X = 28;
const PAD_Y = 28;

const STATUS_COLORS = {
  COMPLETED: { stroke: '#10b981', dot: '#10b981', label: 'Succeeded' },
  SUCCEEDED: { stroke: '#10b981', dot: '#10b981', label: 'Succeeded' },
  RUNNING: { stroke: '#6366f1', dot: '#6366f1', label: 'Running' },
  QUEUED: { stroke: '#0ea5e9', dot: '#0ea5e9', label: 'Queued' },
  PENDING: { stroke: '#38bdf8', dot: '#38bdf8', label: 'Waiting' },
  RETRY_WAIT: { stroke: '#f59e0b', dot: '#f59e0b', label: 'Retry Wait' },
  DEAD_LETTER: { stroke: '#ef4444', dot: '#ef4444', label: 'Dead' },
  CANCELLED: { stroke: '#71717a', dot: '#71717a', label: 'Cancelled' },
};

/**
 * Compute topological layer (x-column) for each node in a DAG.
 * @param {Array<{ id: string, step_key: string, type: string, status: string, waiting_for_parents?: boolean }>} nodes
 * @param {Array<{ parent_job_id: string, child_job_id: string }>} edges
 */
function layoutDag(nodes, edges) {
  const parentsMap = new Map(nodes.map((n) => [n.id, /** @type {string[]} */ ([])]));
  for (const e of edges) {
    parentsMap.get(e.child_job_id)?.push(e.parent_job_id);
  }

  /** @type {Map<string, number>} */
  const depthMap = new Map();
  const visiting = new Set();

  /** @param {string} id @returns {number} */
  function getDepth(id) {
    if (depthMap.has(id)) return depthMap.get(id);
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const parents = parentsMap.get(id) ?? [];
    const depth = parents.length === 0 ? 0 : Math.max(...parents.map((p) => getDepth(p) + 1));
    visiting.delete(id);
    depthMap.set(id, depth);
    return depth;
  }

  /** @type {Map<number, typeof nodes>} */
  const columns = new Map();
  for (const n of nodes) {
    const col = getDepth(n.id);
    if (!columns.has(col)) columns.set(col, []);
    columns.get(col).push(n);
  }

  const maxRows = Math.max(1, ...Array.from(columns.values()).map((c) => c.length));
  const maxCol = Math.max(0, ...Array.from(columns.keys()));
  const totalHeight = PAD_Y * 2 + maxRows * NODE_HEIGHT + (maxRows - 1) * ROW_GAP;
  const totalWidth = PAD_X * 2 + (maxCol + 1) * NODE_WIDTH + maxCol * COL_GAP;

  /** @type {Map<string, { x: number, y: number, node: typeof nodes[number] }>} */
  const positions = new Map();

  for (const [colIdx, colNodes] of columns.entries()) {
    const colHeight = colNodes.length * NODE_HEIGHT + (colNodes.length - 1) * ROW_GAP;
    const startY = (totalHeight - colHeight) / 2;
    const x = PAD_X + colIdx * (NODE_WIDTH + COL_GAP);
    colNodes.forEach((node, rowIdx) => {
      const y = startY + rowIdx * (NODE_HEIGHT + ROW_GAP);
      positions.set(node.id, { x, y, node });
    });
  }

  return { positions, totalWidth, totalHeight };
}

/**
 * Interactive SVG DAG graph showing live node statuses and dependency edges.
 * Click any node to open its `/jobs/:id` detail view.
 *
 * @param {{
 *   nodes: Array<{ id: string, step_key: string, type: string, status: string, waiting_for_parents?: boolean }>,
 *   edges: Array<{ parent_job_id: string, child_job_id: string }>,
 * }} props
 */
export function DagGraph({ nodes, edges }) {
  const navigate = useNavigate();

  const { positions, totalWidth, totalHeight } = useMemo(
    () => layoutDag(nodes, edges),
    [nodes, edges],
  );

  if (nodes.length === 0) return null;

  return (
    <div className="overflow-x-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
      <svg
        viewBox={`0 0 ${totalWidth} ${totalHeight}`}
        className="h-auto min-w-[540px] w-full select-none"
        role="img"
        aria-label="Workflow DAG execution graph"
      >
        <defs>
          <marker
            id="dag-arrow"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="var(--text-secondary)" opacity="0.6" />
          </marker>
        </defs>

        {/* Directed Edges */}
        {edges.map((edge) => {
          const from = positions.get(edge.parent_job_id);
          const to = positions.get(edge.child_job_id);
          if (!from || !to) return null;
          const x1 = from.x + NODE_WIDTH;
          const y1 = from.y + NODE_HEIGHT / 2;
          const x2 = to.x;
          const y2 = to.y + NODE_HEIGHT / 2;
          const dx = Math.max(36, (x2 - x1) * 0.5);
          const path = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2 - 4} ${y2}`;
          const parentDone = from.node.status === 'COMPLETED';
          const parentFailed = from.node.status === 'DEAD_LETTER' || from.node.status === 'CANCELLED';

          return (
            <path
              key={`${edge.parent_job_id}->${edge.child_job_id}`}
              d={path}
              fill="none"
              stroke={parentDone ? '#10b981' : parentFailed ? '#ef4444' : 'var(--border-subtle)'}
              strokeWidth={parentDone ? 2 : 1.5}
              strokeDasharray={parentDone || parentFailed ? undefined : '4 3'}
              markerEnd="url(#dag-arrow)"
            />
          );
        })}

        {/* Nodes */}
        {Array.from(positions.values()).map(({ x, y, node }) => {
          const cfg = STATUS_COLORS[node.status] ?? STATUS_COLORS.PENDING;
          const statusLabel =
            node.status === 'PENDING' && node.waiting_for_parents ? 'Blocked' : cfg.label;

          return (
            <g
              key={node.id}
              transform={`translate(${x}, ${y})`}
              onClick={() => navigate(`/jobs/${node.id}`)}
              className="cursor-pointer"
              role="button"
              tabIndex={0}
              aria-label={`Step ${node.step_key}, ${node.type}, status ${statusLabel}`}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  navigate(`/jobs/${node.id}`);
                }
              }}
            >
              <rect
                width={NODE_WIDTH}
                height={NODE_HEIGHT}
                rx={10}
                fill="var(--bg-surface)"
                stroke={cfg.stroke}
                strokeWidth={node.status === 'RUNNING' ? 2 : 1.4}
              />
              <circle cx={16} cy={22} r={4.5} fill={cfg.dot} />
              <text
                x={27}
                y={26}
                fill="var(--text-primary)"
                fontSize="12"
                fontWeight="600"
                fontFamily="JetBrains Mono, monospace"
              >
                {node.step_key.length > 18 ? `${node.step_key.slice(0, 17)}…` : node.step_key}
              </text>
              <text
                x={14}
                y={46}
                fill="var(--text-secondary)"
                fontSize="11"
                fontFamily="Inter, sans-serif"
              >
                {node.type}
              </text>
              <text
                x={14}
                y={63}
                fill={cfg.dot}
                fontSize="10"
                fontWeight="600"
                fontFamily="Inter, sans-serif"
              >
                {statusLabel}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
