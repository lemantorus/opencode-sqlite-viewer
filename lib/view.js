// UI for SQLite Viewer. Pure render functions built on @opencode/ui nodes.
// Heavy lists use native widgets (ui.table, ui.virtualList) and nested view.Memo keys so an
// unchanged frame builds no JS nodes; typing in the SQL editor does not rebuild the table.

const ui = require("@opencode/ui");
const format = require("./format.js");

const WELCOME_MAX = 540;
const WIDE_THRESHOLD = 620;
const PAGE_SIZE_OPTIONS = [100, 250, 500, 1000, 2000];
function progressBar(props) {
    if (typeof ui.progressBar === "function") return ui.progressBar(props);
    return ui.box({ key: props.key, w: "full", h: props.height || 2, fill: "accent", radius: 1 });
}

// ui.table was added in contract 1.22. On older hosts draw a virtualized table with ui.virtualList
// so sorting, column paging, row selection and row details keep working.
function renderTable(env, view, props) {
    if (typeof ui.table === "function") return ui.table(props);
    const columns = Array.isArray(props.columns) ? props.columns : [];
    const rows = Array.isArray(props.rows) ? props.rows : [];
    const rowKey = props.rowKey || "id";
    const selectedKey = props.selectedKey != null ? String(props.selectedKey) : "";
    const sortKey = props.sortKey || "";
    const sortDir = props.sortDir || "";
    const listVersion = `${props.key || "t"}:${rows.length}:${selectedKey}:${sortKey}:${sortDir}`;
    const headerCells = columns.map((col) => {
        const active = sortKey === col.key;
        const title = col.title + (active ? (sortDir === "desc" ? " ↓" : " ↑") : "");
        return ui.row(
            {
                key: `th-${col.key}`,
                role: "button",
                label: title,
                w: col.width || 100,
                h: 26,
                px: 8,
                align: "center",
                justify: col.align === "end" ? "end" : "start",
                hover: col.sortable && props.onSort ? "surface-hover" : undefined,
                onPress:
                    col.sortable && props.onSort
                        ? view.Handler(() => props.onSort({ key: col.key, dir: active && sortDir === "asc" ? "desc" : "asc" }))
                        : undefined,
            },
            [ui.text(title, { size: 11, weight: "semibold", mono: true, color: active ? "text-strong" : "text-weak", truncate: true, noWrap: true })]
        );
    });
    const header = ui.row({ key: "table-head", w: "full", h: 26, align: "center", fill: "surface-1" }, headerCells);
    const list = ui.virtualList({
        key: "table-rows",
        w: "full",
        grow: 1,
        minH: 0,
        count: rows.length,
        estimatedRowHeight: 26,
        gap: 0,
        version: listVersion,
        rowKey: (index) => String(rows[index] ? rows[index][rowKey] : index),
        renderRow: (index) => {
            const row = rows[index] || {};
            const rid = String(row[rowKey] != null ? row[rowKey] : index);
            const selected = selectedKey !== "" && rid === selectedKey;
            const cells = columns.map((col) =>
                ui.text(String(row[col.key] == null ? "" : row[col.key]), {
                    key: col.key,
                    w: col.width || 100,
                    h: 26,
                    px: 8,
                    size: 12,
                    mono: col.mono !== false,
                    lineHeight: 26,
                    color: selected ? "text-strong" : "text-base",
                    textAlign: col.align === "end" ? "end" : "start",
                    noWrap: true,
                    truncate: true,
                })
            );
            return ui.row(
                {
                    key: `tr-${rid}`,
                    role: "button",
                    label: `row ${index + 1}`,
                    w: "full",
                    h: 26,
                    align: "center",
                    selected,
                    hover: "surface-hover",
                    hoverTransition: "instant",
                    onPress: props.onRowPress ? view.Handler(() => props.onRowPress({ row, index, key: rid })) : undefined,
                },
                cells
            );
        },
    });
    return ui.col({ key: props.key || "table", w: "full", grow: 1, minH: 0, gap: 0 }, [header, list]);
}

const SQL_HELPER_KEYWORDS = [
    "SELECT",
    "FROM",
    "WHERE",
    "JOIN",
    "ON",
    "GROUP BY",
    "ORDER BY",
    "HAVING",
    "LIMIT",
    "OFFSET",
    "INSERT INTO",
    "VALUES",
    "UPDATE",
    "SET",
    "DELETE FROM",
    "CREATE TABLE",
    "ALTER TABLE",
    "PRAGMA",
    "COUNT(*)",
    "AS",
];

// Frozen style objects decode once in the host and can be reused across renders.
const TITLE = Object.freeze({ size: 13, weight: "semibold", color: "text-strong", noWrap: true, truncate: true });
const CAPTION = Object.freeze({ size: 12, color: "text-weak" });
const SMALL = Object.freeze({ size: 11, color: "text-weaker" });
const MONO_SMALL = Object.freeze({ size: 11, mono: true, color: "text-weak" });
const SECTION_TITLE = Object.freeze({ size: 12, weight: "medium", color: "text-weak" });

function centered(children, extra) {
    return ui.col(Object.assign({ w: "full", grow: 1, minH: 0, center: true, px: 24, gap: 10 }, extra || {}), children);
}

function kindLabel(kind) {
    switch (kind) {
        case "null":
            return "NULL";
        case "integer":
            return "INTEGER";
        case "real":
            return "REAL";
        case "text":
            return "TEXT";
        case "blob":
            return "BLOB";
        default:
            return "PREVIEW";
    }
}

function cellBody(cell, env) {
    const kind = cell.kind;
    if (kind === "null") return { text: "NULL", meta: "" };
    const raw = cell.value == null ? "" : String(cell.value);
    if (kind === "preview") return { text: raw, meta: "" };
    if (kind === "blob") {
        const total = Number(cell.length) || 0;
        let meta = `BLOB · ${format.bytes(total)} · HEX`;
        if (cell.truncated) meta += ` · first ${format.bytes(Math.floor(raw.length / 2))} kept`;
        let text = raw;
        if (text.length > 2048) text = text.slice(0, 2048) + "\n…";
        return { text: text.length ? text : "(empty BLOB)", meta };
    }
    if (kind === "text") {
        const total = Number(cell.length) || raw.length;
        let meta = `TEXT · ${total} chars`;
        if (cell.truncated) meta += ` · first ${format.bytes(raw.length)} kept`;
        let text = raw;
        const limit = env.actions.rowDisplayLimit || 4000;
        if (text.length > limit) text = text.slice(0, limit) + "\n…";
        return { text: text.length ? text : "(empty string)", meta };
    }
    if (kind === "integer") return { text: raw, meta: "INTEGER" };
    if (kind === "real") return { text: raw, meta: "REAL" };
    return { text: raw, meta: kindLabel(kind) };
}

function copyValueOf(cell) {
    if (cell.kind === "null") return "";
    return cell.value == null ? "" : String(cell.value);
}

/**
 * Pick how many leading columns fit the table width and compute explicit widths that fill it.
 * `ui.table` packs columns tightly and clips overflow instead of scrolling horizontally, so the
 * viewer slices wide tables into column pages and gives every visible column a real width.
 *
 * @param {{ numeric: boolean, minW: number }[]} cols
 * @param {number} tableWidth
 * @returns {{ count: number, widths: number[] }}
 */
