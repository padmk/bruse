// Rewrites top-level declarations of a code cell into assignments, so that names declared with
// const/let/var/function/class persist as globals of the REPL context and can be redeclared in later
// cells. Nested scopes are left alone. A small scanner skips strings, template literals, comments and
// regular expressions to find statements at bracket depth 0.

// A line break does not end a statement after these tokens, or before these tokens.
const CONTINUES_AFTER = new Set(["=", ",", "?", ":", "+", "-", "*", "/", "%", "&", "|", "^", "!", "~", "<", ">", ".", "(", "[", "{", "=>", "new", "typeof", "instanceof", "in", "of", "await", "yield", "delete", "void"]);
const CONTINUES_BEFORE = new Set([".", "?", ":", ",", ")", "]", "}", "=", "+", "-", "*", "/", "%", "&", "|", "^", "<", ">", "(", "[", "`", "=>", "in", "of", "instanceof"]);
const CONDITION_KEYWORDS = new Set(["if", "while", "for", "with"]);
const KEYWORDS_BEFORE_REGEX = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
const IDENT = /[A-Za-z0-9_$\u0080-\u2027\u202a-\uffff]/;
// JavaScript's line terminators: each ends a line for automatic semicolon insertion, also inside a block comment.
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;
// After these keywords a line break continues to the declared name, unless the word is a property name.
const DECLARES_NAME = new Set(["function", "class"]);

