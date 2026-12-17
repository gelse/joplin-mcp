import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client';
import { createTestClient, callTool, uid, CleanupTracker } from './helpers.js';

/** Shape returned by client.callTool — content is unknown at the SDK level. */
interface CallToolResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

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

interface ReadNoteLinesResult {
  updated_time: number;
  total_lines: number;
  blocks: { lines: LineEntry[] }[];
  next_start_line?: number;
}

interface ReplaceInNoteResult {
  success: true;
  updated_time: number;
  line_start: number;
  line_end: number;
  length_before: number;
  length_after: number;
  changed_lines: LineEntry[];
  affected_lines: number[];
  affected_lines_total: number;
  changed_lines_truncated: boolean;
}

let client: Client;
const cleanup = new CleanupTracker();
let testFolderId: string;

/**
 * Multi-line fixture body: 40 numbered filler lines with pattern targets on
 * lines 10, 20 (uppercased so only ignore_case matching finds it) and 35.
 * Around-2 context for the `alpha` targets is 8-12, 18-22 and 33-37.
 */
function buildFixtureBody(): string {
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1} filler text`);
  lines[9] = 'TARGET alpha one';
  lines[19] = 'TARGET ALPHA two';
  lines[34] = 'target alpha three';
  return lines.join('\n');
}

async function createFixtureNote(body: string): Promise<NoteResult> {
  const note = await callTool<NoteResult>(client, 'create_note', {
    title: `note-partial-${uid()}`,
    parent_id: testFolderId,
    body,
  });
  cleanup.trackNote(note.id);
  return note;
}

beforeAll(async () => {
  client = await createTestClient();
  const folder = await callTool<FolderResult>(client, 'create_folder', {
    title: `test-partial-note-editing-${uid()}`,
  });
  testFolderId = folder.id;
  cleanup.trackFolder(testFolderId);
});

afterAll(async () => {
  await cleanup.cleanup(client);
  await client?.close();
});

describe('read_note_lines', () => {
  it('range mode returns the inclusive absolute line range as one block', async () => {
    const note = await createFixtureNote(buildFixtureBody());

    const result = await callTool<ReadNoteLinesResult>(client, 'read_note_lines', {
      note_id: note.id,
      start_line: 5,
      end_line: 10,
    });

    expect(result.total_lines).toBe(40);
    expect(result.blocks).toHaveLength(1);
    expect(result.blocks[0].lines).toEqual([
      { line: 5, text: 'line 5 filler text' },
      { line: 6, text: 'line 6 filler text' },
      { line: 7, text: 'line 7 filler text' },
      { line: 8, text: 'line 8 filler text' },
      { line: 9, text: 'line 9 filler text' },
      { line: 10, text: 'TARGET alpha one' },
    ]);
    expect(result.next_start_line).toBeUndefined();
  });

  it('pattern mode with around and ignore_case returns merged context blocks', async () => {
    const note = await createFixtureNote(buildFixtureBody());

    const result = await callTool<ReadNoteLinesResult>(client, 'read_note_lines', {
      note_id: note.id,
      pattern: 'alpha',
      around: 2,
      ignore_case: true,
    });

    expect(result.blocks.map((block) => block.lines.map((entry) => entry.line))).toEqual([
      [8, 9, 10, 11, 12],
      [18, 19, 20, 21, 22],
      [33, 34, 35, 36, 37],
    ]);
    expect(result.blocks[1].lines[2]).toEqual({ line: 20, text: 'TARGET ALPHA two' });
    expect(result.next_start_line).toBeUndefined();

    // Case-sensitive matching misses the uppercased target on line 20.
    const sensitive = await callTool<ReadNoteLinesResult>(client, 'read_note_lines', {
      note_id: note.id,
      pattern: 'alpha',
      ignore_case: false,
    });
    expect(sensitive.blocks.map((block) => block.lines.map((entry) => entry.line))).toEqual([
      [10],
      [35],
    ]);
  });

  it('resumes a max_chars-truncated pattern read without losing or repeating context lines', async () => {
    const note = await createFixtureNote(buildFixtureBody());

    const readChunk = (startLine?: number): Promise<ReadNoteLinesResult> =>
      callTool<ReadNoteLinesResult>(client, 'read_note_lines', {
        note_id: note.id,
        pattern: 'alpha',
        around: 2,
        ignore_case: true,
        max_chars: 55,
        ...(startLine !== undefined ? { start_line: startLine } : {}),
      });

    const first = await readChunk();
    // The cap must actually truncate, otherwise the resume loop proves nothing.
    expect(typeof first.next_start_line).toBe('number');

    const collected: number[] = first.blocks.flatMap((block) =>
      block.lines.map((entry) => entry.line),
    );
    let startLine = first.next_start_line;
    let iterations = 0;
    while (startLine !== undefined) {
      iterations += 1;
      expect(
        iterations,
        'resume loop exceeded 10 iterations without reaching the end',
      ).toBeLessThanOrEqual(10);
      const resumed = await readChunk(startLine);
      collected.push(...resumed.blocks.flatMap((block) => block.lines.map((entry) => entry.line)));
      startLine = resumed.next_start_line;
    }

    // Documented resume contract: every line of the expected context block
    // (8-12, 18-22, 33-37) exactly once — no loss, no repetition.
    expect([...collected].sort((a, b) => a - b)).toEqual([
      8, 9, 10, 11, 12, 18, 19, 20, 21, 22, 33, 34, 35, 36, 37,
    ]);
    expect(new Set(collected).size).toBe(collected.length);
  });
});

describe('replace_in_note', () => {
  it('pair replacement writes the body and reads back exactly', async () => {
    const body = 'alpha one\nbeta line\ngamma three';
    const note = await createFixtureNote(body);

    const result = await callTool<ReplaceInNoteResult>(client, 'replace_in_note', {
      note_id: note.id,
      old_text: 'beta line',
      new_text: 'BETA replaced',
    });

    expect(result.success).toBe(true);
    expect(result.line_start).toBe(2);
    expect(result.line_end).toBe(2);
    expect(result.changed_lines).toEqual([{ line: 2, text: 'BETA replaced' }]);
    expect(result.affected_lines).toEqual([2]);
    expect(result.affected_lines_total).toBe(1);
    expect(result.changed_lines_truncated).toBe(false);
    expect(result.length_before).toBe(body.length);
    expect(result.length_after).toBe(body.length - 'beta line'.length + 'BETA replaced'.length);

    const stored = await callTool<NoteResult>(client, 'read_note', { note_id: note.id });
    expect(stored.body).toBe('alpha one\nBETA replaced\ngamma three');
  });

  it('batch replacements apply every pair to the original body', async () => {
    const body = 'first target here\nmiddle line\nsecond target here';
    const note = await createFixtureNote(body);

    const result = await callTool<ReplaceInNoteResult>(client, 'replace_in_note', {
      note_id: note.id,
      replacements: [
        { old_text: 'first target here', new_text: 'first DONE' },
        { old_text: 'second target here', new_text: 'second DONE' },
      ],
    });

    expect(result.line_start).toBe(1);
    expect(result.line_end).toBe(3);
    expect(result.changed_lines).toEqual([
      { line: 1, text: 'first DONE' },
      { line: 3, text: 'second DONE' },
    ]);
    expect(result.affected_lines).toEqual([1, 3]);
    expect(result.affected_lines_total).toBe(2);
    expect(result.changed_lines_truncated).toBe(false);

    const stored = await callTool<NoteResult>(client, 'read_note', { note_id: note.id });
    expect(stored.body).toBe('first DONE\nmiddle line\nsecond DONE');
  });

  it('replace_all replaces every occurrence of old_text', async () => {
    const body = 'foo A\nbarfoo B\nbaz foo';
    const note = await createFixtureNote(body);

    const result = await callTool<ReplaceInNoteResult>(client, 'replace_in_note', {
      note_id: note.id,
      old_text: 'foo',
      new_text: 'qux',
      replace_all: true,
    });

    expect(result.changed_lines).toEqual([
      { line: 1, text: 'qux A' },
      { line: 2, text: 'barqux B' },
      { line: 3, text: 'baz qux' },
    ]);
    expect(result.affected_lines).toEqual([1, 2, 3]);

    const stored = await callTool<NoteResult>(client, 'read_note', { note_id: note.id });
    expect(stored.body).toBe('qux A\nbarqux B\nbaz qux');
  });

  it('deletion with empty new_text reports the deletion-point line', async () => {
    const body = 'hello world\nsecond line';
    const note = await createFixtureNote(body);

    const result = await callTool<ReplaceInNoteResult>(client, 'replace_in_note', {
      note_id: note.id,
      old_text: 'world',
      new_text: '',
    });

    expect(result.line_start).toBe(1);
    expect(result.line_end).toBe(1);
    expect(result.changed_lines).toEqual([{ line: 1, text: 'hello ' }]);
    expect(result.affected_lines).toEqual([1]);

    const stored = await callTool<NoteResult>(client, 'read_note', { note_id: note.id });
    expect(stored.body).toBe('hello \nsecond line');
  });

  it('expected_updated_time mismatch returns an error and writes nothing', async () => {
    const body = 'original body text';
    const note = await createFixtureNote(body);
    const read = await callTool<NoteResult>(client, 'read_note', { note_id: note.id });
    expect(typeof read.updated_time).toBe('number');

    const result = (await client.callTool({
      name: 'replace_in_note',
      arguments: {
        note_id: note.id,
        old_text: 'original',
        new_text: 'CHANGED',
        expected_updated_time: (read.updated_time as number) + 1,
      },
    })) as unknown as CallToolResult;

    expect(result.isError).toBe(true);
    const text = result.content?.[0]?.type === 'text' ? result.content[0].text : '';
    expect(text).toContain('expected_updated_time mismatch');

    const stored = await callTool<NoteResult>(client, 'read_note', { note_id: note.id });
    expect(stored.body).toBe(body);
    expect(stored.updated_time).toBe(read.updated_time);
  });
});
