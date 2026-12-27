"""python -m unittest discover tests      mocked Plan, Microsoft and dashboard
With DASHBOARD_DIR=<coolify-telemetry/dashboard/server, patched and built> it also runs the real dashboard and an MQTT client."""
import json, os, socket, subprocess, sys, tempfile, threading, time, unittest, urllib.error, urllib.parse, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).parent
FEED = HERE.parent / 'feed.py'
PLAN_KEY, PUBLISH, READ, PUBLIC = 'plan-secret-1', 'p' * 40, 'r' * 40, 'u' * 40
LIST_ID = 'AAMk/list+one=='


class Mock(BaseHTTPRequestHandler):
    def log_message(self, *_): pass

    def reply(self, code, body=None, **headers):
        data = b'' if body is None else json.dumps(body).encode()
        self.send_response(code)
        for k, v in headers.items(): self.send_header(k.replace('_', '-'), v)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        s = self.server
        url = urllib.parse.urlsplit(self.path); q = dict(urllib.parse.parse_qsl(url.query))
        s.calls.append(('GET', url.path))
        if url.path.startswith('/v1.0/'):
            if s.graph_down: return self.reply(503, {}, Retry_After='1')
            if self.headers['Authorization'] != f'Bearer access-{s.issued}': return self.reply(401, {'error': 'secret title in error'})
            if url.path == '/v1.0/me/todo/lists':
                return self.reply(200, {'value': [{'id': LIST_ID, 'displayName': 'Σπίτι'}]})
            assert url.path == f"/v1.0/me/todo/lists/{urllib.parse.quote(LIST_ID, safe='')}/tasks", url.path
            assert q['$filter'] == "status ne 'completed'"
            return self.reply(200, {'value': [
                {'id': 'x' * 30, 'title': 'Γάλα', 'status': 'notStarted', 'importance': 'high', 'dueDateTime': {'dateTime': '2026-12-27T22:00:00.0000000', 'timeZone': 'UTC'}},
                {'id': 'y' * 30, 'title': 'T' * 200, 'status': 'inProgress', 'importance': 'normal', 'dueDateTime': {'dateTime': '2026-12-28T00:00:00.0000000', 'timeZone': 'UTC'}},
                {'id': 'z', 'title': 'No date', 'status': 'notStarted'}]})
        if self.headers['x-api-key'] != PLAN_KEY: return self.reply(401, {})
        if url.path == '/projects':
            return self.reply(200, [{'id': 1, 'ref': '1.AB', 'name': 'Alpha', 'archivedAt': None}, {'id': 2, 'ref': '1.OLD', 'name': 'Old', 'archivedAt': '2026-01-01'},
                                    {'id': 3, 'ref': '1.BIG', 'name': 'Big', 'archivedAt': None}])
        if url.path == '/issues':
            return self.reply(200, [
                {'id': 10, 'projectId': 1, 'identifier': 'AB-1', 'title': 'Later', 'columnId': 1, 'priority': None, 'dueDate': None, 'updatedAt': 'a'},
                {'id': 11, 'projectId': 1, 'identifier': 'AB-2', 'title': 'First', 'columnId': 2, 'priority': 'high', 'dueDate': '2026-12-30T00:00:00Z', 'updatedAt': 'a'},
                *({'id': 100 + i, 'projectId': 3, 'identifier': f'BIG-{i}', 'title': '😀' * 200, 'columnId': 1, 'priority': 'low', 'dueDate': None, 'updatedAt': 'a'} for i in range(130))])
        if url.path in ('/projects/1.AB', '/projects/1.BIG'):
            return self.reply(200, {'columns': [{'id': 1, 'name': 'To do ' + 'ω' * 60, 'stateType': 'unstarted'}, {'id': 2, 'name': 'Doing', 'stateType': 'started'}],
                                    'customFields': [{'fieldType': 'number', 'name': 'Work order'}] if url.path.endswith('AB') else []})
        if url.path in ('/issues/10', '/issues/11'):
            return self.reply(200, {'fields': [{'fieldType': 'number', 'name': 'Work order', 'value': 1}] if url.path.endswith('11') else []})
        self.reply(404, {})

    def do_POST(self):
        s = self.server
        raw = self.rfile.read(int(self.headers['Content-Length']))
        s.calls.append(('POST', self.path))
        if self.path.startswith('/api/phonebox/'):
            if self.headers['Authorization'] != 'Bearer ' + PUBLISH: return self.reply(401, {})
            assert len(raw) <= 65536
            s.values[urllib.parse.unquote(self.path[14:])] = json.loads(raw)
            return self.reply(204)
        f = dict(urllib.parse.parse_qsl(raw.decode()))
        if self.path == '/organizations/oauth2/v2.0/devicecode':
            assert f['scope'] == 'https://graph.microsoft.com/Tasks.Read offline_access'
            return self.reply(200, {'device_code': 'device-secret', 'user_code': 'ABCD-1234', 'verification_uri': 'https://microsoft.com/devicelogin', 'expires_in': 900, 'interval': 1})
        assert self.path == '/organizations/oauth2/v2.0/token', self.path
        if 'device_code' in f:
            s.polls += 1
            if s.polls < 3: return self.reply(400, {'error': 'authorization_pending', 'error_description': 'AADSTS70016: pending'})
        elif f['refresh_token'] != f'refresh-{s.issued}' or s.revoked:
            s.revoked = False
            return self.reply(400, {'error': 'invalid_grant', 'error_description': 'AADSTS700082: expired for someone@example.com'})
        s.issued += 1
        self.reply(200, {'access_token': f'access-{s.issued}', 'refresh_token': f'refresh-{s.issued}', 'expires_in': s.expires})


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0)); return s.getsockname()[1]


