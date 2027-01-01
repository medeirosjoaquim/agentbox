// Property tests for the address parser (#605, part of #580, epic #579): deterministic generated inputs that never
// throw and round-trip canonical forms. These tests run against hub/address.ts once it lands on dev; until then, this
// is the test-first specification the implementer merges.
import assert from 'node:assert/strict';
import { parseAddress, identifier } from '../hub/address.ts';
import { test, finishFile } from './hub-helpers.ts';

/**
 * A deterministic pseudo-random generator for reproducible test cases.
 * Same seed always produces the same sequence.
 */
function makeRng(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) & 0xffffffff;
    return (state >>> 0) / 0xffffffff;
  };
}

/**
 * Generate deterministic test addresses across all kinds, including edge cases.
 */
function generateTestAddresses(seed: number): string[] {
  const rng = makeRng(seed);
  const addresses: string[] = [];
  
  // Valid member: addresses with various id formats
  const memberNames = [
    'coder', 'reviewer', 'planner', 'human',
    'odd-id-123', 'unicode-test-émojis-🚀', 'dash-case', 'MixedCase',
    'with spaces', 'trailing space ', ' leading space',
    'multi--dash', 'special.chars', 'under_score',
    '123', '0', '999999'
  ];
  for (const name of memberNames) {
    addresses.push(`member:${name}`);
    addresses.push(name); // bare name is member
  }
  
  // Valid team: addresses with id and name formats
  const teamKeys = [
    '1', '2', '42', '999',
    'Backend Guild', 'backend-guild', 'BACKEND-GUILD',
    'odd   spaces', 'dash-case-team', 'Mixed Case Team',
    'unicode-team-ñ', 'special.chars-team'
  ];
  for (const key of teamKeys) {
    addresses.push(`team:${key}`);
  }
  
  // Valid channel: addresses with various name formats
  const channelNames = [
    'findings', 'Findings', 'FINDINGS',
    'odd channel', 'dash-case-channel', 'Mixed Case Channel',
    'unicode-channel-ñ', 'special.chars-channel'
  ];
  for (const name of channelNames) {
    addresses.push(`ch:${name}`);
  }
  
  // coop: is simple
  addresses.push('coop:');
  addresses.push('coop:   '); // with trailing spaces
  
  // human is simple
  addresses.push('human');
  addresses.push('  human  '); // with surrounding spaces
  
  // Invalid prefixes (should be treated as member names)
  const invalidPrefixes = [
    'chan:findings', 'members:alice', 'teams:backend', 'co-op:all',
    'MEMBER:alice', 'Team:backend', 'CH:findings', 'Coop:'
  ];
  addresses.push(...invalidPrefixes);
  
  // Empty and whitespace-only cases
  addresses.push('');
  addresses.push('   ');
  addresses.push('member:');
  addresses.push('member:   ');
  addresses.push('team:');
  addresses.push('team:   ');
  addresses.push('ch:');
  addresses.push('ch:   ');
  addresses.push('coop:all');
  addresses.push('coop:  x  ');
  
  return addresses;
}

test('property: parser never throws on any generated input', () => {
  const addresses = generateTestAddresses(12345);
  
  for (const addr of addresses) {
    // Should never throw, always return a result
    const result = parseAddress(addr);
    assert.ok(result, `parseAddress returned null/undefined for: ${JSON.stringify(addr)}`);
    
    // Must be either a parsed address or a problem
    const isSuccess = 'address' in result;
    const isProblem = 'problem' in result;
    assert.ok(isSuccess || isProblem, 
      `Result has neither address nor problem for: ${JSON.stringify(addr)}`);
    
    if (isSuccess) {
      const parsed = result as { address: { kind: string }, text: string };
      assert.ok(parsed.address, `Missing address in result for: ${JSON.stringify(addr)}`);
      assert.ok(parsed.address.kind, `Missing kind in address for: ${JSON.stringify(addr)}`);
      assert.ok(typeof parsed.text === 'string', `Text is not a string for: ${JSON.stringify(addr)}`);
      
      // Verify kind is one of the expected types
      const validKinds = ['member', 'human', 'team', 'channel', 'coop'];
      assert.ok(validKinds.includes(parsed.address.kind),
        `Invalid kind "${parsed.address.kind}" for: ${JSON.stringify(addr)}`);
    } else {
      const problem = result as { problem: string };
      assert.ok(typeof problem.problem === 'string', 
        `Problem is not a string for: ${JSON.stringify(addr)}`);
      assert.ok(problem.problem.length > 0,
        `Empty problem message for: ${JSON.stringify(addr)}`);
    }
  }
});

