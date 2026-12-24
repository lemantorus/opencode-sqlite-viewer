// Persistent Python helper process for a single database file.
// Spawns `python3 -u -c <HELPER_SOURCE>` (capability: process), speaks line-delimited JSON, and
// rejects every pending request if the helper dies. One process per open database, reused
// across requests; killed on cancel or when idle sessions exceed the LRU limit.

const { HELPER_SOURCE } = require("./helper.js");

const HANDSHAKE_TEST = "import sqlite3; print('sqlite-viewer-ok')";

class WorkerError extends Error {
    /**
     * @param {string} message
     * @param {string} [code]
     */
    constructor(message, code) {
        super(message);
        this.name = "WorkerError";
        this.code = code || "worker";
        /** @type {any[] | undefined} */
        this.messages = undefined;
    }
}

function errorText(error) {
    if (error && typeof error === "object" && "message" in error) return String(error.message);
    return String(error);
}

/**
 * @param {any} env
 * @returns {{ program: string, args: string[] }[]}
 */
function candidateBackends(env) {
    /** @type {{ program: string, args: string[] }[]} */
    const list = [];
    const configured = env.options && env.options.pythonBinary;
    if (typeof configured === "string" && configured.trim()) {
        list.push({ program: configured.trim(), args: [] });
    }
    if (env.platform === "windows") {
        list.push({ program: "python", args: [] });
        list.push({ program: "py", args: ["-3"] });
        list.push({ program: "python3", args: [] });
    } else {
        list.push({ program: "python3", args: [] });
        list.push({ program: "python", args: [] });
    }
    const seen = new Set();
    return list.filter((item) => {
        const key = `${item.program}\u0000${item.args.join("\u0001")}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/**
 * Find a Python 3 interpreter with the sqlite3 module. The result is cached on env.backend.
 *
 * @param {any} env
 * @returns {Promise<{ program: string, args: string[] }>}
 */
async function detectBackend(env) {
    if (env.backend) return env.backend;
    const Process = env.services.Process;
    const failures = [];
    for (const candidate of candidateBackends(env)) {
        let output;
        try {
            output = await Process.RunAsync({
                program: candidate.program,
                args: [...candidate.args, "-c", HANDSHAKE_TEST],
                timeout: 8,
                encoding: "utf8",
            });
        } catch (error) {
            failures.push(`${candidate.program}: ${errorText(error)}`);
            continue;
        }
        if (output && output.ok && String(output.stdout || "").includes("sqlite-viewer-ok")) {
            env.backend = candidate;
            return candidate;
        }
        const why = output && output.error ? output.error : output && output.stderr ? output.stderr.trim().split(/\r?\n/).pop() : "код выхода";
        failures.push(`${candidate.program}: ${String(why || "недоступен").slice(0, 160)}`);
    }
    const configured = env.options && typeof env.options.pythonBinary === "string" && env.options.pythonBinary.trim();
    throw new WorkerError(
        "Не найден Python 3 с модулем sqlite3. Установите python3 (или задайте pythonBinary в настройках плагина)." +
            (configured ? ` Указанный pythonBinary «${configured}» также не сработал.` : "") +
            (failures.length ? ` Проверено: ${failures.join("; ")}` : ""),
        "no_python"
    );
}

/**
 * Reset the cached interpreter detection (used only if options change on hot reload).
 * @param {any} env
 */
function resetBackend(env) {
    env.backend = null;
}

class WorkerClient {
    /**
     * @param {any} env
     * @param {string} path
     */
    constructor(env, path) {
        this.env = env;
        this.path = path;
        /** @type {ProcessHandle | null} */
        this.handle = null;
        this.ready = false;
        /** @type {Promise<void> | null} */
        this.starting = null;
        this.nextId = 1;
        /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void, timer: TaskHandle | null }>} */
        this.pending = new Map();
        this.stdoutBuffer = "";
        this.stderrTail = "";
        /** @type {{ code?: number, error?: string, timedOut: boolean, killed: boolean, stderr?: string } | null} */
        this.lastExit = null;
    }

    exitDetail() {
        const exit = this.lastExit;
        if (!exit) return "";
        const parts = [];
        if (exit.error) parts.push(String(exit.error));
        if (typeof exit.code === "number") parts.push(`код выхода ${exit.code}`);
        if (exit.timedOut) parts.push("таймаут");
        if (exit.killed) parts.push("процесс остановлен");
        if (exit.stderr && String(exit.stderr).trim()) {
            parts.push(String(exit.stderr).trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 260));
        }
        return parts.join("; ");
    }

    isRunning() {
        return Boolean(this.handle && this.ready && this.handle.Running());
    }

    /**
     * @param {string} stream
     * @param {string} text
     */
    onOutput(stream, text) {
        if (stream !== "stdout") {
            // Keep a short tail for diagnostics in unexpected-exit errors.
            this.stderrTail = (this.stderrTail + text).slice(-1200);
            return;
        }
        this.stdoutBuffer += text;
        const lines = this.stdoutBuffer.split("\n");
        this.stdoutBuffer = lines.pop() || "";
        for (const rawLine of lines) {
            const line = rawLine.replace(/\r$/, "").trim();
            if (!line) continue;
            let message;
            try {
                message = JSON.parse(line);
            } catch (error) {
                this.env.services.Console.Warn(`sqlite-viewer helper: некорректный ответ (${line.slice(0, 120)})`);
                continue;
            }
            const entry = this.pending.get(message.id);
            if (!entry) continue;
            this.pending.delete(message.id);
            if (entry.timer) {
                try {
                    entry.timer.cancel();
                } catch {
                    // ignore
                }
            }
            if (message.ok) {
                entry.resolve(message.result === undefined ? {} : message.result);
            } else {
                const err = new WorkerError(String(message.error || "Ошибка помощника базы данных"), message.code || "sql");
                if (message.messages) err.messages = message.messages;
                entry.reject(err);
            }
        }
    }

    /**
     * @param {{ code?: number, error?: string, timedOut: boolean, killed: boolean }} exit
     * @param {ProcessHandle} handle
     */
    onExit(exit, handle) {
        if (this.handle !== handle) return;
        this.handle = null;
        this.ready = false;
        this.stdoutBuffer = "";
        this.lastExit = {
            code: exit.code,
            error: exit.error,
            timedOut: exit.timedOut,
            killed: exit.killed,
            stderr: this.stderrTail,
        };
        let reason = "Процесс-помощник завершился неожиданно.";
        if (exit.error) reason += ` ${exit.error}`;
        else if (typeof exit.code === "number") reason += ` Код выхода: ${exit.code}.`;
        if (exit.timedOut) reason = "Процесс-помощник остановлен по таймауту.";
        if (this.stderrTail.trim()) reason += ` ${this.stderrTail.trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 280)}`;
        this.failAll(new WorkerError(reason, "worker_exit"));
    }

    /**
     * @param {Error} error
     */
    failAll(error) {
        for (const [, entry] of this.pending) {
            if (entry.timer) {
                try {
                    entry.timer.cancel();
                } catch {
                    // ignore
                }
            }
            entry.reject(error);
        }
        this.pending.clear();
    }

    async start() {
        const backend = await detectBackend(this.env);
        if (this.handle && this.ready) return;
        const Process = this.env.services.Process;
        const handle = Process.Spawn({
            program: backend.program,
            args: [...backend.args, "-u", "-c", HELPER_SOURCE],
            keepStdin: true,
            encoding: "utf8",
            env: { PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
        });
        this.handle = handle;
        this.ready = false;
        this.stdoutBuffer = "";
        this.stderrTail = "";
        this.lastExit = null;
        handle.Output.Connect((stream, text) => this.onOutput(stream, text));
        handle.Exited.Connect((exit) => this.onExit(exit, handle));

        try {
            // Let the spawned child reach its read loop before the first write.
            await task.wait(0.05);
            if (this.handle !== handle) {
                const detail = this.exitDetail();
                throw new WorkerError(
                    "Процесс-помощник завершился во время запуска." + (detail ? ` ${detail}` : ""),
                    "worker_exit"
                );
            }
            // Handshake: make sure the interpreter actually started and is reading requests.
            await this.request("ping", {}, { skipEnsure: true, timeoutSec: 12 });
            if (this.handle !== handle) {
                const detail = this.exitDetail();
                throw new WorkerError(
                    "Процесс-помощник завершился во время запуска." + (detail ? ` ${detail}` : ""),
                    "worker_exit"
                );
            }
            this.ready = true;
        } catch (error) {
            if (this.handle === handle) {
                this.handle = null;
                this.ready = false;
                this.failAll(error instanceof Error ? error : new WorkerError(String(error)));
                try {
                    handle.Kill();
                } catch {
                    // already gone
                }
            }
            throw error;
        }
    }

    async ensure() {
        if (this.isRunning()) return;
        if (this.starting) {
            await this.starting;
            return;
        }
        const run = this.start().finally(() => {
            if (this.starting === run) this.starting = null;
        });
        this.starting = run;
        await run;
    }

    /**
     * @param {string} op
     * @param {Record<string, any>} payload
     * @param {{ skipEnsure?: boolean, timeoutSec?: number }} [options]
     * @returns {Promise<any>}
     */
    async request(op, payload, options) {
        const opts = options || {};
        if (!opts.skipEnsure) {
            await this.ensure();
        }
        const handle = this.handle;
        if (!handle || !handle.Running()) {
            throw new WorkerError("Процесс-помощник базы данных не запущен.", "worker_not_running");
        }
        const id = this.nextId;
        this.nextId += 1;
        const message = Object.assign({ id, op, path: this.path }, payload);
        const text = JSON.stringify(message) + "\n";
        const guardSeconds = Number(opts.timeoutSec) > 0 ? Number(opts.timeoutSec) : 45;

        return await new Promise((resolve, reject) => {
            /** @type {{ resolve: (value: any) => void, reject: (error: Error) => void, timer: TaskHandle | null }} */
            const entry = { resolve, reject, timer: null };
            const timer = task.delay(guardSeconds, () => {
                if (!this.pending.has(id)) return;
                this.pending.delete(id);
                const error = new WorkerError("Превышено время ожидания ответа от процесса-помощника.", "timeout");
                reject(error);
                this.kill("Превышено время ожидания ответа от процесса-помощника.");
            });
            entry.timer = timer;
            this.pending.set(id, entry);
            let written = false;
            try {
                written = handle.Write(text);
            } catch (error) {
                written = false;
            }
            if (!written) {
                this.pending.delete(id);
                timer.cancel();
                const detail = this.exitDetail();
                reject(new WorkerError("Не удалось передать запрос процессу-помощнику." + (detail ? ` (${detail})` : " Процесс не запущен или его stdin закрыт."), "worker_write"));
            }
        });
    }

    /**
     * Stop the helper and reject everything waiting on it.
     * @param {string} [reason]
     */
    kill(reason) {
        const handle = this.handle;
        this.handle = null;
        this.ready = false;
        this.stdoutBuffer = "";
        this.failAll(new WorkerError(reason || "Операция отменена.", "cancelled"));
        if (handle) {
            try {
                handle.Kill();
            } catch {
                // The process may have exited on its own.
            }
        }
    }
}

module.exports = { WorkerClient, WorkerError, detectBackend, resetBackend };
