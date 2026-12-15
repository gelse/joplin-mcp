import { describe, it, expect } from 'vitest';
import {
  alignLineEndings,
  applySpanEdits,
  detectLineEnding,
  findOccurrences,
  getBodyLines,
  lineNumberAtOffset,
} from '../src/note-text.js';

describe('detectLineEnding', () => {
  it('returns LF for LF-only bodies', () => {
    expect(detectLineEnding('a\nb\n')).toBe('\n');
  });

  it('returns CRLF for CRLF-only bodies', () => {
    expect(detectLineEnding('a\r\nb\r\n')).toBe('\r\n');
  });

  it('returns LF for mixed bodies', () => {
    expect(detectLineEnding('a\r\nb\n')).toBe('\n');
  });

  it('returns LF for single-line and empty bodies', () => {
    expect(detectLineEnding('abc')).toBe('\n');
    expect(detectLineEnding('')).toBe('\n');
    expect(detectLineEnding('a\rb')).toBe('\n');
  });
});

describe('alignLineEndings', () => {
  it('converts LF to CRLF for CRLF bodies and leaves CRLF unchanged', () => {
    expect(alignLineEndings('a\nb', '\r\n')).toBe('a\r\nb');
    expect(alignLineEndings('a\r\nb', '\r\n')).toBe('a\r\nb');
    expect(alignLineEndings('single', '\r\n')).toBe('single');
  });

  it('converts CRLF to LF for LF bodies and leaves LF unchanged', () => {
    expect(alignLineEndings('a\r\nb', '\n')).toBe('a\nb');
    expect(alignLineEndings('a\nb', '\n')).toBe('a\nb');
    expect(alignLineEndings('single', '\n')).toBe('single');
  });
});

describe('getBodyLines', () => {
  it('returns no lines for an empty body', () => {
    expect(getBodyLines('')).toEqual([]);
  });

  it('treats a trailing newline as a terminator, not an extra line', () => {
    const lines = getBodyLines('a\nb\n');
    expect(lines).toEqual([
      { number: 1, text: 'a', start: 0, end: 1 },
      { number: 2, text: 'b', start: 2, end: 3 },
    ]);
  });

  it('keeps internal blank lines', () => {
    const lines = getBodyLines('a\n\n');
    expect(lines).toEqual([
      { number: 1, text: 'a', start: 0, end: 1 },
      { number: 2, text: '', start: 2, end: 2 },
    ]);
  });

  it('handles a final line without a trailing newline', () => {
    const lines = getBodyLines('a\nb');
    expect(lines).toEqual([
      { number: 1, text: 'a', start: 0, end: 1 },
      { number: 2, text: 'b', start: 2, end: 3 },
    ]);
  });

  it('handles a single newline as one empty line', () => {
    expect(getBodyLines('\n')).toEqual([{ number: 1, text: '', start: 0, end: 0 }]);
  });

  it('strips CR from CRLF bodies from line text', () => {
    const lines = getBodyLines('a\r\nb\r\n');
    expect(lines).toEqual([
      { number: 1, text: 'a', start: 0, end: 1 },
      { number: 2, text: 'b', start: 3, end: 4 },
    ]);
  });

  it('strips a trailing CR from a final line without newline', () => {
    expect(getBodyLines('a\r')).toEqual([{ number: 1, text: 'a', start: 0, end: 1 }]);
  });
});

describe('findOccurrences', () => {
  it('finds non-overlapping occurrences left to right', () => {
    expect(findOccurrences('hello world', 'o')).toEqual([4, 7]);
    expect(findOccurrences('aaaa', 'aa')).toEqual([0, 2]);
    expect(findOccurrences('aaa', 'aa')).toEqual([0]);
  });

  it('returns an empty array when absent or needle empty', () => {
    expect(findOccurrences('abc', 'z')).toEqual([]);
    expect(findOccurrences('abc', '')).toEqual([]);
  });
});

describe('lineNumberAtOffset', () => {
  const lines = getBodyLines('a\nb\nc');

  it('maps offsets to 1-based line numbers', () => {
    expect(lineNumberAtOffset(lines, 5, 0)).toBe(1);
    expect(lineNumberAtOffset(lines, 5, 1)).toBe(1);
    expect(lineNumberAtOffset(lines, 5, 2)).toBe(2);
    expect(lineNumberAtOffset(lines, 5, 3)).toBe(2);
    expect(lineNumberAtOffset(lines, 5, 4)).toBe(3);
    expect(lineNumberAtOffset(lines, 5, 5)).toBe(3);
  });

  it('returns 1 for an empty line list', () => {
    expect(lineNumberAtOffset([], 0, 0)).toBe(1);
  });
});

