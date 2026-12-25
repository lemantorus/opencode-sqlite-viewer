// Custom inline SQL editor rendered on ui.surface (RGBA framebuffer) with our own bitmap font,
// tokenizer and key/mouse handling. Gives VS Code-style inline syntax highlighting inside the
// editable field, which ui.field itself does not support in the desktop plugin API.

const { SQL_FONT } = require("./sql-font.js");

const CW = SQL_FONT.cellW; // 8
const CH = SQL_FONT.cellH; // 18
const PAD_X = 8;
const PAD_Y = 7;
const MAX_UNDO = 100;

const KEYWORDS = new Set(
    (
        "SELECT FROM WHERE JOIN INNER LEFT RIGHT OUTER CROSS ON USING GROUP BY ORDER HAVING LIMIT OFFSET " +
        "INSERT INTO VALUES UPDATE SET DELETE CREATE TABLE VIEW INDEX TRIGGER ALTER DROP PRAGMA AS AND OR NOT " +
        "NULL IS IN LIKE GLOB REGEXP MATCH BETWEEN CASE WHEN THEN ELSE END DISTINCT UNION ALL EXISTS ASC DESC " +
        "WITH RECURSIVE BEGIN COMMIT ROLLBACK TRANSACTION SAVEPOINT RELEASE PRIMARY KEY FOREIGN REFERENCES " +
        "UNIQUE CHECK DEFAULT CONSTRAINT AUTOINCREMENT IF CASCADE RESTRICT DEFERRED IMMEDIATE EXCLUSIVE TEMP " +
        "TEMPORARY VACUUM ANALYZE EXPLAIN QUERY PLAN REINDEX ATTACH DETACH DATABASE RETURNING CONFLICT DO " +
        "NOTHING OVER PARTITION WINDOW FILTER CAST COLLATE ESCAPE"
    ).split(/\s+/)
);
const FUNCTIONS = new Set(
    (
        "COUNT SUM AVG MIN MAX ROUND COALESCE IFNULL NULLIF LENGTH LOWER UPPER SUBSTR SUBSTRING TRIM LTRIM RTRIM " +
        "ABS TOTAL GROUP_CONCAT DATE TIME DATETIME STRFTIME JULIANDAY ROW_NUMBER RANK DENSE_RANK LAG LEAD " +
        "FIRST_VALUE LAST_VALUE JSON_EXTRACT JSON_GROUP_ARRAY RANDOM TYPEOF HEX QUOTE REPLACE INSTR PRINTF FORMAT"
    ).split(/\s+/)
);
const TYPES = new Set(
    "INTEGER INT TEXT REAL BLOB NUMERIC DECIMAL BOOLEAN DATE DATETIME VARCHAR CHAR NVARCHAR DOUBLE FLOAT BIGINT SMALLINT TINYINT".split(/\s+/)
);

const PALETTES = {
    light: {
        bg: [255, 255, 255],
        gutter: [248, 249, 250],
        gutterText: [145, 149, 156],
        gutterActive: [55, 60, 67],
        border: [208, 215, 222],
        text: [31, 35, 40],
        keyword: [0, 70, 190],
        string: [163, 21, 21],
        number: [9, 134, 88],
        comment: [0, 128, 64],
        func: [121, 94, 38],
        type: [38, 127, 153],
        operator: [31, 35, 40],
        punct: [90, 96, 104],
        caret: [20, 90, 200],
        selection: [173, 214, 255],
        currentLine: [244, 247, 251],
        placeholder: [160, 166, 175],
    },
    dark: {
        bg: [30, 30, 30],
        gutter: [30, 30, 30],
        gutterText: [110, 110, 110],
        gutterActive: [205, 205, 205],
        border: [62, 62, 66],
        text: [212, 212, 212],
        keyword: [86, 156, 214],
        string: [206, 145, 120],
        number: [181, 206, 168],
        comment: [106, 153, 85],
        func: [220, 220, 170],
        type: [78, 201, 176],
        operator: [212, 212, 212],
        punct: [175, 175, 175],
        caret: [235, 235, 235],
        selection: [38, 79, 120],
        currentLine: [40, 40, 42],
        placeholder: [112, 112, 118],
    },
};

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** @type {Uint8Array | null} */
let GLYPHS = null;

function decodeBase64(text) {
    const out = new Uint8Array(Math.floor((text.length * 3) / 4));
    let p = 0;
    let acc = 0;
    let bits = 0;
    for (let i = 0; i < text.length; i += 1) {
        const ch = text.charCodeAt(i);
        let value;
        if (ch >= 65 && ch <= 90) value = ch - 65;
        else if (ch >= 97 && ch <= 122) value = ch - 71;
        else if (ch >= 48 && ch <= 57) value = ch + 4;
        else if (ch === 43) value = 62;
        else if (ch === 47) value = 63;
        else continue;
        acc = (acc << 6) | value;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[p] = (acc >> bits) & 0xff;
            p += 1;
        }
    }
    return out.subarray(0, p);
}

