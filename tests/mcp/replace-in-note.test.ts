import { describe, it, expect, vi } from 'vitest';
import type { JoplinDataClient } from '../../src/data-client.js';
import type { SyncManager } from '../../src/sync-manager.js';
import type { Note } from '../../src/api-types.js';
import { replaceInNote, type ToolContext } from '../../src/mcp/tools.js';

const createMockClient = () =>
  ({
    getNote: vi.fn(),
    updateNote: vi.fn(),
  }) as unknown as JoplinDataClient & {
    getNote: ReturnType<typeof vi.fn>;
    updateNote: ReturnType<typeof vi.fn>;
  };

const createMockSyncManager = () =>
  ({
    triggerSync: vi.fn(),
    getSyncStatus: vi.fn(),
    getLastSyncTime: vi.fn(),
  }) as unknown as SyncManager & { triggerSync: ReturnType<typeof vi.fn> };

const createMockLogger = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

const noteWith = (body: string, updated_time: number) =>
  ({ id: 'note1', body, updated_time }) as Note;

interface TestContext {
  client: ReturnType<typeof createMockClient>;
  syncManager: ReturnType<typeof createMockSyncManager>;
  logger: ReturnType<typeof createMockLogger>;
  ctx: ToolContext;
}

function createContext(): TestContext {
  const client = createMockClient();
  const syncManager = createMockSyncManager();
  const logger = createMockLogger();
  return { client, syncManager, logger, ctx: { client, syncManager, logger } as ToolContext };
}

function mockReads(
  context: TestContext,
  original: { body: string; updated_time: number },
  stored: { body?: string; updated_time: number },
) {
  context.client.getNote
    .mockResolvedValueOnce(noteWith(original.body, original.updated_time))
    .mockResolvedValueOnce({
      id: 'note1',
      ...(stored.body !== undefined ? { body: stored.body } : {}),
      updated_time: stored.updated_time,
    } as Note);
}

