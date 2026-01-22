#!/usr/bin/env node

/**
 * PTY MCP Server for Claude Code
 *
 * Provides interactive terminal (PTY) sessions for programs that require
 * full terminal emulation (vim, ssh, less, top, interactive REPLs, etc.)
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import pty from 'node-pty';
import { randomBytes } from 'crypto';
import { existsSync } from 'fs';
import { resolve } from 'path';

// Configuration - can be overridden via environment variables
const MAX_SESSIONS = parseInt(process.env.PTY_MAX_SESSIONS, 10) || 10;
const SESSION_TIMEOUT_MS = parseInt(process.env.PTY_SESSION_TIMEOUT_MS, 10) || 30 * 60 * 1000; // 30 minutes
const MAX_BUFFER_SIZE = parseInt(process.env.PTY_MAX_BUFFER_SIZE, 10) || 1024 * 1024; // 1MB max buffer per session
const MAX_INPUT_SIZE = parseInt(process.env.PTY_MAX_INPUT_SIZE, 10) || 1024 * 1024; // 1MB max input per write
const DEFAULT_COLS = parseInt(process.env.PTY_DEFAULT_COLS, 10) || 120;
const DEFAULT_ROWS = parseInt(process.env.PTY_DEFAULT_ROWS, 10) || 30;

// Terminal size limits
const MAX_COLS = 500;
const MAX_ROWS = 200;

// Read timeout limits
const DEFAULT_READ_TIMEOUT_MS = 100;
const MAX_READ_TIMEOUT_MS = 5000;

// Cleanup interval
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

// Argument limits
const MAX_ARG_LENGTH = 10000;
const MAX_ENV_VALUE_LENGTH = 10000;

// Validate configuration
if (MAX_SESSIONS <= 0) throw new Error('MAX_SESSIONS must be positive');
if (SESSION_TIMEOUT_MS <= 0) throw new Error('SESSION_TIMEOUT_MS must be positive');
if (MAX_BUFFER_SIZE <= 0) throw new Error('MAX_BUFFER_SIZE must be positive');
if (MAX_INPUT_SIZE <= 0) throw new Error('MAX_INPUT_SIZE must be positive');

// Session storage
const sessions = new Map();

/**
 * Generate a cryptographically secure unique session ID.
 * Uses 16 bytes of randomness for collision resistance.
 * @returns {string} 32-character hex string session ID
 */
function generateSessionId() {
  return randomBytes(16).toString('hex');
}

/**
 * Validate and sanitize a command path.
 * Blocks shell metacharacters and option injection attempts.
 * Only allows executables in standard system paths or simple command names.
 *
 * @param {string|null|undefined} command - The command to validate
 * @returns {string|null} The validated command, or null if empty/invalid type
 * @throws {Error} If command contains invalid characters or is in a disallowed path
 */
