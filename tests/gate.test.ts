import { describe, expect, it, vi } from 'vitest';
import { createGate } from '../src/util/gate.ts';

describe('createGate', () => {
  it('cancels only the abandoned waiter and removes its abort listener', async () => {
    const gate = createGate();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const error = new Error('deadline');
    const abandoned = expect(gate.wait(controller.signal)).rejects.toBe(error);
    const remaining = gate.wait();
    controller.abort(error);
    await abandoned;
    expect(remove).toHaveBeenCalledOnce();
    expect(gate.isOpen).toBe(false);
    gate.open();
    await remaining;
    expect(remove).toHaveBeenCalledOnce();
  });

  it('removes the abort listener on release and rejects already aborted waits', async () => {
    const gate = createGate();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const waiter = gate.wait(controller.signal);
    gate.open();
    await waiter;
    expect(remove).toHaveBeenCalledOnce();
    controller.abort(new Error('deadline'));
    await expect(gate.wait(controller.signal)).rejects.toThrow('deadline');
  });

  it('holds waiters until opened', async () => {
    const gate = createGate();
    let passed = false;
    const waiter = gate.wait().then(() => {
      passed = true;
    });

    await Promise.resolve();
    expect(passed).toBe(false);
    expect(gate.isOpen).toBe(false);

    gate.open();
    await waiter;
    expect(passed).toBe(true);
    expect(gate.isOpen).toBe(true);
  });

  it('releases multiple waiters and resolves immediately once open', async () => {
    const gate = createGate();
    const results: number[] = [];
    const w1 = gate.wait().then(() => results.push(1));
    const w2 = gate.wait().then(() => results.push(2));

    gate.open();
    gate.open(); // idempotent
    await Promise.all([w1, w2]);
    expect(results.sort()).toEqual([1, 2]);

    // Late waiter passes straight through.
    let late = false;
    await gate.wait().then(() => {
      late = true;
    });
    expect(late).toBe(true);
  });
});
