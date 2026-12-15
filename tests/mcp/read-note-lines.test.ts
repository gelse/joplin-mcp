import { describe, it, expect, vi } from 'vitest';
import type { JoplinDataClient } from '../../src/data-client.js';
import type { SyncManager } from '../../src/sync-manager.js';
import type { Note } from '../../src/api-types.js';
import { readNoteLines, type ToolContext } from '../../src/mcp/tools.js';

const createMockClient = () =>
  ({
    getNote: vi.fn(),
  }) as unknown as JoplinDataClient & { getNote: ReturnType<typeof vi.fn> };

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

function mockNote(context: TestContext, body: string | undefined, updated_time = 2000) {
  context.client.getNote.mockResolvedValue({
    id: 'note1',
    ...(body !== undefined ? { body } : {}),
    updated_time,
  } as Note);
}

describe('readNoteLines', () => {
  it('returns all lines by default with documented structure', async () => {
    const context = createContext();
    mockNote(context, 'a\nb\nc\n', 2500);

    const result = await readNoteLines({ note_id: 'note1' }, context.ctx);

    expect(context.client.getNote).toHaveBeenCalledWith('note1', ['id', 'body', 'updated_time']);
    expect(result).toEqual({
      updated_time: 2500,
      total_lines: 3,
      blocks: [
        {
          lines: [
            { line: 1, text: 'a' },
            { line: 2, text: 'b' },
            { line: 3, text: 'c' },
          ],
        },
      ],
    });
    expect(context.syncManager.triggerSync).not.toHaveBeenCalled();
  });

  it('returns zero lines for an empty or missing body', async () => {
    const emptyContext = createContext();
    mockNote(emptyContext, '');
    await expect(readNoteLines({ note_id: 'note1' }, emptyContext.ctx)).resolves.toEqual({
      updated_time: 2000,
      total_lines: 0,
      blocks: [],
    });

    const missingContext = createContext();
    mockNote(missingContext, undefined);
    await expect(readNoteLines({ note_id: 'note1' }, missingContext.ctx)).resolves.toEqual({
      updated_time: 2000,
      total_lines: 0,
      blocks: [],
    });
  });

  it('strips CR from CRLF lines and uses the POSIX line model', async () => {
    const context = createContext();
    mockNote(context, 'a\r\nb\r\n');

    const result = await readNoteLines({ note_id: 'note1' }, context.ctx);

    expect(result.total_lines).toBe(2);
    expect(result.blocks).toEqual([
      {
        lines: [
          { line: 1, text: 'a' },
          { line: 2, text: 'b' },
        ],
      },
    ]);
  });

  it('returns a requested inclusive line range', async () => {
    const context = createContext();
    mockNote(context, 'a\nb\nc\nd\ne');

    const result = await readNoteLines(
      { note_id: 'note1', start_line: 2, end_line: 4 },
      context.ctx,
    );

    expect(result).toEqual({
      updated_time: 2000,
      total_lines: 5,
      blocks: [
        {
          lines: [
            { line: 2, text: 'b' },
            { line: 3, text: 'c' },
            { line: 4, text: 'd' },
          ],
        },
      ],
    });
  });

  it('defaults end_line to total_lines and clamps end_line beyond the note', async () => {
    const context = createContext();
    mockNote(context, 'a\nb\nc');

    const fromStart = await readNoteLines({ note_id: 'note1', start_line: 2 }, context.ctx);
    expect(fromStart.blocks).toEqual([
      {
        lines: [
          { line: 2, text: 'b' },
          { line: 3, text: 'c' },
        ],
      },
    ]);

    const clamped = await readNoteLines(
      { note_id: 'note1', start_line: 2, end_line: 99 },
      context.ctx,
    );
    expect(clamped.blocks).toEqual([
      {
        lines: [
          { line: 2, text: 'b' },
          { line: 3, text: 'c' },
        ],
      },
    ]);
  });

  it('returns empty blocks when start_line is beyond the note', async () => {
    const context = createContext();
    mockNote(context, 'a\nb\nc');

    const result = await readNoteLines({ note_id: 'note1', start_line: 10 }, context.ctx);

    expect(result).toEqual({ updated_time: 2000, total_lines: 3, blocks: [] });
    expect(result.next_start_line).toBeUndefined();
  });

  it('rejects end_line < start_line without reading the note', async () => {
    const context = createContext();

    await expect(
      readNoteLines({ note_id: 'note1', start_line: 5, end_line: 3 }, context.ctx),
    ).rejects.toThrow('end_line must be greater than or equal to start_line');
    expect(context.client.getNote).not.toHaveBeenCalled();
  });

  it('truncates range output at the max_chars line budget and reports next_start_line', async () => {
    const context = createContext();
    mockNote(context, 'aaaa\nbbbb\ncccc');

    const truncated = await readNoteLines({ note_id: 'note1', max_chars: 10 }, context.ctx);
    expect(truncated.blocks).toEqual([
      {
        lines: [
          { line: 1, text: 'aaaa' },
          { line: 2, text: 'bbbb' },
        ],
      },
    ]);
    expect(truncated.next_start_line).toBe(3);

    const continuation = await readNoteLines(
      { note_id: 'note1', start_line: 3, max_chars: 10 },
      context.ctx,
    );
    expect(continuation.blocks).toEqual([{ lines: [{ line: 3, text: 'cccc' }] }]);
    expect(continuation.next_start_line).toBeUndefined();
  });

  it('stops exactly at max_chars without reporting truncation when all lines fit', async () => {
    const context = createContext();
    mockNote(context, 'aaaa\nbbbb');

    const result = await readNoteLines({ note_id: 'note1', max_chars: 10 }, context.ctx);

    expect(result.blocks).toHaveLength(1);
    expect(result.blocks[0].lines).toHaveLength(2);
    expect('next_start_line' in result).toBe(false);
  });

  it('soft-caps by emitting the first oversized line alone so callers make progress', async () => {
    const context = createContext();
    const longLine = 'a'.repeat(50);
    mockNote(context, `${longLine}\nb`);

    const withNext = await readNoteLines({ note_id: 'note1', max_chars: 5 }, context.ctx);
    expect(withNext.blocks).toEqual([{ lines: [{ line: 1, text: longLine }] }]);
    expect(withNext.next_start_line).toBe(2);

    const singleContext = createContext();
    mockNote(singleContext, longLine);
    const withoutNext = await readNoteLines({ note_id: 'note1', max_chars: 5 }, singleContext.ctx);
    expect(withoutNext.blocks).toEqual([{ lines: [{ line: 1, text: longLine }] }]);
    expect(withoutNext.next_start_line).toBeUndefined();
  });

  it('defaults max_chars to 3000', async () => {
    const context = createContext();
    const line = 'a'.repeat(2999);
    mockNote(context, `${line}\nb`);

    const result = await readNoteLines({ note_id: 'note1' }, context.ctx);

    expect(result.blocks).toEqual([{ lines: [{ line: 1, text: line }] }]);
    expect(result.next_start_line).toBe(2);
  });

  it('finds pattern matches as separate blocks when non-adjacent', async () => {
    const context = createContext();
    mockNote(context, 'alpha\nbeta\nalpha again\ngamma\ndelta');

    const result = await readNoteLines({ note_id: 'note1', pattern: 'alpha' }, context.ctx);

    expect(result).toEqual({
      updated_time: 2000,
      total_lines: 5,
      blocks: [
        { lines: [{ line: 1, text: 'alpha' }] },
        { lines: [{ line: 3, text: 'alpha again' }] },
      ],
    });
  });

  it('matches pattern case-sensitively by default and ignores case when requested', async () => {
    const context = createContext();
    mockNote(context, 'Foo\nfoo');

    const sensitive = await readNoteLines({ note_id: 'note1', pattern: 'foo' }, context.ctx);
    expect(sensitive.blocks).toEqual([{ lines: [{ line: 2, text: 'foo' }] }]);

    const insensitive = await readNoteLines(
      { note_id: 'note1', pattern: 'FOO', ignore_case: true },
      context.ctx,
    );
    expect(insensitive.blocks).toEqual([
      {
        lines: [
          { line: 1, text: 'Foo' },
          { line: 2, text: 'foo' },
        ],
      },
    ]);
  });

  it('adds around context clipped to note bounds', async () => {
    const context = createContext();
    mockNote(context, 'one\ntwo\nthree\nfour\nfive');

    const middle = await readNoteLines(
      { note_id: 'note1', pattern: 'three', around: 1 },
      context.ctx,
    );
    expect(middle.blocks).toEqual([
      {
        lines: [
          { line: 2, text: 'two' },
          { line: 3, text: 'three' },
          { line: 4, text: 'four' },
        ],
      },
    ]);

    const edge = await readNoteLines({ note_id: 'note1', pattern: 'one', around: 2 }, context.ctx);
    expect(edge.blocks).toEqual([
      {
        lines: [
          { line: 1, text: 'one' },
          { line: 2, text: 'two' },
          { line: 3, text: 'three' },
        ],
      },
    ]);
  });

  it('merges overlapping and adjacent pattern intervals into one block', async () => {
    const context = createContext();
    mockNote(context, '0\nx\n2\nx\n4\nx\n6\ny\nz');

    const overlapping = await readNoteLines(
      { note_id: 'note1', pattern: 'x', around: 1 },
      context.ctx,
    );
    expect(overlapping.blocks).toEqual([
      {
        lines: [
          { line: 1, text: '0' },
          { line: 2, text: 'x' },
          { line: 3, text: '2' },
          { line: 4, text: 'x' },
          { line: 5, text: '4' },
          { line: 6, text: 'x' },
          { line: 7, text: '6' },
        ],
      },
    ]);

    const adjacentContext = createContext();
    mockNote(adjacentContext, 'a\nmatch\nmatch\nb');
    const adjacent = await readNoteLines(
      { note_id: 'note1', pattern: 'match' },
      adjacentContext.ctx,
    );
    expect(adjacent.blocks).toEqual([
      {
        lines: [
          { line: 2, text: 'match' },
          { line: 3, text: 'match' },
        ],
      },
    ]);
  });

  it('returns empty blocks when the pattern has no matches', async () => {
    const context = createContext();
    mockNote(context, 'alpha\nbeta');

    await expect(readNoteLines({ note_id: 'note1', pattern: 'zzz' }, context.ctx)).resolves.toEqual(
      { updated_time: 2000, total_lines: 2, blocks: [] },
    );
  });

  it('matches pattern per line only and never across lines', async () => {
    const context = createContext();
    mockNote(context, 'foo\nbar');

    const result = await readNoteLines({ note_id: 'note1', pattern: 'foo\nbar' }, context.ctx);

    expect(result.blocks).toEqual([]);
  });

  it('restricts pattern matches to start_line/end_line with absolute line numbers and clipped context', async () => {
    const context = createContext();
    mockNote(context, 'match 1\nother\nmatch 2\nmatch 3\nother2');

    const result = await readNoteLines(
      {
        note_id: 'note1',
        start_line: 2,
        end_line: 4,
        pattern: 'match',
        around: 1,
      },
      context.ctx,
    );

    expect(result).toEqual({
      updated_time: 2000,
      total_lines: 5,
      blocks: [
        {
          lines: [
            { line: 2, text: 'other' },
            { line: 3, text: 'match 2' },
            { line: 4, text: 'match 3' },
          ],
        },
      ],
    });
  });

  it('truncates pattern blocks across block boundaries with next_start_line', async () => {
    const context = createContext();
    mockNote(context, 'hit\nnope\nhit\nnope\nhit');

    const result = await readNoteLines(
      { note_id: 'note1', pattern: 'hit', max_chars: 4 },
      context.ctx,
    );

    expect(result.blocks).toEqual([{ lines: [{ line: 1, text: 'hit' }] }]);
    expect(result.next_start_line).toBe(3);
  });

  it('soft-caps a single oversized pattern line', async () => {
    const context = createContext();
    const longMatch = `hit ${'a'.repeat(50)}`;
    mockNote(context, `${longMatch}\nother\nhit again`);

    const result = await readNoteLines(
      { note_id: 'note1', pattern: 'hit', max_chars: 5 },
      context.ctx,
    );

    expect(result.blocks).toEqual([{ lines: [{ line: 1, text: longMatch }] }]);
    expect(result.next_start_line).toBe(3);
  });

  it('returns the trailing around context when resuming a max_chars-truncated pattern read', async () => {
    const context = createContext();
    mockNote(context, Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\n'));

    // The single match is line 5, so its around block is lines 3-7; the 21-char
    // budget stops after line 5 and documents line 6 as the resume point.
    const first = await readNoteLines(
      { note_id: 'note1', pattern: 'line 5', around: 2, max_chars: 21 },
      context.ctx,
    );
    expect(first.blocks).toEqual([
      {
        lines: [
          { line: 3, text: 'line 3' },
          { line: 4, text: 'line 4' },
          { line: 5, text: 'line 5' },
        ],
      },
    ]);
    expect(first.next_start_line).toBe(6);

    const collected = first.blocks.flatMap((block) => block.lines.map((entry) => entry.line));
    let startLine = first.next_start_line;
    let iterations = 0;
    while (startLine !== undefined) {
      iterations += 1;
      expect(iterations, 'resume loop exceeded 10 iterations without reaching the end').toBeLessThanOrEqual(
        10,
      );
      const resumed = await readNoteLines(
        { note_id: 'note1', pattern: 'line 5', around: 2, max_chars: 21, start_line: startLine },
        context.ctx,
      );
      collected.push(...resumed.blocks.flatMap((block) => block.lines.map((entry) => entry.line)));
      startLine = resumed.next_start_line;
    }

    // Documented resume contract: every line of the match's around block (3-7)
    // must be returned exactly once across the whole loop.
    expect([...collected].sort((a, b) => a - b)).toEqual([3, 4, 5, 6, 7]);
  });

  it('propagates client errors', async () => {
    const context = createContext();
    context.client.getNote.mockRejectedValue(new Error('Get failed'));

    await expect(readNoteLines({ note_id: 'note1' }, context.ctx)).rejects.toThrow('Get failed');
  });
});
