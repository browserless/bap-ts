import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from './emitter.js';

interface Events {
  ping: number;
  pong: string;
}

describe('EventEmitter', () => {
  it('delivers payloads to on() listeners', () => {
    const em = new EventEmitter<Events>();
    const seen: number[] = [];
    em.on('ping', (n) => seen.push(n));
    em.emit('ping', 1);
    em.emit('ping', 2);
    expect(seen).toEqual([1, 2]);
  });

  it('once() fires a single time then removes itself', () => {
    const em = new EventEmitter<Events>();
    const fn = vi.fn();
    em.once('ping', fn);
    em.emit('ping', 1);
    em.emit('ping', 2);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(em.listenerCount('ping')).toBe(0);
  });

  it('off() removes a specific listener', () => {
    const em = new EventEmitter<Events>();
    const fn = vi.fn();
    em.on('ping', fn);
    em.off('ping', fn);
    em.emit('ping', 1);
    expect(fn).not.toHaveBeenCalled();
  });

  it('emit() returns whether any listener ran', () => {
    const em = new EventEmitter<Events>();
    expect(em.emit('ping', 1)).toBe(false);
    em.on('ping', () => {});
    expect(em.emit('ping', 1)).toBe(true);
  });

  it('a listener that removes itself mid-emit does not perturb delivery', () => {
    const em = new EventEmitter<Events>();
    const order: string[] = [];
    const a = () => {
      order.push('a');
      em.off('ping', a);
    };
    const b = () => order.push('b');
    em.on('ping', a);
    em.on('ping', b);
    em.emit('ping', 1);
    expect(order).toEqual(['a', 'b']);
    expect(em.listenerCount('ping')).toBe(1);
  });

  it('reports count-change transitions to the hook (0→1, 1→0)', () => {
    const changes: Array<[string, number]> = [];
    const em = new EventEmitter<Events>((event, count) =>
      changes.push([event as string, count]),
    );
    const fn = () => {};
    em.on('ping', fn);
    em.on('ping', () => {});
    em.off('ping', fn);
    expect(changes).toEqual([
      ['ping', 1],
      ['ping', 2],
      ['ping', 1],
    ]);
  });

  it('once() auto-removal reports a 1→0 transition', () => {
    const changes: Array<[string, number]> = [];
    const em = new EventEmitter<Events>((event, count) =>
      changes.push([event as string, count]),
    );
    em.once('ping', () => {});
    em.emit('ping', 1);
    expect(changes).toEqual([
      ['ping', 1],
      ['ping', 0],
    ]);
  });

  it('removeAllListeners() clears and reports each cleared event once', () => {
    const changes: Array<[string, number]> = [];
    const em = new EventEmitter<Events>((event, count) =>
      changes.push([event as string, count]),
    );
    em.on('ping', () => {});
    em.on('pong', () => {});
    changes.length = 0;
    em.removeAllListeners();
    expect(changes).toEqual([
      ['ping', 0],
      ['pong', 0],
    ]);
    expect(em.listenerCount('ping')).toBe(0);
  });
});