describe('applySpanEdits', () => {
  it('replaces text on one line and reports the changed line', () => {
    const outcome = applySpanEdits('a\nb\nc', [{ start: 2, end: 3, newText: 'B' }]);
    expect(outcome.body).toBe('a\nB\nc');
    expect(outcome.changedLines).toEqual([{ line: 2, text: 'B' }]);
    expect(outcome.lineStart).toBe(2);
    expect(outcome.lineEnd).toBe(2);
  });

  it('reports all lines covered by multi-line replacement text', () => {
    const outcome = applySpanEdits('a\nb\nc\n', [{ start: 2, end: 3, newText: 'x\ny' }]);
    expect(outcome.body).toBe('a\nx\ny\nc\n');
    expect(outcome.changedLines).toEqual([
      { line: 2, text: 'x' },
      { line: 3, text: 'y' },
    ]);
    expect(outcome.lineStart).toBe(2);
    expect(outcome.lineEnd).toBe(3);
  });

  it('does not count a following line when replacement text ends in a newline', () => {
    const outcome = applySpanEdits('a\nb', [{ start: 2, end: 3, newText: 'x\n' }]);
    expect(outcome.body).toBe('a\nx\n');
    expect(outcome.changedLines).toEqual([{ line: 2, text: 'x' }]);
    expect(outcome.lineStart).toBe(2);
    expect(outcome.lineEnd).toBe(2);
  });

  it('collapses bounds and returns no changed lines for a deletion', () => {
    const outcome = applySpanEdits('a\nb\nc', [{ start: 2, end: 4, newText: '' }]);
    expect(outcome.body).toBe('a\nc');
    expect(outcome.changedLines).toEqual([]);
    expect(outcome.lineStart).toBe(2);
    expect(outcome.lineEnd).toBe(2);
  });

  it('clamps deletion bounds when deleting at end of body', () => {
    const outcome = applySpanEdits('a\nb', [{ start: 2, end: 3, newText: '' }]);
    expect(outcome.body).toBe('a\n');
    expect(outcome.changedLines).toEqual([]);
    expect(outcome.lineStart).toBe(1);
    expect(outcome.lineEnd).toBe(1);
  });

  it('reports the deletion-point line for a partial mid-line deletion', () => {
    const outcome = applySpanEdits('hello world\nsecond line', [{ start: 6, end: 11, newText: '' }]);
    expect(outcome.body).toBe('hello \nsecond line');
    expect(outcome.lineStart).toBe(1);
    expect(outcome.lineEnd).toBe(1);
    expect(outcome.changedLines).toEqual([{ line: 1, text: 'hello ' }]);
  });

  it('reports an emptied line when a content-only deletion leaves an empty line', () => {
    const outcome = applySpanEdits('a\nb\nc', [{ start: 2, end: 3, newText: '' }]);
    expect(outcome.body).toBe('a\n\nc');
    expect(outcome.lineStart).toBe(2);
    expect(outcome.lineEnd).toBe(2);
    expect(outcome.changedLines).toEqual([{ line: 2, text: '' }]);
  });

  it('reports the merged line when a deletion removes the only newline', () => {
    const outcome = applySpanEdits('ab\ncd', [{ start: 2, end: 3, newText: '' }]);
    expect(outcome.body).toBe('abcd');
    expect(outcome.lineStart).toBe(1);
    expect(outcome.lineEnd).toBe(1);
    expect(outcome.changedLines).toEqual([{ line: 1, text: 'abcd' }]);
  });

  it('reports both the deletion-point line and the replacement line for a mixed batch', () => {
    const outcome = applySpanEdits('hello world\nsecond line\nthird line', [
      { start: 6, end: 11, newText: '' },
      { start: 24, end: 29, newText: 'THIRD' },
    ]);
    expect(outcome.body).toBe('hello \nsecond line\nTHIRD line');
    expect(outcome.lineStart).toBe(1);
    expect(outcome.lineEnd).toBe(3);
    expect(outcome.changedLines).toEqual([
      { line: 1, text: 'hello ' },
      { line: 3, text: 'THIRD line' },
    ]);
  });

  it('reports min/max bounds and sparse changed lines for batch edits', () => {
    const outcome = applySpanEdits('one\ntwo\nthree\nfour', [
      { start: 0, end: 3, newText: 'ONE' },
      { start: 14, end: 18, newText: 'FOUR' },
    ]);
    expect(outcome.body).toBe('ONE\ntwo\nthree\nFOUR');
    expect(outcome.changedLines).toEqual([
      { line: 1, text: 'ONE' },
      { line: 4, text: 'FOUR' },
    ]);
    expect(outcome.lineStart).toBe(1);
    expect(outcome.lineEnd).toBe(4);
  });
});
