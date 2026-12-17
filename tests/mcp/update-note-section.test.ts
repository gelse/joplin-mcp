import { describe, it, expect, vi } from 'vitest';
import type { JoplinDataClient } from '../../src/data-client.js';
import type { SyncManager } from '../../src/sync-manager.js';
import type { Note } from '../../src/api-types.js';
import { updateNoteSection, type ToolContext } from '../../src/mcp/tools.js';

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

const NESTED_BODY = [
  'Preamble line one.',
  'Preamble line two.',
  '# The first chapter',
  'old own content',
  '## First sub-chapter',
  'sub body',
  '### Deep',
  'deep body',
  '# End of document',
  'end body',
].join('\n');

function expectWrite(
  context: TestContext,
  originalBody: string,
  expectedBody: string,
  section: string,
  content: string,
) {
  mockReads(
    context,
    { body: originalBody, updated_time: 2000 },
    { body: expectedBody, updated_time: 3000 },
  );
  context.client.updateNote.mockResolvedValue({});
  return updateNoteSection({ note_id: 'note1', section, content }, context.ctx).then((result) => {
    expect(context.client.getNote).toHaveBeenNthCalledWith(1, 'note1', [
      'id',
      'body',
      'updated_time',
    ]);
    expect(context.client.updateNote).toHaveBeenCalledWith('note1', { body: expectedBody });
    expect(context.client.getNote).toHaveBeenNthCalledWith(2, 'note1', [
      'id',
      'body',
      'updated_time',
    ]);
    expect(context.syncManager.triggerSync).toHaveBeenCalledWith('update_note_section');
    expect(context.syncManager.triggerSync).toHaveBeenCalledOnce();
    return result;
  });
}

