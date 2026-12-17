import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client';
import { createTestClient, callTool, uid, CleanupTracker } from './helpers.js';

interface NoteResult {
  id: string;
  title: string;
  body?: string;
  parent_id?: string;
  updated_time?: number;
}

interface FolderResult {
  id: string;
  title: string;
}

interface LineEntry {
  line: number;
  text: string;
}

interface SectionSummary {
  path: string;
  title: string;
  line: number;
}

interface ReadNoteSectionResult {
  section: string;
  title: string;
  updated_time: number;
  total_lines: number;
  line_start?: number;
  line_end?: number;
  blocks: { lines: LineEntry[] }[];
  next_start_line?: number;
}

interface SectionsResult {
  updated_time: number;
  total_lines: number;
  sections: SectionSummary[];
}

interface ReadNoteLinesResult {
  updated_time: number;
  total_lines: number;
  blocks: { lines: LineEntry[] }[];
  next_start_line?: number;
}

interface UpdateNoteSectionResult {
  success: true;
  updated_time: number;
  line_start: number;
  line_end: number;
  length_before: number;
  length_after: number;
}

interface CallToolResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

let client: Client;
const cleanup = new CleanupTracker();
let testFolderId: string;

const SECTION_FIXTURE = [
  'Preamble intro',
  'with two lines.',
  '# Chapter One',
  'opening line',
  '## Details',
  'detail text',
  '### Deep Dive',
  'deep text',
  '## Back',
  'back text',
  '# Chapter Two',
  'chapter two body',
].join('\n');

const SECTION_FIXTURE_LINES = SECTION_FIXTURE.split('\n');

function entries(startLine: number, endLine: number): LineEntry[] {
  return Array.from({ length: endLine - startLine + 1 }, (_, index) => {
    const line = startLine + index;
    return { line, text: SECTION_FIXTURE_LINES[line - 1] };
  });
}

async function createFixtureNote(body: string): Promise<NoteResult> {
  const note = await callTool<NoteResult>(client, 'create_note', {
    title: `note-sections-${uid()}`,
    parent_id: testFolderId,
    body,
  });
  cleanup.trackNote(note.id);
  return note;
}

async function callToolRaw(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as unknown as CallToolResult;
}

beforeAll(async () => {
  client = await createTestClient();
  const folder = await callTool<FolderResult>(client, 'create_folder', {
    title: `test-note-sections-${uid()}`,
  });
  testFolderId = folder.id;
  cleanup.trackFolder(testFolderId);
});

afterAll(async () => {
  await cleanup.cleanup(client);
  await client?.close();
});

describe('list_sections', () => {
  it('lists the full heading outline with paths, titles and 1-based line numbers', async () => {
    const note = await createFixtureNote(SECTION_FIXTURE);

    const result = await callTool<SectionsResult>(client, 'list_sections', {
      note_id: note.id,
    });

    expect(result.total_lines).toBe(12);
    expect(result.updated_time).toEqual(expect.any(Number));
    expect(result.sections).toEqual([
      { path: '1', title: 'Chapter One', line: 3 },
      { path: '1.1', title: 'Details', line: 5 },
      { path: '1.1.1', title: 'Deep Dive', line: 7 },
      { path: '1.2', title: 'Back', line: 9 },
      { path: '2', title: 'Chapter Two', line: 11 },
    ]);
  });

  it('filters by depth and excludes the preamble', async () => {
    const note = await createFixtureNote(SECTION_FIXTURE);

    const depth1 = await callTool<SectionsResult>(client, 'list_sections', {
      note_id: note.id,
      depth: 1,
    });
    expect(depth1.sections.map((section) => section.path)).toEqual(['1', '2']);

    const depth2 = await callTool<SectionsResult>(client, 'list_sections', {
      note_id: note.id,
      depth: 2,
    });
    expect(depth2.sections.map((section) => section.path)).toEqual(['1', '1.1', '1.2', '2']);
  });

  it('handles skipped heading levels, fenced code, setext and hashtags', async () => {
    const body = [
      '## Intro',
      '### Detail',
      '# Real',
      '```',
      '# Fake fenced',
      '```',
      '#hashtag',
      'Not a heading',
      '==============',
      '### Skipped',
      '# Tail',
    ].join('\n');
    const note = await createFixtureNote(body);

    const result = await callTool<SectionsResult>(client, 'list_sections', {
      note_id: note.id,
    });
    expect(result.sections).toEqual([
      { path: '0.1', title: 'Intro', line: 1 },
      { path: '0.1.1', title: 'Detail', line: 2 },
      { path: '1', title: 'Real', line: 3 },
      { path: '1.0.1', title: 'Skipped', line: 10 },
      { path: '2', title: 'Tail', line: 11 },
    ]);

    const depth2 = await callTool<SectionsResult>(client, 'list_sections', {
      note_id: note.id,
      depth: 2,
    });
    expect(depth2.sections.map((section) => section.path)).toEqual(['0.1', '1', '2']);
  });

  it('returns an empty list for a note with no headings', async () => {
    const note = await createFixtureNote('just a paragraph\nand another');

    const result = await callTool<SectionsResult>(client, 'list_sections', {
      note_id: note.id,
    });
    expect(result).toEqual({
      updated_time: expect.any(Number),
      total_lines: 2,
      sections: [],
    });
  });

  it('rejects depth 0 and depth 7 as validation errors', async () => {
    const note = await createFixtureNote(SECTION_FIXTURE);

    for (const depth of [0, 7]) {
      const result = await callToolRaw('list_sections', { note_id: note.id, depth });
      expect(result.isError).toBe(true);
      expect(result.content[0].text.toLowerCase()).toContain('validation error');
    }
  });
});

