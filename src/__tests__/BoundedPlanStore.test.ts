import { BoundedPlanStore } from '../safe/BoundedPlanStore.js';

describe('bounded workflow plans', () => {
  it('expires at the boundary and releases the payload once', () => {
    let now = 0;
    const release = jest.fn();
    const plans = new BoundedPlanStore(1, () => now, release);
    plans.set('old', { status: 'PREVIEWED', expiresAtMs: 10 });
    now = 9;
    expect(plans.get('old')?.status).toBe('PREVIEWED');
    now = 10;
    expect(plans.get('old')?.status).toBe('EXPIRED');
    plans.set('new', { status: 'PREVIEWED', expiresAtMs: 20 });
    expect(plans.get('old')).toBeUndefined();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each(['APPLYING', 'UNKNOWN_OUTCOME', 'OUTCOME_UNKNOWN', 'PARTIAL_RENAME'])('preserves %s at capacity', status => {
    const plans = new BoundedPlanStore(2, () => 100);
    plans.set('protected', { status, expiresAtMs: 5 });
    plans.set('complete', { status: 'SUCCEEDED', expiresAtMs: 5 });
    expect(plans.get('complete')?.status).toBe('SUCCEEDED');
    plans.set('active', { status: 'PREVIEWED', expiresAtMs: 200 });
    expect(plans.get('complete')).toBeUndefined();
    expect(() => plans.set('another', { status: 'PREVIEWED', expiresAtMs: 200 })).toThrow(expect.objectContaining({ code: 'PLAN_CAPACITY_FULL' }));
    expect(plans.get('protected')?.status).toBe(status);
    expect(plans.get('active')?.status).toBe('PREVIEWED');
  });
});
