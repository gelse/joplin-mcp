import { describe, it, expect, beforeEach, afterEach } from 'vitest';

const ENV_VARS = [
  'JOPLIN_SERVER_URL',
  'JOPLIN_USERNAME',
  'JOPLIN_PASSWORD',
  'JOPLIN_API_TOKEN',
  'JOPLIN_DATA_API_PORT',
  'LOG_LEVEL',
  'SYNC_INTERVAL_SECONDS',
  'EDIT_MAX_CHANGED_LINES',
  'EDIT_MAX_CONTEXT_WORDS',
  'EDIT_MAX_EXCERPT_CHARS',
] as const;

function saveEnv(): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_VARS) {
    saved[key] = process.env[key];
  }
  return saved;
}

function restoreEnv(saved: Record<string, string | undefined>) {
  for (const key of ENV_VARS) {
    if (saved[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = saved[key];
    }
  }
}

describe('Config Parser', () => {
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = saveEnv();
    for (const key of ENV_VARS) {
      delete process.env[key];
    }
  });

  afterEach(() => {
    restoreEnv(savedEnv);
  });

  it('should throw when required env vars are missing', async () => {
    // Re-import to get fresh module with cleared env
    const { parseConfig } = await import('../src/config.js');
    expect(() => parseConfig()).toThrow('Configuration validation failed');
  });

  it('should parse valid config with defaults', async () => {
    process.env['JOPLIN_SERVER_URL'] = 'https://joplin.example.com/';
    process.env['JOPLIN_USERNAME'] = 'test@example.com';
    process.env['JOPLIN_PASSWORD'] = 'dummy-password';
    process.env['JOPLIN_API_TOKEN'] = 'test-api-token-12345';

    const { parseConfig } = await import('../src/config.js');
    const config = parseConfig();

    expect(config.joplinServerUrl).toBe('https://joplin.example.com/');
    expect(config.joplinUsername).toBe('test@example.com');
    expect(config.dataApiPort).toBe(41184);
    expect(config.logLevel).toBe('info');
    expect(config.syncIntervalSeconds).toBe(300);
    expect(config.editMaxChangedLines).toBe(30);
    expect(config.editMaxContextWords).toBe(10);
    expect(config.editMaxExcerptChars).toBe(500);
  });

  it('should use custom port and settings', async () => {
    process.env['JOPLIN_SERVER_URL'] = 'https://joplin.example.com/';
    process.env['JOPLIN_USERNAME'] = 'test@example.com';
    process.env['JOPLIN_PASSWORD'] = 'dummy-password';
    process.env['JOPLIN_API_TOKEN'] = 'test-api-token-12345';
    process.env['JOPLIN_DATA_API_PORT'] = '12345';
    process.env['LOG_LEVEL'] = 'debug';
    process.env['SYNC_INTERVAL_SECONDS'] = '120';

    const { parseConfig } = await import('../src/config.js');
    const config = parseConfig();

    expect(config.dataApiPort).toBe(12345);
    expect(config.logLevel).toBe('debug');
    expect(config.syncIntervalSeconds).toBe(120);
  });
  it('should parse edit response limit overrides including zero', async () => {
    process.env['JOPLIN_SERVER_URL'] = 'https://joplin.example.com/';
    process.env['JOPLIN_USERNAME'] = 'test@example.com';
    process.env['JOPLIN_PASSWORD'] = 'dummy-password';
    process.env['JOPLIN_API_TOKEN'] = 'test-api-token-12345';
    process.env['EDIT_MAX_CHANGED_LINES'] = '0';
    process.env['EDIT_MAX_CONTEXT_WORDS'] = '5';
    process.env['EDIT_MAX_EXCERPT_CHARS'] = '1200';

    const { parseConfig } = await import('../src/config.js');
    const config = parseConfig();

    expect(config.editMaxChangedLines).toBe(0);
    expect(config.editMaxContextWords).toBe(5);
    expect(config.editMaxExcerptChars).toBe(1200);
  });

  it('should treat empty edit response limit values as unset (fall back to defaults)', async () => {
    process.env['JOPLIN_SERVER_URL'] = 'https://joplin.example.com/';
    process.env['JOPLIN_USERNAME'] = 'test@example.com';
    process.env['JOPLIN_PASSWORD'] = 'dummy-password';
    process.env['JOPLIN_API_TOKEN'] = 'test-api-token-12345';
    process.env['EDIT_MAX_CHANGED_LINES'] = '';
    process.env['EDIT_MAX_CONTEXT_WORDS'] = '';
    process.env['EDIT_MAX_EXCERPT_CHARS'] = '';

    const { parseConfig } = await import('../src/config.js');
    const config = parseConfig();

    expect(config.editMaxChangedLines).toBe(30);
    expect(config.editMaxContextWords).toBe(10);
    expect(config.editMaxExcerptChars).toBe(500);
  });

  describe('boundary values', () => {
    it('should reject malformed URL for joplinServerUrl', async () => {
      process.env['JOPLIN_SERVER_URL'] = 'not-a-valid-url';
      process.env['JOPLIN_USERNAME'] = 'test@example.com';
      process.env['JOPLIN_PASSWORD'] = 'dummy-password';

      const { parseConfig } = await import('../src/config.js');
      expect(() => parseConfig()).toThrow('Configuration validation failed');
    });

    it('should reject empty string for joplinServerUrl', async () => {
      process.env['JOPLIN_SERVER_URL'] = '';
      process.env['JOPLIN_USERNAME'] = 'test@example.com';
      process.env['JOPLIN_PASSWORD'] = 'dummy-password';

      const { parseConfig } = await import('../src/config.js');
      expect(() => parseConfig()).toThrow('Configuration validation failed');
    });

    it('should reject empty string for joplinUsername', async () => {
      process.env['JOPLIN_SERVER_URL'] = 'https://joplin.example.com/';
      process.env['JOPLIN_USERNAME'] = '';
      process.env['JOPLIN_PASSWORD'] = 'dummy-password';

      const { parseConfig } = await import('../src/config.js');
      expect(() => parseConfig()).toThrow('Configuration validation failed');
    });

    it('should reject empty string for joplinPassword', async () => {
      process.env['JOPLIN_SERVER_URL'] = 'https://joplin.example.com/';
      process.env['JOPLIN_USERNAME'] = 'test@example.com';
      process.env['JOPLIN_PASSWORD'] = '';

      const { parseConfig } = await import('../src/config.js');
      expect(() => parseConfig()).toThrow('Configuration validation failed');
    });

    it('should reject negative port value', async () => {
      process.env['JOPLIN_SERVER_URL'] = 'https://joplin.example.com/';
      process.env['JOPLIN_USERNAME'] = 'test@example.com';
      process.env['JOPLIN_PASSWORD'] = 'dummy-password';
      process.env['JOPLIN_DATA_API_PORT'] = '-1';

      const { parseConfig } = await import('../src/config.js');
      expect(() => parseConfig()).toThrow('Configuration validation failed');
    });

    it('should reject zero port value', async () => {
      process.env['JOPLIN_SERVER_URL'] = 'https://joplin.example.com/';
      process.env['JOPLIN_USERNAME'] = 'test@example.com';
      process.env['JOPLIN_PASSWORD'] = 'dummy-password';
      process.env['JOPLIN_DATA_API_PORT'] = '0';

      const { parseConfig } = await import('../src/config.js');
      expect(() => parseConfig()).toThrow('Configuration validation failed');
    });

    it('should reject port value exceeding 65535', async () => {
      process.env['JOPLIN_SERVER_URL'] = 'https://joplin.example.com/';
      process.env['JOPLIN_USERNAME'] = 'test@example.com';
      process.env['JOPLIN_PASSWORD'] = 'dummy-password';
      process.env['JOPLIN_DATA_API_PORT'] = '99999';

      const { parseConfig } = await import('../src/config.js');
      expect(() => parseConfig()).toThrow('Configuration validation failed');
    });

    it('should reject non-numeric port value', async () => {
      process.env['JOPLIN_SERVER_URL'] = 'https://joplin.example.com/';
      process.env['JOPLIN_USERNAME'] = 'test@example.com';
      process.env['JOPLIN_PASSWORD'] = 'dummy-password';
      process.env['JOPLIN_DATA_API_PORT'] = 'abc';

      const { parseConfig } = await import('../src/config.js');
      expect(() => parseConfig()).toThrow('Configuration validation failed');
    });

    it('should reject invalid log level', async () => {
      process.env['JOPLIN_SERVER_URL'] = 'https://joplin.example.com/';
      process.env['JOPLIN_USERNAME'] = 'test@example.com';
      process.env['JOPLIN_PASSWORD'] = 'dummy-password';
      process.env['LOG_LEVEL'] = 'invalid-level';

      const { parseConfig } = await import('../src/config.js');
      expect(() => parseConfig()).toThrow('Configuration validation failed');
    });

    it('should reject negative sync interval', async () => {
      process.env['JOPLIN_SERVER_URL'] = 'https://joplin.example.com/';
      process.env['JOPLIN_USERNAME'] = 'test@example.com';
      process.env['JOPLIN_PASSWORD'] = 'dummy-password';
      process.env['SYNC_INTERVAL_SECONDS'] = '-10';

      const { parseConfig } = await import('../src/config.js');
      expect(() => parseConfig()).toThrow('Configuration validation failed');
    });

    it('should reject negative or non-integer edit response limits', async () => {
      process.env['JOPLIN_SERVER_URL'] = 'https://joplin.example.com/';
      process.env['JOPLIN_USERNAME'] = 'test@example.com';
      process.env['JOPLIN_PASSWORD'] = 'dummy-password';

      for (const [key, value] of [
        ['EDIT_MAX_CHANGED_LINES', '-1'],
        ['EDIT_MAX_CHANGED_LINES', '1.5'],
        ['EDIT_MAX_CONTEXT_WORDS', '-1'],
        ['EDIT_MAX_CONTEXT_WORDS', 'abc'],
        ['EDIT_MAX_EXCERPT_CHARS', '-1'],
        ['EDIT_MAX_EXCERPT_CHARS', '1.5'],
        ['EDIT_MAX_EXCERPT_CHARS', 'abc'],
      ] as const) {
        process.env[key] = value;
        const { parseConfig } = await import('../src/config.js');
        expect(() => parseConfig()).toThrow('Configuration validation failed');
        delete process.env[key];
      }
    });

    it('should reject HTTP URL in production mode', async () => {
      process.env['NODE_ENV'] = 'production';
      process.env['JOPLIN_SERVER_URL'] = 'http://joplin.example.com/';
      process.env['JOPLIN_USERNAME'] = 'test@example.com';
      process.env['JOPLIN_PASSWORD'] = 'dummy-password';

      const { parseConfig } = await import('../src/config.js');
      expect(() => parseConfig()).toThrow('Configuration validation failed');
    });

    it('should accept HTTPS URL in production mode', async () => {
        process.env['NODE_ENV'] = 'production';
        process.env['JOPLIN_SERVER_URL'] = 'https://joplin.example.com/';
        process.env['JOPLIN_USERNAME'] = 'test@example.com';
        process.env['JOPLIN_PASSWORD'] = 'dummy-password';
        process.env['JOPLIN_API_TOKEN'] = 'test-api-token-12345';

      const { parseConfig } = await import('../src/config.js');
      const config = parseConfig();
      expect(config.joplinServerUrl).toBe('https://joplin.example.com/');
    });
  });
});
