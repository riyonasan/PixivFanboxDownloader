"""Creator imports. The HTTP thread owns the plan. Receipts and FIFO own the bytes."""
from collections import Counter
import hashlib
import json
import re
import time
import uuid

from service import Rejected
from fifo import Held, Unavailable, validate_spec

KINDS = {'image', 'zip', 'video', 'music', 'ps', 'text', 'other'}
STAGES = ('listing', 'preview', 'delta', 'running')
ISSUES = {'auth', 'restricted', 'rate', 'daily', 'capacity', 'changed',
          'timeout', 'missing', 'network', 'invalid', 'page', 'transfer'}
LEASE_MS = 120_000
VERSION = 1


def require(condition, message='Invalid import request', status=400):
    if not condition:
        raise Rejected(message, status)


def matches(value, pattern):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)


def receipt_id(post, file_id):
    return hashlib.sha256((post+'\0'+file_id).encode()).hexdigest()


def check_request(req, validate_config):
    require(isinstance(req, dict) and set(req) == {
        'id', 'revision', 'profile', 'kinds', 'scope', 'from', 'until', 'postId', 'watch'})
    require(matches(req['id'], r'[a-f0-9]{32}') and matches(req['revision'], r'[a-f0-9]{64}'))
    validate_config({'settings': {}, 'profiles': [req['profile']]})
    require(req['profile']['free'] or req['profile']['pay'])
    kinds = req['kinds']
    require(isinstance(kinds, list) and 0 < len(kinds) <= len(KINDS)
            and all(isinstance(x, str) and x in KINDS for x in kinds)
            and len(set(kinds)) == len(kinds))
    scope = req['scope']
    require(scope in ('all', 'range', 'one', 'none') and req['watch'] in ('keep', 'enable', 'disable'))
    require(scope != 'none' or req['watch'] != 'keep')
    require(req['watch'] != 'disable' or scope == 'none')
    require(matches(req['postId'], r'[0-9]{1,30}') if scope == 'one' else req['postId'] is None)
    if scope == 'range':
        require(all(type(req[k]) is int for k in ('from', 'until'))
                and 0 <= req['from'] < req['until'] < 2**53)
    else:
        require(req['from'] is None and req['until'] is None)


