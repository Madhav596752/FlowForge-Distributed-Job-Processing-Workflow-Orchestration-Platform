import { describe, expect, it } from 'vitest';
import { DagCycleError, DagValidationError, validateWorkflowDag } from '@flowforge/shared';

describe('validateWorkflowDag', () => {
  it('returns topological order for a valid diamond DAG', () => {
    const order = validateWorkflowDag([
      { key: 'load', depends_on: ['t1', 't2'] },
      { key: 't1', depends_on: ['extract'] },
      { key: 't2', depends_on: ['extract'] },
      { key: 'extract', depends_on: [] },
    ]);

    expect(order.indexOf('extract')).toBeLessThan(order.indexOf('t1'));
    expect(order.indexOf('extract')).toBeLessThan(order.indexOf('t2'));
    expect(order.indexOf('t1')).toBeLessThan(order.indexOf('load'));
    expect(order.indexOf('t2')).toBeLessThan(order.indexOf('load'));
  });

  it('detects self-loops, 2-node cycles, and multi-hop cycles', () => {
    expect(() => validateWorkflowDag([{ key: 'a', depends_on: ['a'] }])).toThrow(DagCycleError);

    expect(() =>
      validateWorkflowDag([
        { key: 'a', depends_on: ['b'] },
        { key: 'b', depends_on: ['a'] },
      ]),
    ).toThrow(DagCycleError);

    expect(() =>
      validateWorkflowDag([
        { key: 'a', depends_on: ['c'] },
        { key: 'b', depends_on: ['a'] },
        { key: 'c', depends_on: ['b'] },
      ]),
    ).toThrow(DagCycleError);
  });

  it('rejects duplicate step keys, unknown dependencies, and empty workflows', () => {
    expect(() => validateWorkflowDag([])).toThrow(DagValidationError);
    expect(() =>
      validateWorkflowDag([
        { key: 'dup', depends_on: [] },
        { key: 'dup', depends_on: [] },
      ]),
    ).toThrow(/Duplicate/);
    expect(() => validateWorkflowDag([{ key: 'child', depends_on: ['missing'] }])).toThrow(
      /unknown step/i,
    );
  });
});
