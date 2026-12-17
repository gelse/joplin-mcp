/**
 * Pure markdown heading/outline helpers shared by the section-reading tools
 * (`read_note_section`, `list_sections`, `find_sections`).
 *
 * Supported heading rules (ATX-only scanner, no external parser):
 * - 0-3 leading spaces, 1-6 `#`, then a space/tab or end of line.
 * - Leading/trailing spaces and tabs are trimmed from the title; optional
 *   closing hashes preceded by a space/tab are stripped.
 * - A line with only hashes is an empty heading.
 * - Escaped `\#` is not a heading.
 * - Backtick and tilde fenced code blocks (3+ chars, up to 3 leading spaces)
 *   are skipped, including unclosed fences to EOF.
 * - Setext headings and headings inside blockquotes/lists are not supported.
 */

import { getBodyLines, type BodyLine } from './note-text.js';

export interface OutlineHeading {
  /** 1-based heading line number */
  line: number;
  /** Raw markdown heading level (1-6) */
  level: number;
  /** Heading text with leading/trailing whitespace and closing hashes stripped */
  title: string;
  /** Outline path, e.g. "1", "2.1", "1.0.1" */
  path: string;
}

export interface SectionInfo {
  /** "0" for the preamble, otherwise the heading's outline path */
  path: string;
  /** Heading title, or "" for the preamble */
  title: string;
  /** Heading level, or 0 for the preamble */
  level: number;
  /** 1-based heading line number (preamble: 1) */
  line: number;
  /** 1-based first line of the section span (inclusive) */
  startLine: number;
  /** 1-based last line of the section span (inclusive); < startLine when empty */
  endLine: number;
  /** 1-based first line owned by this section (inclusive) */
  ownedStartLine: number;
  /** 1-based last line owned by this section (inclusive); < startLine when empty */
  ownedEndLine: number;
}

export interface ParsedOutline {
  lines: BodyLine[];
  headings: OutlineHeading[];
  /** Preamble first (path "0"), then heading sections in document order */
  sections: SectionInfo[];
}

export interface SectionSummary {
  path: string;
  title: string;
  line: number;
}

interface FenceState {
  char: '`' | '~';
  length: number;
}

const FENCE_OPENER = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSER = /^( {0,3})(`{3,}|~{3,})[ \t]*$/;
const ATX_HEADING = /^( {0,3})(#{1,6})(?=[ \t]|$)(.*)$/;
const SECTION_COMPONENT = /^(?:0|[1-9][0-9]*)$/;

function matchFenceOpener(text: string): FenceState | null {
  const match = FENCE_OPENER.exec(text);
  if (!match) return null;
  const fence = match[2];
  const char = fence[0] as '`' | '~';
  const info = match[3];
  // CommonMark: a backtick fence's info string may not contain a backtick.
  if (char === '`' && info.includes('`')) return null;
  return { char, length: fence.length };
}

function isFenceCloser(text: string, fence: FenceState): boolean {
  const match = FENCE_CLOSER.exec(text);
  if (!match) return false;
  const run = match[2];
  return run[0] === fence.char && run.length >= fence.length;
}

