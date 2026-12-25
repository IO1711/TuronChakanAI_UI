// Only numeric literals, arithmetic and explicit rounding. Never evaluate JS or Markdown.
export function calculate(expression) {
  if (typeof expression !== 'string' || !expression.length || expression.length > 320) throw new Error('Invalid expression length');
  const tokens = expression.match(/\d+(?:\.\d+)?|round|ceil|floor|[^\s]/g) ?? [];
  let i = 0;
  function expect(token) {
    if (tokens[i++] !== token) throw new Error('Expected ' + token);
  }
  function atom() {
    const token = tokens[i++];
    if (token === '(') {
      const value = sum();
      expect(')');
      return value;
    }
    if (['round', 'ceil', 'floor'].includes(token)) {
      expect('(');
      const value = sum();
      expect(')');
      return Math[token](value);
    }
    if (!/^\d/.test(token)) throw new Error('Expected a number');
    return Number(token);
  }
  function power() {
    if (tokens[i] === '-' || tokens[i] === '+') return (tokens[i++] === '-' ? -1 : 1) * power();
    const base = atom();
    if (tokens[i] !== '^') return base;
    i++;
    const exponent = power();
    if (Math.abs(exponent) > 10000) throw new Error('Exponent too large');
    return finite(base ** exponent);
  }
  function finite(n) {
    if (!Number.isFinite(n)) throw new Error('Undefined result');
    return n;
  }
  function product() {
    let value = power();
    while (tokens[i] === '*' || tokens[i] === '/') value = finite(tokens[i++] === '*' ? value * power() : value / power());
    return value;
  }
  function sum() {
    let value = product();
    while (tokens[i] === '+' || tokens[i] === '-') value = finite(tokens[i++] === '+' ? value + product() : value - product());
    return value;
  }
  const result = finite(sum());
  if (i !== tokens.length) throw new Error('Unexpected input');
  return Number(result.toPrecision(15));
}
