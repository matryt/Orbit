/**
 * Finds user-facing text written directly in the code instead of the locale files.
 * Test-only helper (node:test, no i18next).
 */
import ts from 'typescript';

export interface HardcodedText {
  line: number;
  text: string;
  reason: 'french' | 'jsx-text' | 'attribute' | 'message';
}

/** Attributes whose value is shown or read to the user. */
const TEXT_ATTRIBUTES = new Set(['title', 'placeholder', 'aria-label', 'aria-description', 'alt', 'label']);
/** Properties whose value is shown to the user (native dialogs, state displayed as is). */
const TEXT_PROPERTIES = new Set(['title', 'okLabel', 'cancelLabel', 'connectionError', 'remoteNavigationError']);

const FRENCH_LETTERS = /[àâçéèêëîïôùûüÿœæ«»]/i;
const FRENCH_WORDS =
  /(?<![\p{L}\d_./-])(?:impossible de|erreur|aucune?|introuvable|invalide|échec|veuillez|les|des|est|une|pour|dans|avec|cette|votre|fichier|dossier|connexion|supprimer|annuler|fermer)(?![\p{L}\d_./-])|(?<![\p{L}\d])[ldnjs]['’]\p{L}{2}/iu;

export function looksFrench(text: string): boolean {
  return FRENCH_LETTERS.test(text) || FRENCH_WORDS.test(text);
}

const hasWord = (text: string) => /\p{L}{2}/u.test(text);

function literalText(node: ts.Node): string | null {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join('…');
  }
  return null;
}

/** Literals an expression can evaluate to: `a ? 'x' : 'y'`, `a && 'x'`, `a ?? 'x'`, `(…)`. */
function resultLiterals(node: ts.Expression): ts.Expression[] {
  if (ts.isParenthesizedExpression(node)) return resultLiterals(node.expression);
  if (ts.isConditionalExpression(node)) {
    return [...resultLiterals(node.whenTrue), ...resultLiterals(node.whenFalse)];
  }
  if (ts.isBinaryExpression(node)) {
    const operator = node.operatorToken.kind;
    if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return resultLiterals(node.right);
    if (
      operator === ts.SyntaxKind.BarBarToken ||
      operator === ts.SyntaxKind.QuestionQuestionToken ||
      operator === ts.SyntaxKind.PlusToken
    ) {
      return [...resultLiterals(node.left), ...resultLiterals(node.right)];
    }
    return [];
  }
  return literalText(node) === null ? [] : [node];
}

/**
 * `allowed` holds the exact texts that are the same in every language (names, examples).
 * French text is reported anywhere outside comments; text in any language is reported where it
 * is certainly displayed: JSX text, text attributes, dialog labels, error messages and `alert` / `confirm`.
 */
export function findHardcodedText(
  fileName: string,
  source: string,
  allowed: ReadonlySet<string> = new Set()
): HardcodedText[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found = new Map<number, HardcodedText>();

  const report = (node: ts.Node, raw: string, reason: HardcodedText['reason']) => {
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!hasWord(text) || allowed.has(text)) return;
    const start = node.getStart(file);
    if (!found.has(start)) {
      found.set(start, { line: file.getLineAndCharacterOfPosition(start).line + 1, text, reason });
    }
  };
  const reportResults = (expression: ts.Expression, reason: HardcodedText['reason']) => {
    for (const node of resultLiterals(expression)) report(node, literalText(node) ?? '', reason);
  };

  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) report(node, node.text, 'jsx-text');
    if (ts.isJsxExpression(node) && node.expression && !ts.isJsxAttribute(node.parent)) {
      reportResults(node.expression, 'jsx-text');
    }
    if (ts.isJsxAttribute(node) && TEXT_ATTRIBUTES.has(node.name.getText(file)) && node.initializer) {
      const value = ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer;
      if (value) reportResults(value as ts.Expression, 'attribute');
    }
    if (ts.isPropertyAssignment(node) && TEXT_PROPERTIES.has(node.name.getText(file))) {
      reportResults(node.initializer, 'message');
    }
    if (ts.isCallExpression(node) && /^(?:window\.)?(?:alert|confirm)$/.test(node.expression.getText(file))) {
      if (node.arguments[0]) reportResults(node.arguments[0], 'message');
    }
    // Fallback of `errorMessage` and content of `Error`: both end up in error banners.
    if (ts.isCallExpression(node) && node.expression.getText(file) === 'errorMessage' && node.arguments[1]) {
      reportResults(node.arguments[1], 'message');
    }
    if (ts.isNewExpression(node) && node.expression.getText(file) === 'Error' && node.arguments?.[0]) {
      reportResults(node.arguments[0], 'message');
    }
    const text = literalText(node);
    if (text !== null && looksFrench(text)) report(node, text, 'french');
    ts.forEachChild(node, visit);
  };
  visit(file);
  return [...found.values()];
}

/** String literals of the production part of a Rust source (no comments, no `mod tests`). */
export function rustStringLiterals(source: string): { line: number; text: string }[] {
  const testsAt = source.search(/#\[cfg\(test\)\]\s*mod \w+ \{/);
  const production = testsAt < 0 ? source : source.slice(0, testsAt);
  const token =
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.[^']*|[^'\\])'|\br(#*)"([\s\S]*?)"\1|"((?:[^"\\]|\\[\s\S])*)"/g;
  return [...production.matchAll(token)].flatMap((match) => {
    const text = match[2] ?? match[3];
    if (text === undefined) return [];
    return [{ line: production.slice(0, match.index).split('\n').length, text }];
  });
}
