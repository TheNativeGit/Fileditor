import { t } from "../i18n";
import type { ValidationError } from "./schemaValidator";

export interface TextRange {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

interface LineIndex {
  starts: number[];
  length: number;
}

function buildLineIndex(text: string): LineIndex {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return { starts, length: text.length };
}

function offsetToLineCol(index: LineIndex, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, index.length));
  let lo = 0;
  let hi = index.starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (index.starts[mid] <= clamped) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const lineIdx = Math.max(0, hi);
  return {
    line: lineIdx + 1,
    column: clamped - index.starts[lineIdx] + 1
  };
}

function makeRange(index: LineIndex, startOffset: number, endOffset: number): TextRange {
  const start = offsetToLineCol(index, startOffset);
  const safeEnd = Math.max(startOffset + 1, endOffset);
  const end = offsetToLineCol(index, Math.min(safeEnd, index.length));
  if (end.line === start.line && end.column <= start.column) {
    return {
      line: start.line,
      column: start.column,
      endLine: start.line,
      endColumn: start.column + 1
    };
  }
  return {
    line: start.line,
    column: start.column,
    endLine: end.line,
    endColumn: end.column
  };
}

// ============================================================================
// JSON Diagnostic Lexer & Recursive-Descent Parser
// ============================================================================

type JsonTokenKind =
  | "{"
  | "}"
  | "["
  | "]"
  | ":"
  | ","
  | "string"
  | "number"
  | "true"
  | "false"
  | "null"
  | "comment"
  | "single-string"
  | "identifier"
  | "invalid-number"
  | "unterminated-string"
  | "invalid-escape"
  | "control-char"
  | "unknown"
  | "eof";

interface JsonToken {
  kind: JsonTokenKind;
  raw: string;
  value?: string;
  start: number;
  end: number;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  detail?: string;
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isHexDigit(ch: string): boolean {
  return (
    (ch >= "0" && ch <= "9") ||
    (ch >= "a" && ch <= "f") ||
    (ch >= "A" && ch <= "F")
  );
}

function isIdentStart(ch: string): boolean {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_" ||
    ch === "$"
  );
}

function isIdentChar(ch: string): boolean {
  return isIdentStart(ch) || isDigit(ch) || ch === "-";
}

function tokenizeJson(text: string, lineIndex: LineIndex): JsonToken[] {
  const tokens: JsonToken[] = [];
  const len = text.length;
  let i = 0;

  if (len > 0 && text.charCodeAt(0) === 0xfeff) {
    i = 1;
  }

  const pushToken = (
    kind: JsonTokenKind,
    start: number,
    end: number,
    extra?: { value?: string; detail?: string }
  ) => {
    const r = makeRange(lineIndex, start, end);
    tokens.push({
      kind,
      raw: text.slice(start, end),
      value: extra?.value,
      detail: extra?.detail,
      start,
      end,
      ...r
    });
  };

  while (i < len) {
    const ch = text[i];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }

    // Comments (// or /* ... */)
    if (ch === "/" && i + 1 < len && (text[i + 1] === "/" || text[i + 1] === "*")) {
      const start = i;
      if (text[i + 1] === "/") {
        i += 2;
        while (i < len && text[i] !== "\n" && text[i] !== "\r") i++;
        pushToken("comment", start, i, { detail: "//" });
      } else {
        i += 2;
        while (i + 1 < len && !(text[i] === "*" && text[i + 1] === "/")) i++;
        if (i + 1 < len) i += 2;
        else i = len;
        pushToken("comment", start, i, { detail: "/* ... */" });
      }
      continue;
    }

    // Punctuation
    if (ch === "{" || ch === "}" || ch === "[" || ch === "]" || ch === ":" || ch === ",") {
      pushToken(ch, i, i + 1);
      i++;
      continue;
    }

    // Double-quoted string
    if (ch === '"') {
      const start = i;
      i++;
      let terminated = false;
      let badTokenEmitted = false;
      while (i < len) {
        const c = text[i];
        const code = text.charCodeAt(i);
        if (c === '"') {
          i++;
          terminated = true;
          break;
        }
        if (c === "\\") {
          const escStart = i;
          i++;
          if (i >= len) {
            pushToken("unterminated-string", start, len);
            badTokenEmitted = true;
            break;
          }
          const esc = text[i];
          if (
            esc === '"' ||
            esc === "\\" ||
            esc === "/" ||
            esc === "b" ||
            esc === "f" ||
            esc === "n" ||
            esc === "r" ||
            esc === "t"
          ) {
            i++;
            continue;
          }
          if (esc === "u") {
            const hex = text.slice(i + 1, i + 5);
            if (hex.length === 4 && Array.from(hex).every(isHexDigit)) {
              i += 5;
              continue;
            }
            const end = Math.min(len, i + 5);
            pushToken("invalid-escape", escStart, end, { detail: text.slice(escStart, end) });
            badTokenEmitted = true;
            i = end;
            break;
          }
          pushToken("invalid-escape", escStart, i + 1, { detail: `\\${esc}` });
          badTokenEmitted = true;
          i++;
          break;
        }
        if (c === "\n" || c === "\r") {
          pushToken("unterminated-string", start, i);
          badTokenEmitted = true;
          break;
        }
        if (code < 0x20) {
          pushToken("control-char", i, i + 1, { detail: `0x${code.toString(16).padStart(2, "0")}` });
          badTokenEmitted = true;
          i++;
          break;
        }
        i++;
      }

      if (!badTokenEmitted) {
        if (!terminated) {
          pushToken("unterminated-string", start, len);
        } else {
          let decoded = text.slice(start + 1, i - 1);
          try {
            decoded = JSON.parse(text.slice(start, i));
          } catch {
            // Keep raw inner slice if JSON.parse fails for any reason
          }
          pushToken("string", start, i, { value: decoded });
        }
      }
      continue;
    }

    // Single-quoted string (common mistake)
    if (ch === "'") {
      const start = i;
      i++;
      while (i < len && text[i] !== "'" && text[i] !== "\n" && text[i] !== "\r") {
        if (text[i] === "\\" && i + 1 < len) i += 2;
        else i++;
      }
      if (i < len && text[i] === "'") i++;
      pushToken("single-string", start, i);
      continue;
    }

    // Numbers (including invalid variants like +1, .5, 01, 1., 1e)
    if (
      isDigit(ch) ||
      ch === "-" ||
      (ch === "+" && i + 1 < len && isDigit(text[i + 1])) ||
      (ch === "." && i + 1 < len && isDigit(text[i + 1]))
    ) {
      const start = i;
      let reason = "";

      if (text[i] === "+") {
        reason = "leadingPlus";
        i++;
      } else if (text[i] === "-") {
        i++;
        if (i >= len || (!isDigit(text[i]) && text[i] !== ".")) {
          pushToken("invalid-number", start, i, { detail: "invalid" });
          continue;
        }
      }

      if (i < len && text[i] === ".") {
        reason = reason || "leadingDot";
      } else if (i < len && text[i] === "0") {
        i++;
        if (i < len && isDigit(text[i])) {
          reason = reason || "leadingZero";
          while (i < len && isDigit(text[i])) i++;
        }
      } else {
        while (i < len && isDigit(text[i])) i++;
      }

      if (i < len && text[i] === ".") {
        i++;
        if (i >= len || !isDigit(text[i])) {
          reason = reason || "trailingDot";
        } else {
          while (i < len && isDigit(text[i])) i++;
        }
      }

      if (i < len && (text[i] === "e" || text[i] === "E")) {
        i++;
        if (i < len && (text[i] === "+" || text[i] === "-")) i++;
        if (i >= len || !isDigit(text[i])) {
          reason = reason || "incompleteExponent";
        } else {
          while (i < len && isDigit(text[i])) i++;
        }
      }

      // Absorb trailing identifier characters attached to number (e.g., 12px)
      if (i < len && isIdentStart(text[i])) {
        reason = reason || "invalid";
        while (i < len && isIdentChar(text[i])) i++;
      }

      if (reason) {
        pushToken("invalid-number", start, i, { detail: reason });
      } else {
        pushToken("number", start, i);
      }
      continue;
    }

    // Keywords / Identifiers (true, false, null, undefined, NaN, unquoted keys)
    if (isIdentStart(ch)) {
      const start = i;
      while (i < len && isIdentChar(text[i])) i++;
      const word = text.slice(start, i);
      if (word === "true" || word === "false" || word === "null") {
        pushToken(word, start, i);
      } else {
        pushToken("identifier", start, i);
      }
      continue;
    }

    // Unknown single character
    pushToken("unknown", i, i + 1);
    i++;
  }

  const eofPos = offsetToLineCol(lineIndex, len);
  tokens.push({
    kind: "eof",
    raw: "",
    start: len,
    end: len,
    line: eofPos.line,
    column: eofPos.column,
    endLine: eofPos.line,
    endColumn: eofPos.column + 1
  });

  return tokens;
}

