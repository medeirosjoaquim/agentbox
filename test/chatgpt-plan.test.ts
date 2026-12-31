// Opt-in check of the ChatGPT sign-in plan (issue #11): a Plus, Pro or Free sign-in is refused with a clear message,
// and a Business (team) or Enterprise one passes. The refusal is decided from the access token's own claims, offline.
//
// The first test needs no credential and runs always: it feeds the check tokens made here.
// The second is opt-in and reads the real sign-in of this machine, only to hand its token to the check:
//   AGENTBOX_CHATGPT_SIGNIN=1 npm run test:chatgpt-plan
// Without the opt-in, or without a ChatGPT sign-in in Pi, it is skipped and says how to run it.
// Nothing here prints, stores or asserts on the token itself; only the plan and the refusal are ever shown.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chatgptPlan, chatgptPlanRefusal, checkChatGPTToken, CHATGPT_PLANS_ALLOWED } from '../hub/login.ts';

const OPT_IN = 'AGENTBOX_CHATGPT_SIGNIN';

/** A token shaped like the one Pi prints, with the given OpenAI auth claim. Never a real credential. */
const tokenWith = (auth: object, extra: object = { sub: 'user-123', exp: 4_102_444_800 }) =>
  [Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url'),
    Buffer.from(JSON.stringify({ ...extra, 'https://api.openai.com/auth': auth })).toString('base64url'), 'signature-not-checked-here'].join('.');

test('a Plus, Pro or Free ChatGPT sign-in is refused with a clear message; Business and Enterprise pass', () => {
  for (const plan of ['plus', 'pro', 'free']) {
    const token = tokenWith({ chatgpt_plan_type: plan, chatgpt_account_type: 'individual' });
    assert.deepEqual(chatgptPlan(token), { plan, account: 'individual' });
    const refusal = checkChatGPTToken(token);
    assert.ok(refusal, `${plan} is refused`);
    assert.match(refusal!, new RegExp(`Your ChatGPT sign-in is on the ${plan[0]!.toUpperCase()}${plan.slice(1)} plan \\(individual\\)`));
    assert.match(refusal!, /cannot use it/); // the reason
    assert.match(refusal!, /OpenAI API key \(npm run cli -- login apikey\)/); // and the way out
    assert.ok(!refusal!.includes(token) && !refusal!.includes('signature'), 'the token is not echoed');
  }
  for (const plan of CHATGPT_PLANS_ALLOWED) {
    const token = tokenWith({ chatgpt_plan_type: plan, chatgpt_account_type: plan === 'team' ? 'workspace' : 'enterprise' });
    assert.equal(checkChatGPTToken(token), null, `${plan} passes`);
  }
  assert.equal(chatgptPlanRefusal({ plan: null, account: null }), null); // an unknown plan is not refused on a guess
});

test('the check decides on claims only: anything that is not a readable token with the auth claim gives no plan, and never throws', () => {
  for (const bad of ['', 'not-a-token', 'a.b', 'x.!!!.z', tokenWith({}), tokenWith({ chatgpt_plan_type: 'Plus; drop table' }), tokenWith({ chatgpt_plan_type: 42 })]) {
    const plan = chatgptPlan(bad);
    assert.equal(plan.plan === null || /^[a-z_-]{1,32}$/.test(plan.plan), true, 'only a plain word comes out');
    assert.doesNotMatch(JSON.stringify(plan), /drop table/);
    assert.equal(checkChatGPTToken(bad), null);
  }
  assert.deepEqual(chatgptPlan('a.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_plan_type: 'PRO' } })).toString('base64url') + '.c'),
    { plan: 'pro', account: null }); // the claim's case does not matter
});

test('the real sign-in of this machine: its plan is read from Pi and refused or accepted, the token never shown', { skip: process.env[OPT_IN] === '1' ? false : `opt-in only, it reads the real ChatGPT sign-in of this machine: ${OPT_IN}=1 npm run test:chatgpt-plan` }, async () => {
  let token: string;
  try {
    // Pi refreshes and prints the token; it is kept in this variable only and goes no further than the check.
    const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) =>
      execFile('pi', ['auth', 'print-bearer-token', '--provider', 'openai', '--min-expiry', '1m'], { timeout: 20_000, env: { ...process.env, PI_AGENT_DIR: process.env.PI_AGENT_DIR } },
        (e, out) => (e ? reject(e) : resolve({ stdout: String(out) }))));
    token = stdout.trim();
  } catch {
    console.log(`No ChatGPT sign-in for Pi on this machine, so there is nothing to check. Sign in first: pi auth login openai. Then: ${OPT_IN}=1 npm run test:chatgpt-plan`);
    return;
  }
  assert.ok(token.split('.').length === 3, 'Pi printed a token, not an error text'); // if not, this fails without printing the output
  const plan = chatgptPlan(token);
  const refusal = checkChatGPTToken(token);
  console.log(`ChatGPT sign-in: plan ${plan.plan ?? 'unknown'}, account ${plan.account ?? 'unknown'}: ${refusal ?? 'it can be used for Codex'}`);
  assert.ok(refusal === null || !refusal.includes(token), 'the refusal never carries the token');
  if (plan.plan !== null) {
    assert.equal(refusal === null, CHATGPT_PLANS_ALLOWED.includes(plan.plan), 'refused exactly when the plan is not allowed');
  }
});
