// DolphinFilter website: reads a .blp inside this page and hands it to your own add-on. Nothing is uploaded anywhere.
'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const MAX_FILE = 20 * 1024 * 1024, MAX_JSON = 60 * 1024 * 1024;
  const RATINGS = {   // the same levels as the Mac app: what each one lets through
    grandma: { words: [], scenes: [] }, g: { words: [], scenes: [] },
    pg: { words: ['minced'], scenes: ['scary'] }, pg13: { words: ['minced', 'insults', 'mild', 'crude'], scenes: ['scary'] },
  };
  const CAT = { strong: 'Strong words', mild: 'Mild words', minced: 'Gosh & darn', insults: 'Insults', lord: "Lord's name", crude: 'Crude', suggestive: 'Suggestive', slurs: 'Slurs' };
  if (window.top !== window.self) { document.documentElement.textContent = ''; return; }   // never inside another site's frame
  let blp = null, ext = false;

  const fail = (msg) => { $('err').textContent = msg; $('err').hidden = false; $('plan').hidden = true; blp = null; };
  const num = (x) => typeof x === 'number' && isFinite(x);
  function valid(d) {
    if (!d || typeof d !== 'object' || d.format !== 'blp' || typeof d.title !== 'string' || !d.title.trim()) return false;
    for (const k of ['bleeps', 'scenes', 'lines']) if (d[k] != null && !Array.isArray(d[k])) return false;
    return (d.bleeps || []).every((x) => x && num(x.s) && num(x.e)) && (d.scenes || []).every((x) => x && num(x.s) && num(x.e)) &&
           (d.lines || []).every((x) => x && num(x.s) && num(x.e) && typeof x.text === 'string');
  }
  // a public plan (.pblp, from the library): timings only, so it plays on the service's own timeline
  function fromPublic(p) {
    if (!p || typeof p.title !== 'string' || !Array.isArray(p.bleeps)) return null;
    const pick = (x, ks) => { const o = {}; for (const k of ks) if (x[k] !== undefined) o[k] = x[k]; return o; };
    return { format: 'blp', version: 1, title: p.title.slice(0, 200), duration: p.duration, lines: [], sure: 1, platforms: {},
      bleeps: p.bleeps.map((b) => pick(b, ['s', 'e', 'cat', 'w', 'ok', 'how'])), scenes: (p.scenes || []).map((x) => pick(x, ['s', 'e', 'kind'])),
      library: typeof p.hash === 'string' ? p.hash.slice(0, 16) : '' };
  }
  // a bleep is dropped at a looser strength ONLY where the engines marked it sure (older plans: by word type)
  const dropped = (d, b, r) => (d.sure ? Array.isArray(b.ok) && b.ok.includes(r) : RATINGS[r].words.includes(b.cat));
  async function readBlp(file) {
    if (file.size > MAX_FILE) throw new Error('That file is too big to be a .blp.');
    const buf = new Uint8Array(await file.arrayBuffer());
    let text;
    if (buf[0] === 0x1f && buf[1] === 0x8b) {          // gzip: unpacked here, with a size limit
      const rd = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
      const parts = []; let n = 0;
      for (;;) { const { done, value } = await rd.read(); if (done) break; n += value.length; if (n > MAX_JSON) throw new Error('That file unpacks too big.'); parts.push(value); }
      text = new TextDecoder().decode(await new Blob(parts).arrayBuffer());
    } else text = new TextDecoder().decode(buf);
    let d; try { d = JSON.parse(text); } catch (e) { throw new Error('That file isn\'t a .blp movie plan.'); }
    if (d && d.format === 'pblp') d = fromPublic(d);
    if (!valid(d)) throw new Error('That file isn\'t a .blp movie plan.');
    return d;
  }
  const clock = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return h ? h + 'h ' + m + 'm' : m + 'm'; };
  function stat(label, value) { const d = document.createElement('div'); d.className = 'stat'; const b = document.createElement('b'); b.textContent = value; d.append(b, label); return d; }
  function show() {
    const r = $('rating').value, allow = RATINGS[r];
    const bleeps = (blp.bleeps || []).filter((b) => !dropped(blp, b, r)), scenes = (blp.scenes || []).filter((x) => !allow.scenes.includes(x.kind));
    const dur = num(blp.duration) && blp.duration > 0 ? blp.duration : Math.max(1, ...(blp.lines || []).map((x) => x.e), ...bleeps.map((x) => x.e));
    $('title').textContent = blp.title;
    const svcs = Object.keys(blp.platforms || {}).map((h) => h.replace(/^www\.|^play\./, '').replace(/\.com$/, ''));
    $('meta').textContent = clock(dur) + ' · ' + (blp.lines || []).length + ' caption lines' + (svcs.length ? ' · lined up for ' + svcs.join(', ') : '') +
      (Array.isArray(blp.made_by) && blp.made_by.length ? ' · made by ' + blp.made_by.filter((x) => typeof x === 'string').join(', ') : '');
    const st = $('stats'); st.textContent = '';
    st.append(stat('bleeps', bleeps.length), stat('covered spots', scenes.length));
    const cats = {}; for (const b of bleeps) cats[b.cat] = (cats[b.cat] || 0) + 1;
    for (const [k, v] of Object.entries(cats).sort((a, b) => b[1] - a[1]).slice(0, 6)) st.append(stat(CAT[k] || k, v));
    const bar = $('bar'); bar.textContent = '';
    for (const b of bleeps) { const i = document.createElement('i'); i.className = 'b'; i.style.left = (100 * b.s / dur).toFixed(3) + '%'; i.style.width = Math.max(0.15, 100 * (b.e - b.s) / dur).toFixed(3) + '%'; bar.appendChild(i); }
    for (const c of scenes) { const i = document.createElement('i'); i.className = 'c'; i.style.left = (100 * c.s / dur).toFixed(3) + '%'; i.style.width = Math.max(0.2, 100 * (c.e - c.s) / dur).toFixed(3) + '%'; bar.appendChild(i); }
    const ol = $('moments'); ol.textContent = '';
    const tc = (t) => { t = Math.max(0, Math.floor(t)); return Math.floor(t / 3600) + ':' + String(Math.floor(t / 60) % 60).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0'); };
    const all = bleeps.map((b) => ({ s: b.s, what: 'Bleep: ' + (CAT[b.cat] || b.cat || 'word') + (typeof b.w === 'string' && /\*/.test(b.w) ? ' (' + b.w.slice(0, 20) + ')' : '') }))
      .concat(scenes.map((c) => ({ s: c.s, what: 'Cover: ' + (c.kind || 'scene') + ' for ' + Math.max(1, Math.round(c.e - c.s)) + ' s' + (typeof c.story === 'string' && c.story ? ': ' + c.story.slice(0, 160) : '') })))
      .sort((a, b) => a.s - b.s).slice(0, 3000);
    for (const m of all) { const li = document.createElement('li'), b = document.createElement('b'); b.textContent = tc(m.s); li.append(b, ' ' + m.what); ol.appendChild(li); }
    $('plan').hidden = false; $('err').hidden = true; $('sent').hidden = true;
    $('send').disabled = !ext;
    $('send').textContent = ext ? 'Use this plan in my browser' : 'Add the add-on first (step 1)';
  }
  async function open(file) {
    try { blp = await readBlp(file); } catch (e) { return fail(e.message || 'Couldn\'t read that file.'); }
    const r = blp.plan && RATINGS[blp.plan.rating] ? blp.plan.rating : 'pg13';
    $('rating').value = r; $('story').checked = !(blp.plan && blp.plan.story === false);
    show();
  }
  $('file').addEventListener('change', (e) => { const f = e.target.files && e.target.files[0]; if (f) open(f); });
  const drop = $('drop');
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); const f = e.dataTransfer.files && e.dataTransfer.files[0]; if (f) open(f); });
  $('rating').addEventListener('change', () => blp && show());

  // the add-on answers on this page only (its bridge runs on this site and nowhere else)
  window.addEventListener('message', (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    const m = e.data;
    if (!m || m.source !== 'dolphinfilter-extension') return;
    if (m.type === 'hello') {
      ext = true;
      const n = Array.isArray(m.plans) ? m.plans.length : 0;
      $('ext').textContent = 'Add-on found (version ' + String(m.version || '').slice(0, 12) + '). ' + (n ? n + ' movie plan' + (n === 1 ? '' : 's') + ' in it.' : 'No movie plans in it yet.');
      $('ext').className = 'status';
      const ul = $('saved'); ul.textContent = '';
      for (const p of (Array.isArray(m.plans) ? m.plans : []).slice(0, 25)) {
        if (!p || typeof p.title !== 'string') continue;
        const li = document.createElement('li'), name = document.createElement('span'), rm = document.createElement('button');
        name.textContent = p.title.slice(0, 120) + (typeof p.rating === 'string' ? ' · ' + p.rating.slice(0, 12) : '');
        rm.textContent = 'Remove'; rm.type = 'button';
        rm.addEventListener('click', () => window.postMessage({ source: 'dolphinfilter-site', type: 'remove', title: p.title }, location.origin));
        li.append(name, rm); ul.appendChild(li);
      }
      ul.hidden = !ul.children.length;
      if (blp) show();
    }
    if (m.type === 'saved') {
      $('sent').hidden = false;
      $('sent').className = m.ok ? 'status' : 'status off';
      $('sent').textContent = m.ok ? 'Done. Open ' + blp.title + ' on your streaming service and press play: the plan starts by itself.' : 'Couldn\'t add it: ' + String(m.error || '').slice(0, 120);
    }
  });
  function slimPlan() {
    const rating = $('rating').value;
    return {   // only what the add-on needs: no listening data
      format: 'blp', version: blp.version, title: blp.title, duration: blp.duration, sure: blp.sure ? 1 : undefined,
      lines: blp.lines || [], bleeps: blp.bleeps || [], scenes: blp.scenes || [], platforms: blp.platforms || {},
      plan: { on: true, rating, story: $('story').checked, voice: '', replace: {}, allow: RATINGS[rating] },
    };
  }
  $('send').addEventListener('click', () => {
    if (!blp || !ext) return;
    window.postMessage({ source: 'dolphinfilter-site', type: 'save', blp: slimPlan() }, location.origin);
  });
  // a copy with your choices, packed the same way the app packs it, to send to family and friends
  const packed = async () => new Response(new Blob([JSON.stringify(slimPlan())]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
  const fileName = () => (blp.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'movie') + '.blp';
  const b64url = (bytes) => { let t = ''; for (let i = 0; i < bytes.length; i += 0x8000) t += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(t).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
  const LINK_MAX = 24 * 1024;      // small plans (an episode) ride inside the link itself; bigger ones go along as the file
  // Share: the plan travels in the message. Small ones inside the link after "#" (never sent to any server),
  // bigger ones as the attached .blp. Each person watches on their own account.
  $('share').addEventListener('click', async () => {
    if (!blp) return;
    const gz = await packed(), bytes = new Uint8Array(await gz.arrayBuffer());
    const site = location.origin + location.pathname;
    const lib = blp.libId || '';                         // from the library: the link just names it
    const inLink = !!lib || bytes.length <= LINK_MAX;
    const link = lib ? site + '#lib=' + lib : inLink ? site + '#blp=' + b64url(bytes) : site;
    const text = 'Watch ' + blp.title + ' with DolphinFilter (swears bleeped). Open ' + link + (inLink ? '' : ' and choose the attached ' + fileName() + '.') +
      ' Sign in to your own streaming account as usual.';
    const file = new File([gz], fileName(), { type: 'application/octet-stream' });
    const msg = $('shared'); msg.hidden = false; msg.className = 'status';
    try {
      if (!inLink && navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ title: blp.title, text, files: [file] }); msg.textContent = 'Shared.'; return; }
      if (navigator.share) { await navigator.share({ title: blp.title, text }); msg.textContent = inLink ? 'Shared.' : 'Shared the link. Also send the downloaded file.'; if (!inLink) download(gz); return; }
    } catch (e) { if (e && e.name === 'AbortError') { msg.hidden = true; return; } }
    try { await navigator.clipboard.writeText(text); msg.textContent = 'Message copied: paste it into a text' + (inLink ? '.' : ', and attach the downloaded file.'); }
    catch (e) { msg.textContent = 'Copy this: ' + text.slice(0, 300); }
    if (!inLink) download(gz);
  });
  function download(blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = fileName();
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  $('save').addEventListener('click', async () => { if (blp) download(await packed()); });
  // a library link: "#lib=<title>/<id>" names a public plan in the DolphinFilter Library on GitHub
  (async () => {
    const m = /^#lib=([a-z0-9-]{1,80})\/([0-9a-f]{16})$/.exec(location.hash);
    if (!m) return;
    let r;
    try {
      const path = '/plans/' + m[1] + '/' + m[2] + '.pblp', opt = { credentials: 'omit', referrerPolicy: 'no-referrer' };
      r = await fetch('https://a-hackers-guide.github.io/DolphinFilter-Library' + path, opt).catch(() => null);
      if (!r || !r.ok) r = await fetch('https://raw.githubusercontent.com/A-Hackers-Guide/DolphinFilter-Library/main' + path, opt);
    }
    catch (e) { return fail('Couldn\'t reach the library. Try again in a moment.'); }
    if (!r.ok) return fail('That plan isn\'t in the library (it may be waiting for review).');
    const b = await r.blob();
    await open(b);
    if (blp) blp.libId = m[1] + '/' + m[2];
    $('step2').scrollIntoView();
  })();
  // a shared link: the plan is in the address after "#blp=" (checked exactly like a file)
  (async () => {
    const m = /^#blp=([A-Za-z0-9_-]{16,})$/.exec(location.hash);
    if (!m || m[1].length > 4 * LINK_MAX) return;
    let bytes;
    try { const t = atob(m[1].replace(/-/g, '+').replace(/_/g, '/')); bytes = Uint8Array.from(t, (c) => c.charCodeAt(0)); }
    catch (e) { return fail('That link is broken. Ask for the .blp file instead.'); }
    await open(new Blob([bytes]));
    history.replaceState(null, '', location.pathname);   // the plan stays in this page, not in the address bar
    $('step2').scrollIntoView();
  })();
  window.postMessage({ source: 'dolphinfilter-site', type: 'ping' }, location.origin);
  setTimeout(() => window.postMessage({ source: 'dolphinfilter-site', type: 'ping' }, location.origin), 1200);
})();
