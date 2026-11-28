import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

function listenOnFreePort(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function createSmtpTestServer() {
  let latestMessage = '';
  let rejectAuthentication = false;
  const server = net.createServer(socket => {
    socket.setEncoding('utf8');
    let buffer = '';
    let inData = false;
    let message = '';
    let authState = '';
    socket.write('220 local.test ESMTP\r\n');

    socket.on('data', chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);

        if (inData) {
          if (line === '.') {
            inData = false;
            latestMessage = message;
            message = '';
            socket.write('250 Message accepted\r\n');
          } else {
            message += `${line}\r\n`;
          }
          continue;
        }

        if (/^EHLO /i.test(line) || /^HELO /i.test(line)) socket.write('250-local.test\r\n250 AUTH LOGIN\r\n');
        else if (/^AUTH LOGIN/i.test(line)) {
          authState = 'username';
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (authState === 'username') {
          authState = 'password';
          socket.write('334 UGFzc3dvcmQ6\r\n');
        } else if (authState === 'password') {
          authState = '';
          socket.write(rejectAuthentication ? '535 5.7.8 Authentication credentials invalid\r\n' : '235 Authentication successful\r\n');
        } else if (/^MAIL FROM:/i.test(line) || /^RCPT TO:/i.test(line)) socket.write('250 OK\r\n');
        else if (/^DATA$/i.test(line)) {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (/^QUIT$/i.test(line)) socket.end('221 Bye\r\n');
        else socket.write('250 OK\r\n');
      }
    });
  });

  return {
    server,
    latestMessage: () => latestMessage,
    rejectAuthentication: value => { rejectAuthentication = value; }
  };
}

function getVerificationCode(message) {
  const decodedBodies = [...message.matchAll(/Content-Transfer-Encoding: base64\r\n\r\n([\s\S]*?)(?=\r\n--)/g)]
    .map(match => Buffer.from(match[1].replace(/\s/g, ''), 'base64').toString('utf8'))
    .join('\n');
  return /код подтверждения:\s*(\d{6})/i.exec(decodedBodies)?.[1];
}

