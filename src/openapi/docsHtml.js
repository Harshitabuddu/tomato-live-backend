export function renderDocsHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Tomato Live API Docs</title>
  <style>
    :root {
      --bg: #0f1117;
      --panel: #171a23;
      --border: #262b3a;
      --text: #eef1f7;
      --muted: #9aa4b8;
      --accent: #ef4444;
      --get: #22c55e;
      --post: #3b82f6;
      --code-bg: #0b0d12;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    header {
      border-bottom: 1px solid var(--border);
      background: var(--panel);
      padding: 20px 28px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .dot { width: 12px; height: 12px; border-radius: 999px; background: var(--accent); box-shadow: 0 0 12px var(--accent); }
    h1 { margin: 0; font-size: 20px; }
    .sub { color: var(--muted); font-size: 13px; }
    .auth-bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    input, textarea {
      background: var(--code-bg);
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: 8px;
      padding: 8px 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
    }
    button {
      background: var(--accent);
      color: white;
      border: none;
      border-radius: 8px;
      padding: 8px 14px;
      font-weight: 600;
      cursor: pointer;
      font-size: 13px;
    }
    button.secondary { background: #262b3a; }
    a { color: #93c5fd; text-decoration: none; }
    main { max-width: 1120px; margin: 0 auto; padding: 24px 20px 60px; }
    .tag { margin-top: 26px; font-size: 14px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); }
    .op {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      margin-top: 10px;
      overflow: hidden;
    }
    .op-head {
      padding: 12px 16px;
      display: flex;
      align-items: center;
      gap: 12px;
      cursor: pointer;
    }
    .op-head:hover { background: #1d212d; }
    .method {
      font-size: 11px;
      font-weight: 700;
      padding: 3px 8px;
      border-radius: 6px;
      text-transform: uppercase;
      min-width: 54px;
      text-align: center;
    }
    .GET { background: rgba(34,197,94,.18); color: #86efac; }
    .POST { background: rgba(59,130,246,.18); color: #93c5fd; }
    .path { font-family: ui-monospace, monospace; font-size: 14px; font-weight: 600; }
    .summary { color: var(--muted); font-size: 13px; margin-left: auto; }
    .op-body { display: none; border-top: 1px solid var(--border); padding: 14px 16px; }
    .op.open .op-body { display: block; }
    pre {
      background: var(--code-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px;
      overflow: auto;
      font-size: 12px;
      max-height: 300px;
    }
    .row { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; margin-bottom: 10px; }
    label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 4px; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <div class="dot"></div>
      <div>
        <h1>Tomato Live API Docs</h1>
        <div class="sub">OpenAPI 3.1 interactive reference · <a href="/openapi.json" target="_blank">/openapi.json</a> · <a href="/health" target="_blank">/health</a></div>
      </div>
    </div>
    <div class="auth-bar">
      <input id="token" type="text" placeholder="Bearer JWT token (optional)" size="34" />
      <button class="secondary" onclick="seedQuick()">Quick Eval Seed</button>
    </div>
  </header>
  <main id="app">Loading OpenAPI spec…</main>
  <script>
    let specData = null;

    async function load() {
      const res = await fetch('/openapi.json');
      specData = await res.json();
      render();
    }

    async function seedQuick() {
      const res = await fetch('/api/eval/actors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          riders: 2,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 2
        })
      });
      const json = await res.json();
      if (json.customers?.[0]?.token) {
        document.getElementById('token').value = json.customers[0].token;
      }
      alert('Seeded! Customer token loaded.\\nRestaurant: ' + (json.restaurants?.[0]?.id || 'n/a') + '\\nRider: ' + (json.riders?.[0]?.id || 'n/a'));
    }

    function render() {
      const groups = {};
      for (const [path, methods] of Object.entries(specData.paths || {})) {
        for (const [method, op] of Object.entries(methods)) {
          const tag = (op.tags && op.tags[0]) || 'General';
          if (!groups[tag]) groups[tag] = [];
          groups[tag].push({ path, method: method.toUpperCase(), op });
        }
      }

      const app = document.getElementById('app');
      app.innerHTML = '';
      for (const [tag, items] of Object.entries(groups)) {
        const heading = document.createElement('div');
        heading.className = 'tag';
        heading.textContent = tag;
        app.appendChild(heading);

        for (const item of items) {
          const id = (item.method + item.path).replace(/[^a-zA-Z0-9]/g, '_');
          const el = document.createElement('div');
          el.className = 'op';
          const exampleBody = item.op.requestBody?.content?.['application/json']?.schema?.example
            ? JSON.stringify(item.op.requestBody.content['application/json'].schema.example, null, 2)
            : (item.method === 'POST' ? '{\\n  \\n}' : '');

          el.innerHTML = \`
            <div class="op-head" onclick="this.parentElement.classList.toggle('open')">
              <span class="method \${item.method}">\${item.method}</span>
              <span class="path">\${item.path}</span>
              <span class="summary">\${item.op.summary || ''}</span>
            </div>
            <div class="op-body">
              <div class="row">
                <div>
                  <label>Resolved Path</label>
                  <input id="path_\${id}" value="\${item.path}" style="width:100%" />
                </div>
                <div>
                  <label>Extra Headers (JSON)</label>
                  <input id="hdr_\${id}" value='\${item.path === "/api/orders" && item.method === "POST" ? "{\\"Idempotency-Key\\":\\"demo-key-1\\"}" : "{}"}' style="width:100%" />
                </div>
              </div>
              \${item.method !== 'GET' ? \`<label>Request Body (JSON)</label><textarea id="body_\${id}" rows="5" style="width:100%">\${exampleBody}</textarea>\` : ''}
              <div style="margin-top:10px;display:flex;gap:8px;align-items:center">
                <button onclick="sendReq('\${item.method}','\${id}')">Execute</button>
                <span id="status_\${id}" class="sub"></span>
              </div>
              <pre id="out_\${id}" style="display:none;margin-top:10px"></pre>
            </div>
          \`;
          app.appendChild(el);
        }
      }
    }

    async function sendReq(method, id) {
      const path = document.getElementById('path_' + id).value;
      const token = document.getElementById('token').value.trim();
      const hdrText = document.getElementById('hdr_' + id).value || '{}';
      const out = document.getElementById('out_' + id);
      const statusEl = document.getElementById('status_' + id);
      let headers = {};
      try { headers = JSON.parse(hdrText); } catch { statusEl.textContent = 'Invalid headers JSON'; return; }
      if (token && !headers.Authorization) headers.Authorization = 'Bearer ' + token;

      const opts = { method, headers };
      if (method !== 'GET') {
        const bodyEl = document.getElementById('body_' + id);
        if (bodyEl && bodyEl.value.trim()) {
          headers['Content-Type'] = 'application/json';
          opts.body = bodyEl.value;
        }
      }

      statusEl.textContent = 'Sending...';
      try {
        const res = await fetch(path, opts);
        const text = await res.text();
        statusEl.textContent = 'HTTP ' + res.status;
        out.style.display = 'block';
        try {
          out.textContent = JSON.stringify(JSON.parse(text), null, 2);
        } catch {
          out.textContent = text;
        }
      } catch (err) {
        statusEl.textContent = 'Network error';
        out.style.display = 'block';
        out.textContent = String(err);
      }
    }

    load();
  </script>
</body>
</html>`;
}
