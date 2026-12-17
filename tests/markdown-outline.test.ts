import { describe, it, expect } from 'vitest';
import {
  findMatchingSections,
  isValidSectionEditPath,
  isValidSectionPath,
  listOutlineSections,
  parseOutline,
  resolveSection,
  resolveSectionEditTarget,
} from '../src/markdown-outline.js';

const headingSummary = (body: string) =>
  parseOutline(body).headings.map(({ line, level, path, title }) => ({
    line,
    level,
    path,
    title,
  }));

const WORKED_EXAMPLE = [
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

describe('parseOutline — ATX heading scanner', () => {
  it.each([
    ['# H1', 1, 'H1'],
    ['## H2', 2, 'H2'],
    ['### H3', 3, 'H3'],
    ['#### H4', 4, 'H4'],
    ['##### H5', 5, 'H5'],
    ['###### H6', 6, 'H6'],
    [' # One leading space', 1, 'One leading space'],
    ['  ## Two leading spaces', 2, 'Two leading spaces'],
    ['   ### Three leading spaces', 3, 'Three leading spaces'],
    ['#\tTab separator', 1, 'Tab separator'],
    ['#   Extra title spacing   ', 1, 'Extra title spacing'],
    ['# Title\t', 1, 'Title'],
    ['# Title #', 1, 'Title'],
    ['## Title ###', 2, 'Title'],
    ['# Title\t##', 1, 'Title'],
    ['## Title# ', 2, 'Title#'],
    ['## Title ## extra', 2, 'Title ## extra'],
    ['# Title # #', 1, 'Title #'],
    ['# Title # not closing', 1, 'Title # not closing'],
    ['# Title ##   ', 1, 'Title'],
    ['#', 1, ''],
    ['##', 2, ''],
    ['###   ', 3, ''],
    ['##\t##', 2, ''],
    ['# #', 1, ''],
    ['#  #  #  ', 1, '#'],
    ['# Title \\# escaped hash', 1, 'Title \\# escaped hash'],
  ])('parses %j as level %i with title %j', (line, level, title) => {
    const path = [...Array<number>(level - 1).fill(0), 1].join('.');
    expect(headingSummary(line)).toEqual([{ line: 1, level, path, title }]);
  });

  it.each([
    ['####### Seven hashes', 'seven hashes'],
    ['#NoSpace', 'no space after hash'],
    ['##NoSpace', 'no space after two hashes'],
    ['#1 numeric suffix', 'no space before number'],
    ['    # Four-space indent', 'four-space indented code'],
    ['\t# Tab indent', 'tab indent'],
    ['\\# Escaped hash', 'backslash before hash'],
    ['  \\# Indented escaped hash', 'indented escaped hash'],
    ['Title\n=====', 'setext h1 underline'],
    ['Title\n-----', 'setext h2 underline'],
    ['> # Blockquoted', 'blockquote'],
    [' > # Indented blockquoted', 'indented blockquote'],
    ['- # List item', 'dash list item'],
    ['* # List item', 'star list item'],
    ['+ # List item', 'plus list item'],
    ['1. # Ordered list item', 'ordered list item'],
    ['some text # not heading', 'hash in middle'],
    ['', 'empty line'],
  ])('does not treat %j as a heading (%s)', (body) => {
    expect(headingSummary(body)).toEqual([]);
  });

  it('strips CR from CRLF lines before matching headings and titles', () => {
    const parsed = parseOutline('# Title\r\n## Sub\r\nbody\r\n### End\r\n');
    expect(parsed.headings.map(({ line, level, title }) => ({ line, level, title }))).toEqual([
      { line: 1, level: 1, title: 'Title' },
      { line: 2, level: 2, title: 'Sub' },
      { line: 4, level: 3, title: 'End' },
    ]);
    expect(parsed.lines.map((line) => line.text)).toEqual(['# Title', '## Sub', 'body', '### End']);
  });

  it('recognises only ATX headings (setext underline is part of the previous content)', () => {
    const parsed = parseOutline('Heading one\n===========\n\nHeading two\n-----------\n');
    expect(parsed.headings).toEqual([]);
    expect(parsed.sections).toHaveLength(1);
    expect(parsed.sections[0]).toMatchObject({
      path: '0',
      startLine: 1,
      endLine: 5,
      ownedStartLine: 1,
      ownedEndLine: 5,
    });
  });
});

describe('parseOutline — fenced code blocks', () => {
  it('ignores headings inside a backtick fence', () => {
    const body = '```\n# inside\n## also inside\n```\n# after';
    expect(headingSummary(body)).toEqual([{ line: 5, level: 1, path: '1', title: 'after' }]);
  });

  it('ignores headings inside a tilde fence', () => {
    const body = '~~~\n# inside\n~~~\n# after';
    expect(headingSummary(body)).toEqual([{ line: 4, level: 1, path: '1', title: 'after' }]);
  });

  it('accepts fences indented up to 3 spaces', () => {
    const body = '   ```\n# inside\n   ```\n# after';
    expect(headingSummary(body)).toEqual([{ line: 4, level: 1, path: '1', title: 'after' }]);
  });

  it('requires a closing fence at least as long as the opening fence', () => {
    const body = '````\n```\n# inside\n````\n# after';
    expect(headingSummary(body)).toEqual([{ line: 5, level: 1, path: '1', title: 'after' }]);
  });

  it('allows a longer closing fence', () => {
    const body = '```\n# inside\n````\n# after';
    expect(headingSummary(body)).toEqual([{ line: 4, level: 1, path: '1', title: 'after' }]);
  });

  it('requires the closing fence to use the same character', () => {
    const body = '```\n~~~\n# inside\n~~~\n```\n# after';
    expect(headingSummary(body)).toEqual([{ line: 6, level: 1, path: '1', title: 'after' }]);
  });

  it('skips a tilde fence containing backticks', () => {
    const body = '~~~\n```\n# inside\n~~~\n# after';
    expect(headingSummary(body)).toEqual([{ line: 5, level: 1, path: '1', title: 'after' }]);
  });

  it('treats a fence with no closing fence as running to EOF', () => {
    const body = '# before\n```\n# inside\n# still inside';
    expect(headingSummary(body)).toEqual([{ line: 1, level: 1, path: '1', title: 'before' }]);
  });

  it('does not close on a line with trailing non-whitespace text', () => {
    const body = '```\n# inside\n``` js\n# still inside\n```\n# after';
    expect(headingSummary(body)).toEqual([{ line: 6, level: 1, path: '1', title: 'after' }]);
  });

  it('does not close on a shorter fence', () => {
    const body = '~~~~\n# inside\n~~~\n# still inside\n~~~~\n# after';
    expect(headingSummary(body)).toEqual([{ line: 6, level: 1, path: '1', title: 'after' }]);
  });

  it('does not close on a fence indented more than 3 spaces', () => {
    const body = '```\n# inside\n    ```\n# still inside\n```\n# after';
    expect(headingSummary(body)).toEqual([{ line: 6, level: 1, path: '1', title: 'after' }]);
  });

  it('does not open a backtick fence when the info string contains a backtick', () => {
    const body = '```foo`bar\n# heading';
    expect(headingSummary(body)).toEqual([{ line: 2, level: 1, path: '1', title: 'heading' }]);
  });

  it('opens a tilde fence whose info string contains a backtick', () => {
    const body = '~~~foo`bar\n# inside\n~~~\n# after';
    expect(headingSummary(body)).toEqual([{ line: 4, level: 1, path: '1', title: 'after' }]);
  });

  it('treats a fence with an info string but no closer as running to EOF', () => {
    const body = '```js\n# inside\n# still inside';
    expect(headingSummary(body)).toEqual([]);
  });

  it('treats a heading line containing backticks as a heading, not a fence', () => {
    const body = '# ``` not a fence\n# after';
    expect(headingSummary(body)).toEqual([
      { line: 1, level: 1, path: '1', title: '``` not a fence' },
      { line: 2, level: 1, path: '2', title: 'after' },
    ]);
  });

  it('resumes heading detection after a closing fence', () => {
    const body = '```\n# hidden\n```\n## visible\n';
    expect(headingSummary(body)).toEqual([{ line: 4, level: 2, path: '0.1', title: 'visible' }]);
  });
});

describe('parseOutline — outline paths', () => {
  it('assigns the worked example from issue #51', () => {
    expect(headingSummary(WORKED_EXAMPLE)).toEqual([
      { line: 3, level: 1, path: '1', title: 'The first chapter' },
      { line: 5, level: 1, path: '2', title: 'The second chapter' },
      { line: 7, level: 2, path: '2.1', title: 'Some sub-chapter' },
      { line: 9, level: 3, path: '2.1.1', title: 'some h2 chapter' },
      { line: 11, level: 3, path: '2.1.2', title: 'Another h2 chapter' },
      { line: 13, level: 2, path: '2.2', title: 'And back to h1 chapter' },
      { line: 15, level: 3, path: '2.2.1', title: 'Yuppiduh' },
      { line: 17, level: 1, path: '3', title: 'End of document' },
    ]);
  });

  it('uses 0 placeholders for skipped heading levels', () => {
    const body = ['# A', '### B', '### C', '## D', '### E', '#### F', '# G', '## H'].join('\n');
    expect(headingSummary(body)).toEqual([
      { line: 1, level: 1, path: '1', title: 'A' },
      { line: 2, level: 3, path: '1.0.1', title: 'B' },
      { line: 3, level: 3, path: '1.0.2', title: 'C' },
      { line: 4, level: 2, path: '1.1', title: 'D' },
      { line: 5, level: 3, path: '1.1.1', title: 'E' },
      { line: 6, level: 4, path: '1.1.1.1', title: 'F' },
      { line: 7, level: 1, path: '2', title: 'G' },
      { line: 8, level: 2, path: '2.1', title: 'H' },
    ]);
  });

  it('handles documents starting with ## or ###', () => {
    const body = ['## First', '### Sub', '## Second', '# Root', '## Child', '### Deep'].join('\n');
    expect(headingSummary(body)).toEqual([
      { line: 1, level: 2, path: '0.1', title: 'First' },
      { line: 2, level: 3, path: '0.1.1', title: 'Sub' },
      { line: 3, level: 2, path: '0.2', title: 'Second' },
      { line: 4, level: 1, path: '1', title: 'Root' },
      { line: 5, level: 2, path: '1.1', title: 'Child' },
      { line: 6, level: 3, path: '1.1.1', title: 'Deep' },
    ]);

    const deepStart = ['### Deep', '#### Deeper', '### Deep2', '# Top'].join('\n');
    expect(headingSummary(deepStart)).toEqual([
      { line: 1, level: 3, path: '0.0.1', title: 'Deep' },
      { line: 2, level: 4, path: '0.0.1.1', title: 'Deeper' },
      { line: 3, level: 3, path: '0.0.2', title: 'Deep2' },
      { line: 4, level: 1, path: '1', title: 'Top' },
    ]);
  });

  it('counts only real sibling headings when zeros represent skipped levels', () => {
    const body = ['# A', '### B', '## C', '### D', '# E', '## F'].join('\n');
    expect(headingSummary(body).map((heading) => heading.path)).toEqual([
      '1',
      '1.0.1',
      '1.1',
      '1.1.1',
      '2',
      '2.1',
    ]);
  });

  it('resets child counters when a new parent subtree starts', () => {
    const body = ['# A', '## X', '## Y', '# B', '## X', '## Y', '### Z'].join('\n');
    expect(headingSummary(body).map((heading) => heading.path)).toEqual([
      '1',
      '1.1',
      '1.2',
      '2',
      '2.1',
      '2.2',
      '2.2.1',
    ]);
  });
});

describe('parseOutline — sections, spans and owned lines', () => {
  it('computes preamble, heading spans and owned lines for the worked example', () => {
    const parsed = parseOutline(WORKED_EXAMPLE);
    expect(parsed.lines).toHaveLength(18);
    expect(
      parsed.sections.map(
        ({ path, title, level, line, startLine, endLine, ownedStartLine, ownedEndLine }) => ({
          path,
          title,
          level,
          line,
          startLine,
          endLine,
          ownedStartLine,
          ownedEndLine,
        }),
      ),
    ).toEqual([
      {
        path: '0',
        title: '',
        level: 0,
        line: 1,
        startLine: 1,
        endLine: 2,
        ownedStartLine: 1,
        ownedEndLine: 2,
      },
      {
        path: '1',
        title: 'The first chapter',
        level: 1,
        line: 3,
        startLine: 3,
        endLine: 4,
        ownedStartLine: 3,
        ownedEndLine: 4,
      },
      {
        path: '2',
        title: 'The second chapter',
        level: 1,
        line: 5,
        startLine: 5,
        endLine: 16,
        ownedStartLine: 5,
        ownedEndLine: 6,
      },
      {
        path: '2.1',
        title: 'Some sub-chapter',
        level: 2,
        line: 7,
        startLine: 7,
        endLine: 12,
        ownedStartLine: 7,
        ownedEndLine: 8,
      },
      {
        path: '2.1.1',
        title: 'some h2 chapter',
        level: 3,
        line: 9,
        startLine: 9,
        endLine: 10,
        ownedStartLine: 9,
        ownedEndLine: 10,
      },
      {
        path: '2.1.2',
        title: 'Another h2 chapter',
        level: 3,
        line: 11,
        startLine: 11,
        endLine: 12,
        ownedStartLine: 11,
        ownedEndLine: 12,
      },
      {
        path: '2.2',
        title: 'And back to h1 chapter',
        level: 2,
        line: 13,
        startLine: 13,
        endLine: 16,
        ownedStartLine: 13,
        ownedEndLine: 14,
      },
      {
        path: '2.2.1',
        title: 'Yuppiduh',
        level: 3,
        line: 15,
        startLine: 15,
        endLine: 16,
        ownedStartLine: 15,
        ownedEndLine: 16,
      },
      {
        path: '3',
        title: 'End of document',
        level: 1,
        line: 17,
        startLine: 17,
        endLine: 18,
        ownedStartLine: 17,
        ownedEndLine: 18,
      },
    ]);
  });

  it('ends a section before the next heading of the same or higher level', () => {
    const parsed = parseOutline('# A\n## B\n# C');
    const byPath = Object.fromEntries(parsed.sections.map((section) => [section.path, section]));
    expect(byPath['1']).toMatchObject({
      startLine: 1,
      endLine: 2,
      ownedStartLine: 1,
      ownedEndLine: 1,
    });
    expect(byPath['1.1']).toMatchObject({
      startLine: 2,
      endLine: 2,
      ownedStartLine: 2,
      ownedEndLine: 2,
    });
    expect(byPath['2']).toMatchObject({
      startLine: 3,
      endLine: 3,
      ownedStartLine: 3,
      ownedEndLine: 3,
    });
    expect(byPath['0']).toMatchObject({
      startLine: 1,
      endLine: 0,
      ownedStartLine: 1,
      ownedEndLine: 0,
    });
  });

  it('represents the preamble as empty when the document starts with a heading or is empty', () => {
    const startsWithHeading = parseOutline('# A\nbody');
    expect(startsWithHeading.sections[0]).toMatchObject({
      path: '0',
      startLine: 1,
      endLine: 0,
      ownedStartLine: 1,
      ownedEndLine: 0,
    });

    const empty = parseOutline('');
    expect(empty.lines).toEqual([]);
    expect(empty.headings).toEqual([]);
    expect(empty.sections).toEqual([
      {
        path: '0',
        title: '',
        level: 0,
        line: 1,
        startLine: 1,
        endLine: 0,
        ownedStartLine: 1,
        ownedEndLine: 0,
      },
    ]);
  });

  it('treats a note without headings as one preamble section', () => {
    const parsed = parseOutline('line one\nline two\n');
    expect(parsed.headings).toEqual([]);
    expect(parsed.sections).toEqual([
      {
        path: '0',
        title: '',
        level: 0,
        line: 1,
        startLine: 1,
        endLine: 2,
        ownedStartLine: 1,
        ownedEndLine: 2,
      },
    ]);
  });

  it('keeps heading-only sections to a single line when no body follows', () => {
    const parsed = parseOutline('# A\n## B\n## C\n');
    const byPath = Object.fromEntries(parsed.sections.map((section) => [section.path, section]));
    expect(byPath['1']).toMatchObject({
      startLine: 1,
      endLine: 3,
      ownedStartLine: 1,
      ownedEndLine: 1,
    });
    expect(byPath['1.1']).toMatchObject({
      startLine: 2,
      endLine: 2,
      ownedStartLine: 2,
      ownedEndLine: 2,
    });
    expect(byPath['1.2']).toMatchObject({
      startLine: 3,
      endLine: 3,
      ownedStartLine: 3,
      ownedEndLine: 3,
    });
  });
});

describe('isValidSectionPath', () => {
  it.each(['0', '1', '2.1', '1.0.1', '0.1', '0.0.1', '0.0', '6.5.4.3.2.1', '123.456'])(
    'accepts %j',
    (path) => {
      expect(isValidSectionPath(path)).toBe(true);
    },
  );

  it.each([
    '',
    ' ',
    ' 1',
    '1 ',
    '01',
    '00',
    '1.01',
    '1.',
    '.1',
    '1..2',
    'a',
    '1.a',
    'a.1',
    '-1',
    '+1',
    '1,2',
    '1-2',
    '0x1',
    '1.2.3.4.5.6.7',
    '1\n2',
  ])('rejects %j', (path) => {
    expect(isValidSectionPath(path)).toBe(false);
  });
});

describe('resolveSection', () => {
  it('returns the preamble for exact "0"', () => {
    const parsed = parseOutline(WORKED_EXAMPLE);
    expect(resolveSection(parsed, '0')).toEqual(parsed.sections[0]);
  });

  it('returns heading sections by path', () => {
    const parsed = parseOutline(WORKED_EXAMPLE);
    expect(resolveSection(parsed, '2.2')).toMatchObject({
      path: '2.2',
      title: 'And back to h1 chapter',
      level: 2,
      startLine: 13,
      endLine: 16,
    });
    expect(resolveSection(parsed, '2.1.1')).toMatchObject({ title: 'some h2 chapter' });
  });

  it('returns the whole note as preamble "0" when there are no headings', () => {
    const parsed = parseOutline('just text\nmore text');
    expect(resolveSection(parsed, '0')).toMatchObject({
      path: '0',
      title: '',
      startLine: 1,
      endLine: 2,
    });
  });

  it('returns undefined for synthetic, out-of-range and malformed paths', () => {
    const parsed = parseOutline(WORKED_EXAMPLE);
    expect(resolveSection(parsed, '1.0')).toBeUndefined();
    expect(resolveSection(parsed, '0.0')).toBeUndefined();
    expect(resolveSection(parsed, '2.3')).toBeUndefined();
    expect(resolveSection(parsed, '9')).toBeUndefined();
    expect(resolveSection(parsed, '02.1')).toBeUndefined();
  });
});

describe('listOutlineSections', () => {
  it('lists headings in document order including line numbers and excludes the preamble', () => {
    const parsed = parseOutline(WORKED_EXAMPLE);
    expect(listOutlineSections(parsed)).toEqual([
      { path: '1', title: 'The first chapter', line: 3 },
      { path: '2', title: 'The second chapter', line: 5 },
      { path: '2.1', title: 'Some sub-chapter', line: 7 },
      { path: '2.1.1', title: 'some h2 chapter', line: 9 },
      { path: '2.1.2', title: 'Another h2 chapter', line: 11 },
      { path: '2.2', title: 'And back to h1 chapter', line: 13 },
      { path: '2.2.1', title: 'Yuppiduh', line: 15 },
      { path: '3', title: 'End of document', line: 17 },
    ]);
  });

  it('filters by path depth (heading level), including skipped-level paths', () => {
    const parsed = parseOutline(WORKED_EXAMPLE);
    expect(listOutlineSections(parsed, 1).map((s) => s.path)).toEqual(['1', '2', '3']);
    expect(listOutlineSections(parsed, 2).map((s) => s.path)).toEqual([
      '1',
      '2',
      '2.1',
      '2.2',
      '3',
    ]);
    expect(listOutlineSections(parsed, 6).map((s) => s.path)).toEqual(
      parsed.headings.map((h) => h.path),
    );

    const skipped = parseOutline(
      ['## Intro', '### Detail', '# A', '### Skipped', '## B'].join('\n'),
    );
    expect(listOutlineSections(skipped, 1).map((s) => s.path)).toEqual(['1']);
    expect(listOutlineSections(skipped, 2).map((s) => s.path)).toEqual(['0.1', '1', '1.1']);
    expect(listOutlineSections(skipped, 3).map((s) => s.path)).toEqual([
      '0.1',
      '0.1.1',
      '1',
      '1.0.1',
      '1.1',
    ]);
  });

  it('returns an empty list for notes without headings', () => {
    expect(listOutlineSections(parseOutline('body only'))).toEqual([]);
    expect(listOutlineSections(parseOutline(''))).toEqual([]);
  });
});

describe('findMatchingSections', () => {
  const fixture = [
    'preamble alpha here',
    '# Alpha Parent',
    'parent body beta',
    '## Child gamma',
    'child body delta',
    '## Child second',
    'second body beta',
    '# Other',
    'other body gamma',
  ].join('\n');

  const pathsAndLines = (body: string, searchtext: string, caseSensitive?: boolean) =>
    findMatchingSections(parseOutline(body), searchtext, caseSensitive).map(
      ({ path, title, line }) => ({
        path,
        title,
        line,
      }),
    );

  it('matches section headings and own body text, returning document order', () => {
    expect(pathsAndLines(WORKED_EXAMPLE, 'chapter')).toEqual([
      { path: '1', title: 'The first chapter', line: 3 },
      { path: '2', title: 'The second chapter', line: 5 },
      { path: '2.1', title: 'Some sub-chapter', line: 7 },
      { path: '2.1.1', title: 'some h2 chapter', line: 9 },
      { path: '2.1.2', title: 'Another h2 chapter', line: 11 },
      { path: '2.2', title: 'And back to h1 chapter', line: 13 },
    ]);

    expect(pathsAndLines(WORKED_EXAMPLE, 'deep two')).toEqual([
      { path: '2.1.2', title: 'Another h2 chapter', line: 11 },
    ]);
  });

  it('includes the searchable preamble "0" with empty title and line 1, before headings', () => {
    expect(pathsAndLines(fixture, 'alpha')).toEqual([
      { path: '0', title: '', line: 1 },
      { path: '1', title: 'Alpha Parent', line: 2 },
    ]);
  });

  it('attributes body text to the most-specific section only', () => {
    // beta is owned by parent (line 3) and second child (line 7), not the first child.
    expect(pathsAndLines(fixture, 'beta')).toEqual([
      { path: '1', title: 'Alpha Parent', line: 2 },
      { path: '1.2', title: 'Child second', line: 6 },
    ]);
    // gamma is in the first child heading and in Other's body, never attributed to parent.
    expect(pathsAndLines(fixture, 'gamma')).toEqual([
      { path: '1.1', title: 'Child gamma', line: 4 },
      { path: '2', title: 'Other', line: 8 },
    ]);
    expect(pathsAndLines(WORKED_EXAMPLE, 'yup body')).toEqual([
      { path: '2.2.1', title: 'Yuppiduh', line: 15 },
    ]);
  });

  it('searches the heading line as written, including markdown markers', () => {
    expect(pathsAndLines(fixture, '##')).toEqual([
      { path: '1.1', title: 'Child gamma', line: 4 },
      { path: '1.2', title: 'Child second', line: 6 },
    ]);
    expect(pathsAndLines(fixture, '# Alpha')).toEqual([
      { path: '1', title: 'Alpha Parent', line: 2 },
    ]);
  });

  it('returns each matching section at most once despite repeated occurrences', () => {
    const body = '# Section\nneedle needle needle\nneedle again';
    expect(pathsAndLines(body, 'needle')).toEqual([{ path: '1', title: 'Section', line: 1 }]);
  });

  it('matches case-insensitively by default and honours case_sensitive=true', () => {
    expect(pathsAndLines(fixture, 'alpha')).toEqual([
      { path: '0', title: '', line: 1 },
      { path: '1', title: 'Alpha Parent', line: 2 },
    ]);
    expect(pathsAndLines(fixture, 'alpha', false)).toEqual([
      { path: '0', title: '', line: 1 },
      { path: '1', title: 'Alpha Parent', line: 2 },
    ]);
    expect(pathsAndLines(fixture, 'alpha', true)).toEqual([{ path: '0', title: '', line: 1 }]);

    const unicodeBody = '# Überblick\nüber alles';
    expect(pathsAndLines(unicodeBody, 'ÜBER')).toEqual([
      { path: '1', title: 'Überblick', line: 1 },
    ]);
    expect(pathsAndLines(unicodeBody, 'ÜBER', true)).toEqual([]);
  });

  it('matches phrases spanning line breaks within a section but not across section boundaries', () => {
    const body = ['# Intro', 'alpha', 'beta', '## Child', 'gamma', 'delta'].join('\n');
    expect(pathsAndLines(body, 'alpha\nbeta')).toEqual([{ path: '1', title: 'Intro', line: 1 }]);
    // "beta\n## Child" crosses from the parent's owned lines into the child heading.
    expect(pathsAndLines(body, 'beta\n## Child')).toEqual([]);
    // "gamma\ndelta" is fully inside the child's owned lines.
    expect(pathsAndLines(body, 'gamma\ndelta')).toEqual([{ path: '1.1', title: 'Child', line: 4 }]);
  });

  it('finds matches in a note without headings via preamble "0"', () => {
    expect(pathsAndLines('hello needle world\nsecond line', 'needle')).toEqual([
      { path: '0', title: '', line: 1 },
    ]);
    expect(pathsAndLines('hello needle world', 'missing')).toEqual([]);
  });

  it('does not match an empty preamble before a leading heading', () => {
    const body = '# Heading\nalpha';
    expect(pathsAndLines(body, 'alpha')).toEqual([{ path: '1', title: 'Heading', line: 1 }]);
    expect(pathsAndLines(body, '###')).toEqual([]);
  });

  it('ignores headings inside fenced code blocks for matching and section ownership', () => {
    const body = ['# Real', '```', '# fake', 'secret-code', '```', 'body text'].join('\n');
    expect(pathsAndLines(body, 'secret-code')).toEqual([{ path: '1', title: 'Real', line: 1 }]);
    expect(pathsAndLines(body, 'fake')).toEqual([{ path: '1', title: 'Real', line: 1 }]);
    expect(listOutlineSections(parseOutline(body))).toEqual([
      { path: '1', title: 'Real', line: 1 },
    ]);
  });

  it('returns an empty list for an empty or whitespace search string', () => {
    expect(findMatchingSections(parseOutline(fixture), '')).toEqual([]);
  });
});

describe('section edit addressing', () => {
  it('accepts normal paths plus the trailing .0 own-content form and rejects malformed paths', () => {
    for (const path of ['0', '1', '2.1', '1.0.1', '1.0', '2.1.0', '1.0.0.0.0.1.0']) {
      expect(isValidSectionEditPath(path)).toBe(true);
    }
    for (const path of ['', '.0', '1.', '01', '1.0.0.0.0.1.0.0', '1.00', '1.a', 'x']) {
      expect(isValidSectionEditPath(path)).toBe(false);
    }
  });

  it('resolves preamble and whole-section targets', () => {
    const parsed = parseOutline(WORKED_EXAMPLE);

    expect(resolveSectionEditTarget(parsed, '0')).toEqual({
      path: '0',
      title: '',
      ownContentOnly: false,
      startLine: 1,
      endLine: 2,
    });
    expect(resolveSectionEditTarget(parsed, '2')).toEqual({
      path: '2',
      title: 'The second chapter',
      ownContentOnly: false,
      startLine: 5,
      endLine: 16,
    });
    expect(resolveSectionEditTarget(parsed, '2.2')).toEqual({
      path: '2.2',
      title: 'And back to h1 chapter',
      ownContentOnly: false,
      startLine: 13,
      endLine: 16,
    });
  });

  it('resolves trailing .0 targets to the heading own body lines', () => {
    const parsed = parseOutline(WORKED_EXAMPLE);

    expect(resolveSectionEditTarget(parsed, '1.0')).toEqual({
      path: '1.0',
      title: 'The first chapter',
      ownContentOnly: true,
      startLine: 4,
      endLine: 4,
      headingLine: 3,
    });
    expect(resolveSectionEditTarget(parsed, '2.0')).toEqual({
      path: '2.0',
      title: 'The second chapter',
      ownContentOnly: true,
      startLine: 6,
      endLine: 6,
      headingLine: 5,
    });
    expect(resolveSectionEditTarget(parsed, '2.2.0')).toEqual({
      path: '2.2.0',
      title: 'And back to h1 chapter',
      ownContentOnly: true,
      startLine: 14,
      endLine: 14,
      headingLine: 13,
    });
  });

  it('reports an empty own-content range when a heading is followed directly by a sub-heading or EOF', () => {
    const parsed = parseOutline('# Parent\n## Child\nbody');
    expect(resolveSectionEditTarget(parsed, '1.0')).toEqual({
      path: '1.0',
      title: 'Parent',
      ownContentOnly: true,
      startLine: 2,
      endLine: 1,
      headingLine: 1,
    });

    const eof = parseOutline('# Only');
    expect(resolveSectionEditTarget(eof, '1.0')).toEqual({
      path: '1.0',
      title: 'Only',
      ownContentOnly: true,
      startLine: 2,
      endLine: 1,
      headingLine: 1,
    });
  });

  it('reports an empty preamble range before a leading heading or in an empty note', () => {
    expect(resolveSectionEditTarget(parseOutline('# Heading'), '0')).toEqual({
      path: '0',
      title: '',
      ownContentOnly: false,
      startLine: 1,
      endLine: 0,
    });
    expect(resolveSectionEditTarget(parseOutline(''), '0')).toEqual({
      path: '0',
      title: '',
      ownContentOnly: false,
      startLine: 1,
      endLine: 0,
    });
  });

  it('returns undefined for absent paths, absent own-content prefixes and synthetic 0.0', () => {
    const parsed = parseOutline(WORKED_EXAMPLE);
    for (const path of ['9', '9.0', '1.9.0', '0.0', '1.0.0']) {
      expect(resolveSectionEditTarget(parsed, path)).toBeUndefined();
    }
  });
});
