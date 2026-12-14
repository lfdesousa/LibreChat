jest.mock('./client', () => ({ callMemoryProxy: jest.fn() }));
jest.mock('@librechat/api', () => ({
  Tokenizer: { getTokenCount: jest.fn((value) => String(value || '').length) },
}));

const { callMemoryProxy } = require('./client');
const {
  getAllUserMemories,
  createMemory,
  setMemory,
  deleteMemory,
  setMemoryById,
  deleteMemoryById,
} = require('./index');
const { parseCompositeKey } = require('./keyMapping');
const { ReadOnlyLayerError, InvalidCompositeKeyError, SovereignMemoryError } = require('./errors');

describe('AuditTraceMemory adapter (M3-WU-D2-2)', () => {
  afterEach(() => {
    // `mockReset` (not just `clearAllMocks`) — several tests here queue
    // `mockResolvedValueOnce`/`mockRejectedValueOnce` sequences on the
    // SAME shared `callMemoryProxy` mock; `clearAllMocks` alone leaves an
    // unconsumed queued value bleeding into the next test whenever a test
    // throws before draining its own queue (exactly what an intentional
    // ADR-049 guard-neuter does), which would misattribute a RED to the
    // wrong test. A full reset keeps every test's queue independent.
    callMemoryProxy.mockReset();
  });

  describe('getAllUserMemories — list unions the four layers and tags layer + readOnly', () => {
    it('maps every layer, deriving readOnly per the tier rule', async () => {
      callMemoryProxy.mockImplementation(async ({ path }) => {
        if (path === 'episodic') {
          return {
            items: [{ key: 'ADR-001.md', title: 'ADR 1', modified_at_ms: 100, tier: 'private' }],
          };
        }
        if (path === 'procedural') {
          return {
            items: [{ key: 'skill.md', title: 'Skill', modified_at_ms: 200, tier: 'private' }],
          };
        }
        if (path === 'semantic') {
          return {
            items: [
              {
                key: 'librechat_personalization/timezone',
                title: 'timezone',
                modified_at_ms: 300,
                tier: 'private',
              },
              {
                key: 'decisions_v2/shared-doc',
                title: 'shared',
                modified_at_ms: 400,
                tier: 'corpus',
              },
            ],
          };
        }
        if (path === 'conversational') {
          return { items: [{ id: 'sess-1', date: '2026-08-30', summary: 'a chat' }] };
        }
        throw new Error(`unexpected path ${path}`);
      });

      const memories = await getAllUserMemories({ userId: 'user-1', token: 'tok' });

      expect(memories).toHaveLength(5);
      const byLayer = Object.fromEntries(memories.map((m) => [m.layer + ':' + m.key, m]));

      expect(byLayer['episodic:episodic:ADR-001.md']).toMatchObject({
        layer: 'episodic',
        readOnly: true,
      });
      expect(byLayer['procedural:procedural:skill.md']).toMatchObject({
        layer: 'procedural',
        readOnly: false,
      });
      expect(byLayer['semantic:semantic:librechat_personalization/timezone']).toMatchObject({
        layer: 'semantic',
        readOnly: false,
      });
      expect(byLayer['semantic:semantic:decisions_v2/shared-doc']).toMatchObject({
        layer: 'semantic',
        readOnly: true, // corpus tier — read-only regardless of layer
      });
      expect(byLayer['conversational:conversational:sess-1']).toMatchObject({
        layer: 'conversational',
        readOnly: true,
      });
    });

    it('calls all four per-layer GETs — never a fifth "corpus" call (already unioned server-side)', async () => {
      callMemoryProxy.mockResolvedValue({ items: [] });
      await getAllUserMemories({ userId: 'user-1', token: 'tok' });
      const calledPaths = callMemoryProxy.mock.calls.map(([args]) => args.path).sort();
      expect(calledPaths).toEqual(['conversational', 'episodic', 'procedural', 'semantic']);
    });
  });

  describe('createMemory — CRUD → correct BFF endpoint/method, composite-key round trip', () => {
    it('a bare key (new, own, private) defaults to a semantic POST in the personalization collection — the legit arm', async () => {
      callMemoryProxy
        .mockRejectedValueOnce(new SovereignMemoryError('not found', 404)) // tier-check GET — key doesn't exist yet
        .mockResolvedValueOnce({ id: 'row-1' }); // the POST itself
      const result = await createMemory({
        userId: 'u',
        key: 'timezone',
        value: 'UTC',
        token: 'tok',
      });

      expect(callMemoryProxy).toHaveBeenNthCalledWith(1, {
        method: 'GET',
        path: 'semantic/librechat_personalization/timezone',
        token: 'tok',
      });
      expect(callMemoryProxy).toHaveBeenNthCalledWith(2, {
        method: 'POST',
        path: 'semantic',
        token: 'tok',
        body: { collection: 'librechat_personalization', document_id: 'timezone', text: 'UTC' },
      });
      expect(result.ok).toBe(true);
      // Composite-key round trip: what create() returns as `key` parses back
      // to the exact target we just POSTed to.
      expect(parseCompositeKey(result.memory.key)).toEqual({
        layer: 'semantic',
        nativeRef: 'librechat_personalization/timezone',
      });
    });

    it('re-creating an EXISTING, PRIVATE-tier (own) key still works — the legit arm for an overwrite', async () => {
      callMemoryProxy
        .mockResolvedValueOnce({ metadata: { tier: 'private' } }) // tier-check GET — own private item
        .mockResolvedValueOnce({ id: 'row-1' });
      const result = await createMemory({
        userId: 'u',
        key: 'timezone',
        value: 'PST',
        token: 'tok',
      });
      expect(result.ok).toBe(true);
      expect(callMemoryProxy).toHaveBeenCalledTimes(2);
      expect(callMemoryProxy).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ method: 'POST', path: 'semantic' }),
      );
    });

    it('an explicit procedural: prefix POSTs to /memory/procedural', async () => {
      callMemoryProxy
        .mockRejectedValueOnce(new SovereignMemoryError('not found', 404)) // tier-check GET — new file
        .mockResolvedValueOnce({ id: 'row-2' });
      const result = await createMemory({
        userId: 'u',
        key: 'procedural:my-skill.md',
        value: '# skill body',
        token: 'tok',
      });

      expect(callMemoryProxy).toHaveBeenNthCalledWith(2, {
        method: 'POST',
        path: 'procedural',
        token: 'tok',
        body: { filename: 'my-skill.md', content: '# skill body' },
      });
      expect(parseCompositeKey(result.memory.key)).toEqual({
        layer: 'procedural',
        nativeRef: 'my-skill.md',
      });
    });
  });

  describe('createMemory — read-only enforcement (2026-08-30 review fix: the gap that was missing)', () => {
    it('a create targeting an EXISTING corpus-tier semantic key is BLOCKED (403) and the POST NEVER happens — only the tier-check GET', async () => {
      callMemoryProxy.mockResolvedValueOnce({ metadata: { tier: 'corpus' } });

      await expect(
        createMemory({
          userId: 'u',
          key: 'semantic:decisions_v2/shared-doc',
          value: 'overwrite attempt',
          token: 'tok',
        }),
      ).rejects.toThrow(ReadOnlyLayerError);

      // Exactly the tier-check GET happened — no POST reached the BFF.
      expect(callMemoryProxy).toHaveBeenCalledTimes(1);
      expect(callMemoryProxy).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'GET', path: 'semantic/decisions_v2/shared-doc' }),
      );
      expect(callMemoryProxy).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'POST' }));
    });

    it('a create targeting an EXISTING corpus-tier procedural key is BLOCKED (403) and the POST NEVER happens', async () => {
      callMemoryProxy.mockResolvedValueOnce({ metadata: { tier: 'corpus' } });

      await expect(
        createMemory({
          userId: 'u',
          key: 'procedural:shared-skill.md',
          value: 'overwrite attempt',
          token: 'tok',
        }),
      ).rejects.toThrow(ReadOnlyLayerError);

      expect(callMemoryProxy).toHaveBeenCalledTimes(1);
      expect(callMemoryProxy).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'POST' }));
    });

    it('a server-side 403 on the POST itself (the TOCTOU/new-choke case — the local check said private but the write-authorization choke still rejects) propagates unchanged, never swallowed into a 500 or a false success', async () => {
      callMemoryProxy
        .mockResolvedValueOnce({ metadata: { tier: 'private' } }) // tier-check GET passed
        .mockRejectedValueOnce(
          new SovereignMemoryError('forbidden by write-authorization choke', 403),
        );

      await expect(
        createMemory({ userId: 'u', key: 'timezone', value: 'UTC', token: 'tok' }),
      ).rejects.toMatchObject({ status: 403 });

      expect(callMemoryProxy).toHaveBeenCalledTimes(2);
    });
  });

  describe('setMemory / deleteMemory — PUT/DELETE map to the right endpoint, composite-key round trip', () => {
    it('setMemory on a procedural key is refused with 405 after the tier GET; no PUT is forwarded', async () => {
      callMemoryProxy.mockResolvedValueOnce({ metadata: { tier: 'private' } }); // the existing-tier GET

      await expect(
        setMemory({
          userId: 'u',
          key: 'procedural:my-skill.md',
          value: 'new body',
          token: 'tok',
        }),
      ).rejects.toMatchObject({ name: 'ContentUpdateNotSupportedError', status: 405 });

      expect(callMemoryProxy).toHaveBeenCalledTimes(1);
      expect(callMemoryProxy).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'GET', path: 'procedural/my-skill.md' }),
      );
    });

    it('DELETE targets /memory/semantic/{collection}/{document_id}, soft (no ?hard) by default', async () => {
      callMemoryProxy
        .mockResolvedValueOnce({ metadata: { tier: 'private' } })
        .mockResolvedValueOnce({ id: 'row' });

      await deleteMemory({
        userId: 'u',
        key: 'semantic:librechat_personalization/timezone',
        token: 'tok',
      });

      expect(callMemoryProxy).toHaveBeenNthCalledWith(2, {
        method: 'DELETE',
        path: 'semantic/librechat_personalization/timezone',
        token: 'tok',
      });
    });

    it('rejects a malformed composite key with InvalidCompositeKeyError, without any BFF call', async () => {
      await expect(
        setMemory({ userId: 'u', key: 'not-a-composite-key', value: 'x', token: 'tok' }),
      ).rejects.toThrow(InvalidCompositeKeyError);
      expect(callMemoryProxy).not.toHaveBeenCalled();
    });
  });

  describe('read-only enforcement — the falsifiable guard (M3-WU-D2-2 acceptance criterion #2)', () => {
    it('a write to episodic is REJECTED with 403 and NEVER forwarded to the BFF at all', async () => {
      await expect(
        setMemory({ userId: 'u', key: 'episodic:ADR-001.md', value: 'tampered', token: 'tok' }),
      ).rejects.toThrow(ReadOnlyLayerError);
      expect(callMemoryProxy).not.toHaveBeenCalled();
    });

    it('a delete of a conversational session is REJECTED with 403 and NEVER forwarded', async () => {
      await expect(
        deleteMemory({ userId: 'u', key: 'conversational:sess-1', token: 'tok' }),
      ).rejects.toThrow(ReadOnlyLayerError);
      expect(callMemoryProxy).not.toHaveBeenCalled();
    });

    it('a write to an EXISTING corpus-tier semantic item is REJECTED with 403 — the PUT/DELETE call never happens, only the tier-check GET', async () => {
      callMemoryProxy.mockResolvedValueOnce({ metadata: { tier: 'corpus' } });

      await expect(
        setMemory({
          userId: 'u',
          key: 'semantic:decisions_v2/shared-doc',
          value: 'edited',
          token: 'tok',
        }),
      ).rejects.toThrow(ReadOnlyLayerError);

      // Exactly the tier-check GET happened — no PUT.
      expect(callMemoryProxy).toHaveBeenCalledTimes(1);
      expect(callMemoryProxy).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'GET', path: 'semantic/decisions_v2/shared-doc' }),
      );
    });

    it('a write to a PRIVATE-tier semantic item (the common case) is refused with 405 and forwards no PUT', async () => {
      callMemoryProxy.mockResolvedValueOnce({ metadata: { tier: 'private' } });

      await expect(
        setMemory({
          userId: 'u',
          key: 'semantic:librechat_personalization/timezone',
          value: 'CET',
          token: 'tok',
        }),
      ).rejects.toMatchObject({ name: 'ContentUpdateNotSupportedError', status: 405 });

      expect(callMemoryProxy).toHaveBeenCalledTimes(1);
      expect(callMemoryProxy).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'PUT' }));
    });
  });

  describe('setMemoryById / deleteMemoryById — the composite key doubles as the opaque id', () => {
    it('setMemoryById with no explicit key uses `id` as the target and is refused with 405', async () => {
      callMemoryProxy.mockResolvedValueOnce({ metadata: { tier: 'private' } });
      await expect(
        setMemoryById({
          userId: 'u',
          id: 'semantic:librechat_personalization/timezone',
          value: 'PST',
          token: 'tok',
        }),
      ).rejects.toMatchObject({ name: 'ContentUpdateNotSupportedError', status: 405 });
      expect(callMemoryProxy).toHaveBeenCalledTimes(1);
      expect(callMemoryProxy).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'GET',
          path: 'semantic/librechat_personalization/timezone',
        }),
      );
    });

    it('deleteMemoryById on a read-only id is rejected with 403, never forwarded', async () => {
      await expect(
        deleteMemoryById({ userId: 'u', id: 'episodic:ADR-001.md', token: 'tok' }),
      ).rejects.toThrow(ReadOnlyLayerError);
      expect(callMemoryProxy).not.toHaveBeenCalled();
    });
  });
});

