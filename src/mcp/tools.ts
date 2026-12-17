import type { JoplinDataClient } from '../data-client.js';
import type { Logger } from '../logger.js';
import type { SyncManager } from '../sync-manager.js';
import type { Note, Folder, Tag, SearchResult } from '../api-types.js';
import {
  alignLineEndings,
  applySpanEdits,
  capLineBlocks,
  detectLineEnding,
  findOccurrences,
  getBodyLines,
  DEFAULT_MAX_CHANGED_LINES,
  DEFAULT_MAX_CONTEXT_WORDS,
  DEFAULT_MAX_EXCERPT_CHARS,
  type LineBlock,
  type LineEntry,
  type SpanEdit,
} from '../note-text.js';
import {
  findMatchingSections,
  isValidSectionEditPath,
  isValidSectionPath,
  listOutlineSections,
  parseOutline,
  resolveSection,
  resolveSectionEditTarget,
  type SectionSummary,
} from '../markdown-outline.js';

export type { LineBlock, LineEntry } from '../note-text.js';

// =============================================================================
// Result Types
// =============================================================================

export interface ReadMultinoteResult {
  notes: Note[];
  errors: { note_id: string; error: string }[];
}

export interface SilentUpdateResult {
  success: true;
  updated_time: number;
}

export interface EditNoteResult extends SilentUpdateResult {
  length_before: number;
  length_after: number;
}

export interface UpdateNoteSectionResult extends EditNoteResult {
  line_start: number;
  line_end: number;
}

