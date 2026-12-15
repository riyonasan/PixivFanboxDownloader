"""Offline integration tests. No live browser, original or Eagle endpoint."""
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace

from eagle_client import EagleClient
from imports import receipt_id, VERSION
from runtime import GIB, SpoolStorage, Rejected
from test_fifo import FakeEagle, meta


def entry(name='abc', kind='image'):
    ext = 'zip' if kind=='zip' else 'png'
    return {'fileId':('file:' if kind=='zip' else 'image:')+name,'size':5,
            'name':'fanbox/作者/投稿/'+name+'.'+ext,'kind':kind}


def profile(author='creator'):
    return dict(creatorId=author,name='作者',free=True,pay=True,minFee=None,maxFee=None)


class ImportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.now = 1800000000000
        self.eagle = FakeEagle()
        self.eagle.preview = lambda url, files: {}
        self.open()
        self.config = {'settings':{'postDate':True,'fee':500,'userSetName':'example'},
                       'profiles':[profile('creator'+str(i)) for i in range(32)]}
        self.before = self.store.apply_config(self.config)['revision']
        self.req = dict(id='a'*32, revision=self.before, profile=profile(), scope='one', kinds=['image','zip'],
                        postId='123', watch='keep', **{'from':None}, until=None)
        self.heartbeat()

    def open(self):
        root = Path(self.tmp.name)
        self.store = SpoolStorage(root/'data', root/'share', self.eagle, lambda _:SimpleNamespace(free=100*GIB))
        self.api = self.store.imports
        self.api.clock = lambda:self.now

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def call(self, verb, **body):
        return self.api.handle(verb,body,verb in ('claim','heartbeat','report','touch'))

    def heartbeat(self):
        self.call('heartbeat',protocol=VERSION,version='5.2.1')

    def claim(self):
        return self.call('claim')

    def action(self, action, **kw):
        return self.call('action',id=self.req['id'],action=action,**kw)

    def detail(self):
        return self.call('dashboard',id=self.req['id'])

    def report(self, unit, **body):
        result=self.call('report',id=unit['request']['id'],lease=unit['lease'],**body)
        if unit['op']=='inspect':self.api.lookup()
        return result

    def prepare(self, files=None, **kw):
        sent_before = list(self.eagle.posts)
        self.req.update(kw)
        self.call('preview',**self.req)
        u = self.claim()
        self.assertEqual(u['op'],'inspect')
        self.report(u,state='planned',files=files or [entry()],published=self.now-1000)
        self.assertEqual(self.claim(),{})
        self.assertEqual(self.detail()['phase'],'ready')
        self.assertEqual(self.eagle.posts,sent_before)

    def save(self, name='abc', post='123', kind='image', quality='original'):
        value = meta(name)
        f = entry(name,kind)
        value.update(postId=post,fileId=f['fileId'],fileName=f['name'].split('/')[-1])
        value['registration'].update(fileName=f['name'], website='https://www.fanbox.cc/@creator/posts/'+post)
        if kind=='image':
            value['registration'].update(imageIndex=1)
            if quality:value['registration']['quality']=quality
        result = self.store.begin(value)
        if result['state']=='saved':
            return result
        self.store.append(result['uploadId'],0,b'hello')
        return self.store.finish(result['uploadId'],5)

    def test_duplicate_request_one_acceptance_and_eagle_offline(self):
        self.prepare([entry(),entry('book','zip')])
        self.call('preview',**self.req)
        self.assertEqual(len(self.call('dashboard')['jobs']),1)
        self.assertEqual(self.action('confirm'),self.action('confirm'))
        u = self.claim()
        self.assertEqual(len(u['files']),2)
        self.eagle.available = False
        self.save()
        self.save('book',kind='zip')
        self.report(u,failures={})
        self.assertEqual(self.claim(),{})
        self.store.queue.step()
        self.assertEqual(self.detail()['files'],{'pending':1,'retry':1})
        self.eagle.available=True
        self.store.queue.clock=lambda:3_000_000_000
        for _ in range(4):self.store.queue.step()
        self.assertEqual(self.detail()['files'],{'done':2})
        self.assertEqual(len(self.eagle.posts),2)
        self.assertTrue(self.eagle.posts[1]['path'].endswith('.zip'))
        self.assertEqual(self.store.config()['revision'],self.before)
        self.req['id']='b'*32
        self.prepare([entry(),entry('book','zip')])
        self.action('confirm')
        self.assertEqual(self.claim(),{})
        self.assertEqual(self.detail()['files'],{'done':2})
        self.assertEqual(len(self.eagle.posts),2)

    def test_new_watch_preserves_32_and_since_and_blocks_old_config(self):
        self.prepare(watch='enable')
        self.assertEqual(self.store.config()['revision'],self.before)
        self.now+=10000
        self.action('confirm')
        conf=self.store.config()
        self.assertEqual(conf['value']['profiles'][:-1],self.config['profiles'])
        self.assertEqual(conf['value']['settings'],self.config['settings'])
        self.assertEqual(conf['rules']['creator'],{'since':self.now,'kinds':['image','zip']})
        self.assertNotEqual(conf['revision'],self.before)
        with self.assertRaises(Rejected):self.store.apply_config(self.config)
        self.assertEqual(self.store.config(),conf)
        self.action('cancel')
        self.req.update(id='c'*32,revision=conf['revision'],scope='none',postId=None,watch='disable')
        self.call('preview',**self.req)
        self.action('confirm')
        self.assertEqual(self.store.config()['value'],self.config)
        self.assertEqual(self.store.config()['rules'],{})

    def test_conflict_before_confirm_prevents_both_changes(self):
        self.prepare(watch='enable')
        self.store.apply_config(dict(settings={},profiles=[]))
        with self.assertRaises(Rejected):self.action('confirm')
        self.assertIsNone(self.detail()['confirmed'])
        self.assertEqual(self.store.config()['rules'],{})

    def test_archive_only_does_not_mutate_watcher(self):
        self.prepare(files=[entry('notes','zip')],kinds=['zip'],profile=profile('creator1'))
        self.action('confirm')
        self.assertEqual(self.store.config()['value'], self.config)
        self.assertEqual(self.claim()['request']['kinds'],['zip'])

    def test_pagination_restart_overlap_and_live_delta(self):
        self.req.update(scope='all',postId=None)
        self.call('preview',**self.req)
        first = self.claim()
        self.assertEqual(first['page'],0)
        self.report(first,posts=[str(i) for i in range(1,301)],end=False)
        self.store.close()
        self.open()
        page=self.claim()
        self.assertEqual(page['page'],1)
        self.report(page,posts=['300','301'],end=True)
        self.assertEqual(self.detail()['posts'],{'inspect':301})
        for i in range(301):
            unit=self.claim()
            self.assertEqual(unit['postId'],str(i+1))
            self.report(unit,files=[],state=('empty','filtered','restricted')[i%3],published=self.now-1)
        self.assertEqual(self.claim(),{})
        self.assertEqual(self.detail()['posts'],{'filtered':100,'empty':101,'restricted':100})
        self.now+=30000
        self.action('confirm')
        delta=self.claim()
        self.assertEqual((delta['after'],delta['before']),(self.now-30000,self.now))
        self.report(delta,posts=['301','302'],end=True)
        unit=self.claim()
        self.assertEqual(unit['postId'],'302')
        self.report(unit,files=[entry()],state='planned',published=self.now)
        self.assertEqual(self.claim()['postId'],'302')

    def test_lost_response_only_unfinished_file_and_no_stale_overwrite(self):
        self.prepare([entry('p'+str(i)) for i in range(1,1039)])
        self.action('confirm')
        old=self.claim()
        self.assertEqual(len(old['files']),1038)
        # Simulate the durable receipts written by the other worker.
        with self.api.db:
            self.api.db.executemany("INSERT INTO eagle_queue(receipt_key,state) VALUES (?,?)",
                [(receipt_id('123','image:p'+str(i)),'held' if i<=6 else 'done') for i in range(1,1039) if i!=203])
        self.now+=121000
        self.assertFalse(self.claim())
        self.now+=16000
        new=self.claim()
        self.assertEqual([f['file_id'] for f in new['files']],['image:p203'])
        with self.assertRaises(Rejected):self.report(old,error='auth')
        self.save('p203')
        self.report(new,failures={})
        self.assertFalse(self.claim())
        self.store.queue.step()
        self.store.queue.step()
        self.assertEqual(self.detail()['files'],{'done':1032,'held':6})
        self.assertEqual(len(self.eagle.posts),1)

    def test_pausing_does_not_forget_in_flight_results_or_reactivate_cancelled(self):
        self.prepare([entry(),entry('second')])
        self.action('confirm')
        unit = self.claim()
        self.action('pause')
        self.assertEqual(self.call('touch',id=self.req['id'],lease=unit['lease'],fileId='image:abc',bytes=1)['pause'],'user')
        self.save()
        self.report(unit,failures={})
        self.assertFalse(self.claim())
        self.action('resume')
        new=self.claim()
        self.assertEqual([f['file_id'] for f in new['files']],['image:second'])
        self.action('cancel')
        with self.assertRaises(Rejected):self.report(new,error='network')
        self.assertEqual(self.detail()['files']['pending'],1)

    def test_retry_failed_only_and_keep_moved_candidates_separate(self):
        self.eagle.preview=lambda url,files:{'image:old':'existing'}
        self.prepare([entry(),entry('old'),entry('other')])
        self.action('confirm')
        unit=self.claim()
        self.assertEqual(len(unit['files']),2)
        self.save()
        self.report(unit,failures={'image:other':'network'})
        self.assertFalse(self.claim())
        self.assertEqual(self.detail()['files'],{'candidate':1,'pending':1,'failed':1})
        self.action('retry')
        self.assertEqual([x['file_id'] for x in self.claim()['files']],['image:other'])

    def test_file_failure_survives_a_later_read_error_in_the_same_lease(self):
        self.prepare([entry(),entry('second')])
        self.action('confirm')
        self.report(self.claim(),failures={'image:abc':'missing'},error='network')
        self.assertEqual(self.detail()['items'][0]['reason'],'missing')
        self.now += 16000
        self.assertEqual([x['file_id'] for x in self.claim()['files']],['image:second'])

    def test_legacy_title_with_replacement_character_never_runs_in_bulk(self):
        self.eagle.preview=lambda url,files:{'image:old':'damaged_name'}
        self.prepare([entry('old'),entry('fresh')])
        self.assertEqual(self.detail()['files'],{'candidate':1,'new':1})
        self.assertEqual(self.detail()['items'][0]['reason'],'damaged_name')
        self.action('confirm')
        self.assertEqual([f['file_id'] for f in self.claim()['files']],['image:fresh'])

    def test_preview_is_read_only_and_only_selection_limits_scope(self):
        self.prepare([entry(),entry('second')])
        self.action('confirm',only=[receipt_id('123','image:second')])
        self.assertEqual([x['file_id'] for x in self.claim()['files']],['image:second'])
        self.assertEqual(self.detail()['files'],{'new':1,'excluded':1})

    def test_offline_pauses_and_throttling(self):
        self.call('preview',**self.req)
        self.report(self.claim(),error='rate')
        self.assertFalse(self.claim())
        self.now+=361000
        self.report(self.claim(),error='auth')
        self.assertEqual(self.detail()['pause'],'auth')
        self.action('resume')
        self.assertEqual(self.claim()['op'],'inspect')

    def test_invalid_payload_and_local_only_lease(self):
        for extra in (dict(url='https://example.invalid'),dict(postId='-1'),dict(kinds=['folder']),
                      dict(scope='range',postId=None),dict(kinds=[]),dict(id='arbitrary')):
            with self.assertRaises(Rejected):self.call('preview',**{**self.req,**extra})
        for name in ('heartbeat','claim','touch','report'):
            with self.assertRaises(Rejected):self.api.handle(name,{},False)
        self.call('preview',**self.req)
        step=self.claim()
        with self.assertRaises(Rejected):
            self.report(step, files=[dict(entry(),url='https://example.invalid')],state='planned',published=self.now)
        self.assertEqual(self.detail()['files'],{})

    def test_verify_only_an_existing_candidate_does_not_start_other_files(self):
        self.eagle.preview=lambda url,files:{'image:old':'existing'}
        self.prepare([entry('old'),entry('extra')])
        self.action('verify',receipt=receipt_id('123','image:old'))
        unit=self.claim()
        self.assertEqual([x['file_id'] for x in unit['files']], ['image:old'])
        self.assertEqual(self.detail()['files'],{'new':1,'excluded':1})
        self.report(unit,failures={'image:old':'transfer'})
        self.assertFalse(self.claim())
        self.action('retry')
        self.assertEqual([x['file_id'] for x in self.claim()['files']], ['image:old'])

    def test_paused_and_missing_receipt_cannot_spin_forever(self):
        self.prepare()
        self.action('confirm')
        for attempt in range(3):
            self.report(self.claim(),failures={})
            self.now+=32000
        self.assertFalse(self.claim())
        self.assertEqual(self.detail()['files'],{'failed':1})
        self.action('retry')
        self.report(self.claim(),error='daily')
        self.assertEqual(self.detail()['pause'],'daily')
        self.action('resume')
        self.report(self.claim(),error='capacity')
        self.assertEqual(self.detail()['pause'],'capacity')
        self.assertFalse(self.claim())

    def test_progress_large_archive_and_global_throttle(self):
        self.prepare([entry('zip','zip')])
        self.action('confirm')
        unit=self.claim()
        for n in range(5):
            self.now+=110000
            self.call('touch',id=self.req['id'],lease=unit['lease'],fileId='file:zip',bytes=n*1024**3)
        self.assertEqual(self.detail()['progress']['bytes'],4*1024**3)
        self.assertFalse(self.claim())
        self.report(unit,error='rate')
        self.assertFalse(self.claim())
        self.now+=360001
        self.assertTrue(self.claim())
        with self.assertRaises(Rejected):self.report(unit,failures={})

    def test_restart_with_new_pagination_anchor(self):
        self.req.update(scope='all',postId=None)
        self.call('preview',**self.req)
        self.report(self.claim(),posts=['20','19'],anchor='20',end=False)
        unit=self.claim()
        self.assertEqual(unit['anchor'],'20')
        self.report(unit,posts=['21','20'],anchor='21',restart=True,end=False)
        unit=self.claim()
        self.assertEqual((unit['anchor'],unit['page']),('21',1))
        self.report(unit,posts=['19','18'],anchor='21',end=True)
        self.assertEqual(self.detail()['posts'],{'inspect':4})

    def test_146_posts_and_separate_reasons(self):
        self.req.update(scope='all',postId=None)
        self.call('preview',**self.req)
        self.report(self.claim(),posts=[str(i+1) for i in range(146)],end=True)
        for i in range(146):
            unit=self.claim()
            if i==145:self.report(unit,error='missing')
            elif i<3:self.report(unit,state=['restricted','empty','filtered'][i],files=[],published=self.now)
            else:self.report(unit,state='planned',files=[entry()],published=self.now)
        self.assertFalse(self.claim())
        self.assertEqual(self.detail()['posts'],dict(planned=142,restricted=1,empty=1,filtered=1,failed=1))
        self.assertEqual(self.detail()['files'],{'new':142})

    def test_api_accepts_but_six_zip_errors_do_not_count_as_complete(self):
        media=[entry('p'+str(i)) for i in range(1030)]
        for i in range(2):
            movie=entry('m'+str(i),'zip')
            movie.update(kind='video',name=movie['name'].replace('.zip','.mp4'))
            media.append(movie)
        archives=[entry('z'+str(i),'zip') for i in range(6)]
        self.prepare(media+archives,kinds=['image','video','zip'])
        self.action('confirm')
        unit=self.claim()
        with self.api.db:
            self.api.db.executemany("INSERT INTO eagle_queue(receipt_key,state) VALUES (?,'done')",
                [(receipt_id('123',item['fileId']),) for item in media])
        for i in range(6):self.save('z'+str(i),kind='zip')
        self.report(unit,failures={})
        self.assertFalse(self.claim())
        self.eagle.mode='lost_no_item'
        queue=self.store.queue
        now=1000
        queue.clock=lambda:now
        for i in range(6):
            queue.step()
            now+=301
            queue.step()
        self.assertEqual(self.detail()['files'],{'done':1032,'held':6})
        self.assertEqual(self.detail()['kinds'],{'video':2,'image':1030,'zip':6})
        self.assertEqual(len(self.call('issues',creator='creator')['items']),6)
        self.assertFalse(self.call('issues',creator='creator2')['items'])
        held=self.call('issues')['items'][0]['receipt']
        self.assertEqual(queue.reconcile(held),'held')
        self.assertEqual(len(self.eagle.posts),6)
        self.eagle.items.append({**self.eagle.posts[0],'id':'later'})
        self.assertEqual(queue.reconcile(held),'done')
        self.assertEqual(len(self.eagle.posts),6)
        second=self.call('issues')['items'][0]['receipt']
        queue.resubmit(second, True)
        self.eagle.mode='normal'
        queue.step()
        queue.step()
        self.assertEqual(len(self.eagle.posts),7)
        self.assertEqual(self.detail()['files'],{'done':1034,'held':4})

    def test_read_only_verification_before_post_never_creates_or_submits(self):
        name=self.save()['receiptId']
        self.store.queue.change(name,state='held',reason='destination_unavailable')
        calls=[]
        prepare=self.eagle.prepare
        def existing(spec,staged,create):
            calls.append(create)
            return prepare(spec,staged)
        self.eagle.prepare=existing
        self.assertEqual(self.store.queue.reconcile(name),'held')
        self.eagle.items.append({'id':'existing','name':'abc'})
        self.assertEqual(self.store.queue.reconcile(name),'done')
        self.assertEqual(calls,[False,False])
        self.assertFalse(self.eagle.posts)

    def test_eagle_lookup_off_the_request_path_and_settings_frozen(self):
        self.call('preview',**self.req)
        unit=self.claim()
        self.eagle.preview=lambda *args: self.fail('HTTP request must not call Eagle')
        self.call('report',id=self.req['id'],lease=unit['lease'],state='planned',files=[entry()],published=self.now)
        self.assertEqual(self.detail()['files'],{'lookup':1})
        self.assertFalse(self.claim())
        self.now+=61000
        self.assertFalse(self.claim())
        self.assertEqual(self.detail()['offline'],1)
        self.action('confirm')
        self.store.apply_config({'profiles':[], 'settings':{'savePostCover':True}})
        next_step=self.claim()
        self.assertEqual(next_step['preferences'],self.config['settings'])
        self.assertEqual(next_step['taskTime'],unit['taskTime'])
        self.assertFalse(self.api.lookup())

    def test_held_hash_check_is_deferred_and_never_posts(self):
        key=self.save()['receiptId']
        self.store.queue.change(key,state='held')
        self.assertEqual(self.api.queue_check(key),{'state':'checking'})
        self.assertEqual(self.call('issues')['items'][0]['state'],'checking')
        self.eagle.prepare=lambda spec,staged,create:({'name':'abc'},'library')
        self.eagle.items.append({'id':'abc','name':'abc'})
        self.api.check_requested()
        self.assertFalse(self.call('issues')['items'])
        self.assertFalse(self.eagle.posts)

    def test_watch_rule_distinguishes_preexisting_and_reenabled(self):
        self.prepare(profile=profile('creator1'),watch='enable')
        self.action('confirm')
        self.assertEqual(self.store.config()['rules']['creator1']['since'],0)
        self.req.update(id='b'*32,revision=self.store.config()['revision'],watch='disable',scope='none',postId=None)
        self.call('preview',**self.req)
        self.action('confirm')
        self.now+=5000
        self.req.update(id='c'*32,revision=self.store.config()['revision'],watch='enable')
        self.call('preview',**self.req)
        self.action('confirm')
        self.assertEqual(self.store.config()['rules']['creator1']['since'],self.now)

    def test_blocked_eagle_call_leaves_intake_and_heartbeat_responsive(self):
        import threading
        entered, release = threading.Event(), threading.Event()
        errors=[]
        def slow(*args):
            entered.set()
            if not release.wait(10): raise AssertionError('intake blocked')
            return {}
        self.eagle.preview=slow
        self.call('preview',**self.req)
        unit=self.claim()
        self.call('report',id=self.req['id'],lease=unit['lease'],state='planned',files=[entry()],published=self.now)
        def worker():
            try:
                root=Path(self.tmp.name)
                storage=SpoolStorage(root/'data',root/'share',self.eagle,lambda _:SimpleNamespace(free=100*GIB))
                try:storage.imports.lookup()
                finally:storage.close()
            except Exception as exc:errors.append(exc)
        thread=threading.Thread(target=worker)
        thread.start()
        try:
            self.assertTrue(entered.wait(3))
            self.heartbeat()
            self.assertEqual(self.save('different')['state'],'saved')
            self.assertEqual(self.detail()['files'],{'lookup':1})
        finally:
            release.set()
            thread.join(5)
        self.assertFalse(errors)
        self.assertFalse(thread.is_alive())
        self.assertEqual(self.detail()['phase'],'ready')

    def test_legacy_or_thumbnail_registration_is_not_proof_of_original_resolution(self):
        self.prepare([entry('a'),entry('b'),entry('c')])
        self.action('confirm')
        unit=self.claim()
        for name,quality in [('a',None),('b','thumbnail'),('c','original')]:
            self.save(name,quality=quality)
            self.store.queue.step()
            self.store.queue.step()
        self.report(unit,failures={})
        self.assertFalse(self.claim())
        self.assertEqual(self.detail()['files'],{'done':1,'previous':2})
        self.assertEqual(len(self.eagle.posts),3)

    def test_preview_uses_path_url_extension_and_size_without_creation(self):
        client = EagleClient('http://127.0.0.1:41595/api',Path('token'),r'\\host\share','library',Path('.'))
        client.ready = lambda:'library'
        calls=[]
        def request(path,payload=None):
            calls.append(path)
            self.assertIsNone(payload)
            if path=='folder/list':
                return [{'id':'a','name':'FANBOX','children':[{'id':'b','name':'作者','children':[{'name':'投稿','id':'c'}]}]}]
            return [{'name':'abc','ext':'png','folders':['c'],'url':'source','size':5}]
        client.request=request
        self.assertEqual(client.preview('source',[entry(),entry('z','zip')]),{'image:abc':'existing'})
        self.assertEqual(client.preview('other',[entry()]),{'image:abc':'ambiguous'})
        self.assertEqual(calls.count('folder/list'),1)
        self.assertEqual(len(calls),3)
