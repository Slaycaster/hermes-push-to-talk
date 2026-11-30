// Runs a command and collects its output. Adapters take a Runner so tests can
// swap in a fake instead of spawning ffmpeg, say or piper.

import { spawn } from "node:child_process";

export interface RunOptions {
  input?: string | Buffer;
  timeoutMs?: number;
}

export interface RunResult {
  stdout: Buffer;
  stderr: string;
}

export type Runner = (cmd: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

export class CommandError extends Error {
  code: number | null;
  stderr: string;
  constructor(message: string, code: number | null, stderr: string) {
    super(message);
    this.code = code;
    this.stderr = stderr;
  }
}

export const runCommand: Runner = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, opts.timeoutMs)
      : undefined;

    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => {
      if (err.length < 8000) err += d.toString();
    });
    child.on("error", (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      const hint = e.code === "ENOENT" ? ` (is "${cmd}" installed and on PATH?)` : "";
      reject(new CommandError(`${cmd} failed to start: ${e.message}${hint}`, null, err));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new CommandError(`${cmd} timed out`, code, err));
      if (code !== 0) {
        const tail = err.trim().split("\n").slice(-3).join(" | ");
        return reject(new CommandError(`${cmd} exited with code ${code}: ${tail}`, code, err));
      }
      resolve({ stdout: Buffer.concat(out), stderr: err });
    });
    child.stdin.on("error", () => {
      /* the process may exit before reading stdin */
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
