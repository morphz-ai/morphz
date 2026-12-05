// The original baseline defect probes now assert the corrected page contract.
// The maintained regression gate lives in sdk/typescript/test/pagination.test.ts.
// Every request is intercepted in memory; no running Runtime or user data is used.
import assert from 'node:assert/strict';
import { MorphzClient } from '../../sdk/typescript/src/index.ts';

const requests = [];
const client = new MorphzClient({
  baseUrl: 'http://synthetic.invalid',
  fetch: async (url, init) => {
    const parsed = new URL(String(url));
    assert.equal(parsed.origin, 'http://synthetic.invalid');
    requests.push({ url: parsed.href, method: init?.method ?? 'GET' });
    if (parsed.pathname.endsWith('/events')) {
      return Response.json({
        events: [{ id: 'synthetic-event', sequence: 77 }],
        next_before_sequence: 77,
        latest_sequence: 77,
      });
    }
    if (parsed.pathname.endsWith('/approvals')) {
      return Response.json({
        approvals: [], truncated: true, has_more: true,
        next_cursor: 'synthetic-approval-next',
      });
    }
    return Response.json({
      sessions: [{ id: 'synthetic-session' }],
      has_more: true, next_cursor: 'synthetic-session-next',
    });
  },
});
const principal = { id: 'synthetic-principal' };
const sessions = await client.listSessions(principal);
assert.deepEqual(sessions.sessions, [{ id: 'synthetic-session' }]);
assert.equal(sessions.has_more, true);
assert.equal(sessions.next_cursor, 'synthetic-session-next');

const events = await client.sessionEvents(principal, 'synthetic-session', {
  limit: 1, beforeSequence: 77,
});
assert.equal(new URL(requests[1].url).searchParams.get('before_sequence'), '77');
assert.equal(events.next_before_sequence, 77);
assert.equal(events.latest_sequence, 77);

const approvals = await client.sessionPendingApprovals(
  principal, 'synthetic-session', { cursor: 'synthetic-approval-next', limit: 1 },
);
assert.equal(new URL(requests[2].url).searchParams.get('cursor'), 'synthetic-approval-next');
assert.equal(approvals.next_cursor, 'synthetic-approval-next');
assert.equal(requests.length, 3);

console.log(JSON.stringify({
  meaning: 'Native page envelopes and explicit continuation requests verified',
  network: 'mock fetch only',
  verified: ['A1', 'A2', 'A3'],
  requests,
}, null, 2));
