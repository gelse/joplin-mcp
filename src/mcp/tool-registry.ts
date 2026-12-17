import type { ZodTypeAny } from "zod";
import {
  ListNotesSchema,
  ListNotebooksSchema,
  SearchNotesSchema,
  ReadNoteSchema,
  ReadNoteLinesSchema,
  ReadNoteSectionSchema,
  ListSectionsSchema,
  FindSectionsSchema,
  ReadNotebookSchema,
  ReadMultinoteSchema,
  ReadTagsSchema,
  CreateNoteSchema,
  CreateFolderSchema,
  EditNoteSchema,
  ReplaceInNoteSchema,
  UpdateNoteSectionSchema,
  EditFolderSchema,
  CreateTagSchema,
  TagNoteSchema,
  UntagNoteSchema,
  DeleteNoteSchema,
  DeleteFolderSchema,
  SyncSchema,
} from "./schemas.js";
import {
  listNotes,
  listNotebooks,
  searchNotes,
  readNote,
  readNoteLines,
  readNoteSection,
  listSections,
  findSections,
  readNotebook,
  readMultinote,
  readTags,
  createNote,
  createFolder,
  editNote,
  replaceInNote,
  updateNoteSection,
  editFolder,
  createTag,
  tagNote,
  untagNote,
  deleteNote,
  deleteFolder,
  sync,
  type ToolHandler,
  type ToolContext,
} from "./tools.js";

export interface RegisteredTool {
  name: string;
  description: string;
  schema: ZodTypeAny;
  handler: ToolHandler<any, any>;
}