class Imports:
    def __init__(self, storage, validate_config):
        self.store = storage
        self.db = storage.db
        self.validate_config = validate_config
        self.clock = lambda: int(time.time()*1000)
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS creator_rules (
                creator TEXT PRIMARY KEY, since_ms INTEGER NOT NULL, kinds TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS import_jobs (
                id TEXT PRIMARY KEY, creator TEXT NOT NULL, spec TEXT NOT NULL,
                created INTEGER NOT NULL, confirmed INTEGER, phase TEXT NOT NULL,
                preferences TEXT NOT NULL,
                page INTEGER NOT NULL DEFAULT 0, anchor TEXT, selected INTEGER DEFAULT 0,
                pause TEXT, updated INTEGER NOT NULL,
                lease TEXT, lease_until INTEGER, active_post TEXT,
                attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
                progress TEXT, last_error TEXT);
            CREATE INDEX IF NOT EXISTS import_author ON import_jobs(creator,created);
            CREATE TABLE IF NOT EXISTS import_posts (
                job TEXT NOT NULL, post TEXT NOT NULL, state TEXT NOT NULL,
                published INTEGER, reason TEXT, PRIMARY KEY(job,post));
            CREATE INDEX IF NOT EXISTS import_posts_work ON import_posts(job,state);
            CREATE TABLE IF NOT EXISTS import_files (
                job TEXT NOT NULL, post TEXT NOT NULL, file_id TEXT NOT NULL,
                receipt TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
                size INTEGER, state TEXT NOT NULL, reason TEXT,
                PRIMARY KEY(job,post,file_id));
            CREATE INDEX IF NOT EXISTS import_file_key ON import_files(receipt);
            CREATE INDEX IF NOT EXISTS import_lookup ON import_files(state,job,post);
            CREATE TABLE IF NOT EXISTS eagle_rechecks (receipt TEXT PRIMARY KEY);
        ''')

    def one(self, query, *args):
        return self.db.execute(query, args).fetchone()

    def get(self, key):
        require(matches(key, r'[a-f0-9]{32}'))
        job = self.one('SELECT * FROM import_jobs WHERE id=?', key)
        require(job is not None, 'Import not found', 404)
        return job

    def state(self, name, default=None):
        row = self.one('SELECT value FROM runtime_state WHERE name=?', name)
        return row[0] if row else default

    def set_state(self, name, value):
        self.db.execute('INSERT OR REPLACE INTO runtime_state VALUES (?,?)', (name, value))

    def rules(self):
        return {r['creator']: {'since': r['since_ms'], 'kinds': json.loads(r['kinds'])}
                for r in self.db.execute('SELECT * FROM creator_rules')}

    def configure(self, value, expected=None):
        """Called within the same transaction as confirmation. Preserve unaffected rules."""
        current = self.store.config()
        if expected is not None or self.state('managed_config'):
            require(expected == current['revision'], 'Configuration changed. Refresh the manager.', 409)
        body = self.validate_config(value)
        keep = {p['creatorId'] for p in value['profiles']}
        for creator in self.rules().keys() - keep:
            self.db.execute('DELETE FROM creator_rules WHERE creator=?', (creator,))
        rules = self.rules()
        revision = hashlib.sha256((body+(encode(rules) if rules else '')).encode()).hexdigest()
        self.db.execute('''INSERT INTO configuration VALUES (1,?,?) ON CONFLICT(singleton)
                           DO UPDATE SET revision=excluded.revision,body=excluded.body''', (revision, body))

    def apply_watch(self, request, now):
        config = self.store.config()
        require(request['revision'] == config['revision'], 'Configuration changed. Preview again.', 409)
        if request['watch'] == 'keep':
            return
        value = config['value']
        profile = request['profile']
        creator = profile['creatorId']
        previous = next((i for i, p in enumerate(value['profiles']) if p['creatorId'] == creator), None)
        if request['watch'] == 'disable':
            require(previous is not None, 'Creator is not enabled', 409)
            value['profiles'].pop(previous)
        else:
            if previous is None:
                value['profiles'].append(profile)
            else:
                value['profiles'][previous] = profile
            self.db.execute('''INSERT INTO creator_rules VALUES (?,?,?) ON CONFLICT(creator)
                DO UPDATE SET kinds=excluded.kinds''', (creator, now if previous is None else 0, encode(request['kinds'])))
        self.set_state('managed_config', '1')
        self.configure(value, request['revision'])

    def create(self, request):
        check_request(request, self.validate_config)
        key, spec = request['id'], encode(request)
        existing = self.one('SELECT spec FROM import_jobs WHERE id=?', key)
        if existing:
            require(existing[0] == spec, 'Request ID already used', 409)
            return {'id': key}
        config = self.store.config()
        require(request['revision'] == config['revision'], 'Configuration changed', 409)
        require(self.clock()-int(self.state('import_heartbeat', '0')) <= 180_000,
                'Collector has not checked in', 503)
        phase = {'none': 'ready', 'one': 'preview'}.get(request['scope'], 'listing')
        now = self.clock()
        self.db.execute('INSERT INTO import_jobs(id,creator,spec,created,phase,updated,preferences) VALUES (?,?,?,?,?,?,?)',
                        (key, request['profile']['creatorId'], spec, now, phase, now, encode(config['value']['settings'])))
        if request['scope'] == 'one':
            self.db.execute("INSERT INTO import_posts VALUES (?,?,'inspect',NULL,NULL)", (key, request['postId']))
        return {'id': key}

    def action(self, body):
        require(set(body) <= {'id', 'action', 'only', 'receipt'})
        key, action = body.get('id'), body.get('action')
        job = self.get(key)
        req, now = json.loads(job['spec']), self.clock()
        if action == 'confirm':
            if job['confirmed'] is not None:
                return {'id': key, 'confirmed': job['confirmed']}
            require(job['phase'] == 'ready' and not job['pause'], 'Preview not ready', 409)
            phase = {'one': 'running', 'none': 'finished'}.get(req['scope'], 'delta')
            # A selection authorizes ONLY the reviewed IDs, never a later addition.
            if 'only' in body:
                only = body['only']
                require(isinstance(only, list) and 0 < len(only) <= 500
                        and all(matches(x, '[a-f0-9]{64}') for x in only)
                        and req['watch'] == 'keep')
                possible = {r[0] for r in self.db.execute(
                    "SELECT receipt FROM import_files WHERE job=? AND state='new'", (key,))}
                require(set(only) <= possible, 'Selection changed', 409)
                self.db.executemany("UPDATE import_files SET state='excluded' WHERE job=? AND receipt=?",
                                    [(key, r) for r in possible-set(only)])
                self.db.execute('UPDATE import_jobs SET selected=1 WHERE id=?', (key,))
                phase = 'running'
            self.apply_watch(req, now)
            self.db.execute('UPDATE import_jobs SET confirmed=?, phase=?, updated=?, page=0 WHERE id=?',
                            (now, phase, now, key))
            return {'id': key, 'confirmed': now}
        require(job['phase'] != 'cancelled', 'Already cancelled', 409)
        if action == 'pause':
            require(job['phase'] in STAGES)
            self.db.execute("UPDATE import_jobs SET pause='user',updated=? WHERE id=?", (now, key))
        elif action == 'resume':
            require(job['pause'] is not None)
            self.db.execute('UPDATE import_jobs SET pause=NULL,attempts=0,retry_at=0,last_error=NULL,updated=? WHERE id=?',
                            (now, key))
        elif action == 'cancel':
            self.db.execute("""UPDATE import_jobs SET phase='cancelled',pause=NULL,lease=NULL,
                active_post=NULL,progress=NULL,updated=? WHERE id=?""", (now, key))
        elif action in ('retry', 'verify', 'recheck'):
            require(job['phase'] in ('finished', 'ready'), 'Wait for acquisition to finish', 409)
            target = body.get('receipt')
            if action == 'verify':
                require(matches(target, '[a-f0-9]{64}'))
                if job['confirmed'] is None:
                    require(req['watch'] == 'keep', 'Confirm or discard the watch change first', 409)
                    self.db.execute("UPDATE import_files SET state='excluded' WHERE job=? AND state='new'", (key,))
                    self.db.execute('UPDATE import_jobs SET confirmed=?, selected=1 WHERE id=?', (now, key))
                changed = self.db.execute("""UPDATE import_files SET state='new',reason=NULL
                    WHERE job=? AND receipt=? AND state='candidate'""", (key, target)).rowcount
            elif action == 'recheck':
                require(not job['selected'], 'Preview restricted posts in a separate request', 409)
                changed = self.db.execute("""UPDATE import_posts SET state='inspect',reason=NULL
                    WHERE job=? AND state='restricted'""", (key,)).rowcount
            else:
                changed = 0
                if not job['selected'] and target is None:
                    changed = self.db.execute("""UPDATE import_posts SET state='inspect',reason=NULL
                        WHERE job=? AND state='failed'""", (key,)).rowcount
                changed += self.db.execute("""UPDATE import_files SET state='new',reason=NULL
                    WHERE job=? AND state='failed' AND (? IS NULL OR receipt=?)""", (key, target, target)).rowcount
            require(changed, 'No matching files', 409)
            self.db.execute("""UPDATE import_jobs SET phase=?,pause=NULL,attempts=0,last_error=NULL,
                updated=?,retry_at=0 WHERE id=?""", ('running' if job['confirmed'] or action=='verify' else 'preview', now, key))
        else:
            raise Rejected('Unknown action')
        return {'id': key}

    def rate(self, body):
        self.set_state('import_backoff', str(self.clock()+360000))
        return {'ok':True}

    def heartbeat(self, body):
        require(body.get('protocol') == VERSION and matches(body.get('version'), r'[0-9.]{1,32}'))
        self.set_state('import_heartbeat', str(self.clock()))
        self.set_state('collector_version', body['version'])
        return {'revision': self.store.config()['revision'], 'protocol': VERSION,
                'waitUntil': int(self.state('import_backoff', '0'))}

    def next_unit(self, job):
        key = job['id']
        req = json.loads(job['spec'])
        if job['phase'] in ('listing', 'delta'):
            return dict(op='list', page=job['page'], anchor=job['anchor'], before=job['confirmed'] or job['created'],
                        after=job['created'] if job['phase'] == 'delta' else None)
        post = self.one("SELECT post FROM import_posts WHERE job=? AND state='inspect' ORDER BY rowid LIMIT 1", key)
        if post:
            return dict(op='inspect', postId=post['post'])
        if self.one("SELECT 1 FROM import_files WHERE job=? AND state='lookup' LIMIT 1", key):
            # Never block acquisition indefinitely on a slow library or SMB mount.
            if self.clock()-job['updated'] < 60000:
                return None
            self.db.execute("UPDATE import_files SET state='new',reason='offline' WHERE job=? AND state='lookup'",(key,))
        if job['phase'] == 'running':
            # One file can be shared by many requests. Never re-fetch one already saved.
            post = self.one("""SELECT f.post FROM import_files f
                LEFT JOIN eagle_queue q ON q.receipt_key=f.receipt
                WHERE f.job=? AND f.state='new' AND q.receipt_key IS NULL ORDER BY f.rowid LIMIT 1""", key)
            if post:
                files = self.db.execute("""SELECT f.file_id,f.size,f.name FROM import_files f
                    LEFT JOIN eagle_queue q ON q.receipt_key=f.receipt
                    WHERE f.job=? AND f.post=? AND f.state='new' AND q.receipt_key IS NULL
                    ORDER BY f.rowid""", (key, post[0])).fetchall()
                return dict(op='collect', postId=post[0], files=[dict(r) for r in files])
        phase = 'finished' if job['confirmed'] else 'ready'
        self.db.execute('UPDATE import_jobs SET phase=?,updated=? WHERE id=?', (phase, self.clock(), key))
        return None

    def claim(self):
        now = self.clock()
        if int(self.state('import_backoff','0')) > now or self.one(
                'SELECT 1 FROM import_jobs WHERE lease IS NOT NULL AND lease_until>?', now):
            return {}
        for expired in self.db.execute('SELECT * FROM import_jobs WHERE lease IS NOT NULL').fetchall():
            self.fail(expired, 'timeout')
        jobs = self.db.execute("""SELECT * FROM import_jobs
            WHERE phase IN ('listing','preview','delta','running') AND pause IS NULL
            AND retry_at<=? ORDER BY updated,created""", (now,)).fetchall()
        for job in jobs:
            unit = self.next_unit(job)
            if not unit:
                continue
            token = uuid.uuid4().hex
            self.db.execute("""UPDATE import_jobs SET lease=?,lease_until=?,active_post=?,updated=?,progress=NULL
                            WHERE id=?""", (token, now+LEASE_MS, unit.get('postId'), now, job['id']))
            return {**unit, 'lease': token, 'request': json.loads(job['spec']),
                    'preferences':json.loads(job['preferences']), 'taskTime':job['created']}
        return {}

    def leased(self, body):
        job = self.get(body.get('id'))
        require(job['lease'] and body.get('lease') == job['lease']
                and self.clock() < job['lease_until'], 'Stale import step', 409)
        return job

    def touch(self, body):
        job = self.leased(body)
        done = body.get('bytes', 0)
        require(type(done) is int and 0 <= done <= 2**40)
        file_id = body.get('fileId')
        if file_id is not None:
            require(matches(file_id, '(image|file):[A-Za-z0-9_-]{1,120}') and self.one(
                'SELECT 1 FROM import_files WHERE job=? AND post=? AND file_id=?',
                job['id'], job['active_post'], file_id))
        now = self.clock()
        self.db.execute('UPDATE import_jobs SET lease_until=?,updated=?,progress=? WHERE id=?',
                        (now+LEASE_MS, now, encode({'bytes':done,'fileId':file_id}), job['id']))
        return {'pause': job['pause']}

    def release(self, key, **fields):
        values = dict(lease=None, active_post=None, progress=None, attempts=0,
                      retry_at=0, updated=self.clock(), last_error=None)
        values.update(fields)
        self.db.execute('UPDATE import_jobs SET '+','.join(col+'=?' for col in values)+' WHERE id=?',
                        (*values.values(), key))

    def fail(self, job, reason):
        require(isinstance(reason, str) and reason in ISSUES)
        key, post, n, now = job['id'], job['active_post'], job['attempts']+1, self.clock()
        if reason in ('auth', 'daily', 'capacity'):
            self.release(key, pause=reason, last_error=reason)
            return
        if reason == 'rate':
            self.set_state('import_backoff', str(now+360000))
            self.release(key, retry_at=now+360000, last_error=reason)
            return
        if n < 3 and reason not in ('restricted', 'missing', 'changed', 'invalid'):
            self.release(key, attempts=n, retry_at=now+15_000*n, last_error=reason)
            return
        if not post:
            self.release(key, pause=reason, last_error=reason)
            return
        # A failing article must not hold up other articles. Recorded receipts win on reads.
        self.db.execute("""UPDATE import_posts SET state=?,reason=? WHERE job=? AND post=? AND state='inspect'""",
                        ('restricted' if reason=='restricted' else 'failed', reason, key, post))
        self.db.execute("""UPDATE import_files SET state='failed',reason=?
            WHERE job=? AND post=? AND state='new' AND NOT EXISTS
            (SELECT 1 FROM eagle_queue q WHERE q.receipt_key=import_files.receipt)""", (reason, key, post))
        self.release(key, last_error=reason)

    def list_result(self, job, body):
        posts, end = body.get('posts'), body.get('end')
        require(isinstance(posts,list) and len(posts)<=300 and type(end) is bool)
        anchor = body.get('anchor', '0')
        require(matches(anchor,'[0-9]{1,30}') and type(body.get('restart',False)) is bool)
        page = 0 if body.get('restart') else job['page']
        require(posts or end or 'anchor' in body)
        for post in posts:
            require(matches(post, '[0-9]{1,30}'))
            self.db.execute("INSERT OR IGNORE INTO import_posts VALUES (?,?,'inspect',NULL,NULL)", (job['id'], post))
        self.release(job['id'], page=page+1, anchor=anchor,
                     phase=('running' if job['confirmed'] else 'preview') if end else job['phase'])

    def inspect(self, job, body):
        key, post = job['id'], job['active_post']
        req = json.loads(job['spec'])
        files, state, published = body.get('files'), body.get('state'), body.get('published')
        require(type(published) is int and 0 < published < 2**53)
        if state == 'planned' and req['scope'] == 'range':
            require(req['from'] <= published < req['until'])
        require(state in ('restricted', 'filtered', 'empty', 'planned') and isinstance(files, list)
                and len(files) <= 5000 and bool(files) == (state == 'planned'))
        require(self.one("SELECT 1 FROM import_posts WHERE job=? AND post=? AND state='inspect'", key, post))
        website = 'https://www.fanbox.cc/@'+job['creator']+'/posts/'+post
        validated = {}
        for entry in files:
            require(isinstance(entry,dict) and set(entry)=={'fileId','kind','size','name'})
            ident, name, size = entry['fileId'], entry['name'], entry['size']
            require(matches(ident, '(image|file):[A-Za-z0-9_-]{1,120}') and entry['kind'] in req['kinds'])
            require(size is None or type(size) is int and 0<=size<=2**40)
            validate_spec({'fileName':name, 'website':website, 'tags':[]}, post)
            validated[ident] = entry
        self.db.execute('UPDATE import_posts SET state=?,published=?,reason=NULL WHERE job=? AND post=?',
                        (state, published, key, post))
        for ident, entry in validated.items():
            self.db.execute("""INSERT OR IGNORE INTO import_files VALUES (?,?,?,?,?,?,?,?,?)""",
                (key, post, ident, receipt_id(post, ident), entry['kind'], entry['name'], entry['size'],
                 'lookup', None))
        self.release(key)

    def lookup(self):
        # Called on the FIFO worker only, with no database transaction held during Eagle I/O.
        row = self.one("""SELECT f.job,f.post,j.creator FROM import_files f JOIN import_jobs j ON j.id=f.job
            WHERE f.state='lookup' AND j.phase IN ('preview','running') AND j.pause IS NULL LIMIT 1""")
        if not row:
            return False
        key, post, creator = row
        files = [dict(r) for r in self.db.execute("""SELECT file_id AS fileId, name, size, kind FROM import_files
            WHERE job=? AND post=? AND state='lookup'""", (key, post))]
        try:
            known = self.store.queue.client.preview('https://www.fanbox.cc/@'+creator+'/posts/'+post, files)
        except (Held, Unavailable, OSError):
            known = {f['fileId']:'offline' for f in files}
        with self.db:
            for entry in files:
                ident = entry['fileId']
                hint = known.get(ident)
                self.db.execute("""UPDATE import_files SET state=?,reason=?
                    WHERE job=? AND post=? AND file_id=? AND state='lookup'""",
                    ('candidate' if hint in ('existing','ambiguous','damaged_name') else 'new', hint, key, post, ident))
            self.db.execute("""UPDATE import_jobs SET phase='ready',updated=?
                WHERE id=? AND phase='preview' AND lease IS NULL AND pause IS NULL
                AND NOT EXISTS (SELECT 1 FROM import_posts WHERE job=? AND state='inspect')
                AND NOT EXISTS (SELECT 1 FROM import_files WHERE job=? AND state='lookup')""",
                (self.clock(), key, key, key))
        return True

    def queue_check(self, key):
        with self.db:
            require(self.one("SELECT 1 FROM eagle_queue WHERE receipt_key=? AND state='held'",key),
                    'Only held items can be checked',409)
            self.db.execute("INSERT OR IGNORE INTO eagle_rechecks VALUES (?)",(key,))
        return {'state':'checking'}

    def check_requested(self):
        row = self.one("SELECT receipt FROM eagle_rechecks LIMIT 1")
        if row:
            try:
                self.store.queue.reconcile(row[0])
            except ValueError:
                pass  # Already reconciled before a restart.
            with self.db:
                self.db.execute('DELETE FROM eagle_rechecks WHERE receipt=?',(row[0],))

    def report(self, body):
        job = self.leased(body)
        # Preserve final per-file failures even if a later step (e.g. comments) also failed.
        failures = body.get('failures', {})
        require(isinstance(failures, dict))
        for ident, reason in failures.items():
            require(isinstance(reason,str) and reason in ISSUES)
            self.db.execute("""UPDATE import_files SET state='failed',reason=?
                WHERE job=? AND post=? AND file_id=? AND state='new'""",
                (reason, job['id'], job['active_post'], ident))
        if body.get('error'):
            self.fail(job, body['error'])
        elif job['phase'] in ('listing','delta'):
            self.list_result(job, body)
        elif self.one("SELECT 1 FROM import_posts WHERE job=? AND post=? AND state='inspect'",
                      job['id'], job['active_post']):
            self.inspect(job, body)
        else:
            require('failures' in body)
            incomplete = self.one("""SELECT 1 FROM import_files f WHERE job=? AND post=? AND state='new'
                AND NOT EXISTS (SELECT 1 FROM eagle_queue q WHERE q.receipt_key=f.receipt)""",
                job['id'], job['active_post'])
            if incomplete and not job['pause']:
                self.fail(job, 'transfer')
            else:
                self.release(job['id'])
        return {'ok': True}

    def summary(self, job, details=False):
        key = job['id']
        posts = self.db.execute('SELECT post,state,reason,published FROM import_posts WHERE job=?',
                                (key,)).fetchall()
        files = self.db.execute("""SELECT f.post, f.file_id AS fileId, f.receipt, f.name, f.kind, f.size,
            CASE WHEN f.state='excluded' THEN f.state WHEN c.receipt IS NOT NULL THEN 'checking'
              WHEN q.state='done' AND f.file_id LIKE 'image:%' AND f.file_id!='image:cover' AND s.spec IS NOT NULL
              AND COALESCE(json_extract(s.spec,'$.quality'),'unknown')!='original' THEN 'previous'
              ELSE COALESCE(q.state,f.state) END AS state, CASE WHEN q.state IS NULL THEN f.reason ELSE q.reason END AS reason
            FROM import_files f LEFT JOIN eagle_queue q ON q.receipt_key=f.receipt
            LEFT JOIN registration_specs s ON s.receipt_key=f.receipt
            LEFT JOIN eagle_rechecks c ON c.receipt=f.receipt WHERE f.job=? ORDER BY f.rowid""", (key,)).fetchall()
        result = {k:job[k] for k in ('id','creator','phase','confirmed','selected','pause','updated','active_post','last_error','retry_at')}
        result.update(spec=json.loads(job['spec']), progress=json.loads(job['progress'] or 'null'),
                      posts=dict(Counter(r['state'] for r in posts)), files=dict(Counter(r['state'] for r in files)),
                      kinds=dict(Counter(r['kind'] for r in files)), offline=sum(r['reason']=='offline' for r in files))
        if details:
            result.update(items=[dict(r) for r in files], articles=[dict(r) for r in posts])
        return result

    def issues(self, body):
        """Include existing automatic collections, even outside the most recent 200 receipts."""
        creator, offset = body.get('creator'), body.get('offset',0)
        require(creator is None or matches(creator, '[A-Za-z0-9_-]{1,120}'))
        require(type(offset) is int and 0 <= offset < 2**31)
        rows = self.db.execute("""SELECT q.receipt_key AS receipt,
            CASE WHEN c.receipt IS NOT NULL THEN 'checking' ELSE q.state END AS state, q.reason, r.post_id AS post,
            json_extract(s.spec,'$.fileName') AS name, json_extract(s.spec,'$.website') AS website
            FROM eagle_queue q JOIN registration_specs s ON s.receipt_key=q.receipt_key
            LEFT JOIN eagle_rechecks c ON c.receipt=q.receipt_key JOIN receipts r ON r.key=q.receipt_key WHERE q.state!='done'
            AND (? IS NULL OR json_extract(s.spec,'$.website')='https://www.fanbox.cc/@'||?||'/posts/'||r.post_id)
            ORDER BY q.seq LIMIT 51 OFFSET ?""", (creator,creator,offset)).fetchall()
        return {'items':[dict(r) for r in rows[:50]], 'more':len(rows)>50}

    def dashboard(self, body):
        creator, key = body.get('creator'), body.get('id')
        require(creator is None or matches(creator, '[A-Za-z0-9_-]{1,120}'))
        if key:
            job = self.get(key)
            require(not creator or job['creator']==creator)
            return self.summary(job, True)
        offset = body.get('offset', 0)
        require(type(offset) is int and 0<=offset<2**31)
        rows = self.db.execute('''SELECT * FROM import_jobs WHERE (? IS NULL OR creator=?)
               ORDER BY created DESC,rowid DESC LIMIT 11 OFFSET ?''', (creator, creator, offset)).fetchall()
        return {'protocol':VERSION, 'version': self.state('collector_version'),
                'heartbeat': int(self.state('import_heartbeat','0')), 'waitUntil':int(self.state('import_backoff','0')),
                'appliedRevision':self.state('applied_configuration'), **self.store.config(),
                'jobs':[self.summary(r) for r in rows[:10]], 'more': len(rows)>10,
                'paused':self.state('capacity')=='paused'}

    def handle(self, verb, body, local):
        require(isinstance(body,dict))
        routes = {'issues':self.issues, 'preview':self.create, 'action':self.action, 'dashboard':self.dashboard}
        if local:
            routes.update(heartbeat=self.heartbeat, rate=self.rate, claim=lambda _:self.claim(), touch=self.touch, report=self.report)
        require(verb in routes, 'Unknown operation', 403)
        with self.db:
            return routes[verb](body)