function computeColumnLayout(cols, tableWidth) {
    const avail = Math.max(200, Math.floor(Number(tableWidth) || 0) - 24);
    if (!cols || cols.length === 0) return { count: 0, widths: [] };
    const metas = cols.map((col) => {
        const natural = Math.max(56, Math.min(360, Math.round(Number(col.minW) || 72)));
        let base = col.numeric ? 56 : natural > 140 ? 110 : 68;
        base = Math.min(base, natural);
        return { base, natural };
    });
    let count = 0;
    let baseSum = 0;
    for (let i = 0; i < metas.length; i += 1) {
        if (count > 0 && baseSum + metas[i].base > avail) break;
        baseSum += metas[i].base;
        count += 1;
    }
    count = Math.max(1, Math.min(count, metas.length));
    baseSum = 0;
    let naturalSum = 0;
    for (let i = 0; i < count; i += 1) {
        baseSum += metas[i].base;
        naturalSum += metas[i].natural;
    }
    const fill = naturalSum <= avail;
    const totalPot = Math.max(1, naturalSum - baseSum);
    const raw = [];
    for (let i = 0; i < count; i += 1) {
        if (fill) {
            raw.push(metas[i].natural + (avail - naturalSum) * (metas[i].natural / naturalSum));
        } else {
            raw.push(metas[i].base + (avail - baseSum) * ((metas[i].natural - metas[i].base) / totalPot));
        }
    }
    const widths = [];
    let used = 0;
    for (let i = 0; i < count; i += 1) {
        const value = i === count - 1 ? avail - used : Math.round(raw[i]);
        widths.push(Math.max(40, value));
        used += widths[i];
    }
    // Guard against rounding drift on the final width; the sum stays equal to avail.
    if (count > 0) {
        let sum = 0;
        for (let i = 0; i < count - 1; i += 1) sum += widths[i];
        widths[count - 1] = Math.max(40, avail - sum);
    }
    return { count, widths };
}

// ----- welcome -------------------------------------------------------

function renderWelcome(env, view, opts) {
    const width = Number(opts && opts.width) || 0;
    const narrow = width > 0 && width < 560;
    const version = `${env.changed.Version()}:${env.recent.Version()}:${width}`;
    return view.Memo("sqlite-welcome", version, () => {
        const raw = env.recent.Get();
        const recent = Array.isArray(raw) ? raw.filter((p) => typeof p === "string" && p.length > 0).slice(0, 5) : [];

        const recentRows = recent.map((path, index) => {
            const name = format.basename(path);
            return ui.row(
                {
                    key: `recent-${index}`,
                    role: "button",
                    label: `${name}, ${path}`,
                    w: "full",
                    h: 48,
                    px: 10,
                    gap: 10,
                    align: "center",
                    radius: 6,
                    fill: "surface-1",
                    border: "border-weak",
                    hover: "surface-hover",
                    press: "surface-press",
                    hoverTransition: "instant",
                    hoverGroup: true,
                    onPress: view.Handler(() => env.actions.openRecent(path)),
                },
                [
                    ui.col({ w: 28, h: 28, radius: 6, fill: "surface-2", center: true }, [
                        ui.icon("archive", { size: 15, color: "icon-weak" }),
                    ]),
                    ui.col({ grow: 1, minW: 0, gap: 1 }, [
                        ui.text(name, { size: 13, weight: "medium", color: "text-strong", truncate: true, noWrap: true }),
                        ui.text(path, { size: 11, color: "text-weaker", truncate: true, noWrap: true }),
                    ]),
                    ui.icon("chevron-right", { size: 14, color: "icon-weak", revealOnHover: true }),
                ]
            );
        });

        const children = [
            ui.row({ key: "welcome-head", gap: 12, align: "center" }, [
                ui.col({ w: 52, h: 52, radius: 13, fill: "surface-1", border: "border-weak", center: true }, [
                    ui.icon("archive", { size: 26, color: "icon-base" }),
                ]),
                ui.col({ gap: 1 }, [
                    ui.text("SQLite Viewer", { size: 19, weight: "semibold", color: "text-strong", noWrap: true }),
                    ui.text("fast browsing without loading the whole database", CAPTION),
                ]),
            ]),
            ui.text(
                "Tables, views, schema and SQL queries. Rows are loaded page by page in a background process, so even large databases open instantly.",
                { size: 13, lineHeight: 20, color: "text-weak", textAlign: "center", wrap: true, w: "full" }
            ),
            ui.row({ key: "welcome-actions", w: "full", gap: 8, justify: "center", align: "center" }, [
                ui.button({
                    key: "welcome-open",
                    text: "Open database file…",
                    icon: "folder",
                    variant: "primary",
                    onPress: view.Handler(async () => {
                        await env.actions.pickAndOpen(null, { inPanel: true });
                    }),
                }),
            ]),
            ui.text("…or drop a .db / .sqlite / .sqlite3 file onto this panel", { size: 11, color: "text-weaker", textAlign: "center", wrap: true }),
        ];

        if (recentRows.length > 0) {
            children.push(
                ui.col({ key: "welcome-recent", w: "full", gap: 6, mt: 6 }, [
                    ui.row({ w: "full", px: 2, align: "center", gap: 6 }, [
                        ui.text("Recent databases", SECTION_TITLE),
                        ui.spacer(),
                    ]),
                    ...recentRows,
                ])
            );
        }

        children.push(
            ui.row({ key: "welcome-ro", gap: 6, align: "center", mt: 4 }, [
                ui.icon("lock", { size: 12, color: "icon-weaker" }),
                ui.text("Databases open read-only by default.", SMALL),
            ])
        );

        /** @type {any} */
        const welcomeFrame = { key: "sqlite-welcome-frame", w: "full", h: "full", fill: "bg-base" };
        if (env.hostSupports122) {
            welcomeFrame.onFileDrop = view.Handler((event) => {
                const paths = (event && event.paths) || [];
                if (paths.length > 0) {
                    env.actions.openDroppedPath(paths[0], { inPanel: true, sessionId: opts && opts.sessionId });
                }
            });
        }
        return ui.frame(
            welcomeFrame,
            [
                ui.col({ key: "welcome-scroll", w: "full", h: "full", grow: 1, minH: 0, scrollY: true, align: "center", px: narrow ? 16 : 28, py: 24 }, [
                    ui.col({ key: "welcome-content", w: "full", maxW: WELCOME_MAX, gap: 12, align: "center", py: 8 }, children),
                ]),
            ]
        );
    });
}

// ----- states --------------------------------------------------------

function renderOpenError(env, view, s, opts) {
    return centered([
        ui.col({ w: 56, h: 56, radius: 14, fill: "status-danger-bg", center: true }, [
            ui.icon("warning", { size: 26, color: "status-danger" }),
        ]),
        ui.text("Could not open database", { size: 16, weight: "semibold", color: "text-strong", textAlign: "center", wrap: true }),
        ui.text(s.name, { size: 13, weight: "medium", color: "text-base", textAlign: "center", wrap: true }),
        ui.text(s.path, { size: 11, mono: true, color: "text-weaker", textAlign: "center", wrap: true }),
        ui.col({ maxW: 540, w: "full", px: 12, py: 10, radius: 6, fill: "status-danger-bg" }, [
            ui.text(s.error || "Unknown error.", { size: 12, mono: true, lineHeight: 18, color: "text-base", wrap: true, selectable: true }),
        ]),
        ui.row({ gap: 8, align: "center", justify: "center", mt: 4, wrap: true }, [
            ui.button({
                key: "retry-open",
                text: "Retry",
                variant: "primary",
                size: "small",
                onPress: view.Handler(() => env.actions.retryMeta(s)),
            }),
            ui.button({
                key: "pick-other",
                text: "Open another…",
                variant: "neutral",
                size: "small",
                onPress: view.Handler(async () => {
                    await env.actions.pickAndOpen(s, { inPanel: Boolean(opts.inPanel), sessionId: opts.sessionId });
                }),
            }),
        ]),
    ]);
}

function renderOpening(env, view, s) {
    return centered([
        ui.loader({ key: "opening-loader", size: 24 }),
        ui.text("Opening database…", { size: 14, weight: "medium", color: "text-strong" }),
        ui.text(s.name, { size: 13, weight: "semibold", color: "text-strong", textAlign: "center", wrap: true }),
        ui.text(s.path, { size: 11, mono: true, color: "text-weaker", textAlign: "center", wrap: true, maxW: 460 }),
        ui.button({
            key: "opening-cancel",
            text: "Cancel",
            variant: "ghost",
            size: "small",
            onPress: view.Handler(() => env.actions.cancelAll(s)),
        }),
    ]);
}

