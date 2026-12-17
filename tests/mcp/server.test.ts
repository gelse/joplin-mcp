import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import type { Logger } from '../../src/logger.js';

// ---------------------------------------------------------------------------
// Mocks — all vi.mock() calls MUST be at the top level.
// Variables used by vi.mock factory functions MUST be declared before each
// vi.mock call (const/let at module scope are fine since factories run
// lazily when the module is first imported).
// ---------------------------------------------------------------------------

const mockToolFn = vi.fn();
let mockConnect = vi.fn();

/** McpServer mock — both createMCPServer and startMCPServer use it. */
const mockMcpServerInstance = {
  tool: mockToolFn,
  get connect() {
    return mockConnect;
  },
  set connect(fn: any) {
    mockConnect = fn;
  },
};

vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: vi.fn(() => mockMcpServerInstance),
}));

const mockTransportInstance = {};

vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
  StdioServerTransport: vi.fn(() => mockTransportInstance),
}));

const mockGetAllTools = vi.fn();
const mockGetToolNames = vi.fn(() => []);
const mockExecuteTool = vi.fn();
const mockRegistry = {
  getAllTools: mockGetAllTools,
  getToolNames: mockGetToolNames,
  executeTool: mockExecuteTool,
};

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
} as unknown as Logger;

const mockCtx = {
  client: {} as any,
  syncManager: {} as any,
  logger: mockLogger,
};