function glyphData() {
    if (!GLYPHS) GLYPHS = decodeBase64(SQL_FONT.base64);
    return GLYPHS;
}

// ----- SQL tokenizer -------------------------------------------------

function tokenizeLine(line, state) {
    const len = line.length;
    const colors = new Array(len).fill("default");
    const fill = (from, to, key) => {
        for (let i = from; i < to; i += 1) colors[i] = key;
    };
    let i = 0;
    let inComment = state.inComment;
    while (i < len) {
        if (inComment) {
            const end = line.indexOf("*/", i);
            if (end === -1) {
                fill(i, len, "comment");
                i = len;
            } else {
                fill(i, end + 2, "comment");
                i = end + 2;
                inComment = false;
            }
            continue;
        }
        const ch = line[i];
        const next = i + 1 < len ? line[i + 1] : "";
        if (ch === "-" && next === "-") {
            fill(i, len, "comment");
            i = len;
            continue;
        }
        if (ch === "/" && next === "*") {
            inComment = true;
            fill(i, i + 2, "comment");
            i += 2;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === "`") {
            const quote = ch;
            const start = i;
            i += 1;
            while (i < len) {
                if (line[i] === quote) {
                    if (i + 1 < len && line[i + 1] === quote) {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            fill(start, i, quote === "'" ? "string" : "string");
            continue;
        }
        if (ch >= "0" && ch <= "9") {
            const start = i;
            i += 1;
            while (i < len && ((line[i] >= "0" && line[i] <= "9") || line[i] === ".")) i += 1;
            if (i < len && (line[i] === "e" || line[i] === "E")) {
                i += 1;
                if (i < len && (line[i] === "+" || line[i] === "-")) i += 1;
                while (i < len && line[i] >= "0" && line[i] <= "9") i += 1;
            }
            fill(start, i, "number");
            continue;
        }
        if (/[A-Za-z_]/.test(ch)) {
            const start = i;
            i += 1;
            while (i < len && /[A-Za-z0-9_$]/.test(line[i])) i += 1;
            const word = line.slice(start, i);
            const upper = word.toUpperCase();
            let look = i;
            while (look < len && line[look] === " ") look += 1;
            const call = look < len && line[look] === "(";
            let key = "default";
            if (KEYWORDS.has(upper)) key = "keyword";
            else if (TYPES.has(upper)) key = "type";
            else if (FUNCTIONS.has(upper) || call) key = "func";
            fill(start, i, key);
            continue;
        }
        if (ch === "(" || ch === ")" || ch === "[" || ch === "]" || ch === "," || ch === ";" || ch === ".") {
            colors[i] = "punct";
            i += 1;
            continue;
        }
        if ("=<>!+-*/%|&~^".includes(ch)) {
            colors[i] = "operator";
            i += 1;
            continue;
        }
        i += 1;
    }
    return { colors, state: { inComment } };
}

function colorizeLines(lines) {
    const result = [];
    let state = { inComment: false };
    for (const line of lines) {
        const r = tokenizeLine(line, state);
        result.push(r.colors);
        state = r.state;
    }
    return result;
}

// ----- state helpers -------------------------------------------------

function createSqlEditor() {
    return {
        ready: false,
        failed: false,
        imageId: null,
        width: 0,
        height: 0,
        theme: "",
        buffer: null,
        pendingKey: "",
        focusPending: false,
        text: "",
        anchor: 0,
        caret: 0,
        scrollTop: 0,
        scrollLeft: 0,
        dragging: false,
        undo: [],
        redo: [],
        suggest: { open: false, items: [], index: 0, start: 0, rect: null },
        suppressStart: null,
        uploadTimer: null,
        uploadDirty: false,
    };
}

function sqlIdent(name) {
    const text = String(name || "");
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) return text;
    return '"' + text.replace(/"/g, '""') + '"';
}

function updateSuggestions(s, c) {
    const before = c.text.slice(0, c.caret);
    const match = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(before);
    const word = match ? match[1] : "";
    const wordStart = match ? c.caret - word.length : -1;
    if (c.suppressStart !== null) {
        if (wordStart === c.suppressStart) {
            c.suggest.open = false;
            c.suggest.items = [];
            c.suggest.rect = null;
            return;
        }
        c.suppressStart = null;
    }
    if (word.length < 2) {
        c.suggest.open = false;
        c.suggest.items = [];
        c.suggest.rect = null;
        return;
    }
    const lower = word.toLowerCase();
    const items = [];
    const seen = new Set();
    const add = (label, kind, insert, space) => {
        if (items.length >= 8) return;
        const key = `${kind}:${label}`;
        if (seen.has(key) || !String(label).toLowerCase().startsWith(lower)) return;
        seen.add(key);
        items.push({ label: String(label), kind, insert: insert == null ? String(label) : String(insert), space: Boolean(space) });
    };
    const meta = s.meta;
    if (meta) {
        const selected = meta.objects.find((o) => o.name === s.selected);
        if (selected) {
            for (const column of selected.columns) add(column.name, "column", sqlIdent(column.name), false);
        }
        for (const object of meta.objects) add(object.name, object.type === "view" ? "view" : "table", sqlIdent(object.name), false);
    }
    for (const keyword of KEYWORDS) add(keyword, "keyword", keyword, true);
    for (const fn of FUNCTIONS) add(fn, "function", fn, false);
    for (const type of TYPES) add(type, "type", type, true);
    c.suggest.open = items.length > 0;
    c.suggest.items = items;
    c.suggest.index = 0;
    c.suggest.start = wordStart;
    c.suggest.rect = null;
}

function acceptSuggestion(env, s, c, index) {
    const sg = c.suggest;
    const item = sg.items[index];
    if (!sg.open || !item) return false;
    snapshot(c);
    const insert = item.insert + (item.space ? " " : "");
    c.text = c.text.slice(0, sg.start) + insert + c.text.slice(c.caret);
    c.caret = sg.start + insert.length;
    c.anchor = c.caret;
    c.suppressStart = item.space ? null : sg.start;
    sg.open = false;
    sg.items = [];
    sg.rect = null;
    revealCaret(c);
    if (c.ready) draw(env, s);
    focus(env, s);
    return true;
}

function closeSuggestions(c) {
    c.suggest.open = false;
    c.suggest.items = [];
    c.suggest.rect = null;
    c.suppressStart = null;
}

function selRange(c) {
    return c.anchor <= c.caret ? [c.anchor, c.caret] : [c.caret, c.anchor];
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function lineStarts(text) {
    const starts = [0];
    for (let i = 0; i < text.length; i += 1) {
        if (text[i] === "\n") starts.push(i + 1);
    }
    return starts;
}

function lineIndexAt(starts, offset) {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= offset) lo = mid;
        else hi = mid - 1;
    }
    return lo;
}

function caretLineCol(c) {
    const starts = lineStarts(c.text);
    const line = lineIndexAt(starts, c.caret);
    return { line, col: c.caret - starts[line], starts };
}

function setCaretFromLineCol(c, line, col) {
    const starts = lineStarts(c.text);
    const clampedLine = clamp(line, 0, starts.length - 1);
    const lineEnd = clampedLine + 1 < starts.length ? starts[clampedLine + 1] - 1 : c.text.length;
    c.caret = clamp(starts[clampedLine] + col, starts[clampedLine], lineEnd);
    return { line: clampedLine, col: c.caret - starts[clampedLine], starts };
}

function metrics(c) {
    const lines = c.text.split("\n");
    const digits = Math.max(1, String(lines.length).length);
    const gutterW = Math.max(30, digits * CW + 16);
    const textX = gutterW + 6;
    const cols = Math.max(8, Math.floor((c.width - textX - PAD_X) / CW));
    const rows = Math.max(1, Math.floor((c.height - PAD_Y * 2) / CH));
    return { lines, gutterW, textX, cols, rows };
}

function revealCaret(c) {
    const m = metrics(c);
    const pos = caretLineCol(c);
    if (pos.line < c.scrollTop) c.scrollTop = pos.line;
    else if (pos.line >= c.scrollTop + m.rows) c.scrollTop = pos.line - m.rows + 1;
    if (pos.col < c.scrollLeft) c.scrollLeft = pos.col;
    else if (pos.col >= c.scrollLeft + m.cols) c.scrollLeft = pos.col - m.cols + 1;
    c.scrollTop = clamp(c.scrollTop, 0, Math.max(0, m.lines.length - 1));
    c.scrollLeft = Math.max(0, c.scrollLeft);
}

function snapshot(c) {
    c.undo.push({ text: c.text, anchor: c.anchor, caret: c.caret });
    if (c.undo.length > MAX_UNDO) c.undo.shift();
    c.redo = [];
}

function replaceRange(c, from, to, insert) {
    c.text = c.text.slice(0, from) + insert + c.text.slice(to);
    c.caret = from + insert.length;
    c.anchor = c.caret;
}

function insertText(c, text) {
    const [from, to] = selRange(c);
    snapshot(c);
    replaceRange(c, from, to, String(text == null ? "" : text));
}

function deleteRange(c, from, to) {
    if (from === to) return false;
    snapshot(c);
    replaceRange(c, from, to, "");
    return true;
}

function wordBoundaryBack(text, pos) {
    let i = pos;
    while (i > 0 && /\s/.test(text[i - 1])) i -= 1;
    while (i > 0 && /[A-Za-z0-9_$]/.test(text[i - 1])) i -= 1;
    return i;
}

function wordBoundaryForward(text, pos) {
    let i = pos;
    while (i < text.length && /\s/.test(text[i])) i += 1;
    while (i < text.length && /[A-Za-z0-9_$]/.test(text[i])) i += 1;
    return i;
}

// ----- drawing -------------------------------------------------------

function blendPixel(buf, idx, rgb, alpha) {
    if (alpha >= 255) {
        buf[idx] = rgb[0];
        buf[idx + 1] = rgb[1];
        buf[idx + 2] = rgb[2];
        buf[idx + 3] = 255;
        return;
    }
    if (alpha <= 0) return;
    const inv = 255 - alpha;
    buf[idx] = (rgb[0] * alpha + buf[idx] * inv) >> 8;
    buf[idx + 1] = (rgb[1] * alpha + buf[idx + 1] * inv) >> 8;
    buf[idx + 2] = (rgb[2] * alpha + buf[idx + 2] * inv) >> 8;
    buf[idx + 3] = 255;
}

function fillRect(buf, W, H, x0, y0, w, h, rgb) {
    const xa = Math.max(0, x0);
    const xb = Math.min(W, x0 + w);
    const ya = Math.max(0, y0);
    const yb = Math.min(H, y0 + h);
    if (xa >= xb || ya >= yb) return;
    for (let y = ya; y < yb; y += 1) {
        let idx = (y * W + xa) * 4;
        for (let x = xa; x < xb; x += 1) {
            buf[idx] = rgb[0];
            buf[idx + 1] = rgb[1];
            buf[idx + 2] = rgb[2];
            buf[idx + 3] = 255;
            idx += 4;
        }
    }
}

function drawChar(buf, W, H, gx, gy, code, rgb, clipX0, clipX1, clipY0, clipY1) {
    const glyphs = glyphData();
    const index = code >= 32 && code <= 126 ? code - 32 : 63 - 32; // '?' fallback for non-ASCII
    const base = index * CW * CH;
    const xa = Math.max(gx, clipX0, 0);
    const xb = Math.min(gx + CW, clipX1, W);
    const ya = Math.max(gy, clipY0, 0);
    const yb = Math.min(gy + CH, clipY1, H);
    if (xa >= xb || ya >= yb) return;
    for (let y = ya; y < yb; y += 1) {
        const row = base + (y - gy) * CW;
        let idx = (y * W + xa) * 4;
        for (let x = xa; x < xb; x += 1) {
            const a = glyphs[row + (x - gx)];
            if (a) blendPixel(buf, idx, rgb, a);
            idx += 4;
        }
    }
}

function draw(env, s) {
    const q = s.query;
    const c = q.custom;
    if (!c.ready || !c.imageId || !c.buffer) return;
    const dark = c.theme === "dark";
    const pal = PALETTES[dark ? "dark" : "light"];
    const W = c.width;
    const H = c.height;
    const buf = c.buffer;
    const m = metrics(c);
    const colors = colorizeLines(m.lines);
    const [selFrom, selTo] = selRange(c);
    const pos = caretLineCol(c);
    const rows = m.rows;
    const firstRowY = 1;
    const top = c.scrollTop;
    const textClipX0 = m.textX;
    const textClipX1 = W - 1;
    const textClipY0 = firstRowY + PAD_Y;
    const textClipY1 = H - 1;

    // Background, gutter and current-line highlight.
    fillRect(buf, W, H, 0, 0, W, H, pal.bg);
    fillRect(buf, W, H, 0, 0, m.gutterW, H, pal.gutter);
    fillRect(buf, W, H, m.gutterW, 0, 1, H, pal.border);
    const caretRowY = firstRowY + PAD_Y + (pos.line - top) * CH;
    if (pos.line >= top && pos.line < top + rows) {
        fillRect(buf, W, H, m.gutterW + 1, caretRowY, W - m.gutterW - 1, CH, pal.currentLine);
    }

    // Selection rectangles.
    if (selTo > selFrom) {
        const starts = pos.starts;
        for (let line = top; line < Math.min(m.lines.length, top + rows); line += 1) {
            const lineStart = starts[line];
            const lineEnd = line + 1 < starts.length ? starts[line + 1] - 1 : c.text.length;
            if (lineEnd <= selFrom || lineStart >= selTo) continue;
            const sCol = Math.max(0, selFrom - lineStart);
            const eCol = lineEnd === selFrom ? sCol : lineEnd + 1 === selTo ? lineEnd - lineStart + 1 : Math.min(m.lines[line].length, selTo - lineStart);
            const x1 = m.textX + (sCol - c.scrollLeft) * CW;
            const x2 = m.textX + (eCol - c.scrollLeft) * CW;
            const y = firstRowY + PAD_Y + (line - top) * CH;
            fillRect(buf, W, H, Math.max(m.gutterW + 1, x1), y, Math.max(0, Math.min(W - m.gutterW - 1, x2) - Math.max(m.gutterW + 1, x1)), CH, pal.selection);
        }
    }

    // Gutter line numbers.
    for (let line = top; line < Math.min(m.lines.length, top + rows); line += 1) {
        const label = String(line + 1);
        const y = firstRowY + PAD_Y + (line - top) * CH;
        const color = line === pos.line ? pal.gutterActive : pal.gutterText;
        for (let j = 0; j < label.length; j += 1) {
            const gx = m.gutterW - 8 - (label.length - j) * CW;
            drawChar(buf, W, H, gx, y, label.charCodeAt(j), color, 1, m.gutterW, 0, H);
        }
    }

    // Text with token colors.
    const tokenColors = {
        default: pal.text,
        keyword: pal.keyword,
        string: pal.string,
        number: pal.number,
        comment: pal.comment,
        func: pal.func,
        type: pal.type,
        operator: pal.operator,
        punct: pal.punct,
    };
    for (let line = top; line < Math.min(m.lines.length, top + rows); line += 1) {
        const textLine = m.lines[line];
        const lineColors = colors[line];
        const y = firstRowY + PAD_Y + (line - top) * CH;
        const fromCol = Math.max(0, c.scrollLeft);
        const toCol = Math.min(textLine.length, c.scrollLeft + m.cols);
        for (let col = fromCol; col < toCol; col += 1) {
            const gx = m.textX + (col - c.scrollLeft) * CW;
            drawChar(buf, W, H, gx, y, textLine.charCodeAt(col), tokenColors[lineColors[col]] || pal.text, textClipX0, textClipX1, textClipY0, textClipY1);
        }
    }

    // Placeholder when empty.
    if (c.text.length === 0) {
        const hint = "SELECT * FROM table LIMIT 100;";
        for (let i = 0; i < hint.length; i += 1) {
            drawChar(buf, W, H, m.textX + i * CW, firstRowY + PAD_Y, hint.charCodeAt(i), pal.placeholder, textClipX0, textClipX1, textClipY0, textClipY1);
        }
    }

    // Caret (static, VS Code-like 2px bar).
    if (pos.line >= top && pos.line < top + rows) {
        const cx = m.textX + (pos.col - c.scrollLeft) * CW;
        if (cx >= m.gutterW + 1 && cx < W - 1) {
            fillRect(buf, W, H, cx, firstRowY + PAD_Y + 2, 2, CH - 4, pal.caret);
        }
    }

    // Autocomplete popup (prefix suggestions such as "SE" -> SELECT).
    const sg = c.suggest;
    if (sg.open && sg.items.length > 0) {
        let widest = 0;
        for (const item of sg.items) {
            widest = Math.max(widest, (item.label.length + item.kind.length + 3) * CW);
        }
        const boxW = Math.min(W - 8, Math.max(140, widest + 18));
        const boxH = sg.items.length * CH + 4;
        const caretX = m.textX + (pos.col - c.scrollLeft) * CW;
        const lineY = firstRowY + PAD_Y + (pos.line - top) * CH;
        const x = clamp(caretX, 4, Math.max(4, W - boxW - 4));
        let y = lineY + CH + 2;
        if (y + boxH > H - 4) y = Math.max(4, lineY - boxH - 2);
        fillRect(buf, W, H, x, y, boxW, boxH, pal.bg);
        fillRect(buf, W, H, x, y, boxW, 1, pal.border);
        fillRect(buf, W, H, x, y + boxH - 1, boxW, 1, pal.border);
        fillRect(buf, W, H, x, y, 1, boxH, pal.border);
        fillRect(buf, W, H, x + boxW - 1, y, 1, boxH, pal.border);
        sg.rect = { x, y, rowH: CH, count: sg.items.length, boxW, boxH };
        for (let i = 0; i < sg.items.length; i += 1) {
            const item = sg.items[i];
            const rowY = y + 2 + i * CH;
            if (i === sg.index) fillRect(buf, W, H, x + 1, rowY, boxW - 2, CH, pal.selection);
            const label = item.label;
            const kind = item.kind;
            for (let j = 0; j < label.length; j += 1) {
                drawChar(buf, W, H, x + 8 + j * CW, rowY, label.charCodeAt(j), pal.text, x + 1, x + boxW - 1, y + 1, y + boxH - 1);
            }
            const kx = x + boxW - 8 - kind.length * CW;
            for (let j = 0; j < kind.length; j += 1) {
                drawChar(buf, W, H, kx + j * CW, rowY, kind.charCodeAt(j), pal.gutterText, x + 1, x + boxW - 1, y + 1, y + boxH - 1);
            }
        }
    } else {
        sg.rect = null;
    }

    // Inner border.
    fillRect(buf, W, H, 0, 0, W, 1, pal.border);
    fillRect(buf, W, H, 0, H - 1, W, 1, pal.border);
    fillRect(buf, W, H, 0, 0, 1, H, pal.border);
    fillRect(buf, W, H, W - 1, 0, 1, H, pal.border);

    scheduleUpload(env, s);
}

// Coalesce framebuffer uploads to roughly 25 fps so bursts of key events never queue hundreds
// of full-frame copies; the last scheduled upload always sends the latest buffer.
function scheduleUpload(env, s) {
    const c = s.query.custom;
    c.uploadDirty = true;
    if (c.uploadTimer) return;
    c.uploadTimer = task.delay(0.09, () => {
        c.uploadTimer = null;
        if (!c.uploadDirty || !c.ready || !c.imageId || !c.buffer) return;
        c.uploadDirty = false;
        env.services.Images.UpdateRgba(c.imageId, c.buffer, c.width, c.height);
    });
}

function cancelUpload(c) {
    if (c.uploadTimer) {
        try {
            c.uploadTimer.cancel();
        } catch {
            // ignore
        }
        c.uploadTimer = null;
    }
    c.uploadDirty = false;
}

// ----- public surface API --------------------------------------------

function setup(env, s, width, height, dark) {
    const c = s.query.custom;
    if (c.failed) return;
    const theme = dark ? "dark" : "light";
    const key = `${width}x${height}:${theme}`;
    if (c.ready && c.width === width && c.height === height && c.theme === theme) {
        c.pendingKey = "";
        return;
    }
    if (typeof env.services.Images.CreateSurface !== "function" || typeof env.services.Images.UpdateRgba !== "function") {
        c.failed = true;
        c.pendingKey = "";
        env.changed.Fire();
        return;
    }
    cancelUpload(c);
    if (c.imageId) {
        try {
            env.services.Images.Release(c.imageId);
        } catch {
            // ignore
        }
        c.imageId = null;
    }
    const id = env.services.Images.CreateSurface(width, height);
    if (!id) {
        c.failed = true;
        c.pendingKey = "";
        env.changed.Fire();
        return;
    }
    c.imageId = id;
    c.width = width;
    c.height = height;
    c.theme = theme;
    c.buffer = new Uint8Array(width * height * 4);
    c.ready = true;
    c.failed = false;
    c.pendingKey = "";
    revealCaret(c);
    draw(env, s);
    if (c.focusPending) {
        c.focusPending = false;
        env.services.Layout.Focus("sql-surface");
    }
    env.changed.Fire();
}

function dispose(env, s) {
    const c = s.query.custom;
    cancelUpload(c);
    if (c.imageId) {
        try {
            env.services.Images.Release(c.imageId);
        } catch {
            // ignore
        }
        c.imageId = null;
    }
    c.ready = false;
}

function focus(env, s) {
    const c = s.query.custom;
    if (c.ready) env.services.Layout.Focus("sql-surface");
    else c.focusPending = true;
}

function setText(env, s, text, focusEditor) {
    const c = s.query.custom;
    const next = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
    c.text = next;
    c.anchor = next.length;
    c.caret = next.length;
    c.undo = [];
    c.redo = [];
    closeSuggestions(c);
    const m = metrics(c);
    const pos = caretLineCol(c);
    c.scrollTop = Math.max(0, Math.min(pos.line, Math.max(0, m.lines.length - 1)));
    if (c.ready) {
        revealCaret(c);
        draw(env, s);
    }
    if (focusEditor) focus(env, s);
    env.changed.Fire();
}

function insertAtCaret(env, s, text) {
    const c = s.query.custom;
    closeSuggestions(c);
    insertText(c, text);
    revealCaret(c);
    if (c.ready) draw(env, s);
    focus(env, s);
    env.changed.Fire();
}

function copySelection(env, s) {
    const c = s.query.custom;
    const [from, to] = selRange(c);
    if (to > from) env.services.System.CopyText(c.text.slice(from, to));
}

function cutSelection(env, s) {
    const c = s.query.custom;
    const [from, to] = selRange(c);
    if (to <= from) return;
    env.services.System.CopyText(c.text.slice(from, to));
    deleteRange(c, from, to);
    revealCaret(c);
    if (c.ready) draw(env, s);
}

function pasteClipboard(env, s) {
    if (typeof env.services.System.ClipboardTextAsync !== "function") return;
    task.spawn(async () => {
        let text = "";
        try {
            text = (await env.services.System.ClipboardTextAsync()) || "";
        } catch {
            text = "";
        }
        if (!text) return;
        const c = s.query.custom;
        insertText(c, String(text).replace(/\r\n?/g, "\n"));
        revealCaret(c);
        if (c.ready) draw(env, s);
    });
}

function undo(env, s) {
    const c = s.query.custom;
    const prev = c.undo.pop();
    if (!prev) return;
    c.redo.push({ text: c.text, anchor: c.anchor, caret: c.caret });
    c.text = prev.text;
    c.anchor = prev.anchor;
    c.caret = prev.caret;
    revealCaret(c);
    if (c.ready) draw(env, s);
}

function redo(env, s) {
    const c = s.query.custom;
    const next = c.redo.pop();
    if (!next) return;
    c.undo.push({ text: c.text, anchor: c.anchor, caret: c.caret });
    c.text = next.text;
    c.anchor = next.anchor;
    c.caret = next.caret;
    revealCaret(c);
    if (c.ready) draw(env, s);
}

function moveCaret(env, s, line, col, extend) {
    const c = s.query.custom;
    const m = metrics(c);
    const targetLine = clamp(line, 0, m.lines.length - 1);
    const maxCol = m.lines[targetLine].length;
    setCaretFromLineCol(c, targetLine, clamp(col, 0, maxCol));
    if (!extend) c.anchor = c.caret;
    revealCaret(c);
    if (c.ready) draw(env, s);
}

function onKeyDown(env, s, ev) {
    const c = s.query.custom;
    if (!c.ready) return;
    const key = String(ev.key || "");
    const mod = Boolean(ev.mod || ev.meta || ev.ctrl);
    const shift = Boolean(ev.shift);
    const lower = key.length === 1 ? key.toLowerCase() : key;
    const [from, to] = selRange(c);

    // Autocomplete popup navigation (no modifier held).
    const sg = c.suggest;
    if (sg.open && !mod && sg.items.length > 0) {
        if (key === "ArrowDown") {
            sg.index = (sg.index + 1) % sg.items.length;
            draw(env, s);
            return;
        }
        if (key === "ArrowUp") {
            sg.index = (sg.index - 1 + sg.items.length) % sg.items.length;
            draw(env, s);
            return;
        }
        if (key === "Tab" && !shift) {
            acceptSuggestion(env, s, c, sg.index);
            return;
        }
        if (key === "Enter" && !shift) {
            acceptSuggestion(env, s, c, sg.index);
            return;
        }
        if (key === "Escape") {
            closeSuggestions(c);
            draw(env, s);
            return;
        }
        if (shift && (key === "Enter" || key === "Tab")) {
            // Shift+Enter inserts a newline and Shift+Tab outdents even when suggestions are open.
            closeSuggestions(c);
        }
    }

    // Run shortcut (Mod+Enter).
    if (key === "Enter" && mod) {
        closeSuggestions(c);
        env.actions.runQuery(s);
        return;
    }
    // Clipboard / selection / undo shortcuts.
    if (mod && lower === "a") {
        closeSuggestions(c);
        c.anchor = 0;
        c.caret = c.text.length;
        revealCaret(c);
        draw(env, s);
        return;
    }
    if (mod && lower === "c") {
        copySelection(env, s);
        return;
    }
    if (mod && lower === "x") {
        closeSuggestions(c);
        cutSelection(env, s);
        return;
    }
    if (mod && lower === "v") {
        closeSuggestions(c);
        pasteClipboard(env, s);
        return;
    }
    if (mod && lower === "z") {
        closeSuggestions(c);
        if (shift) redo(env, s);
        else undo(env, s);
        return;
    }
    if (mod && lower === "y") {
        closeSuggestions(c);
        redo(env, s);
        return;
    }
    if (key === "Tab") {
        if (shift) {
            const pos = caretLineCol(c);
            const start = pos.starts[pos.line];
            const lineText = c.text.slice(start, start + pos.col + 1);
            const m = /^ {1,2}/.exec(lineText);
            const remove = m ? m[0].length : 0;
            if (remove > 0) {
                snapshot(c);
                c.text = c.text.slice(0, start) + c.text.slice(start + remove);
                c.caret = Math.max(start, c.caret - remove);
                c.anchor = c.caret;
            }
        } else {
            snapshot(c);
            insertText(c, "  ");
        }
        updateSuggestions(s, c);
        revealCaret(c);
        draw(env, s);
        return;
    }
    if (key === "Enter") {
        const pos = caretLineCol(c);
        const lineStart = pos.starts[pos.line];
        const indentMatch = /^[ \t]*/.exec(c.text.slice(lineStart, c.caret));
        const indent = indentMatch ? indentMatch[0] : "";
        closeSuggestions(c);
        insertText(c, "\n" + indent);
        revealCaret(c);
        draw(env, s);
        return;
    }
    if (key === "Backspace") {
        if (to > from) {
            deleteRange(c, from, to);
        } else if (c.caret > 0) {
            const start = mod ? wordBoundaryBack(c.text, c.caret) : c.caret - 1;
            snapshot(c);
            c.text = c.text.slice(0, start) + c.text.slice(c.caret);
            c.caret = start;
            c.anchor = start;
        }
        updateSuggestions(s, c);
        revealCaret(c);
        draw(env, s);
        return;
    }
    if (key === "Delete") {
        if (to > from) {
            deleteRange(c, from, to);
        } else if (c.caret < c.text.length) {
            const end = mod ? wordBoundaryForward(c.text, c.caret) : c.caret + 1;
            snapshot(c);
            c.text = c.text.slice(0, c.caret) + c.text.slice(end);
            c.anchor = c.caret;
        }
        updateSuggestions(s, c);
        revealCaret(c);
        draw(env, s);
        return;
    }
    closeSuggestions(c);
    const pos = caretLineCol(c);
    const m = metrics(c);
    if (key === "ArrowLeft" || key === "ArrowRight") {
        if (mod && key === "ArrowLeft") {
            moveCaret(env, s, 0, 0, shift);
            return;
        }
        if (mod && key === "ArrowRight") {
            const last = m.lines.length - 1;
            moveCaret(env, s, last, m.lines[last].length, shift);
            return;
        }
        if (shift) {
            if (key === "ArrowLeft") {
                if (c.caret > 0) c.caret -= 1;
            } else if (c.caret < c.text.length) {
                c.caret += 1;
            }
            revealCaret(c);
            draw(env, s);
            return;
        }
        if (to > from) {
            moveCaret(env, s, key === "ArrowLeft" ? lineIndexAt(pos.starts, from) : lineIndexAt(pos.starts, to), 0, false);
            // Place caret at exact selection boundary.
            c.caret = key === "ArrowLeft" ? from : to;
            c.anchor = c.caret;
            revealCaret(c);
            draw(env, s);
            return;
        }
        if (key === "ArrowLeft" && c.caret > 0) c.caret -= 1;
        if (key === "ArrowRight" && c.caret < c.text.length) c.caret += 1;
        c.anchor = c.caret;
        revealCaret(c);
        draw(env, s);
        return;
    }
    if (key === "ArrowUp" || key === "ArrowDown") {
        moveCaret(env, s, pos.line + (key === "ArrowUp" ? -1 : 1), pos.col, shift);
        return;
    }
    if (key === "Home") {
        if (mod) moveCaret(env, s, 0, 0, shift);
        else moveCaret(env, s, pos.line, 0, shift);
        return;
    }
    if (key === "End") {
        if (mod) {
            const last = m.lines.length - 1;
            moveCaret(env, s, last, m.lines[last].length, shift);
        } else moveCaret(env, s, pos.line, m.lines[pos.line].length, shift);
        return;
    }
    if (key === "Escape") {
        closeSuggestions(c);
        return;
    }
    // Printable text (includes IME / AltGr text supplied by the host).
    const text = typeof ev.text === "string" && ev.text.length > 0 ? ev.text : key.length === 1 && !mod ? key : "";
    if (text && text !== "\n" && text !== "\r") {
        const clean = text.replace(/\r\n?/g, "\n");
        if (clean.length === 1 && !/[A-Za-z0-9_$]/.test(clean)) {
            // Space/punctuation ends the current word: do not auto-reopen for the accepted word.
            if (c.suppressStart !== null) closeSuggestions(c);
        }
        insertText(c, clean);
        updateSuggestions(s, c);
        revealCaret(c);
        draw(env, s);
    }
}

function pointToOffset(c, x, y) {
    const m = metrics(c);
    const line = clamp(c.scrollTop + Math.floor((y - PAD_Y - 1) / CH), 0, m.lines.length - 1);
    const col = clamp(c.scrollLeft + Math.floor((x - m.textX) / CW), 0, m.lines[line].length);
    const starts = lineStarts(c.text);
    return { offset: starts[line] + col, line, col };
}

function onPointerDown(env, s, ev) {
    const c = s.query.custom;
    if (!c.ready) return;
    if (ev.button && ev.button !== "left") return;
    const sg = c.suggest;
    if (sg.open && sg.rect) {
        const r = sg.rect;
        if (ev.x >= r.x && ev.x <= r.x + r.boxW && ev.y >= r.y && ev.y <= r.y + r.boxH) {
            const row = Math.floor((ev.y - r.y - 2) / r.rowH);
            if (row >= 0 && row < sg.items.length) {
                env.services.Layout.Focus("sql-surface");
                acceptSuggestion(env, s, c, row);
                return;
            }
        }
    }
    closeSuggestions(c);
    env.services.Layout.Focus("sql-surface");
    const p = pointToOffset(c, ev.x, ev.y);
    c.caret = p.offset;
    if (!ev.shift) c.anchor = c.caret;
    c.dragging = true;
    draw(env, s);
}

function onPointerMove(env, s, ev) {
    const c = s.query.custom;
    if (!c.ready || !c.dragging || !(ev.buttons & 1)) return;
    const p = pointToOffset(c, ev.x, ev.y);
    if (p.offset !== c.caret) {
        c.caret = p.offset;
        revealCaret(c);
        draw(env, s);
    }
}

function onPointerUp(env, s) {
    const c = s.query.custom;
    if (!c.ready) return;
    c.dragging = false;
}

function onScroll(env, s, ev) {
    const c = s.query.custom;
    if (!c.ready) return;
    closeSuggestions(c);
    const m = metrics(c);
    const dy = Number(ev.dy) || 0;
    const dx = Number(ev.dx) || 0;
    if (ev.shift || Math.abs(dx) > Math.abs(dy)) {
        const delta = Math.abs(dx) > 0 ? dx : dy;
        c.scrollLeft = Math.max(0, c.scrollLeft + (Math.abs(delta) < CW ? Math.sign(delta) : Math.round(delta / CW)));
    } else {
        const lines = Math.abs(dy) < CH ? Math.sign(dy) : Math.round(dy / CH);
        c.scrollTop = clamp(c.scrollTop + lines, 0, Math.max(0, m.lines.length - 1));
    }
    draw(env, s);
}

module.exports = {
    createSqlEditor,
    setup,
    dispose,
    focus,
    setText,
    insertAtCaret,
    onKeyDown,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onScroll,
};
