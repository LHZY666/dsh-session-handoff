import assert from 'node:assert/strict'

// Keep the existing regression assertions readable without a test framework
// dependency. Every matcher delegates to Node's strict assertion semantics.
export function expect(actual) {
  function matchers(negated) {
    const equal = negated ? assert.notStrictEqual : assert.strictEqual
    return {
      get not() { return matchers(!negated) },
      toBe(expected) { equal(actual, expected) },
      toEqual(expected) {
        const compare = negated ? assert.notDeepStrictEqual : assert.deepStrictEqual
        compare(actual, expected)
      },
      toBeNull() { equal(actual, null) },
      toBeUndefined() { equal(actual, undefined) },
      toHaveLength(expected) { equal(actual.length, expected) },
      toContain(expected) {
        assert.strictEqual(actual.includes(expected), !negated,
          `Expected ${String(actual)} ${negated ? 'not ' : ''}to contain ${String(expected)}`)
      },
      toMatch(expected) {
        const compare = negated ? assert.doesNotMatch : assert.match
        compare(actual, expected)
      },
      toBeLessThanOrEqual(expected) {
        assert.strictEqual(actual <= expected, !negated, `Expected ${actual} ${negated ? 'not ' : ''}<= ${expected}`)
      },
      toBeGreaterThan(expected) {
        assert.strictEqual(actual > expected, !negated, `Expected ${actual} ${negated ? 'not ' : ''}> ${expected}`)
      },
    }
  }
  return matchers(false)
}