function sanitizeCommand(command) {
  if (!command || typeof command !== 'string') {
    return null;
  }

  // Reject commands with shell metacharacters
  if (/[;&|`$(){}[\]<>!#*?]/.test(command)) {
    throw new Error('Command contains invalid characters');
  }

  // Reject commands starting with dash (option injection)
  if (command.startsWith('-')) {
    throw new Error('Command cannot start with a dash');
  }

  // Resolve to absolute path and verify it exists
  const resolved = resolve(command);

  // Allow common shell paths and commands in PATH
  const allowedPaths = [
    '/bin/', '/usr/bin/', '/usr/local/bin/',
    '/sbin/', '/usr/sbin/',
    process.env.HOME + '/.local/bin/'
  ];

  // Check if command is in an allowed path or is a simple command name
  const isAllowedPath = allowedPaths.some(p => resolved.startsWith(p));
  const isSimpleCommand = !command.includes('/');

  if (!isAllowedPath && !isSimpleCommand) {
    throw new Error('Command path not allowed');
  }

  return command;
}

/**
 * Validate and sanitize command arguments.
 * Ensures all arguments are strings within length limits.
 *
 * @param {Array<string>|null|undefined} args - Array of command arguments
 * @returns {Array<string>} Validated array of arguments (empty array if input is falsy)
 * @throws {Error} If args is not an array, or any argument is not a string or too long
 */
function sanitizeArgs(args) {
  if (!args) return [];
  if (!Array.isArray(args)) {
    throw new Error('args must be an array');
  }

  return args.map((arg, i) => {
    if (typeof arg !== 'string') {
      throw new Error(`Argument ${i} must be a string`);
    }
    // Limit individual argument length
    if (arg.length > MAX_ARG_LENGTH) {
      throw new Error(`Argument ${i} too long (max ${MAX_ARG_LENGTH} characters)`);
    }
    return arg;
  });
}

/**
 * Sanitize environment variables.
 * Filters to only valid key names (alphanumeric with underscores/dots/dashes)
 * and string values within length limits. Invalid entries are silently skipped.
 *
 * @param {Object<string, string>|null|undefined} env - Environment variables to sanitize
 * @returns {Object<string, string>} Sanitized environment variables (empty object if input is falsy)
 */
function sanitizeEnv(env) {
  if (!env || typeof env !== 'object') return {};

  const sanitized = {};
  for (const [key, value] of Object.entries(env)) {
    // Only allow safe key names
    if (!/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(key)) {
      continue; // Skip invalid keys silently
    }
    // Only allow string values
    if (typeof value !== 'string') {
      continue;
    }
    // Limit value length
    if (value.length > MAX_ENV_VALUE_LENGTH) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

/**
 * Validate and sanitize working directory path.
 * Resolves to absolute path and verifies the directory exists.
 *
 * @param {string|null|undefined} cwd - Working directory path to validate
 * @returns {string} Resolved absolute path (defaults to process.cwd() if input is falsy)
 * @throws {Error} If directory does not exist
 */
function sanitizeCwd(cwd) {
  if (!cwd || typeof cwd !== 'string') {
    return process.cwd();
  }

  // Resolve to absolute path
  const resolved = resolve(cwd);

  // Verify directory exists
  if (!existsSync(resolved)) {
    throw new Error('Working directory does not exist');
  }

  return resolved;
}

/**
 * Process escape sequences in input with validation.
 * Converts backslash-escaped sequences to their actual characters.
 *
 * Supported sequences:
 * - \\r -> carriage return
 * - \\n -> newline
 * - \\t -> tab
 * - \\\\ -> literal backslash
 * - \\xHH -> hex byte (00-FF)
 * - \\uHHHH -> unicode codepoint (0000-FFFF)
 *
 * @param {string} input - The input string with escape sequences
 * @returns {string} The processed string with escape sequences converted
 * @throws {Error} If input is not a string or exceeds MAX_INPUT_SIZE
 */
function processEscapeSequences(input) {
  if (typeof input !== 'string') {
    throw new Error('Input must be a string');
  }

  if (input.length > MAX_INPUT_SIZE) {
    throw new Error('Input too large');
  }

  // Use a placeholder for literal backslashes to avoid processing order issues
  // Process \\\\ FIRST so that \\r doesn't become \<CR> when user wanted \\r
  const BACKSLASH_PLACEHOLDER = '\x00BACKSLASH_PLACEHOLDER\x00';

  let processed = input;
  processed = processed.replace(/\\\\/g, BACKSLASH_PLACEHOLDER);
  processed = processed.replace(/\\r/g, '\r');
  processed = processed.replace(/\\n/g, '\n');
  processed = processed.replace(/\\t/g, '\t');

  // Safe hex processing with validation
  processed = processed.replace(/\\x([0-9a-fA-F]{2})/g, (match, hex) => {
    const code = parseInt(hex, 16);
    if (isNaN(code) || code < 0 || code > 255) {
      return match; // Return original if invalid
    }
    return String.fromCharCode(code);
  });

  // Safe unicode processing with validation
  processed = processed.replace(/\\u([0-9a-fA-F]{4})/g, (match, hex) => {
    const code = parseInt(hex, 16);
    if (isNaN(code) || code < 0 || code > 0xFFFF) {
      return match; // Return original if invalid
    }
    return String.fromCharCode(code);
  });

  // Restore literal backslashes
  processed = processed.replace(new RegExp(BACKSLASH_PLACEHOLDER, 'g'), '\\');

  return processed;
}

/**
 * Create a new PTY session with the specified command and options.
 * Spawns a pseudo-terminal process and sets up output buffering and exit handling.
 *
 * @param {string|null} command - Command to run (defaults to user's shell if null)
 * @param {Array<string>|null} args - Command arguments
 * @param {Object} options - Session options
 * @param {string} [options.cwd] - Working directory
 * @param {number} [options.cols] - Terminal columns (default: DEFAULT_COLS, max: MAX_COLS)
 * @param {number} [options.rows] - Terminal rows (default: DEFAULT_ROWS, max: MAX_ROWS)
 * @param {Object<string, string>} [options.env] - Additional environment variables
 * @returns {Object} Session object with id, pty, buffer, and metadata
 * @throws {Error} If maximum session limit is reached or validation fails
 */
function createSession(command, args, options) {
  if (sessions.size >= MAX_SESSIONS) {
    throw new Error(`Maximum session limit (${MAX_SESSIONS}) reached. Kill existing sessions first.`);
  }

  const sessionId = generateSessionId();
  const sanitizedCommand = sanitizeCommand(command);
  const shell = sanitizedCommand || process.env.SHELL || '/bin/bash';
  const shellArgs = sanitizeArgs(args);
  const sanitizedEnv = sanitizeEnv(options.env);
  const cwd = sanitizeCwd(options.cwd);

  // Validate cols/rows
  const cols = Math.min(Math.max(parseInt(options.cols) || DEFAULT_COLS, 1), MAX_COLS);
  const rows = Math.min(Math.max(parseInt(options.rows) || DEFAULT_ROWS, 1), MAX_ROWS);

  const ptyProcess = pty.spawn(shell, shellArgs, {
    name: 'xterm-256color',
    cols,
    rows,
    cwd,
    env: { ...process.env, ...sanitizedEnv },
  });

  const session = {
    id: sessionId,
    pty: ptyProcess,
    buffer: '',
    exited: false,
    exitCode: null,
    signal: null,
    command: shell,
    args: shellArgs,
    cols,
    rows,
    createdAt: new Date(),
    lastActivity: new Date(),
  };

  // Buffer output from PTY
  ptyProcess.onData((data) => {
    session.lastActivity = new Date();
    session.buffer += data;
    // Truncate buffer if too large (keep the end)
    if (session.buffer.length > MAX_BUFFER_SIZE) {
      session.buffer = session.buffer.slice(-MAX_BUFFER_SIZE);
    }
  });

  // Handle process exit
  ptyProcess.onExit(({ exitCode, signal }) => {
    session.exited = true;
    session.exitCode = exitCode;
    session.signal = signal;
  });

  sessions.set(sessionId, session);
  return session;
}

/**
 * Retrieve an active session by its ID.
 * Validates the session ID format (32-character hex string).
 *
 * @param {string} sessionId - The session ID to look up
 * @returns {Object} The session object
 * @throws {Error} If session ID format is invalid or session not found
 */
function getSession(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length !== 32) {
    throw new Error('Invalid session ID format');
  }
  const session = sessions.get(sessionId);
  if (!session) {
    throw new Error('Session not found or has expired');
  }
  return session;
}

/**
 * Clean up sessions that have been idle longer than SESSION_TIMEOUT_MS.
 * Runs periodically to prevent resource exhaustion from abandoned sessions.
 */
function cleanupTimedOutSessions() {
  const now = Date.now();
  const sessionsToDelete = [];

  for (const [id, session] of sessions) {
    if (now - session.lastActivity.getTime() > SESSION_TIMEOUT_MS) {
      try {
        if (!session.exited) {
          session.pty.kill();
        }
      } catch (e) {
        // Log but continue cleanup - session may already be dead
        console.error(`Cleanup: failed to kill session ${id.slice(0, 8)}...: ${e.message}`);
      }
      sessionsToDelete.push(id);
    }
  }

  // Delete sessions after iteration to avoid modification during iteration
  for (const id of sessionsToDelete) {
    sessions.delete(id);
  }

  if (sessionsToDelete.length > 0) {
    console.error(`Cleaned up ${sessionsToDelete.length} timed-out session(s)`);
  }
}

// Run cleanup every 5 minutes
const cleanupInterval = setInterval(cleanupTimedOutSessions, CLEANUP_INTERVAL_MS);

// Tool definitions
const tools = [
  {
    name: 'pty_spawn',
    description: 'Spawn a new interactive PTY session. Returns session_id to use with other pty_ tools.',
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Command to run (default: user shell)'
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Command arguments'
        },
        cwd: {
          type: 'string',
          description: 'Working directory'
        },
        cols: {
          type: 'number',
          description: `Terminal columns (default: ${DEFAULT_COLS}, max: ${MAX_COLS})`
        },
        rows: {
          type: 'number',
          description: `Terminal rows (default: ${DEFAULT_ROWS}, max: ${MAX_ROWS})`
        },
        env: {
          type: 'object',
          description: 'Additional environment variables'
        }
      }
    }
  },
  {
    name: 'pty_write',
    description: 'Write input to a PTY session. Use \\r for Enter, \\x03 for Ctrl-C, \\x04 for Ctrl-D, \\x1b for Escape.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Session ID from pty_spawn'
        },
        input: {
          type: 'string',
          description: 'Input to send (use \\r for Enter, \\x03 for Ctrl-C, \\x04 for Ctrl-D)'
        }
      },
      required: ['session_id', 'input']
    }
  },
  {
    name: 'pty_read',
    description: 'Read buffered output from a PTY session. Returns accumulated output since last read.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Session ID from pty_spawn'
        },
        timeout_ms: {
          type: 'number',
          description: `Wait for output up to this many ms (default: ${DEFAULT_READ_TIMEOUT_MS}, max: ${MAX_READ_TIMEOUT_MS})`
        },
        clear_buffer: {
          type: 'boolean',
          description: 'Clear buffer after reading (default: true)'
        }
      },
      required: ['session_id']
    }
  },
  {
    name: 'pty_resize',
    description: 'Resize a PTY terminal. Useful when running full-screen apps.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Session ID from pty_spawn'
        },
        cols: {
          type: 'number',
          description: `New column count (max: ${MAX_COLS})`
        },
        rows: {
          type: 'number',
          description: `New row count (max: ${MAX_ROWS})`
        }
      },
      required: ['session_id', 'cols', 'rows']
    }
  },
  {
    name: 'pty_kill',
    description: 'Kill a PTY session and its process.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Session ID from pty_spawn'
        },
        signal: {
          type: 'string',
          description: 'Signal to send: SIGHUP, SIGTERM, SIGKILL, SIGINT, SIGQUIT (default: SIGHUP)'
        }
      },
      required: ['session_id']
    }
  },
  {
    name: 'pty_list',
    description: 'List all active PTY sessions.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  }
];

// Tool handlers
const toolHandlers = {
  pty_spawn: async (args) => {
    const session = createSession(args.command, args.args, {
      cwd: args.cwd,
      cols: args.cols,
      rows: args.rows,
      env: args.env
    });

    // Wait a moment for initial output (prompt, etc.)
    await new Promise(resolve => setTimeout(resolve, 100));

    return {
      session_id: session.id,
      pid: session.pty.pid,
      command: session.command,
      cols: session.cols,
      rows: session.rows
    };
  },

  pty_write: async (args) => {
    const session = getSession(args.session_id);

    if (session.exited) {
      return {
        error: 'Session has exited',
        exit_code: session.exitCode,
        signal: session.signal
      };
    }

    // Process escape sequences with validation
    const input = processEscapeSequences(args.input);

    session.pty.write(input);
    session.lastActivity = new Date();

    return { written: input.length };
  },

  pty_read: async (args) => {
    const session = getSession(args.session_id);
    const timeoutMs = Math.min(Math.max(parseInt(args.timeout_ms) || DEFAULT_READ_TIMEOUT_MS, 0), MAX_READ_TIMEOUT_MS);
    const clearBuffer = args.clear_buffer !== false;

    // Wait for output if buffer is empty and session is still running
    if (session.buffer.length === 0 && !session.exited) {
      await new Promise(resolve => setTimeout(resolve, timeoutMs));
    }

    const output = session.buffer;
    if (clearBuffer) {
      session.buffer = '';
    }

    return {
      output,
      exited: session.exited,
      exit_code: session.exitCode,
      signal: session.signal
    };
  },

  pty_resize: async (args) => {
    const session = getSession(args.session_id);

    if (session.exited) {
      return { error: 'Session has exited' };
    }

    // Validate and clamp cols/rows
    const cols = Math.min(Math.max(parseInt(args.cols) || DEFAULT_COLS, 1), MAX_COLS);
    const rows = Math.min(Math.max(parseInt(args.rows) || DEFAULT_ROWS, 1), MAX_ROWS);

    session.pty.resize(cols, rows);
    session.cols = cols;
    session.rows = rows;

    return { cols, rows };
  },

  pty_kill: async (args) => {
    const session = getSession(args.session_id);

    if (!session.exited) {
      // Validate signal
      const allowedSignals = ['SIGHUP', 'SIGTERM', 'SIGKILL', 'SIGINT', 'SIGQUIT'];
      const signal = allowedSignals.includes(args.signal) ? args.signal : 'SIGHUP';
      session.pty.kill(signal);

      // Wait briefly for exit
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    sessions.delete(args.session_id);

    return {
      killed: true,
      exit_code: session.exitCode,
      signal: session.signal
    };
  },

  pty_list: async () => {
    const list = [];
    for (const [id, session] of sessions) {
      list.push({
        session_id: id,
        pid: session.pty.pid,
        command: session.command,
        args: session.args,
        cols: session.cols,
        rows: session.rows,
        exited: session.exited,
        exit_code: session.exitCode,
        created_at: session.createdAt.toISOString(),
        last_activity: session.lastActivity.toISOString()
      });
    }
    return { sessions: list };
  }
};

// Create and configure MCP server
const server = new Server(
  {
    name: 'pty-mcp',
    version: '1.0.0',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// Handle tool listing
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools };
});

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  const handler = toolHandlers[name];
  if (!handler) {
    throw new Error(`Unknown tool: ${name}`);
  }

  try {
    const result = await handler(args || {});
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result, null, 2)
        }
      ]
    };
  } catch (error) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ error: error.message }, null, 2)
        }
      ],
      isError: true
    };
  }
});

/**
 * Gracefully shutdown the server, cleaning up all active sessions.
 * @param {string} signal - The signal that triggered the shutdown
 */
function gracefulShutdown(signal) {
  console.error(`Received ${signal}, shutting down gracefully...`);
  clearInterval(cleanupInterval);

  let cleanupErrors = 0;
  for (const [id, session] of sessions) {
    try {
      if (!session.exited) {
        session.pty.kill();
      }
    } catch (e) {
      cleanupErrors++;
      console.error(`Failed to kill session ${id.slice(0, 8)}...: ${e.message}`);
    }
  }

  if (cleanupErrors > 0) {
    console.error(`Encountered ${cleanupErrors} error(s) during cleanup`);
  }

  console.error('Shutdown complete');
  process.exit(0);
}

// Cleanup on exit
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// Start server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('PTY MCP server running');
}

main().catch((error) => {
  console.error('Failed to start PTY MCP server:', error);
  process.exit(1);
});