export interface ReplaceInNoteResult {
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

export interface ReadNoteLinesResult {
  updated_time: number;
  total_lines: number;
  blocks: LineBlock[];
  next_start_line?: number;
}

export interface ReadNoteSectionResult {
  section: string;
  title: string;
  updated_time: number;
  total_lines: number;
  line_start?: number;
  line_end?: number;
  blocks: LineBlock[];
  next_start_line?: number;
}

export interface SectionListResult {
  updated_time: number;
  total_lines: number;
  sections: SectionSummary[];
}

// =============================================================================
// Tool Handler Type
// =============================================================================

export interface ToolContext {
  client: JoplinDataClient;
  syncManager?: SyncManager;
  logger: Logger;
  /** Global default for `replace_in_note`'s `max_changed_lines` (`EDIT_MAX_CHANGED_LINES`). */
  editMaxChangedLines?: number;
  /** Global default for `max_context_words` (`EDIT_MAX_CONTEXT_WORDS`). */
  editMaxContextWords?: number;
  /** Global default for `max_excerpt_chars` (`EDIT_MAX_EXCERPT_CHARS`). */
  editMaxExcerptChars?: number;
}

export type ToolHandler<TInput = unknown, TOutput = unknown> = (
  input: TInput,
  ctx: ToolContext,
) => Promise<TOutput>;

// =============================================================================
// Read Tools
// =============================================================================

const NOTE_FIELDS_PAGE = ['id', 'title', 'body', 'created_time', 'updated_time', 'parent_id', 'is_todo', 'todo_due', 'todo_completed', 'source_url'];

export const listNotes: ToolHandler<
  { limit?: number; page?: number },
  { items: Note[]; has_more: boolean }
> = async (input, ctx) => {
  return ctx.client.listNotes(input.limit, input.page, NOTE_FIELDS_PAGE);
};

const NOTE_FIELDS_READ = ['id', 'title', 'body', 'created_time', 'updated_time', 'parent_id', 'is_todo', 'todo_due', 'todo_completed', 'source_url'];

export const listNotebooks: ToolHandler<object, Folder[]> = async (_input, ctx) => {
  return ctx.client.getAllFolders();
};

export const searchNotes: ToolHandler<{ query: string; type?: string }, SearchResult[]> = async (
  input,
  ctx,
) => {
  if (!input.query || input.query.trim().length === 0) {
    throw new Error('searchNotes validation failed: query must be a non-empty string');
  }
  const result = await ctx.client.search({
    query: input.query,
    type: input.type as 'note' | 'folder' | 'tag' | undefined,
  });
  return result.items;
};

export const readNote: ToolHandler<{ note_id: string }, Note> = async (input, ctx) => {
  return ctx.client.getNote(input.note_id, NOTE_FIELDS_READ);
};

export const readNotebook: ToolHandler<{ notebook_id: string }, Folder> = async (input, ctx) => {
  return ctx.client.getFolder(input.notebook_id);
};

export const readMultinote: ToolHandler<{ note_ids: string[] }, ReadMultinoteResult> = async (
  input,
  ctx,
) => {
  const results = await Promise.allSettled(input.note_ids.map((id) => ctx.client.getNote(id, NOTE_FIELDS_READ)));

  const notes: Note[] = [];
  const errors: { note_id: string; error: string }[] = [];

  results.forEach((result, index) => {
    const noteId = input.note_ids[index];
    if (result.status === 'fulfilled') {
      notes.push(result.value);
    } else {
      errors.push({
        note_id: noteId,
        error: result.reason?.message ?? 'Unknown error',
      });
    }
  });

  return { notes, errors };
};

export const readTags: ToolHandler<{ note_id: string }, Tag[]> = async (input, ctx) => {
  const result = await ctx.client.getNoteTags(input.note_id);
  return result.items;
};

export const readNoteLines: ToolHandler<
  {
    note_id: string;
    start_line?: number;
    end_line?: number;
    pattern?: string;
    ignore_case?: boolean;
    around?: number;
    max_chars?: number;
  },
  ReadNoteLinesResult
> = async (input, ctx) => {
  if (
    input.start_line !== undefined &&
    input.end_line !== undefined &&
    input.end_line < input.start_line
  ) {
    throw new Error('end_line must be greater than or equal to start_line');
  }

  const note = await ctx.client.getNote(input.note_id, ['id', 'body', 'updated_time']);
  const body = note.body ?? '';
  const allLines = getBodyLines(body);
  const totalLines = allLines.length;
  const maxChars = input.max_chars ?? 3000;

  const candidateBlocks: number[][] = [];

  if (input.pattern !== undefined) {
    const rangeStart = input.start_line ?? 1;
    const rangeEnd = Math.min(input.end_line ?? totalLines, totalLines);
    if (totalLines > 0 && rangeStart <= rangeEnd) {
      const needle = input.ignore_case ? input.pattern.toLowerCase() : input.pattern;
      const around = input.around ?? 0;
      const matches: number[] = [];
      for (const line of allLines) {
        // A match before rangeStart still qualifies when its context window
        // reaches rangeStart, so resuming at next_start_line keeps the
        // trailing around context of that match.
        if (line.number + around < rangeStart || line.number > rangeEnd) continue;
        const text = input.ignore_case ? line.text.toLowerCase() : line.text;
        if (text.includes(needle)) matches.push(line.number);
      }

      const intervals = matches.map(
        (n): [number, number] => [
          Math.max(rangeStart, n - around),
          Math.min(rangeEnd, n + around),
        ],
      );
      const merged: [number, number][] = [];
      for (const [start, end] of intervals) {
        const last = merged[merged.length - 1];
        if (last && start <= last[1] + 1) {
          last[1] = Math.max(last[1], end);
        } else {
          merged.push([start, end]);
        }
      }
      for (const [start, end] of merged) {
        const block: number[] = [];
        for (let n = start; n <= end; n++) block.push(n);
        candidateBlocks.push(block);
      }
    }
  } else {
    const rangeStart = input.start_line ?? 1;
    const rangeEnd = Math.min(input.end_line ?? totalLines, totalLines);
    if (totalLines > 0 && rangeStart <= rangeEnd) {
      const block: number[] = [];
      for (let n = rangeStart; n <= rangeEnd; n++) block.push(n);
      candidateBlocks.push(block);
    }
  }

  const capped = capLineBlocks(allLines, candidateBlocks, maxChars);
  const result: ReadNoteLinesResult = {
    updated_time: note.updated_time,
    total_lines: totalLines,
    blocks: capped.blocks,
  };

  if (capped.nextStartLine !== undefined) {
    result.next_start_line = capped.nextStartLine;
  }

  return result;
};

export const readNoteSection: ToolHandler<
  { note_id: string; section: string; max_chars?: number },
  ReadNoteSectionResult
> = async (input, ctx) => {
  if (!isValidSectionPath(input.section)) {
    throw new Error(
      `Invalid section path "${input.section}": expected "0" or up to 6 dot-separated non-negative integers without leading zeros (for example "2.1" or "1.0.1")`,
    );
  }

  const note = await ctx.client.getNote(input.note_id, ['id', 'body', 'updated_time']);
  const parsed = parseOutline(note.body ?? '');
  const target = resolveSection(parsed, input.section);
  if (!target) {
    throw new Error(`Section not found: "${input.section}"`);
  }

  const maxChars = input.max_chars ?? 3000;
  const hasLines = target.endLine >= target.startLine;
  const candidateBlocks: number[][] = [];
  if (hasLines) {
    const block: number[] = [];
    for (let line = target.startLine; line <= target.endLine; line++) block.push(line);
    candidateBlocks.push(block);
  }

  const capped = capLineBlocks(parsed.lines, candidateBlocks, maxChars);
  const result: ReadNoteSectionResult = {
    section: target.path,
    title: target.title,
    updated_time: note.updated_time,
    total_lines: parsed.lines.length,
    ...(hasLines ? { line_start: target.startLine, line_end: target.endLine } : {}),
    blocks: capped.blocks,
  };

  if (capped.nextStartLine !== undefined) {
    result.next_start_line = capped.nextStartLine;
  }

  return result;
};

export const listSections: ToolHandler<
  { note_id: string; depth?: number },
  SectionListResult
> = async (input, ctx) => {
  const note = await ctx.client.getNote(input.note_id, ['id', 'body', 'updated_time']);
  const parsed = parseOutline(note.body ?? '');
  return {
    updated_time: note.updated_time,
    total_lines: parsed.lines.length,
    sections: listOutlineSections(parsed, input.depth),
  };
};

export const findSections: ToolHandler<
  { note_id: string; searchtext: string; case_sensitive?: boolean },
  SectionListResult
> = async (input, ctx) => {
  const note = await ctx.client.getNote(input.note_id, ['id', 'body', 'updated_time']);
  const parsed = parseOutline(note.body ?? '');
  const matches = findMatchingSections(parsed, input.searchtext, input.case_sensitive ?? false);
  return {
    updated_time: note.updated_time,
    total_lines: parsed.lines.length,
    sections: matches.map((section) => ({
      path: section.path,
      title: section.title,
      line: section.line,
    })),
  };
};

// =============================================================================
// Write Tools (trigger sync after write)
// =============================================================================

export const createNote: ToolHandler<
  {
    title: string;
    parent_id?: string;
    body?: string;
    author?: string;
    source_url?: string;
    is_todo?: boolean | number;
    todo_due?: number;
  },
  Note
> = async (input, ctx) => {
  const note = await ctx.client.createNote({
    title: input.title,
    parent_id: input.parent_id,
    body: input.body,
    author: input.author,
    source_url: input.source_url,
    is_todo: typeof input.is_todo === 'boolean' ? (input.is_todo ? 1 : 0) : input.is_todo,
    todo_due: input.todo_due,
  });
  if (ctx.syncManager) await ctx.syncManager.triggerSync('create_note');
  return note;
};

export const createFolder: ToolHandler<
  { title: string; parent_id?: string; icon?: string },
  Folder
> = async (input, ctx) => {
  const folder = await ctx.client.createFolder({
    title: input.title,
    parent_id: input.parent_id,
    icon: input.icon,
  });
  if (ctx.syncManager) await ctx.syncManager.triggerSync('create_folder');
  return folder;
};

export const editNote: ToolHandler<
  {
    note_id: string;
    title?: string;
    parent_id?: string;
    body?: string;
    author?: string;
    source_url?: string;
    is_todo?: boolean | number;
    todo_due?: number;
    expected_updated_time?: number;
    silent?: boolean;
  },
  EditNoteResult | SilentUpdateResult
> = async (input, ctx) => {
  const { note_id, expected_updated_time, silent: _omittedSilent, ...rest } = input;
  void _omittedSilent;
  const current = await ctx.client.getNote(note_id, ['id', 'body', 'updated_time']);
  if (
    expected_updated_time !== undefined &&
    current.updated_time !== expected_updated_time
  ) {
    throw new Error(
      `expected_updated_time mismatch: note updated_time is ${current.updated_time}, expected ${expected_updated_time}; no changes written`,
    );
  }
  const lengthBefore = (current.body ?? '').length;
  const lengthAfter = rest.body !== undefined ? rest.body.length : lengthBefore;
  const note = await ctx.client.updateNote(note_id, {
    ...rest,
    is_todo: typeof rest.is_todo === 'boolean' ? (rest.is_todo ? 1 : 0) : rest.is_todo,
  });
  if (ctx.syncManager) await ctx.syncManager.triggerSync('edit_note');
  return {
    success: true,
    updated_time: note.updated_time,
    length_before: lengthBefore,
    length_after: lengthAfter,
  };
};

export const replaceInNote: ToolHandler<
  {
    note_id: string;
    old_text?: string;
    new_text?: string;
    replacements?: { old_text: string; new_text: string }[];
    replace_all?: boolean;
    expected_updated_time?: number;
    silent?: boolean;
    max_changed_lines?: number;
    max_context_words?: number;
    max_excerpt_chars?: number;
  },
  ReplaceInNoteResult | SilentUpdateResult
>= async (input, ctx) => {
  const hasPairFields = input.old_text !== undefined || input.new_text !== undefined;
  const hasBatch = input.replacements !== undefined;

  if (hasPairFields && hasBatch) {
    throw new Error('Provide either old_text/new_text or replacements, not both');
  }
  if (!hasPairFields && !hasBatch) {
    throw new Error('Provide either old_text/new_text or replacements');
  }
  if (hasBatch && input.replace_all === true) {
    throw new Error('replace_all cannot be used with replacements');
  }
  if (hasPairFields && (input.old_text === undefined || input.new_text === undefined)) {
    throw new Error('old_text and new_text must both be provided');
  }

  const note = await ctx.client.getNote(input.note_id, ['id', 'body', 'updated_time']);

  if (
    input.expected_updated_time !== undefined &&
    note.updated_time !== input.expected_updated_time
  ) {
    throw new Error(
      `expected_updated_time mismatch: note updated_time is ${note.updated_time}, expected ${input.expected_updated_time}; no changes written`,
    );
  }

  const originalBody = note.body ?? '';
  const style = detectLineEnding(originalBody);

  const pairs: { oldText: string; newText: string }[] = [];
  if (hasBatch && input.replacements) {
    input.replacements.forEach((replacement, index) => {
      const oldText = alignLineEndings(replacement.old_text, style);
      const newText = alignLineEndings(replacement.new_text, style);
      if (oldText === newText) {
        throw new Error(`replacements[${index}]: old_text equals new_text`);
      }
      pairs.push({ oldText, newText });
    });
  } else {
    const oldText = alignLineEndings(input.old_text as string, style);
    const newText = alignLineEndings(input.new_text as string, style);
    if (oldText === newText) {
      throw new Error('old_text equals new_text');
    }
    pairs.push({ oldText, newText });
  }

  const edits: SpanEdit[] = [];

  if (hasBatch) {
    const spans: { start: number; end: number; newText: string; index: number }[] = [];
    pairs.forEach((pair, index) => {
      const positions = findOccurrences(originalBody, pair.oldText);
      if (positions.length === 0) {
        throw new Error(`replacements[${index}]: old_text not found in note body`);
      }
      if (positions.length > 1) {
        throw new Error(
          `replacements[${index}]: old_text occurs ${positions.length} times in note body; batch replacements require exactly one occurrence`,
        );
      }
      spans.push({
        start: positions[0],
        end: positions[0] + pair.oldText.length,
        newText: pair.newText,
        index,
      });
    });

    spans.sort((a, b) => a.start - b.start);
    for (let i = 1; i < spans.length; i++) {
      if (spans[i].start < spans[i - 1].end) {
        throw new Error(
          `replacements[${spans[i - 1].index}] and replacements[${spans[i].index}] overlap in note body; no changes written`,
        );
      }
    }

    for (const span of spans) {
      edits.push({ start: span.start, end: span.end, newText: span.newText });
    }
  } else {
    const pair = pairs[0];
    const positions = findOccurrences(originalBody, pair.oldText);
    if (positions.length === 0) {
      throw new Error('old_text not found in note body');
    }
    if (positions.length > 1 && input.replace_all !== true) {
      throw new Error(
        `old_text occurs ${positions.length} times in note body; add surrounding context or set replace_all: true`,
      );
    }
    for (const position of positions) {
      edits.push({ start: position, end: position + pair.oldText.length, newText: pair.newText });
    }
  }

  const outcome = applySpanEdits(originalBody, edits, {
    maxChangedLines:
      input.max_changed_lines ??
      ctx.editMaxChangedLines ??
      DEFAULT_MAX_CHANGED_LINES,
    maxContextWords:
      input.max_context_words ??
      ctx.editMaxContextWords ??
      DEFAULT_MAX_CONTEXT_WORDS,
    maxExcerptChars:
      input.max_excerpt_chars ??
      ctx.editMaxExcerptChars ??
      DEFAULT_MAX_EXCERPT_CHARS,
  });

  await ctx.client.updateNote(input.note_id, { body: outcome.body });

  const stored = await ctx.client.getNote(input.note_id, ['id', 'body', 'updated_time']);
  if ((stored.body ?? '') !== outcome.body) {
    throw new Error(
      're-read verification failed: stored body does not match expected body; the note may have been modified concurrently',
    );
  }

  if (ctx.syncManager) await ctx.syncManager.triggerSync('replace_in_note');

  if (input.silent === true) {
    return {
      success: true,
      updated_time: stored.updated_time,
      length_before: originalBody.length,
      length_after: outcome.body.length,
    };
  }

  return {
    success: true,
    updated_time: stored.updated_time,
    line_start: outcome.lineStart,
    line_end: outcome.lineEnd,
    length_before: originalBody.length,
    length_after: outcome.body.length,
    changed_lines: outcome.changedLines,
    affected_lines: outcome.affectedLines,
    affected_lines_total: outcome.affectedLines.length,
    changed_lines_truncated: outcome.changedLinesTruncated,
  };
};

export const updateNoteSection: ToolHandler<
  {
    note_id: string;
    section: string;
    content: string;
    expected_updated_time?: number;
    silent?: boolean;
  },
  UpdateNoteSectionResult | SilentUpdateResult
> = async (input, ctx) => {
  if (!isValidSectionEditPath(input.section)) {
    throw new Error(
      `Invalid section path "${input.section}": expected "0" or up to 6 dot-separated non-negative integers without leading zeros (for example "2.1" or "1.0.1"), optionally with a trailing ".0" for heading own content`,
    );
  }

  const note = await ctx.client.getNote(input.note_id, ['id', 'body', 'updated_time']);

  if (
    input.expected_updated_time !== undefined &&
    note.updated_time !== input.expected_updated_time
  ) {
    throw new Error(
      `expected_updated_time mismatch: note updated_time is ${note.updated_time}, expected ${input.expected_updated_time}; no changes written`,
    );
  }

  const originalBody = note.body ?? '';
  const parsed = parseOutline(originalBody);
  const target = resolveSectionEditTarget(parsed, input.section);
  if (!target) {
    throw new Error(`Section not found: "${input.section}"`);
  }

  const style = detectLineEnding(originalBody);
  const replacement = alignLineEndings(input.content, style);
  const lines = parsed.lines;
  const lineCount = lines.length;
  const hasRange = target.endLine >= target.startLine;
  const edits: SpanEdit[] = [];

  if (hasRange) {
    const start = lines[target.startLine - 1].start;
    const endsAtEof = target.endLine === lineCount;
    let end: number;
    let newText: string;

    if (endsAtEof) {
      end = originalBody.length;
      const hadTrailingEol = originalBody.endsWith('\n');
      if (replacement.length === 0) {
        newText = '';
      } else if (hadTrailingEol && !replacement.endsWith(style)) {
        newText = replacement + style;
      } else {
        newText = replacement;
      }
    } else {
      end = lines[target.endLine].start;
      if (replacement.length === 0) {
        newText = '';
      } else {
        newText = replacement.endsWith(style) ? replacement : replacement + style;
      }
    }

    edits.push({ start, end, newText });
  } else if (replacement.length > 0) {
    if (target.ownContentOnly && target.headingLine !== undefined) {
      const heading = target.headingLine;
      if (heading < lineCount) {
        const offset = lines[heading].start;
        const newText = replacement.endsWith(style) ? replacement : replacement + style;
        edits.push({ start: offset, end: offset, newText });
      } else {
        const hadTrailingEol = originalBody.endsWith('\n');
        const offset = originalBody.length;
        if (hadTrailingEol) {
          const newText = replacement.endsWith(style) ? replacement : replacement + style;
          edits.push({ start: offset, end: offset, newText });
        } else {
          edits.push({ start: offset, end: offset, newText: style + replacement });
        }
      }
    } else if (lineCount === 0) {
      edits.push({ start: 0, end: originalBody.length, newText: replacement });
    } else {
      const newText = replacement.endsWith(style) ? replacement : replacement + style;
      edits.push({ start: 0, end: 0, newText });
    }
  }

  const outcome = applySpanEdits(originalBody, edits, { maxChangedLines: 0, maxContextWords: 0 });

  await ctx.client.updateNote(input.note_id, { body: outcome.body });

  const stored = await ctx.client.getNote(input.note_id, ['id', 'body', 'updated_time']);
  if ((stored.body ?? '') !== outcome.body) {
    throw new Error(
      're-read verification failed: stored body does not match expected body; the note may have been modified concurrently',
    );
  }

  if (ctx.syncManager) await ctx.syncManager.triggerSync('update_note_section');

  if (input.silent === true) {
    return {
      success: true,
      updated_time: stored.updated_time,
      length_before: originalBody.length,
      length_after: outcome.body.length,
    };
  }

  return {
    success: true,
    updated_time: stored.updated_time,
    line_start: outcome.lineStart,
    line_end: outcome.lineEnd,
    length_before: originalBody.length,
    length_after: outcome.body.length,
  };
};

export const editFolder: ToolHandler<
  { folder_id: string; title?: string; parent_id?: string; icon?: string },
  Folder
> = async (input, ctx) => {
  const { folder_id, ...rest } = input;
  const folder = await ctx.client.updateFolder(folder_id, rest);
  if (ctx.syncManager) await ctx.syncManager.triggerSync('edit_folder');
  return folder;
};

export const createTag: ToolHandler<{ title: string }, Tag> = async (input, ctx) => {
  const tag = await ctx.client.createTag({ title: input.title });
  if (ctx.syncManager) await ctx.syncManager.triggerSync('create_tag');
  return tag;
};

export const tagNote: ToolHandler<
  { note_id: string; tag_id: string },
  { id: string; note_id: string; tag_id: string }
> = async (input, ctx) => {
  const result = await ctx.client.tagNote(input.note_id, input.tag_id);
  if (ctx.syncManager) await ctx.syncManager.triggerSync('tag_note');
  return {
    id: result.id,
    note_id: input.note_id,
    tag_id: input.tag_id,
  };
};

export const untagNote: ToolHandler<
  { note_id: string; tag_id: string },
  { success: boolean }
> = async (input, ctx) => {
  await ctx.client.untagNote(input.note_id, input.tag_id);
  if (ctx.syncManager) await ctx.syncManager.triggerSync('untag_note');
  return { success: true };
};

// =============================================================================
// Delete Tools
// =============================================================================

export const deleteNote: ToolHandler<{ note_id: string }, { success: boolean }> = async (
  input,
  ctx,
) => {
  await ctx.client.deleteNote(input.note_id);
  if (ctx.syncManager) await ctx.syncManager.triggerSync('delete_note');
  return { success: true };
};

export const deleteFolder: ToolHandler<{ folder_id: string }, { success: boolean }> = async (
  input,
  ctx,
) => {
  await ctx.client.deleteFolder(input.folder_id);
  if (ctx.syncManager) await ctx.syncManager.triggerSync('delete_folder');
  return { success: true };
};

// =============================================================================
// Sync Tool
// =============================================================================

export const sync: ToolHandler<object, { status: string; lastSyncTime: string | null }> = async (
  _input,
  ctx,
) => {
  if (ctx.syncManager) {
    await ctx.syncManager.triggerSync('manual');
    return {
      status: ctx.syncManager.getSyncStatus(),
      lastSyncTime: ctx.syncManager.getLastSyncTime()?.toISOString() ?? null,
    };
  }
  return {
    status: 'Sync is handled automatically on a schedule by the container entrypoint.',
    lastSyncTime: null,
  };
};