// Shared empty state for "no tables yet".
function renderEmptyDatabase(env, view, s, opts) {
    return centered([
        ui.col({ w: 52, h: 52, radius: 13, fill: "surface-1", border: "border-weak", center: true }, [
            ui.icon("archive", { size: 24, color: "icon-weak" }),
        ]),
        ui.text("This database has no tables or views", { size: 14, weight: "medium", color: "text-strong", textAlign: "center" }),
        ui.text("Switch to the SQL tab to create tables. Turn off Read-only to make changes.", {
            size: 12,
            lineHeight: 18,
            color: "text-weak",
            textAlign: "center",
            wrap: true,
            maxW: 420,
        }),
        ui.button({
            key: "empty-open-query",
            text: "Open SQL query",
            icon: "code",
            variant: "neutral",
            size: "small",
            onPress: view.Handler(() => env.actions.setTab(s, "query")),
        }),
    ]);
}

// ----- explorer ------------------------------------------------------

function renderExplorer(env, view, s) {
    const objects = s.meta.objects;
    const needle = String(s.objFilter || "").trim().toLowerCase();
    const filtered = needle ? objects.filter((o) => o.name.toLowerCase().includes(needle)) : objects;

    const header = ui.row({ key: "explorer-head", w: "full", px: 10, pt: 10, pb: 4, gap: 6, align: "center" }, [
        ui.text("Objects", Object.assign({}, SECTION_TITLE, { size: 11 })),
        ui.badge({ text: String(objects.length), variant: "neutral" }),
    ]);

    const search = ui.col({ key: "explorer-search", w: "full", px: 8, pb: 6 }, [
        ui.field({
            key: "obj-filter",
            editor: s.query.filterEditor,
            placeholder: "Filter tables…",
            size: "small",
            icon: "magnifying-glass",
            clearable: s.objFilter.length > 0,
            w: "full",
            label: "Filter database objects",
        }),
    ]);

    let list;
    if (filtered.length === 0) {
        list = ui.col({ key: "explorer-empty", w: "full", px: 12, py: 18, center: true }, [
            ui.text(objects.length > 0 ? "No matches" : "No tables or views", {
                size: 12,
                color: "text-weak",
                textAlign: "center",
                wrap: true,
            }),
        ]);
    } else {
        const listVersion = `${s.metaVersion}:${s.selected}:${needle}`;
        list = ui.virtualList({
            key: "objects-list",
            w: "full",
            grow: 1,
            minH: 0,
            count: filtered.length,
            estimatedRowHeight: 28,
            gap: 2,
            version: listVersion,
            rowKey: (index) => filtered[index].name,
            renderRow: (index) => {
                const object = filtered[index];
                const selected = object.name === s.selected;
                return ui.row(
                    {
                        key: `obj-row-${object.name}`,
                        role: "button",
                        label: `${object.name}, ${object.type === "view" ? "view" : "table"}, ${format.colsLabel(object.columns.length)}`,
                        w: "full",
                        h: 28,
                        px: 8,
                        gap: 6,
                        radius: 4,
                        align: "center",
                        selected,
                        hover: "surface-hover",
                        hoverTransition: "instant",
                        onPress: view.Handler(() => env.actions.selectObject(s, object.name, s.tab !== "schema")),
                    },
                    [
                        ui.icon(object.type === "view" ? "eye" : "cube", {
                            size: 13,
                            color: selected ? "icon-strong" : "icon-weak",
                        }),
                        ui.text(object.name, {
                            size: 12,
                            mono: true,
                            color: selected ? "text-strong" : "text-base",
                            weight: selected ? "medium" : "regular",
                            grow: 1,
                            minW: 0,
                            truncate: true,
                            noWrap: true,
                        }),
                        ui.text(String(object.columns.length), { size: 11, color: "text-weaker", tabular: true, noWrap: true }),
                    ]
                );
            },
        });
    }

    return ui.col({ key: "explorer", w: "full", h: "full", minW: 0, minH: 0, grow: 1, fill: "bg-weak" }, [header, search, list]);
}

// ----- toolbar / tabs ------------------------------------------------

function renderToolbar(env, view, s, opts, narrow) {
    const info = (s.meta && s.meta.info) || {};
    const busy = s.metaLoading || s.data.loading || s.query.loading;
    const badges = [];
    if (!narrow && info.sqlite_version) {
        badges.push(ui.badge({ key: "badge-version", text: `SQLite ${info.sqlite_version}`, variant: "neutral" }));
    }
    if (!narrow && info.size) {
        badges.push(ui.text(format.bytes(info.size), Object.assign({}, SMALL, { tabular: true, noWrap: true })));
    }
    if (s.metaLoading || s.refreshing) {
        badges.push(ui.loader({ key: "toolbar-loader", size: 13 }));
    }

    return ui.row({ key: "toolbar", w: "full", minH: 46, px: 10, py: 6, gap: 8, align: "center", fill: "bg-base" }, [
        ui.icon("archive", { size: 16, color: "icon-base" }),
        ui.col({ grow: 1, minW: 0, shrink: true, gap: 1 }, [
            ui.row({ w: "full", gap: 6, align: "center", minW: 0 }, [
                ui.text(s.name, Object.assign({}, TITLE, { shrink: true })),
                ...badges,
            ]),
            ui.text(s.path, { size: 11, color: "text-weaker", truncate: true, noWrap: true, help: s.path }),
        ]),
        ui.checkbox({
            key: "readonly-toggle",
            text: "Read-only",
            checked: s.readonly,
            disabled: s.query.loading || s.data.loading,
            help: "Prevent database changes. Uncheck to allow INSERT, UPDATE, DELETE and DDL.",
            onChange: view.Handler((event) => env.actions.toggleReadonly(s, event.checked === true)),
        }),
        ui.iconButton({
            key: "refresh-all",
            icon: "refresh",
            label: "Refresh schema and data",
            help: "Refresh schema and data",
            size: "small",
            disabled: s.metaLoading || s.data.loading,
            onPress: view.Handler(() => env.actions.refreshAll(s)),
        }),
        ui.iconButton({
            key: "open-other",
            icon: "folder",
            label: "Open another database",
            help: "Open another database",
            size: "small",
            onPress: view.Handler(async () => {
                await env.actions.pickAndOpen(s, { inPanel: Boolean(opts.inPanel), sessionId: opts.sessionId });
            }),
        }),
    ]);
}

function renderTabs(env, view, s, narrow) {
    const items = [
        { id: "data", label: "Data", icon: "cube" },
        { id: "query", label: "SQL query", icon: "code" },
        { id: "schema", label: "Schema", icon: "file-document" },
    ];
    const buttons = items.map((item) => {
        const active = s.tab === item.id;
        return ui.row(
            {
                key: `tab-${item.id}`,
                role: "tab",
                label: item.label,
                selected: active,
                h: 28,
                px: 10,
                gap: 5,
                radius: 4,
                align: "center",
                hover: "surface-hover",
                hoverTransition: "instant",
                onPress: view.Handler(() => env.actions.setTab(s, item.id)),
            },
            [
                ui.icon(item.icon, { size: 13, color: active ? "icon-strong" : "icon-weak" }),
                ui.text(item.label, {
                    size: 12,
                    weight: active ? "semibold" : "regular",
                    color: active ? "text-strong" : "text-weak",
                    noWrap: true,
                }),
            ]
        );
    });
    const right = [];
    if (!s.readonly) {
        right.push(ui.badge({ key: "write-badge", text: narrow ? "writes" : "writes enabled", variant: "warning", icon: narrow ? undefined : "edit" }));
    }
    return ui.row({ key: "tabs-row", w: "full", h: 38, px: 10, align: "center", gap: 4, fill: "bg-base" }, [
        ...buttons,
        ui.spacer(),
        ...right,
    ]);
}

function objectSelect(env, view, s, goData) {
    const options = s.meta.objects.map((o) => ({
        value: o.name,
        label: o.type === "view" ? `${o.name} · view` : o.name,
    }));
    return ui.col({ key: "object-select-wrap", grow: 1, minW: 0 }, [
        ui.select({
            key: "object-select",
            value: s.selected,
            w: "full",
            options,
            label: "Database object",
            onChange: view.Handler((event) => {
                if (event.value) env.actions.selectObject(s, event.value, goData);
            }),
        }),
    ]);
}

