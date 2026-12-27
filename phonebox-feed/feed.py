"""Sends the open tasks of It's a Plan and Microsoft To Do to PhoneBox, from a server.

    python feed.py                   runs until it is stopped
    python feed.py --subscriptions   prints the PhoneBox MQTT rows for the values sent so far
    python feed.py --health          exit code 0 while the service works (the container's health check)

It only reads from both services, and it opens no port. Every value goes to the telemetry dashboard, which passes it on
to PhoneBox over MQTT. Settings come from the environment: see README.md.
"""
import hashlib, json, os, re, signal, sys, threading, time
import urllib.error, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, time as clock, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

GRAPH_CLI = '14d82eec-204b-4c2f-b7e8-296a70dab67e'   # Microsoft Graph Command Line Tools, Microsoft's own public client
SCOPE = 'https://graph.microsoft.com/Tasks.Read offline_access'
MAX_TASKS = 120            # per project or list
MAX_BYTES = 64 * 1024      # PhoneBox drops a larger value
ISSUE_LIMIT = 500
TOPIC = 'phonebox/'        # + the key; the dashboard uses the same
KEY = re.compile(r'(plan-tasks|ms-todo)\.[A-Za-z0-9_.-]+')

stop = threading.Event()


class Problem(Exception):
    """Its text is safe to log: no titles, tokens or addresses."""
    def __init__(self, text, wait=0):
        super().__init__(text)
        self.wait = wait


class SignInNeeded(Exception):
    pass


def say(text):
    print(f'{datetime.now(timezone.utc):%Y-%m-%d %H:%M} {text}', flush=True)


# --- settings ---

def address(name, default=None):
    value = os.environ.get(name, '').strip().rstrip('/') or default
    if not value:
        raise SystemExit(f'{name} is not set')
    parts = urllib.parse.urlsplit(value)
    # Plain http only inside this computer or a Docker network, where names have no dot.
    if parts.scheme != 'https' and not (parts.scheme == 'http' and parts.hostname and ('.' not in parts.hostname or parts.hostname == '127.0.0.1')):
        raise SystemExit(f'{name} must be an https:// address')
    return value


class Settings:
    def __init__(self):
        env = lambda name, default='': os.environ.get(name, '').strip() or default
        self.data = Path(env('DATA_DIR', '/data'))
        self.plan_key = env('PLAN_API_KEY')
        self.todo = env('TODO_ENABLED', 'true').lower() in ('1', 'true', 'yes')
        if not self.plan_key and not self.todo:
            raise SystemExit('Nothing to do: set PLAN_API_KEY or TODO_ENABLED=true')
        self.plan_api = address('PLAN_API_URL') if self.plan_key else None
        self.graph = address('MS_GRAPH_URL', 'https://graph.microsoft.com')
        self.login = address('MS_LOGIN_URL', 'https://login.microsoftonline.com') + f"/{env('MS_TENANT', 'organizations')}/oauth2/v2.0"
        self.client = env('MS_CLIENT_ID', GRAPH_CLI)
        self.publish_url = address('PUBLISH_URL')
        self.publish_key = env('PUBLISH_KEY')
        if len(self.publish_key) < 32:
            raise SystemExit('PUBLISH_KEY is missing or shorter than 32 characters')
        try:
            self.every = max(30, int(env('INTERVAL_SECONDS', '60')))
            self.zone = ZoneInfo(env('TZ', 'UTC'))
        except (ValueError, KeyError):
            raise SystemExit('INTERVAL_SECONDS must be a number and TZ a zone such as Europe/Athens') from None
        self.ttl = max(180, self.every * 3)

    def sources(self):
        return (['plan'] if self.plan_key else []) + (['todo'] if self.todo else [])