describe('read_note_section', () => {
  it('reads the preamble "0" and nested sections with full bounds', async () => {
    const note = await createFixtureNote(SECTION_FIXTURE);

    const preamble = await callTool<ReadNoteSectionResult>(client, 'read_note_section', {
      note_id: note.id,
      section: '0',
    });
    expect(preamble).toEqual({
      section: '0',
      title: '',
      updated_time: expect.any(Number),
      total_lines: 12,
      line_start: 1,
      line_end: 2,
      blocks: [{ lines: entries(1, 2) }],
    });

    const parent = await callTool<ReadNoteSectionResult>(client, 'read_note_section', {
      note_id: note.id,
      section: '1',
    });
    expect(parent).toMatchObject({
      section: '1',
      title: 'Chapter One',
      line_start: 3,
      line_end: 10,
    });
    expect(parent.blocks).toEqual([{ lines: entries(3, 10) }]);
    expect(parent.next_start_line).toBeUndefined();

    const nested = await callTool<ReadNoteSectionResult>(client, 'read_note_section', {
      note_id: note.id,
      section: '1.1.1',
    });
    expect(nested).toEqual({
      section: '1.1.1',
      title: 'Deep Dive',
      updated_time: expect.any(Number),
      total_lines: 12,
      line_start: 7,
      line_end: 8,
      blocks: [{ lines: entries(7, 8) }],
    });
  });

  it('returns the whole note as preamble "0" when there are no headings', async () => {
    const note = await createFixtureNote('alpha\nbeta');

    const result = await callTool<ReadNoteSectionResult>(client, 'read_note_section', {
      note_id: note.id,
      section: '0',
    });
    expect(result).toEqual({
      section: '0',
      title: '',
      updated_time: expect.any(Number),
      total_lines: 2,
      line_start: 1,
      line_end: 2,
      blocks: [
        {
          lines: [
            { line: 1, text: 'alpha' },
            { line: 2, text: 'beta' },
          ],
        },
      ],
    });
  });

  it('omits line bounds for an empty preamble when the note starts with a heading', async () => {
    const note = await createFixtureNote('# Heading\nbody');

    const result = await callTool<ReadNoteSectionResult>(client, 'read_note_section', {
      note_id: note.id,
      section: '0',
    });
    expect(result).toEqual({
      section: '0',
      title: '',
      updated_time: expect.any(Number),
      total_lines: 2,
      blocks: [],
    });
    expect(result).not.toHaveProperty('line_start');
    expect(result).not.toHaveProperty('line_end');
  });

  it('truncates long sections and resumes with read_note_lines without loss or repetition', async () => {
    const sectionLines = Array.from({ length: 20 }, (_, i) => `line ${i + 2} filler text`);
    const body = ['# Long', ...sectionLines, '# Next', 'outside'].join('\n');
    const note = await createFixtureNote(body);

    const first = await callTool<ReadNoteSectionResult>(client, 'read_note_section', {
      note_id: note.id,
      section: '1',
      max_chars: 80,
    });
    expect(first.line_start).toBe(1);
    expect(first.line_end).toBe(21);
    expect(typeof first.next_start_line).toBe('number');

    const collected: LineEntry[] = first.blocks.flatMap((block) => block.lines);
    let startLine = first.next_start_line;
    let iterations = 0;
    while (startLine !== undefined) {
      iterations += 1;
      expect(
        iterations,
        'resume loop exceeded 25 iterations without reaching the section end',
      ).toBeLessThanOrEqual(25);
      const resumed = await callTool<ReadNoteLinesResult>(client, 'read_note_lines', {
        note_id: note.id,
        start_line: startLine,
        end_line: first.line_end,
        max_chars: 80,
      });
      collected.push(...resumed.blocks.flatMap((block) => block.lines));
      startLine = resumed.next_start_line;
    }

    const expected = Array.from({ length: 21 }, (_, i) => ({
      line: i + 1,
      text: i === 0 ? '# Long' : sectionLines[i - 1],
    }));
    expect(collected).toEqual(expected);
    expect(new Set(collected.map((entry) => entry.line)).size).toBe(21);
  });

  it('returns errors for malformed and unresolved section paths', async () => {
    const note = await createFixtureNote(SECTION_FIXTURE);

    const malformed = await callToolRaw('read_note_section', {
      note_id: note.id,
      section: '01.2',
    });
    expect(malformed.isError).toBe(true);
    expect(malformed.content[0].text).toContain('Invalid section path');

    const unresolved = await callToolRaw('read_note_section', {
      note_id: note.id,
      section: '1.0',
    });
    expect(unresolved.isError).toBe(true);
    expect(unresolved.content[0].text).toContain('Section not found: "1.0"');
  });
});

