import assert from 'node:assert/strict';
import { ensureAdmin } from './admin-account.js';

function fakeClient() {
  const state = { profile: null, createCalls: [], updateCalls: [], profileWrites: [] };
  const client = {
    auth: { admin: {
      async createUser(input) {
        state.createCalls.push(input);
        return { data: { user: { id: 'auth-user-id' } }, error: null };
      },
      async updateUserById(id, input) {
        state.updateCalls.push({ id, input });
        return { error: null };
      },
      async deleteUser() { return { error: null }; },
    } },
    from(table) {
      assert.equal(table, 'profiles');
      return {
        select() { return this; },
        eq() { return this; },
        async maybeSingle() { return { data: state.profile, error: null }; },
        async insert(row) { state.profileWrites.push(row); state.profile = row; return { error: null }; },
      };
    },
  };
  return { client, state };
}

const { client, state } = fakeClient();
const created = await ensureAdmin(client, 'admin@example.com');
assert.equal(created.changed, true);
assert.ok(created.password.length >= 20);
assert.equal(state.createCalls.length, 1);
assert.equal(state.createCalls[0].password, created.password);
assert.equal(state.profileWrites.length, 1);
assert.equal(state.profileWrites[0].role, 'admin');
assert.equal(Object.hasOwn(state.profileWrites[0], 'password'), false);
assert.equal(Object.hasOwn(state.profileWrites[0], 'password_hash'), false);

const skipped = await ensureAdmin(client, 'admin@example.com');
assert.equal(skipped.changed, false);
assert.equal(skipped.password, null);
assert.equal(state.createCalls.length, 1);

const resetClient = fakeClient();
resetClient.state.profile = { id: 'existing-admin-id', role: 'admin' };
const reset = await ensureAdmin(resetClient.client, 'admin@example.com', true);
assert.equal(reset.changed, true);
assert.ok(reset.password.length >= 20);
assert.equal(resetClient.state.updateCalls.length, 1);
assert.equal(resetClient.state.updateCalls[0].id, 'existing-admin-id');
assert.equal(resetClient.state.updateCalls[0].input.password, reset.password);
assert.equal(resetClient.state.createCalls.length, 0);