describe('MCP Server', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConnect = vi.fn(); // fresh connect mock per test
    Object.defineProperty(mockMcpServerInstance, 'connect', {
      get: () => mockConnect,
      set: (fn: any) => {
        mockConnect = fn;
      },
      configurable: true,
    });
  });

  afterEach(() => {
    vi.resetModules();
  });

  describe('createMCPServer', () => {
    it('returns a properly configured McpServer', async () => {
      mockGetAllTools.mockReturnValue([]);

      const { createMCPServer } = await import('../../src/mcp/server.js');
      const server = await createMCPServer(mockRegistry as any, mockCtx as any, mockLogger);

      expect(server).toBeDefined();
      expect(server).toEqual(mockMcpServerInstance);
    });

    it('registers all tools on server creation', async () => {
      const mockTools = [
        {
          name: 'list_notebooks',
          description: 'List notebooks',
          schema: z.object({}),
        },
        {
          name: 'search_notes',
          description: 'Search notes',
          schema: z.object({ query: z.string() }),
        },
        {
          name: 'sync',
          description: 'Trigger sync',
          schema: z.object({}),
        },
      ];
      mockGetAllTools.mockReturnValue(mockTools);

      const { createMCPServer } = await import('../../src/mcp/server.js');
      await createMCPServer(mockRegistry as any, mockCtx as any, mockLogger);

      expect(mockToolFn).toHaveBeenCalledTimes(3);

      // First tool: list_notebooks
      expect(mockToolFn).toHaveBeenNthCalledWith(
        1,
        'list_notebooks',
        'List notebooks',
        expect.any(Object),
        expect.any(Function),
      );

      // Second tool: search_notes
      expect(mockToolFn.mock.calls[1][0]).toBe('search_notes');
      expect(mockToolFn.mock.calls[1][1]).toBe('Search notes');

      // Third tool: sync
      expect(mockToolFn).toHaveBeenNthCalledWith(
        3,
        'sync',
        'Trigger sync',
        expect.any(Object),
        expect.any(Function),
      );
    });

    it('registers tool handler that delegates to registry.executeTool', async () => {
      mockGetAllTools.mockReturnValue([
        {
          name: 'list_notebooks',
          description: 'List notebooks',
          schema: z.object({}),
        },
      ]);

      const { createMCPServer } = await import('../../src/mcp/server.js');
      await createMCPServer(mockRegistry as any, mockCtx as any, mockLogger);

      const handler = mockToolFn.mock.calls[0][3];

      await handler({});

      expect(mockExecuteTool).toHaveBeenCalledWith('list_notebooks', {}, mockCtx);
    });

    it('logs debug when a tool is called', async () => {
      mockGetAllTools.mockReturnValue([
        {
          name: 'test_tool',
          description: 'Test',
          schema: z.object({}),
        },
      ]);
      mockExecuteTool.mockResolvedValue({ result: 'ok' });

      const { createMCPServer } = await import('../../src/mcp/server.js');
      await createMCPServer(mockRegistry as any, mockCtx as any, mockLogger);

      const handler = mockToolFn.mock.calls[0][3];
      await handler({ input: 'data' });

      expect(mockLogger.debug).toHaveBeenCalledWith(
        { tool: 'test_tool', fields: ['input'] },
        'MCP tool called',
      );
      expect(JSON.stringify(mockLogger.debug.mock.calls)).not.toContain('"data"');
    });

    it('handles tool handler errors gracefully', async () => {
      mockGetAllTools.mockReturnValue([
        {
          name: 'failing_tool',
          description: 'Fails',
          schema: z.object({}),
        },
      ]);

      const testError = new Error('Something went wrong');
      mockExecuteTool.mockRejectedValue(testError);

      const { createMCPServer } = await import('../../src/mcp/server.js');
      await createMCPServer(mockRegistry as any, mockCtx as any, mockLogger);

      const handler = mockToolFn.mock.calls[0][3];
      const result = await handler({});

      expect(result).toEqual({
        content: [
          {
            type: 'text',
            text: 'Error executing failing_tool: Something went wrong',
          },
        ],
        isError: true,
      });

      expect(mockLogger.error).toHaveBeenCalledWith(
        { tool: 'failing_tool', err: testError },
        'MCP tool execution failed',
      );
    });

    it('logs ZodError at warn level', async () => {
      mockGetAllTools.mockReturnValue([
        {
          name: 'zod_failing_tool',
          description: 'Zod fails',
          schema: z.object({ name: z.string() }),
        },
      ]);

      const zodError = new z.ZodError([
        {
          code: 'invalid_type',
          expected: 'string',
          received: 'number',
          path: ['name'],
          message: 'Expected string, received number',
        },
      ]);
      mockExecuteTool.mockRejectedValue(zodError);

      const { createMCPServer } = await import('../../src/mcp/server.js');
      await createMCPServer(mockRegistry as any, mockCtx as any, mockLogger);

      const handler = mockToolFn.mock.calls[0][3];
      await handler({});

      expect(mockLogger.warn).toHaveBeenCalledWith(
        {
          tool: 'zod_failing_tool',
          issues: [{ path: ['name'], code: 'invalid_type' }],
        },
        'MCP tool validation error',
      );
    });

    it('does not echo invalid enum values in validation errors', async () => {
      mockGetAllTools.mockReturnValue([
        {
          name: 'enum_tool',
          description: 'Enum field',
          schema: z.object({ type: z.enum(['note', 'folder']) }),
        },
      ]);

      // The default Zod message quotes the received value; the response must not.
      const zodError = new z.ZodError([
        {
          code: 'invalid_enum_value',
          options: ['note', 'folder'],
          received: 'note with SECRET BODY TEXT',
          path: ['type'],
          message:
            "Invalid enum value. Expected 'note' | 'folder', received 'note with SECRET BODY TEXT'",
        },
      ]);
      mockExecuteTool.mockRejectedValue(zodError);

      const { createMCPServer } = await import('../../src/mcp/server.js');
      await createMCPServer(mockRegistry as any, mockCtx as any, mockLogger);

      const handler = mockToolFn.mock.calls[0][3];
      const result = await handler({ type: 'note with SECRET BODY TEXT' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe('Validation error: type: invalid value');
      expect(result.content[0].text).not.toContain('SECRET BODY TEXT');
      expect(mockLogger.warn).toHaveBeenCalledWith(
        {
          tool: 'enum_tool',
          issues: [{ path: ['type'], code: 'invalid_enum_value' }],
        },
        'MCP tool validation error',
      );
    });

    it('does not echo invalid literal values in validation errors', async () => {
      mockGetAllTools.mockReturnValue([
        {
          name: 'literal_tool',
          description: 'Literal field',
          schema: z.object({ flag: z.literal(true) }),
        },
      ]);

      const zodError = new z.ZodError([
        {
          code: 'invalid_literal',
          expected: true,
          received: 'SECRET BODY TEXT',
          path: ['flag'],
          message: 'Invalid literal value, expected true, received "SECRET BODY TEXT"',
        },
      ]);
      mockExecuteTool.mockRejectedValue(zodError);

      const { createMCPServer } = await import('../../src/mcp/server.js');
      await createMCPServer(mockRegistry as any, mockCtx as any, mockLogger);

      const handler = mockToolFn.mock.calls[0][3];
      const result = await handler({ flag: 'SECRET BODY TEXT' });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe('Validation error: flag: invalid value');
      expect(result.content[0].text).not.toContain('SECRET BODY TEXT');
      expect(mockLogger.warn).toHaveBeenCalledWith(
        {
          tool: 'literal_tool',
          issues: [{ path: ['flag'], code: 'invalid_literal' }],
        },
        'MCP tool validation error',
      );
    });

    it('registers tools without schema shape argument', async () => {
      const mockTools = [
        {
          name: 'string_tool',
          description: 'Uses string schema',
          schema: z.string(),
        },
        {
          name: 'number_tool',
          description: 'Uses number schema',
          schema: z.number(),
        },
      ];
      mockGetAllTools.mockReturnValue(mockTools);

      const { createMCPServer } = await import('../../src/mcp/server.js');
      await createMCPServer(mockRegistry as any, mockCtx as any, mockLogger);

      // Both tools register with name, description, schema shape, and handler.
      // Non-ZodObject schemas (z.string(), z.number()) produce an empty shape {}.
      expect(mockToolFn).toHaveBeenNthCalledWith(
        1,
        'string_tool',
        'Uses string schema',
        {},
        expect.any(Function),
      );
      expect(mockToolFn).toHaveBeenNthCalledWith(
        2,
        'number_tool',
        'Uses number schema',
        {},
        expect.any(Function),
      );
    });
  });

  describe('startMCPServer', () => {
    it('connects the server using StdioServerTransport', async () => {
      mockGetAllTools.mockReturnValue([]);

      // resetModules clears the module cache so a fresh McpServer instance
      // is created from the registered mock factory, which returns
      // mockMcpServerInstance with the current mockConnect getter.
      vi.resetModules();

      const { startMCPServer } = await import('../../src/mcp/server.js');
      await startMCPServer(mockRegistry as any, mockCtx as any, mockLogger);

      expect(mockConnect).toHaveBeenCalledWith(mockTransportInstance);
    });

    it('creates StdioServerTransport', async () => {
      mockGetAllTools.mockReturnValue([]);

      vi.resetModules();

      const { startMCPServer } = await import('../../src/mcp/server.js');
      await startMCPServer(mockRegistry as any, mockCtx as any, mockLogger);

      const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
      expect(StdioServerTransport).toHaveBeenCalledOnce();
    });
  });
});