describe('replaceInNote', () => {
  it('replaces a single occurrence and returns the changed lines', async () => {
    const context = createContext();
    const body = 'line one\nline two\nline three';
    const expected = 'line one\nLINE 2\nline three';
    mockReads(context, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    context.client.updateNote.mockResolvedValue({});

    const result = await replaceInNote(
      { note_id: 'note1', old_text: 'line two', new_text: 'LINE 2' },
      context.ctx,
    );

    expect(context.client.getNote).toHaveBeenNthCalledWith(1, 'note1', [
      'id',
      'body',
      'updated_time',
    ]);
    expect(context.client.updateNote).toHaveBeenCalledWith('note1', { body: expected });
    expect(context.client.getNote).toHaveBeenNthCalledWith(2, 'note1', [
      'id',
      'body',
      'updated_time',
    ]);
    expect(result).toEqual({
      success: true,
      updated_time: 3000,
      line_start: 2,
      line_end: 2,
      length_before: body.length,
      length_after: expected.length,
      changed_lines: [{ line: 2, text: 'LINE 2' }],
      affected_lines: [2],
      affected_lines_total: 1,
      changed_lines_truncated: false,
    });
    expect(context.syncManager.triggerSync).toHaveBeenCalledWith('replace_in_note');
    expect(context.syncManager.triggerSync).toHaveBeenCalledOnce();
  });

  it('handles multi-line replacement text', async () => {
    const context = createContext();
    const body = 'a\nb\nc\n';
    const expected = 'a\nx\ny\nc\n';
    mockReads(context, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    context.client.updateNote.mockResolvedValue({});

    const result = await replaceInNote(
      { note_id: 'note1', old_text: 'b', new_text: 'x\ny' },
      context.ctx,
    );

    expect(context.client.updateNote).toHaveBeenCalledWith('note1', { body: expected });
    expect(result.line_start).toBe(2);
    expect(result.line_end).toBe(3);
    expect(result.changed_lines).toEqual([
      { line: 2, text: 'x' },
      { line: 3, text: 'y' },
    ]);
  });

  it('deletes text with an empty new_text and collapses line bounds', async () => {
    const context = createContext();
    const body = 'a\nb\nc';
    const expected = 'a\nc';
    mockReads(context, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    context.client.updateNote.mockResolvedValue({});

    const result = await replaceInNote(
      { note_id: 'note1', old_text: 'b\n', new_text: '' },
      context.ctx,
    );

    expect(context.client.updateNote).toHaveBeenCalledWith('note1', { body: expected });
    expect(result.line_start).toBe(2);
    expect(result.line_end).toBe(2);
    expect(result.changed_lines).toEqual([]);
  });

  it('reports the deletion-point line for a partial mid-line deletion', async () => {
    const context = createContext();
    const body = 'hello world\nsecond line';
    const expected = 'hello \nsecond line';
    mockReads(context, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    context.client.updateNote.mockResolvedValue({});

    const result = await replaceInNote(
      { note_id: 'note1', old_text: 'world', new_text: '' },
      context.ctx,
    );

    expect(context.client.updateNote).toHaveBeenCalledWith('note1', { body: expected });
    expect(result.line_start).toBe(1);
    expect(result.line_end).toBe(1);
    expect(result.changed_lines).toEqual([{ line: 1, text: 'hello ' }]);
  });

  it('reports an emptied line when a content-only deletion leaves an empty line', async () => {
    const context = createContext();
    const body = 'a\nb\nc';
    const expected = 'a\n\nc';
    mockReads(context, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    context.client.updateNote.mockResolvedValue({});

    const result = await replaceInNote(
      { note_id: 'note1', old_text: 'b', new_text: '' },
      context.ctx,
    );

    expect(context.client.updateNote).toHaveBeenCalledWith('note1', { body: expected });
    expect(result.line_start).toBe(2);
    expect(result.line_end).toBe(2);
    expect(result.changed_lines).toEqual([{ line: 2, text: '' }]);
  });

  it('reports the merged line when a deletion removes the only newline', async () => {
    const context = createContext();
    const body = 'ab\ncd';
    const expected = 'abcd';
    mockReads(context, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    context.client.updateNote.mockResolvedValue({});

    const result = await replaceInNote(
      { note_id: 'note1', old_text: '\n', new_text: '' },
      context.ctx,
    );

    expect(context.client.updateNote).toHaveBeenCalledWith('note1', { body: expected });
    expect(result.line_start).toBe(1);
    expect(result.line_end).toBe(1);
    expect(result.changed_lines).toEqual([{ line: 1, text: 'abcd' }]);
  });

  it('rejects when old_text is absent without writing', async () => {
    const context = createContext();
    context.client.getNote.mockResolvedValue(noteWith('hello world', 2000));

    await expect(
      replaceInNote({ note_id: 'note1', old_text: 'missing', new_text: 'x' }, context.ctx),
    ).rejects.toThrow('old_text not found in note body');
    expect(context.client.updateNote).not.toHaveBeenCalled();
    expect(context.syncManager.triggerSync).not.toHaveBeenCalled();
  });

  it('rejects when old_text occurs more than once and replace_all is not set', async () => {
    const context = createContext();
    context.client.getNote.mockResolvedValue(noteWith('x foo y foo z', 2000));

    await expect(
      replaceInNote({ note_id: 'note1', old_text: 'foo', new_text: 'bar' }, context.ctx),
    ).rejects.toThrow(
      'old_text occurs 2 times in note body; add surrounding context or set replace_all: true',
    );
    expect(context.client.updateNote).not.toHaveBeenCalled();
  });

  it('replaces every occurrence when replace_all is true', async () => {
    const context = createContext();
    const body = 'foo one foo two foo';
    const expected = 'bar one bar two bar';
    mockReads(context, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    context.client.updateNote.mockResolvedValue({});

    const result = await replaceInNote(
      { note_id: 'note1', old_text: 'foo', new_text: 'bar', replace_all: true },
      context.ctx,
    );

    expect(context.client.updateNote).toHaveBeenCalledWith('note1', { body: expected });
    expect(result.changed_lines).toEqual([{ line: 1, text: expected }]);
    expect(result.line_start).toBe(1);
    expect(result.line_end).toBe(1);
  });

  it('rejects a no-op where old_text equals new_text without writing', async () => {
    const context = createContext();
    context.client.getNote.mockResolvedValue(noteWith('abc', 2000));

    await expect(
      replaceInNote({ note_id: 'note1', old_text: 'abc', new_text: 'abc' }, context.ctx),
    ).rejects.toThrow('old_text equals new_text');
    expect(context.client.updateNote).not.toHaveBeenCalled();
  });

  it('applies batch replacements simultaneously against the original body', async () => {
    const context = createContext();
    const body = 'one\ntwo\nthree\nfour';
    const expected = 'ONE\ntwo\nthree\nFOUR';
    mockReads(context, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    context.client.updateNote.mockResolvedValue({});

    const result = await replaceInNote(
      {
        note_id: 'note1',
        replacements: [
          { old_text: 'one', new_text: 'ONE' },
          { old_text: 'four', new_text: 'FOUR' },
        ],
      },
      context.ctx,
    );

    expect(context.client.updateNote).toHaveBeenCalledWith('note1', { body: expected });
    expect(result.line_start).toBe(1);
    expect(result.line_end).toBe(4);
    expect(result.changed_lines).toEqual([
      { line: 1, text: 'ONE' },
      { line: 4, text: 'FOUR' },
    ]);
  });

  it('batch reports both the deletion-point line and the replacement line', async () => {
    const context = createContext();
    const body = 'hello world\nsecond line\nthird line';
    const expected = 'hello \nsecond line\nTHIRD line';
    mockReads(context, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    context.client.updateNote.mockResolvedValue({});

    const result = await replaceInNote(
      {
        note_id: 'note1',
        replacements: [
          { old_text: 'world', new_text: '' },
          { old_text: 'third', new_text: 'THIRD' },
        ],
      },
      context.ctx,
    );

    expect(context.client.updateNote).toHaveBeenCalledWith('note1', { body: expected });
    expect(result.line_start).toBe(1);
    expect(result.line_end).toBe(3);
    expect(result.changed_lines).toEqual([
      { line: 1, text: 'hello ' },
      { line: 3, text: 'THIRD line' },
    ]);
  });

  it('batch mode rejects not-found, multiple occurrences, and overlapping matches', async () => {
    const missingContext = createContext();
    missingContext.client.getNote.mockResolvedValue(noteWith('abc', 2000));
    await expect(
      replaceInNote(
        {
          note_id: 'note1',
          replacements: [
            { old_text: 'a', new_text: 'A' },
            { old_text: 'zzz', new_text: 'Z' },
          ],
        },
        missingContext.ctx,
      ),
    ).rejects.toThrow('replacements[1]: old_text not found in note body');
    expect(missingContext.client.updateNote).not.toHaveBeenCalled();

    const ambiguousContext = createContext();
    ambiguousContext.client.getNote.mockResolvedValue(noteWith('a b a c', 2000));
    await expect(
      replaceInNote(
        { note_id: 'note1', replacements: [{ old_text: 'a', new_text: 'X' }] },
        ambiguousContext.ctx,
      ),
    ).rejects.toThrow('replacements[0]: old_text occurs 2 times in note body');
    expect(ambiguousContext.client.updateNote).not.toHaveBeenCalled();

    const overlapContext = createContext();
    overlapContext.client.getNote.mockResolvedValue(noteWith('abc', 2000));
    await expect(
      replaceInNote(
        {
          note_id: 'note1',
          replacements: [
            { old_text: 'ab', new_text: 'X' },
            { old_text: 'bc', new_text: 'Y' },
          ],
        },
        overlapContext.ctx,
      ),
    ).rejects.toThrow(
      'replacements[0] and replacements[1] overlap in note body; no changes written',
    );
    expect(overlapContext.client.updateNote).not.toHaveBeenCalled();
  });

  it('batch mode rejects a no-op replacement', async () => {
    const context = createContext();
    context.client.getNote.mockResolvedValue(noteWith('abc', 2000));

    await expect(
      replaceInNote(
        { note_id: 'note1', replacements: [{ old_text: 'a', new_text: 'a' }] },
        context.ctx,
      ),
    ).rejects.toThrow('replacements[0]: old_text equals new_text');
    expect(context.client.updateNote).not.toHaveBeenCalled();
  });

  it('rejects invalid mode combinations before reading the note', async () => {
    const context = createContext();

    await expect(
      replaceInNote(
        {
          note_id: 'note1',
          old_text: 'a',
          new_text: 'b',
          replacements: [{ old_text: 'a', new_text: 'b' }],
        },
        context.ctx,
      ),
    ).rejects.toThrow('Provide either old_text/new_text or replacements, not both');

    await expect(replaceInNote({ note_id: 'note1' }, context.ctx)).rejects.toThrow(
      'Provide either old_text/new_text or replacements',
    );

    await expect(replaceInNote({ note_id: 'note1', old_text: 'a' }, context.ctx)).rejects.toThrow(
      'old_text and new_text must both be provided',
    );

    await expect(replaceInNote({ note_id: 'note1', new_text: 'b' }, context.ctx)).rejects.toThrow(
      'old_text and new_text must both be provided',
    );

    await expect(
      replaceInNote(
        {
          note_id: 'note1',
          replacements: [{ old_text: 'a', new_text: 'b' }],
          replace_all: true,
        },
        context.ctx,
      ),
    ).rejects.toThrow('replace_all cannot be used with replacements');

    expect(context.client.getNote).not.toHaveBeenCalled();
  });

  it('aligns LF input to a CRLF body and preserves CRLF', async () => {
    const context = createContext();
    const body = 'line one\r\nline two\r\n';
    const expected = 'LINE ONE\r\nLINE TWO\r\n';
    mockReads(context, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    context.client.updateNote.mockResolvedValue({});

    await replaceInNote(
      { note_id: 'note1', old_text: 'line one\nline two', new_text: 'LINE ONE\nLINE TWO' },
      context.ctx,
    );

    expect(context.client.updateNote).toHaveBeenCalledWith('note1', { body: expected });
  });

  it('enforces expected_updated_time on match and mismatch', async () => {
    const matchContext = createContext();
    const body = 'abc';
    const expected = 'aXc';
    mockReads(matchContext, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    matchContext.client.updateNote.mockResolvedValue({});

    await expect(
      replaceInNote(
        {
          note_id: 'note1',
          old_text: 'b',
          new_text: 'X',
          expected_updated_time: 2000,
        },
        matchContext.ctx,
      ),
    ).resolves.toMatchObject({ updated_time: 3000 });
    expect(matchContext.client.updateNote).toHaveBeenCalledOnce();

    const mismatchContext = createContext();
    mismatchContext.client.getNote.mockResolvedValue(noteWith('abc', 2000));
    await expect(
      replaceInNote(
        {
          note_id: 'note1',
          old_text: 'b',
          new_text: 'X',
          expected_updated_time: 1999,
        },
        mismatchContext.ctx,
      ),
    ).rejects.toThrow(
      'expected_updated_time mismatch: note updated_time is 2000, expected 1999; no changes written',
    );
    expect(mismatchContext.client.updateNote).not.toHaveBeenCalled();
    expect(mismatchContext.syncManager.triggerSync).not.toHaveBeenCalled();
  });

  it('fails when read-back body differs from the expected body and does not sync', async () => {
    const context = createContext();
    mockReads(
      context,
      { body: 'abc', updated_time: 2000 },
      { body: 'aXc-concurrent-change', updated_time: 3000 },
    );
    context.client.updateNote.mockResolvedValue({});

    await expect(
      replaceInNote({ note_id: 'note1', old_text: 'b', new_text: 'X' }, context.ctx),
    ).rejects.toThrow(
      're-read verification failed: stored body does not match expected body; the note may have been modified concurrently',
    );
    expect(context.client.updateNote).toHaveBeenCalledOnce();
    expect(context.syncManager.triggerSync).not.toHaveBeenCalled();
  });

  it('returns only the summary fields when silent is true', async () => {
    const context = createContext();
    const body = 'line one\nline two\nline three';
    const expected = 'line one\nLINE 2\nline three';
    mockReads(context, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    context.client.updateNote.mockResolvedValue({});

    const result = await replaceInNote(
      { note_id: 'note1', old_text: 'line two', new_text: 'LINE 2', silent: true },
      context.ctx,
    );

    expect(result).toEqual({
      success: true,
      updated_time: 3000,
      length_before: body.length,
      length_after: expected.length,
    });
  });

  it('returns context excerpts controlled by max_context_words', async () => {
    const context = createContext();
    const body = 'alpha beta gamma delta epsilon';
    const expected = 'alpha beta GAMMA delta epsilon';
    mockReads(context, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    context.client.updateNote.mockResolvedValue({});

    const result = await replaceInNote(
      {
        note_id: 'note1',
        old_text: 'gamma',
        new_text: 'GAMMA',
        max_context_words: 1,
      },
      context.ctx,
    );

    expect(result).toMatchObject({
      changed_lines: [{ line: 1, text: 'beta GAMMA delta' }],
      affected_lines: [1],
      affected_lines_total: 1,
      changed_lines_truncated: false,
    });
  });

  it('caps changed_lines with max_changed_lines and reports affected_lines', async () => {
    const context = createContext();
    const body = 'old';
    const expected = 'a\nb\nc\nd';
    mockReads(context, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    context.client.updateNote.mockResolvedValue({});

    const result = await replaceInNote(
      {
        note_id: 'note1',
        old_text: 'old',
        new_text: 'a\nb\nc\nd',
        max_changed_lines: 2,
      },
      context.ctx,
    );

    expect(result).toMatchObject({
      line_start: 1,
      line_end: 4,
      changed_lines: [
        { line: 1, text: 'a' },
        { line: 2, text: 'b' },
      ],
      affected_lines: [1, 2, 3, 4],
      affected_lines_total: 4,
      changed_lines_truncated: true,
    });
  });

  it('falls back to ToolContext edit limits and lets per-request values win', async () => {
    const body = 'alpha beta gamma delta epsilon';
    const expected = 'alpha beta GAMMA delta epsilon';

    const ctxContext = createContext();
    ctxContext.ctx.editMaxContextWords = 0;
    ctxContext.ctx.editMaxChangedLines = 0;
    mockReads(ctxContext, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    ctxContext.client.updateNote.mockResolvedValue({});

    const fromContext = await replaceInNote(
      { note_id: 'note1', old_text: 'gamma', new_text: 'GAMMA' },
      ctxContext.ctx,
    );
    expect(fromContext).toMatchObject({
      changed_lines: [],
      affected_lines: [1],
      affected_lines_total: 1,
      changed_lines_truncated: true,
    });

    const overrideContext = createContext();
    overrideContext.ctx.editMaxContextWords = 0;
    overrideContext.ctx.editMaxChangedLines = 0;
    mockReads(
      overrideContext,
      { body, updated_time: 2000 },
      { body: expected, updated_time: 3000 },
    );
    overrideContext.client.updateNote.mockResolvedValue({});

    const overridden = await replaceInNote(
      {
        note_id: 'note1',
        old_text: 'gamma',
        new_text: 'GAMMA',
        max_context_words: 1,
        max_changed_lines: 1,
      },
      overrideContext.ctx,
    );
    expect(overridden).toMatchObject({
      changed_lines: [{ line: 1, text: 'beta GAMMA delta' }],
      changed_lines_truncated: false,
    });
  });

  it('falls back to ToolContext excerpt char cap and lets max_excerpt_chars win per request', async () => {
    const body = 'alpha beta gamma delta epsilon';
    const expected = 'alpha beta GAMMA delta epsilon';

    const ctxContext = createContext();
    ctxContext.ctx.editMaxExcerptChars = 1;
    mockReads(ctxContext, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    ctxContext.client.updateNote.mockResolvedValue({});

    const fromContext = await replaceInNote(
      { note_id: 'note1', old_text: 'gamma', new_text: 'GAMMA' },
      ctxContext.ctx,
    );
    // Cap 1 centred on the replacement (GAMMA at offset 10) yields a single character.
    expect(fromContext).toMatchObject({
      changed_lines: [{ line: 1, text: 'G' }],
    });

    const overrideContext = createContext();
    overrideContext.ctx.editMaxExcerptChars = 1;
    mockReads(overrideContext, { body, updated_time: 2000 }, { body: expected, updated_time: 3000 });
    overrideContext.client.updateNote.mockResolvedValue({});

    const overridden = await replaceInNote(
      {
        note_id: 'note1',
        old_text: 'gamma',
        new_text: 'GAMMA',
        max_excerpt_chars: 100,
      },
      overrideContext.ctx,
    );
    expect(overridden).toMatchObject({
      changed_lines: [{ line: 1, text: 'alpha beta GAMMA delta epsilon' }],
    });
  });

  it('propagates client errors from the initial read', async () => {
    const context = createContext();
    context.client.getNote.mockRejectedValue(new Error('Get failed'));

    await expect(
      replaceInNote({ note_id: 'note1', old_text: 'a', new_text: 'b' }, context.ctx),
    ).rejects.toThrow('Get failed');
    expect(context.client.updateNote).not.toHaveBeenCalled();
  });
});