const TOOLS: Record<string, RegisteredTool> = {
  list_notes: {
    name: "list_notes",
    description: "List notes with optional pagination. Returns id, title, body, created_time, updated_time, parent_id, and todo fields for each note.",
    schema: ListNotesSchema,
    handler: listNotes,
  },
  list_notebooks: {
    name: "list_notebooks",
    description: "List all notebooks/folders in Joplin",
    schema: ListNotebooksSchema,
    handler: listNotebooks,
  },
  search_notes: {
    name: "search_notes",
    description: "Search for notes, folders, and tags by query string",
    schema: SearchNotesSchema,
    handler: searchNotes,
  },
  read_note: {
    name: "read_note",
    description: "Read a single note by ID, including its full body content",
    schema: ReadNoteSchema,
    handler: readNote,
  },
  read_note_lines: {
    name: "read_note_lines",
    description: "Read a note body as numbered lines. Supports a 1-based inclusive line range or a substring pattern with context (around, ignore_case); blocks are merged and returned structurally. Output is capped by max_chars (default 3000, max 3500), returning next_start_line when truncated.",
    schema: ReadNoteLinesSchema,
    handler: readNoteLines,
  },
  read_note_section: {
    name: "read_note_section",
    description: "Read a markdown note section by outline path (\"0\" for the preamble, or dot-separated heading paths like \"2.1\" or \"1.0.1\"). Returns the section heading, its lines as numbered blocks, full section line bounds, and next_start_line when truncated by max_chars (default 3000, max 3500).",
    schema: ReadNoteSectionSchema,
    handler: readNoteSection,
  },
  list_sections: {
    name: "list_sections",
    description: "List a markdown note's ATX heading outline in document order as { path, title, line }, optionally limited by heading depth (1-6). The preamble is not listed; fenced code blocks are skipped.",
    schema: ListSectionsSchema,
    handler: listSections,
  },
  find_sections: {
    name: "find_sections",
    description: "Find note sections whose most-specific section text (heading line plus its own body lines, excluding descendants) contains a plain substring. Case-insensitive by default; returns { path, title, line } in document order including preamble path \"0\".",
    schema: FindSectionsSchema,
    handler: findSections,
  },
  read_notebook: {
    name: "read_notebook",
    description: "Read a single notebook/folder by ID",
    schema: ReadNotebookSchema,
    handler: readNotebook,
  },
  read_multinote: {
    name: "read_multinote",
    description: "Read multiple notes by their IDs",
    schema: ReadMultinoteSchema,
    handler: readMultinote,
  },
  read_tags: {
    name: "read_tags",
    description: "Get all tags associated with a note",
    schema: ReadTagsSchema,
    handler: readTags,
  },
  create_note: {
    name: "create_note",
    description: "Create a new note.",
    schema: CreateNoteSchema,
    handler: createNote,
  },
  create_folder: {
    name: "create_folder",
    description: "Create a new notebook/folder.",
    schema: CreateFolderSchema,
    handler: createFolder,
  },
  edit_note: {
    name: "edit_note",
    description: "Edit an existing note by ID. Returns { success, updated_time, length_before, length_after } without echoing the note. Optional expected_updated_time refuses the write if the note's updated_time differs (optimistic concurrency).",
    schema: EditNoteSchema,
    handler: editNote,
  },
  replace_in_note: {
    name: "replace_in_note",
    description: "Edit a note body by exact text replacement without rewriting the whole body. Provide either old_text/new_text (with optional replace_all) or up to 50 replacements applied all-or-nothing. Optional expected_updated_time guards against concurrent edits. Returns success, post-change line bounds, body lengths, the new updated_time, affected_lines, affected_lines_total, changed_lines_truncated, and bounded changed_lines excerpts (context word window around each replacement, hard-capped at max_excerpt_chars chars per entry — default 500, centred on the replacement; max_changed_lines/max_context_words/max_excerpt_chars override config; 0 allowed). silent:true returns only { success, updated_time, length_before, length_after }.",
    schema: ReplaceInNoteSchema,
    handler: replaceInNote,
  },
  update_note_section: {
    name: "update_note_section",
    description: "Replace a markdown note section addressed by outline path: \"0\" replaces the preamble, a heading path like \"2.1\" replaces the whole section including descendants, and a heading path suffixed with \".0\" like \"2.1.0\" replaces only that heading's own content while keeping the heading line and descendant sub-sections. Optional expected_updated_time guards against concurrent edits. Writes only the changed body, verifies the read-back, triggers sync, and returns { success, updated_time, line_start, line_end, length_before, length_after } with post-change line bounds (no changed_lines). silent:true returns only { success, updated_time, length_before, length_after }.",
    schema: UpdateNoteSectionSchema,
    handler: updateNoteSection,
  },
  edit_folder: {
    name: "edit_folder",
    description: "Edit an existing folder by ID.",
    schema: EditFolderSchema,
    handler: editFolder,
  },
  create_tag: {
    name: "create_tag",
    description: "Create a new tag.",
    schema: CreateTagSchema,
    handler: createTag,
  },
  tag_note: {
    name: "tag_note",
    description: "Apply a tag to a note.",
    schema: TagNoteSchema,
    handler: tagNote,
  },
  untag_note: {
    name: "untag_note",
    description: "Remove a tag from a note.",
    schema: UntagNoteSchema,
    handler: untagNote,
  },
  delete_note: {
    name: "delete_note",
    description: "Delete a note by ID.",
    schema: DeleteNoteSchema,
    handler: deleteNote,
  },
  delete_folder: {
    name: "delete_folder",
    description: "Delete a folder by ID.",
    schema: DeleteFolderSchema,
    handler: deleteFolder,
  },
  sync: {
    name: "sync",
    description:
      "Trigger a sync and report status. When a SyncManager is wired, this forces an immediate sync and returns { status, lastSyncTime }. Otherwise (combined container — syncing runs on the scheduler every SYNC_INTERVAL_SECONDS), it triggers nothing and returns an informational status with lastSyncTime: null.",
    schema: SyncSchema,
    handler: sync,
  },
};

export class ToolRegistry {
  getTool(name: string): RegisteredTool | undefined {
    return TOOLS[name];
  }

  getAllTools(): RegisteredTool[] {
    return Object.values(TOOLS);
  }

  getToolNames(): string[] {
    return Object.keys(TOOLS);
  }

  async executeTool(
    name: string,
    input: unknown,
    ctx: ToolContext
  ): Promise<unknown> {
    const tool = this.getTool(name);
    if (!tool) {
      throw new Error(
        `Unknown tool: ${name}. Available: ${this.getToolNames().join(", ")}`
      );
    }

    const parsed = tool.schema.parse(input);
    return tool.handler(parsed, ctx);
  }
}