function getVerificationLink(message) {
  const decodedBodies = [...message.matchAll(/Content-Transfer-Encoding: base64\r\n\r\n([\s\S]*?)(?=\r\n--)/g)]
    .map(match => Buffer.from(match[1].replace(/\s/g, ''), 'base64').toString('utf8'))
    .join('\n');
  return /https?:\/\/[^\s"'<>]+\/api\/auth\/verify-link\?token=[a-f0-9]{64}/i.exec(decodedBodies)?.[0];
}

async function waitForHttp(url, child) {
  const started = Date.now();
  while (Date.now() - started < 10000) {
    if (child.exitCode !== null) throw new Error('Server exited before becoming ready.');
    try {
      const response = await fetch(`${url}/api/auth/status`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Server did not become ready in time.');
}

test('email registration, verified login, admin authorization and persistent settings', async t => {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'egirlz-server-test-'));
  const smtp = createSmtpTestServer();
  const smtpPort = await listenOnFreePort(smtp.server);
  const siteProbe = net.createServer();
  const sitePort = await listenOnFreePort(siteProbe);
  await new Promise(resolve => siteProbe.close(resolve));

  const origin = `http://localhost:${sitePort}`;
  const child = spawn(process.execPath, ['backend.mjs'], {
    cwd: path.resolve('.'),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(sitePort),
      APP_ORIGIN: origin,
      DB_PATH: path.join(temporaryDirectory, 'site.sqlite'),
      ADMIN_EMAIL: 'owner@example.test',
      ADMIN_USERNAME: 'owner',
      ADMIN_ACCESS_CODE: 'test-secret-code',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtpPort),
      SMTP_SECURE: 'false',
      SMTP_REQUIRE_TLS: 'false',
      SMTP_USER: 'test-user',
      SMTP_PASSWORD: 'test-password',
      SMTP_FROM: 'EGIRLZ <noreply@example.test>'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverOutput = '';
  child.stdout.setEncoding('utf8').on('data', data => { serverOutput += data; });
  child.stderr.setEncoding('utf8').on('data', data => { serverOutput += data; });

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await Promise.race([once(child, 'exit'), new Promise(resolve => setTimeout(resolve, 3000))]);
    }
    await new Promise(resolve => smtp.server.close(resolve));
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  });

  await waitForHttp(origin, child).catch(error => {
    throw new Error(`${error.message}\n${serverOutput}`);
  });

  const home = await fetch(origin);
  assert.equal(home.status, 404);
  assert.equal((await fetch(`${origin}/image1.jpg`)).status, 404);
  assert.equal((await fetch(`${origin}/auth.html`)).status, 404);
  const protectedPage = await fetch(`${origin}/admin.html`);
  assert.equal(protectedPage.status, 404);
  assert.equal((await fetch(`${origin}/backend.mjs`)).status, 404);
  assert.equal((await fetch(`${origin}/.env`)).status, 404);

  const defaultSettings = await fetch(`${origin}/api/site-settings`).then(response => response.json());
  assert.equal(defaultSettings.egirls.egirl12.firstName, 'Анастасия');
  assert.equal(defaultSettings.egirls.egirl12.lastName, 'Брагина');
  assert.equal((await fetch(`${origin}/api/auth/status`).then(response => response.json())).registrationEnabled, true);
  assert.equal((await fetch(`${origin}/api/admin/site-settings`)).status, 401);

  const headers = { 'Content-Type': 'application/json', Origin: origin };
  const registration = await fetch(`${origin}/api/auth/register`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ email: 'owner@example.test', username: 'owner', password: 'a-secure-test-password' })
  });
  assert.equal(registration.status, 202);
  assert.match((await registration.json()).message, /ссылкой/);
  const duplicateWithWrongPassword = await fetch(`${origin}/api/auth/register`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ email: 'owner@example.test', username: 'owner', password: 'a-different-secure-password' })
  });
  assert.equal(duplicateWithWrongPassword.status, 409);
  const verifyCode = getVerificationCode(smtp.latestMessage());
  assert.ok(verifyCode, 'verification email includes a six-digit code');
  assert.ok(getVerificationLink(smtp.latestMessage()), 'verification email includes a clickable link');

  const wrongCode = await fetch(`${origin}/api/auth/verify`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ email: 'owner@example.test', code: '000000' === verifyCode ? '000001' : '000000' })
  });
  assert.equal(wrongCode.status, 400);
  const verified = await fetch(`${origin}/api/auth/verify`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ email: 'owner@example.test', code: verifyCode })
  });
  assert.equal(verified.status, 200);

  const login = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ identifier: 'owner', password: 'a-secure-test-password', adminCode: 'wrong-code' })
  });
  assert.equal(login.status, 401);
  const adminLogin = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ identifier: 'owner', password: 'a-secure-test-password', adminCode: 'test-secret-code' })
  });
  assert.equal(adminLogin.status, 200);
  assert.match(adminLogin.headers.get('set-cookie') || '', /egirl-session=.*HttpOnly/);
  const ownerCookie = adminLogin.headers.get('set-cookie').split(';', 1)[0];
  const adminHeaders = { ...headers, Cookie: ownerCookie };
  assert.equal((await fetch(`${origin}/admin.html`, { headers: { Cookie: ownerCookie } })).status, 404);
  const adminSettings = await fetch(`${origin}/api/admin/site-settings`, { headers: adminHeaders });
  assert.equal(adminSettings.status, 200);

  const updatedCatalog = await adminSettings.json();
  updatedCatalog.egirls.egirl12.lastName = 'Тестовая-Фамилия';
  const save = await fetch(`${origin}/api/admin/site-settings`, {
    method: 'PUT',
    headers: adminHeaders,
    body: JSON.stringify(updatedCatalog)
  });
  assert.equal(save.status, 200);
  const publicSettings = await fetch(`${origin}/api/site-settings`).then(response => response.json());
  assert.equal(publicSettings.egirls.egirl12.lastName, 'Тестовая-Фамилия');

  const uploaded = await fetch(`${origin}/api/admin/images/egirl12`, {
    method: 'POST',
    headers: { Origin: origin, Cookie: ownerCookie },
    body: (() => {
      const data = new FormData();
      data.append('image', new Blob([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' }), 'card.png');
      return data;
    })()
  });
  assert.equal(uploaded.status, 200);
  const imagePath = (await uploaded.json()).image;
  assert.equal((await fetch(`${origin}${imagePath}`)).status, 200);

  const logout = await fetch(`${origin}/api/auth/logout`, { method: 'POST', headers: adminHeaders });
  assert.equal(logout.status, 200);
  assert.equal((await fetch(`${origin}/api/admin/site-settings`, { headers: adminHeaders })).status, 401);

  const userRegistration = await fetch(`${origin}/api/auth/register`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ email: 'member@example.test', username: 'member', password: 'another-secure-password' })
  });
  assert.equal(userRegistration.status, 202);
  const unverifiedLogin = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ identifier: 'member', password: 'another-secure-password' })
  });
  assert.equal(unverifiedLogin.status, 403);
  assert.match((await unverifiedLogin.json()).error, /отправили новое письмо со ссылкой/);
  const memberVerificationLink = getVerificationLink(smtp.latestMessage());
  assert.ok(memberVerificationLink, 'unverified login resends a verification link');
  const linkVerification = await fetch(memberVerificationLink);
  assert.equal(linkVerification.status, 200);
  assert.match(await linkVerification.text(), /Почта подтверждена/);
  assert.equal((await fetch(memberVerificationLink)).status, 400, 'verification links are one-time use');
  const memberLogin = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ identifier: 'member@example.test', password: 'another-secure-password' })
  });
  assert.equal(memberLogin.status, 200);
  const memberCookie = memberLogin.headers.get('set-cookie').split(';', 1)[0];
  const memberAdminPage = await fetch(`${origin}/admin.html`, { headers: { Cookie: memberCookie } });
  assert.equal(memberAdminPage.status, 404);
  assert.equal((await fetch(`${origin}/api/admin/site-settings`, { headers: { Cookie: memberCookie } })).status, 403);

  smtp.rejectAuthentication(true);
  const failedEmail = await fetch(`${origin}/api/auth/register`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ email: 'mail-failure@example.test', username: 'mailfailure', password: 'a-secure-test-password' })
  });
  assert.equal(failedEmail.status, 503);
  assert.match((await failedEmail.json()).error, /Google.*пароль приложения Google/i);
});
