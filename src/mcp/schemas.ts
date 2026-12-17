import { z } from 'zod';

// Shared Joplin ID validator: 32-character hex string
const joplinId = z.string().regex(/^[0-9a-f]{32}$/, 'Expected 32-character hex ID');

// Helper: Joplin CLI uses 0/1 for booleans, but we accept both
const booleanNum = z.union([z.boolean(), z.number().transform((n) => n !== 0)]).optional();

// Schema for the JSON icon object format used by Joplin's Data API
const IconObjectSchema = z.object({
  emoji: z.string(),
  name: z.string(),
  type: z.number(),
});

// Icon must be empty/omitted OR a valid JSON icon object string
const iconSchema = z
  .string()
  .max(100)
  .optional()
  .refine(
    (val) => {
      if (val === undefined || val === '') return true;
      try {
        const parsed = JSON.parse(val);
        return IconObjectSchema.safeParse(parsed).success;
      } catch {
        return false;
      }
    },
    {
      message:
        'Icon must be empty or a JSON object string with emoji, name, and type fields (e.g. {"emoji":"🧙","name":"mage","type":1})',
    },
  );

// === list_notes ===
export const ListNotesSchema = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('Maximum number of notes to return (1-100)'),
  page: z.number().int().min(1).optional().describe('Page number for pagination'),
});

// === list_notebooks ===
export const ListNotebooksSchema = z.object({});

// === search_notes ===
export const SearchNotesSchema = z.object({
  query: z.string().min(1).max(1000).describe('Search query string'),
  type: z.enum(['note', 'folder', 'tag']).optional().describe('Filter by item type'),
});

// === read_note ===
export const ReadNoteSchema = z.object({
  note_id: joplinId.describe('The ID of the note to read'),
});

// === read_notebook ===
export const ReadNotebookSchema = z.object({
  notebook_id: joplinId.describe('The ID of the notebook/folder to read'),
});

// === read_multinote ===
export const ReadMultinoteSchema = z.object({
  note_ids: z.array(joplinId).describe('Array of note IDs to read'),
});

// === read_tags ===
export const ReadTagsSchema = z.object({
  note_id: joplinId.describe('The ID of the note to get tags for'),
});

// === create_note ===
export const CreateNoteSchema = z.object({
  title: z.string().min(1).max(500).describe('Note title'),
  parent_id: joplinId.describe('Parent notebook/folder ID'),
  body: z.string().max(1_000_000).optional().describe('Note body content (markdown)'),
  author: z.string().max(200).optional(),
  source_url: z.string().url().optional(),
  is_todo: booleanNum.describe('Whether this note is a todo'),
  todo_due: z.number().optional().describe('Todo due date (unix timestamp in ms)'),
});

// === create_folder ===
export const CreateFolderSchema = z.object({
  title: z.string().min(1).max(500).describe('Folder/notebook title'),
  parent_id: joplinId.optional().describe('Parent folder ID'),
  icon: iconSchema.describe(
    'Icon as JSON object string (e.g. {"emoji":"🧙","name":"mage","type":1})',
  ),
});

// === edit_note ===
export const EditNoteSchema = z.object({
  note_id: joplinId.describe('The ID of the note to edit'),
  title: z.string().max(500).optional(),
  parent_id: joplinId.optional(),
  body: z.string().max(1_000_000).optional(),
  author: z.string().max(200).optional(),
  source_url: z.string().url().optional(),
  is_todo: booleanNum,
  todo_due: z.number().optional(),
  expected_updated_time: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Optional optimistic-concurrency guard: refuse to write unless the note updated_time matches',
    ),
  silent: z
    .boolean()
    .optional()
    .describe(
      'Accepted for consistency with the other note update tools; edit_note already returns only { success, updated_time, length_before, length_after }',
    ),
});

// === replace_in_note ===
const ReplacePairSchema = z.object({
  old_text: z.string().min(1).max(1_000_000),
  new_text: z.string().max(1_000_000),
});

export const ReplaceInNoteSchema = z.object({
  note_id: joplinId.describe('The ID of the note to edit'),
  old_text: z
    .string()
    .min(1)
    .max(1_000_000)
    .optional()
    .describe('Exact text to find (pair mode); must occur exactly once unless replace_all is true'),
  new_text: z
    .string()
    .max(1_000_000)
    .optional()
    .describe('Replacement text for old_text (pair mode); empty string deletes'),
  replacements: z
    .array(ReplacePairSchema)
    .min(1)
    .max(50)
    .optional()
    .describe(
      'Batch mode: 1-50 { old_text, new_text } pairs applied all-or-nothing; each old_text must occur exactly once and matches must not overlap',
    ),
  replace_all: z
    .boolean()
    .optional()
    .describe(
      'Pair mode only: replace every occurrence of old_text instead of requiring exactly one',
    ),
  expected_updated_time: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Optional optimistic-concurrency guard: refuse to write unless the note updated_time matches',
    ),
  max_changed_lines: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Maximum changed_lines entries to return (first N affected lines; default EDIT_MAX_CHANGED_LINES or 30; 0 returns none)',
    ),
  max_context_words: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Whitespace-delimited context words before and after each replacement in changed_lines excerpts (default EDIT_MAX_CONTEXT_WORDS or 10; 0 returns replacement text only)',
    ),
  max_excerpt_chars: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Hard character cap for each changed_lines excerpt, including the replacement text (default EDIT_MAX_EXCERPT_CHARS or 500; the cap is centred on the replacement so it is always included unless it alone exceeds the cap; 0 returns empty excerpt text)',
    ),
  silent: z
    .boolean()
    .optional()
    .describe(
      'Return only { success, updated_time, length_before, length_after } and omit line bounds / changed lines',
    ),
});

