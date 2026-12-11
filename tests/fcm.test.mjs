import assert from 'node:assert/strict';
import { once } from 'node:events';
import { generateKeyPairSync, verify } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';

const cli = process.argv[2] ? resolve(process.argv[2]) : 'joss';
const work = await mkdtemp(join(tmpdir(), 'joss-notify-'));
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const project = 'test-project';
const token = 'fixture-access-token';
let requestError;
let oauthCount = 0;
let sendCount = 0;
let topicCount = 0;
const server = createServer(async (req, res) => {
    try {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/token') {
            oauthCount++;
            const params = new URLSearchParams(raw);
            assert.equal(params.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
            const [header, claims, signature] = params.get('assertion').split('.');
            const decode = part => JSON.parse(Buffer.from(part, 'base64url'));
            assert.equal(decode(header).alg, 'RS256');
            assert.equal(decode(claims).aud, origin + '/token');
            assert.equal(decode(claims).scope, 'https://www.googleapis.com/auth/firebase.messaging');
            assert.equal(decode(claims).iss, 'fixture@example.test');
            assert.equal(decode(claims).exp - decode(claims).iat, 3600);
            assert.ok(verify('RSA-SHA256', Buffer.from(header + '.' + claims), publicKey, Buffer.from(signature, 'base64url')));
            return res.end(JSON.stringify({ access_token: token }));
        }
        assert.equal(req.url, '/v1/projects/' + project + '/messages:send');
        assert.equal(req.headers.authorization, 'Bearer ' + token);
        const { message } = JSON.parse(raw);
        assert.equal(message.notification.title, 'Aviso');
        assert.equal(message.notification.body, 'Mensaje');
        assert.equal(message.data.attempt, '4');
        assert.equal(message.data.app, 'fixture');
        sendCount++;
        if (message.topic) {
            assert.equal(message.topic, 'news');
            topicCount++;
        }
        if (message.token === 'expired-device') {
            res.statusCode = 404;
            return res.end(JSON.stringify({ error: { details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }] } }));
        }
        if (message.token === 'provider-error') {
            res.statusCode = 503;
            return res.end('{}');
        }
        return res.end(JSON.stringify({ name: 'projects/' + project + '/messages/fixture' }));
    } catch (error) {
        requestError = error;
        res.statusCode = 500;
        res.end('{}');
    }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;

async function run(command, args) {
    const child = spawn(command, args, { cwd: work, signal: AbortSignal.timeout(45000) });
    let output = '';
    child.stdout.on('data', chunk => output += chunk);
    child.stderr.on('data', chunk => output += chunk);
    const [code] = await once(child, 'close');
    assert.equal(code, 0, output);
    return output;
}

try {
    const source = await readFile(new URL('../src/plugin.joss', import.meta.url), 'utf8');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    await writeFile(join(work, 'key.json'), JSON.stringify({ client_email: 'fixture@example.test', private_key: pem }));
    await writeFile(join(work, 'main.joss'), source + `
var $worker = async {
mixed $account = JSON::parse(strval(file_get_contents("key.json")))
string $oauth = "${origin}/token"
string $assertion = NotifyFcmTransport::assertion($account, $oauth)
map $exchange = NotifyFcmTransport::exchange($oauth, $assertion)
(!$exchange["ok"]) ? { throw "OAuth failed" }
string $endpoint = "${origin}/v1/projects/test-project/messages:send"
map $payload = {
    "apps": ["fixture"], "type": "push", "title": "Aviso", "message": "Mensaje",
    "tokens": ["valid-device", "expired-device"], "segment": "", "data": {"attempt": 4}
}
map $partial = NotifyFcmTransport::send($endpoint, strval($exchange["access_token"]), $payload)
(!$partial["ok"] || $partial["success_count"] != 1 || $partial["results"][1]["code"] != "UNREGISTERED") ? {
    throw "Incorrect partial delivery"
}
$payload["tokens"] = ["provider-error"]
map $failed = NotifyFcmTransport::send($endpoint, strval($exchange["access_token"]), $payload)
($failed["ok"] || $failed["sent"] || $failed["success_count"] != 0) ? {
    throw "Incorrect failure result"
}
$payload["tokens"] = []
$payload["segment"] = "/topics/news"
map $topic = NotifyFcmTransport::send($endpoint, strval($exchange["access_token"]), $payload)
(!$topic["ok"] || $topic["success_count"] != 1) ? { throw "Incorrect topic delivery" }
return true
}
(!await($worker)) ? { throw "FCM worker failed" }
print("FCM regression passed")
`);
    assert.match(await run(cli, ['run', 'main.joss']), /FCM regression passed/);
    const binary = join(work, process.platform === 'win32' ? 'probe.exe' : 'probe');
    await run(cli, ['build', 'main.joss', '-o', binary]);
    assert.match(await run(binary, []), /FCM regression passed/);
    if (requestError) throw requestError;
    assert.equal(oauthCount, 2);
    assert.equal(sendCount, 8);
    assert.equal(topicCount, 2);
} finally {
    server.closeAllConnections();
    server.close();
    await rm(work, { recursive: true });
}