function describeJsonToken(tok: JsonToken): string {
  if (tok.kind === "eof") return "EOF";
  if (tok.kind === "string" || tok.kind === "single-string") {
    return tok.raw.length > 30 ? `${tok.raw.slice(0, 27)}..."` : tok.raw;
  }
  const raw = tok.raw.length > 28 ? `${tok.raw.slice(0, 25)}...` : tok.raw;
  return `"${raw}"`;
}

function makeJsonError(
  pathLabel: string,
  target: "document" | "schema",
  tok: Pick<TextRange, "line" | "column" | "endLine" | "endColumn">,
  message: string,
  hint?: string
): ValidationError {
  return {
    path: pathLabel,
    message,
    hint,
    line: tok.line,
    column: tok.column,
    endLine: tok.endLine,
    endColumn: tok.endColumn,
    source: "syntax",
    target,
    severity: "error"
  };
}

function parseV8JsonErrorFallback(
  text: string,
  rawError: string,
  target: "document" | "schema"
): ValidationError {
  const pathLabel = target === "schema"
    ? t("syntaxDiagnostics.schemaSyntaxPath")
    : t("syntaxDiagnostics.jsonSyntaxPath");
  const lineIndex = buildLineIndex(text);

  let line: number | undefined;
  let column: number | undefined;

  const lineColMatch = rawError.match(/line\s+(\d+)\s+column\s+(\d+)/i);
  if (lineColMatch) {
    line = parseInt(lineColMatch[1], 10);
    column = parseInt(lineColMatch[2], 10);
  } else {
    const posMatch = rawError.match(/position\s+(\d+)/i);
    if (posMatch) {
      const pos = offsetToLineCol(lineIndex, parseInt(posMatch[1], 10));
      line = pos.line;
      column = pos.column;
    }
  }

  return {
    path: pathLabel,
    message: t("syntaxDiagnostics.json.genericSyntax", { detail: rawError }),
    line: line ?? 1,
    column: column ?? 1,
    endLine: line ?? 1,
    endColumn: (column ?? 1) + 1,
    source: "syntax",
    target,
    severity: "error"
  };
}

/**
 * Diagnoses JSON syntax errors with exact token locations, localized explanations,
 * and honest contextual hints separating verified syntax facts from likely causes.
 */