// Returns [{ start, end, kind, depth, statementStart }] tokens that matter for hoisting.
function scan(code) {
  const tokens = [];
  const brackets = []; // stack of "(", "[", "{", "${"
  let i = 0;
  let lastSignificant = ""; // last token text (")" for one that ends an operand), for regex detection and statement starts
  let newlineSinceLast = true;
  let statementStart = true;

  const push = (start, end, kind, extra) => {
    const text = code.slice(start, end);
    const previous = tokens[tokens.length - 1];
    // A keyword after a "." (not one of a spread's three) is a property name like any other.
    const property = kind === "word" && previous?.text === "." && tokens[tokens.length - 2]?.text !== ".";
    // A line break at depth 0 ends the statement unless the surrounding tokens continue it. A prefix
    // ++ or -- continues onto its operand; a postfix one ends the expression.
    const continuesAfter = !!previous && !previous.property && (CONTINUES_AFTER.has(previous.text) || DECLARES_NAME.has(previous.text));
    // "!" followed by "=" is the start of != or !==, which continue the expression before them. Template
    // text after a substitution starts with "}" and always continues the literal.
    const continuesBefore = CONTINUES_BEFORE.has(kind === "template" ? text[0] : text) || (text === "!" && code[end] === "=");
    const lineBoundary =
      newlineSinceLast && brackets.length === 0 && !!previous && !continuesAfter && !previous.prefix && !continuesBefore;
    tokens.push({ start, end, kind, text, depth: brackets.length, lineBoundary, newlineBefore: newlineSinceLast, statementStart: statementStart || lineBoundary || !previous, property, ...extra });
    lastSignificant = property ? ")" : text;
    newlineSinceLast = false;
    statementStart = false;
  };

  while (i < code.length) {
    const c = code[i];
    if (LINE_TERMINATOR.test(c)) {
      newlineSinceLast = true;
      i++;
    } else if (/\s/.test(c)) {
      i++;
    } else if (c === "/" && code[i + 1] === "/") {
      while (i < code.length && !LINE_TERMINATOR.test(code[i])) i++;
    } else if (c === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      const after = end < 0 ? code.length : end + 2;
      // A comment that spans lines counts as a line break between the tokens around it.
      if (LINE_TERMINATOR.test(code.slice(i, after))) newlineSinceLast = true;
      i = after;
    } else if (c === "'" || c === '"') {
      const start = i++;
      while (i < code.length && code[i] !== c) i += code[i] === "\\" ? 2 : 1;
      push(start, ++i, "string");
    } else if (c === "`" || (c === "}" && brackets[brackets.length - 1] === "${")) {
      // Template literal text, from a backtick or from the end of a ${ } substitution.
      const start = i;
      if (c === "}") brackets.pop();
      i++;
      while (i < code.length && code[i] !== "`" && !(code[i] === "$" && code[i + 1] === "{")) i += code[i] === "\\" ? 2 : 1;
      const opensSubstitution = code[i] === "$";
      i += opensSubstitution ? 2 : 1;
      // The token belongs to the depth it starts at; its substitution opens a deeper one.
      push(start, i, "template");
      if (opensSubstitution) brackets.push("${");
    } else if (c === "/" && (!lastSignificant || /[(,=:[!&|?{};+\-*%<>~^]$/.test(lastSignificant) || KEYWORDS_BEFORE_REGEX.has(lastSignificant))) {
      const start = i++;
      let inClass = false;
      while (i < code.length && (code[i] !== "/" || inClass)) {
        if (code[i] === "\\") i++;
        else if (code[i] === "[") inClass = true;
        else if (code[i] === "]") inClass = false;
        i++;
      }
      i++;
      while (i < code.length && /[a-z]/i.test(code[i])) i++;
      push(start, i, "regex");
    } else if (IDENT.test(c)) {
      const start = i;
      while (i < code.length && IDENT.test(code[i])) i++;
      push(start, i, "word");
    } else if ("([{".includes(c)) {
      // A parenthesis after if/while/for/with holds a condition; a "/" right after it starts a regex.
      const opener = c === "(" && CONDITION_KEYWORDS.has(lastSignificant) ? "(condition" : c;
      push(i, i + 1, "open");
      brackets.push(opener);
      i++;
      if (c === "{") statementStart = true;
    } else if (")]}".includes(c)) {
      const opener = brackets.pop();
      push(i, i + 1, "close");
      if (opener === "(condition") lastSignificant = ";";
      i++;
      if (c === "}") statementStart = true;
    } else if (c === ";") {
      push(i, i + 1, "punct");
      i++;
      statementStart = true;
    } else if ((c === "+" || c === "-") && code[i + 1] === c) {
      // ++ and -- are one token. After an operand on the same line (a name other than a keyword such as
      // typeof or await, a property name even if it is a keyword, a literal, a closing bracket) they are
      // postfix, and a line break after them ends the statement.
      const previous = tokens[tokens.length - 1];
      const postfix =
        !newlineSinceLast &&
        !!previous &&
        ((previous.kind === "word" && (previous.property || !KEYWORDS_BEFORE_REGEX.has(previous.text))) || previous.kind === "string" || previous.kind === "template" || previous.kind === "regex" || previous.text === ")" || previous.text === "]");
      push(i, i + 2, "punct", { prefix: !postfix });
      if (postfix) lastSignificant = ")";
      i += 2;
    } else {
      push(i, i + 1, "punct");
      i++;
    }
  }
  return tokens;
}

export function hoistTopLevelDeclarations(code) {
  const tokens = scan(code);
  const edits = []; // { at, remove, insert }
  // Cells run in sloppy mode so that rewritten names become globals; a leading directive would undo that.
  const [first, second] = tokens;
  if (/^(["'])use strict\1$/.test(first?.text) && (!second || second.text === ";" || second.lineBoundary)) edits.push({ at: first.start, remove: first.text.length, insert: "" });
  const exportedFunctions = [];
  // A declaration turned into an assignment expression needs a ";" after its body.
  const terminate = (from) => {
    let d = from;
    while (d < tokens.length && !(tokens[d].text === "{" && tokens[d].depth === 0)) d++;
    while (d < tokens.length && !(tokens[d].text === "}" && tokens[d].depth === 0)) d++;
    if (d < tokens.length) edits.push({ at: tokens[d].end, remove: 0, insert: ";" });
  };
  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t];
    if (token.depth !== 0 || !token.statementStart || token.kind !== "word") continue;
    const next = tokens[t + 1];
    if (!next) continue;

    if (["const", "let", "var"].includes(token.text) && (next.kind === "word" || next.text === "{" || next.text === "[")) {
      if (next.kind === "word" && next.text === "of") continue;
      // Remove the keyword (and the whitespace after it).
      edits.push({ at: token.start, remove: next.start - token.start, insert: "" });
      // Find the end of this declaration: ; or a newline at depth 0 that ends the statement.
      // A name without an initializer can be followed only by "=" or ",", so a line break after it ends
      // the declaration even before a token such as "(" or "[" that would continue an expression.
      const isDeclaratorName = (d) => tokens[d].kind === "word" && tokens[d].depth === 0 && (d === t + 1 || tokens[d - 1].text === ",");
      const endsAfterName = (d) => isDeclaratorName(d) && tokens[d + 1].newlineBefore && tokens[d + 1].text !== "=" && tokens[d + 1].text !== ",";
      let end = t + 1;
      while (end + 1 < tokens.length && !(tokens[end + 1].depth === 0 && (tokens[end + 1].text === ";" || tokens[end + 1].lineBoundary || endsAfterName(end)))) end++;
      // The next statement would otherwise continue the rewritten expression (a call or an index). Pushed
      // first, so that it lands after the ")" and " = undefined" inserted at the same place.
      if (end + 1 < tokens.length && endsAfterName(end)) edits.push({ at: tokens[end].end, remove: 0, insert: ";" });
      if (next.text === "{" || next.text === "[") {
        // A declaration that starts with a destructuring pattern must be parenthesized to parse as an
        // expression; the declarators after it are then parts of one comma expression. After a line
        // break that ended the previous statement without ";", the parenthesis would continue it as a
        // call, so a ";" ends that statement first.
        edits.push({ at: next.start, remove: 0, insert: token.lineBoundary ? ";(" : "(" });
        edits.push({ at: tokens[end].end, remove: 0, insert: ")" });
      }
      // Declarators without an initializer become explicit undefined assignments.
      for (let d = t + 1; d <= end; d++) {
        const following = tokens[d + 1];
        if (isDeclaratorName(d) && (!following || following.text === "," || following.text === ";" || d === end)) {
          edits.push({ at: tokens[d].end, remove: 0, insert: " = undefined" });
        }
      }
    } else if (token.text === "function" || (token.text === "async" && next.text === "function")) {
      // Function declarations stay declarations (they are hoisted within the cell); the cell starts by
      // publishing them as globals.
      const fnToken = token.text === "async" ? next : token;
      let nameIndex = tokens.indexOf(fnToken) + 1;
      if (tokens[nameIndex]?.text === "*") nameIndex++;
      const name = tokens[nameIndex];
      if (name?.kind === "word") exportedFunctions.push(name.text);
    } else if (token.text === "class" && next.kind === "word" && next.text !== "extends") {
      edits.push({ at: token.start, remove: 0, insert: `${next.text} = ` });
      terminate(t + 1);
    }
  }
  let result = code;
  for (const edit of edits.sort((a, b) => b.at - a.at)) {
    result = result.slice(0, edit.at) + edit.insert + result.slice(edit.at + edit.remove);
  }
  const prologue = exportedFunctions.map((name) => `globalThis.${name} = ${name};`).join(" ");
  return prologue ? `${prologue}\n${result}` : result;
}
