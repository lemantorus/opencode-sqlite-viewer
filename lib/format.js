// Small pure formatting helpers shared by the model and the view.

function basename(path) {
    const text = String(path == null ? "" : path).replace(/[\\/]+$/, "");
    const match = text.match(/([^/\\]+)$/);
    return match ? match[1] : text;
}

function isAbsolutePath(path) {
    return /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(String(path || ""));
}

function joinPath(directory, path) {
    if (isAbsolutePath(path)) return path;
    const dir = String(directory || "");
    if (!dir) return path;
    const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
    return dir.replace(/[\\/]+$/, "") + sep + String(path).replace(/^[\\/]+/, "");
}

function isDbExtension(path) {
    return /\.(?:db|db3|sqlite|sqlite3|s3db)$/i.test(String(path || ""));
}

function bytes(n) {
    const value = Number(n) || 0;
    if (value < 1024) return `${value} Б`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(value >= 102400 ? 0 : 1).replace(".", ",")} КБ`;
    if (value < 1024 * 1024 * 1024) {
        return `${(value / 1024 / 1024).toFixed(value >= 1024 * 1024 * 100 ? 0 : 1).replace(".", ",")} МБ`;
    }
    return `${(value / 1024 / 1024 / 1024).toFixed(1).replace(".", ",")} ГБ`;
}

function plural(n, forms) {
    const x = Math.abs(Number(n) || 0);
    const mod10 = x % 10;
    const mod100 = x % 100;
    if (mod10 === 1 && mod100 !== 11) return forms[0];
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return forms[1];
    return forms[2];
}

function rowsLabel(n) {
    return `${n} ${plural(n, ["строка", "строки", "строк"])}`;
}

function colsLabel(n) {
    return `${n} ${plural(n, ["столбец", "столбца", "столбцов"])}`;
}

function duration(ms) {
    const value = Number(ms);
    if (!isFinite(value) || value < 0) return "";
    if (value < 1000) return `${Math.round(value)} мс`;
    return `${(value / 1000).toFixed(2).replace(".", ",")} с`;
}

function quoteIdent(name) {
    return '"' + String(name).replace(/"/g, '""') + '"';
}

function queryForObject(name, limit) {
    return `SELECT * FROM ${quoteIdent(name)}\nLIMIT ${limit || 100};`;
}

const NUMERIC_TYPE = /(?:INT|REAL|FLOA|DOUB|DEC|NUM)/i;
const NUMERIC_VALUE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function isNumericCellValue(value) {
    if (value == null) return false;
    const text = String(value).trim();
    if (text === "" || text === "NULL") return false;
    return NUMERIC_VALUE.test(text);
}

function charLength(text) {
    // Fast enough for previews (<= 160 chars) and avoids spreading huge strings.
    return String(text).length;
}

function estimateWidth(name, rows, key) {
    let max = Math.min(48, charLength(name));
    const sample = Math.min(rows.length, 40);
    for (let i = 0; i < sample; i += 1) {
        const value = rows[i][key];
        const len = value == null ? 4 : Math.min(52, charLength(value));
        if (len > max) max = len;
        if (max >= 52) break;
    }
    const width = Math.round(max * 7.1 + 26);
    return Math.max(72, Math.min(360, width));
}

/**
 * Decorate result columns for ui.table once per result, so renders don't scan rows again.
 *
 * @param {{ name: string, key: string }[]} columns
 * @param {Record<string, any>[]} rows
 * @param {{ type?: string }[] | undefined} declared column types from PRAGMA table_info
 * @returns {{ key: string, name: string, minW: number, align: "start" | "end", sortable: boolean, numeric: boolean }[]}
 */
function decorateColumns(columns, rows, declared) {
    return columns.map((column, index) => {
        const declType = declared && declared[index] ? String(declared[index].type || "") : "";
        let numeric = NUMERIC_TYPE.test(declType);
        if (!declType.trim()) {
            let sawNumber = false;
            const sample = Math.min(rows.length, 30);
            for (let i = 0; i < sample; i += 1) {
                const value = rows[i][column.key];
                if (value == null || value === "NULL") continue;
                if (isNumericCellValue(value)) {
                    sawNumber = true;
                } else {
                    sawNumber = false;
                    break;
                }
            }
            numeric = sawNumber;
        }
        return {
            key: column.key,
            name: column.name,
            minW: estimateWidth(column.name, rows, column.key),
            align: numeric ? "end" : "start",
            sortable: true,
            numeric,
        };
    });
}

module.exports = {
    basename,
    isAbsolutePath,
    joinPath,
    isDbExtension,
    bytes,
    plural,
    rowsLabel,
    colsLabel,
    duration,
    quoteIdent,
    queryForObject,
    decorateColumns,
};
