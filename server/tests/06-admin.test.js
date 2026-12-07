// Admin panel API: role-based access control, account suspension, config, announcements, public endpoints.
const { runSuite, startStack, register } = require('./helpers');

runSuite('Admin', async (t) => {
  const stack = await startStack({ port: 5082, db: 'admin' });
  t.onCleanup(() => stack.stop());
  const { j, db } = stack;
  const setRole = (u, role, extra = {}) => db.collection('users').updateOne({ email: u.user.email }, { $set: { role, ...extra } });

  const U = await register(j, 'Normal'); const AD = await register(j, 'Adminy'); const MOD = await register(j, 'Moddy');
  const SUP = await register(j, 'Support'); const SA = await register(j, 'Superdude'); const VIC = await register(j, 'Victim');
  await setRole(AD, 'admin'); await setRole(MOD, 'moderator'); await setRole(SUP, 'support'); await setRole(SA, 'super_admin', { twoFactorEnabled: false });

  // ---------- who may enter
  let r = await j('/api/admin/dashboard');
  t.check('admin API requires login → 401', r.status === 401);
  r = await j('/api/admin/dashboard', { token: U.token });
  t.check('a normal user is refused → 403', r.status === 403, r.status);
  r = await j('/api/admin/users', { token: U.token });
  t.check('a normal user cannot list users', r.status === 403);
  r = await j('/api/admin/audit-logs', { token: U.token });
  t.check('a normal user cannot read audit logs', r.status === 403);
  r = await j('/api/admin/dashboard', { token: SA.token });
  t.check('Super Admin must enable 2FA before using the panel', r.status === 403 && /two-factor/i.test(r.data.message || ''), JSON.stringify(r.data));

  // ---------- admin role
  r = await j('/api/admin/dashboard', { token: AD.token });
  t.check('admin can open the dashboard', r.status === 200 && r.data.users?.total >= 6, JSON.stringify(r.data).slice(0, 120));
  r = await j('/api/admin/users', { token: AD.token });
  t.check('admin can list users', r.status === 200 && Array.isArray(r.data.users));
  const listed = JSON.stringify(r.data);
  t.check('user list never leaks password hashes or reset tokens', !/\$2[aby]\$/.test(listed) && !/resetPassword/i.test(listed));
  r = await j(`/api/admin/users/${VIC.user._id}/activity`, { token: AD.token });
  t.check('admin can view a user\'s activity', r.status === 200, r.status);
  r = await j('/api/admin/roles', { token: AD.token });
  t.check('only the Super Admin manages roles → 403', r.status === 403);
  r = await j(`/api/admin/users/${VIC.user._id}/role`, { method: 'PUT', token: AD.token, body: { role: 'admin' } });
  t.check('an admin cannot promote users to admin', r.status === 403, r.status);
  r = await j('/api/admin/config', { method: 'PUT', token: AD.token, body: { appName: 'Hacked' } });
  t.check('an admin without settings.manage cannot change config', r.status === 403, r.status);
  r = await j('/api/admin/config', { token: AD.token });
  t.check('admin can read config', r.status === 200);
  r = await j('/api/admin/audit-logs', { token: AD.token });
  t.check('admin lacks system.view → audit logs refused', r.status === 403);

  // ---------- support / moderator are limited
  r = await j('/api/admin/dashboard', { token: SUP.token });
  t.check('support can view the dashboard', r.status === 200);
  r = await j(`/api/admin/users/${VIC.user._id}`, { method: 'PUT', token: SUP.token, body: { name: 'Renamed' } });
  t.check('support cannot edit users', r.status === 403, r.status);
  r = await j(`/api/admin/users/${VIC.user._id}/status`, { method: 'PUT', token: SUP.token, body: { status: 'suspended' } });
  t.check('support cannot suspend users', r.status === 403, r.status);
  r = await j('/api/admin/announcements', { method: 'POST', token: MOD.token, body: { title: 'Hi', body: 'There' } });
  t.check('moderator cannot send announcements', r.status === 403, r.status);

  // ---------- suspension
  r = await j(`/api/admin/users/${VIC.user._id}/status`, { method: 'PUT', token: MOD.token, body: { status: 'weird' } });
  t.check('invalid account status rejected', r.status === 400, r.status);
  r = await j('/api/admin/users/not-an-id/status', { method: 'PUT', token: MOD.token, body: { status: 'suspended' } });
  t.check('invalid user id rejected', r.status === 422, r.status);
  r = await j(`/api/admin/users/${VIC.user._id}/status`, { method: 'PUT', token: MOD.token, body: { status: 'suspended', until: '2001-01-01' } });
  t.check('suspension end must be in the future', r.status === 400, r.status);
  r = await j(`/api/admin/users/${SA.user._id}/status`, { method: 'PUT', token: MOD.token, body: { status: 'blocked' } });
  t.check('the Super Admin can never be suspended or blocked', r.status === 403, r.status);
  r = await j('/api/auth/me', { token: VIC.token });
  t.check('victim works before suspension', r.status === 200);
  r = await j(`/api/admin/users/${VIC.user._id}/status`, { method: 'PUT', token: MOD.token, body: { status: 'suspended' } });
  t.check('moderator suspends a user', r.status === 200 && r.data.user.accountStatus === 'suspended', JSON.stringify(r.data));
  r = await j('/api/auth/me', { token: VIC.token });
  t.check('the suspended user\'s existing session stops working at once', r.status === 401, r.status);
  r = await j('/api/auth/login', { method: 'POST', body: { identifier: 'u_victim', password: '123456' } });
  t.check('a suspended user cannot log in', r.status === 403 || r.status === 401, r.status);
  r = await j(`/api/admin/users/${VIC.user._id}/status`, { method: 'PUT', token: MOD.token, body: { status: 'active' } });
  t.check('moderator reactivates the user', r.status === 200);
  r = await j('/api/auth/login', { method: 'POST', body: { identifier: 'u_victim', password: '123456' } });
  t.check('the reactivated user can log in again', r.status === 200);
  const victimToken = r.data.token;
  r = await j(`/api/admin/users/${VIC.user._id}/status`, { method: 'PUT', token: MOD.token, body: { status: 'blocked' } });
  r = await j('/api/auth/me', { token: victimToken });
  t.check('a blocked user is cut off immediately', r.status === 401);

  // ---------- an account that is suspended cannot use admin powers
  await setRole(MOD, 'moderator', { accountStatus: 'suspended' });
  r = await j('/api/admin/dashboard', { token: MOD.token });
  t.check('a suspended moderator loses admin access', [401, 403].includes(r.status), r.status);

  // ---------- announcements
  r = await j('/api/admin/announcements', { method: 'POST', token: AD.token, body: { title: '', body: '' } });
  t.check('announcement needs a title and body', r.status === 400, r.status);
  r = await j('/api/admin/announcements', { method: 'POST', token: AD.token, body: { title: 'Maintenance', body: 'Tonight 10pm', audience: 'weird' } });
  t.check('announcement audience is validated', r.status === 400, r.status);
  r = await j('/api/admin/announcements', { method: 'POST', token: AD.token, body: { title: 'Maintenance <b>', body: 'Tonight 10pm', audience: 'all' } });
  t.check('admin can send an announcement', [200, 201].includes(r.status), `${r.status} ${JSON.stringify(r.data).slice(0, 120)}`);
  t.check('announcement titles have angle brackets stripped', !/[<>]/.test(JSON.stringify(r.data)));
  r = await j('/api/admin/announcements', { token: AD.token });
  t.check('admin can list announcements', r.status === 200);

  // ---------- public endpoints are safe to expose
  r = await j('/api/app/config');
  t.check('public app config is available without login', r.status === 200 && r.data.appName && r.data.features);
  const pub = JSON.stringify(r.data);
  t.check('public config exposes no secrets', !/secret|token|key|password|smtp|vapid/i.test(pub), pub);
  r = await j('/api/content');
  t.check('public content list is available', r.status === 200);
  r = await j('/api/content/does-not-exist');
  t.check('unknown content page → 404', r.status === 404, r.status);

  // ---------- config changes show up publicly (super admin path via direct DB role + 2FA flag)
  await setRole(SA, 'super_admin', { twoFactorEnabled: true });
  r = await j('/api/admin/config', { method: 'PUT', token: SA.token, body: { appName: 'Pulse QA', maintenanceMode: 'no' } });
  t.check('maintenance mode must be a boolean', r.status === 400, r.status);
  r = await j('/api/admin/config', { method: 'PUT', token: SA.token, body: { messageTtlHours: 99999 } });
  t.check('message retention is range-checked', r.status === 400, r.status);
  r = await j('/api/admin/config', { method: 'PUT', token: SA.token, body: { appName: 'Pulse QA' } });
  t.check('Super Admin can change the app name', r.status === 200, r.status);
  r = await j('/api/app/config');
  t.check('...and it is visible on the public config', r.data.appName === 'Pulse QA', r.data.appName);
  r = await j('/api/admin/audit-logs', { token: SA.token });
  t.check('Super Admin can read audit logs', r.status === 200 && Array.isArray(r.data.logs || r.data.items || r.data), JSON.stringify(r.data).slice(0, 100));
  const logs = JSON.stringify(r.data);
  t.check('audit log recorded the suspension and config change', /suspended/.test(logs) && /config/i.test(logs), logs.slice(0, 200));
  r = await j('/api/admin/roles', { token: SA.token });
  t.check('Super Admin can manage roles', r.status === 200);
  r = await j(`/api/admin/users/${SA.user._id}/role`, { method: 'PUT', token: SA.token, body: { role: 'user' } });
  t.check('the Super Admin cannot demote themselves', r.status === 403, r.status);
  // ---------- admin sets a new password directly (works without SMTP)
  const RS = await register(j, 'Resetty');
  r = await j(`/api/admin/users/${RS.user._id}/reset-password`, { method: 'POST', token: AD.token, body: { newPassword: '123' } });
  t.check('a too-short admin-set password is rejected', r.status === 400, r.status);
  r = await j(`/api/admin/users/${RS.user._id}/reset-password`, { method: 'POST', token: U.token, body: { newPassword: 'abcdef' } });
  t.check('a normal user cannot reset anyone', r.status === 403, r.status);
  r = await j(`/api/admin/users/${RS.user._id}/reset-password`, { method: 'POST', token: AD.token, body: { newPassword: 'fresh-pass-1' } });
  t.check('an admin can set a new password for a user', r.status === 200 && /Password changed/.test(r.data.message), JSON.stringify(r.data));
  r = await j('/api/auth/me', { token: RS.token });
  t.check('the user is signed out of old sessions', r.status === 401, r.status);
  r = await j('/api/auth/login', { method: 'POST', body: { identifier: 'u_resetty', password: '123456' } });
  t.check('the old password no longer works', r.status === 401, r.status);
  r = await j('/api/auth/login', { method: 'POST', body: { identifier: 'u_resetty', password: 'fresh-pass-1' } });
  t.check('the new password works', r.status === 200 && !!r.data.token, r.status);
  r = await j(`/api/admin/users/${SA.user._id}/reset-password`, { method: 'POST', token: AD.token, body: { newPassword: 'hacked-pass' } });
  t.check('a Super Admin password cannot be reset by an admin', r.status === 403, r.status);
  r = await j(`/api/admin/users/${RS.user._id}/reset-password`, { method: 'POST', token: AD.token, body: {} });
  t.check('email reset in dev still works and does not crash', r.status === 200, r.status);
  // ---------- admin creates an account with a chosen password (no email needed)
  r = await j('/api/admin/users', { method: 'POST', token: AD.token, body: { name: 'Created By Admin', email: 'made@example.com', username: 'made_user', password: '123' } });
  t.check('a too-short password is rejected when creating a user', r.status === 400, r.status);
  r = await j('/api/admin/users', { method: 'POST', token: AD.token, body: { name: 'Created By Admin', email: 'made@example.com', username: 'made_user', password: 'chosen-pass' } });
  t.check('an admin can create a user with a password', r.status === 201 && /password you entered/.test(r.data.message || ''), JSON.stringify(r.data).slice(0, 120));
  r = await j('/api/auth/login', { method: 'POST', body: { identifier: 'made_user', password: 'chosen-pass' } });
  t.check('the new user can log in with that password straight away', r.status === 200 && !!r.data.token, r.status);
  r = await j('/api/admin/users', { method: 'POST', token: AD.token, body: { name: 'Created By Admin', email: 'made@example.com', username: 'made_user2', password: 'chosen-pass' } });
  t.check('a duplicate email is rejected', r.status === 409, r.status);
  r = await j('/api/admin/users', { method: 'POST', token: AD.token, body: { name: 'Mail Only', email: 'mailonly@example.com', username: 'mail_only' } });
  t.check('creating without a password still works in dev (setup link is emailed/logged)', r.status === 201, r.status);
});