// ----- data tab ------------------------------------------------------

function errorBanner(env, view, s, title, message, retryAction) {
    return ui.col({ w: "full", px: 10, py: 8, gap: 6, radius: 6, fill: "status-danger-bg" }, [
        ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.icon("warning", { size: 14, color: "status-danger" }),
            ui.text(title, { size: 12, weight: "medium", color: "status-danger", noWrap: true, grow: 1, minW: 0, truncate: true }),
            ...(retryAction
                ? [
                      ui.button({
                          text: "Retry",
                          size: "small",
                          variant: "outline",
                          onPress: view.Handler(retryAction),
                      }),
                  ]
                : []),
        ]),
        ui.text(message, { size: 12, mono: true, lineHeight: 17, color: "text-base", wrap: true, selectable: true }),
    ]);
}

function buildDataTable(env, view, s, d, visibleCols, widths) {
    const cols = visibleCols.map((col, index) => ({
        key: col.key,
        title: col.name,
        width: widths[index],
        align: col.align,
        mono: true,
        sortable: true,
    }));
    const sortRel = d.sortCol - d.colStart;
    const sortKey = sortRel >= 0 && d.cols[sortRel] ? d.cols[sortRel].key : undefined;
    return renderTable(env, view, {
        key: "sqlite-data-table",
        w: "full",
        grow: 1,
        minH: 0,
        columns: cols,
        rows: d.rows,
        rowKey: "__rid",
        sortKey,
        sortDir: sortKey ? d.sortDir : undefined,
        selectedKey: d.selectedRid != null ? String(d.selectedRid) : undefined,
        stickyHeader: true,
        striped: true,
        compact: true,
        onSort: view.Handler((event) => env.actions.sortData(s, event.key, event.dir)),
        onRowPress: view.Handler((event) => {
            const row = event.row;
            const index = typeof event.index === "number" ? event.index : Number(row && row.__rid);
            env.actions.openRowFromData(s, index, row);
        }),
    });
}

function renderDataTab(env, view, s, opts, narrow, mainWidth) {
    const d = s.data;
    const objects = s.meta.objects;
    if (!s.selected || !objects.some((o) => o.name === s.selected)) {
        return renderEmptyDatabase(env, view, s, opts);
    }
    const object = objects.find((o) => o.name === s.selected);
    const currentPageSize = Math.max(50, Math.min(2000, Number(env.pageSizeStore.Get()) || 500));
    const tableWidth = Math.max(180, mainWidth - 4);
    const layout = computeColumnLayout(d.cols, tableWidth);
    const visibleCols = d.cols.slice(0, layout.count);

    const headerChildren = [];
    if (narrow) {
        headerChildren.push(objectSelect(env, view, s, true));
    } else {
        headerChildren.push(
            ui.icon(object.type === "view" ? "eye" : "cube", { size: 14, color: "icon-weak" }),
            ui.text(object.name, { size: 13, weight: "semibold", mono: true, color: "text-strong", truncate: true, noWrap: true, shrink: true }),
            ui.badge({ text: object.type === "view" ? "view" : "table", variant: "neutral" }),
            ui.spacer()
        );
    }
    headerChildren.push(
        ui.iconButton({
            key: "sql-for-object",
            icon: "code",
            label: "SQL for object",
            help: "Insert a SQL query for this object",
            size: "small",
            onPress: view.Handler(() => env.actions.openQueryFor(s)),
        }),
        ui.iconButton({
            key: "copy-data-csv",
            icon: "copy",
            label: "Copy page as CSV",
            help: "Copy loaded rows as CSV",
            size: "small",
            disabled: d.loading || !d.cacheId || d.rows.length === 0,
            onPress: view.Handler(() => env.actions.copyCsv(s, "data")),
        })
    );
    const headerRow = ui.row({ key: "data-head", w: "full", px: 12, pt: 10, pb: 6, gap: 8, align: "center" }, headerChildren);

    const count = d.rows.length;
    let summary;
    if (d.loading) {
        summary = count > 0 ? `Loading… · ${format.rowsLabel(count)}` : "Loading data…";
    } else if (d.error) {
        summary = "Load failed";
    } else if (!d.loaded) {
        summary = "Loading data…";
    } else if (count === 0) {
        summary = "No rows";
    } else {
        summary = `Rows ${d.offset + 1}–${d.offset + count}`;
    }
    if (d.loaded && d.columnsTotal > 0) {
        summary += ` · ${format.colsLabel(d.columnsTotal)}`;
        if (!d.loading && d.durationMs != null) summary += ` · ${format.duration(d.durationMs)}`;
        if (d.hasMore) summary += " · more";
    }

    const sizes = Array.from(new Set([...PAGE_SIZE_OPTIONS, currentPageSize])).sort((a, b) => a - b);
    const pageControls = [
        ...(d.loading
            ? [
                  ui.iconButton({
                      key: "data-stop",
                      icon: "stop",
                      label: "Stop loading",
                      help: "Stop loading",
                      size: "small",
                      color: "status-danger",
                      onPress: view.Handler(() => env.actions.cancelAll(s)),
                  }),
              ]
            : []),
        ui.select({
            key: "page-size",
            value: String(currentPageSize),
            w: 82,
            options: sizes.map((n) => ({ value: String(n), label: String(n) })),
            label: "Rows per page",
            help: "Rows per page",
            disabled: d.loading,
            onChange: view.Handler((event) => {
                if (event.value) env.actions.setPageSize(s, Number(event.value));
            }),
        }),
        ui.iconButton({
            key: "page-prev",
            icon: "chevron-left",
            label: "Previous page",
            help: "Previous page",
            size: "small",
            disabled: d.loading || d.page <= 0,
            onPress: view.Handler(() => env.actions.gotoPage(s, -1)),
        }),
        ui.text(`Page ${d.page + 1}`, { size: 12, color: "text-weak", tabular: true, noWrap: true, minW: 44, textAlign: "center" }),
        ui.iconButton({
            key: "page-next",
            icon: "chevron-right",
            label: "Next page",
            help: "Next page",
            size: "small",
            disabled: d.loading || !d.hasMore,
            onPress: view.Handler(() => env.actions.gotoPage(s, 1)),
        }),
    ];

    const summaryRow = ui.row({ key: "data-summary", w: "full", px: 12, pb: 8, gap: 6, align: "center" }, [
        ui.text(summary, Object.assign({}, CAPTION, { grow: 1, minW: 0, truncate: true, noWrap: true, tabular: true })),
        ...pageControls,
    ]);

    const progress = ui.col({ key: "data-progress", w: "full", h: 2 }, d.loading
        ? [progressBar({ key: "data-progress-bar", indeterminate: true, height: 2, tone: "accent", w: "full", label: "Loading data" })]
        : []);

    const sections = [headerRow, summaryRow, progress];

    if (d.error) {
        sections.push(
            ui.col({ key: "data-error-wrap", w: "full", px: 12, pb: 8 }, [
                errorBanner(env, view, s, "Could not load data", d.error, () => env.actions.retryData(s)),
            ])
        );
    }

    const colPagerNeeded = d.loaded && d.columnsTotal > 0 && (d.columnsTotal > visibleCols.length || d.colStart > 0);
    if (colPagerNeeded) {
        const colFirst = d.colStart + 1;
        const colLast = d.colStart + visibleCols.length;
        sections.push(
            ui.row({ key: "col-pager", w: "full", px: 12, pb: 6, gap: 6, align: "center" }, [
                ui.text(`Columns ${colFirst}–${colLast} of ${d.columnsTotal}`, Object.assign({}, SMALL, { grow: 1, minW: 0, truncate: true, noWrap: true, tabular: true })),
                ui.iconButton({
                    key: "col-prev",
                    icon: "chevron-left",
                    label: "Previous columns",
                    help: "Previous columns",
                    size: "small",
                    disabled: d.loading || d.colStart <= 0,
                    onPress: view.Handler(() => env.actions.gotoColumns(s, Math.max(0, d.colStart - visibleCols.length))),
                }),
                ui.iconButton({
                    key: "col-next",
                    icon: "chevron-right",
                    label: "Next columns",
                    help: "Next columns",
                    size: "small",
                    disabled: d.loading || colLast >= d.columnsTotal,
                    onPress: view.Handler(() => env.actions.gotoColumns(s, d.colStart + visibleCols.length)),
                }),
            ])
        );
    }

    let content;
    if (d.loaded && count > 0) {
        const widthsKey = layout.widths.join(",");
        content = view.Memo(
            "data-table",
            `${d.version}:${d.colStart}:${d.selectedRid == null ? "-" : d.selectedRid}:${visibleCols.length}:${mainWidth}:${widthsKey}`,
            () => buildDataTable(env, view, s, d, visibleCols, layout.widths)
        );
    } else if (d.loading) {
        content = centered([ui.loader({ size: 20 }), ui.text("Loading data…", CAPTION)], { py: 24 });
    } else if (d.error) {
        content = centered([
            ui.icon("warning", { size: 24, color: "status-danger" }),
            ui.text("Could not load table data", { size: 13, weight: "medium", color: "text-weak", textAlign: "center" }),
            ui.button({ text: "Retry", variant: "outline", size: "small", onPress: view.Handler(() => env.actions.retryData(s)) }),
        ], { py: 24 });
    } else if (d.loaded) {
        content = centered([
            ui.icon("archive", { size: 26, color: "icon-weaker" }),
            ui.text("This object has no rows", { size: 13, weight: "medium", color: "text-weak" }),
            ui.text("Pick another object or run a SQL query.", { size: 12, color: "text-weak", textAlign: "center", wrap: true }),
            ui.button({
                text: "SQL for object",
                icon: "code",
                variant: "outline",
                size: "small",
                onPress: view.Handler(() => env.actions.openQueryFor(s)),
            }),
        ], { py: 24 });
    } else {
        content = centered([ui.loader({ size: 20 }), ui.text("Loading data…", CAPTION)], { py: 24 });
    }

    sections.push(ui.col({ key: "data-content", w: "full", grow: 1, minH: 0, h: "full" }, [content]));

    return ui.col({ key: "data-tab", w: "full", grow: 1, minH: 0, h: "full" }, sections);
}