def save_private(path, text):
    """Only this user can read the file, and a crash leaves either the old one or the new one."""
    new = path.with_name(f'{path.name}.new')
    new.unlink(missing_ok=True)
    with open(os.open(new, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w', encoding='utf-8') as file:
        file.write(text)
        file.flush()
        os.fsync(file.fileno())
    new.replace(path)


# --- requests ---

class NoRedirect(urllib.request.HTTPRedirectHandler):   # a redirect would carry a key to another host
    def redirect_request(self, *_):
        return None


opener = urllib.request.build_opener(NoRedirect)


def request(where, url, headers=None, data=None):
    req = urllib.request.Request(url, data, {'User-Agent': 'phonebox-feed', **(headers or {})})
    try:
        with opener.open(req, timeout=30) as answer:
            body = answer.read()
        return json.loads(body) if body.strip() else None
    except urllib.error.HTTPError as e:
        wait = e.headers.get('Retry-After', '')
        problem = Problem(f'{where} answered {e.code}', min(int(wait), 900) if wait.isdigit() else 0)
        problem.code, problem.body = e.code, e.read(20_000)
        raise problem from None
    except ValueError:
        raise Problem(f'{where} did not answer with JSON') from None
    except OSError as e:
        reason = getattr(e, 'reason', e)
        raise Problem(f'{where} could not be reached ({type(reason).__name__})') from None


def shorten(text, size=120):
    text = str(text or '')
    return text if len(text) <= size else text[:size - 1] + '…'


class Publisher:
    def __init__(self, settings):
        self.settings, self.lock = settings, threading.Lock()
        self.file = settings.data / 'sent.json'
        try:
            self.sent = json.loads(self.file.read_text('utf-8'))
        except (OSError, ValueError):
            self.sent = {}

    def send(self, key, name, order, tasks, more):
        if not KEY.fullmatch(key) or len(key) > 64:
            raise Problem('a project code cannot be a PhoneBox key')
        while True:
            body = json.dumps({'name': name or '', 'order': order, 'more': more, 'tasks': tasks, 'ttl': self.settings.ttl},
                              ensure_ascii=False, separators=(',', ':')).encode()
            if len(body) <= MAX_BYTES:
                break
            tasks, more = tasks[:len(tasks) * 9 // 10], True
        request('the dashboard', f'{self.settings.publish_url}/api/phonebox/{urllib.parse.quote(key)}',
                {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + self.settings.publish_key}, body)
        with self.lock:
            if self.sent.get(key) != name:
                self.sent[key] = name
                save_private(self.file, json.dumps(self.sent, ensure_ascii=False))
                say(f'A new value is sent: see --subscriptions ({len(self.sent)} in all)')


# --- It's a Plan ---

def is_work_order(field):
    return field['fieldType'] == 'number' and field['name'].strip().lower().startswith('work order')


class Plan:
    name = 'Plan'

    def __init__(self, settings, publisher):
        self.settings, self.publisher = settings, publisher
        self.work_orders = {}   # issue id: (updatedAt, when it was read, number)

    def get(self, path):
        return request('Plan', self.settings.plan_api + path, {'x-api-key': self.settings.plan_key})

    def read_work_orders(self, issues):
        """The lists do not carry custom fields, so each task is read once, then again when it changed or after 10 minutes."""
        def read(issue):
            known = self.work_orders.get(issue['id'])
            if not known or known[0] != issue['updatedAt'] or time.monotonic() - known[1] > 600:
                fields = self.get(f"/issues/{issue['id']}")['fields']
                number = next((f['value'] for f in fields if is_work_order(f)), None)
                self.work_orders[issue['id']] = (issue['updatedAt'], time.monotonic(), number)

        with ThreadPoolExecutor(4) as pool:
            list(pool.map(read, issues))

    def update(self):
        projects = self.get('/projects')
        # Of every project at once: the API has no project filter here.
        issues = self.get(f'/issues?stateTypes=started,unstarted,backlog&limit={ISSUE_LIMIT}')
        current = {i['id'] for i in issues}
        self.work_orders = {k: v for k, v in self.work_orders.items() if k in current}
        rank = {'started': 0, 'unstarted': 1, 'backlog': 2}
        for order, project in enumerate(p for p in projects if not p.get('archivedAt')):
            details = self.get(f"/projects/{urllib.parse.quote(project['ref'])}")
            columns = {c['id']: c for c in details['columns']}
            own = [i for i in issues if i['projectId'] == project['id']]
            numbered = any(is_work_order(f) for f in details.get('customFields') or [])
            if numbered:
                self.read_work_orders(own)
            tasks = []
            for issue in own:
                column = columns.get(issue['columnId'], {})
                tasks.append({'id': issue['identifier'], 'title': shorten(issue['title']), 'state': column.get('stateType', ''),
                              'column': column.get('name', ''), 'priority': issue.get('priority'),
                              'due': (issue.get('dueDate') or '')[:10] or None,
                              'order': self.work_orders[issue['id']][2] if numbered else None})
            tasks.sort(key=lambda t: (t['order'] is None, t['order'] or 0, rank.get(t['state'], 3)))
            self.publisher.send(f"plan-tasks.{project['ref']}", project['name'], order, tasks[:MAX_TASKS],
                                len(tasks) > MAX_TASKS or len(issues) >= ISSUE_LIMIT)


# --- Microsoft To Do ---

class ToDo:
    name = 'To Do'

    def __init__(self, settings, publisher):
        self.settings, self.publisher = settings, publisher
        self.file = settings.data / 'todo-refresh-token'
        self.refresh = self.file.read_text('utf-8') if self.file.exists() else ''
        self.access, self.until = '', 0

    def login(self, path, **fields):
        """The answer, or the error code Microsoft gave. Its descriptions can hold account names, so they are not logged."""
        data = urllib.parse.urlencode({'client_id': self.settings.client, **fields}).encode()
        try:
            return request('Microsoft sign-in', f'{self.settings.login}/{path}', data=data), None
        except Problem as e:
            if getattr(e, 'code', 0) not in (400, 401):
                raise
            try:
                answer = json.loads(e.body)
                number = re.search(r'AADSTS\d+', str(answer.get('error_description')))
                return answer['error'], number[0] if number else 'no number'
            except (ValueError, KeyError, AttributeError, TypeError):
                raise e from None

    def keep(self, answer):
        self.access, self.until = answer['access_token'], time.monotonic() + int(answer['expires_in']) - 300
        if answer.get('refresh_token'):   # Microsoft gives a new one each time
            self.refresh = answer['refresh_token']
            save_private(self.file, self.refresh)

    def renew(self):
        if not self.refresh:
            raise SignInNeeded
        answer, number = self.login('token', grant_type='refresh_token', refresh_token=self.refresh, scope=SCOPE)
        if number:
            if answer in ('invalid_grant', 'interaction_required'):
                say(f'To Do: the saved sign-in is no longer accepted ({number})')
                raise SignInNeeded
            raise Problem(f'Microsoft sign-in refused: {answer} ({number})')
        self.keep(answer)

    def sign_in(self):
        """Device code: the person enters a short code on Microsoft's page, on any device."""
        start, number = self.login('devicecode', scope=SCOPE)
        if number:
            raise Problem(f'Microsoft gave no sign-in code: {start} ({number})', 600)
        say(f"To Do needs a sign-in: open {start['verification_uri']} and enter {start['user_code']} "
            f"(valid for {int(start['expires_in']) // 60} minutes, then a new code appears here)")
        pause, end = int(start.get('interval', 5)), time.monotonic() + int(start['expires_in'])
        while time.monotonic() < end and not stop.wait(pause):
            try:
                answer, number = self.login('token', grant_type='urn:ietf:params:oauth:grant-type:device_code', device_code=start['device_code'])
            except Problem:   # a network failure: the code is still good
                alive(self.settings, 'todo')
                continue
            alive(self.settings, 'todo')
            if not number:
                self.keep(answer)
                say('To Do: signed in')
                return True
            if answer == 'slow_down':
                pause += 5
            elif answer == 'expired_token':
                return False
            elif answer != 'authorization_pending':
                raise Problem(f'the sign-in was refused: {answer} ({number})', 600)
        return False

    def get(self, path):
        try:
            return request('Microsoft Graph', f'{self.settings.graph}/v1.0/me/todo/lists{path}', {'Authorization': 'Bearer ' + self.access})
        except Problem as e:
            if getattr(e, 'code', 0) == 401:
                self.until = 0   # a new token next time
            raise

    def due_day(self, due):
        if not due:
            return None
        moment = datetime.fromisoformat(due['dateTime'][:19])
        # Midnight is the day itself; another time is local midnight written in UTC.
        if moment.time() != clock.min:
            moment = moment.replace(tzinfo=timezone.utc).astimezone(self.settings.zone)
        return moment.strftime('%Y-%m-%d')

    def update(self):
        if not self.access or time.monotonic() > self.until:
            try:
                self.renew()
            except SignInNeeded:
                if not self.sign_in():
                    return False
        for order, group in enumerate(self.get('?$top=100')['value']):
            query = urllib.parse.urlencode({'$filter': "status ne 'completed'", '$top': MAX_TASKS}, quote_via=urllib.parse.quote)
            answer = self.get(f"/{urllib.parse.quote(group['id'], safe='')}/tasks?{query}")
            tasks = [{'id': t['id'][-24:], 'title': shorten(t['title']), 'state': t['status'],
                      'important': t.get('importance') == 'high', 'due': self.due_day(t.get('dueDateTime'))} for t in answer['value']]
            # List ids are too long for a PhoneBox key.
            key = 'ms-todo.' + hashlib.sha256(group['id'].encode()).hexdigest()[:16]
            self.publisher.send(key, group['displayName'], order, tasks, '@odata.nextLink' in answer)


# --- running ---

def alive(settings, source):
    (settings.data / f'alive-{source}').touch()


def healthy(settings):
    """True while each source's loop turns. A service that is down, or a sign-in that is missing, is not a reason to restart."""
    limit = time.time() - max(1200, settings.every * 3)   # a round can wait 15 minutes when a service asks for it
    files = [settings.data / f'alive-{s}' for s in settings.sources()]
    return all(f.exists() and f.stat().st_mtime > limit for f in files)


def run(settings, source, job):
    last = None
    while not stop.is_set():
        wait = settings.every
        try:
            alive(settings, source)
            result = 'waiting for the sign-in' if job.update() is False else 'sent'
            if result != 'sent':
                wait = 1
        except Problem as e:
            result, wait = f'not sent: {e}', max(wait, e.wait)
        except Exception as e:   # unexpected data: only its type, because its text can hold a title
            result = f'not sent: {type(e).__name__} at line {e.__traceback__.tb_lineno}'
        if result != last:
            say(f'{job.name}: {result}')
            last = result
        stop.wait(wait)


def main():
    if sys.argv[1:] not in ([], ['--subscriptions'], ['--health']):
        raise SystemExit(__doc__)
    settings = Settings()
    if sys.argv[1:] == ['--health']:
        sys.exit(0 if healthy(settings) else 1)
    publisher = Publisher(settings)
    if sys.argv[1:] == ['--subscriptions']:
        for key, name in sorted(publisher.sent.items()):
            print(f'# {name}', file=sys.stderr)
        print(json.dumps([{'topic': TOPIC + key, 'key': key, 'field': '', 'unit': ''} for key in sorted(publisher.sent)], indent=2))
        return
    try:
        for source in settings.sources():
            alive(settings, source)
    except OSError:
        raise SystemExit(f'{settings.data} is not writable by this user: the volume must belong to user 10001') from None
    for sign in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sign, lambda *_: stop.set())
    say(f"Reading {' and '.join(settings.sources())} every {settings.every} seconds")
    jobs = {'plan': Plan, 'todo': ToDo}
    for source in settings.sources():
        threading.Thread(target=run, args=(settings, source, jobs[source](settings, publisher)), daemon=True).start()
    while not stop.wait(1):
        pass
    say('Stopped')


if __name__ == '__main__':
    main()