describe('B3 SOUVENIRS-EDIT-OVERWRITE: the console surface never replaces content it has not shown', () => {
  const fixtures = require('./__fixtures__/fakeBff');
  const { CASES, SKILL, SKILL_BODY, FACT, CHUNK, CHUNK_BODY } = fixtures;
  let bff;

  beforeEach(() => {
    bff = fixtures.createFakeBff(fixtures.seed());
    callMemoryProxy.mockImplementation(bff.handler);
  });
  afterEach(() => {
    callMemoryProxy.mockReset();
    // eslint-disable-next-line jest/no-standalone-expect -- S3: no PUT is ever observed, asserted after every test
    expect(bff.forwarded('PUT')).toEqual([]);
  });

  describe('RED-1 round trip: list, open Edit, press Save', () => {
    it.each(CASES)('setMemory keeps the stored content of %s', async (_label, layer, ref, body) => {
      const memories = await getAllUserMemories({ userId: 'u1', token: 't' });
      const entry = memories.find((memory) => memory.key === `${layer}:${ref}`);
      expect(entry).toBeDefined();
      // MemoryEditDialog prefills with memory.value and submits value.trim()
      await setMemory({
        userId: 'u1',
        key: entry.key,
        value: entry.value.trim(),
        token: 't',
      }).catch(() => undefined);
      expect(bff.contentOf(layer, ref)).toBe(body);
    });

    it.each(CASES)(
      'setMemoryById keeps the stored content of %s',
      async (_label, layer, ref, body) => {
        const memories = await getAllUserMemories({ userId: 'u1', token: 't' });
        const entry = memories.find((memory) => memory.key === `${layer}:${ref}`);
        await setMemoryById({
          userId: 'u1',
          id: entry._id,
          value: entry.value.trim(),
          token: 't',
        }).catch(() => undefined);
        expect(bff.contentOf(layer, ref)).toBe(body);
      },
    );
  });

  describe('G1 an update is refused explicitly and no PUT is ever forwarded', () => {
    it.each(CASES)(
      'setMemory on %s answers 405 ContentUpdateNotSupportedError',
      async (_label, layer, ref) => {
        await expect(
          setMemory({ userId: 'u1', key: `${layer}:${ref}`, value: 'anything', token: 't' }),
        ).rejects.toMatchObject({ name: 'ContentUpdateNotSupportedError', status: 405 });
        expect(bff.forwarded('PUT')).toEqual([]);
      },
    );

    it('the message names the key, says "not supported" and that nothing was changed', async () => {
      const error = await setMemory({
        userId: 'u1',
        key: `procedural:${SKILL}`,
        value: 'anything',
        token: 't',
      }).catch((caught) => caught);
      expect(error.message).toContain(`procedural:${SKILL}`);
      expect(error.message).toMatch(/not supported/i);
      expect(error.message).toMatch(/nothing was changed/i);
    });

    it('a key that does not exist yet is refused the same way (no upsert through update)', async () => {
      await expect(
        setMemory({ userId: 'u1', key: 'procedural:SKILL-new.md', value: 'anything', token: 't' }),
      ).rejects.toMatchObject({ name: 'ContentUpdateNotSupportedError', status: 405 });
      expect(bff.has('procedural', 'SKILL-new.md')).toBe(false);
      expect(bff.forwarded('PUT')).toEqual([]);
    });
  });

  describe('G2 a create never replaces an existing item outside the personalization pool', () => {
    it.each([
      ['an existing private skill', 'procedural', SKILL, SKILL_BODY],
      ['an existing private chunk of an indexed document', 'semantic', CHUNK, CHUNK_BODY],
    ])(
      'createMemory over %s answers 409 and keeps the content',
      async (_label, layer, ref, body) => {
        await expect(
          createMemory({ userId: 'u1', key: `${layer}:${ref}`, value: 'one line', token: 't' }),
        ).rejects.toMatchObject({ name: 'ExistingContentConflictError', status: 409 });
        expect(bff.contentOf(layer, ref)).toBe(body);
        expect(bff.forwarded('POST')).toEqual([]);
      },
    );

    it('CONTROL a new procedural key is still created', async () => {
      await createMemory({
        userId: 'u1',
        key: 'procedural:SKILL-new.md',
        value: '# New',
        token: 't',
      });
      expect(bff.contentOf('procedural', 'SKILL-new.md')).toBe('# New');
    });

    it('CONTROL an existing personalization fact is still upserted by create (D2-2 contract kept)', async () => {
      await createMemory({ userId: 'u1', key: 'timezone', value: 'Europe/Paris', token: 't' });
      expect(bff.contentOf('semantic', FACT)).toBe('Europe/Paris');
    });
  });

  describe('A1 gate r1 additions: slash ids (B1), existence errors (S1), pool boundary (S2), exact messages', () => {
    const { SLASH, SLASH_BODY, LOOKALIKES, LOOKALIKE_BODY } = fixtures;

    it('CONTROL the fake mirrors the server route: a stored semantic id that contains "/" answers 404 on the per-item GET', async () => {
      expect(bff.has('semantic', SLASH)).toBe(true);
      await expect(bff.handler({ method: 'GET', path: `semantic/${SLASH}` })).rejects.toMatchObject(
        {
          status: 404,
        },
      );
    });

    it('RED-5 a create over a semantic id that contains "/" outside the pool keeps the stored content', async () => {
      await createMemory({
        userId: 'u1',
        key: `semantic:${SLASH}`,
        value: 'one line',
        token: 't',
      }).catch(() => undefined);
      expect(bff.contentOf('semantic', SLASH)).toBe(SLASH_BODY);
    });

    it.each([
      ['an existing', SLASH],
      ['a new', 'decisions/new/id'],
    ])(
      'G3 %s slash id outside the pool answers 409 before anything is forwarded',
      async (_label, ref) => {
        await expect(
          createMemory({ userId: 'u1', key: `semantic:${ref}`, value: 'one line', token: 't' }),
        ).rejects.toMatchObject({ name: 'ExistingContentConflictError', status: 409 });
        expect(bff.calls).toEqual([]);
      },
    );

    it('CONTROL a slash id inside the personalization pool is still upserted', async () => {
      await createMemory({ userId: 'u1', key: 'timezone/eu', value: 'Europe/Zurich', token: 't' });
      expect(bff.contentOf('semantic', 'librechat_personalization/timezone/eu')).toBe(
        'Europe/Zurich',
      );
    });

    it.each(LOOKALIKES)(
      'G2 an existing item in the look-alike collection %s answers 409 (the pool test is exact equality)',
      async (ref) => {
        await expect(
          createMemory({ userId: 'u1', key: `semantic:${ref}`, value: 'one line', token: 't' }),
        ).rejects.toMatchObject({ name: 'ExistingContentConflictError', status: 409 });
        expect(bff.contentOf('semantic', ref)).toBe(LOOKALIKE_BODY);
        expect(bff.forwarded('POST')).toEqual([]);
      },
    );

    it.each([
      ['a new skill', 'procedural:SKILL-new.md', 'procedural/SKILL-new.md'],
      ['an existing skill', `procedural:${SKILL}`, `procedural/${SKILL}`],
      ['a new note outside the pool', 'semantic:decisions/new-note', 'semantic/decisions/new-note'],
    ])(
      'CONTROL fail closed: when the existence GET of %s answers 503, create rejects with 503 and forwards no POST',
      async (_label, key, path) => {
        bff.failGet(path, 503);
        await expect(
          createMemory({ userId: 'u1', key, value: 'one line', token: 't' }),
        ).rejects.toMatchObject({
          status: 503,
        });
        expect(bff.forwarded('POST')).toEqual([]);
      },
    );

    it('EXACT the update refusal message', async () => {
      const key = `procedural:${SKILL}`;
      const error = await setMemory({ userId: 'u1', key, value: 'x', token: 't' }).catch(
        (caught) => caught,
      );
      expect(error.message).toBe(
        `Editing '${key}' is not supported in the console yet: the panel shows titles, not content, so saving would replace the content. Nothing was changed.`,
      );
    });

    it('EXACT the create-over-existing refusal message', async () => {
      const key = `procedural:${SKILL}`;
      const error = await createMemory({ userId: 'u1', key, value: 'x', token: 't' }).catch(
        (caught) => caught,
      );
      expect(error.message).toBe(
        `'${key}' already exists. Replacing existing content is not supported in the console yet. Nothing was changed.`,
      );
    });

    it('EXACT the slash-id refusal message', async () => {
      const key = `semantic:${SLASH}`;
      const error = await createMemory({ userId: 'u1', key, value: 'x', token: 't' }).catch(
        (caught) => caught,
      );
      expect(error.message).toBe(
        `'${key}' cannot be checked for existing content because its id contains '/', so it is treated as existing. Replacing existing content is not supported in the console yet. Nothing was changed.`,
      );
    });
  });
});