test('property: canonical forms round-trip through parseAddress', () => {
  // Test that canonical address forms parse correctly and can be reconstructed
  const canonicalCases: Array<{ input: string; expectedKind: string; expectedText: string }> = [
    { input: 'member:alice', expectedKind: 'member', expectedText: 'member:alice' },
    { input: 'member:bob', expectedKind: 'member', expectedText: 'member:bob' },
    { input: 'human', expectedKind: 'human', expectedText: 'human' },
    { input: 'team:1', expectedKind: 'team', expectedText: 'team:1' },
    { input: 'team:backend', expectedKind: 'team', expectedText: 'team:backend' },
    { input: 'ch:general', expectedKind: 'channel', expectedText: 'ch:general' },
    { input: 'coop:', expectedKind: 'coop', expectedText: 'coop:' },
    { input: 'alice', expectedKind: 'member', expectedText: 'alice' }, // bare name
  ];
  
  for (const { input, expectedKind, expectedText } of canonicalCases) {
    const result = parseAddress(input);
    assert.ok('address' in result, `Expected success for: ${input}`);
    
    const parsed = result as { address: { kind: string }, text: string };
    assert.equal(parsed.address.kind, expectedKind,
      `Wrong kind for ${input}: got ${parsed.address.kind}, expected ${expectedKind}`);
    assert.equal(parsed.text, expectedText,
      `Wrong text for ${input}: got ${parsed.text}, expected ${expectedText}`);
  }
});

test('property: whitespace is trimmed consistently', () => {
  const whitespaceCases = [
    'member:alice',
    '  member:alice  ',
    'member:  alice  ',
    ' member: alice ',
  ];
  
  for (const input of whitespaceCases) {
    const result = parseAddress(input);
    assert.ok('address' in result, `Expected success for: ${JSON.stringify(input)}`);
    
    const parsed = result as { address: { kind: string; name?: string; key?: string }, text: string };
    // Text should be trimmed
    assert.equal(parsed.text, parsed.text.trim(),
      `Text not trimmed for: ${JSON.stringify(input)}`);
    
    // Name/key should be trimmed if present
    if (parsed.address.name) {
      assert.equal(parsed.address.name, parsed.address.name.trim(),
        `Name not trimmed for: ${JSON.stringify(input)}`);
    }
    if (parsed.address.key) {
      assert.equal(parsed.address.key, parsed.address.key.trim(),
        `Key not trimmed for: ${JSON.stringify(input)}`);
    }
  }
});

test('property: invalid prefixes are treated as member names', () => {
  const invalidPrefixes = [
    'chan:findings',
    'members:alice',
    'teams:backend',
    'co-op:all',
    'MEMBER:alice',
    'Team:backend',
    'CH:findings',
  ];
  
  for (const input of invalidPrefixes) {
    const result = parseAddress(input);
    assert.ok('address' in result, `Expected success for invalid prefix: ${input}`);
    
    const parsed = result as { address: { kind: string; name?: string }, text: string };
    // Should be treated as member with the full string as name
    assert.equal(parsed.address.kind, 'member',
      `Invalid prefix should be member kind: ${input}`);
    assert.equal(parsed.address.name, input.trim(),
      `Invalid prefix name should be full string: ${input}`);
  }
});