// ----- query tab -----------------------------------------------------

function buildQueryTable(env, view, s, q, visibleCols, widths) {
    const result = q.result;
    const cols = visibleCols.map((col, index) => ({
        key: col.key,
        title: col.name,
        width: widths[index],
        align: col.align,
        mono: true,
        sortable: false,
    }));
    return renderTable(env, view, {
        key: "sqlite-query-table",
        w: "full",
        grow: 1,
        minH: 0,
        columns: cols,
        rows: result.rows,
        rowKey: "__rid",
        selectedKey: q.selectedRid != null ? String(q.selectedRid) : undefined,
        stickyHeader: true,
        striped: true,
        compact: true,
        onRowPress: view.Handler((event) => {
            const row = event.row;
            const index = typeof event.index === "number" ? event.index : Number(row && row.__rid);
            env.actions.openRowFromQuery(s, index, row);
        }),
    });
}

function renderSqlHelper(env, view, s, narrow) {
    const q = s.query;
    const open = q.helperOpen !== false;
    const text = q.custom && q.custom.ready ? q.custom.text : q.editor ? q.editor.Text() : "";
    const header = ui.row({ key: "sql-helper-head", w: "full", gap: 6, align: "center" }, [
        ui.icon("code", { size: 13, color: "icon-weak" }),
        ui.text("SQL helper", { size: 11, weight: "medium", color: "text-weak", noWrap: true }),
        ui.badge({ key: "sql-helper-badge", text: "live syntax", variant: "subtle" }),
        ui.spacer(),
        ui.iconButton({
            key: "sql-helper-toggle",
            icon: open ? "chevron-down" : "chevron-right",
            label: open ? "Hide SQL helper" : "Show SQL helper",
            help: open ? "Hide SQL helper" : "Show SQL helper",
            size: "small",
            onPress: view.Handler(() => env.actions.toggleSqlHelper(s)),
        }),
    ]);
    const children = [header];
    if (open) {
        if (text.trim().length > 0) {
            children.push(
                ui.code({
                    key: "sql-helper-code",
                    content: text,
                    language: "sql",
                    wrap: true,
                    lineNumbers: true,
                    maxLines: narrow ? 4 : 6,
                    w: "full",
                })
            );
        } else {
            children.push(
                ui.col({ key: "sql-helper-empty", w: "full", px: 8, py: 6, fill: "surface-2", radius: 4 }, [
                    ui.text("Syntax highlighting appears here as you type. Click a keyword to insert it at the caret.", {
                        size: 11,
                        lineHeight: 16,
                        color: "text-weaker",
                        wrap: true,
                    }),
                ])
            );
        }
        children.push(
            ui.row(
                { key: "sql-helper-chips", w: "full", gap: 4, align: "center", scrollX: true, dragAxis: "x" },
                SQL_HELPER_KEYWORDS.map((keyword) =>
                    ui.pill({
                        key: `kw-${keyword}`,
                        text: keyword,
                        shrink: false,
                        onPress: view.Handler(() => env.actions.insertSql(s, `${keyword} `)),
                    })
                )
            )
        );
    }
    return ui.col({ key: "sql-helper", w: "full", fill: "surface-1", radius: 6, border: "border-weak", px: 8, py: 6, gap: 6 }, children);
}