export function diagnoseJsonSyntax(
  text: string,
  rawEngineError?: string,
  target: "document" | "schema" = "document"
): ValidationError[] {
  if (!text || !text.trim()) return [];

  const pathLabel = target === "schema"
    ? t("syntaxDiagnostics.schemaSyntaxPath")
    : t("syntaxDiagnostics.jsonSyntaxPath");
  const lineIndex = buildLineIndex(text);
  const tokens = tokenizeJson(text, lineIndex);

  let pos = 0;
  let diagnosed: ValidationError | null = null;

  const peek = (offset = 0): JsonToken => {
    const idx = Math.min(pos + offset, tokens.length - 1);
    return tokens[idx];
  };

  const prev = (): JsonToken | null => (pos > 0 ? tokens[pos - 1] : null);

  const advance = (): JsonToken => {
    const tok = tokens[Math.min(pos, tokens.length - 1)];
    if (pos < tokens.length - 1) pos++;
    return tok;
  };

  const failLexical = (tok: JsonToken): boolean => {
    if (tok.kind === "comment") {
      diagnosed = makeJsonError(
        pathLabel,
        target,
        tok,
        t("syntaxDiagnostics.json.commentNotAllowed"),
        t("syntaxDiagnostics.json.commentHint", { syntax: tok.detail || "//" })
      );
      return true;
    }
    if (tok.kind === "single-string") {
      diagnosed = makeJsonError(
        pathLabel,
        target,
        tok,
        t("syntaxDiagnostics.json.singleQuotes"),
        t("syntaxDiagnostics.json.singleQuotesHint")
      );
      return true;
    }
    if (tok.kind === "unterminated-string") {
      diagnosed = makeJsonError(
        pathLabel,
        target,
        tok,
        t("syntaxDiagnostics.json.unterminatedString", { line: tok.line, col: tok.column }),
        t("syntaxDiagnostics.json.unterminatedStringHint")
      );
      return true;
    }
    if (tok.kind === "invalid-escape") {
      diagnosed = makeJsonError(
        pathLabel,
        target,
        tok,
        t("syntaxDiagnostics.json.invalidEscape", { seq: tok.detail || tok.raw }),
        t("syntaxDiagnostics.json.invalidEscapeHint")
      );
      return true;
    }
    if (tok.kind === "control-char") {
      diagnosed = makeJsonError(
        pathLabel,
        target,
        tok,
        t("syntaxDiagnostics.json.unescapedControl"),
        t("syntaxDiagnostics.json.unescapedControlHint")
      );
      return true;
    }
    if (tok.kind === "invalid-number") {
      let hint: string | undefined;
      if (tok.detail === "leadingZero") hint = t("syntaxDiagnostics.json.leadingZeroHint");
      else if (tok.detail === "leadingPlus") hint = t("syntaxDiagnostics.json.leadingPlusHint");
      else if (tok.detail === "trailingDot") hint = t("syntaxDiagnostics.json.trailingDotHint");
      else if (tok.detail === "leadingDot") hint = t("syntaxDiagnostics.json.leadingDotHint");
      else if (tok.detail === "incompleteExponent") hint = t("syntaxDiagnostics.json.incompleteExponentHint");
      diagnosed = makeJsonError(
        pathLabel,
        target,
        tok,
        t("syntaxDiagnostics.json.invalidNumber", { raw: tok.raw }),
        hint
      );
      return true;
    }
    return false;
  };

  const failInvalidLiteral = (tok: JsonToken) => {
    const raw = tok.raw;
    let hint: string;
    if (raw === "True") {
      hint = t("syntaxDiagnostics.json.pythonBoolHint", { raw, suggested: "true" });
    } else if (raw === "False") {
      hint = t("syntaxDiagnostics.json.pythonBoolHint", { raw, suggested: "false" });
    } else if (raw === "None") {
      hint = t("syntaxDiagnostics.json.pythonBoolHint", { raw, suggested: "null" });
    } else if (raw === "undefined" || raw === "NaN" || raw === "Infinity") {
      hint = t("syntaxDiagnostics.json.jsSpecialHint", { raw });
    } else {
      hint = t("syntaxDiagnostics.json.unquotedStringHint", { raw });
    }
    diagnosed = makeJsonError(
      pathLabel,
      target,
      tok,
      t("syntaxDiagnostics.json.invalidLiteral", { raw }),
      hint
    );
  };

  const parseValue = (keyContext?: { key: string; colonLine: number }): JsonToken | null => {
    if (diagnosed) return null;
    const tok = peek();
    if (failLexical(tok)) return null;

    if (tok.kind === "{") {
      return parseObject();
    }
    if (tok.kind === "[") {
      return parseArray();
    }
    if (
      tok.kind === "string" ||
      tok.kind === "number" ||
      tok.kind === "true" ||
      tok.kind === "false" ||
      tok.kind === "null"
    ) {
      return advance();
    }
    if (tok.kind === "identifier") {
      failInvalidLiteral(tok);
      return null;
    }
    if (keyContext && (tok.kind === "}" || tok.kind === "," || tok.kind === "]")) {
      diagnosed = makeJsonError(
        pathLabel,
        target,
        tok,
        t("syntaxDiagnostics.json.missingValue", { key: keyContext.key }),
        t("syntaxDiagnostics.json.missingValueHint")
      );
      return null;
    }
    if (tok.kind === "eof") {
      if (keyContext) {
        diagnosed = makeJsonError(
          pathLabel,
          target,
          tok,
          t("syntaxDiagnostics.json.missingValue", { key: keyContext.key }),
          t("syntaxDiagnostics.json.missingValueHint")
        );
      } else {
        diagnosed = makeJsonError(
          pathLabel,
          target,
          tok,
          t("syntaxDiagnostics.json.unexpectedEnd")
        );
      }
      return null;
    }
    diagnosed = makeJsonError(
      pathLabel,
      target,
      tok,
      t("syntaxDiagnostics.json.expectedValue", { found: describeJsonToken(tok) })
    );
    return null;
  };

  const parseObject = (): JsonToken | null => {
    const openBrace = advance(); // '{'
    if (diagnosed) return null;

    const first = peek();
    if (failLexical(first)) return null;
    if (first.kind === "}") {
      return advance();
    }

    while (!diagnosed) {
      const keyTok = peek();
      if (failLexical(keyTok)) return null;

      if (keyTok.kind === "eof") {
        diagnosed = makeJsonError(
          pathLabel,
          target,
          keyTok,
          t("syntaxDiagnostics.json.unclosedContainer", {
            expected: "}",
            open: "{",
            openLine: openBrace.line,
            openCol: openBrace.column
          })
        );
        return null;
      }

      if (keyTok.kind === "}") {
        // Reached after a trailing comma
        const commaTok = prev();
        const rangeTok = commaTok && commaTok.kind === "," ? commaTok : keyTok;
        diagnosed = makeJsonError(
          pathLabel,
          target,
          rangeTok,
          t("syntaxDiagnostics.json.trailingComma", { closing: "}" }),
          t("syntaxDiagnostics.json.trailingCommaHint", { closing: "}" })
        );
        return null;
      }

      if (keyTok.kind === "]") {
        diagnosed = makeJsonError(
          pathLabel,
          target,
          keyTok,
          t("syntaxDiagnostics.json.unexpectedClosing", {
            found: "]",
            expected: "}",
            openLine: openBrace.line
          })
        );
        return null;
      }

      if (keyTok.kind === "identifier") {
        diagnosed = makeJsonError(
          pathLabel,
          target,
          keyTok,
          t("syntaxDiagnostics.json.unquotedKey", { key: keyTok.raw }),
          t("syntaxDiagnostics.json.unquotedKeyHint", { key: keyTok.raw })
        );
        return null;
      }

      if (keyTok.kind !== "string") {
        diagnosed = makeJsonError(
          pathLabel,
          target,
          keyTok,
          t("syntaxDiagnostics.json.expectedPropertyKey", { found: describeJsonToken(keyTok) })
        );
        return null;
      }

      advance(); // consume key string
      const keyName = keyTok.value ?? keyTok.raw.slice(1, -1);

      const colonTok = peek();
      if (failLexical(colonTok)) return null;
      if (colonTok.kind !== ":") {
        const isEquals = colonTok.kind === "unknown" && colonTok.raw === "=";
        diagnosed = makeJsonError(
          pathLabel,
          target,
          colonTok,
          t("syntaxDiagnostics.json.expectedColon", {
            key: keyName,
            found: describeJsonToken(colonTok)
          }),
          isEquals
            ? t("syntaxDiagnostics.json.equalsInsteadOfColonHint")
            : t("syntaxDiagnostics.json.expectedColonHint", { key: keyName })
        );
        return null;
      }
      advance(); // consume ':'

      const valueStartTok = peek();
      const valueEndTok = parseValue({ key: keyName, colonLine: colonTok.line });
      if (diagnosed) return null;

      const nextTok = peek();
      if (failLexical(nextTok)) return null;

      if (nextTok.kind === ",") {
        advance();
        continue;
      }
      if (nextTok.kind === "}") {
        return advance();
      }
      if (nextTok.kind === "eof") {
        diagnosed = makeJsonError(
          pathLabel,
          target,
          nextTok,
          t("syntaxDiagnostics.json.unclosedContainer", {
            expected: "}",
            open: "{",
            openLine: openBrace.line,
            openCol: openBrace.column
          })
        );
        return null;
      }
      if (nextTok.kind === "]") {
        diagnosed = makeJsonError(
          pathLabel,
          target,
          nextTok,
          t("syntaxDiagnostics.json.unexpectedClosing", {
            found: "]",
            expected: "}",
            openLine: openBrace.line
          })
        );
        return null;
      }

      // Smart contextual detection:
      // { "a": \n "b": 2 } -> "b" was parsed as the value of "a", then ":" breaks the grammar!
      if (nextTok.kind === ":" && valueStartTok.kind === "string") {
        diagnosed = makeJsonError(
          pathLabel,
          target,
          nextTok,
          t("syntaxDiagnostics.json.unexpectedColonAfterValue", {
            value: valueStartTok.raw
          }),
          t("syntaxDiagnostics.json.missingValueAndCommaHint", {
            value: valueStartTok.raw,
            prevKey: keyName,
            prevLine: colonTok.line
          })
        );
        return null;
      }

      // Missing comma between properties
      const prevEndLine = valueEndTok?.endLine ?? colonTok.line;
      const hint =
        nextTok.line > prevEndLine
          ? t("syntaxDiagnostics.json.missingCommaPrevLineHint", { prevLine: prevEndLine })
          : t("syntaxDiagnostics.json.missingCommaInlineHint", { found: describeJsonToken(nextTok) });

      diagnosed = makeJsonError(
        pathLabel,
        target,
        nextTok,
        t("syntaxDiagnostics.json.missingCommaObject", { found: describeJsonToken(nextTok) }),
        hint
      );
      return null;
    }

    return null;
  };

  const parseArray = (): JsonToken | null => {
    const openBracket = advance(); // '['
    if (diagnosed) return null;

    const first = peek();
    if (failLexical(first)) return null;
    if (first.kind === "]") {
      return advance();
    }

    while (!diagnosed) {
      const itemStart = peek();
      if (failLexical(itemStart)) return null;

      if (itemStart.kind === "eof") {
        diagnosed = makeJsonError(
          pathLabel,
          target,
          itemStart,
          t("syntaxDiagnostics.json.unclosedContainer", {
            expected: "]",
            open: "[",
            openLine: openBracket.line,
            openCol: openBracket.column
          })
        );
        return null;
      }

      if (itemStart.kind === "]") {
        const commaTok = prev();
        const rangeTok = commaTok && commaTok.kind === "," ? commaTok : itemStart;
        diagnosed = makeJsonError(
          pathLabel,
          target,
          rangeTok,
          t("syntaxDiagnostics.json.trailingComma", { closing: "]" }),
          t("syntaxDiagnostics.json.trailingCommaHint", { closing: "]" })
        );
        return null;
      }

      if (itemStart.kind === "}") {
        diagnosed = makeJsonError(
          pathLabel,
          target,
          itemStart,
          t("syntaxDiagnostics.json.unexpectedClosing", {
            found: "}",
            expected: "]",
            openLine: openBracket.line
          })
        );
        return null;
      }

      const itemEnd = parseValue();
      if (diagnosed) return null;

      const nextTok = peek();
      if (failLexical(nextTok)) return null;

      if (nextTok.kind === ",") {
        advance();
        continue;
      }
      if (nextTok.kind === "]") {
        return advance();
      }
      if (nextTok.kind === "eof") {
        diagnosed = makeJsonError(
          pathLabel,
          target,
          nextTok,
          t("syntaxDiagnostics.json.unclosedContainer", {
            expected: "]",
            open: "[",
            openLine: openBracket.line,
            openCol: openBracket.column
          })
        );
        return null;
      }
      if (nextTok.kind === "}") {
        diagnosed = makeJsonError(
          pathLabel,
          target,
          nextTok,
          t("syntaxDiagnostics.json.unexpectedClosing", {
            found: "}",
            expected: "]",
            openLine: openBracket.line
          })
        );
        return null;
      }

      const prevEndLine = itemEnd?.endLine ?? openBracket.line;
      const hint =
        nextTok.line > prevEndLine
          ? t("syntaxDiagnostics.json.missingCommaPrevLineHint", { prevLine: prevEndLine })
          : t("syntaxDiagnostics.json.missingCommaInlineHint", { found: describeJsonToken(nextTok) });

      diagnosed = makeJsonError(
        pathLabel,
        target,
        nextTok,
        t("syntaxDiagnostics.json.missingCommaArray", { found: describeJsonToken(nextTok) }),
        hint
      );
      return null;
    }

    return null;
  };

  parseValue();

  if (!diagnosed) {
    const trailing = peek();
    if (trailing.kind !== "eof") {
      if (!failLexical(trailing)) {
        diagnosed = makeJsonError(
          pathLabel,
          target,
          trailing,
          t("syntaxDiagnostics.json.extraContentAfterRoot", { found: describeJsonToken(trailing) }),
          t("syntaxDiagnostics.json.extraContentHint")
        );
      }
    }
  }

  if (diagnosed) {
    return [diagnosed];
  }

  if (rawEngineError) {
    return [parseV8JsonErrorFallback(text, rawEngineError, target)];
  }

  return [];
}

