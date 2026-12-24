// Python helper embedded as source. OpenCode Desktop plugins cannot ship native modules or
// execute arbitrary files from the plugin folder, so the DB engine runs in a Python 3 child
// process started with `python3 -u -c <source>` (capability: process).
//
// Protocol: one JSON object per line over stdin/stdout.
//   request:  {"id": 1, "op": "query", "path": "/abs/db.sqlite", ...}
//   response: {"id": 1, "ok": true, "result": {...}}
//             {"id": 1, "ok": false, "error": "...", "code": "..."}
//
// Everything the UI receives is bounded: at most 64 columns and `limit` rows, cells in the grid
// are short previews, and larger values stay in a bounded in-process cache for on-demand row
// details and CSV export.

const HELPER_SOURCE = String.raw`import sys, os, json, time, sqlite3, pathlib, csv, io, re
from collections import OrderedDict

try:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
except Exception:
    pass

MAX_COLS = 64
PREVIEW_CHARS = 160
CELL_CACHE_LIMIT = 64 * 1024
RESULT_CACHE_LIMIT = 6 * 1024 * 1024
TOTAL_CACHE_LIMIT = 24 * 1024 * 1024
MAX_CACHED_RESULTS = 8
MAX_LIMIT = 2000
DEFAULT_TIMEOUT = 30.0


class RequestError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def quote_ident(name):
    return '"' + str(name).replace('"', '""') + '"'


def human_size(n):
    try:
        n = int(n)
    except Exception:
        return "0 Б"
    if n < 1024:
        return "%d Б" % n
    if n < 1024 * 1024:
        return ("%.1f КБ" % (n / 1024.0)).replace(".", ",")
    if n < 1024 * 1024 * 1024:
        return ("%.1f МБ" % (n / 1024.0 / 1024.0)).replace(".", ",")
    return ("%.1f ГБ" % (n / 1024.0 / 1024.0 / 1024.0)).replace(".", ",")


def clean_error(exc, readonly):
    msg = str(exc) or exc.__class__.__name__
    low = msg.lower()
    if "interrupted" in low:
        return "timeout", "Запрос остановлен: превышено время ожидания. Увеличьте queryTimeoutSeconds в настройках плагина или упростите запрос."
    if "readonly" in low or "read-only" in low or "query_only" in low:
        return "readonly", "База данных открыта только для чтения. Снимите «Только чтение» в панели просмотрщика, чтобы изменять данные."
    if "file is not a database" in low or "file is encrypted" in low or "not a database" in low:
        return "not_database", "Файл не является базой данных SQLite (или повреждён/зашифрован)."
    if "unable to open database file" in low:
        return "open_failed", "Не удалось открыть файл базы данных. Проверьте путь и права доступа."
    if "database is locked" in low or "database table is locked" in low or "database schema is locked" in low:
        return "locked", "База данных заблокирована другим процессом. Попробуйте ещё раз."
    if "disk i/o error" in low:
        return "io", "Ошибка чтения файла базы данных (диск или файловая система)."
    return "sql", "Ошибка SQLite: " + msg


def make_preview(value):
    if value is None:
        return "NULL"
    if isinstance(value, (bytes, bytearray, memoryview)):
        return "BLOB · " + human_size(len(value))
    if isinstance(value, str):
        s = value.replace("\r\n", " ↵ ").replace("\n", " ↵ ").replace("\r", " ↵ ").replace("\t", " ")
        if len(s) > PREVIEW_CHARS:
            s = s[:PREVIEW_CHARS - 1].rstrip() + "…"
        return s
    if isinstance(value, float):
        if value != value:
            return "NaN"
        if value == float("inf"):
            return "Inf"
        if value == float("-inf"):
            return "-Inf"
        return repr(value)
    return str(value)


def pack_cell(value, budget):
    """Return (preview, packed_detail) and spend from the per-result cache budget."""
    prev = make_preview(value)
    if value is None:
        return prev, ["null", "", 0, False]
    if isinstance(value, (bytes, bytearray, memoryview)):
        b = bytes(value)
        n = len(b)
        keep = min(n, CELL_CACHE_LIMIT)
        if budget[0] <= 0:
            keep = 0
        else:
            keep = min(keep, max(0, budget[0] // 2))
        stored = b[:keep].hex().upper() if keep > 0 else ""
        budget[0] -= len(stored)
        return prev, ["blob", stored, n, keep < n]
    if isinstance(value, str):
        n = len(value)
        keep = min(n, CELL_CACHE_LIMIT)
        if budget[0] <= 0:
            keep = 0
        else:
            keep = min(keep, budget[0])
        stored = value[:keep]
        budget[0] -= len(stored)
        return prev, ["text", stored, n, keep < n]
    if isinstance(value, int):
        s = str(value)
        budget[0] -= len(s)
        return prev, ["integer", s, 0, False]
    if isinstance(value, float):
        if value != value:
            s = "NaN"
        elif value == float("inf"):
            s = "Inf"
        elif value == float("-inf"):
            s = "-Inf"
        else:
            s = repr(value)
        budget[0] -= len(s)
        return prev, ["real", s, 0, False]
    s = str(value)
    budget[0] -= len(s)
    return prev, ["text", s, len(s), False]


class Database:
    def __init__(self):
        self.path = None
        self.conns = {}
        self.deadline = 0.0
        self.cache = OrderedDict()
        self.cache_seq = 0
        self.cache_size = 0

    # ----- connections -------------------------------------------------

    def reset(self):
        for key in list(self.conns.keys()):
            try:
                self.conns[key].close()
            except Exception:
                pass
        self.conns = {}

    def set_path(self, path):
        if not isinstance(path, str) or not path.strip():
            raise RequestError("bad_path", "Путь к базе данных не указан.")
        path = os.path.abspath(path)
        if self.path != path:
            self.reset()
            self.path = path

    def check_path(self):
        if not self.path:
            raise RequestError("bad_path", "Путь к базе данных не указан.")
        if not os.path.isfile(self.path):
            raise RequestError("not_found", "Файл базы данных не найден: " + self.path)
        return self.path

    def connection(self, mode):
        mode = "rw" if mode == "rw" else "ro"
        existing = self.conns.get(mode)
        if existing is not None:
            return existing
        path = self.check_path()
        try:
            if mode == "ro":
                uri = pathlib.Path(path).resolve().as_uri() + "?mode=ro"
                conn = sqlite3.connect(uri, uri=True, timeout=5.0, isolation_level=None)
                conn.execute("PRAGMA busy_timeout = 5000")
                conn.execute("PRAGMA query_only = ON")
            else:
                conn = sqlite3.connect(path, timeout=5.0, isolation_level=None)
                conn.execute("PRAGMA busy_timeout = 5000")
                conn.execute("PRAGMA foreign_keys = ON")
        except sqlite3.Error as exc:
            code, msg = clean_error(exc, mode == "ro")
            raise RequestError(code, msg)
        self.conns[mode] = conn
        return conn

    def begin(self, conn, timeout, default=DEFAULT_TIMEOUT):
        try:
            secs = float(timeout)
        except Exception:
            secs = default
        if secs <= 0:
            secs = default
        if secs > 300:
            secs = 300
        self.deadline = time.monotonic() + secs
        conn.set_progress_handler(self._progress, 20000)
        return secs

    def end(self, conn):
        self.deadline = 0.0
        try:
            conn.set_progress_handler(None, 0)
        except Exception:
            pass

    def _progress(self):
        return 1 if self.deadline and time.monotonic() > self.deadline else 0

    # ----- result cache ------------------------------------------------

    def put_cache(self, columns, rows):
        self.cache_seq += 1
        cid = "r%d" % self.cache_seq
        size = 0
        for row in rows:
            size += 32
            for cell in row:
                val = cell[1]
                if isinstance(val, str):
                    size += len(val) + 16
        entry = {"columns": columns, "rows": rows, "size": size}
        self.cache[cid] = entry
        self.cache_size += size
        while len(self.cache) > 1 and (
            len(self.cache) > MAX_CACHED_RESULTS or self.cache_size > TOTAL_CACHE_LIMIT
        ):
            _, old = self.cache.popitem(last=False)
            self.cache_size -= old["size"]
        return cid

    def get_cache(self, cid):
        entry = self.cache.get(cid)
        if entry is None:
            raise RequestError("stale_cache", "Результат устарел. Выполните запрос или обновите страницу ещё раз.")
        self.cache.move_to_end(cid)
        return entry

    # ----- result building ---------------------------------------------

    def build_result(self, description, raw_rows, has_more, column_offset=0):
        names = [d[0] for d in description] if description is not None else []
        total_cols = len(names)
        if total_cols == 0:
            offset = 0
            indices = []
        else:
            offset = max(0, min(int(column_offset or 0), total_cols - 1))
            indices = list(range(offset, min(offset + MAX_COLS, total_cols)))
        shown = [names[i] for i in indices]
        keys = ["c%d" % i for i in range(len(shown))]
        budget = [RESULT_CACHE_LIMIT]
        cache_rows = []
        out_rows = []
        count = len(shown)
        for rid, row in enumerate(raw_rows):
            obj = {"__rid": str(rid)}
            packed_row = []
            for key_index, source_index in enumerate(indices):
                prev, detail = pack_cell(row[source_index], budget)
                obj[keys[key_index]] = prev
                packed_row.append(detail)
            cache_rows.append(packed_row)
            out_rows.append(obj)
        cid = self.put_cache(shown, cache_rows)
        return {
            "columns": [{"name": shown[i], "key": keys[i]} for i in range(count)],
            "columns_total": total_cols,
            "columns_shown": count,
            "columns_offset": offset,
            "rows": out_rows,
            "has_more": bool(has_more),
            "cache_id": cid,
        }

    # ----- operations --------------------------------------------------

    def meta(self, req):
        conn = self.connection("ro")
        self.begin(conn, req.get("timeout", 15), default=15.0)
        try:
            objects = []
            raw = conn.execute(
                "SELECT name, type, sql FROM sqlite_master "
                "WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' "
                "ORDER BY name COLLATE NOCASE"
            ).fetchall()

            indexes_by_table = {}
            triggers_by_table = {}
            for tbl, name, sql in conn.execute(
                "SELECT tbl_name, name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name COLLATE NOCASE"
            ).fetchall():
                indexes_by_table.setdefault(tbl, []).append({"name": name, "sql": sql or ""})
            for tbl, name, sql in conn.execute(
                "SELECT tbl_name, name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name COLLATE NOCASE"
            ).fetchall():
                triggers_by_table.setdefault(tbl, []).append({"name": name, "sql": sql or ""})

            for name, typ, sql in raw:
                cols = []
                try:
                    for row in conn.execute(
                        'SELECT cid, name, type, "notnull", dflt_value, pk FROM pragma_table_info(?) ORDER BY cid',
                        (name,),
                    ).fetchall():
                        cols.append(
                            {
                                "name": row[1],
                                "type": row[2] or "",
                                "notnull": bool(row[3]),
                                "default": row[4],
                                "pk": int(row[5] or 0),
                            }
                        )
                except sqlite3.Error:
                    cols = []
                fks = []
                try:
                    for row in conn.execute(
                        'SELECT id, seq, "table", "from", "to", on_update, on_delete FROM pragma_foreign_key_list(?) ORDER BY id, seq',
                        (name,),
                    ).fetchall():
                        fks.append(
                            {
                                "table": row[2],
                                "from": row[3],
                                "to": row[4] or "",
                                "on_update": row[5] or "",
                                "on_delete": row[6] or "",
                            }
                        )
                except sqlite3.Error:
                    fks = []
                objects.append(
                    {
                        "name": name,
                        "type": typ,
                        "sql": sql or "",
                        "columns": cols,
                        "indexes": indexes_by_table.get(name, []),
                        "triggers": triggers_by_table.get(name, []),
                        "foreign_keys": fks,
                    }
                )

            info = {"sqlite_version": sqlite3.sqlite_version}
            try:
                st = os.stat(self.path)
                info["size"] = st.st_size
                info["mtime"] = st.st_mtime
            except OSError:
                info["size"] = 0
                info["mtime"] = 0
            for key, pragma in (
                ("page_size", "page_size"),
                ("page_count", "page_count"),
                ("encoding", "encoding"),
                ("journal_mode", "journal_mode"),
                ("user_version", "user_version"),
                ("application_id", "application_id"),
            ):
                try:
                    row = conn.execute("PRAGMA " + pragma).fetchone()
                    if row is not None and len(row) > 0:
                        val = row[0]
                        if isinstance(val, (int, float, str)) and not isinstance(val, bool):
                            info[key] = val
                except sqlite3.Error:
                    pass

            return {"objects": objects, "info": info}
        except sqlite3.Error as exc:
            code, msg = clean_error(exc, True)
            raise RequestError(code, msg)
        finally:
            self.end(conn)

    def data(self, req):
        obj = req.get("object")
        if not isinstance(obj, str) or not obj:
            raise RequestError("bad_request", "Не выбран объект базы данных.")
        try:
            limit = int(req.get("limit", 500))
        except Exception:
            limit = 500
        limit = max(1, min(MAX_LIMIT, limit))
        try:
            offset = int(req.get("offset", 0))
        except Exception:
            offset = 0
        offset = max(0, offset)
        sort = req.get("sort")
        sql = "SELECT * FROM " + quote_ident(obj)
        params = []
        if isinstance(sort, dict) and isinstance(sort.get("column"), str) and sort.get("column"):
            direction = "DESC" if str(sort.get("dir", "")).lower() == "desc" else "ASC"
            sql += " ORDER BY " + quote_ident(sort["column"]) + " " + direction
        sql += " LIMIT ? OFFSET ?"
        params.extend([limit + 1, offset])

        started = time.monotonic()
        conn = self.connection("ro")
        self.begin(conn, req.get("timeout", 15), default=15.0)
        try:
            cur = conn.execute(sql, params)
            raw = cur.fetchmany(limit + 1)
            has_more = len(raw) > limit
            if has_more:
                raw = raw[:limit]
            desc = cur.description
            cur.close()
            try:
                col_offset = int(req.get("column_offset", 0))
            except Exception:
                col_offset = 0
            result = self.build_result(desc, raw, has_more, col_offset)
            result["object"] = obj
            result["offset"] = offset
            result["limit"] = limit
            result["duration_ms"] = int((time.monotonic() - started) * 1000)
            return result
        except sqlite3.Error as exc:
            code, msg = clean_error(exc, True)
            raise RequestError(code, msg)
        finally:
            self.end(conn)

    def query(self, req):
        sql_text = req.get("sql")
        if not isinstance(sql_text, str) or not sql_text.strip():
            raise RequestError("empty_sql", "Введите SQL-запрос.")
        mode = "rw" if req.get("mode") == "rw" else "ro"
        try:
            limit = int(req.get("limit", 500))
        except Exception:
            limit = 500
        limit = max(1, min(MAX_LIMIT, limit))
        stmts = split_statements(sql_text)
        if not stmts:
            raise RequestError("empty_sql", "Введите SQL-запрос.")

        started = time.monotonic()
        conn = self.connection(mode)
        self.begin(conn, req.get("timeout", DEFAULT_TIMEOUT))
        messages = []
        last_desc = None
        last_rows = None
        last_has_more = False
        wrote = False
        try:
            for idx, stmt in enumerate(stmts):
                try:
                    before = conn.total_changes
                    cur = conn.execute(stmt)
                    changes = conn.total_changes - before
                    direct_changes = cur.rowcount if isinstance(cur.rowcount, int) and cur.rowcount >= 0 else changes
                    if cur.description is not None:
                        names = [d[0] for d in cur.description]
                        raw = cur.fetchmany(limit + 1)
                        has_more = len(raw) > limit
                        if has_more:
                            raw = raw[:limit]
                        last_desc = list(cur.description)
                        last_rows = raw
                        last_has_more = has_more
                        cur.close()
                        message = {
                            "kind": "rows",
                            "count": len(raw),
                            "has_more": bool(has_more),
                            "columns": len(names),
                            "text": ("%d стр. (лимит)" % len(raw)) if has_more else ("%d стр." % len(raw)),
                        }
                        if direct_changes > 0:
                            message["changes"] = direct_changes
                            message["text"] += ", изменено строк: %d" % direct_changes
                            if mode == "rw":
                                wrote = True
                        messages.append(message)
                    else:
                        last_desc = None
                        last_rows = None
                        last_has_more = False
                        if mode == "rw":
                            wrote = True
                        if direct_changes > 0:
                            text = "Изменено строк: %d" % direct_changes
                        else:
                            text = "Готово"
                        messages.append({"kind": "ok", "changes": direct_changes, "text": text})
                except sqlite3.Error as exc:
                    code, msg = clean_error(exc, mode == "ro")
                    if len(stmts) > 1:
                        msg = "Оператор %d из %d: %s" % (idx + 1, len(stmts), msg)
                    raise RequestError(code, msg)

            out = {
                "result": None,
                "messages": messages,
                "wrote": bool(wrote),
                "duration_ms": int((time.monotonic() - started) * 1000),
                "statements": len(stmts),
            }
            if last_desc is not None:
                out["result"] = self.build_result(last_desc, last_rows, last_has_more)
            return out
        finally:
            self.end(conn)

    def row(self, req):
        entry = self.get_cache(req.get("cache_id"))
        try:
            index = int(req.get("row"))
        except Exception:
            index = -1
        rows = entry["rows"]
        if index < 0 or index >= len(rows):
            raise RequestError("stale_cache", "Строка не найдена в кэше результата. Обновите данные.")
        cells = []
        for i, packed in enumerate(rows[index]):
            kind, value, length, truncated = packed
            cells.append(
                {
                    "name": entry["columns"][i] if i < len(entry["columns"]) else ("c%d" % i),
                    "kind": kind,
                    "value": value,
                    "length": length,
                    "truncated": bool(truncated),
                }
            )
        return {"cells": cells, "row": index}

    def csv(self, req):
        entry = self.get_cache(req.get("cache_id"))
        buf = io.StringIO()
        writer = csv.writer(buf, lineterminator="\n")
        writer.writerow(entry["columns"])
        for row in entry["rows"]:
            out = []
            for kind, value, length, truncated in row:
                if kind == "null":
                    out.append("")
                elif kind == "blob":
                    out.append(value)
                else:
                    out.append(value)
            writer.writerow(out)
        text = buf.getvalue()
        return {"csv": text, "rows": len(entry["rows"]), "cache_id": req.get("cache_id")}


COMMENT_RE = re.compile(r"--[^\n]*|/\*.*?\*/", re.S)


def has_sql(text):
    return bool(COMMENT_RE.sub("", text).strip())


def split_statements(text):
    stmts = []
    buf = ""
    for ch in text:
        buf += ch
        if ch == ";":
            try:
                complete = sqlite3.complete_statement(buf)
            except Exception:
                complete = False
            if complete:
                if has_sql(buf):
                    stmt = buf.strip()
                    if stmt:
                        stmts.append(stmt)
                buf = ""
    if buf.strip() and has_sql(buf):
        stmt = buf.strip()
        if stmt:
            stmts.append(stmt)
    return stmts


def main():
    db = Database()
    out_stream = sys.stdout
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            if isinstance(req.get("path"), str):
                db.set_path(req.get("path"))
            op = req.get("op")
            if op == "ping":
                result = {"version": sqlite3.sqlite_version, "python": sys.version.split()[0]}
            elif op == "meta":
                result = db.meta(req)
            elif op == "data":
                result = db.data(req)
            elif op == "query":
                result = db.query(req)
            elif op == "row":
                result = db.row(req)
            elif op == "csv":
                result = db.csv(req)
            else:
                raise RequestError("bad_op", "Неизвестная операция: %s" % (op,))
            out = {"id": req_id, "ok": True, "result": result}
        except RequestError as exc:
            out = {"id": req_id, "ok": False, "error": exc.message, "code": exc.code}
        except sqlite3.Error as exc:
            code, msg = clean_error(exc, False)
            out = {"id": req_id, "ok": False, "error": msg, "code": code}
        except Exception as exc:
            out = {"id": req_id, "ok": False, "error": "Внутренняя ошибка помощника: %s" % (exc,), "code": "internal"}
        try:
            out_stream.write(json.dumps(out, ensure_ascii=True, separators=(",", ":")) + "\n")
            out_stream.flush()
        except BrokenPipeError:
            break


if __name__ == "__main__":
    main()
`;

module.exports = { HELPER_SOURCE };
