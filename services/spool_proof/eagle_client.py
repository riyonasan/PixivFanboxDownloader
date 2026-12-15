"""Eagle addFromPath adapter; source downloads and credentials never enter this API."""
import json
from pathlib import Path
import re
import time
import urllib.error
import urllib.parse
import urllib.request

from fifo import Held, Unavailable, verify_file


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def same_name(actual, expected):
    if not isinstance(actual, str):
        return False
    if actual == expected:
        return True
    # Eagle drops pictographs but can retain variation selectors and joiners.
    without_emoji = re.sub(r'[\U0001F000-\U0001FAFF\u2600-\u27BF]', '', expected)
    for candidate in (expected, without_emoji):
        if candidate and actual == candidate:
            return True
        left, right = re.fullmatch(r'(.*-)(\d+)', actual), re.fullmatch(r'(.*-)(\d+)', candidate)
        if left and right and left[1] == right[1] and int(left[2]) == int(right[2]):
            return True
    return False


def canonical_ext(value):
    value = value.lower()
    return 'jpg' if value == 'jpeg' else value


def damaged_numbered_name(item, expected, website):
    """A split UTF-8 character in a legacy title is a hint, never proof of identity."""
    actual = item.get('name')
    if not website or item.get('url') != website or not isinstance(actual, str) or '\ufffd' not in actual:
        return False
    left = re.fullmatch(r'(.*-)([0-9]{1,12})', actual)
    right = re.fullmatch(r'(.*-)([0-9]{1,12})', expected)
    if not left or not right or int(left[2]) != int(right[2]):
        return False
    parts = re.split('\ufffd+', left[1])
    if len(parts) != 2 or '\ufffd' in expected:
        return False
    start, end = parts
    title = right[1]
    return (len(title) == len(start)+len(end)+1 and title.startswith(start) and title.endswith(end)
            and not title[len(start)].isascii())


def candidates(items, name, ext, website):
    return [item for item in items if canonical_ext(item.get('ext',''))==canonical_ext(ext)
            and (same_name(item.get('name',''),name) or damaged_numbered_name(item,name,website))]


def folder_path(name):
    parts = name.split('/')[:-1]
    if parts and parts[0].lower() == 'fanbox':
        parts.pop(0)
    return ['FANBOX', *parts]


