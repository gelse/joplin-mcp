import { describe, it, expect, vi } from 'vitest';
import type { JoplinDataClient } from '../../src/data-client.js';
import type { SyncManager } from '../../src/sync-manager.js';
import type { Note } from '../../src/api-types.js';
import {
  findSections,
  listSections,
  readNoteSection,
  type ToolContext,
} from '../../src/mcp/tools.js';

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

const WORKED_EXAMPLE_BODY = [
  'Preamble line one.',
  'Preamble line two.',
  '# The first chapter',
  'intro first',
  '# The second chapter',
  'intro second',
  '## Some sub-chapter',
  'sub intro',
  '### some h2 chapter',
  'deep one',
  '### Another h2 chapter',
  'deep two',
  '## And back to h1 chapter',
  'back intro',
  '### Yuppiduh',
  'yup body',
  '# End of document',
  'end body',
].join('\n');

const WORKED_EXAMPLE_LINES = WORKED_EXAMPLE_BODY.split('\n');

function lineEntries(startLine: number, endLine: number) {
  return Array.from({ length: endLine - startLine + 1 }, (_, index) => {
    const line = startLine + index;
    return { line, text: WORKED_EXAMPLE_LINES[line - 1] };
  });
}

describe('readNoteSection', () => {
  it('reads the preamble "0" of the worked example', async () => {
    const context = createContext();
    mockNote(context, WORKED_EXAMPLE_BODY, 2500);

    const result = await readNoteSection({ note_id: 'note1', section: '0' }, context.ctx);

    expect(context.client.getNote).toHaveBeenCalledWith('note1', ['id', 'body', 'updated_time']);
    expect(result).toEqual({
      section: '0',
      title: '',
      updated_time: 2500,
      total_lines: 18,
      line_start: 1,
      line_end: 2,
      blocks: [{ lines: lineEntries(1, 2) }],
    });
    expect(result).not.toHaveProperty('next_start_line');
    expect(context.syncManager.triggerSync).not.toHaveBeenCalled();
  });

  it('reads a nested section including descendants, with full section bounds', async () => {
    const context = createContext();
    mockNote(context, WORKED_EXAMPLE_BODY);

    const result = await readNoteSection({ note_id: 'note1', section: '2.2' }, context.ctx);

    expect(result).toEqual({
      section: '2.2',
      title: 'And back to h1 chapter',
      updated_time: 2000,
      total_lines: 18,
      line_start: 13,
      line_end: 16,
      blocks: [{ lines: lineEntries(13, 16) }],
    });
  });

  it('reads a leaf section and stops before the next sibling heading', async () => {
    const context = createContext();
    mockNote(context, WORKED_EXAMPLE_BODY);

    const result = await readNoteSection({ note_id: 'note1', section: '2.1.1' }, context.ctx);

    expect(result).toEqual({
      section: '2.1.1',
      title: 'some h2 chapter',
      updated_time: 2000,
      total_lines: 18,
      line_start: 9,
      line_end: 10,
      blocks: [{ lines: lineEntries(9, 10) }],
    });
  });

  it('stops a top-level section at the next same-level heading', async () => {
    const context = createContext();
    mockNote(context, WORKED_EXAMPLE_BODY);

    const result = await readNoteSection({ note_id: 'note1', section: '1' }, context.ctx);

    expect(result).toMatchObject({
      section: '1',
      title: 'The first chapter',
      line_start: 3,
      line_end: 4,
    });
    expect(result.blocks).toEqual([{ lines: lineEntries(3, 4) }]);
  });

  it('returns the whole note as preamble "0" when there are no headings', async () => {
    const context = createContext();
    mockNote(context, 'first\nsecond\nthird');

    const result = await readNoteSection({ note_id: 'note1', section: '0' }, context.ctx);

    expect(result).toEqual({
      section: '0',
      title: '',
      updated_time: 2000,
      total_lines: 3,
      line_start: 1,
      line_end: 3,
      blocks: [
        {
          lines: [
            { line: 1, text: 'first' },
            { line: 2, text: 'second' },
            { line: 3, text: 'third' },
          ],
        },
      ],
    });
  });

  it('returns an empty preamble without line bounds when the note is empty or starts with a heading', async () => {
    const emptyContext = createContext();
    mockNote(emptyContext, '');
    const emptyResult = await readNoteSection({ note_id: 'note1', section: '0' }, emptyContext.ctx);
    expect(emptyResult).toEqual({
      section: '0',
      title: '',
      updated_time: 2000,
      total_lines: 0,
      blocks: [],
    });
    expect(emptyResult).not.toHaveProperty('line_start');
    expect(emptyResult).not.toHaveProperty('line_end');

    const missingContext = createContext();
    mockNote(missingContext, undefined);
    await expect(
      readNoteSection({ note_id: 'note1', section: '0' }, missingContext.ctx),
    ).resolves.toEqual({
      section: '0',
      title: '',
      updated_time: 2000,
      total_lines: 0,
      blocks: [],
    });

    const headingFirstContext = createContext();
    mockNote(headingFirstContext, '# Title\nbody');
    const headingFirst = await readNoteSection(
      { note_id: 'note1', section: '0' },
      headingFirstContext.ctx,
    );
    expect(headingFirst).toEqual({
      section: '0',
      title: '',
      updated_time: 2000,
      total_lines: 2,
      blocks: [],
    });
    expect(headingFirst).not.toHaveProperty('line_start');
    expect(headingFirst).not.toHaveProperty('line_end');
  });

  it('strips CR from CRLF lines while keeping 1-based line numbers', async () => {
    const context = createContext();
    mockNote(context, '# Title\r\nline a\r\n## Sub\r\nline b\r\n');

    const top = await readNoteSection({ note_id: 'note1', section: '1' }, context.ctx);
    expect(top).toMatchObject({ title: 'Title', line_start: 1, line_end: 4 });
    expect(top.blocks).toEqual([
      {
        lines: [
          { line: 1, text: '# Title' },
          { line: 2, text: 'line a' },
          { line: 3, text: '## Sub' },
          { line: 4, text: 'line b' },
        ],
      },
    ]);

    const sub = await readNoteSection({ note_id: 'note1', section: '1.1' }, context.ctx);
    expect(sub).toMatchObject({ title: 'Sub', line_start: 3, line_end: 4 });
    expect(sub.blocks).toEqual([
      {
        lines: [
          { line: 3, text: '## Sub' },
          { line: 4, text: 'line b' },
        ],
      },
    ]);
  });

  it('rejects malformed section paths before fetching the note', async () => {
    const context = createContext();
    mockNote(context, WORKED_EXAMPLE_BODY);

    for (const section of ['', ' 1', '01', '1.', '1..2', 'a', '1.2.3.4.5.6.7']) {
      await expect(readNoteSection({ note_id: 'note1', section }, context.ctx)).rejects.toThrow(
        /Invalid section path/,
      );
    }
    expect(context.client.getNote).not.toHaveBeenCalled();
  });

  it.each(['9', '1.0', '0.0', '2.3'])(
    'rejects syntactically valid but unresolved path %j with an explanatory error',
    async (section) => {
      const context = createContext();
      mockNote(context, WORKED_EXAMPLE_BODY);

      await expect(readNoteSection({ note_id: 'note1', section }, context.ctx)).rejects.toThrow(
        `Section not found: "${section}"`,
      );
      expect(context.client.getNote).toHaveBeenCalledOnce();
    },
  );

  it('caps output by max_chars and reports next_start_line while keeping full section bounds', async () => {
    const context = createContext();
    // Costs (text.length + 1): "# S" = 4, "12345" = 6, "67890" = 6, "abcde" = 6
    mockNote(context, '# S\n12345\n67890\nabcde');

    const result = await readNoteSection(
      { note_id: 'note1', section: '1', max_chars: 10 },
      context.ctx,
    );

    expect(result).toEqual({
      section: '1',
      title: 'S',
      updated_time: 2000,
      total_lines: 4,
      line_start: 1,
      line_end: 4,
      blocks: [
        {
          lines: [
            { line: 1, text: '# S' },
            { line: 2, text: '12345' },
          ],
        },
      ],
      next_start_line: 3,
    });

    // Exact budget fits three lines (4 + 6 + 6 = 16).
    const exact = await readNoteSection(
      { note_id: 'note1', section: '1', max_chars: 16 },
      context.ctx,
    );
    expect(exact.blocks[0].lines.map((line) => line.line)).toEqual([1, 2, 3]);
    expect(exact.next_start_line).toBe(4);

    // All lines fit: next_start_line is omitted.
    const complete = await readNoteSection(
      { note_id: 'note1', section: '1', max_chars: 22 },
      context.ctx,
    );
    expect(complete.blocks[0].lines.map((line) => line.line)).toEqual([1, 2, 3, 4]);
    expect(complete).not.toHaveProperty('next_start_line');
  });

  it('always emits an oversized first line (soft cap) and reports the next line', async () => {
    const context = createContext();
    mockNote(context, '# S\nsecond');

    const result = await readNoteSection(
      { note_id: 'note1', section: '1', max_chars: 1 },
      context.ctx,
    );

    expect(result.blocks).toEqual([{ lines: [{ line: 1, text: '# S' }] }]);
    expect(result.next_start_line).toBe(2);
    expect(result.line_start).toBe(1);
    expect(result.line_end).toBe(2);
  });

  it('truncates a single oversized heading-only section without next_start_line', async () => {
    const context = createContext();
    mockNote(context, `# ${'x'.repeat(50)}`);

    const result = await readNoteSection(
      { note_id: 'note1', section: '1', max_chars: 5 },
      context.ctx,
    );

    expect(result.blocks).toHaveLength(1);
    expect(result.blocks[0].lines).toHaveLength(1);
    expect(result).not.toHaveProperty('next_start_line');
  });

  it('uses a default max_chars of 3000', async () => {
    const context = createContext();
    mockNote(context, `# S\n${'x'.repeat(2990)}\nsecond`);

    const result = await readNoteSection({ note_id: 'note1', section: '1' }, context.ctx);

    // heading cost 4 + 2991 = 2995 fits; "second" cost 7 would exceed 3000.
    expect(result.blocks[0].lines.map((line) => line.line)).toEqual([1, 2]);
    expect(result.next_start_line).toBe(3);
  });

  it('propagates client errors', async () => {
    const context = createContext();
    context.client.getNote.mockRejectedValue(new Error('API failure'));

    await expect(readNoteSection({ note_id: 'note1', section: '0' }, context.ctx)).rejects.toThrow(
      'API failure',
    );
  });
});

