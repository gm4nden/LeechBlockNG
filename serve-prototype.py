"""Serve the editable settings prototype on its existing loopback origin."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class PreviewHandler(SimpleHTTPRequestHandler):
    def translate_path(self, path):
        # The installed and standalone editors share Classic's schedule parser.
        if path.partition('?')[0] == '/common.js':
            return str(Path(self.directory).parent / 'common.js')
        return super().translate_path(path)

    def send_head(self):
        path, separator, query = self.path.partition('?')
        # Existing tabs may reuse old root-level modules without contacting the server.
        # A new asset path bypasses those entries without changing the storage origin.
        if path in ('/', '/index.html', '/settings'):
            self.send_response(307)
            self.send_header('Location', '/settings/' + separator + query)
            self.end_headers()
            return None
        if path != '/common.js' and not path.startswith('/settings/'):
            self.send_error(404)
            return None
        self.path = self.path.removeprefix('/settings')
        # An older server may have cached different bytes with the same file timestamp.
        del self.headers['If-Modified-Since']
        return super().send_head()

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


if __name__ == '__main__':
    handler = partial(PreviewHandler, directory=Path(__file__).resolve().with_name('prototype'))
    with ThreadingHTTPServer(('127.0.0.1', 8765), handler) as server:
        print('Prototype: http://127.0.0.1:8765/', flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