test('property: empty and invalid forms return problems with clear messages', () => {
  const invalidCases: Array<{ input: string; expectedPattern: RegExp }> = [
    { input: '', expectedPattern: /Empty address/i },
    { input: '   ', expectedPattern: /Empty address/i },
    { input: 'member:', expectedPattern: /Empty member address/i },
    { input: 'member:   ', expectedPattern: /Empty member address/i },
    { input: 'team:', expectedPattern: /needs a team id or name/i },
    { input: 'ch:', expectedPattern: /Empty channel address/i },
    { input: 'coop:all', expectedPattern: /takes nothing after the colon/i },
    { input: 'coop:  x  ', expectedPattern: /takes nothing after the colon/i },
  ];
  
  for (const { input, expectedPattern } of invalidCases) {
    const result = parseAddress(input);
    assert.ok('problem' in result, `Expected problem for: ${JSON.stringify(input)}`);
    
    const problem = (result as { problem: string }).problem;
    assert.ok(expectedPattern.test(problem),
      `Problem message "${problem}" does not match ${expectedPattern} for: ${JSON.stringify(input)}`);
  }
});

test('property: identifier normalizes consistently', () => {
  const identifierCases: Array<{ input: string; expected: string }> = [
    { input: '  Backend  Guild ', expected: 'backend-guild' },
    { input: 'Back-END--guild', expected: 'back-end-guild' },
    { input: 'simple', expected: 'simple' },
    { input: '  spaces  ', expected: 'spaces' },
    { input: 'multiple   spaces', expected: 'multiple-spaces' },
    { input: 'dash-case', expected: 'dash-case' },
    { input: 'UPPER', expected: 'upper' },
    { input: 'MiXeD', expected: 'mixed' },
    { input: 'trailing-dash-', expected: 'trailing-dash' },
    { input: '-leading-dash', expected: 'leading-dash' },
  ];
  
  for (const { input, expected } of identifierCases) {
    const result = identifier(input);
    assert.equal(result, expected,
      `identifier(${JSON.stringify(input)}) = ${result}, expected ${expected}`);
  }
});

test('property: parser is deterministic across multiple runs', () => {
  const addresses = generateTestAddresses(54321);
  
  // Parse the same addresses twice
  const results1 = addresses.map(addr => parseAddress(addr));
  const results2 = addresses.map(addr => parseAddress(addr));
  
  // Results should be identical
  assert.deepEqual(results1, results2,
    'Parser is not deterministic across multiple runs');
});

test('property: all valid address kinds are recognized', () => {
  const validAddresses = [
    { input: 'member:test', kind: 'member' },
    { input: 'human', kind: 'human' },
    { input: 'team:123', kind: 'team' },
    { input: 'ch:channel', kind: 'channel' },
    { input: 'coop:', kind: 'coop' },
  ];
  
  for (const { input, kind } of validAddresses) {
    const result = parseAddress(input);
    assert.ok('address' in result, `Expected success for: ${input}`);
    
    const parsed = result as { address: { kind: string } };
    assert.equal(parsed.address.kind, kind,
      `Wrong kind for ${input}: got ${parsed.address.kind}, expected ${kind}`);
  }
});

test('property: parser handles unicode and special characters', () => {
  const unicodeCases = [
    'member:ünïcödé',
    'member:日本語',
    'member:emoji-🚀',
    'team:1',
    'team:ünïcödé-team',
    'ch:ünïcödé-channel',
    'member:special.chars',
    'member:under_score',
    'member:dash-case',
  ];
  
  for (const input of unicodeCases) {
    const result = parseAddress(input);
    // Should not throw, should return either success or problem
    const isSuccess = 'address' in result;
    const isProblem = 'problem' in result;
    assert.ok(isSuccess || isProblem,
      `Result has neither address nor problem for: ${JSON.stringify(input)}`);
  }
});

finishFile();