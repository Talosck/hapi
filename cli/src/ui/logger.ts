/**
 * Design decisions:
 * - Logging should be done only through file for debugging, otherwise we might disturb the claude session when in interactive mode
 * - Use info for logs that are useful to the user - this is our UI
 * - File output location: ~/.handy/logs/<date time in local timezone>.log
 */

import chalk from 'chalk'
import { appendFileSync } from 'fs'
import { configuration } from '@/configuration'
import { isProcessAlive } from '@/utils/process'
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join, basename } from 'node:path'
import { readRunnerState } from '@/persistence'

/**
 * Cached `Intl.DateTimeFormat` instances.
 *
 * Building a formatter and resolving the system timezone is expensive
 * (~54 µs per call), and every log line needs a timestamp. The hot paths
 * (a Pi turn logs one line per agent event, thousands per minute) would spend
 * more time building formatters than writing the log. The formatters are
 * immutable, so they are built once and reused.
 *
 * The timezone is resolved once, alongside the formatters: a process that
 * changed `process.env.TZ` mid-run would keep the zone it started in, which
 * matches how the log file name was chosen at startup.
 */
const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone

const logEntryFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: localTimeZone,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3
})

const filenameFormatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone: localTimeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
})

/**
 * Consistent date/time formatting functions
 */
export function createTimestampForFilename(date: Date = new Date()): string {
    return filenameFormatter.format(date).replace(/[: ]/g, '-').replace(/,/g, '') + '-pid-' + process.pid
}

export function createTimestampForLogEntry(date: Date = new Date()): string {
    return logEntryFormatter.format(date)
}

function getSessionLogPath(): string {
  const timestamp = createTimestampForFilename()
  const filename = configuration.isRunnerProcess ? `${timestamp}-runner.log` : `${timestamp}.log`
  return join(configuration.logsDir, filename)
}

class Logger {
  private dangerouslyUnencryptedServerLoggingUrl: string | undefined

  constructor(
    public readonly logFilePath = getSessionLogPath()
  ) {
    // Remote logging enabled only when explicitly set with API URL
    if (process.env.DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING
      && process.env.HAPI_API_URL) {
      this.dangerouslyUnencryptedServerLoggingUrl = process.env.HAPI_API_URL
      console.log(chalk.yellow('[REMOTE LOGGING] Sending logs to server for AI debugging'))
    }
  }

  // Use local timezone for simplicity of locating the logs,
  // in practice you will not need absolute timestamps
  localTimezoneTimestamp(): string {
    return createTimestampForLogEntry()
  }

  debug(message: string, ...args: unknown[]): void {
    this.logToFile(`[${this.localTimezoneTimestamp()}]`, message, ...args)

    // NOTE: @kirill does not think its a good ideas,
    // as it will break us using claude in interactive mode.
    // Instead simply open the debug file in a new editor window.
    //
    // Also log to console in development mode
    // if (process.env.DEBUG) {
    //   this.logToConsole('debug', '', message, ...args)
    // }
  }

  debugLargeJson(
    message: string,
    object: unknown,
    maxStringLength: number = 100,
    maxArrayLength: number = 10,
  ): void {
    if (!process.env.DEBUG) {
      this.debug(`In production, skipping message inspection`)
    }

    // Some of our messages are huge, but we still want to show them in the logs
    const truncateStrings = (obj: unknown): unknown => {
      if (typeof obj === 'string') {
        return obj.length > maxStringLength 
          ? obj.substring(0, maxStringLength) + '... [truncated for logs]'
          : obj
      }
      
      if (Array.isArray(obj)) {
        const truncatedArray = obj.map(item => truncateStrings(item)).slice(0, maxArrayLength)
        if (obj.length > maxArrayLength) {
          truncatedArray.push(`... [truncated array for logs up to ${maxArrayLength} items]` as unknown)
        }
        return truncatedArray
      }
      
      if (obj && typeof obj === 'object') {
        const result: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(obj)) {
          if (key === 'usage') {
            // Drop usage, not generally useful for debugging
            continue
          }
          result[key] = truncateStrings(value)
        }
        return result
      }
      
      return obj
    }