describe('find_sections', () => {
  it('finds matching sections case-insensitively by default and honours case_sensitive=true', async () => {
    const note = await createFixtureNote(SECTION_FIXTURE);

    const insensitive = await callTool<SectionsResult>(client, 'find_sections', {
      note_id: note.id,
      searchtext: 'DEEP',
    });
    expect(insensitive.sections).toEqual([{ path: '1.1.1', title: 'Deep Dive', line: 7 }]);
    expect(insensitive.total_lines).toBe(12);

    const sensitiveMiss = await callTool<SectionsResult>(client, 'find_sections', {
      note_id: note.id,
      searchtext: 'DEEP',
      case_sensitive: true,
    });
    expect(sensitiveMiss.sections).toEqual([]);

    const sensitiveHit = await callTool<SectionsResult>(client, 'find_sections', {
      note_id: note.id,
      searchtext: 'deep',
      case_sensitive: true,
    });
    expect(sensitiveHit.sections).toEqual([{ path: '1.1.1', title: 'Deep Dive', line: 7 }]);
  });

  it('includes the preamble and attributes matches to the most-specific section', async () => {
    const note = await createFixtureNote(SECTION_FIXTURE);

    const preamble = await callTool<SectionsResult>(client, 'find_sections', {
      note_id: note.id,
      searchtext: 'preamble',
    });
    expect(preamble.sections).toEqual([{ path: '0', title: '', line: 1 }]);

    const parentOwn = await callTool<SectionsResult>(client, 'find_sections', {
      note_id: note.id,
      searchtext: 'opening line',
    });
    expect(parentOwn.sections).toEqual([{ path: '1', title: 'Chapter One', line: 3 }]);

    const deepestOnly = await callTool<SectionsResult>(client, 'find_sections', {
      note_id: note.id,
      searchtext: 'deep text',
    });
    expect(deepestOnly.sections).toEqual([{ path: '1.1.1', title: 'Deep Dive', line: 7 }]);

    const siblingOnly = await callTool<SectionsResult>(client, 'find_sections', {
      note_id: note.id,
      searchtext: 'back text',
    });
    expect(siblingOnly.sections).toEqual([{ path: '1.2', title: 'Back', line: 9 }]);
  });

  it('matches heading markdown as written and deduplicates sections with multiple hits', async () => {
    const note = await createFixtureNote('# Section\nneedle needle\n## Sub\nneedle');

    const markers = await callTool<SectionsResult>(client, 'find_sections', {
      note_id: note.id,
      searchtext: '##',
    });
    expect(markers.sections).toEqual([{ path: '1.1', title: 'Sub', line: 3 }]);

    const deduped = await callTool<SectionsResult>(client, 'find_sections', {
      note_id: note.id,
      searchtext: 'needle',
    });
    expect(deduped.sections).toEqual([
      { path: '1', title: 'Section', line: 1 },
      { path: '1.1', title: 'Sub', line: 3 },
    ]);
  });

  it('ignores fenced fake headings but attributes fenced text to the surrounding section', async () => {
    const note = await createFixtureNote(
      ['# Real', '```', '# Fake heading', 'secret-code', '```', 'body'].join('\n'),
    );

    const fake = await callTool<SectionsResult>(client, 'find_sections', {
      note_id: note.id,
      searchtext: 'Fake heading',
    });
    expect(fake.sections).toEqual([{ path: '1', title: 'Real', line: 1 }]);

    const secret = await callTool<SectionsResult>(client, 'find_sections', {
      note_id: note.id,
      searchtext: 'secret-code',
    });
    expect(secret.sections).toEqual([{ path: '1', title: 'Real', line: 1 }]);
  });

  it('returns an empty list when nothing matches and validation errors for short searchtext', async () => {
    const note = await createFixtureNote(SECTION_FIXTURE);

    const noMatch = await callTool<SectionsResult>(client, 'find_sections', {
      note_id: note.id,
      searchtext: 'definitely absent',
    });
    expect(noMatch.sections).toEqual([]);

    const tooShort = await callToolRaw('find_sections', {
      note_id: note.id,
      searchtext: 'a',
    });
    expect(tooShort.isError).toBe(true);
    expect(tooShort.content[0].text.toLowerCase()).toContain('validation error');
  });
});