describe('updateNoteSection', () => {
  it('replaces only a heading own content with a trailing .0 path, keeping heading and descendants', async () => {
    const context = createContext();
    const expected = NESTED_BODY.replace('old own content', 'replaced own content');

    const result = await expectWrite(context, NESTED_BODY, expected, '1.0', 'replaced own content');

    expect(result).toEqual({
      success: true,
      updated_time: 3000,
      line_start: 4,
      line_end: 4,
      length_before: NESTED_BODY.length,
      length_after: expected.length,
    });
  });

  it('replaces a whole section including all descendants', async () => {
    const context = createContext();
    const expected = [
      'Preamble line one.',
      'Preamble line two.',
      'Replacement chapter',
      '# End of document',
      'end body',
    ].join('\n');

    const result = await expectWrite(context, NESTED_BODY, expected, '1', 'Replacement chapter');

    expect(result.line_start).toBe(3);
    expect(result.line_end).toBe(3);
  });

  it('replaces the preamble with path "0"', async () => {
    const context = createContext();
    const expected = ['New preamble', '# The first chapter', 'old own content'].join('\n');
    const body = ['Old preamble', 'Second old line', '# The first chapter', 'old own content'].join(
      '\n',
    );

    const result = await expectWrite(context, body, expected, '0', 'New preamble');

    expect(result.line_start).toBe(1);
    expect(result.line_end).toBe(1);
  });

  it('replaces nested own content addressed by a multi-component .0 path', async () => {
    const context = createContext();
    const expected = NESTED_BODY.replace('sub body', 'line one\nline two');

    const result = await expectWrite(context, NESTED_BODY, expected, '1.1.0', 'line one\nline two');

    expect(result.line_start).toBe(6);
    expect(result.line_end).toBe(7);
    expect(result).not.toHaveProperty('changed_lines');
  });

  it('deletes a whole section when content is empty', async () => {
    const context = createContext();
    const expected = [
      'Preamble line one.',
      'Preamble line two.',
      '# End of document',
      'end body',
    ].join('\n');

    await expectWrite(context, NESTED_BODY, expected, '1', '');
  });

  it('deletes own content only when content is empty', async () => {
    const context = createContext();
    const expected = NESTED_BODY.replace('old own content\n', '');

    await expectWrite(context, NESTED_BODY, expected, '1.0', '');
  });

  it('inserts own content when a heading is immediately followed by a sub-heading', async () => {
    const context = createContext();
    const body = ['# Parent', '## Child', 'child body'].join('\n');
    const expected = ['# Parent', 'new own content', '## Child', 'child body'].join('\n');

    const result = await expectWrite(context, body, expected, '1.0', 'new own content');

    expect(result.line_start).toBe(2);
    expect(result.line_end).toBe(2);
  });

  it('inserts own content at EOF when a heading has no body lines', async () => {
    const context = createContext();
    const body = '# Only heading';
    const expected = '# Only heading\nnew own content';

    await expectWrite(context, body, expected, '1.0', 'new own content');
  });

  it('preserves a trailing newline when inserting own content at EOF', async () => {
    const context = createContext();
    const body = '# Only heading\n';
    const expected = '# Only heading\nnew own content\n';

    await expectWrite(context, body, expected, '1.0', 'new own content');
  });

  it('inserts a new preamble before the first heading when the preamble is empty', async () => {
    const context = createContext();
    const body = ['# Heading', 'body'].join('\n');
    const expected = ['New preamble', '# Heading', 'body'].join('\n');

    const result = await expectWrite(context, body, expected, '0', 'New preamble');

    expect(result.line_start).toBe(1);
    expect(result.line_end).toBe(1);
  });

  it('replaces the entire empty note when updating preamble "0"', async () => {
    const context = createContext();

    await expectWrite(context, '', '# New note', '0', '# New note');
  });

  it('aligns LF replacement content to a CRLF body and preserves CRLF', async () => {
    const context = createContext();
    const body = ['# Heading', 'old line', '# Next'].join('\r\n');
    const expected = ['# Heading', 'new one', 'new two', '# Next'].join('\r\n');

    await expectWrite(context, body, expected, '1.0', 'new one\nnew two');
  });

  it('preserves a trailing newline when replacing the final section at EOF', async () => {
    const context = createContext();
    const body = '# First\nold body\n';
    const expected = '# First\nnew body\n';

    const result = await expectWrite(context, body, expected, '1.0', 'new body');

    expect(result.line_start).toBe(2);
    expect(result.line_end).toBe(2);
  });

  it('returns only the summary fields when silent is true', async () => {
    const context = createContext();
    const expected = NESTED_BODY.replace('old own content', 'replaced own content');
    mockReads(
      context,
      { body: NESTED_BODY, updated_time: 2000 },
      { body: expected, updated_time: 3000 },
    );
    context.client.updateNote.mockResolvedValue({});

    const result = await updateNoteSection(
      { note_id: 'note1', section: '1.0', content: 'replaced own content', silent: true },
      context.ctx,
    );

    expect(result).toEqual({
      success: true,
      updated_time: 3000,
      length_before: NESTED_BODY.length,
      length_after: expected.length,
    });
  });

  it('rejects a malformed section path before fetching the note', async () => {
    const context = createContext();

    await expect(
      updateNoteSection({ note_id: 'note1', section: '01', content: 'x' }, context.ctx),
    ).rejects.toThrow('Invalid section path "01"');
    expect(context.client.getNote).not.toHaveBeenCalled();
    expect(context.client.updateNote).not.toHaveBeenCalled();
  });

  it('rejects a syntactically valid but absent section path without writing', async () => {
    const context = createContext();
    context.client.getNote.mockResolvedValue(noteWith(NESTED_BODY, 2000));

    for (const section of ['9', '9.0', '0.0']) {
      await expect(
        updateNoteSection({ note_id: 'note1', section, content: 'x' }, context.ctx),
      ).rejects.toThrow(`Section not found: "${section}"`);
    }
    expect(context.client.updateNote).not.toHaveBeenCalled();
    expect(context.syncManager.triggerSync).not.toHaveBeenCalled();
  });

  it('supports own-content addressing for a level-6 heading (7-component path)', async () => {
    const context = createContext();
    const body = ['# Top', '###### Deep', 'old body', '###### Next'].join('\n');
    const expected = ['# Top', '###### Deep', 'new body', '###### Next'].join('\n');

    await expectWrite(context, body, expected, '1.0.0.0.0.1.0', 'new body');
  });

  it('refuses to write when expected_updated_time does not match', async () => {
    const context = createContext();
    context.client.getNote.mockResolvedValue(noteWith(NESTED_BODY, 2000));

    await expect(
      updateNoteSection(
        { note_id: 'note1', section: '1', content: 'x', expected_updated_time: 1999 },
        context.ctx,
      ),
    ).rejects.toThrow(
      'expected_updated_time mismatch: note updated_time is 2000, expected 1999; no changes written',
    );
    expect(context.client.updateNote).not.toHaveBeenCalled();
    expect(context.syncManager.triggerSync).not.toHaveBeenCalled();
  });

  it('writes when expected_updated_time matches', async () => {
    const context = createContext();
    const expected = '# First\nnew body';
    mockReads(
      context,
      { body: '# First\nold body', updated_time: 2000 },
      { body: expected, updated_time: 3000 },
    );
    context.client.updateNote.mockResolvedValue({});

    const result = await updateNoteSection(
      { note_id: 'note1', section: '1.0', content: 'new body', expected_updated_time: 2000 },
      context.ctx,
    );

    expect(context.client.updateNote).toHaveBeenCalledWith('note1', { body: expected });
    expect(result.updated_time).toBe(3000);
  });

  it('fails and skips sync when re-read verification detects a concurrent change', async () => {
    const context = createContext();
    context.client.getNote
      .mockResolvedValueOnce(noteWith('# First\nold body', 2000))
      .mockResolvedValueOnce(noteWith('# First\nsomeone else', 3000));
    context.client.updateNote.mockResolvedValue({});

    await expect(
      updateNoteSection({ note_id: 'note1', section: '1', content: 'new body' }, context.ctx),
    ).rejects.toThrow(
      're-read verification failed: stored body does not match expected body; the note may have been modified concurrently',
    );
    expect(context.syncManager.triggerSync).not.toHaveBeenCalled();
  });

  it('works without a sync manager and handles a missing body as empty', async () => {
    const context = createContext();
    context.client.getNote
      .mockResolvedValueOnce({ id: 'note1', updated_time: 2000 } as Note)
      .mockResolvedValueOnce(noteWith('New note', 3000));
    context.client.updateNote.mockResolvedValue({});

    const ctx = { client: context.client, logger: context.logger } as ToolContext;
    const result = await updateNoteSection(
      { note_id: 'note1', section: '0', content: 'New note' },
      ctx,
    );

    expect(context.client.updateNote).toHaveBeenCalledWith('note1', { body: 'New note' });
    expect(result.updated_time).toBe(3000);
  });
});