    const truncatedObject = truncateStrings(object)
    const json = JSON.stringify(truncatedObject, null, 2)
    this.logToFile(`[${this.localTimezoneTimestamp()}]`, message, '\n', json)
  }
  
  info(message: string, ...args: unknown[]): void {
    this.logToConsole('info', '', message, ...args)
    this.debug(message, args)
  }
  
  infoDeveloper(message: string, ...args: unknown[]): void {
    // Always write to debug
    this.debug(message, ...args)
    
    // Write to info if DEBUG mode is on
    if (process.env.DEBUG) {
      this.logToConsole('info', '[DEV]', message, ...args)
    }
  }
  
  warn(message: string, ...args: unknown[]): void {
    this.logToConsole('warn', '', message, ...args)
    this.debug(`[WARN] ${message}`, ...args)
  }
  
  getLogPath(): string {
    return this.logFilePath
  }
  
  private logToConsole(level: 'debug' | 'error' | 'info' | 'warn', prefix: string, message: string, ...args: unknown[]): void {
    switch (level) {
      case 'debug': {
        console.log(chalk.gray(prefix), message, ...args)
        break
      }

      case 'error': {
        console.error(chalk.red(prefix), message, ...args)
        break
      }

      case 'info': {
        console.log(chalk.blue(prefix), message, ...args)
        break
      }

      case 'warn': {
        console.log(chalk.yellow(prefix), message, ...args)
        break
      }

      default: {
        this.debug('Unknown log level:', level)
        console.log(chalk.blue(prefix), message, ...args)
        break
      }
    }
  }

  private async sendToRemoteServer(level: string, message: string, ...args: unknown[]): Promise<void> {
    if (!this.dangerouslyUnencryptedServerLoggingUrl) return
    
    try {
      await fetch(this.dangerouslyUnencryptedServerLoggingUrl + '/logs-combined-from-cli-and-mobile-for-simple-ai-debugging', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          timestamp: new Date().toISOString(),
          level,
          message: `${message} ${args.map(a => 
            typeof a === 'object' ? JSON.stringify(a, null, 2) : String(a)
          ).join(' ')}`,
          source: 'cli',
          platform: process.platform
        })
      })
    } catch (error) {
      // Silently fail to avoid disrupting the session
    }
  }

  private logToFile(prefix: string, message: string, ...args: unknown[]): void {
    const logLine = `${prefix} ${message} ${args.map(arg => 
      typeof arg === 'string' ? arg : JSON.stringify(arg)
    ).join(' ')}\n`
    
    // Send to remote server if configured
    if (this.dangerouslyUnencryptedServerLoggingUrl) {
      // Determine log level from prefix
      let level = 'info'
      if (prefix.includes(this.localTimezoneTimestamp())) {
        level = 'debug'
      }
      // Fire and forget, with explicit .catch to prevent unhandled rejection
      this.sendToRemoteServer(level, message, ...args).catch(() => {
        // Silently ignore remote logging errors to prevent loops
      })
    }
    
    // Handle async file path
    try {
      appendFileSync(this.logFilePath, logLine)
    } catch (appendError) {
      if (process.env.DEBUG) {
        console.error('[DEV MODE ONLY THROWING] Failed to append to log file:', appendError)
        throw appendError
      }
      // In production, fail silently to avoid disturbing Claude session
    }
  }
}

// Will be initialized immideately on startup
export let logger = new Logger()

/**
 * How long log files are kept. Logs are diagnostic output: every process
 * writes its own file and nothing ever removed them, so a hub that starts a
 * session per interaction accumulated tens of megabytes per day.
 */
export const DEFAULT_LOG_RETENTION_DAYS = 7
const MS_PER_DAY = 24 * 60 * 60 * 1000
const LOG_FILE_PID_PATTERN = /-pid-(\d+)(?:-runner)?\.log$/

export type LogPruneOptions = {
  logsDir?: string;
  retentionDays?: number;
  now?: number;
};

/**
 * Delete log files whose last write is older than the retention window.
 * Files owned by a live process are kept: appends reopen the path, so
 * unlinking one would only recreate it empty under the running session.
 * Returns the number of files removed; never throws.
 */
export function pruneOldLogFiles(options: LogPruneOptions = {}): number {
  const logsDir = options.logsDir ?? configuration.logsDir
  const retentionDays = options.retentionDays ?? DEFAULT_LOG_RETENTION_DAYS
  const now = options.now ?? Date.now()
  const cutoff = now - retentionDays * MS_PER_DAY

  let entries: string[]
  try {
    entries = readdirSync(logsDir)
  } catch {
    return 0
  }

  let removed = 0
  for (const file of entries) {
    if (!file.endsWith('.log')) {
      continue
    }
    const path = join(logsDir, file)
    try {
      const stats = statSync(path)
      if (!stats.isFile() || stats.mtimeMs >= cutoff) {
        continue
      }
      // Probe liveness only for files old enough to be pruned: on Windows the
      // probe spawns tasklist, and live sessions must keep their log file.
      const pid = LOG_FILE_PID_PATTERN.exec(file)?.[1]
      if (pid !== undefined && isProcessAlive(Number(pid))) {
        continue
      }
      unlinkSync(path)
      removed += 1
    } catch {
      // File vanished or is unreadable; nothing to clean up.
    }
  }

  return removed
}

/**
 * Information about a log file on disk
 */
export type LogFileInfo = {
  file: string;
  path: string;
  modified: Date;
};

/**
 * List runner log files in descending modification time order.
 * Returns up to `limit` entries; empty array if none.
 */
export async function listRunnerLogFiles(limit: number = 50): Promise<LogFileInfo[]> {
  try {
    const logsDir = configuration.logsDir;
    if (!existsSync(logsDir)) {
      return [];
    }

    const logs = readdirSync(logsDir)
      .filter(file => file.endsWith('-runner.log'))
      .map(file => {
        const fullPath = join(logsDir, file);
        const stats = statSync(fullPath);
        return { file, path: fullPath, modified: stats.mtime } as LogFileInfo;
      })
      .sort((a, b) => b.modified.getTime() - a.modified.getTime());

    // Prefer the path persisted by the runner if present (return 0th element if present)
    try {
      const state = await readRunnerState();

      if (!state) {
        return logs;
      }

      if (state.runnerLogPath && existsSync(state.runnerLogPath)) {
        const stats = statSync(state.runnerLogPath);
        const persisted: LogFileInfo = {
          file: basename(state.runnerLogPath),
          path: state.runnerLogPath,
          modified: stats.mtime
        };
        const idx = logs.findIndex(l => l.path === persisted.path);
        if (idx >= 0) {
          const [found] = logs.splice(idx, 1);
          logs.unshift(found);
        } else {
          logs.unshift(persisted);
        }
      }
    } catch {
      // Ignore errors reading runner state; fall back to directory listing
    }

    return logs.slice(0, Math.max(0, limit));
  } catch {
    return [];
  }
}

/**
 * Get the most recent runner log file, or null if none exist.
 */
export async function getLatestRunnerLog(): Promise<LogFileInfo | null> {
  const [latest] = await listRunnerLogFiles(1);
  return latest || null;
}