describe('listSections', () => {
  it('lists all heading sections in document order with line numbers and excludes the preamble', async () => {
    const context = createContext();
    mockNote(context, WORKED_EXAMPLE_BODY, 3000);

    const result = await listSections({ note_id: 'note1' }, context.ctx);

    expect(context.client.getNote).toHaveBeenCalledWith('note1', ['id', 'body', 'updated_time']);
    expect(result).toEqual({
      updated_time: 3000,
      total_lines: 18,
      sections: [
        { path: '1', title: 'The first chapter', line: 3 },
        { path: '2', title: 'The second chapter', line: 5 },
        { path: '2.1', title: 'Some sub-chapter', line: 7 },
        { path: '2.1.1', title: 'some h2 chapter', line: 9 },
        { path: '2.1.2', title: 'Another h2 chapter', line: 11 },
        { path: '2.2', title: 'And back to h1 chapter', line: 13 },
        { path: '2.2.1', title: 'Yuppiduh', line: 15 },
        { path: '3', title: 'End of document', line: 17 },
      ],
    });
    expect(context.syncManager.triggerSync).not.toHaveBeenCalled();
  });

  it('filters sections by depth using path component count (raw heading level)', async () => {
    const context = createContext();
    mockNote(context, WORKED_EXAMPLE_BODY);

    const depth1 = await listSections({ note_id: 'note1', depth: 1 }, context.ctx);
    expect(depth1.sections.map((section) => section.path)).toEqual(['1', '2', '3']);

    const depth2 = await listSections({ note_id: 'note1', depth: 2 }, context.ctx);
    expect(depth2.sections.map((section) => section.path)).toEqual(['1', '2', '2.1', '2.2', '3']);

    const skippedContext = createContext();
    mockNote(skippedContext, ['## Intro', '### Detail', '# A', '### Skipped', '## B'].join('\n'));
    const depth2Skipped = await listSections({ note_id: 'note1', depth: 2 }, skippedContext.ctx);
    expect(depth2Skipped.sections.map((section) => section.path)).toEqual(['0.1', '1', '1.1']);
    expect(depth2Skipped.total_lines).toBe(5);
  });

  it('returns an empty list for notes without headings or an empty note', async () => {
    const noHeadings = createContext();
    mockNote(noHeadings, 'body only\nsecond line');
    await expect(listSections({ note_id: 'note1' }, noHeadings.ctx)).resolves.toEqual({
      updated_time: 2000,
      total_lines: 2,
      sections: [],
    });

    const empty = createContext();
    mockNote(empty, '');
    await expect(listSections({ note_id: 'note1' }, empty.ctx)).resolves.toEqual({
      updated_time: 2000,
      total_lines: 0,
      sections: [],
    });
  });

  it('ignores fenced code headings, setext underlines and hashtag lines', async () => {
    const context = createContext();
    mockNote(
      context,
      [
        '# Real',
        '```',
        '# Fake fenced',
        '```',
        'Title',
        '=====',
        '#notahashtag',
        '  ~~~',
        '## Fake tilde',
        '  ~~~',
        '## Actual',
      ].join('\n'),
    );

    const result = await listSections({ note_id: 'note1' }, context.ctx);
    expect(result.sections).toEqual([
      { path: '1', title: 'Real', line: 1 },
      { path: '1.1', title: 'Actual', line: 11 },
    ]);
  });

  it('strips CR from CRLF titles and counts lines consistently', async () => {
    const context = createContext();
    mockNote(context, '# Title\r\n## Sub\r\nbody\r\n');

    const result = await listSections({ note_id: 'note1' }, context.ctx);
    expect(result).toEqual({
      updated_time: 2000,
      total_lines: 3,
      sections: [
        { path: '1', title: 'Title', line: 1 },
        { path: '1.1', title: 'Sub', line: 2 },
      ],
    });
  });

  it('propagates client errors', async () => {
    const context = createContext();
    context.client.getNote.mockRejectedValue(new Error('API failure'));

    await expect(listSections({ note_id: 'note1' }, context.ctx)).rejects.toThrow('API failure');
  });
});