function renderQueryTab(env, view, s, opts, narrow, mainWidth) {
    const q = s.query;
    const custom = q.custom;
    const dark = Boolean(view && view.dark);
    const themeName = dark ? "dark" : "light";
    const surfaceWidth = Math.max(220, Math.floor(mainWidth - 24));
    const surfaceHeight = narrow ? 148 : 176;
    const inlineMode = !custom.failed;
    let editorNode;
    if (inlineMode) {
        const ready =
            custom.ready &&
            custom.imageId &&
            custom.width === surfaceWidth &&
            custom.height === surfaceHeight &&
            custom.theme === themeName;
        if (ready) {
            /** @type {any} */
            const surfaceProps = {
                key: "sql-surface",
                image: custom.imageId,
                w: "full",
                h: surfaceHeight,
                fit: "fill",
                radius: 4,
                placeholder: "bg-base",
                focusable: true,
                label: "SQL query editor",
                onPointerDown: view.Handler((event) => env.actions.sqlPointerDown(s, event)),
                onPointerMove: view.Handler((event) => env.actions.sqlPointerMove(s, event)),
                onPointerUp: view.Handler((event) => env.actions.sqlPointerUp(s, event)),
                onScroll: view.Handler((event) => env.actions.sqlScroll(s, event)),
                onKeyDown: view.Handler((event) => env.actions.sqlKeyDown(s, event)),
            };
            if (env.hostSupports122) surfaceProps.captureKeys = true;
            editorNode = ui.surface(surfaceProps);
        } else {
            const surfaceKey = `${surfaceWidth}x${surfaceHeight}:${themeName}`;
            if (custom.pendingKey !== surfaceKey && !custom.failed) {
                custom.pendingKey = surfaceKey;
                task.defer(() => env.actions.setupSqlSurface(s, surfaceWidth, surfaceHeight, dark));
            }
            editorNode = ui.col(
                { key: "sql-surface-loading", w: "full", h: surfaceHeight, fill: "surface-2", radius: 4, center: true },
                [ui.loader({ key: "sql-surface-loader", size: 16 })]
            );
        }
    } else {
        editorNode = ui.field({
            key: "sql-editor",
            editor: q.editor,
            w: "full",
            h: surfaceHeight,
            multiline: true,
            mono: true,
            lineNumbers: true,
            placeholder: "SELECT * FROM table LIMIT 100;",
            label: "SQL query",
            onSubmit: view.Handler(() => env.actions.runQuery(s)),
        });
    }
    const editor = editorNode;

    const actionChildren = [];
    if (q.loading) {
        actionChildren.push(
            ui.button({
                key: "query-stop",
                text: "Stop",
                icon: "stop",
                variant: "neutral",
                size: "small",
                onPress: view.Handler(() => env.actions.cancelAll(s)),
            })
        );
    } else {
        actionChildren.push(
            ui.button({
                key: "query-run",
                text: "Run",
                variant: "primary",
                size: "small",
                onPress: view.Handler(() => env.actions.runQuery(s)),
            })
        );
    }
    actionChildren.push(
        ui.keybind({ key: "query-keybind", keys: "mod+Enter" }),
        ui.text("run", Object.assign({}, SMALL, { wrap: false })),
        ui.spacer()
    );
    if (!narrow) {
        actionChildren.push(ui.text(`limit ${env.actions.queryLimit} rows`, Object.assign({}, SMALL, { wrap: false })));
    }

    const editorSection = ui.col({ key: "query-editor", w: "full", px: 12, pt: 10, pb: 8, gap: 8 }, [
        editor,
        ui.row({ key: "query-actions", w: "full", gap: 8, align: "center" }, actionChildren),
    ]);

    const progress = ui.col({ key: "query-progress", w: "full", h: 2 }, q.loading
        ? [progressBar({ key: "query-progress-bar", indeterminate: true, height: 2, tone: "accent", w: "full", label: "Running query" })]
        : []);

    let resultSection;
    if (q.loading) {
        resultSection = ui.col({ key: "query-loading", w: "full", grow: 1, minH: 0 }, [
            centered([ui.loader({ size: 22 }), ui.text("Running query…", CAPTION)], { py: 32 }),
        ]);
    } else if (q.error) {
        resultSection = ui.col({ key: "query-error-scroll", w: "full", grow: 1, minH: 0, scrollY: true, px: 12, pb: 12 }, [
            errorBanner(env, view, s, "Execution error", q.error, null),
        ]);
    } else if (q.result) {
        const result = q.result;
        const hasRows = result.rows.length > 0;
        const allCols = result.cols;
        const qColStart = Math.max(0, Math.min(Number(q.colStart) || 0, Math.max(0, allCols.length - 1)));
        const qTableWidth = Math.max(180, mainWidth - 4);
        const qLayout = computeColumnLayout(allCols.slice(qColStart), qTableWidth);
        const qVisible = allCols.slice(qColStart, qColStart + qLayout.count);
        const loadedCols = allCols.length;
        const qColLast = qColStart + qVisible.length;
        const moreLoaded = qColLast < loadedCols;
        const moreQuery = loadedCols < result.columnsTotal;
        const colPagerNeeded = hasRows && (moreLoaded || qColStart > 0 || moreQuery);
        let summary = `${format.rowsLabel(result.rows.length)} · ${format.colsLabel(result.columnsTotal)}`;
        if (result.hasMore) summary += ` · limit ${env.actions.queryLimit}`;
        if (q.durationMs != null) summary += ` · ${format.duration(q.durationMs)}`;

        const summaryRow = ui.row({ key: "query-summary", w: "full", px: 12, pb: 8, gap: 8, align: "center" }, [
            ui.text(summary, Object.assign({}, CAPTION, { grow: 1, minW: 0, truncate: true, noWrap: true, tabular: true })),
            ...(q.wrote ? [ui.badge({ key: "query-wrote", text: "modified", variant: "warning" })] : []),
            ui.iconButton({
                key: "query-copy-csv",
                icon: "copy",
                label: "Copy result as CSV",
                help: "Copy result as CSV",
                size: "small",
                disabled: q.loading || !hasRows,
                onPress: view.Handler(() => env.actions.copyCsv(s, "query")),
            }),
        ]);

        const parts = [summaryRow];
        if (hasRows) {
            if (colPagerNeeded) {
                parts.push(
                    ui.row({ key: "query-col-pager", w: "full", px: 12, pb: 6, gap: 6, align: "center" }, [
                        ui.text(`Columns ${qColStart + 1}–${qColLast} of ${result.columnsTotal}`, Object.assign({}, SMALL, { grow: 1, minW: 0, truncate: true, noWrap: true, tabular: true })),
                        ui.iconButton({
                            key: "qcol-prev",
                            icon: "chevron-left",
                            label: "Previous columns",
                            help: "Previous columns",
                            size: "small",
                            disabled: qColStart <= 0,
                            onPress: view.Handler(() => env.actions.setQueryColStart(s, Math.max(0, qColStart - qVisible.length))),
                        }),
                        ui.iconButton({
                            key: "qcol-next",
                            icon: "chevron-right",
                            label: "Next columns",
                            help: "Next columns",
                            size: "small",
                            disabled: qColStart >= loadedCols - 1 || qVisible.length === 0,
                            onPress: view.Handler(() => env.actions.setQueryColStart(s, Math.min(loadedCols, qColStart + qVisible.length))),
                        }),
                    ])
                );
                if (moreQuery) {
                    parts.push(
                        ui.col({ key: "query-cols-note", w: "full", px: 12, pb: 6 }, [
                            ui.text(`Loaded the first ${loadedCols} of ${result.columnsTotal} columns. To see the rest, list the needed columns in your SQL query.`, {
                                size: 11,
                                color: "text-weaker",
                                wrap: true,
                            }),
                        ])
                    );
                }
            }
            const table = view.Memo(
                "query-table",
                `${result.version}:${q.selectedRid == null ? "-" : q.selectedRid}:${qColStart}:${qVisible.length}:${mainWidth}:${qLayout.widths.join(",")}`,
                () => buildQueryTable(env, view, s, q, qVisible, qLayout.widths)
            );
            parts.push(ui.col({ key: "query-table-wrap", w: "full", grow: 1, minH: 0, h: "full" }, [table]));
        } else {
            parts.push(
                ui.col({ key: "query-empty-wrap", w: "full", grow: 1, minH: 0 }, [
                    centered([
                        ui.icon("circle-check", { size: 24, color: "icon-weaker" }),
                        ui.text("Query finished without returning rows", { size: 13, weight: "medium", color: "text-weak" }),
                    ], { py: 24 }),
                ])
            );
        }
        resultSection = ui.col({ key: "query-result", w: "full", grow: 1, minH: 0, h: "full" }, parts);
    } else if (q.messages && q.messages.length > 0) {
        const messageText = q.messages.map((m) => m.text).filter(Boolean).join(" · ");
        resultSection = ui.col({ key: "query-done", w: "full", grow: 1, minH: 0, px: 12, pb: 12, gap: 10 }, [
            ui.row({ key: "query-done-banner", w: "full", px: 10, py: 9, gap: 8, align: "center", radius: 6, fill: "status-success-bg" }, [
                ui.icon("circle-check", { size: 15, color: "status-success" }),
                ui.text("Query executed", { size: 12, weight: "medium", color: "text-strong", noWrap: true }),
                ...(messageText
                    ? [ui.text(messageText, { size: 12, color: "text-weak", grow: 1, minW: 0, truncate: true, noWrap: true })]
                    : []),
            ]),
            ...(q.wrote
                ? [ui.text("Schema and the open table refresh automatically.", Object.assign({}, CAPTION, { wrap: true }))]
                : []),
        ]);
    } else {
        resultSection = ui.col({ key: "query-hint-wrap", w: "full", grow: 1, minH: 0 }, [
            centered([
                ui.icon("code", { size: 26, color: "icon-weaker" }),
                ui.text("Run a SQL query", { size: 13, weight: "medium", color: "text-weak" }),
                ui.text(
                    "Start typing SQL: autocomplete suggests keywords, tables and columns (Tab/Enter accepts, arrows navigate). Ctrl/Cmd+Enter runs the query; multiple statements separated by \";\" are supported.",
                    { size: 12, lineHeight: 18, color: "text-weaker", textAlign: "center", wrap: true, maxW: 430 }
                ),
                ...(s.selected
                    ? [
                          ui.button({
                              key: "query-sample",
                              text: `Use query for "${s.selected}"`,
                              icon: "code",
                              variant: "outline",
                              size: "small",
                              onPress: view.Handler(() => env.actions.openQueryFor(s)),
                          }),
                      ]
                    : []),
            ], { py: 28 }),
        ]);
    }

    const helperSection = custom.failed
        ? ui.col({ key: "query-helper-wrap", w: "full", px: 12, pb: 8 }, [renderSqlHelper(env, view, s, narrow)])
        : null;

    return ui.col({ key: "query-tab", w: "full", grow: 1, minH: 0, h: "full" }, [editorSection, helperSection, progress, resultSection]);
}

