/**
 * Pure text/line helpers for partial note editing (`replace_in_note`) and
 * line-oriented reading (`read_note_lines`).
 *
 * Line model (POSIX): lines are separated by `\n`; a trailing newline is a
 * terminator and does not create an extra empty line. A trailing `\r` (CRLF)
 * is stripped from each line's text for display and matching.
 */

export type LineEnding = '\n' | '\r\n';

export interface BodyLine {
  /** 1-based line number */
  number: number;
  /** Line text without trailing newline or `\r` */
  text: string;
  /** Character offset in the raw body where the line starts */
  start: number;
  /** Character offset in the raw body where the line text ends (exclusive) */
  end: number;
}

export interface SpanEdit {
  /** Start offset in the original body (inclusive) */
  start: number;
  /** End offset in the original body (exclusive) */
  end: number;
  /** Replacement text */
  newText: string;
}

export interface ChangedLine {
  line: number;
  text: string;
}

export interface ReplacementOutcome {
  body: string;
  changedLines: ChangedLine[];
  lineStart: number;
  lineEnd: number;
}

/**
 * Determine the body's line-ending style: CRLF iff the body contains `\r\n`
 * and no lone `\n`; otherwise LF (including mixed bodies and bodies without
 * newlines).
 */
export function detectLineEnding(body: string): LineEnding {
  let sawCRLF = false;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\n') {
      if (i > 0 && body[i - 1] === '\r') {
        sawCRLF = true;
      } else {
        return '\n';
      }
    }
  }
  return sawCRLF ? '\r\n' : '\n';
}

/**
 * Normalise input text to the body's line-ending style.
 * - CRLF body: LF-only input becomes CRLF; existing CRLF is unchanged.
 * - LF body: CRLF becomes LF.
 */
export function alignLineEndings(text: string, style: LineEnding): string {
  if (style === '\r\n') {
    return text.replace(/\r?\n/g, '\r\n');
  }
  return text.replace(/\r\n/g, '\n');
}

/**
 * Split a body into POSIX lines. `""` yields `[]`; a trailing newline does not
 * create an extra empty line; a trailing `\r` (CRLF) is excluded from `text`.
 */
export function getBodyLines(body: string): BodyLine[] {
  const lines: BodyLine[] = [];
  let start = 0;
  let number = 1;

  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\n') {
      let end = i;
      if (end > start && body[end - 1] === '\r') end--;
      lines.push({ number: number++, text: body.slice(start, end), start, end });
      start = i + 1;
    }
  }

  if (start < body.length) {
    let end = body.length;
    if (end > start && body[end - 1] === '\r') end--;
    lines.push({ number, text: body.slice(start, end), start, end });
  }

  return lines;
}

/**
 * Find all occurrences of `needle` in `haystack`, scanning left-to-right and
 * advancing past each match (non-overlapping).
 */
export function findOccurrences(haystack: string, needle: string): number[] {
  const positions: number[] = [];
  if (needle.length === 0) return positions;

  let from = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    positions.push(idx);
    from = idx + needle.length;
  }
  return positions;
}

/**
 * 1-based line number containing `offset` (last line whose start <= offset),
 * clamped to >= 1. Returns 1 for an empty line list.
 */
export function lineNumberAtOffset(
  lines: readonly BodyLine[],
  bodyLength: number,
  offset: number,
): number {
  if (lines.length === 0) return 1;
  const clamped = Math.max(0, Math.min(offset, bodyLength));
  let result = 1;
  for (const line of lines) {
    if (line.start <= clamped) result = line.number;
    else break;
  }
  return result;
}

/**
 * Apply non-overlapping edits (expressed as offsets into `originalBody`) and
 * compute the replacement outcome in the new body.
 */
