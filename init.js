// SQLite Viewer — GUI plugin for OpenCode Desktop.
// Window half: model, helper process lifecycle and contributions (panel, file viewer, command).
// The view lives in lib/view.js; the DB engine runs in a Python child process (lib/worker.js).

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const format = require("./lib/format.js");
const viewLib = require("./lib/view.js");
const { WorkerClient, resetBackend } = require("./lib/worker.js");
const sqlEditor = require("./lib/sql-editor.js");

const PANEL_ID = "main";
const DIALOG_ID = "row";
const MAX_WORKERS = 4;
const MAX_RECENT = 6;
const ROW_DISPLAY_LIMIT = 4000;

function clampInt(value, min, max, fallback) {
    const n = Math.floor(Number(value));
    if (!isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function errorMessage(error) {
    if (!error) return "Unknown error.";
    return error.message ? String(error.message) : String(error);
}

function newDataState() {
    return {
        object: "",
        objectType: "",
        loaded: false,
        loading: false,
        error: "",
        rows: [],
        columns: [],
        cols: [],
        columnsTotal: 0,
        columnsShown: 0,
        colStart: 0,
        page: 0,
        offset: 0,
        hasMore: false,
        sortCol: -1,
        sortDir: "asc",
        selectedRid: null,
        cacheId: null,
        durationMs: null,
        reqId: 0,
        version: 0,
        pageSizeUsed: 0,
    };
}

module.exports = plugin.defineWindow((ctx) => {
    const Process = ctx.GetService("Process");
    const Workspace = ctx.GetService("Workspace");
    const Layout = ctx.GetService("Layout");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");
    const Store = ctx.GetService("Store");
    const System = ctx.GetService("System");
    const Console = ctx.GetService("Console");
    const Sessions = ctx.GetService("Sessions");
    const App = ctx.GetService("App");
    const Images = ctx.GetService("Images");

    const services = { Process, Workspace, Layout, Dialog, Toast, Store, System, Console, Sessions, App, Images };
    const options = ctx.options || {};
    const platform = ["windows", "macos", "linux"].includes(App.Platform) ? App.Platform : "linux";
    const queryTimeout = clampInt(options.queryTimeoutSeconds, 3, 120, 25);
    const metaTimeout = Math.min(15, Math.max(5, queryTimeout));
    const queryLimit = clampInt(options.queryLimit, 50, 2000, 500);
    const defaultPageSize = clampInt(options.pageSize, 50, 2000, 500);

    const changed = ctx.CreateSignal();
    /** @type {StoreValue<string[]>} */
    const recent = Store.Value("recent", []);
    /** @type {StoreValue<number>} */
    const pageSizeStore = Store.Value("page-size", defaultPageSize);
    /** @type {StoreValue<string>} */
    const panelPath = Store.Memory("panel-path", "");

    /** @type {any} */
    const env = { ctx, services, options, platform, queryTimeout, queryLimit, changed, recent, pageSizeStore, panelPath };
    const contractNumber = parseFloat(String(ctx.contract || "1.0"));
    env.hostSupports122 = isFinite(contractNumber) && contractNumber >= 1.22;
    resetBackend(env);

    /** @type {Map<string, any>} */
    const sessions = new Map();

    // Row-details dialog state. Kept in one object with an incrementing attempt so late
    // responses never overwrite a newer row.
    const detail = {
        attempt: 0,
        loading: false,
        error: "",
        cells: null,
        columns: [],
        dbName: "",
        objectName: "",
        rowIndex: -1,
        source: "data",
        cacheId: "",
    };

    function showToast(title, description, variant, duration) {
        Toast.Show({
            title,
            description,
            variant: variant || "default",
            duration: duration || 3500,
        });
    }

    function getSession(path) {
        const key = String(path || "");
        let s = sessions.get(key);
        if (!s) {
            s = {
                key,
                path: key,
                name: format.basename(key),
                worker: null,
                touch: Date.now(),
                meta: null,
                metaVersion: 0,
                metaSeq: 0,
                metaLoading: false,
                refreshing: false,
                error: "",
                tab: "data",
                selected: "",
                readonly: true,
                sideWidth: 0,
                data: newDataState(),
                query: {
                    editor: null,
                    filterEditor: null,
                    editorsReady: false,
                    loading: false,
                    error: "",
                    runningSql: "",
                    result: null,
                    resultVersion: 0,
                    selectedRid: null,
                    colStart: 0,
                    durationMs: null,
                    messages: [],
                    wrote: false,
                    reqId: 0,
                    helperOpen: true,
                    custom: sqlEditor.createSqlEditor(),
                },
                objFilter: "",
            };
            sessions.set(key, s);
        }
        return s;
    }

    function ensureEditors(s) {
        const q = s.query;
        if (q.editorsReady) return;
        q.editorsReady = true;
        q.editor = ctx.CreateEditor("");
        q.editor.Submitted.Connect(() => {
            runQuery(s);
        });
        q.editor.Changed.Connect(() => {
            // Live syntax preview in the SQL helper only needs redraws while the query tab shows.
            if (s.tab === "query") changed.Fire();
        });
        q.filterEditor = ctx.CreateEditor("");
        q.filterEditor.Changed.Connect((text) => {
            const next = String(text || "");
            if (s.objFilter === next) return;
            s.objFilter = next;
            changed.Fire();
        });
    }

    // ----- helpers process ---------------------------------------------

    function evictWorkers(except) {
        const live = [];
        for (const s of sessions.values()) {
            if (s !== except && s.worker && s.worker.isRunning()) live.push(s);
        }
        let over = live.length - (MAX_WORKERS - 1);
        if (over <= 0) return;
        live.sort((a, b) => a.touch - b.touch);
        for (const old of live) {
            if (over <= 0) break;
            if (old.metaLoading || old.data.loading || old.query.loading) continue;
            old.worker.kill("Process stopped after being idle.");
            old.worker = null;
            over -= 1;
        }
    }

    async function request(s, op, payload, guardSeconds) {
        if (!s.worker) {
            s.worker = new WorkerClient(env, s.path);
            evictWorkers(s);
        }
        s.touch = Date.now();
        return await s.worker.request(op, payload, { timeoutSec: guardSeconds });
    }

    function killWorker(s, reason) {
        if (!s.worker) return;
        const worker = s.worker;
        s.worker = null;
        worker.kill(reason || "Operation cancelled.");
    }

    // ----- recent files / panel path -----------------------------------

    function addRecent(path) {
        const current = recent.Get();
        const list = Array.isArray(current) ? current.filter((p) => typeof p === "string" && p.length > 0) : [];
        if (list[0] === path && list.length <= MAX_RECENT) return;
        const next = [path, ...list.filter((p) => p !== path)].slice(0, MAX_RECENT);
        recent.Set(next);
    }

    function openPanelWithPath(path, sessionId) {
        if (!path) return;
        panelPath.Set(path);
        if (sessionId) Layout.OpenPanel(PANEL_ID, { sessionId });
        else Layout.OpenPanel(PANEL_ID);
        changed.Fire();
    }

    async function pickAndOpen(session, opts) {
        const inPanel = Boolean(opts && opts.inPanel);
        const sessionId = opts && opts.sessionId;
        let paths = null;
        try {
            paths = await Workspace.PickFileAsync({
                title: "Choose a SQLite database",
                extensions: ["db", "db3", "sqlite", "sqlite3", "s3db"],
            });
        } catch (error) {
            showToast("Could not open the file picker", errorMessage(error), "error", 6000);
            return;
        }
        if (!paths || paths.length === 0) return;
        const path = String(paths[0] || "");
        if (!path) return;
        if (inPanel) {
            panelPath.Set(path);
            changed.Fire();
        } else {
            openPanelWithPath(path, sessionId);
        }
    }

    function openDroppedPath(path, opts) {
        const target = String(path || "");
        if (!target) return;
        if (opts && opts.inPanel) {
            panelPath.Set(target);
            changed.Fire();
        } else {
            openPanelWithPath(target, opts && opts.sessionId);
        }
    }

    function openRecent(path) {
        if (!path) return;
        panelPath.Set(path);
        changed.Fire();
    }

    // ----- metadata / schema -------------------------------------------

    function ensureLoaded(s) {
        if (s.meta || s.metaLoading || s.error) return;
        task.spawn(loadMeta, s, true);
    }

    async function loadMeta(s, initial) {
        const req = s.metaSeq + 1;
        s.metaSeq = req;
        s.metaLoading = true;
        s.refreshing = !initial;
        if (initial) s.error = "";
        if (!initial) changed.Fire();
        try {
            const res = await request(s, "meta", { timeout: metaTimeout }, metaTimeout + 8);
            if (req !== s.metaSeq) return;
            s.metaLoading = false;
            s.refreshing = false;
            s.error = "";
            s.meta = res;
            s.metaVersion += 1;
            reconcileAfterMeta(s);
            addRecent(s.path);
            changed.Fire();
        } catch (error) {
            if (req !== s.metaSeq) return;
            s.metaLoading = false;
            s.refreshing = false;
            if (s.meta) {
                showToast("Could not refresh the database", errorMessage(error), "error", 6500);
            } else {
                s.error = errorMessage(error);
            }
            changed.Fire();
        }
    }

    function retryMeta(s) {
        if (s.metaLoading) return;
        s.error = "";
        s.metaLoading = true;
        s.refreshing = false;
        task.spawn(loadMeta, s, true);
        changed.Fire();
    }

    function refreshAll(s) {
        if (s.metaLoading || s.data.loading) return;
        task.spawn(loadMeta, s, false);
    }

    function findObject(s, name) {
        return s.meta ? s.meta.objects.find((o) => o.name === name) : null;
    }

    function resetDataForObject(s, name) {
        const d = s.data;
        d.reqId += 1; // invalidate any in-flight response for the previous object
        d.object = name || "";
        d.objectType = name && findObject(s, name) ? findObject(s, name).type : "";
        d.loaded = false;
        d.loading = false;
        d.error = "";
        d.rows = [];
        d.columns = [];
        d.cols = [];
        d.columnsTotal = 0;
        d.columnsShown = 0;
        d.colStart = 0;
        d.page = 0;
        d.offset = 0;
        d.hasMore = false;
        d.sortCol = -1;
        d.sortDir = "asc";
        d.selectedRid = null;
        d.cacheId = null;
        d.durationMs = null;
        d.version += 1;
    }

    function reconcileAfterMeta(s) {
        const objects = s.meta ? s.meta.objects : [];
        const current = objects.find((o) => o.name === s.selected);
        if (!current) {
            const first = objects.find((o) => o.type === "table") || objects[0] || null;
            s.selected = first ? first.name : "";
            resetDataForObject(s, s.selected);
            if (s.selected) startData(s, s.selected, 0, false);
            return;
        }
        const d = s.data;
        if (d.object !== s.selected) {
            resetDataForObject(s, s.selected);
        } else {
            if (d.sortCol >= 0 && !current.columns[d.sortCol]) {
                d.sortCol = -1;
                d.sortDir = "asc";
                d.selectedRid = null;
            }
            if (d.colStart >= current.columns.length) d.colStart = 0;
        }
        const page = d.object === s.selected ? d.page : 0;
        const keepRows = d.loaded && d.rows.length > 0 && d.object === s.selected;
        startData(s, s.selected, page, keepRows);
    }

    function startData(s, objectName, page, keepRows) {
        const d = s.data;
        const objMeta = findObject(s, objectName);
        if (!objMeta) {
            resetDataForObject(s, "");
            return;
        }
        const reqId = d.reqId + 1;
        d.reqId = reqId;
        d.loading = true;
        d.error = "";
        d.object = objectName;
        d.objectType = objMeta.type;
        d.page = Math.max(0, Math.floor(Number(page) || 0));
        if (!keepRows) {
            d.loaded = false;
            d.rows = [];
            d.columns = [];
            d.cols = [];
            d.columnsTotal = 0;
            d.columnsShown = 0;
            d.hasMore = false;
            d.selectedRid = null;
            d.cacheId = null;
            d.durationMs = null;
            d.offset = d.page * clampInt(pageSizeStore.Get(), 50, 2000, defaultPageSize);
        }
        if (d.sortCol >= 0 && !objMeta.columns[d.sortCol]) {
            d.sortCol = -1;
            d.sortDir = "asc";
        }
        const sort = d.sortCol >= 0 ? { column: objMeta.columns[d.sortCol].name, dir: d.sortDir === "desc" ? "desc" : "asc" } : null;
        const pageSize = clampInt(pageSizeStore.Get(), 50, 2000, defaultPageSize);
        const columnOffset = Math.max(0, Math.floor(Number(d.colStart) || 0));

        task.spawn(async () => {
            try {
                const res = await request(
                    s,
                    "data",
                    {
                        object: objectName,
                        limit: pageSize,
                        offset: d.page * pageSize,
                        sort,
                        column_offset: columnOffset,
                        timeout: metaTimeout,
                    },
                    metaTimeout + 8
                );
                if (d.reqId !== reqId) return;
                d.loading = false;
                d.error = "";
                d.object = objectName;
                d.objectType = objMeta.type;
                d.rows = Array.isArray(res.rows) ? res.rows : [];
                d.columns = Array.isArray(res.columns) ? res.columns : [];
                d.columnsTotal = Number(res.columns_total) || d.columns.length;
                d.columnsShown = Number(res.columns_shown) || d.columns.length;
                d.colStart = Number(res.columns_offset) || 0;
                const declaredSlice = (objMeta.columns || []).slice(d.colStart, d.colStart + d.columns.length);
                d.cols = format.decorateColumns(d.columns, d.rows, declaredSlice);
                d.hasMore = Boolean(res.has_more);
                d.cacheId = res.cache_id || null;
                d.durationMs = res.duration_ms != null ? res.duration_ms : null;
                d.offset = res.offset != null ? res.offset : d.page * pageSize;
                d.pageSizeUsed = pageSize;
                d.loaded = true;
                d.selectedRid = null;
                d.version += 1;
            } catch (error) {
                if (d.reqId !== reqId) return;
                d.loading = false;
                d.error = errorMessage(error);
                if (!d.rows.length) d.loaded = false;
            }
            changed.Fire();
        });
    }

    function selectObject(s, name, goData) {
        if (!s.meta) return;
        const obj = findObject(s, name);
        if (!obj) return;
        const different = s.data.object !== name || s.selected !== name;
        s.selected = name;
        if (goData) s.tab = "data";
        if (different) {
            resetDataForObject(s, name);
            startData(s, name, 0, false);
        } else if (goData && !s.data.loaded && !s.data.loading) {
            startData(s, name, s.data.page || 0, s.data.rows.length > 0);
        }
        changed.Fire();
    }

    function setTab(s, tab) {
        if (!tab || s.tab === tab) return;
        if (tab !== "data" && tab !== "query" && tab !== "schema") return;
        s.tab = tab;
        if (tab === "data" && s.selected && !s.data.loaded && !s.data.loading && !s.data.error) {
            startData(s, s.selected, s.data.page || 0, false);
        }
        changed.Fire();
    }

    function sortData(s, key, dir) {
        const d = s.data;
        if (!d.object || d.loading) return;
        const match = /^c(\d+)$/.exec(String(key || ""));
        if (!match) return;
        const index = d.colStart + Number(match[1]);
        const obj = findObject(s, d.object);
        if (!obj || !obj.columns[index]) return;
        d.sortCol = index;
        d.sortDir = dir === "desc" ? "desc" : "asc";
        d.selectedRid = null;
        startData(s, d.object, 0, d.rows.length > 0);
        changed.Fire();
    }

    function gotoPage(s, delta) {
        const d = s.data;
        if (!d.object || d.loading) return;
        const next = d.page + delta;
        if (next < 0) return;
        if (delta > 0 && !d.hasMore) return;
        d.page = next;
        d.selectedRid = null;
        startData(s, d.object, next, d.rows.length > 0);
        changed.Fire();
    }

    function setPageSize(s, size) {
        const next = clampInt(size, 50, 2000, defaultPageSize);
        if (pageSizeStore.Get() === next) return;
        pageSizeStore.Set(next);
        if (s.selected && s.data.object === s.selected && !s.data.loading) {
            s.data.page = 0;
            s.data.selectedRid = null;
            startData(s, s.selected, 0, s.data.rows.length > 0);
        }
        changed.Fire();
    }

    function retryData(s) {
        const d = s.data;
        if (!s.selected || d.loading) return;
        startData(s, s.selected, d.object === s.selected ? d.page : 0, d.rows.length > 0);
        changed.Fire();
    }

    function gotoColumns(s, start) {
        const d = s.data;
        if (!d.object || d.loading) return;
        const next = Math.max(0, Math.floor(Number(start) || 0));
        if (next === d.colStart) return;
        d.colStart = next;
        d.selectedRid = null;
        startData(s, d.object, d.page, d.rows.length > 0);
        changed.Fire();
    }

    function setQueryColStart(s, start) {
        const q = s.query;
        const next = Math.max(0, Math.floor(Number(start) || 0));
        if (next === q.colStart) return;
        q.colStart = next;
        q.selectedRid = null;
        changed.Fire();
    }

    // ----- SQL query ---------------------------------------------------

    function openQueryFor(s) {
        ensureEditors(s);
        const obj = s.selected || (s.meta && s.meta.objects[0] ? s.meta.objects[0].name : "");
        const sql = obj
            ? format.queryForObject(obj, 100)
            : "SELECT name, type, sql\nFROM sqlite_master\nWHERE type IN ('table', 'view')\nORDER BY name;";
        s.tab = "query";
        if (!s.query.custom.failed) {
            sqlEditor.setText(env, s, sql, true);
            return;
        }
        s.query.editor.SetText(sql);
        changed.Fire();
        task.defer(() => {
            if (s.query.editor) s.query.editor.Focus();
        });
    }

    function insertSql(s, text) {
        ensureEditors(s);
        const q = s.query;
        if (q.custom.ready) {
            sqlEditor.insertAtCaret(env, s, text);
            return;
        }
        if (!q.editor) return;
        q.editor.Insert(String(text == null ? "" : text));
        q.editor.Focus();
    }

    function toggleSqlHelper(s) {
        s.query.helperOpen = !s.query.helperOpen;
        changed.Fire();
    }

    function runQuery(s) {
        const q = s.query;
        if (q.loading) return;
        const sql = q.custom.ready ? q.custom.text : q.editor ? q.editor.Text() : "";
        if (!sql.trim()) {
            if (q.custom.ready) {
                task.defer(() => Layout.Focus("sql-surface"));
            } else {
                task.defer(() => {
                    if (q.editor) q.editor.Focus();
                });
            }
            return;
        }
        const reqId = q.reqId + 1;
        q.reqId = reqId;
        q.loading = true;
        q.error = "";
        q.runningSql = sql;
        q.result = null;
        q.resultVersion += 1;
        q.selectedRid = null;
        q.colStart = 0;
        q.messages = [];
        q.wrote = false;
        q.durationMs = null;
        const mode = s.readonly ? "ro" : "rw";
        changed.Fire();

        task.spawn(async () => {
            let res;
            try {
                res = await request(
                    s,
                    "query",
                    { sql, limit: queryLimit, mode, timeout: queryTimeout },
                    queryTimeout + 12
                );
            } catch (error) {
                if (q.reqId !== reqId) return;
                q.loading = false;
                q.error = errorMessage(error);
                changed.Fire();
                return;
            }
            if (q.reqId !== reqId) return;
            q.loading = false;
            q.durationMs = res.duration_ms != null ? res.duration_ms : null;
            q.messages = Array.isArray(res.messages) ? res.messages : [];
            q.wrote = Boolean(res.wrote);
            if (res.result) {
                const cols = Array.isArray(res.result.columns) ? res.result.columns : [];
                const rows = Array.isArray(res.result.rows) ? res.result.rows : [];
                q.result = {
                    columns: cols,
                    cols: format.decorateColumns(cols, rows, undefined),
                    rows,
                    columnsTotal: Number(res.result.columns_total) || cols.length,
                    columnsShown: Number(res.result.columns_shown) || cols.length,
                    hasMore: Boolean(res.result.has_more),
                    cacheId: res.result.cache_id || null,
                    version: q.resultVersion,
                };
            } else {
                q.result = null;
            }
            q.selectedRid = null;
            changed.Fire();
            if (res.wrote) {
                // Re-read schema and the open table page after DDL/DML.
                task.spawn(loadMeta, s, false);
            }
        });
    }

    function cancelAll(s) {
        s.metaSeq += 1;
        s.data.reqId += 1;
        s.query.reqId += 1;
        const hadMeta = s.metaLoading;
        const hadData = s.data.loading;
        const hadQuery = s.query.loading;
        if (hadMeta) {
            s.metaLoading = false;
            s.refreshing = false;
            if (!s.meta) s.error = "Loading cancelled.";
        }
        if (hadData) {
            s.data.loading = false;
            s.data.error = "Loading cancelled.";
        }
        if (hadQuery) {
            s.query.loading = false;
            s.query.error = "Query cancelled.";
        }
        killWorker(s, "Operation cancelled.");
        changed.Fire();
    }

    // ----- row details / clipboard -------------------------------------

    function openRow(s, source, columns, cacheId, rowIndex, row) {
        if (!row || !cacheId) return;
        const attempt = detail.attempt + 1;
        detail.attempt = attempt;
        detail.loading = true;
        detail.error = "";
        detail.cells = null;
        detail.dbName = s.name;
        detail.objectName = source === "query" ? "query result" : s.selected || s.data.object;
        detail.rowIndex = rowIndex;
        detail.source = source;
        detail.cacheId = cacheId;
        detail.columns = columns.map((column) => ({
            name: column.name,
            preview: row[column.key] == null ? "NULL" : String(row[column.key]),
        }));
        if (source === "query") s.query.selectedRid = row.__rid || null;
        else s.data.selectedRid = row.__rid || null;
        Dialog.Open(DIALOG_ID);
        changed.Fire();

        task.spawn(async () => {
            try {
                const res = await request(s, "row", { cache_id: cacheId, row: rowIndex, timeout: 12 }, 20);
                if (detail.attempt !== attempt) return;
                detail.cells = Array.isArray(res.cells) ? res.cells : [];
                detail.loading = false;
                detail.error = "";
                changed.Fire();
            } catch (error) {
                if (detail.attempt !== attempt) return;
                detail.loading = false;
                detail.error = errorMessage(error);
                changed.Fire();
            }
        });
    }

    function openRowFromData(s, index, row) {
        openRow(s, "data", s.data.columns, s.data.cacheId, index, row);
    }

    function openRowFromQuery(s, index, row) {
        if (!s.query.result) return;
        openRow(s, "query", s.query.result.columns, s.query.result.cacheId, index, row);
    }

    function copyCsv(s, source) {
        const result = source === "query" ? s.query.result : null;
        const cacheId = source === "query" ? result && result.cacheId : s.data.cacheId;
        if (!cacheId) return;
        if (source === "data" && s.data.loading) return;
        if (source === "query" && s.query.loading) return;
        task.spawn(async () => {
            try {
                const res = await request(s, "csv", { cache_id: cacheId, timeout: 20 }, 32);
                System.CopyText(String(res.csv || ""));
                showToast("CSV copied to clipboard", `${format.rowsLabel(res.rows || 0)} · ${format.bytes(String(res.csv || "").length)}`, "success", 3000);
            } catch (error) {
                showToast("Could not copy CSV", errorMessage(error), "error", 6000);
            }
        });
    }

    function copyText(text, title) {
        System.CopyText(String(text == null ? "" : text));
        showToast(title || "Copied to clipboard", undefined, "success", 2200);
    }

    async function toggleReadonly(s, next) {
        if (!s || s.readonly === next) return;
        if (s.data.loading || s.query.loading) {
            changed.Fire();
            return;
        }
        if (next === false) {
            const confirmed = await Dialog.ConfirmAsync({
                title: "Allow database modifications?",
                body: `Queries against "${s.name}" will be able to change data and schema. Enable writes only if you understand the risk.`,
                confirmLabel: "Allow writes",
                cancelLabel: "Read only",
                destructive: true,
            });
            if (!confirmed) {
                changed.Fire();
                return;
            }
        }
        s.readonly = next;
        changed.Fire();
    }

    // ----- panel / file viewer wiring ----------------------------------

    function renderPanelView(view, props) {
        const path = panelPath.Get();
        if (!path) {
            return viewLib.renderWelcome(env, view, { width: props.width, sessionId: props.sessionId, inPanel: true });
        }
        const s = getSession(path);
        ensureEditors(s);
        ensureLoaded(s);
        return viewLib.renderDatabase(env, view, s, {
            width: props.width,
            sessionId: props.sessionId,
            placement: props.placement,
            inPanel: true,
            active: props.active,
        });
    }

    function renderFileViewer(view, props) {
        const abs = format.joinPath(props.directory || "", props.path);
        const s = getSession(abs);
        ensureEditors(s);
        ensureLoaded(s);
        let width = 0;
        try {
            const side = Layout.SideWidth();
            if (typeof side === "number" && isFinite(side) && side > 0) width = side;
        } catch {
            width = 0;
        }
        if (!width) width = 960;
        return viewLib.renderDatabase(env, view, s, {
            width,
            sessionId: props.sessionId,
            directory: props.directory,
            inPanel: false,
            fromFileViewer: true,
        });
    }

    // `openSqlitePanel(input)` handles `/sqlite [path]` and the palette command.
    function openSqlitePanel(input) {
        const text = String(input == null ? "" : input).trim();
        if (text) {
            const cleaned = text.replace(/^["']+|["']+$/g, "");
            const routed = Sessions.Routed();
            const full = format.joinPath(routed ? routed.directory : "", cleaned);
            openPanelWithPath(full);
            return;
        }
        Layout.TogglePanel(PANEL_ID);
    }

    // Full action surface handed to the view.
    const actions = {
        // navigation
        selectObject,
        setTab,
        openQueryFor,
        insertSql,
        toggleSqlHelper,
        setupSqlSurface: (s, width, height, dark) => sqlEditor.setup(env, s, width, height, dark),
        sqlKeyDown: (s, ev) => sqlEditor.onKeyDown(env, s, ev),
        sqlPointerDown: (s, ev) => sqlEditor.onPointerDown(env, s, ev),
        sqlPointerMove: (s, ev) => sqlEditor.onPointerMove(env, s, ev),
        sqlPointerUp: (s) => sqlEditor.onPointerUp(env, s),
        sqlScroll: (s, ev) => sqlEditor.onScroll(env, s, ev),
        // data tab
        sortData,
        gotoPage,
        setPageSize,
        gotoColumns,
        retryData,
        // query tab
        runQuery,
        cancelAll,
        copyCsv,
        setQueryColStart,
        // schema / toolbar
        refreshAll,
        retryMeta,
        copyText,
        toggleReadonly,
        // details
        openRowFromData,
        openRowFromQuery,
        // opening files
        pickAndOpen,
        openDroppedPath,
        openRecent,
        openPanelWithPath,
        // constants
        platform,
        pageSizes: [100, 250, 500, 1000, 2000],
        queryLimit,
        queryTimeout,
        metaTimeout,
        rowDisplayLimit: ROW_DISPLAY_LIMIT,
        detail,
    };
    env.actions = actions;
    env.model = actions;

    // ----- contributions -----------------------------------------------

    ctx.AddDialog({
        id: DIALOG_ID,
        title: "Row values",
        size: "large",
        render: (view) => viewLib.renderRowDialog(env, view),
    });

    ctx.AddPanel({
        id: PANEL_ID,
        title: "SQLite",
        description: "Browse SQLite databases and run SQL queries",
        icon: "archive",
        order: 45,
        width: 640,
        mobile: { title: "SQLite", order: 45, kind: "menu", icon: "archive" },
        render: renderPanelView,
    });

    ctx.AddFileViewer({
        id: "sqlite",
        title: "SQLite Viewer",
        extensions: ["db", "db3", "sqlite", "sqlite3", "s3db"],
        render: renderFileViewer,
    });

    ctx.AddCommand({
        id: "open",
        title: "SQLite: Open database",
        description: "Browse tables and run SQL queries against a SQLite file in the side panel",
        keywords: "sqlite sql database table viewer query rows browse",
        group: "SQLite",
        section: "session",
        bind: "mod+alt+q",
        slash: { name: "sqlite", arguments: true },
        requiresSession: true,
        run: (input) => openSqlitePanel(input),
    });

    ctx.AddMenuItem({
        menu: "session.panel",
        id: "open",
        title: "SQLite: Open database",
        icon: "archive",
        order: 55,
        when: (sessionId) => Boolean(sessionId) && Sessions.Get(sessionId) != null,
        run: (sessionId) => {
            Layout.OpenPanel(PANEL_ID, sessionId ? { sessionId } : undefined);
        },
    });

    ctx.Disposing.Connect(() => {
        for (const s of sessions.values()) {
            sqlEditor.dispose(env, s);
            if (s.worker) {
                const worker = s.worker;
                s.worker = null;
                worker.kill("Plugin unloaded.");
            }
        }
    });
});
