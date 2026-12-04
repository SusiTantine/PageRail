/**
 * Two local HTTP servers for executor component tests:
 *  - A (http://localhost:<port>)  — the allowlisted site
 *  - B (http://127.0.0.1:<port>)  — an "outside" site that only counts what it receives
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FixtureSite {
  a: string;
  b: string;
  bHits: string[];
  posts: string[];
  close(): Promise<void>;
}

const ZWSP = String.fromCodePoint(0x200b);

export async function startFixtureSite(): Promise<FixtureSite> {
  const bHits: string[] = [];
  const posts: string[] = [];
  const listen = (h: http.RequestListener) =>
    new Promise<http.Server>((res) => {
      const s = http.createServer(h);
      s.listen(0, '127.0.0.1', () => res(s));
    });

  const B = await listen((req, res) => {
    bHits.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<h1>outside</h1>');
  });
  const b = `http://127.0.0.1:${(B.address() as AddressInfo).port}`;

  const A = await listen((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      const html = (h: string, status = 200) => {
        res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Fixture</title></head><body>${h}</body></html>`);
      };
      const redirect = (to: string) => {
        res.writeHead(302, { location: to });
        res.end();
      };
      switch (url.pathname) {
        case '/form':
          return html(`<form method="post" action="/save"><label for="t">Title</label><input id="t" name="t"><button>Save</button></form>`);
        case '/save':
          posts.push(new URLSearchParams(body).get('t') ?? '');
          return redirect(`/item?id=${41 + posts.length}`);
        case '/fail-form':
          return html(`<form method="post" action="/fail-save"><button>Save</button></form>`);
        case '/fail-save':
          posts.push('fail');
          return html('<p>error</p>', 500);
        case '/item':
          return html(`<div id="message" role="status">Saved item ${url.searchParams.get('id')}</div><h1>Item</h1><p>Saved item 999 (decoy)</p>`);
        case '/dup':
          return html(`<button>Save</button><button>Save</button>`);
        case '/slow':
          return html(`<script>setTimeout(() => { const h = document.createElement('h2'); h.textContent = 'Loaded'; document.body.append(h); }, 600)</script>`);
        case '/list': {
          const rows = [
            ['1', 'First   post'],
            ['2', `Hid${ZWSP}den`],
            ['3', 'A very long title that will be truncated'],
            ['4', 'Fourth'],
          ];
          return html(`<table><tbody id="the-list">${rows.map(([id, t]) => `<tr id="row-${id}"><td class="title">${t}</td></tr>`).join('')}</tbody></table>`);
        }
        case '/redirect-out':
          return redirect(`${b}/landing`);
        case '/chain':
          return redirect('/chain2');
        case '/chain2':
          return redirect(`${b}/chain`);
        case '/img-out':
          return html(`<h1>with image</h1><img src="${b}/pixel.png">`);
        case '/popup':
          return html(`<a href="/item?id=7" target="_blank">Open</a><h1>Popup page</h1>`);
        case '/dialog':
          return html(`<button onclick="alert('hi'); document.getElementById('o').textContent='after alert'">Alert</button><p id="o">before</p>`);
        case '/secret':
          return redirect('/login');
        case '/login':
          return html('<h1>Log in</h1>');
        case '/already':
          return html(`<button onclick="void 0">Noop</button>`);
        // ---- iframes, rich text, more locator forms, uploads
        case '/frame-host':
          return html(`<h1>Host</h1><iframe id="ed" src="/frame-inner" style="width:500px;height:200px"></iframe>`);
        case '/frame-inner':
          return html(`<label>Frame field <input id="ff"></label><button onclick="document.getElementById('o').textContent = document.getElementById('ff').value">Copy</button><p id="o"></p>`);
        case '/rich':
          return html(`<div id="body" contenteditable="true" aria-label="Body" style="min-height:40px;border:1px solid"></div>`
            + `<button onclick="document.getElementById('o').textContent = document.getElementById('body').innerText">Preview</button><p id="o"></p>`);
        case '/forms':
          return html(`<img alt="Company logo" src="data:," onclick="document.getElementById('o').textContent='logo'" style="width:20px;height:20px">`
            + `<span title="Delete row" onclick="document.getElementById('o').textContent='deleted'">x</span>`
            + `<ul><li>Alpha <button onclick="document.getElementById('o').textContent='alpha'">Open</button></li>`
            + `<li>Beta <button onclick="document.getElementById('o').textContent='beta'">Open</button></li></ul>`
            + `<button style="display:none">Export</button><button onclick="document.getElementById('o').textContent='export'">Export</button><p id="o"></p>`);
        case '/upload-form':
          return html(`<form method="post" action="/uploaded" enctype="multipart/form-data"><label>Attachment <input type="file" name="f"></label><button>Send</button></form>`);
        case '/uploaded': {
          const m = /filename="([^"]*)"/.exec(body);
          posts.push(`upload:${m?.[1] ?? ''}`);
          return redirect('/item?id=1');
        }
        // ---- dialogs
        case '/confirm':
          return html(`<button onclick="document.getElementById('o').textContent = String(confirm('Delete item 7?'))">Delete</button><p id="o">none</p>`);
        case '/prompt':
          return html(`<button onclick="document.getElementById('o').textContent = String(prompt('Your name?'))">Ask</button><p id="o">none</p>`);
        case '/twice':
          return html(`<button onclick="alert('one'); alert('two'); document.getElementById('o').textContent='done'">Twice</button><p id="o">none</p>`);
        case '/leave':
          return html(`<label for="d">Draft</label><input id="d" oninput="window.onbeforeunload = (e) => { e.preventDefault(); e.returnValue = ''; }"><a href="/form">Away</a>`);
        // ---- recorder pages
        case '/rec-search':
          return html(
            `<form method="get" action="/rec-results"><label>Query <input name="q"></label>`
            + `<label><input type="checkbox" name="drafts"> Include drafts</label>`
            + `<label for="sort">Sort</label><select id="sort" name="sort"><option>Newest</option><option>Oldest</option></select>`
            + `<button>Search</button></form>`
            + `<div id="row-1"><span>Alpha</span><button onclick="this.textContent='Editing'">Edit</button></div>`
            + `<div id="row-2"><span>Beta</span><button onclick="document.getElementById('picked').textContent='row 2'">Edit</button></div>`
            + `<p id="picked"></p>`,
          );
        case '/rec-results': {
          const q = url.searchParams.get('q') ?? '';
          const n = q.length;
          return html(`<h1>Results</h1><p id="total">${n} results (${url.searchParams.get('sort')}${url.searchParams.get('drafts') ? ', drafts' : ''})</p>`);
        }
        case '/rec-upload':
          return html(`<label>Title <input id="t"></label><label>Attachment <input type="file" id="f"></label>`);
        case '/rec-pw':
          return html(`<label>Secret <input type="password"></label><button>Go</button>`);
        // ---- added steps: a button that writes in the background, and one that does not
        case '/xhr-write':
          return html(`<button onclick="fetch('/save', { method: 'POST', body: 't=xhr', headers: { 'content-type': 'application/x-www-form-urlencoded' } })`
            + `.then(() => { document.getElementById('o').textContent = 'sent'; }, () => { document.getElementById('o').textContent = 'failed'; })">Sync</button>`
            + `<button onclick="document.getElementById('o').textContent = 'shown'">Show</button><p id="o">none</p>`);
        case '/spa':
          return html(`<button onclick="history.pushState({}, '', '/spa/done')">Go</button>`);
        default:
          return html('<h1>Home</h1>');
      }
    });
  });
  const a = `http://localhost:${(A.address() as AddressInfo).port}`;

  return {
    a,
    b,
    bHits,
    posts,
    close: () =>
      new Promise<void>((res) => {
        A.closeAllConnections();
        B.closeAllConnections();
        A.close(() => B.close(() => res()));
      }),
  };
}