export function applySpanEdits(
  originalBody: string,
  edits: readonly SpanEdit[],
): ReplacementOutcome {
  if (edits.length === 0) {
    return { body: originalBody, changedLines: [], lineStart: 1, lineEnd: 1 };
  }

  const sorted = [...edits].sort((a, b) => a.start - b.start);
  let newBody = '';
  let cursor = 0;
  let delta = 0;
  const newStarts: number[] = [];

  for (const edit of sorted) {
    newBody += originalBody.slice(cursor, edit.start);
    newStarts.push(edit.start + delta);
    newBody += edit.newText;
    delta += edit.newText.length - (edit.end - edit.start);
    cursor = edit.end;
  }
  newBody += originalBody.slice(cursor);

  const newLines = getBodyLines(newBody);
  const oldLines = sorted.some((edit) => edit.newText.length === 0)
    ? getBodyLines(originalBody)
    : null;
  const changedSet = new Set<number>();
  let lineStart = Number.POSITIVE_INFINITY;
  let lineEnd = 0;

  sorted.forEach((edit, index) => {
    const newStart = newStarts[index];
    if (edit.newText.length === 0) {
      const line = lineNumberAtOffset(newLines, newBody.length, newStart);
      lineStart = Math.min(lineStart, line);
      lineEnd = Math.max(lineEnd, line);
      if (oldLines) {
        // Report the deletion-point line unless the deletion removes the line
        // entirely (content plus its newline consumed, or last line with no
        // newline); otherwise the line survives emptied or merged.
        const oldLine = oldLines[lineNumberAtOffset(oldLines, originalBody.length, edit.start) - 1];
        const wholeLineRemoved =
          oldLine !== undefined &&
          edit.start === oldLine.start &&
          edit.end >= oldLine.end &&
          (edit.end > oldLine.end || edit.end >= originalBody.length);
        if (!wholeLineRemoved && newLines[line - 1] !== undefined) {
          changedSet.add(line);
        }
      }
      return;
    }

    const newEnd = newStart + edit.newText.length;
    const first = lineNumberAtOffset(newLines, newBody.length, newStart);
    const last = lineNumberAtOffset(newLines, newBody.length, newEnd - 1);
    lineStart = Math.min(lineStart, first);
    lineEnd = Math.max(lineEnd, last);
    for (let n = first; n <= last; n++) changedSet.add(n);
  });

  if (!Number.isFinite(lineStart)) {
    lineStart = 1;
    lineEnd = 1;
  }

  const changedLines: ChangedLine[] = [...changedSet]
    .sort((a, b) => a - b)
    .map((line) => ({ line, text: newLines[line - 1]?.text ?? '' }));

  return { body: newBody, changedLines, lineStart, lineEnd };
}

export interface LineEntry {
  line: number;
  text: string;
}

export interface LineBlock {
  lines: LineEntry[];
}

export interface CappedLineOutput {
  blocks: LineBlock[];
  nextStartLine?: number;
}

/**
 * Emit candidate lines (given as 1-based line numbers grouped into blocks)
 * under a character budget of `text.length + 1` per line. The first candidate
 * line is always emitted even if it alone exceeds the budget (soft cap). When
 * lines are omitted, `nextStartLine` is the first omitted candidate line.
 */
export function capLineBlocks(
  allLines: readonly BodyLine[],
  candidateBlocks: readonly (readonly number[])[],
  maxChars: number,
): CappedLineOutput {
  const flat: { line: number; blockIndex: number }[] = [];
  candidateBlocks.forEach((block, blockIndex) => {
    for (const line of block) flat.push({ line, blockIndex });
  });

  const emittedFlat: { line: number; blockIndex: number }[] = [];
  let budget = 0;
  let firstOmittedIndex: number | undefined;

  for (let i = 0; i < flat.length; i++) {
    const item = flat[i];
    const line = allLines[item.line - 1];
    const cost = line.text.length + 1;
    if (budget + cost > maxChars) {
      if (emittedFlat.length === 0) {
        // Soft cap: always emit the first candidate line so callers make progress.
        emittedFlat.push(item);
        firstOmittedIndex = i + 1 < flat.length ? i + 1 : undefined;
      } else {
        firstOmittedIndex = i;
      }
      break;
    }
    emittedFlat.push(item);
    budget += cost;
  }

  const grouped: { blockIndex: number; lines: LineEntry[] }[] = [];
  for (const item of emittedFlat) {
    const line = allLines[item.line - 1];
    const entry: LineEntry = { line: item.line, text: line.text };
    const last = grouped[grouped.length - 1];
    if (last && last.blockIndex === item.blockIndex) {
      last.lines.push(entry);
    } else {
      grouped.push({ blockIndex: item.blockIndex, lines: [entry] });
    }
  }

  return {
    blocks: grouped.map((group) => ({ lines: group.lines })),
    ...(firstOmittedIndex !== undefined ? { nextStartLine: flat[firstOmittedIndex].line } : {}),
  };
}
