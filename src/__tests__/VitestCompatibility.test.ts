import { vi } from 'vitest';

describe('Vitest compatibility for existing Jest-style fixtures', () => {
  it('shares mock tracking and resets through the compatibility alias', () => {
    expect(jest).toBe(vi);
    const mock = jest.fn();
    jest.mocked(mock).mockReturnValue('value');
    expect(mock()).toBe('value');
    jest.clearAllMocks();
    expect(mock).not.toHaveBeenCalled();
    expect(mock()).toBe('value');
    jest.resetAllMocks();
    expect(mock()).toBeUndefined();
  });

  it('restores spied methods through the compatibility alias', () => {
    const port = { read: () => 'original' };
    jest.spyOn(port, 'read').mockReturnValue('mocked');
    expect(port.read()).toBe('mocked');
    jest.restoreAllMocks();
    expect(port.read()).toBe('original');
  });

  it('advances and restores timers through the compatibility alias', () => {
    jest.useFakeTimers();
    try {
      const callback = jest.fn();
      setTimeout(callback, 10);
      jest.advanceTimersByTime(9);
      expect(callback).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(callback).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
