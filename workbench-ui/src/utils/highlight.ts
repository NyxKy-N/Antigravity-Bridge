export type TokenKind = "plain" | "comment" | "string" | "keyword" | "number";

export interface SyntaxToken {
  type: TokenKind;
  text: string;
}

const KEYWORDS = new Set([
  "import", "export", "from", "const", "let", "var", "function", "async", "await",
  "return", "if", "else", "for", "while", "switch", "case", "break", "continue",
  "try", "catch", "finally", "throw", "new", "class", "interface", "type", "enum",
  "private", "public", "protected", "readonly", "static", "void", "true", "false",
  "null", "undefined", "def", "using", "namespace", "extends", "implements"
]);

/**
 * Single-pass tokenizer returning typed spans for safe React rendering without innerHTML.
 */
export function tokenizeLine(raw: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const push = (type: TokenKind, text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.type === type) {
      prev.text += text;
    } else {
      tokens.push({ type, text });
    }
  };

  let i = 0;
  const len = raw.length;
  while (i < len) {
    const ch = raw[i];
    const next = i + 1 < len ? raw[i + 1] : "";

    // Line comments (//, --, or # at start/after whitespace)
    if (
      (ch === "/" && next === "/") ||
      (ch === "-" && next === "-") ||
      (ch === "#" && (i === 0 || /\s/.test(raw[i - 1])))
    ) {
      push("comment", raw.slice(i));
      break;
    }

    // Strings ("...", '...', `...`)
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (raw[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (raw[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      push("string", raw.slice(i, j));
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(raw[i - 1]))) {
      let j = i + 1;
      while (j < len && /[0-9._]/.test(raw[j])) {
        j++;
      }
      push("number", raw.slice(i, j));
      i = j;
      continue;
    }

    // Identifiers / keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(raw[j])) {
        j++;
      }
      const word = raw.slice(i, j);
      push(KEYWORDS.has(word) ? "keyword" : "plain", word);
      i = j;
      continue;
    }

    push("plain", ch);
    i++;
  }

  return tokens.length > 0 ? tokens : [{ type: "plain", text: "" }];
}
