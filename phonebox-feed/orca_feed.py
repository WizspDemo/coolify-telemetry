"""Sends the agents of an Orca server to PhoneBox, through the telemetry dashboard. Runs on the server that hosts Orca.

It asks the running Orca container for `orca worktree ps` every 30 seconds and changes nothing in it. It sends names and
states, never the conversation. PUBLISH_URL and PUBLISH_KEY come from the environment (see orca-feed.service).
"""
import json, os, re, subprocess, time, urllib.request

URL, KEY = os.environ['PUBLISH_URL'].strip().rstrip('/'), os.environ['PUBLISH_KEY'].strip()
if not URL.startswith('https://') or len(KEY) < 32:
    raise SystemExit('PUBLISH_URL must be https and PUBLISH_KEY at least 32 characters')
STATES = {'working': 'work', 'blocked': 'wait', 'waiting': 'wait'}


class NoRedirect(urllib.request.HTTPRedirectHandler):   # a redirect would carry the key to another host
    def redirect_request(self, *_):
        return None


opener = urllib.request.build_opener(NoRedirect)


def run(*command):
    return subprocess.run(command, capture_output=True, timeout=25, check=True).stdout.decode('utf-8', 'replace')


def agents():
    names = [n for n in run('docker', 'ps', '--format', '{{.Names}}').split() if re.fullmatch(r'orca-[a-z0-9]{20,}-.+', n)]
    if not names:
        raise RuntimeError('the Orca container is not running')
    found = []
    for w in json.loads(run('docker', 'exec', names[0], 'orca', 'worktree', 'ps', '--json'))['result']['worktrees']:
        for a in [] if w.get('isArchived') else w.get('agents') or []:
            title = (a.get('activity') or {}).get('title')
            title = a.get('taskTitle') or (title if title != 'Home' else '') or a.get('conversationName') or w.get('displayName')
            found.append({'name': re.sub(r'\s+', ' ', str(title or 'agent')).strip()[:120], 'state': STATES.get(a.get('state'), 'done'),
                          'project': str(w.get('repo') or w.get('displayName') or '')[:60], 'tree': str(w.get('displayName') or '')[:60],
                          'type': str(a.get('agentType') or '')[:20], 'where': 'server', 'since': int(a.get('stateStartedAt') or a.get('updatedAt') or 0)})
    order = {'wait': 0, 'work': 1, 'done': 2}
    return sorted(found, key=lambda a: (order[a['state']], -a['since']))[:60]


last = None
while True:
    try:
        body = json.dumps({'agents': agents(), 'ttl': 180}, ensure_ascii=False).encode()
        opener.open(urllib.request.Request(URL + '/api/phonebox/orca-server', body, {
            'Content-Type': 'application/json', 'Authorization': 'Bearer ' + KEY, 'User-Agent': 'phonebox-feed'}), timeout=20).close()
        result = 'sent'
    except Exception as e:   # only the type: a text could hold a title
        result = f'not sent: {type(e).__name__} {getattr(e, "code", "")}'.strip()
    if result != last:
        print(result, flush=True)
        last = result
    time.sleep(30)