// ============================================================================
// JSON Pointer -> Editor Source Range Locator (for AJV Schema Errors)
// ============================================================================

/**
 * Locates a JSON Pointer (e.g. "/List/0/Name" or "") inside a valid JSON string
 * so schema validation errors can be underlined and jumped to in Monaco.
 */
export function locateJsonPointerRange(text: string, instancePath: string): TextRange | null {
  if (!text || !text.trim()) return null;
  const lineIndex = buildLineIndex(text);
  const tokens = tokenizeJson(text, lineIndex);
  const segments = (instancePath || "")
    .split("/")
    .filter(Boolean)
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));

  let pos = 0;
  const peek = () => tokens[Math.min(pos, tokens.length - 1)];
  const advance = () => {
    const tok = tokens[Math.min(pos, tokens.length - 1)];
    if (pos < tokens.length - 1) pos++;
    return tok;
  };

  interface AstNode {
    startTok: JsonToken;
    endTok: JsonToken;
    keyTok?: JsonToken;
    props?: Map<string, AstNode>;
    items?: AstNode[];
  }

  const parseAst = (): AstNode | null => {
    const tok = peek();
    if (tok.kind === "{") {
      const startTok = advance();
      const props = new Map<string, AstNode>();
      if (peek().kind === "}") {
        const endTok = advance();
        return { startTok, endTok, props };
      }
      while (peek().kind !== "eof") {
        const keyTok = peek();
        if (keyTok.kind !== "string") break;
        advance();
        if (peek().kind !== ":") break;
        advance();
        const val = parseAst();
        if (!val) break;
        val.keyTok = keyTok;
        props.set(keyTok.value ?? keyTok.raw.slice(1, -1), val);
        if (peek().kind === ",") {
          advance();
          continue;
        }
        break;
      }
      const endTok = peek().kind === "}" ? advance() : peek();
      return { startTok, endTok, props };
    }
    if (tok.kind === "[") {
      const startTok = advance();
      const items: AstNode[] = [];
      if (peek().kind === "]") {
        const endTok = advance();
        return { startTok, endTok, items };
      }
      while (peek().kind !== "eof") {
        const item = parseAst();
        if (!item) break;
        items.push(item);
        if (peek().kind === ",") {
          advance();
          continue;
        }
        break;
      }
      const endTok = peek().kind === "]" ? advance() : peek();
      return { startTok, endTok, items };
    }
    if (
      tok.kind === "string" ||
      tok.kind === "number" ||
      tok.kind === "true" ||
      tok.kind === "false" ||
      tok.kind === "null"
    ) {
      const t0 = advance();
      return { startTok: t0, endTok: t0 };
    }
    return null;
  };

  const root = parseAst();
  if (!root) return null;

  let current: AstNode = root;
  for (const seg of segments) {
    if (current.props && current.props.has(seg)) {
      current = current.props.get(seg)!;
    } else if (current.items && /^\d+$/.test(seg)) {
      const idx = parseInt(seg, 10);
      if (idx >= 0 && idx < current.items.length) {
        current = current.items[idx];
      } else {
        break;
      }
    } else {
      // Property is missing (e.g. `required` error) -> point to parent object opening/key
      break;
    }
  }

  // Prefer highlighting the property key if value spans multiple lines, else the value itself
  const isMultiline = current.startTok.line !== current.endTok.endLine;
  if (isMultiline && current.keyTok) {
    return {
      line: current.keyTok.line,
      column: current.keyTok.column,
      endLine: current.keyTok.endLine,
      endColumn: current.keyTok.endColumn
    };
  }
  if (isMultiline) {
    return {
      line: current.startTok.line,
      column: current.startTok.column,
      endLine: current.startTok.endLine,
      endColumn: current.startTok.endColumn
    };
  }
  return {
    line: current.startTok.line,
    column: current.startTok.column,
    endLine: current.endTok.endLine,
    endColumn: current.endTok.endColumn
  };
}