def wait_for(test, seconds=20):
    end = time.time() + seconds
    while time.time() < end:
        if test(): return
        time.sleep(.1)
    raise AssertionError('timed out')


class FeedTest(unittest.TestCase):
    def setUp(self):
        self.mock = m = ThreadingHTTPServer(('127.0.0.1', 0), Mock)
        m.calls, m.values, m.polls, m.issued, m.revoked, m.graph_down, m.expires = [], {}, 0, 0, False, False, 3600
        threading.Thread(target=m.serve_forever, daemon=True).start()
        self.folder = tempfile.TemporaryDirectory()
        self.data = Path(self.folder.name)
        base = f'http://127.0.0.1:{m.server_port}'
        self.env = {**os.environ, 'PYTHONIOENCODING': 'utf-8', 'DATA_DIR': self.folder.name, 'PLAN_API_URL': base, 'PLAN_API_KEY': PLAN_KEY, 'TODO_ENABLED': 'true',
                    'MS_GRAPH_URL': base, 'MS_LOGIN_URL': base, 'PUBLISH_URL': base, 'PUBLISH_KEY': PUBLISH, 'TZ': 'Europe/Athens', 'INTERVAL_SECONDS': '30'}
        self.process, self.lines = None, []

    def tearDown(self):
        self.end()
        self.mock.shutdown(); self.mock.server_close(); self.folder.cleanup()
        text = '\n'.join(self.lines)
        for secret in (PLAN_KEY, PUBLISH, READ, 'access-', 'refresh-', 'device-secret', 'Γάλα', 'First', 'Σπίτι', 'Alpha', 'someone@', 'secret title'):
            self.assertNotIn(secret, text)

    def start(self, **env):
        self.process = subprocess.Popen([sys.executable, FEED], env={**self.env, **env}, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding='utf-8')
        threading.Thread(target=lambda p: self.lines.extend(l.rstrip() for l in p.stdout), args=(self.process,), daemon=True).start()

    def end(self):
        if self.process:
            self.process.terminate(); self.process.wait(10); time.sleep(.2); self.process.stdout.close(); self.process = None

    def log(self): return '\n'.join(self.lines)

    def command(self, *args, **env):
        return subprocess.run([sys.executable, FEED, *args], env={**self.env, **env}, capture_output=True, text=True, encoding='utf-8')

    def test_everything(self):
        self.assertEqual(self.command('--health').returncode, 1)
        self.start()
        wait_for(lambda: len(self.mock.values) == 3)
        v = self.mock.values
        self.assertIn('open https://microsoft.com/devicelogin and enter ABCD-1234', self.log())
        self.assertEqual({k: x for k, x in v['plan-tasks.1.AB'].items()}, {'name': 'Alpha', 'order': 0, 'more': False, 'ttl': 180, 'tasks': [
            {'id': 'AB-2', 'title': 'First', 'state': 'started', 'column': 'Doing', 'priority': 'high', 'due': '2026-12-30', 'order': 1},
            {'id': 'AB-1', 'title': 'Later', 'state': 'unstarted', 'column': 'To do ' + 'ω' * 60, 'priority': None, 'due': None, 'order': None}]})
        self.assertTrue(v['plan-tasks.1.BIG']['more'])
        self.assertLess(len(v['plan-tasks.1.BIG']['tasks']), 120)   # cut to fit 64 KB
        todo = next(x for k, x in v.items() if k.startswith('ms-todo.'))
        self.assertEqual([t['due'] for t in todo['tasks']], ['2026-12-28', '2026-12-28', None])   # 22:00 UTC is midnight in Athens
        self.assertEqual(todo['tasks'][0], {'id': 'x' * 24, 'title': 'Γάλα', 'state': 'notStarted', 'important': True, 'due': '2026-12-28'})
        self.assertEqual(len(todo['tasks'][1]['title']), 120)
        self.assertEqual((self.data / 'todo-refresh-token').read_text(), 'refresh-1')
        self.assertEqual(self.command('--health').returncode, 0)
        rows = json.loads(self.command('--subscriptions').stdout)
        self.assertEqual({r['key'] for r in rows}, set(v))
        self.assertTrue(all(r['topic'] == 'phonebox/' + r['key'] for r in rows))
        # only reads from both sources
        self.assertTrue(all(m == 'GET' or p.startswith(('/api/phonebox/', '/organizations/oauth2/')) for m, p in self.mock.calls))

        # a restart needs no new sign-in and rotates the token
        self.end(); v.clear(); polls = self.mock.polls
        self.start()
        wait_for(lambda: len(v) == 3)
        self.assertEqual(self.mock.polls, polls)
        self.assertEqual((self.data / 'todo-refresh-token').read_text(), 'refresh-2')

        # a revoked sign-in asks again, by itself
        self.end(); v.clear(); self.mock.revoked = True; self.mock.polls = 0
        self.start()
        wait_for(lambda: len(v) == 3)
        self.assertIn('no longer accepted (AADSTS700082)', self.log())

    def test_one_source_down_does_not_stop_the_other(self):
        (self.data / 'todo-refresh-token').write_text('refresh-0')
        self.mock.graph_down = True
        self.start()
        wait_for(lambda: len(self.mock.values) == 2 and 'To Do: not sent: Microsoft Graph answered 503' in self.log())

    def test_bad_settings(self):
        for env in ({'PUBLISH_KEY': 'short'}, {'PUBLISH_URL': 'http://example.com'}, {'PLAN_API_URL': ''}, {'TZ': 'No/Where'}, {'PLAN_API_KEY': '', 'TODO_ENABLED': 'false'}):
            result = self.command(**env)
            self.assertEqual(result.returncode, 1, env)
            self.assertNotIn('Traceback', result.stderr)

    @unittest.skipUnless(os.environ.get('DASHBOARD_DIR'), 'DASHBOARD_DIR is not set')
    def test_mqtt_round_trip(self):
        folder, port, data = os.environ['DASHBOARD_DIR'], free_port(), tempfile.TemporaryDirectory()
        env = {**os.environ, 'PORT': str(port), 'DATA_DIR': data.name, 'SERVERS': '[]', 'PUBLIC_API_KEY': PUBLIC, 'PHONEBOX_PUBLISH_KEY': PUBLISH, 'PHONEBOX_READ_KEY': READ}
        base, clients = f'http://127.0.0.1:{port}', []
        def post(key, body, token=PUBLISH):
            req = urllib.request.Request(f'{base}/api/phonebox/{key}', body, {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token})
            try: return urllib.request.urlopen(req).status
            except urllib.error.HTTPError as e:
                with e: return e.code
        def client(password, *topics):
            p = subprocess.Popen(['node', HERE / 'mqtt_client.js', folder, str(port), *topics], env={**os.environ, 'MQTT_PASSWORD': password}, stdout=subprocess.PIPE, text=True, encoding='utf-8')
            events = []; clients.append(p)
            threading.Thread(target=lambda: events.extend(map(json.loads, p.stdout)), daemon=True).start()
            return events
        def values(events): return {e['topic']: e for e in events if e['event'] == 'publish'}
        with open(Path(data.name) / 'log', 'w+', encoding='utf-8') as log:
            dashboard = subprocess.Popen(['node', 'dist/index.js'], cwd=folder, env=env, stdout=log, stderr=log)
            try:
                def up():
                    try: return urllib.request.urlopen(base + '/api/health').status == 200
                    except OSError: return False
                wait_for(up)
                (self.data / 'todo-refresh-token').write_text('refresh-0')
                topics = ['telemetry/servers', 'phonebox/plan-tasks.1.AB', 'phonebox/plan-tasks.1.BIG']
                early = client(READ, *topics)
                wait_for(lambda: any(e['event'] == 'suback' for e in early))
                self.start(PUBLISH_URL=base)
                wait_for(lambda: len(values(early)) == 3)
                got = values(early)['phonebox/plan-tasks.1.AB']
                self.assertEqual((got['value']['tasks'][0]['title'], got['value']['ttl'], got['retain']), ('First', 180, False))
                self.assertLessEqual(values(early)['phonebox/plan-tasks.1.BIG']['bytes'], 65536)
                rows = json.loads(self.command('--subscriptions').stdout)
                self.assertEqual(len(rows), 3)
                late = client(READ, *(r['topic'] for r in rows))   # arrives later: gets the kept values, To Do too
                wait_for(lambda: len(values(late)) == 3)
                self.assertTrue(all(e['retain'] for e in values(late).values()))

                public = client(PUBLIC, *topics, 'phonebox/#', '#')   # the shared key sees only the servers
                wait_for(lambda: values(public))
                self.assertEqual(next(e for e in public if e['event'] == 'suback')['granted'], [0, 128, 128, 128, 128])
                wrong = client('x' * 40, *topics)
                wait_for(lambda: wrong and wrong[-1]['event'] == 'close')
                self.assertEqual(wrong[0], {'event': 'connack', 'code': 4})
                self.assertEqual(post('plan-tasks.1.AB', b'{"tasks":[]}', READ), 401)
                self.assertEqual(post('plan-tasks.1.AB', b'{"tasks":[]}', PUBLIC), 401)
                self.assertEqual(post('coolify-servers', b'{"tasks":[]}'), 400)
                self.assertEqual(post('plan-tasks.1.AB', b'{"tasks":["' + b'a' * 70000 + b'"]}'), 413)
                self.assertEqual(post('plan-tasks.1.AB', b'{"tasks":[],"ttl":1}'), 204)
                wait_for(lambda: values(late)['phonebox/plan-tasks.1.AB']['value']['tasks'] == [])
                time.sleep(1.2)
                gone = client(READ, 'phonebox/plan-tasks.1.AB')   # past its ttl it is not given any more
                wait_for(lambda: any(e['event'] == 'suback' for e in gone)); time.sleep(.5)
                self.assertEqual(values(gone), {})
                self.assertEqual(set(values(public)), {'telemetry/servers'})
                log.seek(0); text = log.read()
                for secret in (PUBLISH, READ, PUBLIC, 'First', 'Γάλα'): self.assertNotIn(secret, text)
            finally:
                for p in clients: p.kill(); p.wait(); p.stdout.close()
                self.end(); dashboard.kill(); dashboard.wait()
        data.cleanup()


if __name__ == '__main__':
    unittest.main()