class EagleClient:
    def __init__(self, api_url, token_file, unc_root, library_path, library_mount):
        parsed = urllib.parse.urlsplit(api_url)
        if parsed.scheme != 'http' or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError('Use the approved private Eagle HTTP endpoint')
        self.api_url = api_url.rstrip('/')
        self.token_file = Path(token_file)
        self.unc_root = unc_root.rstrip('\\/')
        if not self.unc_root.startswith('\\\\'):
            raise ValueError('Use the dedicated UNC share')
        self.library_path, self.library_mount = library_path, Path(library_mount)
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        self._preview_tree = None
        self._preview_until = self._offline_until = 0

    def request(self, endpoint, payload=None):
        try:
            token = self.token_file.read_text(encoding='utf-8').strip()
            if not token:
                raise Unavailable('eagle_authentication_unavailable')
            # Eagle's private-network API uses the token query parameter.
            separator = '&' if '?' in endpoint else '?'
            url = self.api_url+'/'+endpoint+separator+urllib.parse.urlencode({'token':token})
            data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode()
            request = urllib.request.Request(url, data, {'Content-Type':'application/json'})
            with self.opener.open(request, timeout=15) as response:
                result = json.load(response)
            if not isinstance(result,dict):
                raise Unavailable('eagle_response_unavailable')
            if result.get('status') != 'success':
                raise Held('eagle_request_rejected')
            return result.get('data')
        except urllib.error.HTTPError as error:
            code = error.code
            error.close()
            if code in (401,403) or code >= 500:
                raise Unavailable('eagle_unavailable') from None
            raise Held('eagle_request_rejected') from None
        except (OSError, ValueError, TypeError):
            # Never include exception URLs: they contain the API token.
            raise Unavailable('eagle_unavailable') from None

    def ready(self):
        info = self.request('library/info')
        if not isinstance(info, dict) or not isinstance(info.get('library'),dict) or info['library'].get('path') != self.library_path:
            raise Held('eagle_library_changed')
        if not self.library_mount.is_dir():
            raise Unavailable('library_mount_unavailable')
        return self.library_path

    def _folder(self, path, folders, create):
        parent = None
        for name in path:
            if not isinstance(folders,list):
                raise Unavailable('eagle_folders_unavailable')
            matches = [item for item in folders if item['name'] == name]
            if len(matches) > 1:
                raise Held('ambiguous_folder')
            if matches:
                parent = matches[0]['id']
                folders = matches[0].get('children', [])
            elif not create:
                return None
            else:
                created = self.request('folder/create', {'folderName':name, **({'parent':parent} if parent else {})})
                if not isinstance(created, dict) or not created.get('id'):
                    raise Held('folder_not_confirmed')
                # A newly created folder is empty. The next level can still be created under it.
                parent = created['id']
                folders = []
        return parent

    def preview(self, website, files):
        """No creation or registration. These are hints, never verified receipts."""
        if time.monotonic() < self._offline_until:
            raise Unavailable('eagle_offline')
        hints, by_path = {}, {}
        try:
            self.ready()
            if self._preview_tree is None or time.monotonic() >= self._preview_until:
                self._preview_tree = self.request('folder/list')
                self._preview_until = time.monotonic()+30
            for file in files:
                path = tuple(folder_path(file['name']))
                if path not in by_path:
                    folder = self._folder(path, self._preview_tree, False)
                    by_path[path] = list(self._items(folder)) if folder else []
                name, ext = file['name'].split('/')[-1].rsplit('.', 1)
                found = candidates(by_path[path], name, ext, website)
                if found:
                    item = found[0]
                    match = len(found)==1 and item.get('url')==website and (
                        file['size'] is None or item.get('size')==file['size'])
                    hints[file['fileId']] = ('ambiguous' if not match else
                        'damaged_name' if damaged_numbered_name(item,name,website) else 'existing')
            return hints
        except Unavailable:
            self._offline_until = time.monotonic()+60
            raise

    def prepare(self, spec, staged, create=True):
        library = self.ready()
        parent = self._folder(folder_path(spec['fileName']), self.request('folder/list'), create)
        if not parent:
            raise Held('folder_not_confirmed')
        final = spec['fileName'].split('/')[-1]
        return {'path':self.unc_root+'\\'+staged.name, 'name':final.rsplit('.',1)[0],
                'website':spec['website'], 'tags':spec['tags'], 'folderId':parent}, library

    def _items(self, folder):
        offset = 0
        while True:
            page = self.request('item/list?'+urllib.parse.urlencode({'folders':folder,'limit':1000,'offset':offset}))
            if not isinstance(page, list):
                raise Unavailable('eagle_list_unavailable')
            for item in page:
                if not isinstance(item,dict):
                    raise Unavailable('eagle_list_unavailable')
                if not item.get('isDeleted') and folder in item.get('folders', []):
                    yield item
            if len(page) < 1000:
                return
            offset += len(page)

    def find(self, payload, marker=None):
        items = self._items(payload['folderId'])
        if marker is not None:
            return [item for item in items if item.get('annotation') == marker]
        ext = canonical_ext(payload['path'].rsplit('.',1)[-1])
        return candidates(items, payload['name'], ext, payload.get('website'))

    def verify(self, item, job, payload, library):
        if self.ready() != library:
            raise Held('eagle_library_changed')
        if (not isinstance(item.get('id'), str) or not re.fullmatch(r'[A-Za-z0-9_-]+',item['id'])
                or not isinstance(item.get('name'), str) or not item['name']
                or re.search(r'[\\/\x00-\x1f]',item['name'])
                or canonical_ext(item.get('ext','')) != canonical_ext(payload['path'].rsplit('.',1)[-1])
                or item.get('size') != job['size'] or item.get('url') != payload['website']
                or payload['folderId'] not in item.get('folders', [])):
            raise Held('eagle_metadata_mismatch')
        # Existing registrations may have user-edited tags; new marked imports must match exactly.
        if payload.get('annotation') and (item.get('annotation') != payload['annotation'] or set(item.get('tags',[])) != set(payload['tags'])):
            raise Held('eagle_metadata_mismatch')
        original = self.library_mount/'images'/(item['id']+'.info')/(item['name']+'.'+item['ext'])
        try:
            verify_file(original, job)
        except OSError:
            raise Unavailable('library_mount_unavailable') from None

    def post(self, payload):
        self.request('item/addFromPath', payload)

    def verify_done(self, job, staged):
        library = self.ready()
        if job['intent']:
            payload = job['intent']['payload']
            library = job['intent']['library']
            marker = job['intent']['marker']
        else:
            # Legacy/deduplicated done jobs have no POST intent. Resolve only
            # existing folders; cleanup must never call folder/create or item POST.
            level = self.request('folder/list')
            parent = None
            for name in folder_path(job['spec']['fileName']):
                if not isinstance(level, list):
                    raise Unavailable('eagle_folders_unavailable')
                matches = [item for item in level if item.get('name') == name]
                if len(matches) != 1:
                    raise Held('cleanup_destination_changed')
                parent = matches[0]['id']
                level = matches[0].get('children', [])
            payload = {'path':self.unc_root+'\\'+staged.name,
                       'name':job['spec']['fileName'].split('/')[-1].rsplit('.',1)[0],
                       'website':job['spec']['website'],'tags':job['spec']['tags'],'folderId':parent}
            marker = None
        items = self.find(payload, marker=marker)
        if len(items) != 1 or items[0].get('id') != job['item_id']:
            raise Held('cleanup_registration_changed')
        self.verify(items[0], job, payload, library)