// === update_note_section ===
export const UpdateNoteSectionSchema = z.object({
  note_id: joplinId.describe('The ID of the note to edit'),
  section: z
    .string()
    .min(1)
    .max(100)
    .describe(
      'Outline section path: "0" for the preamble, a heading path such as "2.1" for the whole section including descendants, or a heading path suffixed with ".0" such as "2.1.0" for only that heading\'s own content',
    ),
  content: z
    .string()
    .max(1_000_000)
    .describe(
      'Replacement markdown content for the target section or own-content range; empty string deletes it',
    ),
  expected_updated_time: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Optional optimistic-concurrency guard: refuse to write unless the note updated_time matches',
    ),
  silent: z
    .boolean()
    .optional()
    .describe(
      'Return only { success, updated_time, length_before, length_after } and omit line bounds / changed lines',
    ),
});

// === read_note_lines ===
export const ReadNoteLinesSchema = z.object({
  note_id: joplinId.describe('The ID of the note to read'),
  start_line: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('First line to read (1-based, inclusive; default 1)'),
  end_line: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Last line to read (1-based, inclusive; default end of note)'),
  pattern: z
    .string()
    .min(1)
    .optional()
    .describe('Optional substring; only matching lines (with context) are returned'),
  ignore_case: z.boolean().optional().describe('Case-insensitive pattern matching (default false)'),
  around: z
    .number()
    .int()
    .min(0)
    .max(50)
    .optional()
    .describe('Context lines around each pattern match (0-50, default 0)'),
  max_chars: z
    .number()
    .int()
    .min(1)
    .max(3500)
    .optional()
    .describe('Output character cap (1-3500, default 3000)'),
});

// === read_note_section ===
export const ReadNoteSectionSchema = z.object({
  note_id: joplinId.describe('The ID of the note to read'),
  section: z
    .string()
    .min(1)
    .max(100)
    .describe(
      'Outline section path: "0" for the preamble, or a dot-separated heading path such as "2.1" (skipped heading levels are 0)',
    ),
  max_chars: z
    .number()
    .int()
    .min(1)
    .max(3500)
    .optional()
    .describe('Output character cap (1-3500, default 3000)'),
});

// === list_sections ===
export const ListSectionsSchema = z.object({
  note_id: joplinId.describe('The ID of the note to inspect'),
  depth: z
    .number()
    .int()
    .min(1)
    .max(6)
    .optional()
    .describe(
      'Maximum heading depth to list (1-6, evaluated on path component count; default all)',
    ),
});

// === find_sections ===
export const FindSectionsSchema = z.object({
  note_id: joplinId.describe('The ID of the note to search'),
  searchtext: z
    .string()
    .min(2)
    .max(1000)
    .describe('Plain substring to find in a section heading and its own text (2-1000 chars)'),
  case_sensitive: z
    .boolean()
    .optional()
    .describe('Match case-sensitively (default false, so matching is case-insensitive)'),
});

// === edit_folder ===
export const EditFolderSchema = z.object({
  folder_id: joplinId.describe('The ID of the folder to edit'),
  title: z.string().max(500).optional(),
  parent_id: joplinId.optional(),
  icon: iconSchema,
});

// === create_tag ===
export const CreateTagSchema = z.object({
  title: z.string().min(1).max(200).describe('Tag title'),
});

// === tag_note ===
export const TagNoteSchema = z.object({
  note_id: joplinId.describe('The ID of the note'),
  tag_id: joplinId.describe('The ID of the tag to apply'),
});

// === untag_note ===
export const UntagNoteSchema = z.object({
  note_id: joplinId.describe('The ID of the note'),
  tag_id: joplinId.describe('The ID of the tag to remove'),
});

// === delete_note ===
export const DeleteNoteSchema = z.object({
  note_id: joplinId.describe('The ID of the note to delete'),
});

// === delete_folder ===
export const DeleteFolderSchema = z.object({
  folder_id: joplinId.describe('The ID of the folder to delete'),
});

// === sync ===
export const SyncSchema = z.object({});

// Extract the shape from a Zod schema using the public API
export function extractSchemaShape(schema: z.ZodTypeAny): Record<string, z.ZodTypeAny> {
  if (schema instanceof z.ZodObject) {
    return schema.shape as Record<string, z.ZodTypeAny>;
  }
  return {};
}