function parseAtxHeading(text: string): { level: number; title: string } | null {
  const match = ATX_HEADING.exec(text);
  if (!match) return null;

  const level = match[2].length;
  let content = match[3].replace(/^[ \t]+/, '').replace(/[ \t]+$/, '');
  // Optional closing sequence of #s (preceded by start-of-content or whitespace).
  content = content.replace(/(?:^|[ \t]+)#+$/, '').replace(/[ \t]+$/, '');
  return { level, title: content };
}

function assignOutlinePaths(headings: OutlineHeading[]): void {
  const stack: OutlineHeading[] = [];
  const siblingCounters = new Map<string, number>();

  for (const heading of headings) {
    while (stack.length > 0 && stack[stack.length - 1].level >= heading.level) {
      stack.pop();
    }

    const prefix: number[] = [];
    for (let level = 1; level < heading.level; level++) {
      const ancestor = stack.find((candidate) => candidate.level === level);
      if (ancestor) {
        const components = ancestor.path.split('.');
        prefix.push(Number(components[components.length - 1]));
      } else {
        prefix.push(0);
      }
    }

    const prefixKey = prefix.join('.');
    const siblingNumber = (siblingCounters.get(prefixKey) ?? 0) + 1;
    siblingCounters.set(prefixKey, siblingNumber);
    heading.path = [...prefix, siblingNumber].join('.');
    stack.push(heading);
  }
}

function buildSections(totalLines: number, headings: OutlineHeading[]): SectionInfo[] {
  const spanEnds = new Array<number>(headings.length).fill(totalLines);
  const stack: number[] = [];

  for (let i = 0; i < headings.length; i++) {
    const heading = headings[i];
    while (stack.length > 0 && headings[stack[stack.length - 1]].level >= heading.level) {
      const previous = stack.pop() as number;
      spanEnds[previous] = heading.line - 1;
    }
    stack.push(i);
  }

  const preambleEnd = headings.length > 0 ? headings[0].line - 1 : totalLines;
  const sections: SectionInfo[] = [
    {
      path: '0',
      title: '',
      level: 0,
      line: 1,
      startLine: 1,
      endLine: preambleEnd,
      ownedStartLine: 1,
      ownedEndLine: preambleEnd,
    },
  ];

  headings.forEach((heading, index) => {
    const nextHeading = headings[index + 1];
    const ownedEnd = nextHeading ? nextHeading.line - 1 : totalLines;
    sections.push({
      path: heading.path,
      title: heading.title,
      level: heading.level,
      line: heading.line,
      startLine: heading.line,
      endLine: spanEnds[index],
      ownedStartLine: heading.line,
      ownedEndLine: ownedEnd,
    });
  });

  return sections;
}

/** Parse a markdown body into lines, headings, outline paths and sections. */
export function parseOutline(body: string): ParsedOutline {
  const lines = getBodyLines(body);
  const headings: OutlineHeading[] = [];
  let fence: FenceState | null = null;

  for (const line of lines) {
    if (fence) {
      if (isFenceCloser(line.text, fence)) fence = null;
      continue;
    }

    const opener = matchFenceOpener(line.text);
    if (opener) {
      fence = opener;
      continue;
    }

    const heading = parseAtxHeading(line.text);
    if (heading) {
      headings.push({
        line: line.number,
        level: heading.level,
        title: heading.title,
        path: '',
      });
    }
  }

  assignOutlinePaths(headings);
  const sections = buildSections(lines.length, headings);
  return { lines, headings, sections };
}

/** Validate the syntax of a section path ("0" or 1-6 dot-separated components). */
export function isValidSectionPath(path: string): boolean {
  if (path === '0') return true;
  const parts = path.split('.');
  if (parts.length < 1 || parts.length > 6) return false;
  return parts.every((part) => SECTION_COMPONENT.test(part));
}

/** Look up a section by path; returns undefined for syntactically valid paths with no heading. */
export function resolveSection(parsed: ParsedOutline, path: string): SectionInfo | undefined {
  if (path === '0') return parsed.sections[0];
  return parsed.sections.find((section) => section.level > 0 && section.path === path);
}

/**
 * Validate an edit-addressing path: the normal section syntax plus a trailing
 * `.0` own-content form (e.g. `1.0`, `2.1.0`). The extra component allows the
 * own-content form of a level-6 heading path (7 components total).
 */
export function isValidSectionEditPath(path: string): boolean {
  if (isValidSectionPath(path)) return true;
  const parts = path.split('.');
  if (parts.length !== 7 || parts[6] !== '0') return false;
  return isValidSectionPath(parts.slice(0, 6).join('.'));
}

export interface SectionEditTarget {
  /** Resolved edit path as supplied by the caller */
  path: string;
  /** Heading title, or "" for the preamble */
  title: string;
  /** True when a trailing `.0` selects only the heading's own body (heading line excluded) */
  ownContentOnly: boolean;
  /** 1-based first line to replace (inclusive); > endLine when the range is empty */
  startLine: number;
  /** 1-based last line to replace (inclusive) */
  endLine: number;
  /** Heading line for own-content targets (used when the own-content range is empty) */
  headingLine?: number;
}

/**
 * Resolve an update target. `"0"` is the preamble; a real heading path selects
 * the whole section including descendants; a heading path suffixed with `.0`
 * selects only that heading's own body lines (excluding the heading line and
 * any descendant sections).
 */
export function resolveSectionEditTarget(
  parsed: ParsedOutline,
  path: string,
): SectionEditTarget | undefined {
  if (path === '0') {
    const preamble = parsed.sections[0];
    return {
      path: '0',
      title: '',
      ownContentOnly: false,
      startLine: preamble.startLine,
      endLine: preamble.endLine,
    };
  }

  if (path.endsWith('.0')) {
    const prefix = path.slice(0, -2);
    const heading = parsed.sections.find((section) => section.level > 0 && section.path === prefix);
    if (!heading) return undefined;
    return {
      path,
      title: heading.title,
      ownContentOnly: true,
      startLine: heading.line + 1,
      endLine: heading.ownedEndLine,
      headingLine: heading.line,
    };
  }

  const section = resolveSection(parsed, path);
  if (!section || section.level === 0) return undefined;
  return {
    path,
    title: section.title,
    ownContentOnly: false,
    startLine: section.startLine,
    endLine: section.endLine,
  };
}

/** List heading sections in document order, optionally capped by path depth (= heading level). */
export function listOutlineSections(parsed: ParsedOutline, depth?: number): SectionSummary[] {
  return parsed.headings
    .filter((heading) => depth === undefined || heading.level <= depth)
    .map((heading) => ({ path: heading.path, title: heading.title, line: heading.line }));
}

function ownedText(parsed: ParsedOutline, section: SectionInfo): string {
  if (section.ownedEndLine < section.ownedStartLine) return '';
  return parsed.lines
    .slice(section.ownedStartLine - 1, section.ownedEndLine)
    .map((line) => line.text)
    .join('\n');
}

/**
 * Find sections whose most-specific owned text contains `searchtext`
 * (plain substring; case-insensitive unless `caseSensitive` is true).
 */
export function findMatchingSections(
  parsed: ParsedOutline,
  searchtext: string,
  caseSensitive = false,
): SectionInfo[] {
  if (searchtext.length === 0) return [];
  const needle = caseSensitive ? searchtext : searchtext.toLowerCase();

  return parsed.sections.filter((section) => {
    const text = ownedText(parsed, section);
    if (text.length === 0) return false;
    const haystack = caseSensitive ? text : text.toLowerCase();
    return haystack.includes(needle);
  });
}
