import { ErrorCode, McpError } from '../lib/McpErrorCompat.js';
import { ObjectActivationConfirmation } from '../safe/ObjectActivationConfirmation';
import type { ObjectActivationPlanView } from '../safe/objectActivationTypes';

const plan: ObjectActivationPlanView = {
  activationPlanId: 'activation-1',
  createdAt: new Date(0).toISOString(),
  expiresAt: new Date(60_000).toISOString(),
  status: 'PREVIEWED',
  systemHost: 'dev.example.test', client: '100', sapUser: 'DEVUSER',
  systemRole: 'DEV', toolProfile: 'development-workbench',
  objects: [{
    objectType: 'PROG/P', objectName: 'ZTEST',
    objectUri: '/sap/bc/adt/programs/programs/ztest', parentUri: ''
  }],
  payloadHash: 'hash', stages: []
};

describe('ObjectActivationConfirmation', () => {
  it('offers enum choices and applies only the original activate value', async () => {
    const elicitInput = jest.fn().mockResolvedValue({ action: 'accept', content: { decision: 'activate' } });
    const applyConfirmed = jest.fn().mockResolvedValue({ status: 'success' });
    const confirmation = new ObjectActivationConfirmation({ status: () => plan }, {
      supportsFormElicitation: () => true, elicitInput, applyConfirmed, now: () => 1_000
    });
    await expect(confirmation.confirmAndRun('activation-1')).resolves.toEqual({ status: 'success' });
    expect(applyConfirmed).toHaveBeenCalledTimes(1);
    expect(applyConfirmed).toHaveBeenCalledWith('activation-1', 'elicitation');
    expect(elicitInput.mock.calls[0][0].requestedSchema).toEqual({
      type: 'object',
      properties: { decision: {
        type: 'string', title: '请选择操作',
        description: expect.stringContaining('activate'), enum: ['activate', 'cancel']
      } },
      required: ['decision']
    });
  });

  it.each([
    { action: 'cancel', content: { decision: 'activate' } },
    { action: 'decline', content: { decision: 'activate' } },
    { action: 'accept', content: { decision: 'cancel' } },
    { action: 'accept', content: {} },
    { action: 'accept' },
    { action: 'accept', content: { decision: 'ACTIVATE' } },
    { action: 'accept', content: { decision: true } }
  ])('rejects cancellation and invalid decisions: %p', async result => {
    const applyConfirmed = jest.fn();
    const confirmation = new ObjectActivationConfirmation({ status: () => plan }, {
      supportsFormElicitation: () => true,
      elicitInput: jest.fn().mockResolvedValue(result), applyConfirmed, now: () => 1_000
    });
    await expect(confirmation.confirmAndRun('activation-1')).resolves.toMatchObject({ status: 'confirmation_declined' });
    expect(applyConfirmed).not.toHaveBeenCalled();
  });

  it('treats client timeout as cancellation', async () => {
    const applyConfirmed = jest.fn();
    const confirmation = new ObjectActivationConfirmation({ status: () => plan }, {
      supportsFormElicitation: () => true,
      elicitInput: jest.fn().mockRejectedValue(new McpError(ErrorCode.RequestTimeout, 'timeout')),
      applyConfirmed, now: () => 1_000
    });
    await expect(confirmation.confirmAndRun('activation-1')).resolves.toMatchObject({ status: 'confirmation_declined' });
    expect(applyConfirmed).not.toHaveBeenCalled();
  });
});