describe('update_note_section', () => {
  it('updates only a heading own content with a .0 path, keeping the heading and descendants', async () => {
    const note = await createFixtureNote(SECTION_FIXTURE);

    const result = await callTool<UpdateNoteSectionResult>(client, 'update_note_section', {
      note_id: note.id,
      section: '1.1.0',
      content: 'rewritten detail\nextra detail',
    });

    expect(result).toMatchObject({
      success: true,
      line_start: 6,
      line_end: 7,
    });
    expect(result).not.toHaveProperty('changed_lines');
    expect(result.length_before).toBe(SECTION_FIXTURE.length);

    const updated = await callTool<NoteResult>(client, 'read_note', { note_id: note.id });
    expect(updated.body).toBe(
      [
        'Preamble intro',
        'with two lines.',
        '# Chapter One',
        'opening line',
        '## Details',
        'rewritten detail',
        'extra detail',
        '### Deep Dive',
        'deep text',
        '## Back',
        'back text',
        '# Chapter Two',
        'chapter two body',
      ].join('\n'),
    );

    const deep = await callTool<ReadNoteSectionResult>(client, 'read_note_section', {
      note_id: note.id,
      section: '1.1.1',
    });
    expect(deep.blocks[0].lines).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: '### Deep Dive' })]),
    );
  });

  it('replaces a whole section including descendants and deletes descendants with the old content', async () => {
    const note = await createFixtureNote(SECTION_FIXTURE);

    await callTool<UpdateNoteSectionResult>(client, 'update_note_section', {
      note_id: note.id,
      section: '1',
      content: '# Replacement\nfresh body',
    });

    const updated = await callTool<NoteResult>(client, 'read_note', { note_id: note.id });
    expect(updated.body).toBe(
      [
        'Preamble intro',
        'with two lines.',
        '# Replacement',
        'fresh body',
        '# Chapter Two',
        'chapter two body',
      ].join('\n'),
    );

    const outline = await callTool<SectionsResult>(client, 'list_sections', { note_id: note.id });
    expect(outline.sections).toEqual([
      { path: '1', title: 'Replacement', line: 3 },
      { path: '2', title: 'Chapter Two', line: 5 },
    ]);
  });

  it('replaces the preamble and deletes it with empty content', async () => {
    const note = await createFixtureNote(SECTION_FIXTURE);

    await callTool<UpdateNoteSectionResult>(client, 'update_note_section', {
      note_id: note.id,
      section: '0',
      content: 'New preamble',
    });
    let updated = await callTool<NoteResult>(client, 'read_note', { note_id: note.id });
    expect(updated.body?.startsWith('New preamble\n# Chapter One\n')).toBe(true);

    await callTool<UpdateNoteSectionResult>(client, 'update_note_section', {
      note_id: note.id,
      section: '0',
      content: '',
    });
    updated = await callTool<NoteResult>(client, 'read_note', { note_id: note.id });
    expect(updated.body?.startsWith('# Chapter One\n')).toBe(true);
  });

  it('refuses a write on expected_updated_time mismatch and leaves the note unchanged', async () => {
    const note = await createFixtureNote(SECTION_FIXTURE);
    const mismatch = await callToolRaw('update_note_section', {
      note_id: note.id,
      section: '1',
      content: 'should not be written',
      expected_updated_time: 1,
    });
    expect(mismatch.isError).toBe(true);
    expect(mismatch.content[0].text).toContain('expected_updated_time mismatch');
    expect(mismatch.content[0].text).toContain('no changes written');

    const unchanged = await callTool<NoteResult>(client, 'read_note', { note_id: note.id });
    expect(unchanged.body).toBe(SECTION_FIXTURE);
  });

  it('surfaces malformed and unknown section paths as tool errors', async () => {
    const note = await createFixtureNote(SECTION_FIXTURE);

    const malformed = await callToolRaw('update_note_section', {
      note_id: note.id,
      section: '01',
      content: 'x',
    });
    expect(malformed.isError).toBe(true);
    expect(malformed.content[0].text).toContain('Invalid section path');

    const unknown = await callToolRaw('update_note_section', {
      note_id: note.id,
      section: '9.0',
      content: 'x',
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toContain('Section not found: "9.0"');
  });
});
