import type { ServerSentEvent } from '~/types';
import { InMemoryEventTransport } from '../implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '../implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '../GenerationJobManager';

/**
 * WS-SESSION-EXPIRY-MID-TURN, R4': the reconcile event carries the typed code of a sovereign session failure,
 * whether the save of the failed turn landed or not. The code is given by the caller, never read from a text.
 */
describe('sessionFailureCode on the reconcile event', () => {
  let manager: GenerationJobManagerClass;
  let store: InMemoryJobStore;
  let transport: InMemoryEventTransport;

  beforeEach(() => {
    manager = new GenerationJobManagerClass();
    store = new InMemoryJobStore({ ttlAfterComplete: 60_000 });
    transport = new InMemoryEventTransport();
    manager.configure({ jobStore: store, eventTransport: transport, cleanupOnComplete: false });
    manager.initialize();
  });

  afterEach(async () => {
    await manager.destroy();
  });

  const run = async (
    persist: () => Promise<void>,
    sessionFailureCode?: string,
  ): Promise<{ stored: Record<string, unknown>; sent: ServerSentEvent[] }> => {
    const job = await manager.createJob('stream-1', 'user-1', 'convo-1');
    const emitDone = jest.spyOn(transport, 'emitDone');
    await manager.completeJob('stream-1', 'sovereign_session_expired in a text', job.createdAt, {
      beforeErrorPublication: persist,
      ...(sessionFailureCode != null && { sessionFailureCode }),
    });
    const record = await store.getJob('stream-1');
    return {
      stored: JSON.parse(record?.finalEvent ?? '{}'),
      sent: emitDone.mock.calls.map((call) => call[1] as ServerSentEvent),
    };
  };

  const saved = async () => undefined;
  const failsForSession = async () => {
    throw Object.assign(new Error('save refused'), { code: 'sovereign_session_expired' });
  };
  const failsOtherwise = async () => {
    throw new Error('database down');
  };

  it('the save lands: the stored event carries the code', async () => {
    const { stored } = await run(saved, 'sovereign_session_expired');

    expect(stored).toMatchObject({
      reconcile: true,
      sessionFailureCode: 'sovereign_session_expired',
    });
  });

  it.each([
    ['a session reason', failsForSession],
    ['another reason', failsOtherwise],
  ])(
    'the save fails for %s: the stored and the sent event carry the code',
    async (_why, persist) => {
      const { stored, sent } = await run(persist, 'sovereign_refresh_failed');

      expect(stored.sessionFailureCode).toBe('sovereign_refresh_failed');
      expect(sent).toEqual([
        expect.objectContaining({ sessionFailureCode: 'sovereign_refresh_failed' }),
      ]);
    },
  );

  it.each([
    ['saved', saved],
    ['not saved', failsForSession],
  ])('no code given (%s): the field is absent', async (_outcome, persist) => {
    const { stored } = await run(persist);

    expect(stored.reconcile).toBe(true);
    expect(stored).not.toHaveProperty('sessionFailureCode');
  });
});
