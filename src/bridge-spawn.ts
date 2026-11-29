/**
 * Spawn the Node HTTP/2 bridge without showing a console window on Windows.
 *
 * `Bun.spawn` accepts `windowsHide` in its type surface but does not honour it
 * here: each bridge became a visible Windows Terminal tab titled `node.exe`.
 * Node's `child_process.spawn` maps `windowsHide` to CREATE_NO_WINDOW, so the
 * bridge keeps its piped stdio and stays invisible.
 */
import { spawn } from "node:child_process";
import { Readable } from "node:stream";

export interface BridgeChildProcess {
  readonly pid: number | undefined;
  readonly stdin: {
    write(data: Uint8Array | string): unknown;
    end(): void;
  };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  kill(): boolean;
}

export function spawnBridgeProcess(scriptPath: string): BridgeChildProcess {
  const child = spawn("node", [scriptPath], {
    stdio: ["pipe", "pipe", "ignore"],
    // Maps to CREATE_NO_WINDOW on Windows; without it the bridge opens a
    // visible console/Windows Terminal tab.
    windowsHide: true,
  });

  if (!child.stdin || !child.stdout) {
    throw new Error("Failed to open bridge stdio pipes");
  }

  let settled = false;
  const exited = new Promise<number>((resolve) => {
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    child.once("close", (code, signal) => finish(code ?? (signal ? 1 : 0)));
    child.once("error", () => finish(1));
  });

  const stdout = Readable.toWeb(
    child.stdout as Readable,
  ) as unknown as ReadableStream<Uint8Array>;

  return {
    pid: child.pid,
    stdin: {
      write(data) {
        child.stdin!.write(data as never);
      },
      end() {
        child.stdin!.end();
      },
    },
    stdout,
    exited,
    kill() {
      try {
        return child.kill();
      } catch {
        return false;
      }
    },
  };
}