describe('findSections', () => {
  it('finds sections by heading and own body text in document order', async () => {
    const context = createContext();
    mockNote(context, WORKED_EXAMPLE_BODY, 3200);

    const result = await findSections({ note_id: 'note1', searchtext: 'chapter' }, context.ctx);

    expect(context.client.getNote).toHaveBeenCalledWith('note1', ['id', 'body', 'updated_time']);
    expect(result).toEqual({
      updated_time: 3200,
      total_lines: 18,
      sections: [
        { path: '1', title: 'The first chapter', line: 3 },
        { path: '2', title: 'The second chapter', line: 5 },
        { path: '2.1', title: 'Some sub-chapter', line: 7 },
        { path: '2.1.1', title: 'some h2 chapter', line: 9 },
        { path: '2.1.2', title: 'Another h2 chapter', line: 11 },
        { path: '2.2', title: 'And back to h1 chapter', line: 13 },
      ],
    });
    expect(context.syncManager.triggerSync).not.toHaveBeenCalled();
  });

  it('includes the searchable preamble with empty title and line 1', async () => {
    const context = createContext();
    mockNote(context, 'Preamble needle here\n# Section\nother');

    const result = await findSections({ note_id: 'note1', searchtext: 'needle' }, context.ctx);

    expect(result.sections).toEqual([{ path: '0', title: '', line: 1 }]);
  });

  it('attributes matches to the most-specific section, excluding descendants from parents', async () => {
    const context = createContext();
    mockNote(
      context,
      [
        'preamble alpha here',
        '# Alpha Parent',
        'parent body beta',
        '## Child gamma',
        'child body delta',
        '## Child second',
        'second body beta',
        '# Other',
        'other body gamma',
      ].join('\n'),
    );

    const beta = await findSections({ note_id: 'note1', searchtext: 'beta' }, context.ctx);
    expect(beta.sections).toEqual([
      { path: '1', title: 'Alpha Parent', line: 2 },
      { path: '1.2', title: 'Child second', line: 6 },
    ]);

    const gamma = await findSections({ note_id: 'note1', searchtext: 'gamma' }, context.ctx);
    expect(gamma.sections).toEqual([
      { path: '1.1', title: 'Child gamma', line: 4 },
      { path: '2', title: 'Other', line: 8 },
    ]);

    const alpha = await findSections({ note_id: 'note1', searchtext: 'alpha' }, context.ctx);
    expect(alpha.sections).toEqual([
      { path: '0', title: '', line: 1 },
      { path: '1', title: 'Alpha Parent', line: 2 },
    ]);
  });

  it('is case-insensitive by default and honours case_sensitive=true', async () => {
    const context = createContext();
    mockNote(context, 'preamble alpha\n# Alpha Heading\nbody');

    const insensitive = await findSections({ note_id: 'note1', searchtext: 'alpha' }, context.ctx);
    expect(insensitive.sections).toEqual([
      { path: '0', title: '', line: 1 },
      { path: '1', title: 'Alpha Heading', line: 2 },
    ]);

    const explicitFalse = await findSections(
      { note_id: 'note1', searchtext: 'alpha', case_sensitive: false },
      context.ctx,
    );
    expect(explicitFalse.sections).toEqual(insensitive.sections);

    const sensitive = await findSections(
      { note_id: 'note1', searchtext: 'alpha', case_sensitive: true },
      context.ctx,
    );
    expect(sensitive.sections).toEqual([{ path: '0', title: '', line: 1 }]);
  });

  it('matches heading markdown as written and deduplicates sections', async () => {
    const context = createContext();
    mockNote(context, '# Section\nneedle needle needle\nneedle\n## Sub\nneedle');

    const result = await findSections({ note_id: 'note1', searchtext: 'needle' }, context.ctx);
    expect(result.sections).toEqual([
      { path: '1', title: 'Section', line: 1 },
      { path: '1.1', title: 'Sub', line: 4 },
    ]);
  });

  it('matches heading markers as written', async () => {
    const context = createContext();
    mockNote(context, '# Section\n## Sub\nbody');

    const result = await findSections({ note_id: 'note1', searchtext: '##' }, context.ctx);
    expect(result.sections).toEqual([{ path: '1.1', title: 'Sub', line: 2 }]);
  });

  it('matches phrases spanning line breaks within owned text but not across section boundaries', async () => {
    const context = createContext();
    mockNote(context, ['# Intro', 'alpha', 'beta', '## Child', 'gamma', 'delta'].join('\n'));

    const withinParent = await findSections(
      { note_id: 'note1', searchtext: 'alpha\nbeta' },
      context.ctx,
    );
    expect(withinParent.sections).toEqual([{ path: '1', title: 'Intro', line: 1 }]);

    const acrossBoundary = await findSections(
      { note_id: 'note1', searchtext: 'beta\n## Child' },
      context.ctx,
    );
    expect(acrossBoundary.sections).toEqual([]);

    const withinChild = await findSections(
      { note_id: 'note1', searchtext: 'gamma\ndelta' },
      context.ctx,
    );
    expect(withinChild.sections).toEqual([{ path: '1.1', title: 'Child', line: 4 }]);
  });

  it('returns the whole note as preamble "0" when there are no headings and [] on no match', async () => {
    const context = createContext();
    mockNote(context, 'hello needle world\nsecond line');

    const found = await findSections({ note_id: 'note1', searchtext: 'needle' }, context.ctx);
    expect(found.sections).toEqual([{ path: '0', title: '', line: 1 }]);

    const missing = await findSections({ note_id: 'note1', searchtext: 'absent' }, context.ctx);
    expect(missing).toEqual({ updated_time: 2000, total_lines: 2, sections: [] });

    const emptyContext = createContext();
    mockNote(emptyContext, '');
    await expect(
      findSections({ note_id: 'note1', searchtext: 'ab' }, emptyContext.ctx),
    ).resolves.toEqual({ updated_time: 2000, total_lines: 0, sections: [] });
  });

  it('attributes fenced code content to the surrounding section and ignores fake headings', async () => {
    const context = createContext();
    mockNote(context, ['# Real', '```', '# fake heading', 'secret-code', '```', 'body'].join('\n'));

    const fake = await findSections({ note_id: 'note1', searchtext: 'fake' }, context.ctx);
    expect(fake.sections).toEqual([{ path: '1', title: 'Real', line: 1 }]);

    const secret = await findSections({ note_id: 'note1', searchtext: 'secret-code' }, context.ctx);
    expect(secret.sections).toEqual([{ path: '1', title: 'Real', line: 1 }]);
  });

  it('propagates client errors', async () => {
    const context = createContext();
    context.client.getNote.mockRejectedValue(new Error('API failure'));

    await expect(findSections({ note_id: 'note1', searchtext: 'ab' }, context.ctx)).rejects.toThrow(
      'API failure',
    );
  });
});
