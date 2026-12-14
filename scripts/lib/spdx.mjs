// Minimal SPDX license-expression evaluator for the license policy.
// Supports identifiers, `+`, `WITH <exception>`, `AND`, `OR`, and parentheses.

/** @typedef {{ type: "id", id: string } | { type: "and" | "or", left: Node, right: Node }} Node */

/**
 * Split an SPDX expression into tokens.
 * @param {string} expression
 * @returns {string[]}
 */
function tokenize(expression) {
  return expression.replace(/\(/g, " ( ").replace(/\)/g, " ) ").trim().split(/\s+/).filter(Boolean);
}

/**
 * Parse an SPDX expression. `AND` binds tighter than `OR`, as in the SPDX spec.
 * @param {string} expression
 * @returns {Node}
 */
export function parseSpdx(expression) {
  const tokens = tokenize(expression);
  let position = 0;
  const peek = () => tokens[position];
  const next = () => tokens[position++];

  /** @returns {Node} */
  function parseOr() {
    let left = parseAnd();
    while (peek()?.toUpperCase() === "OR") {
      next();
      left = { type: "or", left, right: parseAnd() };
    }
    return left;
  }

  /** @returns {Node} */
  function parseAnd() {
    let left = parseAtom();
    while (peek()?.toUpperCase() === "AND") {
      next();
      left = { type: "and", left, right: parseAtom() };
    }
    return left;
  }

  /** @returns {Node} */
  function parseAtom() {
    const token = next();
    if (token === undefined) throw new Error(`Unexpected end of license expression: "${expression}"`);
    if (token === "(") {
      const inner = parseOr();
      if (next() !== ")") throw new Error(`Missing ")" in license expression: "${expression}"`);
      return inner;
    }
    if (token === ")" || ["AND", "OR", "WITH"].includes(token.toUpperCase())) {
      throw new Error(`Unexpected "${token}" in license expression: "${expression}"`);
    }
    let id = token;
    if (peek()?.toUpperCase() === "WITH") {
      next();
      const exception = next();
      if (exception === undefined) throw new Error(`Missing exception after WITH: "${expression}"`);
      id = `${token} WITH ${exception}`;
    }
    return { type: "id", id };
  }

  const tree = parseOr();
  if (position !== tokens.length) {
    throw new Error(`Unexpected "${tokens[position]}" in license expression: "${expression}"`);
  }
  return tree;
}

/**
 * Evaluate a license expression against a predicate on single identifiers.
 * `OR` passes if either side passes. `AND` passes only if both do.
 * @param {string} expression
 * @param {(id: string) => boolean} isAllowed
 * @returns {boolean}
 */
export function satisfies(expression, isAllowed) {
  /** @param {Node} node @returns {boolean} */
  const evaluate = (node) => {
    if (node.type === "id") return isAllowed(node.id);
    if (node.type === "and") return evaluate(node.left) && evaluate(node.right);
    return evaluate(node.left) || evaluate(node.right);
  };
  return evaluate(parseSpdx(expression));
}
