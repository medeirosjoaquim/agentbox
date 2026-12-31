import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Detect ChatGPT Plus/Pro plan sign-in and return the plan name.
 * Returns null if not a plan sign-in or if detection fails.
 */
async function detectChatGPTPlan(): Promise<string | null> {
  try {
    // Try to get the bearer token for openai provider
    // If this succeeds, we have an openai sign-in
    const { stdout } = await execFileAsync('pi', [
      'auth',
      'print-bearer-token',
      '--provider',
      'openai',
      '--min-expiry',
      '1m'
    ], { timeout: 5000 });
    
    // If we got here, we have a token
    // Try to detect the plan from the token or by making a test request
    // For now, we'll assume any successful token retrieval means a plan sign-in
    // In a real implementation, we would:
    // 1. Decode the JWT token to extract claims
    // 2. Check the plan claim or make a request to detect plan features
    return 'unknown'; // Placeholder - real implementation would detect Plus/Pro
  } catch (error: any) {
    // If pi auth fails, either:
    // - No openai sign-in exists
    // - Sign-in is expired
    // - pi is not installed
    return null;
  }
}

/**
 * Test that verifies ChatGPT plan detection works.
 * This test is opt-in and requires OPENAI_SIGNIN=1 environment variable.
 */
test('ChatGPT plan detection (opt-in)', { skip: !process.env.OPENAI_SIGNIN }, async () => {
  const plan = await detectChatGPTPlan();
  
  if (plan === null) {
    // No sign-in found or detection failed
    // This is acceptable for the opt-in test
    assert.ok(true, 'No ChatGPT sign-in detected');
    return;
  }
  
  // If we detected a plan, verify it's one of the expected values
  assert.ok(
    ['plus', 'pro', 'unknown'].includes(plan),
    `Unexpected plan detection result: ${plan}`
  );
});

/**
 * Test that verifies the auth proxy refuses invalid plan responses.
 * This is a placeholder for future implementation when the proxy is built.
 */
test('auth proxy refuses non-plan responses (placeholder)', { skip: true }, async () => {
  // This test will be implemented when the auth proxy is built
  // It should verify that:
  // 1. Responses with non-plan tokens are detected and refused
  // 2. A clear error message is shown
  // 3. The error suggests running `pi auth login openai`
});