// ============================================================================
// XML Diagnostic Scanner & Tag-Stack Analyzer
// ============================================================================

const XML_NAME_START = /^[A-Za-z_:\u00C0-\u02FF\u0370-\u1FFF\u200C-\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD]$/;
const XML_NAME_CHAR = /^[A-Za-z0-9_\-.:\u00B7\u00C0-\u02FF\u0370-\u1FFF\u200C-\u200D\u203F-\u2040\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD]$/;

function isWs(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function makeXmlError(
  target: "document" | "schema",
  range: TextRange,
  message: string,
  hint?: string
): ValidationError {
  return {
    path: target === "schema"
      ? t("syntaxDiagnostics.schemaSyntaxPath")
      : t("syntaxDiagnostics.xmlSyntaxPath"),
    message,
    hint,
    line: range.line,
    column: range.column,
    endLine: range.endLine,
    endColumn: range.endColumn,
    source: "syntax",
    target,
    severity: "error"
  };
}

function checkEntitiesInSlice(
  text: string,
  startOffset: number,
  endOffset: number,
  lineIndex: LineIndex,
  target: "document" | "schema"
): ValidationError | null {
  for (let i = startOffset; i < endOffset; i++) {
    if (text[i] === "&") {
      const semi = text.indexOf(";", i + 1);
      if (semi === -1 || semi >= endOffset) {
        return makeXmlError(
          target,
          makeRange(lineIndex, i, i + 1),
          t("syntaxDiagnostics.xml.unescapedAmpersand"),
          t("syntaxDiagnostics.xml.unescapedAmpersandHint")
        );
      }
      const entity = text.slice(i + 1, semi);
      const validNumeric = /^#[0-9]+$/.test(entity) || /^#x[0-9a-fA-F]+$/.test(entity);
      const validNamed = /^[A-Za-z_][A-Za-z0-9._-]*$/.test(entity);
      if (!validNumeric && !validNamed) {
        return makeXmlError(
          target,
          makeRange(lineIndex, i, Math.min(semi + 1, i + 12)),
          t("syntaxDiagnostics.xml.unescapedAmpersand"),
          t("syntaxDiagnostics.xml.unescapedAmpersandHint")
        );
      }
      i = semi;
    }
  }
  return null;
}

function translateDomParserXmlFallback(
  domError: string,
  target: "document" | "schema"
): ValidationError {
  const pathLabel = target === "schema"
    ? t("syntaxDiagnostics.schemaSyntaxPath")
    : t("syntaxDiagnostics.xmlSyntaxPath");

  let line = 1;
  let column = 1;
  const locMatch = domError.match(/line\s+(\d+)\s+at\s+column\s+(\d+)/i)
    || domError.match(/Line Number\s+(\d+),\s*Column\s+(\d+)/i);
  if (locMatch) {
    line = parseInt(locMatch[1], 10);
    column = parseInt(locMatch[2], 10);
  }

  // Namespace prefix not defined
  const nsMatch = domError.match(/Namespace prefix\s+([^\s]+)\s+(?:for\s+[^\s]+\s+)?on\s+[^\s]+\s+is not defined/i)
    || domError.match(/Namespace prefix\s+([^\s]+)\s+is not defined/i);
  if (nsMatch) {
    const prefix = nsMatch[1].replace(/['"]/g, "");
    return {
      path: pathLabel,
      message: t("syntaxDiagnostics.xml.undefinedNamespace", { prefix }),
      hint: t("syntaxDiagnostics.xml.undefinedNamespaceHint", { prefix }),
      line,
      column,
      endLine: line,
      endColumn: column + prefix.length,
      source: "syntax",
      target,
      severity: "error"
    };
  }

  // Tag mismatch from libxml2
  const mismatchMatch = domError.match(/Opening and ending tag mismatch:\s*([^\s]+)\s+line\s+(\d+)\s+and\s+([^\s]+)/i);
  if (mismatchMatch) {
    const [, expected, openLine, found] = mismatchMatch;
    return {
      path: pathLabel,
      message: t("syntaxDiagnostics.xml.tagMismatch", {
        found,
        expected,
        openLine
      }),
      hint: expected.toLowerCase() === found.toLowerCase()
        ? t("syntaxDiagnostics.xml.caseMismatchHint", { expected, found })
        : t("syntaxDiagnostics.xml.tagMismatchMissingCloseHint", { expected, found }),
      line,
      column,
      endLine: line,
      endColumn: column + found.length + 3,
      source: "syntax",
      target,
      severity: "error"
    };
  }

  // Clean prefix like "error on line 5 at column 3:"
  const cleanedDetail = domError.replace(/^error on line \d+ at column \d+:\s*/i, "").trim();

  return {
    path: pathLabel,
    message: t("syntaxDiagnostics.xml.genericSyntax", { detail: cleanedDetail || domError }),
    line,
    column,
    endLine: line,
    endColumn: column + 1,
    source: "syntax",
    target,
    severity: "error"
  };
}

/**
 * Diagnoses XML well-formedness errors with exact line/column ranges,
 * localized messages, and smart hints (tag-stack mismatch, unclosed tags,
 * unescaped &, missing attribute quotes, duplicate attributes, etc.).
 */
export function diagnoseXmlSyntax(
  text: string,
  domParserError?: string | null,
  target: "document" | "schema" = "document"
): ValidationError[] {
  if (!text || !text.trim()) return [];

  const lineIndex = buildLineIndex(text);
  const len = text.length;
  let i = 0;

  if (len > 0 && text.charCodeAt(0) === 0xfeff) {
    i = 1;
  }

  const stack: Array<{ name: string; line: number; column: number; start: number; end: number }> = [];
  let rootName: string | null = null;
  let rootClosed = false;

  while (i < len) {
    const ch = text[i];

    if (ch !== "<") {
      const textStart = i;
      while (i < len && text[i] !== "<") i++;
      const slice = text.slice(textStart, i);

      if (stack.length === 0) {
        if (slice.trim().length > 0) {
          const nonWsOffset = textStart + (slice.length - slice.trimStart().length);
          return [
            makeXmlError(
              target,
              makeRange(lineIndex, nonWsOffset, Math.min(i, nonWsOffset + slice.trim().length)),
              t("syntaxDiagnostics.xml.textOutsideRoot")
            )
          ];
        }
      } else {
        const entErr = checkEntitiesInSlice(text, textStart, i, lineIndex, target);
        if (entErr) return [entErr];
      }
      continue;
    }

    // ch === '<'
    const tagStart = i;

    // Comment: <!-- ... -->
    if (text.startsWith("<!--", i)) {
      const closeIdx = text.indexOf("-->", i + 4);
      if (closeIdx === -1) {
        const pos = offsetToLineCol(lineIndex, tagStart);
        return [
          makeXmlError(
            target,
            makeRange(lineIndex, tagStart, tagStart + 4),
            t("syntaxDiagnostics.xml.unclosedComment", { line: pos.line, col: pos.column }),
            t("syntaxDiagnostics.xml.unclosedCommentHint")
          )
        ];
      }
      const inner = text.slice(i + 4, closeIdx);
      const dblIdx = inner.indexOf("--");
      if (dblIdx !== -1) {
        return [
          makeXmlError(
            target,
            makeRange(lineIndex, i + 4 + dblIdx, i + 4 + dblIdx + 2),
            t("syntaxDiagnostics.xml.doubleHyphenInComment"),
            t("syntaxDiagnostics.xml.doubleHyphenHint")
          )
        ];
      }
      i = closeIdx + 3;
      continue;
    }

    // CDATA: <![CDATA[ ... ]]>
    if (text.startsWith("<![CDATA[", i)) {
      const closeIdx = text.indexOf("]]>", i + 9);
      if (closeIdx === -1) {
        const pos = offsetToLineCol(lineIndex, tagStart);
        return [
          makeXmlError(
            target,
            makeRange(lineIndex, tagStart, tagStart + 9),
            t("syntaxDiagnostics.xml.unclosedCdata", { line: pos.line, col: pos.column }),
            t("syntaxDiagnostics.xml.unclosedCdataHint")
          )
        ];
      }
      i = closeIdx + 3;
      continue;
    }

    // DOCTYPE: <!DOCTYPE ... > (supports internal subset [...])
    if (text.slice(i, i + 9).toUpperCase() === "<!DOCTYPE") {
      i += 9;
      let bracketDepth = 0;
      let inQuote: string | null = null;
      while (i < len) {
        const c = text[i];
        if (inQuote) {
          if (c === inQuote) inQuote = null;
        } else if (c === '"' || c === "'") {
          inQuote = c;
        } else if (c === "[") {
          bracketDepth++;
        } else if (c === "]") {
          bracketDepth = Math.max(0, bracketDepth - 1);
        } else if (c === ">" && bracketDepth === 0) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Processing instruction / XML declaration: <? ... ?>
    if (text.startsWith("<?", i)) {
      const closeIdx = text.indexOf("?>", i + 2);
      if (closeIdx === -1) {
        const pos = offsetToLineCol(lineIndex, tagStart);
        return [
          makeXmlError(
            target,
            makeRange(lineIndex, tagStart, tagStart + 2),
            t("syntaxDiagnostics.xml.unclosedPi", { line: pos.line, col: pos.column })
          )
        ];
      }
      const piTarget = text.slice(i + 2, closeIdx).trim().split(/\s+/)[0] || "";
      if (piTarget.toLowerCase() === "xml") {
        const startOffset = text.charCodeAt(0) === 0xfeff ? 1 : 0;
        if (tagStart > startOffset) {
          return [
            makeXmlError(
              target,
              makeRange(lineIndex, tagStart, closeIdx + 2),
              t("syntaxDiagnostics.xml.declarationPosition")
            )
          ];
        }
      }
      i = closeIdx + 2;
      continue;
    }

    // Closing tag: </name>
    if (text.startsWith("</", i)) {
      i += 2;
      const nameStart = i;
      while (i < len && !isWs(text[i]) && text[i] !== ">" && text[i] !== "<") i++;
      const closeName = text.slice(nameStart, i);
      while (i < len && isWs(text[i])) i++;

      if (!closeName || !XML_NAME_START.test(closeName[0]) || !Array.from(closeName).every((c) => XML_NAME_CHAR.test(c))) {
        return [
          makeXmlError(
            target,
            makeRange(lineIndex, tagStart, Math.min(len, i + 1)),
            t("syntaxDiagnostics.xml.invalidTagName", { name: closeName || "(leer)" }),
            t("syntaxDiagnostics.xml.invalidTagNameHint")
          )
        ];
      }

      if (i >= len || text[i] !== ">") {
        const pos = offsetToLineCol(lineIndex, tagStart);
        return [
          makeXmlError(
            target,
            makeRange(lineIndex, tagStart, i),
            t("syntaxDiagnostics.xml.unclosedStartTag", { tag: `/${closeName}`, line: pos.line })
          )
        ];
      }
      const tagEnd = i + 1;
      i = tagEnd;

      if (stack.length === 0) {
        return [
          makeXmlError(
            target,
            makeRange(lineIndex, tagStart, tagEnd),
            t("syntaxDiagnostics.xml.unexpectedClosingTag", { found: closeName })
          )
        ];
      }

      const top = stack[stack.length - 1];
      if (top.name !== closeName) {
        const isCaseMismatch = top.name.toLowerCase() === closeName.toLowerCase();
        const matchesAncestor = stack.some((s) => s.name === closeName);
        let hint: string | undefined;
        if (isCaseMismatch) {
          hint = t("syntaxDiagnostics.xml.caseMismatchHint", { expected: top.name, found: closeName });
        } else if (matchesAncestor) {
          hint = t("syntaxDiagnostics.xml.tagMismatchMissingCloseHint", { expected: top.name, found: closeName });
        }
        return [
          makeXmlError(
            target,
            makeRange(lineIndex, tagStart, tagEnd),
            t("syntaxDiagnostics.xml.tagMismatch", {
              found: closeName,
              expected: top.name,
              openLine: top.line
            }),
            hint
          )
        ];
      }

      stack.pop();
      if (stack.length === 0) {
        rootClosed = true;
      }
      continue;
    }

    // Start tag: <name ... > or <name ... />
    i++; // skip '<'
    const nameStart = i;
    while (i < len && !isWs(text[i]) && text[i] !== ">" && text[i] !== "/" && text[i] !== "<") {
      i++;
    }
    const tagName = text.slice(nameStart, i);
    if (!tagName || !XML_NAME_START.test(tagName[0]) || !Array.from(tagName).every((c) => XML_NAME_CHAR.test(c))) {
      return [
        makeXmlError(
          target,
          makeRange(lineIndex, tagStart, Math.max(tagStart + 1, i)),
          t("syntaxDiagnostics.xml.invalidTagName", { name: tagName || text.slice(tagStart, Math.min(len, tagStart + 8)) }),
          t("syntaxDiagnostics.xml.invalidTagNameHint")
        )
      ];
    }

    if (rootClosed) {
      return [
        makeXmlError(
          target,
          makeRange(lineIndex, tagStart, i),
          t("syntaxDiagnostics.xml.multipleRoots", { second: tagName, first: rootName || "" }),
          t("syntaxDiagnostics.xml.multipleRootsHint")
        )
      ];
    }

    if (!rootName) {
      rootName = tagName;
    }

    const seenAttrs = new Map<string, number>();
    let selfClosing = false;
    let tagClosed = false;

    while (i < len) {
      while (i < len && isWs(text[i])) i++;
      if (i >= len) break;

      if (text[i] === ">") {
        i++;
        tagClosed = true;
        break;
      }
      if (text[i] === "/" && i + 1 < len && text[i + 1] === ">") {
        selfClosing = true;
        i += 2;
        tagClosed = true;
        break;
      }
      if (text[i] === "<") {
        const pos = offsetToLineCol(lineIndex, tagStart);
        return [
          makeXmlError(
            target,
            makeRange(lineIndex, tagStart, Math.min(i, nameStart + tagName.length)),
            t("syntaxDiagnostics.xml.unclosedStartTag", { tag: tagName, line: pos.line })
          )
        ];
      }

      // Parse attribute name
      const attrStart = i;
      while (
        i < len &&
        !isWs(text[i]) &&
        text[i] !== "=" &&
        text[i] !== ">" &&
        text[i] !== "/" &&
        text[i] !== "<"
      ) {
        i++;
      }
      const attrName = text.slice(attrStart, i);
      if (!attrName || !XML_NAME_START.test(attrName[0]) || !Array.from(attrName).every((c) => XML_NAME_CHAR.test(c))) {
        return [
          makeXmlError(
            target,
            makeRange(lineIndex, attrStart, Math.max(attrStart + 1, i)),
            t("syntaxDiagnostics.xml.invalidAttrName", { name: attrName || text[attrStart] || "", tag: tagName })
          )
        ];
      }

      const attrPos = offsetToLineCol(lineIndex, attrStart);
      if (seenAttrs.has(attrName)) {
        return [
          makeXmlError(
            target,
            makeRange(lineIndex, attrStart, i),
            t("syntaxDiagnostics.xml.duplicateAttr", {
              attr: attrName,
              tag: tagName,
              firstLine: seenAttrs.get(attrName)!
            })
          )
        ];
      }
      seenAttrs.set(attrName, attrPos.line);

      while (i < len && isWs(text[i])) i++;
      if (i >= len || text[i] !== "=") {
        return [
          makeXmlError(
            target,
            makeRange(lineIndex, attrStart, attrStart + attrName.length),
            t("syntaxDiagnostics.xml.missingAttrEquals", { attr: attrName, tag: tagName }),
            t("syntaxDiagnostics.xml.missingAttrEqualsHint", { attr: attrName })
          )
        ];
      }
      i++; // skip '='

      while (i < len && isWs(text[i])) i++;
      if (i >= len || (text[i] !== '"' && text[i] !== "'")) {
        const valStart = i;
        while (i < len && !isWs(text[i]) && text[i] !== ">" && text[i] !== "/") i++;
        return [
          makeXmlError(
            target,
            makeRange(lineIndex, valStart, Math.max(valStart + 1, i)),
            t("syntaxDiagnostics.xml.missingAttrQuotes", { attr: attrName, tag: tagName }),
            t("syntaxDiagnostics.xml.missingAttrQuotesHint", { attr: attrName })
          )
        ];
      }

      const quote = text[i];
      const quoteStart = i;
      i++;
      const valContentStart = i;
      let quoteClosed = false;
      while (i < len) {
        if (text[i] === quote) {
          quoteClosed = true;
          break;
        }
        if (text[i] === "<") {
          return [
            makeXmlError(
              target,
              makeRange(lineIndex, i, i + 1),
              t("syntaxDiagnostics.xml.unescapedLtInAttr"),
              t("syntaxDiagnostics.xml.unescapedLtInAttrHint")
            )
          ];
        }
        i++;
      }

      if (!quoteClosed) {
        const qPos = offsetToLineCol(lineIndex, quoteStart);
        return [
          makeXmlError(
            target,
            makeRange(lineIndex, quoteStart, Math.min(len, quoteStart + 12)),
            t("syntaxDiagnostics.xml.unclosedAttrQuote", {
              attr: attrName,
              quote,
              line: qPos.line
            })
          )
        ];
      }

      const entErr = checkEntitiesInSlice(text, valContentStart, i, lineIndex, target);
      if (entErr) return [entErr];
      i++; // skip closing quote
    }

    if (!tagClosed) {
      const pos = offsetToLineCol(lineIndex, tagStart);
      return [
        makeXmlError(
          target,
          makeRange(lineIndex, tagStart, Math.min(len, nameStart + tagName.length)),
          t("syntaxDiagnostics.xml.unclosedStartTag", { tag: tagName, line: pos.line })
        )
      ];
    }

    if (selfClosing) {
      if (stack.length === 0) {
        rootClosed = true;
      }
    } else {
      const pos = offsetToLineCol(lineIndex, tagStart);
      stack.push({
        name: tagName,
        line: pos.line,
        column: pos.column,
        start: tagStart,
        end: nameStart + tagName.length
      });
    }
  }

  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1];
    return [
      makeXmlError(
        target,
        makeRange(lineIndex, unclosed.start, unclosed.end),
        t("syntaxDiagnostics.xml.unclosedTag", {
          tag: unclosed.name,
          line: unclosed.line,
          col: unclosed.column
        }),
        t("syntaxDiagnostics.xml.unclosedTagHint", { tag: unclosed.name })
      )
    ];
  }

  if (!rootName) {
    return [
      makeXmlError(
        target,
        { line: 1, column: 1, endLine: 1, endColumn: 2 },
        t("syntaxDiagnostics.xml.missingRoot")
      )
    ];
  }

  if (domParserError) {
    return [translateDomParserXmlFallback(domParserError, target)];
  }

  return [];
}

// ============================================================================
// XML Path -> Editor Source Range Locator (for Rust XSD/DTD/RNG/Schematron Errors)
// ============================================================================

/**
 * Best-effort locator converting an XPath-like error path (e.g. "/Root/Items/Item[2]/Price"
 * or "/Root/Item/@id") into a 1-based editor TextRange.
 */
export function locateXmlPathRange(xmlText: string, xmlPath: string): TextRange | null {
  if (!xmlText || !xmlPath || !xmlPath.startsWith("/")) return null;

  const rawSegments = xmlPath.split("/").filter(Boolean);
  if (rawSegments.length === 0) return null;

  let targetAttr: string | null = null;
  if (rawSegments[rawSegments.length - 1].startsWith("@")) {
    targetAttr = rawSegments.pop()!.slice(1);
  }

  const steps = rawSegments.map((seg) => {
    const m = seg.match(/^([^\[]+)(?:\[(\d+)\])?$/);
    return {
      name: m ? m[1] : seg,
      index: m && m[2] ? parseInt(m[2], 10) : 1 // 1-based XPath index
    };
  });

  if (steps.length === 0) return null;

  const lineIndex = buildLineIndex(xmlText);
  const len = xmlText.length;
  let i = xmlText.charCodeAt(0) === 0xfeff ? 1 : 0;

  interface Frame {
    name: string;
    matchedDepth: number;
    childCounts: Map<string, number>;
  }

  const stack: Frame[] = [];
  const rootCounts = new Map<string, number>();

  while (i < len) {
    const lt = xmlText.indexOf("<", i);
    if (lt === -1) break;
    i = lt;

    if (xmlText.startsWith("<!--", i)) {
      const end = xmlText.indexOf("-->", i + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    if (xmlText.startsWith("<![CDATA[", i)) {
      const end = xmlText.indexOf("]]>", i + 9);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    if (xmlText.startsWith("<?", i)) {
      const end = xmlText.indexOf("?>", i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    if (xmlText.slice(i, i + 9).toUpperCase() === "<!DOCTYPE") {
      const end = xmlText.indexOf(">", i + 9);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (xmlText.startsWith("</", i)) {
      const end = xmlText.indexOf(">", i + 2);
      if (end === -1) break;
      stack.pop();
      i = end + 1;
      continue;
    }

    // Start tag
    const tagStart = i;
    i++;
    const nameStart = i;
    while (i < len && !isWs(xmlText[i]) && xmlText[i] !== ">" && xmlText[i] !== "/") i++;
    const tagName = xmlText.slice(nameStart, i);

    // Find end of start tag respecting quotes
    let inQuote: string | null = null;
    let tagEnd = i;
    while (tagEnd < len) {
      const c = xmlText[tagEnd];
      if (inQuote) {
        if (c === inQuote) inQuote = null;
      } else if (c === '"' || c === "'") {
        inQuote = c;
      } else if (c === ">") {
        break;
      }
      tagEnd++;
    }
    if (tagEnd >= len) break;

    const selfClosing = tagEnd > 0 && xmlText[tagEnd - 1] === "/";
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    const siblingMap = parent ? parent.childCounts : rootCounts;
    const count = (siblingMap.get(tagName) || 0) + 1;
    siblingMap.set(tagName, count);

    const parentMatchedDepth = parent ? parent.matchedDepth : 0;
    let matchedDepth = -1;
    if (parentMatchedDepth >= 0 && parentMatchedDepth < steps.length) {
      const expected = steps[parentMatchedDepth];
      const nameMatches =
        expected.name === tagName ||
        tagName.endsWith(`:${expected.name}`) ||
        expected.name.endsWith(`:${tagName}`);
      if (nameMatches && count === expected.index) {
        matchedDepth = parentMatchedDepth + 1;
      }
    }

    if (matchedDepth === steps.length) {
      if (targetAttr) {
        const tagSlice = xmlText.slice(tagStart, tagEnd + 1);
        const attrRegex = new RegExp(`\\b${targetAttr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=\\s*(?:"[^"]*"|'[^']*')`);
        const attrMatch = attrRegex.exec(tagSlice);
        if (attrMatch) {
          return makeRange(lineIndex, tagStart + attrMatch.index, tagStart + attrMatch.index + attrMatch[0].length);
        }
      }
      return makeRange(lineIndex, tagStart, tagEnd + 1);
    }

    if (!selfClosing) {
      stack.push({
        name: tagName,
        matchedDepth,
        childCounts: new Map()
      });
    }

    i = tagEnd + 1;
  }

  return null;
}