// ----- schema tab ----------------------------------------------------

function sectionTitle(title, count) {
    return ui.row({ w: "full", px: 2, gap: 6, align: "center" }, [
        ui.text(title, SECTION_TITLE),
        ...(count != null ? [ui.badge({ text: String(count), variant: "neutral" })] : []),
    ]);
}

function columnRow(env, view, column, index, narrow) {
    const children = [
        ui.text(String(index + 1), { size: 11, color: "text-weaker", tabular: true, w: 24, noWrap: true }),
        ui.text(column.name, {
            size: 12,
            mono: true,
            weight: column.pk ? "medium" : "regular",
            color: "text-strong",
            w: narrow ? "42%" : "34%",
            minW: 60,
            truncate: true,
            noWrap: true,
            help: column.name,
        }),
        ui.text(column.type || "ANY", {
            size: 11,
            mono: true,
            color: "text-weak",
            w: narrow ? 62 : 108,
            truncate: true,
            noWrap: true,
        }),
    ];
    if (column.pk) {
        children.push(ui.badge({ key: "pk", text: column.pk > 1 ? `PK${column.pk}` : "PK", variant: "accent", mono: true }));
    }
    if (column.notnull) {
        children.push(ui.badge({ key: "notnull", text: "NOT NULL", variant: "neutral" }));
    }
    if (column.default != null) {
        children.push(
            ui.text("= " + String(column.default), {
                size: 11,
                mono: true,
                color: "text-weak",
                ...(narrow ? { maxW: 64 } : { maxW: 150 }),
                truncate: true,
                noWrap: true,
                shrink: true,
                help: "Default: " + String(column.default),
            })
        );
    }
    return ui.row(
        {
            key: `col-${index}`,
            role: "listitem",
            w: "full",
            minH: 28,
            px: 8,
            py: 3,
            gap: 6,
            align: "center",
            hover: "surface-hover",
            hoverTransition: "instant",
        },
        children
    );
}

function renderSchemaTab(env, view, s, opts, narrow) {
    const objects = s.meta.objects;
    if (!s.selected || !objects.some((o) => o.name === s.selected)) {
        return renderEmptyDatabase(env, view, s, opts);
    }
    const object = objects.find((o) => o.name === s.selected);

    const headerChildren = [];
    if (narrow) {
        headerChildren.push(objectSelect(env, view, s, false));
    } else {
        headerChildren.push(
            ui.icon(object.type === "view" ? "eye" : "cube", { size: 14, color: "icon-weak" }),
            ui.text(object.name, { size: 13, weight: "semibold", mono: true, color: "text-strong", truncate: true, noWrap: true, shrink: true }),
            ui.badge({ text: object.type === "view" ? "view" : "table", variant: "neutral" }),
            ui.spacer()
        );
    }
    headerChildren.push(
        ui.iconButton({
            key: "schema-sql",
            icon: "code",
            label: "SQL for object",
            help: "Insert a SQL query for this object",
            size: "small",
            onPress: view.Handler(() => env.actions.openQueryFor(s)),
        }),
        ui.iconButton({
            key: "schema-copy-ddl",
            icon: "copy",
            label: "Copy DDL",
            help: "Copy definition SQL",
            size: "small",
            disabled: !object.sql,
            onPress: view.Handler(() => env.actions.copyText(object.sql, "DDL copied to clipboard")),
        })
    );
    const headerRow = ui.row({ key: "schema-head", w: "full", px: 12, pt: 10, pb: 8, gap: 8, align: "center" }, headerChildren);

    const sections = [];

    // DDL
    sections.push(
        ui.col({ key: "schema-ddl-block", w: "full", gap: 6 }, [
            sectionTitle("Definition (DDL)"),
            object.sql
                ? ui.code({
                      key: "schema-ddl",
                      content: object.sql,
                      language: "sql",
                      wrap: true,
                      maxLines: narrow ? 12 : 18,
                      w: "full",
                  })
                : ui.text("This object has no SQL definition.", Object.assign({}, SMALL, { wrap: true })),
        ])
    );

    // Columns
    if (object.columns.length > 0) {
        sections.push(
            ui.col({ key: "schema-columns", w: "full", gap: 6 }, [
                sectionTitle("Columns", object.columns.length),
                ui.col(
                    { w: "full", fill: "surface-1", radius: 6, border: "border-weak", py: 3, gap: 1 },
                    object.columns.map((column, index) => columnRow(env, view, column, index, narrow))
                ),
            ])
        );
    }

    // Foreign keys
    if (object.foreign_keys.length > 0) {
        sections.push(
            ui.col({ key: "schema-fks", w: "full", gap: 6 }, [
                sectionTitle("Relations", object.foreign_keys.length),
                ui.col(
                    { w: "full", fill: "surface-1", radius: 6, border: "border-weak", py: 3, gap: 1 },
                    object.foreign_keys.map((fk, index) => {
                        const ruleParts = [];
                        if (fk.on_delete && fk.on_delete !== "NO ACTION") ruleParts.push(`ON DELETE ${fk.on_delete}`);
                        if (fk.on_update && fk.on_update !== "NO ACTION") ruleParts.push(`ON UPDATE ${fk.on_update}`);
                        return ui.row(
                            {
                                key: `fk-${index}`,
                                role: "listitem",
                                w: "full",
                                minH: 28,
                                px: 8,
                                py: 3,
                                gap: 6,
                                align: "center",
                                wrap: narrow,
                                hover: "surface-hover",
                                hoverTransition: "instant",
                            },
                            [
                                ui.icon("link", { size: 13, color: "icon-weak" }),
                                ui.text(fk.from, { size: 12, mono: true, color: "text-strong", noWrap: true }),
                                ui.icon("arrow-right", { size: 12, color: "icon-weaker" }),
                                ui.text(`${fk.table}${fk.to ? "." + fk.to : ""}`, {
                                    size: 12,
                                    mono: true,
                                    color: "text-base",
                                    grow: 1,
                                    minW: 0,
                                    truncate: !narrow,
                                    noWrap: true,
                                }),
                                ...(ruleParts.length
                                    ? [ui.text(ruleParts.join(" · "), { size: 11, color: "text-weaker", noWrap: true })]
                                    : []),
                            ]
                        );
                    })
                ),
            ])
        );
    }

    // Indexes
    if (object.indexes.length > 0) {
        sections.push(
            ui.col({ key: "schema-indexes", w: "full", gap: 6 }, [
                sectionTitle("Indexes", object.indexes.length),
                ui.col(
                    { w: "full", fill: "surface-1", radius: 6, border: "border-weak", py: 4, gap: 2 },
                    object.indexes.map((index, i) =>
                        ui.col({ key: `idx-${i}`, w: "full", px: 8, py: 4, gap: 2 }, [
                            ui.text(index.name, { size: 12, mono: true, weight: "medium", color: "text-strong", truncate: true, noWrap: true }),
                            ui.text(index.sql, { size: 11, mono: true, lineHeight: 16, color: "text-weak", wrap: true, maxLines: 4 }),
                        ])
                    )
                ),
            ])
        );
    }

    // Triggers
    if (object.triggers.length > 0) {
        sections.push(
            ui.col({ key: "schema-triggers", w: "full", gap: 6 }, [
                sectionTitle("Triggers", object.triggers.length),
                ui.col(
                    { w: "full", fill: "surface-1", radius: 6, border: "border-weak", py: 4, gap: 2 },
                    object.triggers.map((trigger, i) =>
                        ui.col({ key: `trg-${i}`, w: "full", px: 8, py: 4, gap: 2 }, [
                            ui.text(trigger.name, { size: 12, mono: true, weight: "medium", color: "text-strong", truncate: true, noWrap: true }),
                            ui.text(trigger.sql, { size: 11, mono: true, lineHeight: 16, color: "text-weak", wrap: true, maxLines: 6 }),
                        ])
                    )
                ),
            ])
        );
    }

    return ui.col({ key: "schema-tab", w: "full", grow: 1, minH: 0, h: "full" }, [
        headerRow,
        ui.col({ key: "schema-scroll", w: "full", grow: 1, minH: 0, scrollY: true, px: 12, pb: 16, gap: 14 }, sections),
    ]);
}

// ----- database root -------------------------------------------------

function renderDatabase(env, view, s, opts) {
    const width = Number(opts && opts.width) || 960;
    const totalWidth = width > 0 ? width : 960;
    const narrow = totalWidth < WIDE_THRESHOLD;
    const maxSide = Math.max(160, Math.min(380, totalWidth - 330));
    const defaultSide = totalWidth >= 1100 ? 240 : totalWidth >= 900 ? 224 : 196;
    const sideWidth = narrow ? 0 : Math.max(150, Math.min(maxSide, Number(s.sideWidth) || defaultSide));
    const mainWidth = Math.max(220, totalWidth - (narrow ? 0 : sideWidth + 1));
    const version = `${env.changed.Version()}:${env.pageSizeStore.Version()}:${env.recent.Version()}:${totalWidth}:${sideWidth}:${s.tab}:${s.selected}`;

    return view.Memo(`sqlite-viewer:${s.key}`, version, () => {
        if (!s.meta) {
            if (s.error) {
                return ui.col({ key: "sqlite-error-root", w: "full", h: "full", fill: "bg-base" }, [renderOpenError(env, view, s, opts)]);
            }
            return ui.col({ key: "sqlite-opening-root", w: "full", h: "full", fill: "bg-base" }, [renderOpening(env, view, s)]);
        }

        const toolbar = renderToolbar(env, view, s, opts, narrow);
        const tabs = renderTabs(env, view, s, narrow);
        let main;
        if (s.tab === "query") main = renderQueryTab(env, view, s, opts, narrow, mainWidth);
        else if (s.tab === "schema") main = renderSchemaTab(env, view, s, opts, narrow);
        else main = renderDataTab(env, view, s, opts, narrow, mainWidth);

        const mainPane = ui.col({ key: "main-pane", w: "full", h: "full", minW: 0, minH: 0, grow: 1 }, [main]);
        let body;
        if (!narrow && typeof ui.splitPane === "function") {
            body = ui.splitPane(
                {
                    key: "sqlite-body",
                    w: "full",
                    h: "full",
                    grow: 1,
                    minH: 0,
                    dir: "horizontal",
                    size: sideWidth,
                    minSize: 150,
                    maxSize: maxSide,
                    onResize: view.Handler((event) => {
                        const raw = Number(event && event.size);
                        if (!isFinite(raw)) return;
                        const next = Math.max(150, Math.min(maxSide, Math.round(raw)));
                        if (next === sideWidth) return;
                        s.sideWidth = next;
                        env.changed.Fire();
                    }),
                },
                [renderExplorer(env, view, s), mainPane]
            );
        } else if (!narrow) {
            body = ui.row({ key: "sqlite-body-fallback", w: "full", h: "full", grow: 1, minH: 0 }, [
                ui.col({ key: "explorer-wrap", w: sideWidth, h: "full", minH: 0 }, [renderExplorer(env, view, s)]),
                ui.divider({ key: "explorer-divider-fallback", vertical: true }),
                mainPane,
            ]);
        } else {
            body = mainPane;
        }

        return ui.col({ key: "sqlite-main", w: "full", h: "full", fill: "bg-base", color: "text-base" }, [
            toolbar,
            ui.divider({ key: "toolbar-divider" }),
            tabs,
            ui.divider({ key: "tabs-divider" }),
            body,
        ]);
    });
}

// ----- row dialog ----------------------------------------------------

function renderRowDialog(env, view) {
    const detail = env.actions.detail;
    const ver = `${env.changed.Version()}:${detail.attempt}:${detail.loading ? 1 : 0}:${detail.cells ? "f" : "p"}:${detail.error}`;
    return view.Memo("sqlite-row-dialog", ver, () => {
        const hasFull = Array.isArray(detail.cells) && detail.cells.length > 0;
        const cells = hasFull
            ? detail.cells
            : detail.columns.map((column) => ({
                  name: column.name,
                  kind: "preview",
                  value: column.preview,
                  length: 0,
                  truncated: false,
              }));

        const metaRow = ui.row({ key: "detail-meta", w: "full", gap: 8, align: "center" }, [
            ui.icon("cube", { size: 14, color: "icon-weak" }),
            ui.text(`${detail.dbName} · ${detail.objectName} · row ${detail.rowIndex + 1}`, {
                size: 12,
                color: "text-weak",
                truncate: true,
                noWrap: true,
                grow: 1,
                minW: 0,
            }),
            ui.button({
                key: "copy-row",
                text: "Copy row",
                icon: "copy",
                variant: "outline",
                size: "small",
                onPress: view.Handler(() =>
                    env.actions.copyText(
                        cells.map((cell) => `${cell.name}: ${copyValueOf(cell)}`).join("\n"),
                        "Row copied to clipboard"
                    )
                ),
            }),
        ]);

        const progress = ui.col({ key: "detail-progress", w: "full", h: 2 }, detail.loading
            ? [progressBar({ key: "detail-progress-bar", indeterminate: true, height: 2, tone: "accent", w: "full", label: "Loading row values" })]
            : []);

        const children = [metaRow, progress];
        if (detail.error) {
            children.push(
                ui.col({ key: "detail-error", w: "full", px: 10, py: 8, radius: 6, fill: "status-danger-bg", gap: 4 }, [
                    ui.row({ w: "full", gap: 8, align: "center" }, [
                        ui.icon("warning", { size: 14, color: "status-danger" }),
                        ui.text("Could not load full values", { size: 12, weight: "medium", color: "status-danger" }),
                    ]),
                    ui.text(detail.error, { size: 12, mono: true, wrap: true, selectable: true, color: "text-base" }),
                ])
            );
        }

        const cards = cells.map((cell, index) => {
            const body = cellBody(cell, env);
            const isNull = cell.kind === "null";
            const badges = [];
            if (detail.loading && cell.kind === "preview") {
                badges.push(ui.text("…", { size: 11, color: "text-weaker", noWrap: true }));
            } else {
                badges.push(ui.badge({ key: "kind", text: kindLabel(cell.kind), variant: cell.kind === "blob" ? "subtle" : "neutral", mono: true }));
            }
            return ui.col(
                {
                    key: `cell-${index}`,
                    w: "full",
                    fill: "surface-1",
                    radius: 6,
                    border: "border-weak",
                    px: 10,
                    py: 8,
                    gap: 4,
                },
                [
                    ui.row({ w: "full", gap: 6, align: "center" }, [
                        ui.text(cell.name, {
                            size: 12,
                            mono: true,
                            weight: "medium",
                            color: "text-strong",
                            truncate: true,
                            noWrap: true,
                            grow: 1,
                            minW: 0,
                        }),
                        ...badges,
                        ui.iconButton({
                            key: `copy-cell-${index}`,
                            icon: "copy",
                            label: "Copy value",
                            help: "Copy value",
                            size: "small",
                            disabled: isNull,
                            onPress: view.Handler(() => env.actions.copyText(copyValueOf(cell), "Value copied to clipboard")),
                        }),
                    ]),
                    ...(body.meta
                        ? [ui.text(body.meta, { size: 11, color: "text-weaker", noWrap: true, truncate: true })]
                        : []),
                    ui.text(body.text, {
                        size: 12,
                        mono: true,
                        lineHeight: 18,
                        color: isNull ? "text-weaker" : "text-base",
                        wrap: true,
                        selectable: true,
                        maxLines: isNull ? 1 : 14,
                    }),
                ]
            );
        });

        children.push(
            ui.col({ key: "detail-cells", w: "full", grow: 1, minH: 0, scrollY: true, gap: 8, pr: 4, pb: 2 }, cards)
        );

        return ui.col({ key: "detail-root", w: "full", h: "full", gap: 8 }, children);
    });
}

module.exports = {
    renderWelcome,
    renderDatabase,
    renderRowDialog,
};
