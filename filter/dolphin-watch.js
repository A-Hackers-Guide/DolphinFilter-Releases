/* DolphinFilter live filter for streaming sites.
 *
 * Runs inside the streaming page (every frame). It never touches the protected video or audio data:
 * it reads the service's own caption files, works out exactly when each bad word is spoken, and then
 * controls the player like a remote would - mute + dolphin chirp, clean captions, cover or skip scenes.
 *
 * Caption sources, best first:
 *   1. the player's built-in text tracks (Apple HLS)        - exact media timing
 *   2. caption files the player downloads (VTT/TTML/SRT/YouTube json3) - timing checked against what's shown
 *   3. captions drawn on screen (any player)                - fallback, with "surprise rewind"
 */
(() => {
  'use strict';
  if (window.__DFW__) return;
  const CFG0 = window.__DFW_CONFIG__ || {};
  try { delete window.__DFW_CONFIG__; } catch (e) { window.__DFW_CONFIG__ = undefined; }
  const TOKEN = CFG0.token || '';
  const CFG = Object.assign({
    enabled: true, chirp: true, chirpVolume: 1, cleanCaptions: true, hideCaptions: false,
    censorPage: true, safetyDelay: true, holdSeconds: 6, wholeLine: false, pad: 0.3,
    rewindSeconds: 1.6, scenes: [], noPip: true, theater: true,
  }, CFG0);
  const IS_TOP = window === window.top;
  // wrapped built-ins still look like the originals (some players refuse to run when they see a wrapper)
  const _fnStr = Function.prototype.toString;
  const disguised = new WeakMap();
  const disguise = (fn, orig) => { try { disguised.set(fn, orig); Object.defineProperty(fn, 'name', { value: orig.name, configurable: true }); Object.defineProperty(fn, 'length', { value: orig.length, configurable: true }); } catch (e) {} return fn; };
  if (!(CFG.off || []).includes('tostring')) try {
    const ts = function toString() { return _fnStr.call(disguised.get(this) || this); };
    disguised.set(ts, _fnStr);
    Object.defineProperty(Function.prototype, 'toString', { value: ts, configurable: true, writable: true });
  } catch (e) {}
  const OFF = (k) => (CFG.off || []).indexOf(k) >= 0;   // debugging: turn single hooks off
  const now = () => performance.now() / 1000;

  // ------------------------------------------------------------------ messaging to the app
  const post = (type, data = {}) => {
    try { window.webkit.messageHandlers.dfw.postMessage(Object.assign({ type, top: IS_TOP, host: location.host }, data)); } catch (e) {}
  };
  const logEv = (msg) => post('log', { msg });
  if (CFG.debug) {
    window.addEventListener('error', (e) => post('jserr', { msg: String(e.message).slice(0, 200), file: String(e.filename || '').slice(-80), line: e.lineno }));
    window.addEventListener('unhandledrejection', (e) => post('jserr', { msg: 'rejection: ' + String(e.reason && (e.reason.stack || e.reason.message) || e.reason).slice(0, 300) }));
  }

  // ------------------------------------------------------------------ word matcher (port of pipeline/words.py)
  const buildMatcher = () => {
    const tokRe = new RegExp(CFG.token_re || "[^a-z0-9'*\\-]+", 'g');
    const norm = (w) => {
      w = String(w).toLowerCase().replace(/[\u2019\u2018]/g, "'").trim().replace(tokRe, '').replace(/-/g, '');
      return w.replace(/^'+|'+$/g, '');
    };
    const allow = new Set((CFG.allow || []).map(String));
    const allowPhrases = (CFG.allow_phrases || []).map((p) => p.map(String));
    const exact = new Map(), prefixes = [], phrases = [];
    const roots = new Set();
    const lineCats = new Set();          // kinds that dolphin the whole caption line (crude jokes)
    let lordOn = false;
    for (const [cat, info] of Object.entries(CFG.categories || {})) {
      if ((info.on === false && !(CFG.catsOn || []).includes(cat)) || (CFG.catsOff || []).includes(cat)) continue;
      if (info.line) lineCats.add(cat);
      if (cat === 'lord') lordOn = true;
      for (let entry of info.words || []) {
        if (!entry.includes(':')) entry = 'exact:' + entry;
        let [kind, text] = [entry.slice(0, entry.indexOf(':')), entry.slice(entry.indexOf(':') + 1).trim().toLowerCase()];
        if (!text) continue;
        if (kind === 'phrase') {
          const toks = [], bleep = [];
          for (const raw of text.split(/\s+/)) {
            bleep.push(raw.startsWith('[') && raw.endsWith(']'));
            toks.push(norm(raw.replace(/^\[+|\]+$/g, '')));
          }
          if (!bleep.some(Boolean)) bleep.fill(true);
          if (toks.length === 1) { exact.set(toks[0], { cat, text: toks[0] }); roots.add(toks[0]); }
          else { phrases.push({ cat, toks, bleep }); toks.forEach((t, i) => bleep[i] && roots.add(t)); }
          continue;
        }
        const t = norm(text);
        roots.add(t);
        if (kind === 'prefix') prefixes.push({ cat, text: t }); else exact.set(t, { cat, text: t });
      }
    }
    prefixes.sort((a, b) => b.text.length - a.text.length);
    phrases.sort((a, b) => b.toks.length - a.toks.length);
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // quick "could this text contain anything?" test so we skip most page text instantly
    const pre = roots.size ? new RegExp([...roots].filter(Boolean).map(esc).join('|') + '|\\*', 'i') : /\*/;
    const allowHit = (w) => { for (const a of allow) if (w.includes(a)) return true; return false; };

    const matchWord = (raw) => {
      const w = norm(raw);
      if (!w) return null;
      if (w.includes('*') && /^[a-z]{0,3}\*+[a-z]{0,4}$/.test(w) && /[a-z]/.test(w)) return { cat: 'strong', text: w };
      if (allow.has(w)) return null;
      if (exact.has(w)) return exact.get(w);
      const base = w.endsWith("'s") ? w.slice(0, -2) : w;
      if (exact.has(base)) return exact.get(base);
      for (const r of prefixes) {
        if (w.startsWith(r.text)) return r;
        if (r.text.length >= 4 && w.includes(r.text) && !allowHit(w)) return r;
      }
      return null;
    };
    const tokEq = (a, b) => a === b || (a.endsWith("'s") ? a.slice(0, -2) : a) === (b.endsWith("'s") ? b.slice(0, -2) : b);

    /** text -> [{cs, ce, word, cat}] character ranges of bad words */
    // YouTube auto-captions print a bleeped swear as "[ __ ]"; other services use "[bleep]" / "[censored]"
    const BLEEP_RE = /\[\s*_{2,}\s*\]|\[\s*(?:bleep(?:ed|s|ing)?|censored|expletive|beep|bleeps)\s*\]|\(\s*(?:bleep|beep)\s*\)/gi;
    // Worship content (sermons, Bible teaching): the Lord's name is said with reverence there, so only clearly
    // profane uses ("oh my G-d", "for C-'s sake", the cursing compounds) are hidden. Turned on by what the captions say.
    const rev = { on: false, marks: 0, lines: 0 };
    const REV_RE = /\b(amen|hallelujah|scriptures?|bible|psalms?|gospel|pray(?:er|ers|ing)?|church|worship|holy spirit|heavenly father|in jesus'? name|word of god|sermon|pastor|preach\w*|salvation|savio(?:u)?r|disciples?|apostles?|righteousness|congregation|lord's supper|the cross)\b/gi;
    const PROFANE_NEAR = /(oh,?\s+my|for\s+\w+'?s?\s+sake|swear\s+to|damn|dammit|hell|what\s+the|holy\s+(?:crap|cow|sh)|good\s+lord,|jesus,\s+(?:mary|man|dude))/i;
    const noteReverence = (text) => {
      rev.lines++;
      const m = text.match(REV_RE); if (m) rev.marks += m.length;
      if (CFG.reverent === true && !rev.on && rev.marks >= 4 && rev.marks * 40 >= rev.lines) rev.on = true;   // off for now: everything is filtered the same
    };
    // Bible words that are plain teaching in a sermon (Eden, stoning, "sexual immorality", hell as doctrine, Balaam's ass)
    const BIBLE_WORD = /^(naked|nakedness|stoned|stoning|sexual|sexually|negro|negroes|hell|adultery|harlot|virgin)$/i;
    const keepReverent = (text, hits) => !rev.on ? hits : hits.filter((h) => {
      const near = text.slice(Math.max(0, h.cs - 14), Math.min(text.length, h.ce + 10));
      const w = (h.word || '').toLowerCase();
      if (h.cat === 'lord') return PROFANE_NEAR.test(near) || /damn|dammit/i.test(w);
      if (BIBLE_WORD.test(w)) return /what the|the hell (?:out|up|is|are)|hell yeah|naked pictures|sexy/i.test(near);
      if (w === 'ass' && /donkey|colt|ox|jaw|balaam|bone|rode|riding|saddle/i.test(text)) return false;
      return true;
    });
    const find = (text) => keepReverent(text, findAll(text));
    const findAll = (text) => {
      if (!text) return [];
      if (BLEEP_RE.test(text)) {
        BLEEP_RE.lastIndex = 0;
        const out = [], seen = []; let mm;
        while ((mm = BLEEP_RE.exec(text))) { out.push({ cs: mm.index, ce: mm.index + mm[0].length, word: '[bleep]', cat: 'strong', ti: -1 }); seen.push([mm.index, mm.index + mm[0].length]); }
        BLEEP_RE.lastIndex = 0;
        // blank them out and match the rest normally (keeps positions)
        let rest = text;
        for (const [a, b] of seen) rest = rest.slice(0, a) + ' '.repeat(b - a) + rest.slice(b);
        return out.concat(find(rest)).sort((a, b) => a.cs - b.cs);
      }
      const vain = [];
      // God's name as an exclamation at the start of a sentence ("God, I love this part." "Jesus!") — but not a prayer
      if (lordOn && /[a-z]/.test(text)) {     // all-capitals captions (sermons, news) are left to the phrase lists
        // at a line start, after . ! ?, or after a SPEAKER LABEL (then only "God", not shouted "GOD" in all-caps captions)
        const VR = /(^\s*|[.!?♪]\s+|^\s*-\s*|^\s*[A-Z][A-Z.']{1,15}(?: [A-Z][A-Z.']{1,15})? (?=God|Jesus|Christ|Lord))(God|GOD|god|Jesus|JESUS|Christ|CHRIST|Lord|LORD|Hell|HELL)(\s*[,!?—–]|\s*$)(?!\s*(?:[Ww]e|[Yy]ou(?!(?:'re| are| look) (?:so |really |very |just |such )?(?:hard|ugly|gross|disgusting|kidding|joking|crazy|insane|annoying|terrible|awful|horrible|stupid|dumb|like|an? ))|[Tt]hank|[Oo]ur|I pray|[Hh]elp|[Ff]ather|[Bb]less|[Hh]ear|[Pp]lease|[Ll]et|[Mm]ay|[Gg]rant|[Ff]orgive|[Ll]ead|[Ii]n your|WE|YOU|THANK|OUR|HELP|FATHER|BLESS|HEAR|PLEASE|LET|MAY|GRANT|FORGIVE|LEAD)\b)/g;
        let vm;
        while ((vm = VR.exec(text))) { const cs = vm.index + vm[1].length; vain.push({ cs, ce: cs + vm[2].length, word: vm[2].toLowerCase(), cat: /^hell$/i.test(vm[2]) ? 'mild' : 'lord', ti: -1 }); }
      }
      if (!pre.test(text)) return vain;
      const toks = [];
      const re = /\S+/g; let m;
      while ((m = re.exec(text))) toks.push({ raw: m[0], cs: m.index, ce: m.index + m[0].length, n: norm(m[0]) });
      const used = new Set(), hits = [];
      for (const ap of allowPhrases) {
        for (let i = 0; i + ap.length <= toks.length; i++) {
          if (ap.every((t, k) => toks[i + k].n.replace(/'/g, '') === t)) for (let k = 0; k < ap.length; k++) used.add(i + k);
        }
      }
      for (const r of phrases) {
        for (let i = 0; i + r.toks.length <= toks.length; i++) {
          let ok = true;
          for (let k = 0; k < r.toks.length; k++) if (used.has(i + k) || !tokEq(toks[i + k].n, r.toks[k])) { ok = false; break; }
          if (!ok) continue;
          r.toks.forEach((_, k) => { used.add(i + k); if (r.bleep[k]) hits.push({ cs: toks[i + k].cs, ce: toks[i + k].ce, word: toks[i + k].n, cat: r.cat, ti: i + k }); });
        }
      }
      toks.forEach((t, i) => {
        if (used.has(i)) return;
        const r = matchWord(t.raw);
        if (r) hits.push({ cs: t.cs, ce: t.ce, word: t.n, cat: r.cat, ti: i });
      });
      for (const v of vain) if (!hits.some((h) => h.cs < v.ce && h.ce > v.cs)) hits.push(v);
      return hits.sort((a, b) => a.cs - b.cs);
    };
    const censor = (text) => {
      const hits = find(text);
      if (!hits.length) return text;
      let out = '', p = 0;
      for (const h of hits) {
        // keep leading/trailing punctuation of the token, replace the word itself
        const tok = text.slice(h.cs, h.ce);
        const lead = tok.match(/^[^A-Za-z0-9*]*/)[0], trail = tok.match(/[^A-Za-z0-9*]*$/)[0];
        out += text.slice(p, h.cs) + lead + '\u{1F42C}' + trail;
        p = h.ce;
      }
      return out + text.slice(p);
    };
    /** captions: a crude-joke line is replaced whole; otherwise just the words */
    /** "[crude: body joke] 🐬": what kind of thing was hidden, in clean words */
    const crudeLabel = (hits) => {
      const lh = hits.find((h) => lineCats.has(h.cat)) || {};
      if (lh.cat === 'suggestive') return '\u{1F42C} Click-click! [lovey-dovey talk swam away]';
      const w = (lh.word || '').toLowerCase();
      const kind = /^(meth|hero|ecst|snort|mari|cocain|weed|stoned|shroom|high|drug|pot|crack|lsd|acid|joint|blunt|bong)/.test(w) ? 'drug talk'
        : /^(pen|vag|test|scrot|nut|ball|crot|groin|genit|pub|boob|breast|nip|butt|anus|anal|rect|pec|schl|wien|cock|dick|bum)/.test(w) ? 'body joke'
        : /^(poo|pee|fart|toilet|turd|crap|piss|brown pants|shart)/.test(w) ? 'bathroom joke'
        : 'adult talk';
      const say = { 'drug talk': 'Bloop! [drug talk swam away]', 'body joke': 'Squeak! [a rude body joke swam away]',
        'bathroom joke': 'Pffft! [a potty joke swam away]', 'adult talk': 'Splash! [grown-up talk swam away]' }[kind];
      return '\u{1F42C} ' + say;
    };
    const censorLine = (text) => {
      const hits = find(text);
      if (hits.some((h) => lineCats.has(h.cat))) return crudeLabel(hits);
      return censor(text);
    };
    return { find, censor, censorLine, norm, pre, lineCats, crudeLabel, noteReverence, rev };
  };
  let M = buildMatcher();

  // ------------------------------------------------------------------ cue store
  // cue: {s, e, text, src, words?: [{t, e, w}]}; windows: {s, e, src, word, cat}
  const S = {
    cues: [], keys: new Set(), windows: [], sources: {}, // src -> {kind, offset, exact, calibrated, obs: []}
    stats: { muted: 0, lines: 0, chirps: 0, rewinds: 0, covered: 0, skipped: 0 },
  };
  const src = (key, kind, exactTiming) => {
    if (!S.sources[key]) S.sources[key] = { kind, offset: 0, exact: !!exactTiming, calibrated: !!exactTiming, obs: [], cues: 0, maxEnd: 0 };
    return S.sources[key];
  };
  const normText = (t) => String(t).toLowerCase().replace(/\u{1F42C}/gu, '').replace(/[^a-z0-9]+/g, '');

  // Captions for the deaf describe sounds: use them to see scenes coming (works even when the picture is locked)
  const SDH = {
    scary: /\[[^\]]*\b(scream\w*|shriek\w*|screech\w*|gunshots?|gunfire|gun\s*fires?|explosions?|explodes|growl\w*|snarl\w*|roar\w*|ominous|eerie|creepy|suspenseful|sinister|horror|terrified|blood-?curdling|wail\w*|sobbing\s+hysterically|bones?\s+crack\w*|stab\w*|slash\w*|thud\w*|jump\s*scare|monster|demonic|chainsaw)\b[^\]]*\]/i,
    sexual: /\[[^\]]*\b(moan(?:s|ing)?|sexual|orgasm\w*|sex|thrust\w*|bed\s*creak\w*|passionate(?:ly)?\s+kiss\w*|making\s+love|grunting\s+rhythmically|kissing\s+(?:loudly|passionately))\b[^\]]*\]|\([^)]*\b(moan(?:s|ing)?|sexual|orgasm\w*)\b[^)]*\)/i,
    gore: /\[[^\]]*\b(bones?\s+(?:crunch|crack|snap)\w*|flesh\s+(?:tear|rip)\w*|squelch\w*|gor(?:e|y)|dismember\w*|decapitat\w*|entrails|intestines|gushing\s+blood|blood\s+(?:spurt|splatter|gush)\w*|skin\s+rip\w*)\b[^\]]*\]/i,
  };
  S.autoScenes = [];
  function sdhScene(c) {
    if (!CFG.autoScenes) return;
    for (const [kind, re] of Object.entries(SDH)) {
      if (!re.test(c.text)) continue;
      if ((CFG.autoKinds || ['sexual', 'gore']).indexOf(kind) < 0) continue;
      const s = c.s - 1.5, e = c.e + 2.5;
      const near = S.autoScenes.find((x) => x.src === c.src && s <= x.e + 15 && e >= x.s - 15);   // one cover for a whole stretch, not many short ones
      if (near) { near.s = Math.min(near.s, s); near.e = Math.max(near.e, e); }
      else S.autoScenes.push({ s, e, kind, src: c.src, auto: true });
    }
  }

  // ------------------------------------------------------------------ word placement inside a caption line
  // Speech time follows syllables, not letters ("through" is one beat, "idea" three). Pauses sit at commas and
  // sentence ends. Captions usually appear a little before the speech and stay up after it, so trim those first.
  function syllables(w) {
    w = w.toLowerCase().replace(/[^a-z]/g, '');
    if (!w) return /\d/.test(w) ? 2 : 0;
    if (w.length <= 3) return 1;
    w = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '');
    const m = w.match(/[aeiouy]{1,2}/g);
    return Math.max(1, m ? m.length : 1);
  }
  function placeWord(c, h) {
    const text = c.text, re = /\S+/g, toks = [];
    let m;
    while ((m = re.exec(text))) {
      const raw = m[0], sy = /\d/.test(raw) ? raw.replace(/\D/g, '').length * 1.5 : syllables(raw);
      const pause = /[.!?…]["')\]]*$/.test(raw) ? 1.6 : /[,;:—–-]["')\]]*$/.test(raw) ? 0.8 : 0;
      const noise = /^[\[(♪]/.test(raw) || /^[A-Z]{2,}:?$/.test(raw) && raw.length > 2 && text.toUpperCase() !== text;   // [SOUND], SPEAKER labels
      toks.push({ cs: m.index, ce: m.index + raw.length, sy: noise ? 0 : Math.max(0.6, sy) + 0.5, pause: noise ? 0 : pause });
    }
    const lead = Math.min(0.25, (c.e - c.s) * 0.06), tail = Math.min(0.5, (c.e - c.s) * 0.12);
    const s0 = c.s + lead, d = Math.max(0.3, c.e - tail - s0);
    let tot = 0; for (let i = 0; i < toks.length; i++) tot += toks[i].sy + (i < toks.length - 1 ? toks[i].pause : 0);
    tot = Math.max(1, tot);
    let acc = 0, a = 0, b = 0, got = false;
    for (let i = 0; i < toks.length; i++) {
      const tk = toks[i];
      if (!got && tk.ce > h.cs) { a = acc; got = true; }
      acc += tk.sy;
      if (got && tk.ce >= h.ce) { b = acc; break; }
      if (i < toks.length - 1) acc += tk.pause;
    }
    if (!got) { a = 0; b = tot; }
    if (b <= a) b = Math.min(tot, a + 1);
    const per = d / tot;
    // uncertainty grows with distance from the nearest edge of the line (people speed up and slow down)
    const fromEdge = Math.min(a, tot - b) * per;
    const slack = Math.min(0.35, 0.1 + 0.07 * fromEdge + 0.02 * d);
    return { s: s0 + a * per - slack, e: s0 + b * per + slack };
  }

  function addCue(c) {
    c.text = String(c.text || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
    if (!c.text || !(c.e > c.s) || !isFinite(c.s)) return;
    if (!c.at) c.at = now();
    const k = c.src + '|' + c.s.toFixed(2) + '|' + c.text.slice(0, 24);
    if (S.keys.has(k)) return;
    S.keys.add(k);
    c.norm = normText(c.text);
    M.noteReverence(c.text);
    S.cues.push(c);
    const so = S.sources[c.src];
    so.cues++; so.maxEnd = Math.max(so.maxEnd, c.e);
    S.stats.lines++;
    sdhScene(c);
    let hitsNow = M.find(c.text);
    // crude jokes come in runs: once a crude line is found, the lines right after it in the same back-and-forth
    // (no real pause, up to 20 s) are part of the bit and become dolphins too. After a pause the story plays on.
    if (M.lineCats.size) {
      const crude = hitsNow.some((h) => M.lineCats.has(h.cat));
      const ch = S.crudeChain && S.crudeChain[c.src];
      S.crudeChain = S.crudeChain || {};
      if (crude) {
        S.crudeChain[c.src] = { start: ch && c.s - ch.end < 1.2 && c.s >= ch.end - 0.5 ? ch.start : c.s, end: c.e, n: 0 };
        // the setup right before the punchline ("I'm the Messiah. I... am...") is part of the joke too
        let nextS = c.s;
        const prev = S.cues.filter((x) => x.src === c.src && x !== c && x.e <= c.s + 0.3 && x.s >= c.s - 8).sort((a, b) => b.s - a.s);
        for (const p of prev.slice(0, CFG.crudeRuns ? 1 : 0)) {          // only the line right before, and only if it runs straight into it
          if (nextS - p.e > 0.6 || p.setupHidden || (p.e - p.s) > 3.5) break;
          p.setupHidden = true; nextS = p.s;
          S.windows.push({ s: p.s - 0.1, e: p.e + 0.1, src: p.src, word: '(joke)', cat: [...M.lineCats][0], cue: p });
          if (CFG.dumpCues) post('cue', { s: +p.s.toFixed(2), e: +p.e.toFixed(2), src: p.src, dolphin: 'joke-setup', text: p.text });
        }
      }
      else if (CFG.crudeRuns && ch && c.s >= ch.end - 0.5 && c.s - ch.end < 1.2 && c.e - ch.start < 9 && (ch.n = (ch.n || 0) + 1) <= 2) {   // at most 2 follow-up lines
        hitsNow = [{ cs: 0, ce: c.text.length, word: '(joke)', cat: [...M.lineCats][0], ti: 0 }];
        ch.end = c.e;
        c.crudeRun = true;
      }
    }
    for (const h of hitsNow) {
      let ws, we;
      if (M.lineCats.has(h.cat)) {               // crude joke: the whole line
        ws = c.s; we = c.e;
      } else if (c.words && c.words.length) {    // word-timed captions: exact
        const w = c.words.find((x) => x.cs <= h.cs && h.cs < x.ce) || c.words[Math.max(0, Math.min(c.words.length - 1, h.ti || 0))];
        ws = w.t; we = w.e;
      } else if (CFG.wholeLine || M.lineCats.has(h.cat) || (CFG.grandma && /♪/.test(c.text))) {   // Grandma: iffy song lines go whole
        ws = c.s; we = c.e;
      } else if (c.learned && c.learned[h.cs]) {   // a word time this app heard before (saved timing map)
        ws = c.learned[h.cs][0]; we = c.learned[h.cs][1];
      } else {                                     // place the word by syllables and the speaker's pace
        const p = placeWord(c, h);
        ws = p.s; we = p.e;
      }
      const pad = CFG.pad;
      if (CFG.neverMiss !== false && !LISTENERS.has(c.src)) {
        // never miss: the whole caption line, a little before and after, whatever the word timing says
        // the word with a margin that grows with the line (a long line places a word less surely); while the
        // source isn't lined up with the sound yet, the whole line counts instead (see winSpan)
        const m = Math.min(1.4, 0.55 + 0.08 * (c.e - c.s));   // + half a second: lining up is good to about that
        S.windows.push({ s: Math.max(c.s - 0.4, ws - m), e: Math.min(c.e + 0.4, we + m), ls: c.s - 0.4, le: c.e + 0.4,
          src: c.src, word: h.word, cat: h.cat, cue: c, said: c.text.slice(h.cs, h.ce) });
        continue;
      }
      S.windows.push({ s: Math.max(c.s - 0.25, ws - pad), e: Math.min(c.e + 0.35, we + pad) + 0.0, src: c.src, word: h.word, cat: h.cat, cue: c, said: c.text.slice(h.cs, h.ce) });
    }
    if (CFG.dumpCues) post('cue', { s: +c.s.toFixed(2), e: +c.e.toFixed(2), src: c.src, dolphin: c.crudeRun ? 'joke-run' : [...new Set(hitsNow.map((h) => h.cat))].join(',') || '-', text: c.text });
    if (S.heard && S.heard.length && hitsNow.length) { const o = offsetOf(c.src); snapToHeard(S.heard.filter((w) => w.e > c.s + o - 1 && w.s < c.e + o + 1)); }
    S.windows.sort((a, b) => a.s - b.s);
    // clean the text of native cues in place so the shown captions are clean too
    if (c.vtt && CFG.cleanCaptions) { try { const cl = c.crudeRun ? '\u{1F42C} [still swimming past that joke]' : M.censorLine(c.vtt.text); if (cl !== c.vtt.text) c.vtt.text = cl; } catch (e) {} }
  }

  /** word lists changed (e.g. a per-channel rule): rebuild the matcher and every scheduled dolphin */
  function rematch() {
    M = buildMatcher();
    const old = S.cues; S.cues = []; S.keys = new Set(); S.windows = []; S.autoScenes = [];
    for (const k of Object.keys(S.sources)) { S.sources[k].cues = 0; }
    S.stats.lines = 0;
    for (const c of old) { delete c.norm; addCue(c); }
  }

  /** the site moved to another video without reloading (next episode, up-next): forget the old show's captions */
  let navKey = location.pathname + location.search.replace(/[?&](t|start|time)=[^&]*/g, '');
  setInterval(() => {
    const k = location.pathname + location.search.replace(/[?&](t|start|time)=[^&]*/g, '');
    if (k === navKey) return;
    navKey = k;
    const keep = S.cues.filter((c) => c.src.startsWith('yt:') || now() - c.at < 4);
    S.cues = []; S.keys = new Set(); S.windows = []; S.autoScenes = [];
    for (const key of Object.keys(S.sources)) {
      if (!keep.some((c) => c.src === key)) delete S.sources[key];
      else { S.sources[key].cues = 0; if (!S.sources[key].exact) { S.sources[key].calibrated = false; S.sources[key].obs = []; } }
    }
    S.stats.lines = 0;
    for (const c of keep) { delete c.norm; addCue(c); }
    post('nav', { kept: keep.length });
  }, 700);

  // ------------------------------------------------------------------ caption file parsers
  const tsec = (h, m, s, ms) => (+h || 0) * 3600 + (+m || 0) * 60 + (+s || 0) + (+ms || 0) / 1000;
  function parseVTT(txt, key, out) {
    let map = 0;
    const tm = txt.match(/X-TIMESTAMP-MAP=([^\n]+)/);
    if (tm) {
      const mp = tm[1].match(/MPEGTS:(\d+)/), lc = tm[1].match(/LOCAL:(?:(\d+):)?(\d+):(\d+)[.,](\d+)/);
      if (mp) map = (+mp[1]) / 90000 - (lc ? tsec(lc[1], lc[2], lc[3], lc[4].padEnd(3, '0').slice(0, 3)) : 0);
    }
    const so = src(key, 'vtt', false);
    if (tm) { so.tsMap = true; so.tsMapVal = map; }
    const re = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})[^\n]*\n([\s\S]*?)(?:\n\s*\n|$)/g;
    let m, n = 0;
    while ((m = re.exec(txt.replace(/\r/g, '')))) {
      const cs = tsec(m[1], m[2], m[3], m[4].padEnd(3, '0')) + map, ce = tsec(m[5], m[6], m[7], m[8].padEnd(3, '0')) + map;
      if (out) out.push([cs, ce]);
      addCue({ s: cs, e: ce, text: m[9], src: key });
      n++;
    }
    return n;
  }
  function parseTTML(txt, key) {
    let doc;
    try { doc = new DOMParser().parseFromString(txt, 'application/xml'); } catch (e) { return 0; }
    const root = doc.documentElement;
    if (!root || root.nodeName === 'parsererror') return 0;
    const attr = (el, name) => el.getAttribute(name) || el.getAttribute('ttp:' + name) ||
      el.getAttributeNS('http://www.w3.org/ns/ttml#parameter', name);
    const tick = parseFloat(attr(root, 'tickRate')) || 10000000;
    const fps = parseFloat(attr(root, 'frameRate')) || 30;
    const tt = (v) => {
      if (!v) return NaN;
      let m;
      if ((m = v.match(/^(\d+):(\d{2}):(\d{2})(?:[.,](\d+))?$/))) return tsec(m[1], m[2], m[3], ((m[4] || '0') + '000').slice(0, 3));
      if ((m = v.match(/^(\d+):(\d{2}):(\d{2}):(\d+)(?:\.\d+)?$/))) return tsec(m[1], m[2], m[3]) + (+m[4]) / fps;
      if ((m = v.match(/^([\d.]+)(h|m|s|ms|f|t)$/))) {
        const x = parseFloat(m[1]);
        return { h: x * 3600, m: x * 60, s: x, ms: x / 1000, f: x / fps, t: x / tick }[m[2]];
      }
      return NaN;
    };
    const ps = doc.getElementsByTagNameNS('*', 'p');
    if (!ps.length) return 0;
    src(key, 'ttml', false);
    let n = 0;
    for (const p of ps) {
      let b = tt(p.getAttribute('begin')), e = tt(p.getAttribute('end'));
      if (!isFinite(e)) { const d = tt(p.getAttribute('dur')); if (isFinite(d)) e = b + d; }
      // inherit an offset from a parent <div begin=..>
      let par = p.parentElement, off = 0;
      while (par && par !== root) { const pb = tt(par.getAttribute && par.getAttribute('begin')); if (isFinite(pb)) off += pb; par = par.parentElement; }
      if (!isFinite(b) || !isFinite(e)) continue;
      const clone = p.cloneNode(true);
      for (const br of clone.getElementsByTagNameNS('*', 'br')) br.replaceWith(doc.createTextNode(' '));
      addCue({ s: b + off, e: e + off, text: clone.textContent, src: key });
      n++;
    }
    return n;
  }
  function parseJSON3(obj, key) {
    if (!obj || !Array.isArray(obj.events)) return 0;
    src(key, 'youtube', /^yt:/.test(key));   // YouTube's own caption times are on the player's clock
    let n = 0;
    for (const ev of obj.events) {
      if (!ev.segs || ev.tStartMs == null) continue;
      const s = ev.tStartMs / 1000, e = s + (ev.dDurationMs || 2000) / 1000;
      let text = '', words = [];
      ev.segs.forEach((sg, i) => {
        const t = s + (sg.tOffsetMs || 0) / 1000;
        const cs = text.length;
        text += sg.utf8 || '';
        words.push({ t, cs, ce: text.length });
      });
      words = words.filter((w) => text.slice(w.cs, w.ce).trim());
      words.forEach((w, i) => { w.e = i + 1 < words.length ? Math.max(w.t + 0.15, words[i + 1].t) : e; w.t -= 0.05; });
      if (text.trim() === '' || text === '\n') continue;
      addCue({ s, e, text, src: key, words: words.length > 1 ? words : null });
      n++;
    }
    return n;
  }
  // which caption source a URL belongs to; YouTube captions are kept per video (previews and the next video fetch theirs too)
  function subKey(url) {
    try {
      const u = new URL(url, location.href);
      if (/timedtext/.test(u.pathname) && u.searchParams.get('v')) return 'yt:' + u.searchParams.get('v');
      return u.host + u.pathname.replace(/[^/]*$/, '');
    } catch (e) { return 'file'; }
  }
  function currentYouTubeId() {
    if (!/youtube\.com|youtube-nocookie\.com|youtu\.be/.test(location.host)) return '';
    try { const p = document.getElementById('movie_player'); const d = p && p.getVideoData && p.getVideoData(); if (d && d.video_id) return d.video_id; } catch (e) {}
    const m = /[?&]v=([\w-]{6,})/.exec(location.search) || /\/(?:shorts|embed|live)\/([\w-]{6,})/.exec(location.pathname);
    return m ? m[1] : '';
  }
  function sniffAndParse(text, url) {
    if (!text || text.length < 10) return;
    const head = text.slice(0, 600);
    const key = subKey(url);
    let n = 0;
    try {
      if (/^\uFEFF?WEBVTT/.test(head) || /\n\d{1,2}:\d{2}[.,]\d{3}\s*-->/.test(head)) n = parseVTT(text, key);
      else if (/<tt[\s>]/.test(text.slice(0, 4000))) n = parseTTML(text, key);
      else if (/^\s*\{/.test(head) && /"events"\s*:/.test(text.slice(0, 20000))) n = parseJSON3(JSON.parse(text), key);
      else if (/^\s*\d+\s*\n\d{2}:\d{2}:\d{2},\d{3}\s*-->/.test(head)) n = parseVTT(text, key);
      else if (/<tt[\s>]/.test(text)) {           // TTML inside MP4 fragments (stpp)
        const xs = text.match(/<\?xml[\s\S]*?<\/tt>|<tt[\s>][\s\S]*?<\/tt>/g) || [];
        xs.forEach((x) => { n += parseTTML(x, key); });
      }
    } catch (e) { logEv('caption parse error ' + e); }
    if (n) post('captions', { source: key, lines: n, kind: S.sources[key] && S.sources[key].kind });
  }
  const looksLikeSubs = (url, ctype) =>
    /\.(vtt|webvtt|ttml|ttml2|dfxp|srt|xml)(\?|$)|timedtext|subtitle|caption|\/subs?\/|texttrack|imsc|\.m4s.*(text|sub)/i.test(url || '') ||
    /vtt|ttml|dfxp|xml|subrip/i.test(ctype || '');

  // ------------------------------------------------------------------ caption prefetch from the stream's playlist
  // HLS/DASH players list their caption files in the playlist even when CC is off. We fetch the English ones
  // (plain text, never locked) and read the whole show ahead. Timing is fitted to the playlist's segment clock.
  const PRE = { lists: new Map(), seenManifests: new Set() };
  const _fetch0 = window.fetch;
  const preGet = (u) => _fetch0.call(window, u, { credentials: 'include' }).then((r) => { if (!r.ok) throw new Error(r.status); return r.text(); });
  function onManifest(text, url) {
    if (!CFG.autoCaptions || !text || PRE.seenManifests.has(url)) return;
    PRE.seenManifests.add(url);
    try {
      if (/#EXT-X-MEDIA:[^\n]*TYPE=SUBTITLES/.test(text)) {
        const subs = text.split(/\r?\n/).filter((l) => /^#EXT-X-MEDIA:.*TYPE=SUBTITLES/.test(l) && /URI="/.test(l));
        const en = subs.filter((l) => /LANGUAGE="en/i.test(l) && !/FORCED=YES/i.test(l));
        const pick = en.find((l) => /describes-music-and-sound|SDH|CC/i.test(l)) || en[0];
        if (pick) preList(new URL(pick.match(/URI="([^"]+)"/)[1], url).href);
      } else if (/<MPD[\s>]/.test(text)) {
        const doc = new DOMParser().parseFromString(text, 'application/xml');
        for (const as of doc.getElementsByTagName('AdaptationSet')) {
          const mime = (as.getAttribute('mimeType') || '') + ' ' + (as.getAttribute('contentType') || '');
          const lang = as.getAttribute('lang') || '';
          if (!/text|vtt|ttml/i.test(mime) || !/^en/i.test(lang)) continue;
          const roles = [...as.getElementsByTagName('Role')].map((r) => r.getAttribute('value')).join(' ');
          if (/forced/i.test(roles)) continue;
          const rep = as.getElementsByTagName('Representation')[0];
          const base = (rep && rep.getElementsByTagName('BaseURL')[0]) || as.getElementsByTagName('BaseURL')[0];
          const tmpl = as.getElementsByTagName('SegmentTemplate').length || (rep && rep.getElementsByTagName('SegmentTemplate').length);
          if (base && !tmpl) {   // one caption file for the whole show
            const mpdBase = doc.getElementsByTagName('BaseURL')[0];
            const u = new URL(base.textContent.trim(), mpdBase && mpdBase !== base ? new URL(mpdBase.textContent.trim(), url) : url).href;
            preGet(u).then((t) => { sniffAndParse(t, u); post('prefetch', { kind: 'dash', lines: S.stats.lines }); }).catch(() => {});
            break;
          }
        }
      }
    } catch (e) {}
  }
  async function preList(u) {
    if (PRE.lists.has(u)) return;
    const L = { segs: [], fetched: new Set(), done: new Set(), key: 'pre:' + u.replace(/[?#].*$/, '').replace(/[^/]*$/, ''), cons: [], busy: 0 };
    PRE.lists.set(u, L);
    try {
      const txt = await preGet(u);
      if (/#EXT-X-KEY:(?!.*METHOD=NONE)/.test(txt)) return;
      let t = 0, d = 0;
      for (const raw of txt.split(/\r?\n/)) {
        const l = raw.trim();
        if (l.startsWith('#EXTINF:')) d = parseFloat(l.slice(8));
        else if (l && !l.startsWith('#')) { L.segs.push({ s: t, e: t + d, u: new URL(l, u).href }); t += d; }
      }
      if (L.segs.length === 1 && L.segs[0].e - L.segs[0].s > 600) L.single = true;   // one file for the whole show
      post('prefetch', { kind: 'hls', segments: L.segs.length });
    } catch (e) {}
  }
  // the offset that puts every caption inside the playlist segment it came from
  function preFit(L) {
    let lo = -1e9, hi = 1e9;
    for (const [segS, segE, cs, ce] of L.cons) { lo = Math.max(lo, segS - ce); hi = Math.min(hi, segE - cs); }
    if (!(hi >= lo)) return null;
    const so = S.sources[L.key];
    const m = (so && so.tsMapVal) || 0;
    // likely clocks first: as written, without the MPEG-TS header, or with the usual 1.4 s / 10 s stream start
    const cands = [0, -m, -m + 1.4, -m + 10, 1.4, -1.4, 10, -10];
    for (const c of cands) if (c >= lo - 0.05 && c <= hi + 0.05) return { off: c, width: hi - lo, snapped: true };
    return { off: (lo + hi) / 2, width: hi - lo };
  }
  setInterval(() => {
    if (!CFG.autoCaptions || !CFG.enabled || !PRE.lists.size) return;
    const v = mainVideo();
    const t = v ? v.currentTime : 0;
    if (v && /^https?:/.test(v.currentSrc || '') && /\.m3u8|mpegurl/i.test(v.currentSrc)) return;   // Safari-style player: its own tracks are exact
    for (const L of PRE.lists.values()) {
      if (!L.segs.length) continue;
      if (Object.entries(S.sources).some(([k, so]) => k !== L.key && so.cues > 0 && (so.exact || so.calibrated) && trusted(k))) continue;   // the player's own captions are here
      // near playback first (for the fit), then the rest of the show; it keeps going while you're paused, faster
      const want = L.segs.filter((sg) => !L.fetched.has(sg.u) && (L.single || sg.e > t - 10));
      want.sort((a, b) => Math.abs(a.s - t) - Math.abs(b.s - t));
      const lanes = v && v.paused ? 6 : 3;
      while (L.busy < lanes && want.length) {
        const sg = want.shift();
        L.fetched.add(sg.u); L.busy++;
        preGet(sg.u).then((txt) => {
          const got = [];
          if (/^\uFEFF?WEBVTT/.test(txt.slice(0, 50))) parseVTT(txt, L.key, got); else sniffAndParse(txt, sg.u);
          if (!L.single) for (const [cs, ce] of got) L.cons.push([sg.s, sg.e, cs, ce]);
          const so = S.sources[L.key];
          if (so && !L.single && L.cons.length >= 6) {
            const f = preFit(L);
            if (f) { so.offset = f.off; if ((f.snapped || f.width < 1.2) && !so.calibrated) { so.calibrated = true; post('calibrated', { source: L.key, offset: +f.off.toFixed(2), how: 'playlist' }); } }
          } else if (so && L.single) { so.calibrated = true; }
          L.done.add(sg.u);
        }).catch(() => { L.fetched.delete(sg.u); L.fails = (L.fails || 0) + 1; }).finally(() => { L.busy--; });
      }
    }
  }, 1200);

  // fetch
  const _fetch = window.fetch;
  if (_fetch && !OFF('fetch')) {
    window.fetch = function (input, init) {
      const p = _fetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        p.then((r) => {
          try {
            const ct = r.headers.get('content-type') || '';
            const len = +(r.headers.get('content-length') || 0);
            if ((/mpegurl|dash\+xml/i.test(ct) || /\.(m3u8|mpd)(\?|$)/i.test(url)) && len < 4e6) { r.clone().text().then((t) => onManifest(t, r.url || url)).catch(() => {}); return; }
            if (len > 8e6 || /video|audio|image|font|mpegurl|dash\+xml/i.test(ct)) return;
            if (!looksLikeSubs(url, ct) && !/json|text\/plain|octet/i.test(ct)) return;
            if (/json/i.test(ct) && !/timedtext|caption|subtitle/i.test(url)) return;
            r.clone().arrayBuffer().then((buf) => {
              if (buf.byteLength > 8e6) return;
              const txt = new TextDecoder('utf-8').decode(buf);
              sniffAndParse(txt, url);
            }).catch(() => {});
          } catch (e) {}
        }, () => {});
      } catch (e) {}
      return p;
    };
  }
  // XHR
  const XO = XMLHttpRequest.prototype.open, XS = XMLHttpRequest.prototype.send;
  if (!OFF('xhr')) XMLHttpRequest.prototype.open = function (m, url) { this.__dfwUrl = String(url || ''); return XO.apply(this, arguments); };
  if (!OFF('xhr')) XMLHttpRequest.prototype.send = function () {
    try {
      this.addEventListener('load', () => {
        try {
          const url = this.__dfwUrl, ct = this.getResponseHeader('content-type') || '';
          if (/mpegurl|dash\+xml/i.test(ct) || /\.(m3u8|mpd)(\?|$)/i.test(url)) {
            try { onManifest(this.responseType === '' || this.responseType === 'text' ? this.responseText : this.responseType === 'arraybuffer' ? new TextDecoder().decode(this.response) : '', this.responseURL || url); } catch (e) {}
            return;
          }
          if (/video|audio|image|mpegurl|dash\+xml/i.test(ct)) return;
          if (!looksLikeSubs(url, ct) && !(/json/i.test(ct) && /timedtext|caption|subtitle/i.test(url))) {
            // captions sent as plain binary with no telling name: peek at the first bytes
            if (/octet|binary|text\/plain/i.test(ct) || !ct) {
              let head = '';
              if (this.responseType === 'arraybuffer' && this.response && this.response.byteLength < 3e6) head = new TextDecoder().decode(new Uint8Array(this.response, 0, Math.min(300, this.response.byteLength)));
              else if ((this.responseType === '' || this.responseType === 'text') && this.responseText.length < 3e6) head = this.responseText.slice(0, 300);
              if ((/^\uFEFF?\s*</.test(head) && /<tt[\s>:]/.test(head)) || /^\uFEFF?WEBVTT/.test(head) || /^\uFEFF?\s*1\s*\r?\n\d\d:\d\d:\d\d,\d{3}/.test(head)) {
                sniffAndParse(this.responseType === 'arraybuffer' ? new TextDecoder('utf-8').decode(this.response) : this.responseText, url);
              }
            }
            return;
          }
          let txt = null;
          if (this.responseType === '' || this.responseType === 'text') txt = this.responseText;
          else if (this.responseType === 'arraybuffer' && this.response && this.response.byteLength < 8e6) txt = new TextDecoder('utf-8').decode(this.response);
          else if (this.responseType === 'json' && this.response) { parseJSON3(this.response, subKey(url)); return; }
          else if (this.responseType === 'document' && this.response) txt = new XMLSerializer().serializeToString(this.response);
          else if (this.responseType === 'blob' && this.response && this.response.size < 8e6) { this.response.text().then((t) => sniffAndParse(t, url)); return; }
          if (txt) sniffAndParse(txt, url);
        } catch (e) {}
      });
    } catch (e) {}
    return XS.apply(this, arguments);
  };
  if (_fetch && window.fetch !== _fetch) disguise(window.fetch, _fetch);
  if (XMLHttpRequest.prototype.open !== XO) disguise(XMLHttpRequest.prototype.open, XO);
  if (XMLHttpRequest.prototype.send !== XS) disguise(XMLHttpRequest.prototype.send, XS);

  // ------------------------------------------------------------------ Dolphin Ears: listen ahead (unencrypted streams only)
  // Players download audio a few seconds before it plays. We hand those chunks to the engine to transcribe,
  // so a dolphin is scheduled before the word is heard. Encrypted (DRM) audio is detected and never touched.
  const EARS = { n: 0, sent: 0, words: 0, drm: false, seen: new Set(), sbs: new Set(), heardTo: -1, pacingOff: false, waits: 0 };
  const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const hasBox = (u8, name, limit) => {
    const a = name.charCodeAt(0), b = name.charCodeAt(1), c = name.charCodeAt(2), d = name.charCodeAt(3);
    for (let i = 0, n = Math.min(u8.length - 4, limit || u8.length); i < n; i++) if (u8[i] === a && u8[i + 1] === b && u8[i + 2] === c && u8[i + 3] === d) return true;
    return false;
  };
  function hookMSE(MS) {
    if (!MS || !MS.prototype || MS.prototype.__dfw) return;
    MS.prototype.__dfw = true;
    const add = MS.prototype.addSourceBuffer;
    MS.prototype.addSourceBuffer = function (mime) {
      const sb = add.apply(this, arguments);
      try {
        const m = String(mime).toLowerCase();
        const audio = /^audio\//.test(m) || /mp4a|opus|vorbis|ac-3|ec-3|flac/.test(m);
        if (audio) EARS.sbs.add(sb);
        if (audio) sb.__dfwEars = { sid: 'e' + (++EARS.n) + Math.random().toString(36).slice(2, 6), mime: m, muxed: /^video\//.test(m), init: null, pend: [], pendBytes: 0, firstSent: false };
      } catch (e) {}
      return sb;
    };
    disguise(MS.prototype.addSourceBuffer, add);
  }
  if (!OFF('mse')) { hookMSE(window.MediaSource); hookMSE(window.ManagedMediaSource); hookMSE(window.WebKitMediaSource); }
  if (window.SourceBuffer && !OFF('mse')) {
    const app = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function (data) {
      try { if (CFG.ears && CFG.enabled && this.__dfwEars) earsTake(this, data); } catch (e) {}
      return app.apply(this, arguments);
    };
    disguise(SourceBuffer.prototype.appendBuffer, app);
  }
  function earsTake(sb, data) {
    const E = sb.__dfwEars;
    const u8 = data instanceof ArrayBuffer ? new Uint8Array(data.slice(0)) : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    if (E.muxed && u8.length > 3e6) return;                    // too heavy to copy: big muxed video chunk
    const isMp4Init = hasBox(u8, 'moov', 4096) || hasBox(u8, 'ftyp', 64);
    const isWebmInit = u8[0] === 0x1a && u8[1] === 0x45 && u8[2] === 0xdf && u8[3] === 0xa3;
    if (E.drm && !(isMp4Init || isWebmInit)) return;        // locked content: never read it
    if (isMp4Init || isWebmInit) {
      const why = ['enca', 'encv', 'pssh', 'tenc', 'sinf'].filter((b) => hasBox(u8, b));
      if (why.length) {   // DRM: hands off
        E.drm = true; EARS.drm = true; post('ears', { state: 'drm', why: why.join(','), mime: E.mime, len: u8.length }); return;
      }
      if (E.drm) { E.drm = false; post('ears', { state: '' }); }   // e.g. a locked ad ended, the show isn't locked
      E.init = u8; E.firstSent = false; E.pend = []; E.pendBytes = 0;
      return;
    }
    if (!E.init && !/mp2t|mpeg|aac/.test(E.mime)) return;
    // players re-append the same audio when they switch quality: only send each chunk once
    let h = u8.length;
    const head = Math.min(u8.length, 1024);                 // box headers hold the timestamp: hash them fully
    for (let i = 0; i < head; i++) h = (h * 31 + u8[i]) | 0;
    for (let i = head; i < u8.length; i += Math.max(1, (u8.length / 512) | 0)) h = (h * 31 + u8[i]) | 0;
    h = h + ':' + (sb.timestampOffset || 0);
    if (EARS.seen.has(h)) return;
    EARS.seen.add(h); if (EARS.seen.size > 5000) EARS.seen.clear();
    E.pend.push(u8); E.pendBytes += u8.length;
    // send about every 3 s of audio (or right away for big chunks)
    const now_ = now();
    if (!E.lastSend) E.lastSend = now_;
    if (!E.muxed || E.pendBytes > 40000 || now_ - E.lastSend > 3) earsFlush(sb);   // audio-only pieces are small: send right away
  }
  // exact mode: keep listening even with captions, so each caption word lands on the moment it is really said
  const listenToo = () => CFG.exact !== false && CFG.ears;
  /** never miss: a show that plays with nothing to read ahead (no captions, and not listened to ahead) stays silent */
  const NOCAP = { since: 0, told: false, el: null };
  function noCaptionsGuard(v, t) {
    if (v.paused || t < 0.5) { NOCAP.since = 0; return false; }
    const caps = Object.entries(S.sources).some(([k, so]) => !LISTENERS.has(k) && so.cues > 0 && !(so.kind === 'outside' && !so.aligned) &&
      !(k.startsWith('yt:') && currentYouTubeId() && k !== 'yt:' + currentYouTubeId()));
    const earsAhead = EARS.heardTo - t > 0.8 && !EARS.drm;
    const guard = !caps && !earsAhead && (v.duration > 90 || !isFinite(v.duration));   // short clips and previews: no
    if (!guard) { if (NOCAP.el) NOCAP.el.style.display = 'none'; NOCAP.since = 0; return false; }
    if (!NOCAP.since) NOCAP.since = now();
    if (!NOCAP.told) { NOCAP.told = true; post('warn', { msg: 'No captions to read ahead, so the sound stays off. Turn on CC/subtitles in the player to hear it filtered.' }); }
    if (!NOCAP.el) {
      NOCAP.el = document.createElement('div');
      NOCAP.el.textContent = '\u{1F42C} Sound is off: the dolphins need captions to keep this clean. Turn on CC / Subtitles in the player.';
      Object.assign(NOCAP.el.style, { position: 'fixed', left: '50%', top: '18px', transform: 'translateX(-50%)', zIndex: 2147483647, padding: '10px 18px',
        borderRadius: '20px', background: 'rgba(10,60,110,0.9)', color: '#fff', font: '600 15px -apple-system, system-ui, sans-serif', pointerEvents: 'none' });
    }
    const host = document.fullscreenElement || document.webkitFullscreenElement || document.body;
    if (NOCAP.el.parentElement !== host) host.appendChild(NOCAP.el);
    const lining = Object.values(S.sources).some((so) => so.kind === 'outside' && !so.aligned && so.cues > 0);
    const say = lining ? '\u{1F42C} Lining up your movie plan with what\'s playing… sound is back in a few seconds.'
      : '\u{1F42C} Sound is off: the dolphins need captions to keep this clean. Turn on CC / Subtitles in the player.';
    if (NOCAP.el.textContent !== say) NOCAP.el.textContent = say;
    NOCAP.el.style.display = 'block';
    return true;
  }
  // Video-only AirPlay hands the stream to the TV: the TV fetches its own sound (and may pick another language),
  // so no mute or dolphin made here can reach it. Only Screen Mirroring keeps the dolphins on the TV: block the rest.
  const AIR = { el: null, told: false };
  function airGuard(v) {
    for (const m of media()) if (!m.__dfwNoAir) {
      m.__dfwNoAir = true;
      try { m.disableRemotePlayback = true; } catch (e) {}
      m.setAttribute('x-webkit-airplay', 'deny');
    }
    const wireless = !!(v.webkitCurrentPlaybackTargetIsWireless || (v.remote && v.remote.state === 'connected'));
    if (!wireless) { if (AIR.el) AIR.el.style.display = 'none'; return false; }
    if (!v.paused) { try { v.pause(); } catch (e) {} }
    if (!AIR.told) {
      AIR.told = true;
      post('warn', { msg: 'AirPlay sends the video straight to the TV, where the dolphins can\'t reach it. Stop AirPlay and use Screen Mirroring instead.' });
    }
    if (!AIR.el) {
      AIR.el = document.createElement('div');
      AIR.el.textContent = '\u{1F42C} Paused: AirPlay plays this on the TV with no filter. Stop AirPlay in the player, then use Control Center → Screen Mirroring.';
      Object.assign(AIR.el.style, { position: 'fixed', left: '50%', top: '18px', transform: 'translateX(-50%)', zIndex: 2147483647, padding: '10px 18px',
        borderRadius: '20px', background: 'rgba(140,30,30,0.92)', color: '#fff', font: '600 15px -apple-system, system-ui, sans-serif', pointerEvents: 'none', maxWidth: '80vw', textAlign: 'center' });
    }
    const host = document.fullscreenElement || document.webkitFullscreenElement || document.body;
    if (AIR.el.parentElement !== host) host.appendChild(AIR.el);
    AIR.el.style.display = 'block';
    return true;
  }
  function haveCaptions() { return Object.entries(S.sources).some(([k, so]) => so.kind !== 'ears' && so.cues > 0 && trusted(k)); }
  function earsFlush(sb) {
    const E = sb.__dfwEars;
    if (!E.pend.length) return;
    const tot = new Uint8Array(E.pendBytes); let o = 0;
    for (const p of E.pend) { tot.set(p, o); o += p.length; }
    E.pend = []; E.pendBytes = 0; E.lastSend = now();
    if (haveCaptions() && !listenToo()) { E.firstSent = false; return; }   // captions already cover it: no need to listen
    const msg = { sid: E.sid, seg: b64(tot), tso: sb.timestampOffset || 0 };
    if (!E.firstSent && E.init) { msg.init = b64(E.init); E.firstSent = true; }
    if (earsWait) msg.flush = true;
    EARS.sent++; EARS.lastSid = E.sid;
    post('earschunk', msg);
  }
  // Native HLS players (Safari-style <video src="...m3u8">) skip MediaSource, so we read the playlist ourselves
  // and fetch the sound a little ahead of playback. Encrypted playlists are never touched.
  const HLS = { src: '', segs: null, init: null, sent: new Set(), busy: false, state: '', sid: '' };
  const absURL = (u, base) => { try { return new URL(u, base).href; } catch (e) { return u; } };
  const getText = (u) => _fetch0.call(window, u, { credentials: 'include' }).then((r) => { if (!r.ok) throw new Error(r.status); return r.text(); });
  async function hlsLoad(src) {
    HLS.src = src; HLS.segs = null; HLS.init = null; HLS.initSent = false; HLS.sent = new Set(); HLS.state = 'loading'; HLS.sid = 'h' + Math.random().toString(36).slice(2, 8);
    try {
      let url = src, txt = await getText(url);
      if (/#EXT-X-STREAM-INF/.test(txt)) {
        // master playlist: an English/default audio rendition if there is one, else the lightest stream
        const lines = txt.split(/\r?\n/);
        const audio = lines.filter((l) => /^#EXT-X-MEDIA:.*TYPE=AUDIO/.test(l) && /URI="/.test(l));
        const pick = audio.find((l) => /LANGUAGE="en/i.test(l) && /DEFAULT=YES/.test(l)) || audio.find((l) => /LANGUAGE="en/i.test(l)) || audio.find((l) => /DEFAULT=YES/.test(l)) || audio[0];
        if (pick) url = absURL(pick.match(/URI="([^"]+)"/)[1], url);
        else {
          let best = null;
          for (let i = 0; i < lines.length; i++) {
            const m = /^#EXT-X-STREAM-INF:.*?BANDWIDTH=(\d+)/.exec(lines[i]);
            if (m && lines[i + 1] && !lines[i + 1].startsWith('#') && (!best || +m[1] < best.bw)) best = { bw: +m[1], uri: lines[i + 1].trim() };
          }
          if (!best) throw new Error('no streams');
          url = absURL(best.uri, url);
        }
        txt = await getText(url);
      }
      if (/#EXT-X-KEY:(?!.*METHOD=NONE)/.test(txt) || /#EXT-X-SESSION-KEY/.test(txt)) { HLS.state = 'drm'; EARS.drm = true; post('ears', { state: 'drm', why: 'hls-key' }); return; }
      HLS.media = url;
      if (!/#EXT-X-ENDLIST/.test(txt)) {
        // live: place each piece on the video clock with its wall-clock time (PROGRAM-DATE-TIME) and the stream's start date
        HLS.live = true;
        if (!/#EXT-X-PROGRAM-DATE-TIME/.test(txt)) { HLS.state = 'live'; return; }
        HLS.segs = []; HLS.liveTxt = txt; hlsLiveMerge(txt); HLS.state = 'ready'; return;
      }
      HLS.live = false;
      const segs = []; let t = 0, dur = 0;
      for (const raw of txt.split(/\r?\n/)) {
        const l = raw.trim();
        if (l.startsWith('#EXTINF:')) dur = parseFloat(l.slice(8));
        else if (l.startsWith('#EXT-X-MAP:')) { const m = /URI="([^"]+)"/.exec(l); if (m) HLS.init = absURL(m[1], url); }
        else if (l && !l.startsWith('#')) { segs.push({ s: t, e: t + dur, u: absURL(l, url) }); t += dur; }
      }
      HLS.segs = segs; HLS.state = 'ready';
    } catch (e) { HLS.state = 'blocked'; if (CFG.debug) logEv('hls blocked ' + e); }
    if (CFG.debug) logEv('hls ' + HLS.state + ' live=' + !!HLS.live + ' segs=' + (HLS.segs ? HLS.segs.length : 0));
  }
  function hlsLiveMerge(txt) {
    const v = mainVideo();
    const sd = v && v.getStartDate ? v.getStartDate().getTime() : NaN;
    if (!(sd > 1e12)) return;                // not known yet (Safari reports 0 until the stream's clock is set)
    let pdt = NaN, dur = 0;
    const have = new Set(HLS.segs.map((x) => x.u));
    for (const raw of txt.split(/\r?\n/)) {
      const l = raw.trim();
      if (l.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) pdt = Date.parse(l.slice(25));
      else if (l.startsWith('#EXTINF:')) dur = parseFloat(l.slice(8));
      else if (l.startsWith('#EXT-X-MAP:')) { const m = /URI="([^"]+)"/.exec(l); if (m) HLS.init = absURL(m[1], HLS.media); }
      else if (l && !l.startsWith('#')) {
        const u = absURL(l, HLS.media);
        if (isFinite(pdt) && !have.has(u)) { const s0 = (pdt - sd) / 1000; HLS.segs.push({ s: s0, e: s0 + dur, u }); }
        if (isFinite(pdt)) pdt += dur * 1000;
      }
    }
    if (HLS.segs.length > 400) HLS.segs = HLS.segs.slice(-200);
  }
  async function hlsTick() {
    if (!CFG.ears || !CFG.enabled || HLS.busy) return;
    const v = mainVideo();
    if (!v) return;
    const src = v.currentSrc || v.src || '';
    if (!/^https?:/.test(src) || !/\.m3u8|mpegurl|\/hls\//i.test(src)) return;     // MSE (blob:) players are handled by the SourceBuffer hook
    if (src !== HLS.src) { HLS.busy = true; await hlsLoad(src); HLS.busy = false; return; }
    if (HLS.state !== 'ready') return;
    if (haveCaptions() && !listenToo()) return;   // captions already cover it
    if (HLS.live && now() - (HLS.lastReload || 0) > 3) {          // live playlists grow: re-read every few seconds
      HLS.lastReload = now(); HLS.busy = true;
      try { hlsLiveMerge(await getText(HLS.media)); } catch (e) {}
      HLS.busy = false;
    }
    const t = v.currentTime;
    const next = HLS.segs.find((sg) => sg.e > t && sg.s < t + 25 && !HLS.sent.has(sg.u));
    if (!next) return;
    HLS.busy = true;
    try {
      const msg = { sid: HLS.sid, at: next.s };
      if (HLS.init && !HLS.initSent) {
        msg.init = b64(new Uint8Array(await (await _fetch0.call(window, HLS.init, { credentials: 'include' })).arrayBuffer())); HLS.initSent = true;
      }
      const buf = new Uint8Array(await (await _fetch0.call(window, next.u, { credentials: 'include' })).arrayBuffer());
      if (buf.length < 6e6) { msg.seg = b64(buf); HLS.sent.add(next.u); EARS.sent++; EARS.lastSid = HLS.sid; if (earsWait) msg.flush = true; post('earschunk', msg); }
      else HLS.sent.add(next.u);
    } catch (e) { HLS.state = 'blocked'; }
    HLS.busy = false;
  }
  setInterval(() => { hlsTick(); }, 1000);

  // ---- plain video files (<video src="movie.mp4">): the engine reads the same address a little ahead and listens
  const PROG = { src: '', next: 0, sid: '' };
  function progTick() {
    if (!CFG.ears || !CFG.enabled) return;
    const v = mainVideo();
    if (!v || !v.duration) return;
    const src = v.currentSrc || v.src || '';
    if (!/^https?:/.test(src) || /\.mpd/i.test(src) || EARS.drm) return;
    // streams are read by the page itself (hlsTick); only if the page isn't allowed to, the engine reads them
    if (/\.m3u8|mpegurl|\/hls\//i.test(src) && !(HLS.src === src && HLS.state === 'blocked' && isFinite(v.duration))) return;
    if (haveCaptions() && !listenToo()) return;
    const t = v.currentTime;
    if (src !== PROG.src || t > PROG.next + 1 || t < PROG.start - 1) {           // new video or a jump: start from here
      PROG.src = src; PROG.start = PROG.next = Math.max(0, t - 0.5); PROG.sid = 'p' + Math.random().toString(36).slice(2, 8);
    }
    if (PROG.next >= v.duration - 0.05 || PROG.next - t > 20) return;           // far enough ahead
    if (EARS.heardTo < PROG.next - 16 && EARS.sent > 0 && now() - (PROG.lastAt || 0) < 15) return;   // two pieces already being heard
    const dur = Math.min(8, v.duration - PROG.next);
    const msg = { sid: PROG.sid, url: src, from: +PROG.next.toFixed(3), dur: +dur.toFixed(3), ref: location.href };
    if (earsWait) msg.flush = true;
    PROG.next += dur; PROG.lastAt = now();
    EARS.sent++; EARS.lastSid = PROG.sid;
    post('earschunk', msg);
  }
  setInterval(() => { try { progTick(); } catch (e) {} }, 700);

  // send what's waiting when playback is held (no new data arrives to trigger a send)
  setInterval(() => { for (const sb of EARS.sbs) { const E = sb.__dfwEars; if (E && E.pend.length && now() - (E.lastSend || 0) > 1) earsFlush(sb); } }, 500);
  /** captions say WHICH word, listening says exactly WHEN: move each caption window onto the heard word */
  function snapToHeard(words) {
    const heard = words.map((w) => ({ s: w.s, e: w.e, w: w.w, hit: M.find(String(w.w)) }));
    for (const win of S.windows) {
      if (win.exact || win.src === 'ears' || !win.cue || win.word === '(joke)' || M.lineCats.has(win.cat)) continue;
      const o = offsetOf(win.src), c = win.cue, cs = c.s + o, ce = c.e + o;
      if (heard.length && (heard[heard.length - 1].e < cs - 0.5 || heard[0].s > ce + 0.5)) continue;
      let best = null, bd = 1e9;
      const mid = (win.s + win.e) / 2 + o;
      for (const hw of heard) {
        if (hw.e < cs - 0.6 || hw.s > ce + 0.6) continue;
        const a = normText(hw.w), b = normText(win.said || win.word);
        const same = hw.hit.some((x) => x.cat === win.cat) || (a.length > 1 && (a === b || b.startsWith(a) || a.startsWith(b)));
        if (!same) continue;
        const dd = Math.abs((hw.s + hw.e) / 2 - mid);
        if (dd < bd) { bd = dd; best = hw; }
      }
      if (!best || best.used) continue;
      best.used = true;
      // the word may have been heard in pieces ("god" + "damn"): take the following pieces while they spell it out
      let end = best.e, got = normText(best.w);
      const want = normText(win.said || win.word);
      for (let i = heard.indexOf(best) + 1; i < heard.length && got.length < want.length; i++) {
        const nx = heard[i], g2 = got + normText(nx.w);
        if (nx.s - end > 0.25 || !want.startsWith(g2.slice(0, want.length))) break;
        got = g2; end = nx.e; nx.used = true;
      }
      best = { ...best, e: end };
      win.s = best.s - o - (CFG.exactPad ?? 0.08); win.e = best.e - o + (CFG.exactPad ?? 0.08); win.exact = 'heard';
      if (S.learnedNew) S.learnedNew.push({ s: +(best.s).toFixed(2), e: +(best.e).toFixed(2), w: win.word, c: c.text.slice(0, 40) });
    }
    S.windows.sort((a, b) => a.s - b.s);
  }
  /** Line captions up with the real sound: words a listener heard (exact video times) are looked up in each caption
   *  source; the time shift most matches agree on is that source's offset. Works for any shift (Disney+ caption times
   *  can be minutes away from the video clock). */
  const ALIGN = {};
  function alignFromHeard(words) {
    if (AD.on) return;                                     // an ad: its words say nothing about the movie's timing
    const good = words.filter((w) => normText(w.w).length >= 5 && !/^(there|their|about|would|could|should|right|thing|think|going|really|people|because|what's|that's)$/i.test(normText(w.w)));
    if (!good.length) return;
    for (const [key, so] of Object.entries(S.sources)) {
      if (LISTENERS.has(key) || so.cues < 5) continue;
      const A = ALIGN[key] = ALIGN[key] || { votes: new Map(), n: 0 };
      for (const w of good) {
        const n = normText(w.w);
        let found = 0; const cands = [];
        for (const c of S.cues) {
          if (c.src !== key) continue; if (c._n == null) c._n = normText(c.text); if (!c._n.includes(n)) continue;
          // where in the line the word sits says roughly when it was said in the caption's own clock
          const frac = (c._n.indexOf(n) + n.length / 2) / Math.max(1, c._n.length);
          cands.push(Math.round((w.s - (c.s + frac * (c.e - c.s))) * 2) / 2);
          if (++found > 40) break;            // a very common word: too many places to say anything
        }
        if (so.anchors) for (const an of so.anchors) { if (an.w === n && cands.length < 40) cands.push(Math.round((w.s - an.t) * 2) / 2); }
        if (cands.length) {
          for (const bin of cands) A.votes.set(bin, (A.votes.get(bin) || 0) + 1 / cands.length); A.n++;
          (A.recent = A.recent || []).push({ t: w.s, cands });
        }
      }
      // what the last 20 seconds of heard words say: after an ad break or a different cut, this moves first
      if (so.kind === 'outside' && A.recent && A.recent.length) {
        const newest = Math.max(...A.recent.map((x) => x.t));
        A.recent = A.recent.filter((x) => x.t > newest - 12);
        const rv = new Map();
        for (const x of A.recent) for (const b of x.cands) rv.set(b, (rv.get(b) || 0) + 1 / x.cands.length);
        const rs = (b) => [-1, -0.5, 0, 0.5, 1].reduce((t, k) => t + (rv.get(b + k) || 0), 0);
        let lb = null, ls = 0, l2 = 0;
        for (const b of rv.keys()) { const v = rs(b); if (v > ls) { if (lb == null || Math.abs(b - lb) > 2) l2 = ls; ls = v; lb = b; } else if (Math.abs(b - lb) > 2 && v > l2) l2 = v; }
        if (lb != null && ls >= 2.5 && ls >= l2 * 1.5) {
          const ts = A.recent.map((x) => x.t).sort((a, b) => a - b);
          if (!so.aligned) { so.offset = lb; so.aligned = true; so.calibrated = true; post('calibrated', { source: key, offset: lb, by: 'heard words', votes: +ls.toFixed(1) }); }
          noteLocal(so, ts[ts.length - 1], lb, true);   // the newest heard word: where the stretch is now
          if (Math.abs(lb - so.offset) > 0.6 && !A.toldLocal) { A.toldLocal = true; post('calibrated', { source: key, offset: lb, by: 'heard words, this part (ad break or other cut)', votes: +ls.toFixed(1) }); }
        }
      }
      if (A.n < 6) continue;
      // the winning shift: the best 1.5 s neighbourhood, and it must clearly beat the runner-up
      const sum = (b) => [-1, -0.5, 0, 0.5, 1].reduce((t, k) => t + (A.votes.get(b + k) || 0), 0);
      let best = null, bs = 0, second = 0;
      for (const b of A.votes.keys()) { const v = sum(b); if (v > bs) { if (best == null || Math.abs(b - best) > 2) second = bs; bs = v; best = b; } else if (Math.abs(b - best) > 2 && v > second) second = v; }
      if (best == null || bs < 3 || bs < second * 1.8) continue;
      if (so.kind === 'outside') { const vs = good.map((w) => w.s); noteLocal(so, vs[vs.length >> 1], best); }
      if (Math.abs(so.offset - best) > 0.4 || !so.calibrated) {
        so.offset = best; so.calibrated = true; so.aligned = true;
        post('calibrated', { source: key, offset: +best.toFixed(2), by: 'heard words', votes: +bs.toFixed(1) });
      }
    }
  }
  function alignBetween() {
    for (const [key, so] of Object.entries(S.sources)) {
      if (so.kind !== 'outside' || so.cues < 5) continue;
      const refs = Object.entries(S.sources).filter(([k, o]) => k !== key && o.kind !== 'outside' && !LISTENERS.has(k) && o.cues > 5 && (o.exact || o.calibrated || o.aligned));
      if (!refs.length) continue;
      // the same line, even split up differently, starts with the same 14 letters (common short lines are left out)
      const refKeys = new Set(refs.map(([k]) => k));
      const byText = new Map(), seen = new Map();
      for (const c of S.cues) {
        if (!refKeys.has(c.src) || !c.norm || c.norm.length < 14) continue;
        const k = c.norm.slice(0, 14);
        seen.set(k, (seen.get(k) || 0) + 1);
        byText.set(k, c.s + offsetOf(c.src));
      }
      const votes = new Map();
      let tries = 0;
      for (const c of S.cues) {
        if (c.src !== key || !c.norm || c.norm.length < 14) continue;
        const k = c.norm.slice(0, 14);
        if (seen.get(k) !== 1) continue;
        const at = byText.get(k);
        if (at == null) continue;
        tries++;
        const b = Math.round((at - c.s) * 2) / 2;
        votes.set(b, (votes.get(b) || 0) + 1);
      }
      let best = null, bs = 0;
      for (const b of votes.keys()) { const v = (votes.get(b - 0.5) || 0) + votes.get(b) + (votes.get(b + 0.5) || 0); if (v > bs) { bs = v; best = b; } }
      if (tries > 0 && (so.lastTries == null || Math.abs(so.lastTries - tries) > 20)) { so.lastTries = tries; post('diag', { t: 0, muting: false, windows: S.windows.length, next: null, sources: 'outside lining up: ' + tries + ' matching lines, best ' + bs + ' at ' + best }); }
      if (best == null || bs < 3 || bs < tries * 0.4) {
        // no overall agreement (a different cut?): still keep matches that agree locally
        if (so.aligned) for (const c of S.cues) { if (c.src !== key || !c.norm || c.norm.length < 14) continue; const k = c.norm.slice(0, 14);
          const at = seen.get(k) === 1 ? byText.get(k) : null; if (at != null) noteLocal(so, at, at - c.s); }
        continue;
      }
      // fine-tune inside the winning half second
      const near = []; for (const c of S.cues) { if (c.src !== key || !c.norm || c.norm.length < 14) continue; const k = c.norm.slice(0, 14); const at = seen.get(k) === 1 ? byText.get(k) : null; if (at != null && Math.abs(at - c.s - best) <= 0.75) near.push(at - c.s); }
      near.sort((a, b) => a - b);
      const med = near.length ? near[near.length >> 1] : best, agree = bs;
      // every matching line is also a local anchor (for other cuts, ad breaks, intros)
      for (const c of S.cues) { if (c.src !== key || !c.norm || c.norm.length < 14) continue; const k = c.norm.slice(0, 14);
        const at = seen.get(k) === 1 ? byText.get(k) : null; if (at != null) noteLocal(so, at, at - c.s); }
      if (!so.aligned || Math.abs(so.offset - med) > 0.25) {
        so.offset = med; so.aligned = true; so.calibrated = true;
        post('calibrated', { source: key, offset: +med.toFixed(2), by: 'matching lines', votes: agree });
      }
    }
  }
  setInterval(() => { try { alignBetween(); } catch (e) {} }, 2000);
  function outsideCaptions(cues, name) {
    const key = 'ext:' + String(name || 'outside').slice(0, 40);
    const so = src(key, 'outside', false);
    so.outside = true;
    let n = 0;
    for (const c of cues || []) { if (c && isFinite(c.s) && isFinite(c.e)) { addCue({ s: +c.s, e: +c.e, text: String(c.text || ''), src: key }); n++; } }
    S.windows.sort((a, b) => a.s - b.s);
    logEv('outside captions: ' + n + ' lines (' + key + ')');
    try { alignBetween(); } catch (e) {}
    return n;
  }
  function earsResult(words, heardTo) {
    try { alignFromHeard(words); } catch (e) {}
    if (heardTo != null && isFinite(heardTo)) EARS.heardTo = Math.max(EARS.heardTo, heardTo);
    if (!words || !words.length) return;
    if (haveCaptions()) {
      S.heard = (S.heard || []).concat(words).slice(-4000); snapToHeard(words); EARS.words += words.length;
      if (CFG.neverMiss !== false) {            // every listener counts: a bad word heard ahead that no caption covers
        src('ears', 'ears', true);
        const ws = words.slice().sort((a, b) => a.s - b.s);
        let joined = '', at = [];
        for (const w of ws) { at.push(joined.length); joined += w.w + ' '; }
        for (const h of M.find(joined)) {
          let k = at.length - 1; while (k > 0 && at[k] > h.cs) k--;
          const w = ws[k];
          const covered = S.windows.some((x) => !LISTENERS.has(x.src) && x.s + offsetOf(x.src) <= w.e + 0.1 && x.e + offsetOf(x.src) >= w.s - 0.1);
          if (covered) continue;
          S.windows.push({ s: w.s - 0.12, e: w.e + 0.15, src: 'ears', word: h.word, cat: h.cat, cue: { text: w.w, s: w.s, e: w.e }, exact: 'heard', ep: EPOCH });
          S.sources.ears.cues++;
        }
        S.windows.sort((a, b) => a.s - b.s);
      }
      return;
    }
    src('ears', 'ears', true);
    // group into lines of ~10 words so phrase rules ("oh my god") still match
    for (let i = 0; i < words.length; i += 10) {
      const part = words.slice(i, i + 10);
      let text = '', ws = [];
      for (const w of part) { const cs = text.length + (text ? 1 : 0); text += (text ? ' ' : '') + w.w; ws.push({ t: w.s - 0.08, e: w.e + 0.05, cs, ce: text.length }); }
      addCue({ s: part[0].s, e: part[part.length - 1].e, text, src: 'ears', words: ws });
    }
    EARS.words += words.length;
  }

  // ------------------------------------------------------------------ video helpers
  const videos = () => [...document.querySelectorAll('video:not([data-dfw-own])')];       // never the filter's own cover clip
  const media = () => [...document.querySelectorAll('video:not([data-dfw-own]), audio')];
  function mainVideo() {
    let best = null, area = 0;
    for (const v of videos()) {
      const r = v.getBoundingClientRect();
      const a = r.width * r.height;
      if (v.readyState > 0 && a > area) { best = v; area = a; }
    }
    return best;
  }
  function seekTo(v, t) {
    try {   // Netflix crashes on direct currentTime writes; use its own player API
      const vp = window.netflix.appContext.state.playerApp.getAPI().videoPlayer;
      const sid = vp.getAllPlayerSessionIds().find((x) => x.startsWith('watch')) || vp.getAllPlayerSessionIds()[0];
      vp.getVideoPlayerBySessionId(sid).seek(Math.round(t * 1000));
      return;
    } catch (e) {}
    try { v.currentTime = t; } catch (e) {}
  }

  // built-in text tracks (Apple HLS etc.): exact timing
  const seenTracks = new WeakSet();
  function scanTracks() {
    if (OFF('tracks')) return;
    for (const v of videos()) {
      const tracks = [...(v.textTracks || [])].filter((t) => /subtitles|captions/.test(t.kind));
      if (!tracks.length) continue;
      const on = tracks.filter((t) => t.mode !== 'disabled');
      if (!on.length) {
        // turn on (hidden) the best English track so its cues load, without showing it
        const en = tracks.find((t) => /^en/i.test(t.language) && !/forced/i.test(t.label)) || tracks.find((t) => /^en/i.test(t.language));
        if (en) { en.mode = 'hidden'; on.push(en); }
      }
      for (const t of on) {
        if (CFG.hideCaptions && t.mode === 'showing') t.mode = 'hidden';
        if (!seenTracks.has(t)) {
          seenTracks.add(t);
          t.addEventListener('cuechange', () => readTrack(t));
          src('native:' + (t.label || t.language || 'track'), 'native', true);
        }
        readTrack(t);
      }
    }
  }
  function readTrack(t) {
    const key = 'native:' + (t.label || t.language || 'track');
    if (!t.cues) return;
    const before = S.sources[key] ? S.sources[key].cues : 0;
    for (const c of t.cues) {
      if (c.__dfw) continue;
      c.__dfw = 1;
      addCue({ s: c.startTime, e: c.endTime, text: c.text || '', src: key, vtt: c.text !== undefined ? c : null });
    }
    const added = S.sources[key].cues - before;
    if (added > 0 && before === 0) post('captions', { source: key, lines: added, kind: 'native' });
  }

  // ------------------------------------------------------------------ on-screen captions: censor + calibrate + fallback
  const CAP_RE = /caption|subtitle|timedtext|(^|[-_ ])cue|ttml|webvtt|imsc|cc-?text|closed-?cap|captionwindow|subs-/i;
  const capCache = new WeakMap();
  // captions sit on (or just under) a video, or inside its player
  function nearVideo(el) {
    const vs = videos();
    if (!vs.length) return false;
    let r = null;
    for (const v of vs) {
      let p = v.parentElement;
      for (let i = 0; p && i < 4; i++, p = p.parentElement) if (p.contains(el)) return true;
      const vr = v.getBoundingClientRect();
      if (vr.width < 50 || vr.height < 50) continue;
      r = r || el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return true;     // not laid out yet (a fresh caption line): give it the benefit
      const mx = vr.width * 0.1, my = vr.height * 0.3;
      if (r.right > vr.left - mx && r.left < vr.right + mx && r.bottom > vr.top - 10 && r.top < vr.bottom + my) return true;
    }
    return false;
  }
  function capContainer(node) {
    let el = node.nodeType === 1 ? node : node.parentElement;
    for (let i = 0; el && i < 9; i++, el = el.parentElement) {
      if (capCache.has(el)) return capCache.get(el);
      const id = (typeof el.className === 'string' ? el.className : (el.getAttribute && el.getAttribute('class')) || '') + ' ' + (el.id || '') + ' ' +
        el.tagName + ' ' + ((el.getAttribute && (el.getAttribute('data-testid') || el.getAttribute('data-uia'))) || '');
      if (CAP_RE.test(id) && !/button|menu|setting|toggle|icon|label/i.test(id)) {
        if (!nearVideo(el)) return null;          // a "subtitle" line in a show list is not a caption
        capCache.set(el, el); return el;
      }
    }
    return null;
  }
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'TEMPLATE', 'INPUT', 'CODE', 'PRE', 'svg', 'SVG']);
  /** a player caption that holds a crude joke: the whole caption becomes "[crude] 🐬" (its words can be split over
   *  several pieces of text, so the line is read whole) */
  const crudeCap = (tn) => {
    if (!M.lineCats.size) return false;
    const cap = capContainer(tn);
    if (!cap) return false;
    const nodes = []; const w = document.createTreeWalker(cap, NodeFilter.SHOW_TEXT); let n;
    while ((n = w.nextNode())) nodes.push(n);
    const full = nodes.map((x) => (x.__dfwCens != null && x.nodeValue === x.__dfwCens ? x.__dfwOrig : x.nodeValue) || '').join(' ');
    const hits = M.find(full);
    if (!hits.some((h) => M.lineCats.has(h.cat))) return false;
    const label = M.crudeLabel(hits);
    nodes.forEach((x, i) => {
      const c = i === 0 ? label : '';
      if (x.nodeValue === c) return;
      if (x.__dfwCens == null || x.nodeValue !== x.__dfwCens) x.__dfwOrig = x.nodeValue;
      x.__dfwCens = c; x.nodeValue = c;
    });
    return true;
  };
  const censorNode = (tn) => {
    const v = tn.nodeValue;
    if (!v || v === tn.__dfwCens) return false;
    if (CFG.cleanCaptions && crudeCap(tn)) return true;
    if (!M.pre.test(v)) return false;
    const pe = tn.parentElement;
    if (!pe || SKIP_TAGS.has(pe.tagName) || pe.isContentEditable) return false;
    const c = M.censor(v);
    if (c !== v) { tn.__dfwOrig = v; tn.__dfwCens = c; tn.nodeValue = c; return true; }
    return false;
  };
  /** the caption's words as the service wrote them (before we cleaned them) */
  const rawText = (el) => {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let tn, out = '';
    while ((tn = w.nextNode())) out += (tn.__dfwCens != null && tn.nodeValue === tn.__dfwCens ? tn.__dfwOrig : tn.nodeValue);   // as the screen shows it: no extra spaces
    return out;
  };
  let shown = { text: '', at: 0, el: null, hitUntil: 0 };
  /** clean one shown caption line as a whole (its words can be split over many pieces of text) */
  function cleanWholeCaption(el, raw) {
    const guard = () => requestAnimationFrame(() => {      // never let a bad word show: hide the line if one is still there
      const bad = M.find(el.textContent || '').length > 0;
      if (bad && !el.__dfwHid) { el.style.setProperty('visibility', 'hidden', 'important'); el.__dfwHid = true; }
      else if (!bad && el.__dfwHid) { el.style.removeProperty('visibility'); el.__dfwHid = false; }
    });
    const hits = M.find(raw);
    if (!hits.length) { guard(); return; }
    const nodes = []; const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); let n;
    while ((n = w.nextNode())) nodes.push(n);
    const clean = hits.some((h) => M.lineCats.has(h.cat)) ? M.crudeLabel(hits) : M.censorLine(raw.replace(/\s+/g, ' ').trim());
    nodes.forEach((x, i) => {
      const c = i === 0 ? clean : '';
      if (x.nodeValue === c) return;
      if (x.__dfwCens == null || x.nodeValue !== x.__dfwCens) x.__dfwOrig = x.nodeValue;
      x.__dfwCens = c; x.nodeValue = c;
    });
    guard();
  }
  function onCaptionShown(el) {
    const v = mainVideo();
    const raw = rawText(el);
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!text || text === shown.text) return;
    shown = { text, at: v ? v.currentTime : 0, el, hitUntil: 0 };
    if (CFG.hideCaptions || AUTOCC.hidden) el.setAttribute('data-dfw-cap', '1');
    if (CFG.cleanCaptions !== false) cleanWholeCaption(el, raw);
    if (!v) return;
    calibrate(text, v.currentTime);
    // anything bad in what's on screen that the schedule doesn't already cover?
    const hits = M.find(text);
    if (!hits.length || !CFG.enabled) return;
    const t = v.currentTime;
    const covered = activeWindowsAt(t, 2.0).length > 0;
    if (covered) return;
    // not scheduled: protect now
    const est = Math.min(4, 0.8 + text.length / 14);
    fallbackUntil = t + est;
    S.stats.muted += hits.length;
    post('muted', { words: hits.map((h) => h.word), cat: hits[0].cat, t, how: 'on-screen' });
    if (CFG.safetyDelay && !v.paused && !rewoundFor.has(text)) {
      rewoundFor.add(text);
      S.stats.rewinds++;
      fallbackFrom = Math.max(0, t - CFG.rewindSeconds);
      fallbackUntil = fallbackFrom + CFG.rewindSeconds + est;
      seekTo(v, fallbackFrom);
      logEv('surprise rewind ' + CFG.rewindSeconds + 's');
    }
  }
  const rewoundFor = new Set();
  let fallbackFrom = -1, fallbackUntil = -1;

  function calibrate(text, t) {
    const n = normText(text);
    if (n.length < 8) return;
    for (const [key, so] of Object.entries(S.sources)) {
      if (so.exact || so.aligned || so.kind === 'outside') continue;   // lined up from heard words (or an outside file): not by on-screen timing
      // which cue of this source is the one on screen? closest start to t (with its current offset), same text
      let best = null, bd = 1e9;
      for (const c of S.cues) {
        if (c.src !== key) continue;
        if (!(c.norm === n || (n.length > 14 && (c.norm.includes(n.slice(0, 14)) || n.includes(c.norm.slice(0, 14)))))) continue;
        const d = Math.abs(c.s + so.offset - t);
        if (d < bd) { bd = d; best = c; }
      }
      if (!best) continue;
      const off = t - best.s;
      so.obs.push(off);
      if (so.obs.length > 7) so.obs.shift();
      const sorted = [...so.obs].sort((a, b) => a - b);
      const med = sorted[sorted.length >> 1];
      const agree = so.obs.filter((o) => Math.abs(o - med) < 0.35).length;
      // the caption is drawn a moment after its start; nudge by a typical 60 ms render delay
      so.offset = med - 0.06;
      if (agree >= 2 && !so.calibrated) { so.calibrated = true; post('calibrated', { source: key, offset: +so.offset.toFixed(2) }); }
    }
  }

  const mo = new MutationObserver((muts) => {
    const caps = new Set();
    const visit = (tn) => {
      if (tn.__dfwCens && tn.nodeValue === tn.__dfwCens) return;   // our own edit
      const cap = capContainer(tn);
      if (cap) caps.add(cap);
      if ((cap && CFG.cleanCaptions) || (!cap && CFG.censorPage)) {
        // read the caption first (raw), then clean it
        if (cap) cap.__dfwPending = true;
      }
    };
    const texts = [];
    for (const m of muts) {
      if (m.type === 'characterData') { visit(m.target); texts.push(m.target); continue; }
      for (const nd of m.addedNodes) {
        if (nd.nodeType === 3) { visit(nd); texts.push(nd); }
        else if (nd.nodeType === 1) {
          const w = document.createTreeWalker(nd, NodeFilter.SHOW_TEXT);
          let tn; while ((tn = w.nextNode())) { visit(tn); texts.push(tn); }
        }
      }
    }
    for (const c of caps) onCaptionShown(c);
    for (const tn of texts) {
      const cap = capContainer(tn);
      if ((cap && CFG.cleanCaptions) || (!cap && CFG.censorPage && pageSettled)) censorNode(tn);
    }
  });
  // Page text waits until the site has finished building the page: changing it earlier breaks
  // React/Next.js "hydration" on many streaming sites. Captions are cleaned right away.
  let pageSettled = false;
  const settle = () => {
    if (pageSettled) return;
    pageSettled = true;
    if (document.body && CFG.censorPage) {
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let tn; while ((tn = w.nextNode())) censorNode(tn);
    }
  };
  if (document.readyState === 'complete') setTimeout(settle, 2000);
  else window.addEventListener('load', () => setTimeout(settle, 2000), { once: true });
  setTimeout(settle, 10000);
  const startObserver = () => {
    if (!document.documentElement) return setTimeout(startObserver, 10);
    mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  };
  if (!OFF('mo')) startObserver();
  // some players (Disney+) draw captions inside a "shadow" part of the page that page watchers can't see: watch those too
  const SHADOWS = new Set();
  const watchShadow = (root) => {
    if (!root || SHADOWS.has(root)) return;
    SHADOWS.add(root);
    try { mo.observe(root, { childList: true, subtree: true, characterData: true }); } catch (e) {}
  };
  try {
    const orig = Element.prototype.attachShadow;
    if (orig && !orig.__dfw) {
      const wrapped = function (init) { const r = orig.call(this, init); try { watchShadow(r); } catch (e) {} return r; };
      wrapped.__dfw = true;
      Element.prototype.attachShadow = wrapped;
    }
  } catch (e) {}
  // shadows made before we got here
  setInterval(() => {
    const v = mainVideo(); if (!v) return;
    for (let p = v; p; p = p.parentNode || p.host) { if (p.shadowRoot) watchShadow(p.shadowRoot); if (p instanceof ShadowRoot) watchShadow(p); }
    const pl = v.closest && v.closest('[class*=player],[id*=player]') || document.body;
    if (pl) for (const el of pl.querySelectorAll('*')) if (el.shadowRoot) watchShadow(el.shadowRoot);
  }, 2000);
  // the page title too
  if (!OFF('title')) setInterval(() => { if (CFG.censorPage && document.title && M.pre.test(document.title)) { const c = M.censor(document.title); if (c !== document.title) document.title = c; } }, 1000);

  // ------------------------------------------------------------------ auto-captions
  // The filter reads captions ahead of time. When a player has them but they are off, turn English on through the
  // player itself and keep them invisible (unless "show clean captions" is on), so nothing has to be pressed.
  const AUTOCC = { tried: '', hidden: false };
  const AUTOCC_HIDE = '.ytp-caption-window-container,.player-timedtext,.caption-window';
  function autoCaptions() {
    if (!CFG.autoCaptions || !CFG.enabled || !IS_TOP) return;
    const v = mainVideo();
    if (!v || v.paused || v.currentTime < 2 || haveCaptions()) return;
    if (document.querySelector('.ad-showing, .ad-interrupting')) return;     // wait for YouTube ads to end
    const key = location.pathname + location.search + '|' + currentYouTubeId();
    if (AUTOCC.tried === key) return;
    AUTOCC.tried = key;
    let done = false;
    try {   // YouTube
      const yt = document.getElementById('movie_player');
      if (yt && yt.setOption && yt.getOption) {
        yt.loadModule && yt.loadModule('captions');
        const list = yt.getOption('captions', 'tracklist') || [];
        const en = list.find((t) => /^en/.test(t.languageCode) && !t.kind) || list.find((t) => /^en/.test(t.languageCode)) || list[0];
        if (en) { yt.setOption('captions', 'track', { languageCode: en.languageCode, kind: en.kind }); done = true; }
      }
    } catch (e) {}
    try {   // Netflix
      const api = window.netflix && netflix.appContext.state.playerApp.getAPI().videoPlayer;
      if (!done && api) {
        const p = api.getVideoPlayerBySessionId(api.getAllPlayerSessionIds()[0]);
        const cur = p.getTimedTextTrack && p.getTimedTextTrack();
        if (!cur || cur.isNoneTrack) {
          const list = p.getTimedTextTrackList() || [];
          const en = list.find((t) => /^en/i.test(t.bcp47) && !t.isForcedNarrative && !t.isNoneTrack && /cc|sdh/i.test(t.rawTrackType || t.trackType || '')) ||
                     list.find((t) => /^en/i.test(t.bcp47) && !t.isForcedNarrative && !t.isNoneTrack);
          if (en) { p.setTimedTextTrack(en); done = true; }
        }
      }
    } catch (e) {}
    if (done) {
      AUTOCC.hidden = true;   // you didn't turn them on, so they stay invisible; the filter still reads them
      refreshStyle();
      post('autocc', { hidden: AUTOCC.hidden });
    }
  }
  setInterval(autoCaptions, 1500);

  // style: hide captions on request, in-page dolphin cover
  // A constructed style sheet adds no element to the page (an extra <style> breaks React hydration on some sites)
  let sheet = null, style = null;
  try { sheet = new CSSStyleSheet(); } catch (e) {}
  const cssText = () => (CFG.hideCaptions || AUTOCC.hidden ? '[data-dfw-cap]{opacity:0!important}' + AUTOCC_HIDE + '{opacity:0!important}' : '') +
    '.__dfw_cover{position:fixed;z-index:2147483647;pointer-events:none;display:none;background:#06243f center/cover no-repeat;' +
    'border-radius:6px;box-shadow:0 0 0 2px rgba(255,255,255,.15)}';
  const refreshStyle = () => { if (sheet) { try { sheet.replaceSync(cssText()); } catch (e) {} } else if (style) style.textContent = cssText(); };
  const addStyle = () => {
    if (sheet) {
      try {
        if (!document.adoptedStyleSheets.includes(sheet)) document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
        refreshStyle(); return;
      } catch (e) { sheet = null; }
    }
    if (!document.head) return setTimeout(addStyle, 50);
    style = document.createElement('style'); refreshStyle(); document.head.appendChild(style);
  };
  refreshStyle();
  addStyle();
  // some sites replace adoptedStyleSheets: put ours back
  setInterval(() => { if (sheet && !document.adoptedStyleSheets.includes(sheet)) addStyle(); }, 2000);

  // ------------------------------------------------------------------ the dolphin chirp (Web Audio)
  let ac = null;
  const wake = () => {
    try {
      if (!ac) ac = new (window.AudioContext || window.webkitAudioContext)();
      if (ac.state === 'suspended') ac.resume();
    } catch (e) {}
  };
  ['pointerdown', 'keydown', 'click', 'touchstart'].forEach((ev) => window.addEventListener(ev, wake, true));
  let chirpNodes = [];
  // the same recipes as the app's preview (ChirpPattern in WatchModel.swift)
  function pattern(style, dur) {
    const out = []; let t = 0, i = 0;
    while (t < dur - 0.03) {
      if (style === 'squeaky') {
        const len = Math.min(dur - t, 0.05 + ((i * 29) % 5) / 90), f0 = 2600 + ((i * 41) % 7) * 180;
        out.push({ t, len, f0, f1: f0 + (i % 2 === 0 ? 1800 : -900) }); t += len + 0.01;
      } else if (style === 'clicks') {
        out.push({ t, len: Math.min(dur - t, 0.012), click: true }); t += 0.025 + ((i * 13) % 5) / 400;
        if (i % 9 === 8 && t < dur - 0.15) { out.push({ t, len: 0.12, f0: 2200, f1: 3600 }); t += 0.13; }
      } else if (style === 'bubbly') {
        const len = Math.min(dur - t, 0.11 + ((i * 17) % 5) / 50), f0 = 900 + ((i * 61) % 6) * 160;
        out.push({ t, len, f0, f1: f0 * 1.9, vib: 18 }); t += len + 0.02;
      } else if (style === 'pod') {
        const len = Math.min(dur - t, 0.16), f0 = 1500 + ((i * 37) % 9) * 200;
        out.push({ t, len, f0, f1: f0 + 1200, vib: 9 });
        if (len > 0.1) out.push({ t: t + 0.04, len: len - 0.04, f0: f0 * 1.5, f1: f0 * 1.1 });
        t += len + 0.015;
      } else {
        const len = Math.min(dur - t, 0.09 + ((i * 37) % 7) / 60), f0 = 1700 + ((i * 53) % 9) * 140;
        out.push({ t, len, f0, f1: f0 + (i % 2 ? 1600 : -500) }); t += len + 0.012;
      }
      i++;
    }
    return out;
  }
  let noise = null, userBufs = [], userLoaded = '';
  function loadUserSounds() {
    const list = CFG.sounds || [];
    const sig = list.length + ':' + (list[0] || '').length;
    if (!ac || sig === userLoaded) return;
    userLoaded = sig; userBufs = [];
    list.forEach((u) => fetch(u).then((r) => r.arrayBuffer()).then((b) => ac.decodeAudioData(b)).then((buf) => userBufs.push(buf)).catch(() => {}));
  }
  function chirpStart(dur) {
    if (!CFG.chirp || !ac || ac.state !== 'running') return;
    chirpStop();
    if (chirpFor && sayInstead(chirpFor, dur)) return;     // the movie plan's replacement word
    loadUserSounds();
    const t0 = ac.currentTime + 0.005;
    const g = ac.createGain();
    g.connect(ac.destination);
    const vol = 0.16 * (CFG.chirpVolume == null ? 1 : CFG.chirpVolume);
    const D = Math.max(0.18, Math.min(dur, 6));
    const useMine = (CFG.soundMode === 'mine' || (CFG.soundMode === 'mix' && Math.random() < 0.5)) && userBufs.length;
    if (useMine) {
      const buf = userBufs[Math.floor(Math.random() * userBufs.length)];
      const src = ac.createBufferSource();
      src.buffer = buf; src.loop = buf.duration < D;
      const from = buf.duration > D + 0.2 ? Math.random() * (buf.duration - D - 0.1) : 0;   // a random point in the recording
      g.gain.setValueAtTime(vol * 5, t0 + D - 0.04);
      g.gain.linearRampToValueAtTime(0, t0 + D);
      g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(vol * 5, t0 + 0.015);   // no click at a random start
      src.connect(g); src.start(t0, from); src.stop(t0 + D + 0.02);
      chirpNodes.push(src);
    } else {
      if (!noise) { noise = ac.createBuffer(1, 2048, ac.sampleRate); const d = noise.getChannelData(0); for (let k = 0; k < d.length; k++) d[k] = Math.random() * 2 - 1; }
      for (const sg of pattern(CFG.chirpStyle || 'classic', D)) {
        const t = t0 + sg.t;
        const og = ac.createGain();
        og.connect(g);
        let o;
        if (sg.click) {
          o = ac.createBufferSource(); o.buffer = noise;
          og.gain.setValueAtTime(vol * 1.6, t); og.gain.exponentialRampToValueAtTime(0.001, t + sg.len);
        } else {
          o = ac.createOscillator(); o.type = 'sine';
          o.frequency.setValueAtTime(sg.f0, t);
          o.frequency.exponentialRampToValueAtTime(Math.max(300, sg.f1), t + sg.len * 0.8);
          if (sg.vib) {
            const lfo = ac.createOscillator(), lg = ac.createGain();
            lfo.frequency.value = sg.vib; lg.gain.value = sg.f0 * 0.06;
            lfo.connect(lg); lg.connect(o.frequency); lfo.start(t); lfo.stop(t + sg.len + 0.01); chirpNodes.push(lfo);
          }
          og.gain.setValueAtTime(0, t);
          og.gain.linearRampToValueAtTime(vol, t + 0.012);
          og.gain.setValueAtTime(vol, t + sg.len * 0.7);
          og.gain.linearRampToValueAtTime(0, t + sg.len);
        }
        o.connect(og); o.start(t); o.stop(t + sg.len + 0.01);
        chirpNodes.push(o);
      }
    }
    chirpNodes.push({ stop: () => { try { g.disconnect(); } catch (e) {} } });
    S.stats.chirps++;
  }
  function chirpStop() { chirpNodes.forEach((n) => { try { n.stop(); } catch (e) {} }); chirpNodes = []; }

  // ------------------------------------------------------------------ the scheduler
  /** how far a source's clock is from the video's. Outside files and .blp files can have a different offset in
   *  different parts (another service's cut, ad breaks, a longer intro), so near the playing position the local
   *  line-up wins over the overall one. */
  let NOW_T = 0;
  let EPOCH = 0, LAST_VT = null;
  const EPOFF = {};
  const EPDUR = {};          // per clock epoch: the longest video length seen (an epoch of short videos is an ad break)
  const isAdEpoch = (ep) => ep != null && !(EPDUR[ep] > (CFG.minMovie || 600));          // per clock epoch: the review timeline's offset (the last one seen in that epoch)
  const offsetOf = (key) => {
    const so = S.sources[key];
    if (!so) return 0;
    const L = so.local;
    if (L && L.length) {
      // the three nearest places in time (an ad break or a cut changes the offset at one point, not gradually)
      // the offset holds from one place to the next: use the latest place already passed (else the next one ahead)
      let last = null, next = null;
      for (const a of L) { if (a.v <= NOW_T + 0.5) last = a; else { next = a; break; } }
      const pick = last && NOW_T - last.v < 180 ? last : next && next.v - NOW_T < 60 ? next : null;
      if (pick && Math.abs(pick.off - so.offset) > 0.6) return pick.off;
    }
    return so.offset;
  };
  /** remember one place where a source's line and the video agree (video time v, offset off) */
  function noteLocal(so, v, off, strong) {
    if (!so.local) so.local = [];
    const L = so.local;
    if (strong) {
      // a consensus of the last seconds of heard words: it replaces what was believed about this stretch
      for (let i = L.length - 1; i >= 0; i--) if (Math.abs(L[i].v - v) < 8 && Math.abs(L[i].off - off) > 0.6) L.splice(i, 1);
      if (!L.some((a) => Math.abs(a.v - v) < 1.5)) { L.push({ v: +v.toFixed(2), off: +off.toFixed(2) }); L.sort((a, b) => a.v - b.v); }
      if (so.platformMap && so.delta == null) applyPlatformMap(so, v, off);
      return;
    }
    if (L.some((a) => Math.abs(a.v - v) < 1.5)) return;
    // ignore a single odd match: it must sit within 1 s of another match close by, or of the overall offset
    const ok = Math.abs(off - so.offset) < 1.0 || L.some((a) => Math.abs(a.v - v) < 90 && Math.abs(a.off - off) < 1.0);
    if (!ok) { (so.pending = so.pending || []).push({ v, off }); so.pending = so.pending.slice(-40);
      const twin = so.pending.filter((a) => Math.abs(a.v - v) < 90 && Math.abs(a.off - off) < 1.0);
      if (twin.length < 2) return; }
    L.push({ v: +v.toFixed(2), off: +off.toFixed(2) });
    L.sort((a, b) => a.v - b.v);
    if (L.length > 3000) L.splice(0, L.length - 3000);
    if (so.platformMap && so.delta == null) applyPlatformMap(so, v, off);
  }
  /** a map saved the last time this title played on this service: one confirmed match lines up the whole thing */
  function applyPlatformMap(so, v, off) {
    const P = so.platformMap;                                    // [{b: .blp time, off}]
    const b = v - off;
    let best = null; for (const a of P) if (!best || Math.abs(a.b - b) < Math.abs(best.b - b)) best = a;
    if (!best || Math.abs(best.b - b) > 120) return;
    so.delta = off - best.off;                                   // this session's clock vs the saved one
    for (const a of P) so.local.push({ v: +(a.b + a.off + so.delta).toFixed(2), off: +(a.off + so.delta).toFixed(2), saved: true });
    so.local.sort((x, y) => x.v - y.v);
    post('calibrated', { source: 'platform map', offset: +so.delta.toFixed(2), by: 'saved map for this service', votes: P.length });
  }
  const trusted = (key) => {
    const so = S.sources[key];
    if (!so) return false;
    if (so.kind === 'outside') return !!so.aligned;      // an outside file is used only once it's lined up with the sound
    if (key.startsWith('yt:')) { const id = currentYouTubeId(); if (id && key !== 'yt:' + id) return false; }   // another video's captions
    if (key.startsWith('pre:') && Object.entries(S.sources).some(([k, o]) => k !== key && o.exact && o.cues > 0 && !k.startsWith('pre:') && !LISTENERS.has(k))) return false;   // the player's exact captions win (our own listeners are not captions)
    if (so.exact || so.calibrated || !hasTrustedOther(key)) return true;
    // safety net: never let caption sources defer to each other until none is trusted; the biggest one counts
    return !LISTENERS.has(key) && bestCaptionSource() === key && !Object.keys(S.sources).some((k) => k !== key && !LISTENERS.has(k) && trustedPlain(k));
  };
  const LISTENERS = new Set(['ears', 'live', 'map']);
  const trustedPlain = (key) => {
    const so = S.sources[key];
    if (!so || so.cues <= 0) return false;
    if (key.startsWith('yt:')) { const id = currentYouTubeId(); if (id && key !== 'yt:' + id) return false; }
    if (key.startsWith('pre:') && Object.entries(S.sources).some(([k, o]) => k !== key && o.exact && o.cues > 0 && !k.startsWith('pre:') && !LISTENERS.has(k))) return false;
    return so.exact || so.calibrated || !hasTrustedOther(key);
  };
  const bestCaptionSource = () => {
    let best = null, n = 0;
    for (const [k, so] of Object.entries(S.sources)) {
      if (LISTENERS.has(k) || so.cues <= n) continue;
      if (k.startsWith('yt:')) { const id = currentYouTubeId(); if (id && k !== 'yt:' + id) continue; }
      best = k; n = so.cues;
    }
    return best;
  };
  const hasTrustedOther = (key) => Object.entries(S.sources).some(([k, s]) => k !== key && k !== 'ears' && k !== 'live' && k !== 'map' && (s.exact || s.calibrated) &&
    !(k.startsWith('yt:') && currentYouTubeId() && k !== 'yt:' + currentYouTubeId()));
  /** a window's span: the word (lined-up sources, or snapped to the heard word), else its whole caption line */
  const winSpan = (w) => {
    if (w.ls == null || w.exact) return [w.s, w.e];
    const so = S.sources[w.src];
    return so && (so.aligned || so.calibrated || so.exact) ? [w.s, w.e] : [Math.min(w.s, w.ls), Math.max(w.e, w.le)];
  };
  function activeWindowsAt(t, look = 0) {
    const out = [];
    for (const w of S.windows) {
      if (!trusted(w.src)) continue;
      if (w.ep != null && w.ep !== EPOCH) continue;   // heard before the video clock restarted: those times are the old clock's
      const o = offsetOf(w.src), [ws, we] = winSpan(w);
      if (ws + o - 0.04 <= t + look && t < we + o) out.push(w);
      // (no early stop: sources on shifted clocks make this list out of playback order)
    }
    return out;
  }
  const sceneAt = (t) => (CFG.scenes || []).find((sc) => t >= sc.s && t < sc.e) ||
    S.autoScenes.find((sc) => (CFG.autoScenes || (S.sources[sc.src] && S.sources[sc.src].blp)) && trusted(sc.src) && t >= sc.s + offsetOf(sc.src) && t < sc.e + offsetOf(sc.src)) || null;   // a movie plan's scenes always apply

  let lastScene = null;
  let muting = false, muteReason = '', prevMuted = new WeakMap(), panic = false, lastWin = null;
  let earsWait = null, eyesWait = null;
  let held = false, holdStart = 0, holdDone = new WeakSet(), coverEl = null, covering = false;
  let lastStatePost = 0, lastT = 0, wireless = false, lastSig = '';

  // ---- voice cut (unlocked videos only): during a dolphin only the voice goes; music, effects and rumble stay.
  // Speech lives in 250–4500 Hz and mostly in the middle of the stereo mix, so the background kept is: everything
  // under 250 Hz, plus the sides of the stereo mix above 4500 Hz. Locked (DRM) sound can't be touched, so it is muted.
  const CUT = { ctx: null, g: new WeakMap(), failed: new WeakSet() };
  function cutFor(m) {
    if (CFG.voiceCut === false || !m || m.tagName !== 'VIDEO') return null;
    if (CUT.g.has(m)) return CUT.g.get(m);
    if (CUT.failed.has(m) || m.mediaKeys || EARS.drm) return null;
    const src = m.currentSrc || m.src || '';
    let same = src.startsWith('blob:');
    try { same = same || new URL(src, location.href).origin === location.origin; } catch (e) {}
    if (!same) return null;                       // other sites' sound would come out silent: never route it
    try {
      if (!CUT.ctx) { CUT.ctx = new (window.AudioContext || window.webkitAudioContext)(); CUT.ctx.resume().catch(() => {}); }
      if (CUT.ctx.state !== 'running') { CUT.ctx.resume().catch(() => {}); return null; }   // only once sound can flow
      const c = CUT.ctx, a = c.createMediaElementSource(m);
      const dry = c.createGain(), bg = c.createGain(); bg.gain.value = 0;
      a.connect(dry).connect(c.destination);
      const low = c.createBiquadFilter(); low.type = 'lowpass'; low.frequency.value = 250; low.Q.value = 0.7;
      const low2 = c.createBiquadFilter(); low2.type = 'lowpass'; low2.frequency.value = 250; low2.Q.value = 0.7;
      a.connect(low).connect(low2).connect(bg);
      const sp = c.createChannelSplitter(2), l = c.createGain(), r = c.createGain(); r.gain.value = -1;
      const side = c.createGain(); side.gain.value = 0.7;
      a.connect(sp); sp.connect(l, 0); sp.connect(r, 1); l.connect(side); r.connect(side);
      const hi = c.createBiquadFilter(); hi.type = 'highpass'; hi.frequency.value = 4500; hi.Q.value = 0.7;
      const hi2 = c.createBiquadFilter(); hi2.type = 'highpass'; hi2.frequency.value = 4500; hi2.Q.value = 0.7;
      side.connect(hi).connect(hi2).connect(bg);
      bg.connect(c.destination);
      const g = { dry, bg };
      CUT.g.set(m, g);
      return g;
    } catch (e) { CUT.failed.add(m); return null; }
  }
  function cutSet(g, on) {
    const t = CUT.ctx.currentTime;
    g.dry.gain.cancelScheduledValues(t); g.bg.gain.cancelScheduledValues(t);
    g.dry.gain.setTargetAtTime(on ? 0 : 1, t, 0.004); g.bg.gain.setTargetAtTime(on ? 1 : 0, t, 0.01);
  }
  // build the cut ahead of time, while nothing is being dolphined
  setInterval(() => { const v = mainVideo(); if (v && !v.paused && !muting) cutFor(v); }, 1000);
  const isCut = (m) => CUT.g.has(m);

  function setMute(on, why, until) {
    if (on === muting && why === muteReason) return;
    for (const m of media()) {
      const g = CUT.g.get(m);
      if (g && why !== 'other') {                 // voice cut instead of a mute
        cutSet(g, on);
        try { m.toggleAttribute('data-dfw-quiet', !!on); } catch (e) {}   // lets tests see the cut
        if (m.muted && prevMuted.has(m) && !on) { const p = prevMuted.get(m); m.muted = p.muted; prevMuted.delete(m); }
        continue;
      }
      if (g && !on) { cutSet(g, false); try { m.removeAttribute('data-dfw-quiet'); } catch (e) {} }
      if (on) {
        if (!prevMuted.has(m)) prevMuted.set(m, { muted: m.muted, vol: m.volume });
        m.muted = true;
      } else if (prevMuted.has(m)) {
        const p = prevMuted.get(m); m.muted = p.muted; prevMuted.delete(m);
      }
    }
    if (on && !muting && until) chirpStart(until);
    if (!on) chirpStop();
    muting = on; muteReason = why;
  }
  // the family's own dolphins: pictures (CFG.coverPool) and silent clips (sent once per page as blobs)
  const coverClips = [];
  let coverVid = null;
  function pickCover(el, allowClip) {
    const pics = (CFG.coverPool || []).concat(CFG.coverImage ? [CFG.coverImage] : []);
    const n = pics.length + (allowClip ? coverClips.length : 0);
    if (!n) return;
    const k = Math.floor(Math.random() * n);
    if (k >= pics.length) {
      if (!coverVid) {
        coverVid = document.createElement('video');
        coverVid.muted = true; coverVid.loop = true; coverVid.playsInline = true; coverVid.setAttribute('playsinline', '');
        coverVid.setAttribute('data-dfw-own', '1');
        Object.assign(coverVid.style, { width: '100%', height: '100%', objectFit: 'cover', borderRadius: 'inherit', display: 'block' });
      }
      const clip = coverClips[k - pics.length];
      if (coverVid.src !== clip.url) coverVid.src = clip.url;
      const go = () => { try { coverVid.currentTime = Math.random() * Math.max(0, (coverVid.duration || clip.dur || 0) - 6); } catch (e) {} coverVid.play().catch(() => {}); };
      if (coverVid.readyState >= 1) go(); else coverVid.addEventListener('loadedmetadata', go, { once: true });
      if (coverVid.parentElement !== el) el.appendChild(coverVid);
      el.style.backgroundImage = 'none';
    } else {
      if (coverVid && coverVid.parentElement === el) { coverVid.pause(); coverVid.remove(); }
      el.style.backgroundImage = 'url(' + pics[k] + ')';
    }
  }
  const COVER_SAY = {
    scary: ['\u{1F42C} Swimming past a scary part… the dolphins have got you!', '\u{1F42C} Eee-eee! Nothing scary in these waters.', '\u{1F42C} Hold on, the pod is swimming you somewhere calmer.'],
    sexual: ['\u{1F42C} The dolphins are swimming past a grown-up scene.', '\u{1F42C} Splash! This part stays under the sea.'],
    gore: ['\u{1F42C} Swimming past something icky…', '\u{1F42C} Bloop! The dolphins are hiding that one.'],
    other: ['\u{1F42C} The dolphins are covering this part.'],
  };
  let coverSay = null, coverKind = '';
  function cover(on, rect, kind) {
    if (!coverEl) {
      coverEl = document.createElement('div');
      coverEl.className = '__dfw_cover';
      coverSay = document.createElement('div');
      Object.assign(coverSay.style, { position: 'absolute', left: '50%', bottom: '12%', transform: 'translateX(-50%)', maxWidth: '86%',
        padding: '10px 18px', borderRadius: '22px', background: 'rgba(10,60,110,0.78)', color: '#fff', textAlign: 'center',
        font: '600 clamp(14px, 2.2vw, 26px) -apple-system, system-ui, sans-serif', boxShadow: '0 4px 18px rgba(0,0,0,.35)', pointerEvents: 'none', zIndex: 2 });
      coverEl.appendChild(coverSay);
      if (CFG.coverImage) coverEl.style.backgroundImage = 'url(' + CFG.coverImage + ')';
      (document.body || document.documentElement).appendChild(coverEl);
    }
    if (on && (!covering || (kind || 'other') !== coverKind || (coverStory && coverSay.textContent !== '\u{1F42C} ' + coverStory))) {
      if (!covering) pickCover(coverEl, true);
      coverKind = kind || 'other';
      const list = COVER_SAY[coverKind] || COVER_SAY.other;
      // the movie plan's story note keeps the plot clear while the scene is covered
      coverSay.textContent = coverStory ? '\u{1F42C} ' + coverStory : list[Math.floor(Math.random() * list.length)];
      coverSay.style.display = CFG.coverMessage === false ? 'none' : 'block';
    }
    if (!on && covering && coverVid) coverVid.pause();
    if (on && rect) {
      Object.assign(coverEl.style, { left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px', display: 'block' });
      if (coverEl.parentElement !== (document.fullscreenElement || document.webkitFullscreenElement || document.body)) {
        (document.fullscreenElement || document.webkitFullscreenElement || document.body || document.documentElement).appendChild(coverEl);
      }
    } else coverEl.style.display = 'none';
    if (on !== covering) post('cover', { on });
    covering = on;
  }

  // debugging: start playback by itself (for automatic service tests)
  if (CFG.autoplay) {
    const t0 = now();
    const ap = setInterval(() => {
      if (now() - t0 > 40) return clearInterval(ap);
      const v = mainVideo && mainVideo();
      if (v && v.paused && v.readyState >= 1 && !v.ended && v.currentTime < 0.5) { const p = v.play(); if (p && p.catch) p.catch(() => {}); }
    }, 2500);
  }

  let aheadWait = null;
  /** the read-ahead caption list in use (none when the player's own exact captions are doing the job) */
  function carefulList() {
    const v = mainVideo();
    if (v && /^https?:/.test(v.currentSrc || '') && /\.m3u8|mpegurl/i.test(v.currentSrc)) return null;
    for (const L of PRE.lists.values()) {
      if (!L.segs.length || L.single) continue;
      if (Object.entries(S.sources).some(([k, so]) => k !== L.key && so.cues > 0 && (so.exact || so.calibrated) && trusted(k))) continue;
      const so = S.sources[L.key];
      if (so && so.cues > 0) return L;
    }
    return null;
  }
  /** are the caption pieces for [t, t + secs] all read? */
  function readAhead(L, t, secs) {
    const off = (S.sources[L.key] && S.sources[L.key].offset) || 0;
    for (const sg of L.segs) {
      const s = sg.s + off, e = sg.e + off;
      if (e > t && s < t + secs && !L.done.has(sg.u)) return false;
    }
    return true;
  }

  function tick() {
    const v = mainVideo();
    if (!v) return;
    if (!v.__dfwHooked) hookVideo(v);
    if (CFG.debug && v.currentSrc !== v.__dfwLoggedSrc) { v.__dfwLoggedSrc = v.currentSrc; logEv('src ' + String(v.currentSrc).slice(0, 700)); const r = v.getBoundingClientRect(); setTimeout(() => { const q = v.getBoundingClientRect(); logEv('size view=' + innerWidth + 'x' + innerHeight + ' video=' + Math.round(q.left) + ',' + Math.round(q.top) + ' ' + Math.round(q.width) + 'x' + Math.round(q.height)); }, 4000); }
    const t = v.currentTime;
    if (!CFG.enabled) { if (muting) setMute(false, ''); if (covering) cover(false); return; }
    if (!CFG.observe && airGuard(v)) return;   // nothing unfiltered ever plays on a TV

    // safety delay: at the start, hold until captions are loaded (or give up after holdSeconds)
    // the safety pause is for the real show, not small or muted trailers on browse pages
    const vr = v.getBoundingClientRect();
    const isShow = !v.muted && v.volume > 0 && vr.width * vr.height > 0.35 * innerWidth * innerHeight;
    if (CFG.safetyDelay && isShow && !holdDone.has(v) && !v.paused && v.readyState >= 2) {
      const ready = S.cues.length > 0 && Object.values(S.sources).some((s) => s.maxEnd > t + 8 || s.exact);
      if (!ready) {
        if (!held) { held = true; holdStart = now(); try { v.pause(); } catch (e) {} post('hold', { on: true }); }
      } else holdDone.add(v);
    }
    // Dolphin Ears pacing: on videos with no captions, keep the listener a little ahead of what you hear.
    // If it falls behind, wait a moment (like a short buffer) so no word slips through.
    // unlocked videos: keep a lead of heard sound (CFG.lookahead s), captions or not, so every word is placed before it plays
    const earsOn = CFG.ears && CFG.safetyDelay && !EARS.drm && !EARS.pacingOff && EARS.sent > 0 && (!haveCaptions() || listenToo()) && isShow && !held;
    if (earsOn) {
      const lead = EARS.heardTo - t, heardAll = isFinite(v.duration) && EARS.heardTo >= v.duration - 0.6;   // to the very end
      if (!earsWait && !v.paused && lead < 0.35 && !heardAll) {
        earsWait = { at: now(), from: t }; EARS.waits++;
        try { v.pause(); } catch (e) {}
        post('hold', { on: true, why: 'ears' });
      }
    }
    if (earsWait) {
      const lead = EARS.heardTo - v.currentTime, waited = now() - earsWait.at;
      // while held, ask the listener to work on what it has instead of gathering more
      if (EARS.lastSid && now() - (earsWait.lastFlush || 0) > 1) { earsWait.lastFlush = now(); post('earschunk', { sid: EARS.lastSid, flush: true }); }
      let bufEnd = 0;
      for (const sb of EARS.sbs) { try { const b = sb.buffered; if (b.length) bufEnd = Math.max(bufEnd, b.end(b.length - 1)); } catch (e) {} }
      if (!EARS.sbs.size) { try { const b = v.buffered; if (b.length) bufEnd = b.end(b.length - 1); } catch (e) {} }
      const allHeard = bufEnd > 0 && EARS.heardTo >= bufEnd - 0.6;
      if (CFG.debug && Math.floor(waited * 2) !== earsWait.lastLog) { earsWait.lastLog = Math.floor(waited * 2); logEv('ears wait t=' + v.currentTime.toFixed(1) + ' heard=' + EARS.heardTo.toFixed(1) + ' buf=' + bufEnd.toFixed(1)); }
      const atEnd = isFinite(v.duration) && EARS.heardTo >= v.duration - 0.6;
      // plain video files: the engine fetches ahead by itself, so a slow first answer (model waking up) is not a dead end
      const prog = !!PROG.src && PROG.src === (v.currentSrc || v.src);
      const limit = prog && EARS.heardTo < 0 ? 20 : 8;
      if (!earsOn || lead >= (CFG.lookahead || 3) || (lead >= 0.8 && allHeard) || atEnd || waited > limit) {
        if (prog && waited > limit && lead < 0.35 && !atEnd) logEv('ears slow: playing on');
        else if (waited > limit && lead < 0.35 && !atEnd) {          // the stream doesn't load ahead while paused: stop pacing
          EARS.pacingOff = true;
          post('warn', { msg: 'This stream can\'t be listened to ahead of time, so a few words may slip through. Turn on CC if the player has it.' });
        }
        earsWait = null;
        post('hold', { on: false, why: 'ears' });
        if (!eyesWait) { try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {} }
      }
    }
    // look-ahead Eyes pacing: a picture the page can't see is only safe once the engine has checked it. At the start
    // and after a jump, wait a moment (at most 6 s) for the first answer instead of showing unchecked frames.
    const eyesPace = CFG.eyes && CFG.safetyDelay && isShow && !held && v.__dfwNoPixels && AHEAD.src === (v.currentSrc || v.src) &&
                     AHEAD.fails < 3 && !AHEAD.gaveUp && t >= AHEAD.start - 0.5;
    if (eyesPace && !eyesWait && !v.paused && AHEAD.checkedTo < t + 0.3 && (AHEAD.busy > 0 || AHEAD.next > t)) {
      eyesWait = { at: now() };
      try { v.pause(); } catch (e) {}
      post('hold', { on: true, why: 'eyes' });
    }
    if (eyesWait && (!eyesPace || AHEAD.checkedTo >= v.currentTime + 1 || now() - eyesWait.at > 6)) {
      if (eyesPace && now() - eyesWait.at > 6) AHEAD.gaveUp = true;     // too slow here: play on with the backup checks
      eyesWait = null;
      post('hold', { on: false, why: 'eyes' });
      if (!earsWait) { try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {} }
    }
    if (held) {
      const ready = S.cues.length > 0 && Object.values(S.sources).some((s) => s.maxEnd > t + 8 || s.exact);
      if (ready || now() - holdStart > CFG.holdSeconds) {
        held = false; holdDone.add(v);
        post('hold', { on: false, ready });
        if (!ready) {
          const warnNow = () => {
            if (S.cues.length || (CFG.ears && !EARS.drm && EARS.sent > 0)) return;     // captions came, or Ears is listening
            post('warn', { msg: EARS.drm
              ? 'This stream is locked and has no captions yet. Turn on CC if the player has it, or use Dolphin! (⌘D) to cover anything.'
              : 'No captions found yet. Turn on English subtitles (CC) in the player so the filter can see the words.' });
          };
          // Ears may just not have heard the first piece yet (ads, slow start): give it a moment before nagging
          if (CFG.ears && !EARS.drm) setTimeout(warnNow, 10000); else warnNow();
        }
        try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
      }
      return;
    }

    // extra careful: keep the read-ahead in front of what you see, mid-show too (after a jump, or on a slow
    // connection). If the captions for the next few seconds haven't arrived yet, wait a moment for them.
    const L = carefulList();
    if (CFG.safetyDelay && CFG.careful !== false && isShow && L && !earsWait && !eyesWait && holdDone.has(v)) {
      const lagging = !readAhead(L, t, 8);
      if (!aheadWait && !v.paused && lagging && !L.gaveUp) {
        aheadWait = { at: now() };
        try { v.pause(); } catch (e) {}
        post('hold', { on: true, why: 'ahead' });
        logEv('careful: waiting for captions ahead of ' + t.toFixed(1));
      }
    }
    if (aheadWait) {
      const ok = L && readAhead(L, v.currentTime, 8);
      const waited = now() - aheadWait.at;
      if (!L || ok || waited > CFG.holdSeconds) {
        if (L && !ok) { L.gaveUp = true; post('warn', { msg: 'The captions are loading slowly here, so the filter is watching what\'s on screen instead.' }); }
        aheadWait = null;
        post('hold', { on: false, why: 'ahead' });
        try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
      }
      return;
    }

    // scenes the parent marked: cover / skip / mute
    const sc = sceneAt(t);
    const scAction = sc && (sc.auto ? (CFG.sceneAction === 'skip' ? 'skip' : 'cover') : sc.action);
    const scEnd = sc ? sc.e + (sc.auto ? offsetOf(sc.src) : 0) : 0;
    if (sc && sc !== lastScene) { lastScene = sc; if (sc.auto) post('scene', { action: scAction, auto: sc.kind, s: sc.s, e: scEnd }); }
    if (!sc) lastScene = null;
    if (!CFG.observe && sc && scAction === 'skip' && !v.paused) {
      S.stats.skipped++;
      if (!sc.auto) post('scene', { action: 'skip', s: sc.s, e: sc.e });
      seekTo(v, scEnd + 0.05);
      return;
    }
    const wantCover = !CFG.observe && (panic || (sc && scAction === 'cover'));   // a review only watches: it never covers
    if (wantCover && wireless && sc && !panic) { seekTo(v, scEnd + 0.05); return; }   // covers can't reach a direct-AirPlay TV: skip instead
    coverStory = (!panic && sc && sc.story) || '';
    if (wantCover) cover(true, v.getBoundingClientRect(), panic ? 'other' : (sc && sc.kind) || 'other'); else if (covering) cover(false);

    // words
    if (!v.paused && now() - (S.lastDiag || 0) > 10) {           // a status line for the diagnostics file (no words, no text)
      S.lastDiag = now();
      const next = S.windows.find((w) => w.s + offsetOf(w.src) > t);
      post('diag', { t: +t.toFixed(1), muting, windows: S.windows.length, next: next ? +(next.s + offsetOf(next.src) - t).toFixed(1) : null,
        sources: Object.entries(S.sources).map(([k, so]) => (LISTENERS.has(k) ? k : k.slice(0, 4) + '…' + k.slice(-12)) + ':' + so.cues + (so.exact ? 'x' : '') + (so.calibrated ? 'c' : '') + (trusted(k) ? 'T' : '') + '@' + so.offset.toFixed(1)).join(' ') });
    }
    NOW_T = t;
    if (LAST_VT != null && t < LAST_VT - 30) { EPOCH++; post('diag', { t, muting: false, windows: S.windows.length, next: null, sources: 'video clock restarted (ad break or new stream): epoch ' + EPOCH }); }
    LAST_VT = t;
    { const r = reviewRef(); if (r && !AD.on && v.duration > (CFG.minMovie || 600)) EPOFF[EPOCH] = offsetOf(r); }
    if (isFinite(v.duration)) EPDUR[EPOCH] = Math.max(EPDUR[EPOCH] || 0, v.duration);
    const wins = activeWindowsAt(t);
    if (CFG.neverMiss !== false && !wins.length) {             // never miss: every caption source counts, trusted or not
      for (const w of S.windows) {

        if (LISTENERS.has(w.src)) continue;
        if (S.sources[w.src] && S.sources[w.src].kind === 'outside' && !S.sources[w.src].aligned) continue;
        if (w.src.startsWith('yt:')) { const id = currentYouTubeId(); if (id && w.src !== 'yt:' + id) continue; }
        const o = offsetOf(w.src), [ws, we] = winSpan(w);
        if (ws + o - 0.04 <= t && t < we + o) { wins.push(w); break; }
      }
    }
    const fb = t >= fallbackFrom && t < fallbackUntil && fallbackUntil > 0;
    const noSafety = CFG.neverMiss !== false && CFG.enabled && noCaptionsGuard(v, t);
    const wantMute = !CFG.observe && (panic || (sc && sc.action === 'mute') || wantCover || wins.length > 0 || fb || noSafety);   // ...or mutes: it must hear every word to time it
    if (wantMute) {
      const w = wins[0];
      chirpFor = w || null;
      const until = w ? (w.e + offsetOf(w.src) - t) : fb ? fallbackUntil - t : 1.0;
      if (!muting && w && w !== lastWin) {
        lastWin = w; S.stats.muted++;
        post('muted', { words: wins.map((x) => x.word), cat: w.cat, t, how: S.sources[w.src].kind, line: M.censor(w.cue.text) });
      }
      setMute(true, w ? 'word' : 'other', v.paused ? 0 : until);
      if (v.paused) chirpStop();
      else if (muting && !chirpNodes.length && !noSafety && until > 0.1) chirpStart(Math.min(until, 4));   // no dead air: a chirp fills every dolphin
      // some players fight back: keep it muted
      for (const m of media()) if (!m.muted && !(isCut(m) && w)) m.muted = true;
    } else if (muting) setMute(false, '');
    if (fallbackUntil > 0 && t > fallbackUntil + 1) { fallbackUntil = -1; fallbackFrom = -1; }

    if (now() - lastStatePost > 0.5) {
      lastStatePost = now();
      const next = S.windows.find((w) => trusted(w.src) && w.s + offsetOf(w.src) > t);
      // heads-up report: what's coming in this show (only resent when it changes)
      let extra = {};
      const sig = S.windows.length + ':' + S.autoScenes.length + ':' + Object.values(S.sources).map((x) => x.offset.toFixed(1)).join(',');
      if (sig !== lastSig) {
        lastSig = sig;
        const cats = {}; const marks = [];
        let prevT = -9;
        for (const w of S.windows) {
          if (!trusted(w.src)) continue;
          const tt = w.s + offsetOf(w.src);
          if (tt - prevT < 0.4) continue;          // one per spoken spot
          prevT = tt;
          cats[w.cat] = (cats[w.cat] || 0) + 1;
          if (marks.length < 600) marks.push(+tt.toFixed(1));
        }
        extra = { cats, marks, autoScenes: S.autoScenes.filter((x) => trusted(x.src)).map((x) => [+(x.s + offsetOf(x.src)).toFixed(1), +(x.e + offsetOf(x.src)).toFixed(1), x.kind]), coverage: +Math.max(0, ...Object.values(S.sources).map((x) => x.maxEnd)).toFixed(0) };
      }
      post('state', Object.assign(extra, {
        t, dur: isFinite(v.duration) ? v.duration : 0, paused: v.paused, muting, covering, held, wireless,
        title: document.title, url: location.href, lines: S.cues.length, words: S.windows.length,
        next: next ? +(next.s + offsetOf(next.src) - t).toFixed(1) : null,
        sources: Object.entries(S.sources).filter(([k, s]) => s.cues > 0 && !(k.startsWith('yt:') && currentYouTubeId() && k !== 'yt:' + currentYouTubeId()))
          .map(([k, s]) => ({ key: k, kind: s.kind, lines: s.cues, ok: s.exact || s.calibrated, offset: +s.offset.toFixed(2) })),
        ad: !!document.querySelector('.ad-showing, .ad-interrupting'),
        drop: (() => { try { const q = v.getVideoPlaybackQuality(); return [q.droppedVideoFrames, q.totalVideoFrames]; } catch (e) { return null; } })(),
        stats: S.stats,
      }));
    }
    lastT = t;
  }
  function hookVideo(v) {
    v.__dfwHooked = true;
    v.addEventListener('pause', () => chirpStop());
    v.addEventListener('seeking', () => { chirpStop(); lastWin = null; post('seek', { t: v.currentTime }); });
    v.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', () => {
      wireless = !!v.webkitCurrentPlaybackTargetIsWireless;
      post('airplay', { wireless });
    });
    try { v.disablePictureInPicture = !!CFG.noPip; } catch (e) {}
  }
  setInterval(() => { try { tick(); } catch (e) { logEv('tick ' + e); } }, 20);
  setInterval(() => { try { scanTracks(); } catch (e) {} }, 700);

  // ------------------------------------------------------------------ keep the filter on-screen: fullscreen + PiP
  // Video-only fullscreen hands the picture to the system player, where dolphin covers can't be drawn.
  // Send it to the video's container instead, so the covers stay on top.
  for (const n of ['webkitEnterFullscreen', 'webkitEnterFullScreen']) {
    if (HTMLVideoElement.prototype[n]) {
      try {
        Object.defineProperty(HTMLVideoElement.prototype, n, { configurable: true, writable: true, value: function () {
          const box = this.parentElement || this;
          (box.requestFullscreen || box.webkitRequestFullscreen).call(box);
        } });
      } catch (e) {}
    }
  }
  document.addEventListener('webkitfullscreenchange', () => { if (coverEl && covering) cover(true, mainVideo() && mainVideo().getBoundingClientRect()); });
  document.addEventListener('fullscreenchange', () => { if (coverEl && covering) cover(true, mainVideo() && mainVideo().getBoundingClientRect()); });
  // In full screen only: a TV button that sends DolphinFilter's own filtered player (sound swaps + dolphin covers) to the TV.
  // The player's own AirPlay is blocked, since that would send the raw, unfiltered stream.
  const TVB = { el: null, hide: 0 };
  function tvButton() {
    if (CFG.observe) return;
    const fs = document.fullscreenElement || document.webkitFullscreenElement;
    if (!fs) { if (TVB.el) TVB.el.style.display = 'none'; return; }
    if (!TVB.el) {
      TVB.el = document.createElement('button');
      TVB.el.textContent = '\u{1F4FA} Play on TV with dolphins';
      Object.assign(TVB.el.style, { position: 'fixed', right: '24px', top: '20px', zIndex: 2147483647, padding: '9px 16px', border: '0',
        borderRadius: '18px', background: 'rgba(10,60,110,0.92)', color: '#fff', font: '600 14px -apple-system, system-ui, sans-serif',
        cursor: 'pointer', transition: 'opacity .3s' });
      TVB.el.addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); post('tv', {}); }, true);
      document.addEventListener('mousemove', () => { if (TVB.el) { TVB.el.style.opacity = '1'; clearTimeout(TVB.hide); TVB.hide = setTimeout(() => { if (TVB.el) TVB.el.style.opacity = '0'; }, 2500); } }, true);
    }
    if (TVB.el.parentElement !== fs) fs.appendChild(TVB.el);
    TVB.el.style.display = 'block'; TVB.el.style.opacity = '1';
    clearTimeout(TVB.hide); TVB.hide = setTimeout(() => { if (TVB.el) TVB.el.style.opacity = '0'; }, 2500);
  }
  const fsTell = () => { tvButton(); post('fullscreen', { on: !!(document.fullscreenElement || document.webkitFullscreenElement) }); };
  document.addEventListener('fullscreenchange', fsTell); document.addEventListener('webkitfullscreenchange', fsTell);
  if (CFG.noPip && HTMLVideoElement.prototype.requestPictureInPicture) {
    const _pip = HTMLVideoElement.prototype.requestPictureInPicture;
    HTMLVideoElement.prototype.requestPictureInPicture = function () { return Promise.reject(new DOMException('Picture in picture is off while filtering', 'NotAllowedError')); };
    disguise(HTMLVideoElement.prototype.requestPictureInPicture, _pip);
  }

  // ------------------------------------------------------------------ Dolphin Eyes: live picture check (videos without DRM)
  // DRM pictures can't be read (they come out black), so this only runs where the browser allows it.
  const eyes = { canvas: null, busy: false, blocked: new WeakSet(), patches: [], until: 0, lastSent: 0, hits: 0, state: '' };
  function eyesTick() {
    if (!CFG.eyes || !CFG.enabled || !IS_TOP && !mainVideo()) return;
    const v = mainVideo();
    if (!v || v.paused || v.readyState < 2 || eyes.busy) return;
    if (aheadCovers(v)) return;
    if (eyes.blocked.has(v)) { if (now() - (v.__dfwBlockedAt || 0) < 20) return; eyes.blocked.delete(v); eyes.black = 0; }
    if (now() - eyes.lastSent < (CFG.eyesInterval || 0.33)) return;
    const w = Math.min(640, v.videoWidth || 0), h = Math.round(w * (v.videoHeight / v.videoWidth || 0.5625));
    if (!w || !h) return;
    if (!eyes.canvas) eyes.canvas = document.createElement('canvas');
    const c = eyes.canvas; c.width = w; c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true });
    try {
      g.drawImage(v, 0, 0, w, h);
      // all-black frame twice in a row = protected (DRM) picture: stop trying on this video
      const px = g.getImageData(0, 0, w, h).data; let sum = 0;
      for (let i = 0; i < px.length; i += 4 * 97) sum += px[i] + px[i + 1] + px[i + 2];
      if (sum === 0) { eyes.black = (eyes.black || 0) + 1; if (eyes.black > 8) { eyes.blocked.add(v); v.__dfwBlockedAt = now(); post('eyes', { state: /^blob:/.test(v.currentSrc || '') || EARS.drm ? 'drm' : 'blocked' }); } return; }
      if (eyes.black > 8) post('eyes', { state: 'watching' });
      eyes.black = 0;
      const url = c.toDataURL('image/jpeg', 0.7);
      eyes.busy = true; eyes.lastSent = now();
      post('frame', { jpg: url, t: v.currentTime });
      setTimeout(() => { eyes.busy = false; }, 1500);
    } catch (e) {        // cross-origin picture: the browser won't let anyone read it
      eyes.blocked.add(v); v.__dfwBlockedAt = now(); v.__dfwNoPixels = true; post('eyes', { state: 'blocked' });
    }
  }
  function eyesResult(dets) {
    eyes.busy = false;
    if (!dets || !dets.length) return;
    eyes.hits++;
    eyes.patches = dets.map((d) => d.box);
    eyes.until = now() + (CFG.eyesHold || 2.0);
    S.stats.covered++;
  }
  // ---- look-ahead Eyes: the page can't read the picture, but the video has a plain web address (file or
  // unencrypted stream): the engine reads the next seconds itself and returns timed boxes, so covers are ready in time
  const AHEAD = { src: '', next: 0, start: 0, sid: '', frames: [], busy: 0, lastAt: 0, told: false, pend: [], checkedTo: -1, fails: 0 };
  function aheadTick() {
    if (!CFG.eyes || !CFG.enabled || EARS.drm) return;
    const v = mainVideo();
    if (!v || !v.duration || !isFinite(v.duration)) return;
    const src = v.currentSrc || v.src || '';
    // any plain file or stream with a web address (MSE blob: players can't be read ahead); readable pictures too, so
    // covers are in place before the frame shows instead of a moment after
    if (!/^https?:/.test(src) || /\.mpd/i.test(src)) return;
    if (src === AHEAD.src && AHEAD.fails >= 3) return;          // the engine can't read this one: live checks only
    const t = v.currentTime;
    if (src !== AHEAD.src || t > AHEAD.next + 1 || t < AHEAD.start - 1) {        // new video or a jump
      if (src !== AHEAD.src) AHEAD.told = false;
      AHEAD.src = src; AHEAD.start = AHEAD.next = Math.max(0, t - 0.5); AHEAD.sid = 'e' + Math.random().toString(36).slice(2, 8);
      AHEAD.frames = []; AHEAD.busy = 0; AHEAD.pend = []; AHEAD.checkedTo = -1; AHEAD.fails = 0; AHEAD.gaveUp = false;
    }
    if (AHEAD.next >= v.duration - 0.05 || AHEAD.next - t > 15) return;
    if (AHEAD.busy >= 2 && now() - AHEAD.lastAt < 15) return;
    const dur = Math.min(6, v.duration - AHEAD.next);
    post('eyeschunk', { sid: AHEAD.sid, url: src, from: +AHEAD.next.toFixed(3), dur: +dur.toFixed(3), ref: location.href, step: 0.5 });
    AHEAD.pend.push(AHEAD.next + dur);
    AHEAD.next += dur; AHEAD.busy++; AHEAD.lastAt = now();
  }
  function aheadCovers(v) {          // look-ahead has already checked this moment: no need to check it live
    return AHEAD.told && AHEAD.src === (v.currentSrc || v.src) && AHEAD.checkedTo > v.currentTime + 0.3 && v.currentTime >= AHEAD.start;
  }
  setInterval(() => { try { aheadTick(); } catch (e) {} }, 600);
  function aheadResult(frames, sid, ok) {
    if (sid !== AHEAD.sid) return;
    AHEAD.busy = Math.max(0, AHEAD.busy - 1);
    const end = AHEAD.pend.shift();
    if (!ok) { AHEAD.fails++; return; }
    AHEAD.fails = 0;
    if (end != null) AHEAD.checkedTo = Math.max(AHEAD.checkedTo, end);
    if (!AHEAD.told) { AHEAD.told = true; post('eyes', { state: 'ahead' }); }
    for (const f of frames || []) if (f && f.boxes && f.boxes.length) AHEAD.frames.push(f);
    if (AHEAD.frames.length > 4000) AHEAD.frames = AHEAD.frames.slice(-2000);
  }
  let eyesEls = [];
  function eyesDraw() {
    const v = mainVideo();
    if (v && AHEAD.frames.length && AHEAD.src === (v.currentSrc || v.src)) {
      // cover from a little before a flagged frame until a second after it
      const t = v.currentTime; let best = null, bd = 9;
      for (const f of AHEAD.frames) if (f.t - 0.5 <= t && t <= f.t + 1.0 && Math.abs(f.t - t) < bd) { bd = Math.abs(f.t - t); best = f; }
      if (best) {
        if (now() > eyes.until) { S.stats.covered++; eyes.hits++; }
        eyes.patches = best.boxes; eyes.until = now() + 0.15;
      }
    }
    const on = v && CFG.eyes && CFG.enabled && now() < eyes.until && eyes.patches.length;
    if (!on) { eyesEls.forEach((e) => (e.style.display = 'none')); return; }
    const r = v.getBoundingClientRect();
    // fit the picture inside the element (letterbox) to place boxes right
    const vr = v.videoWidth / v.videoHeight, er = r.width / r.height;
    let pw = r.width, ph = r.height, px = r.left, py = r.top;
    if (vr > er) { ph = r.width / vr; py += (r.height - ph) / 2; } else { pw = r.height * vr; px += (r.width - pw) / 2; }
    const host = document.fullscreenElement || document.webkitFullscreenElement || document.body;
    eyes.patches.forEach((b, i) => {
      let el = eyesEls[i];
      if (!el) { el = document.createElement('div'); el.className = '__dfw_cover'; eyesEls.push(el); }
      if (el.style.display !== 'block') { const pics = (CFG.coverPool || []).concat(CFG.coverImage ? [CFG.coverImage] : []); if (pics.length) el.__dfwPic = pics[Math.floor(Math.random() * pics.length)]; }
      if (el.parentElement !== host) host.appendChild(el);
      if (el.__dfwPic || CFG.coverImage) el.style.backgroundImage = 'url(' + (el.__dfwPic || CFG.coverImage) + ')';
      const grow = 0.12, bw = b[2] - b[0], bh = b[3] - b[1];
      const x0 = Math.max(0, b[0] - bw * grow), y0 = Math.max(0, b[1] - bh * grow), x1 = Math.min(1, b[2] + bw * grow), y1 = Math.min(1, b[3] + bh * grow);
      Object.assign(el.style, { display: 'block', left: px + x0 * pw + 'px', top: py + y0 * ph + 'px', width: (x1 - x0) * pw + 'px', height: (y1 - y0) * ph + 'px', borderRadius: '18px' });
    });
    for (let i = eyes.patches.length; i < eyesEls.length; i++) eyesEls[i].style.display = 'none';
  }
  setInterval(() => { try { eyesTick(); eyesDraw(); } catch (e) {} }, 60);

  // ------------------------------------------------------------------ where are we? (for per-channel / per-video rules)
  let lastCtx = '';
  // a TV episode: "S1 E3" from the player's own labels, so each episode gets its own movie plan
  const EP_RE = /\bS(?:eason)?\s*(\d{1,2})\s*[:,.\-·]?\s*E(?:p(?:isode)?)?\.?\s*(\d{1,3})\b/i;
  function episodeTag() {
    const texts = [document.title];
    try { const md = navigator.mediaSession && navigator.mediaSession.metadata; if (md) texts.push(md.title, md.artist, md.album); } catch (e) {}
    // only the player's own labels (never a "Continue watching" row elsewhere on the page)
    // climbs out of shadow roots too (Disney+ draws its player inside web components)
    const up = (n) => n && (n.parentElement || (n.getRootNode && n.getRootNode() !== n && n.getRootNode().host) || null);
    const v = mainVideo(); let root = v; for (let i = 0; root && i < 5; i++) root = up(root) || root;
    if (!v || !root) return '';
    const SEL = '[class*="title" i], [class*="episode" i], [data-testid*="title" i], [data-testid*="episode" i], [aria-label*="episode" i]';
    const look = (r, depth) => {
      if (!r || depth > 4 || texts.length > 80) return;
      const els = r.querySelectorAll(SEL);
      for (let i = 0; i < els.length && i < 60; i++) { const t = els[i].textContent || els[i].getAttribute('aria-label'); if (t && t.length < 160) texts.push(t); }
      const all = r.querySelectorAll('*');
      for (let i = 0; i < all.length && i < 4000; i++) if (all[i].shadowRoot) look(all[i].shadowRoot, depth + 1);
    };
    look(root, 0);
    if (root.getRootNode && root.getRootNode() !== document) look(document, 0);
    for (const t of texts) { const m = EP_RE.exec(String(t || '')); if (m) return 'S' + (+m[1]) + ' E' + (+m[2]); }
    // a player-only page (Disney+ /play/, Netflix /watch/, Max /video/watch/): nothing else is on it, so read the whole
    // page, shadow roots included, for the episode label the player draws
    if (/\/(play|watch|video\/watch|player)\//.test(location.pathname)) {
      const now = Date.now();
      if (episodeTag.at && now - episodeTag.at < 10000 && episodeTag.path === location.pathname) return episodeTag.last || '';
      episodeTag.at = now; episodeTag.path = location.pathname; episodeTag.last = '';
      const found = []; const ER = /\b(S(?:eason)?\s*\d{1,2}\s*[:,.\-·]?\s*E(?:p(?:isode)?)?\.?\s*\d{1,3}|Episode\s+\d{1,3}|Season\s+\d{1,2})\b/i;
      const deep = (r, depth) => {
        if (!r || depth > 6 || found.length > 12) return;
        const all = r.querySelectorAll('*');
        for (let i = 0; i < all.length && i < 6000; i++) {
          const el = all[i];
          if (el.shadowRoot) deep(el.shadowRoot, depth + 1);
          if (el.children.length === 0 || el.childElementCount < 2) {
            const t = (el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
            if (t && t.length < 120 && ER.test(t) && !found.some((f) => f.t === t)) {
              const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
              const vis = r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && cs.visibility !== 'hidden' && el.closest('[aria-hidden="true"], [hidden]') == null;
              let anc = '', a2 = el.parentElement; for (let k = 0; a2 && k < 6; k++, a2 = a2.parentElement) anc += '<' + (a2.id ? '#' + a2.id : '') + String(a2.className || '').split(' ')[0].slice(0, 18);
              found.push({ t: t.slice(0, 40), vis, anc, el });
            }
          }
        }
      };
      deep(document, 0);
      if (!episodeTag.posted || episodeTag.posted < 3) { episodeTag.posted = (episodeTag.posted || 0) + 1; post('diag', { t: 0, muting: false, windows: S.windows.length, next: null, sources: 'episode scan: ' + JSON.stringify(found.map((f) => [f.t, f.vis, f.anc])).slice(0, 900) }); }
      const own = found.filter((f) => f.vis && !/tile|row|shelf|set-|collection|rail/i.test(f.anc));
      for (const f of own) { const m = EP_RE.exec(f.t); if (m) return (episodeTag.last = 'S' + (+m[1]) + ' E' + (+m[2])); }
      found.length = 0;
      const se = found.map((f) => f.t).join(' '); const sm = /Season\s+(\d{1,2})/i.exec(se), em = /Episode\s+(\d{1,3})/i.exec(se);
      if (sm && em) return (episodeTag.last = 'S' + (+sm[1]) + ' E' + (+em[1]));
    }
    return '';
  }
  function context() {
    const h = location.host.replace(/^www\./, ''), u = new URL(location.href);
    let channel = '', channelName = '', video = '';
    const q = (sel) => document.querySelector(sel);
    if (/youtube\.com$/.test(h)) {
      const a = q('ytd-watch-metadata ytd-channel-name a, #owner ytd-channel-name a, ytd-video-owner-renderer a[href*="/@"], ytd-video-owner-renderer a[href*="/channel/"]');
      if (a) { channel = new URL(a.href).pathname.split('/').filter(Boolean)[0] || ''; channelName = a.textContent.trim(); }
      else if (/^\/(@|channel\/|c\/)/.test(u.pathname)) channel = u.pathname.split('/').filter(Boolean)[0];
      if (u.searchParams.get('v')) video = 'youtube:' + u.searchParams.get('v');
      if (u.pathname.startsWith('/shorts/')) video = 'youtube:' + u.pathname.split('/')[2];
    } else if (/twitch\.tv$|kick\.com$/.test(h)) {
      const seg = u.pathname.split('/').filter(Boolean);
      if (seg[0] && !['directory', 'videos', 'search', 'settings', 'p'].includes(seg[0])) { channel = seg[0]; channelName = seg[0]; }
      if (seg[0] === 'videos' && seg[1]) video = h + ':' + seg[1];
      if (seg[1] === 'clip' && seg[2]) video = h + ':clip:' + seg[2];
    } else if (/vimeo\.com$|dailymotion\.com$/.test(h)) {
      const id = u.pathname.split('/').filter(Boolean).pop();
      if (id && /\d|^x/.test(id)) video = h + ':' + id;
    } else {
      // streaming services: the title page / watch id in the path
      const m = u.pathname.match(/\/(?:watch|video|play|title|movies?|series|detail|details)\/([^/?#]+)/i);
      if (m) video = h + ':' + m[1];
    }
    const episode = episodeTag();
    const sig = h + '|' + channel + '|' + video + '|' + episode;
    if (sig !== lastCtx) { lastCtx = sig; post('context', { site: h, channel: channel ? h + '/' + channel : '', channelName, video, title: document.title, episode }); }
  }
  if (IS_TOP) setInterval(() => { try { context(); } catch (e) {} }, 1000);

  // ------------------------------------------------------------------ API for the app

  // ------------------------------------------------------------------ the judge: live lanes put together
  // Sound lane (live): the app hears its own sound twice a second, in overlapping 4 s windows, so each word is heard
  // several times. Two engines + our referee score each word ("z"); captions add their vote here.
  // Other lane: captions (which word, roughly when) and the saved map (exact, from earlier viewings).
  // The judge: confirms words heard more than once, pins the rest of a caption line to the real speech, rewinds
  // for a swear the captions missed, covers a bad sound that keeps going, and saves everything for next time.
  const LIVE = { heard: [], anchors: [], snd: [], scenes: [], learned: { words: [], scenes: [] }, stats: { results: 0, confirmed: 0, pinned: 0, caught: 0, sounds: 0 }, lastSave: 0 };
  const sig = (x) => 1 / (1 + Math.exp(-x));
  function captionAt(t) {
    for (const c of S.cues) {
      if (!trusted(c.src) || c.src === 'live' || c.src === 'map') continue;
      const o = offsetOf(c.src);
      if (t >= c.s + o - 0.4 && t <= c.e + o + 0.4) return { c, o };
    }
    return null;
  }
  // ---- movie plan: replacement words spoken in a computer voice you picked, instead of a chirp
  let PLAN = null, chirpFor = null, coverStory = '';
  const VOICE = {};                                        // masked word -> decoded clip of its replacement
  const maskWord = (w) => { w = String(w || '').toLowerCase(); return w.length > 2 ? w[0] + '*'.repeat(w.length - 1) : w; };
  async function setVoices(map) {
    for (const [k, b64] of Object.entries(map || {})) {
      try {
        const bin = atob(b64), u = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
        if (!ac) continue;
        VOICE[k] = await ac.decodeAudioData(u.buffer);
      } catch (e) {}
    }
    return Object.keys(VOICE).length;
  }
  function sayInstead(w, D) {
    if (!PLAN || !w || !ac || ac.state !== 'running') return false;
    const k = String(w.word || '').includes('*') ? String(w.word).toLowerCase() : maskWord(w.word);
    const buf = VOICE[k];
    if (!buf) return false;
    const t0 = ac.currentTime + 0.005, src = ac.createBufferSource(), g = ac.createGain();
    src.buffer = buf;
    src.playbackRate.value = Math.max(0.85, Math.min(1.6, buf.duration / Math.max(0.2, D)));   // fit the gap, still sounds like speech
    g.gain.value = 0.9 * (CFG.chirpVolume == null ? 1 : CFG.chirpVolume);
    src.connect(g).connect(ac.destination); src.start(t0);
    chirpNodes.push(src);
    return true;
  }
  // ---- ad breaks: players mark them on the page ("Ad 1 of 2", a countdown, an ad badge). Noted for the review;
  // heard words during an ad never move the line-up. Unlocked ads also get the usual picture checks. Nothing is saved.
  const AD = { on: false, from: 0, breaks: [] };
  const AD_SEL = '.ad-showing,.ad-interrupting,[class*="ad-badge"],[class*="adBadge"],[class*="ad-countdown"],[class*="AdCountdown"],[data-testid^="ad-"],[data-testid*="-ad-"],[data-testid$="-ad"],[class*="ad-overlay"],[aria-label^="Advertisement"]';
  const AD_TEXT = /^\s*(ad\b|ad \d+ of \d+|advertisement|your (video|show|program) will (resume|continue)|ads?\s*[·•:]\s*\d)/i;
  function adCheck() {
    const v = mainVideo(); if (!v) return;
    let on = false;
    try {
      for (const el of document.querySelectorAll(AD_SEL)) { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) { on = true; break; } }
      if (!on) for (const el of document.querySelectorAll('[class*="ad" i] span, [class*="Ad"] div, [aria-live] span')) {
        const tx = (el.textContent || '').trim();
        if (tx.length < 40 && AD_TEXT.test(tx) && el.getBoundingClientRect().width > 0) { on = true; break; }
      }
    } catch (e) {}
    // a real ad is short: "ad" on screen for minutes while a long video plays is a page part that only looks like one
    if (on && AD.on && isFinite(v.duration) && v.duration > 1200 && !v.paused && v.currentTime - AD.from > 240) { AD.stuck = true; on = false; }
    if (AD.stuck && on) on = false;
    if (on && !AD.on) { AD.on = true; AD.from = v.currentTime; post('ad', { on: true, t: v.currentTime }); }
    else if (!on && AD.on) {
      for (const [k, so] of Object.entries(S.sources)) if (so.kind === 'outside' && so.aligned) {
        so.aligned = false; so.local = (so.local || []).filter((a) => a.v < AD.from);   // the movie may resume elsewhere
        if (ALIGN[k]) ALIGN[k].recent = [];
      }
      AD.on = false; AD.breaks.push([AD.from, v.currentTime]); post('ad', { on: false, t: v.currentTime, len: +(v.currentTime - AD.from).toFixed(1) }); }
  }
  setInterval(adCheck, 500);
  // ---- review: everything heard and decided, kept so it can be saved as a .blp (never any sound)
  const REVIEW = { heard: [], spans: [], marks: [] };
  function reviewNote(r) {
    const vv = mainVideo();
    if (AD.on || (vv && isFinite(vv.duration) && vv.duration < (CFG.minMovie || 600))) return;   // an ad or a preview: not the movie
    const ws = r.words || [];
    if (ws.length) {
      const a = Math.min(...ws.map((w) => w.s)), b = Math.max(...ws.map((w) => w.e));
      const last = REVIEW.spans[REVIEW.spans.length - 1];
      if (last && last[2] === EPOCH && a <= last[1] + 1.5) last[1] = Math.max(last[1], b); else REVIEW.spans.push([a, b, EPOCH]);
    }
    for (const w of ws) if (!REVIEW.heard.some((x) => Math.abs(x.s - w.s) < 0.08 && x.w === w.w)) REVIEW.heard.push({ w: w.w, s: w.s, e: w.e, z: w.z, ep: EPOCH });
    if (REVIEW.heard.length > 60000) REVIEW.heard.splice(0, 10000);
  }
  /** the timeline everything is saved on: a lined-up full caption file if there is one, else the best lined-up captions */
  function reviewRef() {
    let best = null, n = 0;
    for (const [k, so] of Object.entries(S.sources)) {
      if (LISTENERS.has(k) || !(so.aligned || so.calibrated || so.exact)) continue;
      const score = so.cues + (so.kind === 'outside' ? 1e6 : 0);
      if (score > n) { n = score; best = k; }
    }
    return best;
  }
  function reviewDump() {
    const v = mainVideo();
    const ref = reviewRef();
    if (!ref) return { ok: false, why: 'the captions are not lined up with the sound yet' };
    const off = offsetOf(ref), toRef = (t, ep) => +(t - (ep != null && EPOFF[ep] != null ? EPOFF[ep] : off)).toFixed(3);
    const mask = (w) => { w = String(w || ''); return w.length > 2 ? w[0] + '*'.repeat(w.length - 1) : w; };
    const lines = S.cues.filter((c) => c.src === ref).map((c) => ({ s: +c.s.toFixed(3), e: +c.e.toFixed(3), text: c.text }));
    const bleeps = [];
    for (const w of S.windows) {
      const so = S.sources[w.src];
      if (!so || (!LISTENERS.has(w.src) && !trusted(w.src))) continue;
      if (w.src === 'map' || so.blp) continue;              // copied from a saved plan, not found in this review
      const [a, b] = winSpan(w), o = offsetOf(w.src);
      const how = w.exact === 'heard' ? (LISTENERS.has(w.src) ? 'heard' : 'heard+captions') : w.exact === 'blp' ? 'blp' : (so.kind || 'captions');
      const ep = LISTENERS.has(w.src) ? w.ep : null;      // caption windows carry their own clock; heard ones their epoch
      if (isAdEpoch(ep)) continue;                          // heard during an ad: not the movie
      bleeps.push({ s: toRef(a + o, ep), e: toRef(b + o, ep), cat: w.cat, how, conf: /heard/.test(how) ? 0.95 : 0.85, w: mask(w.word) });
    }
    const scenes = S.autoScenes.filter((x) => x.src !== 'map' && !(S.sources[x.src] && S.sources[x.src].blp) && (LISTENERS.has(x.src) || trusted(x.src)))
      .map((x) => { const ep = LISTENERS.has(x.src) ? x.ep : null; return { s: toRef(x.s + offsetOf(x.src), ep), e: toRef(x.e + offsetOf(x.src), ep), kind: x.kind, how: x.src === 'live' ? 'heard' : 'sound tags' }; });
    const keepH = REVIEW.heard.filter((w) => !isAdEpoch(w.ep));
    const anchors = keepH.filter((w) => normText(w.w).length >= 5 && (w.z == null || w.z > 1)).map((w) => ({ t: toRef(w.s, w.ep), w: normText(w.w) }));
    const training = keepH.map((w) => {
      const bad = M.find(String(w.w)).length > 0;
      const cap = w.ep !== EPOCH ? null : S.windows.some((x) => !LISTENERS.has(x.src) && trusted(x.src) && x.s + offsetOf(x.src) <= w.e + 0.3 && x.e + offsetOf(x.src) >= w.s - 0.3);
      return { w: mask(w.w), bad, cap, z: w.z, s: toRef(w.s, w.ep) };
    });
    const made = new Set(['captions']);
    if (S.sources[ref].kind === 'outside') made.add('outside');
    if (REVIEW.heard.length) made.add('listening');
    if (scenes.length) made.add('sounds');
    if (REVIEW.marks.length) made.add('you');
    return { ok: true, timeline: ref, duration: v && isFinite(v.duration) ? toRef(v.duration) : null, lines, bleeps, scenes,
      heard: REVIEW.spans.filter((x) => !isAdEpoch(x[2])).map(([a, b, ep]) => [toRef(a, ep), toRef(b, ep)]).filter(([a, b]) => b > a && a >= 0), anchors: anchors.slice(-20000), training: training.slice(-20000),
      marks: REVIEW.marks.map((m) => ({ t: toRef(m.t), what: m.what })), made_by: [...made],
      ads: AD.breaks.map(([a, b]) => ({ at: toRef(a), len: +(b - a).toFixed(1) })), service: location.host };
  }
  /** a saved .blp: lined up like outside captions, then every bleep and scene applies exactly as written */
  function loadBlp(d) {
    if (!d || d.format !== 'blp') return 0;
    const plan = d.plan || {};
    if (plan.on !== true) return -1;                       // a movie plan is used only once you turn it on for that movie
    PLAN = plan;
    const allowW = new Set((plan.allow && plan.allow.words) || []), allowS = new Set((plan.allow && plan.allow.scenes) || []);
    // a looser strength drops a bleep ONLY where the engines marked it sure (b.ok); older plans go by word type
    const drop = (b) => (d.sure ? (b.ok || []).includes(plan.rating) : allowW.has(b.cat));
    d = Object.assign({}, d, { bleeps: (d.bleeps || []).filter((b) => !drop(b)), scenes: (d.scenes || []).filter((x) => !allowS.has(x.kind)) });
    const key = 'blp:' + String(d.title || 'saved').slice(0, 40);
    const so = src(key, 'outside', false);
    so.blp = true;
    for (const c of d.lines || []) addCue({ s: +c.s, e: +c.e, text: String(c.text || ''), src: key });
    for (const b of d.bleeps || []) S.windows.push({ s: +b.s, e: +b.e, src: key, word: b.w || b.cat, cat: b.cat || 'strong', cue: { text: '', s: +b.s, e: +b.e }, exact: 'blp' });
    // scenes close together are one cover (the picture comes back fewer times)
    const scs = (d.scenes || []).map((x) => ({ s: +x.s, e: +x.e, kind: x.kind || 'scary', story: plan.story !== false ? (x.story || '') : '' })).sort((a, b) => a.s - b.s);
    for (const x of scs) {
      const last = S.autoScenes[S.autoScenes.length - 1];
      if (last && last.src === key && x.s <= last.e + 15) { last.e = Math.max(last.e, x.e); if (x.story && !last.story.includes(x.story)) last.story = (last.story ? last.story + ' ' : '') + x.story; }
      else S.autoScenes.push({ s: x.s, e: x.e, kind: x.kind, src: key, auto: true, story: x.story });
    }
    S.windows.sort((a, b) => a.s - b.s);
    // heard anchors line it up even where the service has no captions
    if (d.anchors && d.anchors.length) so.anchors = d.anchors;
    const pm = d.platforms && d.platforms[location.host];
    if (pm && pm.length) so.platformMap = pm;
    logEv('.blp loaded: ' + (d.bleeps || []).length + ' bleeps, ' + (d.scenes || []).length + ' scenes');
    try { alignBetween(); } catch (e) {}
    return (d.bleeps || []).length;
  }
  function liveResult(r) {
    const v = mainVideo(); if (!v || !r) return;
    try { reviewNote(r); } catch (e) {}
    try { alignFromHeard((r.words || []).filter((w) => w.z > 1)); } catch (e) {}
    LIVE.stats.results++;
    const cw = r.captionWeight || 2.5;
    // phrases ("oh my G-d", "for C-'s sake", "what the h-ll") only show up when the heard words are read together
    const ws = (r.words || []).slice().sort((a, b) => a.s - b.s);
    let joined = '', at = [];
    for (const w of ws) { at.push(joined.length); joined += w.w + ' '; }
    const phraseHits = new Map();
    for (const ph of M.find(joined)) {
      let k = at.length - 1; while (k > 0 && at[k] > ph.cs) k--;
      if (M.find(ws[k].w).length) continue;                    // a plain bad word: handled one by one below
      phraseHits.set(ws[k], [ph]);
    }
    // 1. confirm: the same word at the same moment, heard again by a later window
    for (const w of ws) {
      const n = normText(w.w); if (!n) continue;
      let h = LIVE.heard.find((x) => x.n === n && Math.abs(x.s - w.s) < 0.3);
      if (!h) { h = { n, w: w.w, s: w.s, e: w.e, z: w.z, count: 0, by: new Set() }; LIVE.heard.push(h); }
      h.count++; h.by.add(w.by); h.z = Math.max(h.z, w.z);
      h.s = (h.s * (h.count - 1) + w.s) / h.count; h.e = Math.max(h.e, w.e);
      const cap = captionAt(h.s);
      h.cap = !!(cap && cap.c.norm && cap.c.norm.includes(n));
      h.score = sig(h.z + (h.cap ? cw : 0) + (h.count >= 3 ? (r.againWeight != null ? r.againWeight : 1) : 0));
      if (h.count === 2) LIVE.stats.confirmed++;
      judgeWord(h, cap, v, phraseHits.get(w));
    }
    if (LIVE.heard.length > 600) LIVE.heard.splice(0, LIVE.heard.length - 600);
    // 2. sounds
    const sn = r.sounds || {};
    if (sn.score != null && sn.t !== LIVE.lastSndT) { LIVE.lastSndT = sn.t; judgeSound(sn, sn.t || r.t0 + (r.dur || 4), v); }
    if (now() - LIVE.lastSave > 20 && (LIVE.learned.words.length || LIVE.learned.scenes.length)) {
      LIVE.lastSave = now(); post('learned', LIVE.learned); LIVE.learned = { words: [], scenes: [] };
    }
  }
  function judgeWord(h, cap, v, forced) {
    if (forced) h.forced = forced;
    const hits = h.forced || M.find(h.w);
    const bad = hits.length > 0 && !hits.every((x) => M.lineCats.has(x.cat));
    // anchor: a heard word that sits in the caption line pins where the rest of that line is being said
    if (cap && h.cap && h.score > 0.45) {
      const c = cap.c, toks = c.text.split(/\s+/);
      let idx = -1, pos = 0, cs = -1;
      for (let i = 0; i < toks.length; i++) { if (normText(toks[i]) === h.n && idx < 0) { idx = i; cs = pos; } pos += toks[i].length + 1; }
      if (idx >= 0) pinLine(c, cap.o, idx, h);
    }
    if (!bad || h.score < (CFG.grandma ? 0.2 : 0.35) || h.done) return;   // middle ground: a little confidence before acting
    h.done = true;
    LIVE.learned.words.push({ s: +h.s.toFixed(2), e: +h.e.toFixed(2), w: hits[0].word, cat: hits[0].cat });
    // was it covered? (the window that played, from captions, a map or listening ahead)
    const covered = S.windows.some((w) => trusted(w.src) && w.s + offsetOf(w.src) <= h.e && w.e + offsetOf(w.src) >= h.s);
    if (covered) return;
    // missed by everything else: it just played. Put a dolphin exactly on it and back up so it's never heard.
    src('live', 'live', true);
    S.windows.push({ s: h.s - 0.06, e: h.e + 0.08, src: 'live', word: hits[0].word, cat: hits[0].cat, cue: { text: h.w, s: h.s, e: h.e }, exact: 'heard', ep: EPOCH });
    S.windows.sort((a, b) => a.s - b.s);
    LIVE.stats.caught++;
    const t = v.currentTime;
    if (CFG.safetyDelay && !v.paused && t - h.e < 4 && t > h.s) {
      seekTo(v, Math.max(0, h.s - 0.6));
      post('muted', { words: [hits[0].word], cat: hits[0].cat, t: h.s, how: 'live (went back)' });
    }
  }
  /** a word of caption line c (token idx) was heard at h: re-place the line's upcoming bad words from the real pace */
  function pinLine(c, o, idx, h) {
    const toks = c.text.split(/\s+/);
    const syl = toks.map((x) => /^[\[(♪]/.test(x) ? 0 : syllables(x) + 0.5);
    const a = (LIVE.anchors = LIVE.anchors.filter((x) => x.c === c || now() - x.at < 20));
    if (!a.some((x) => x.c === c && x.idx === idx)) a.push({ c, idx, s: h.s, e: h.e, at: now() });
    const mine = a.filter((x) => x.c === c).sort((x, y) => x.idx - y.idx);
    // the speaker's pace: from two anchors in this line if we have them, else from the line itself
    let per = ((c.e - c.s) * 0.8) / Math.max(1, syl.reduce((p, q) => p + q, 0));
    if (mine.length >= 2) {
      const f = mine[0], l = mine[mine.length - 1];
      let between = 0; for (let i = f.idx; i < l.idx; i++) between += syl[i];
      if (between > 0 && l.s > f.s) per = (l.s - f.s) / between;
    }
    per = Math.min(0.35, Math.max(0.09, per));
    const last = mine[mine.length - 1];
    for (const w of S.windows) {
      if (w.cue !== c || w.exact || w.word === '(joke)' || M.lineCats.has(w.cat)) continue;
      // which token is this window's word?
      let p = 0, ti = -1;
      for (let i = 0; i < toks.length; i++) { if (w.said && normText(toks[i]).startsWith(normText(w.said)) && i > last.idx) { ti = i; break; } p += toks[i].length + 1; }
      if (ti < 0) continue;
      let before = 0; for (let i = last.idx + 1; i < ti; i++) before += syl[i];
      const start = last.e + before * per, dur = syl[ti] * per;
      const slack = 0.1 + 0.035 * before;
      w.s = start - slack - o; w.e = start + dur + slack + 0.05 - o; w.exact = 'pinned';
      LIVE.stats.pinned++;
    }
    S.windows.sort((x, y) => x.s - y.s);
  }
  function judgeSound(sn, t, v) {
    LIVE.snd.push({ t, score: sn.score, gore: sn.gore || 0, scary: sn.scary || 0 });
    if (LIVE.snd.length > 20) LIVE.snd.shift();
    if (!CFG.liveSounds) return;
    const recent = LIVE.snd.filter((x) => t - x.t < 1.6);
    const intimate = recent.length >= 2 && recent.every((x) => x.score > 0.6);
    const scary = (CFG.autoKinds || []).includes('scary') && recent.length >= 1 && recent.some((x) => (x.scary || 0) > 0.5);
    const gore = (CFG.autoKinds || []).includes('gore') && recent.length >= 2 && recent.every((x) => x.gore > 0.75);
    if (!intimate && !gore && !scary) return;
    const kind = intimate ? 'sexual' : gore ? 'gore' : 'scary';
    src('live', 'live', true);
    const near = S.autoScenes.find((x) => x.src === 'live' && x.kind === kind && t - x.e < 3);
    if (near) near.e = Math.max(near.e, t + 3);
    else { S.autoScenes.push({ s: t - 0.5, e: t + 4, kind, src: 'live', auto: true, ep: EPOCH }); LIVE.stats.sounds++; post('scene', { auto: kind, action: 'cover', how: 'heard' }); }
    LIVE.learned.scenes.push({ s: +(t - 2.5).toFixed(1), e: +(t + 0.5).toFixed(1), kind });
  }
  /** the saved map for this show: exact words and scenes from earlier viewings, known ahead of time */
  function loadMap(m) {
    if (!m) return 0;
    src('map', 'map', true);
    let n = 0;
    for (const w of m.words || []) { S.windows.push({ s: w.s - 0.06, e: w.e + 0.08, src: 'map', word: w.w, cat: w.cat || 'strong', cue: { text: w.w, s: w.s, e: w.e }, exact: 'map' }); n++; }
    for (const sc of m.scenes || []) { S.autoScenes.push({ s: sc.s, e: sc.e, kind: sc.kind, src: 'map', auto: true }); n++; }
    S.windows.sort((a, b) => a.s - b.s);
    return n;
  }
  const api = {
    configure(json, tok) {
      if (tok !== TOKEN) return false;
      const c = typeof json === 'string' ? JSON.parse(json) : json;
      const catsBefore = JSON.stringify([CFG.catsOff || [], CFG.catsOn || []]);
      Object.assign(CFG, c);
      if (JSON.stringify([CFG.catsOff || [], CFG.catsOn || []]) !== catsBefore) rematch();
      refreshStyle();
      if (coverEl && CFG.coverImage) coverEl.style.backgroundImage = 'url(' + CFG.coverImage + ')';
      if (c.sounds) userLoaded = '';
      for (let i = 0; i < window.frames.length; i++) try { window.frames[i].postMessage({ __dfw: 'cfg', c, tok }, '*'); } catch (e) {}
      return true;
    },
    live(r, tok) { if (tok !== TOKEN) return false; try { liveResult(r); } catch (e) { logEv('live ' + e); } return LIVE.stats; },
    loadMap(m, tok) { if (tok !== TOKEN) return 0; return loadMap(m); },
    coverClips(list, tok) {
      if (tok !== TOKEN || !Array.isArray(list)) return false;
      for (const c of coverClips) try { URL.revokeObjectURL(c.url); } catch (e) {}
      coverClips.length = 0;
      for (const c of list) {
        try {
          const bin = atob(c.b64), u8 = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
          coverClips.push({ url: URL.createObjectURL(new Blob([u8], { type: c.mime || 'video/mp4' })), dur: c.dur || 0 });
        } catch (e) {}
      }
      return coverClips.length;
    },
    panic(on, tok) {
      if (tok !== TOKEN) return false;
      panic = !!on;
      for (let i = 0; i < window.frames.length; i++) try { window.frames[i].postMessage({ __dfw: 'panic', on, tok }, '*'); } catch (e) {}
      return true;
    },
    seekBy(d, tok) { if (tok !== TOKEN) return; const v = mainVideo(); if (v) seekTo(v, Math.max(0, v.currentTime + d)); },
    airplay(tok) { return; },   // video-only AirPlay can't be filtered: Screen Mirroring only
    status() { return { lines: S.cues.length, words: S.windows.length, sources: S.sources, stats: S.stats }; },
    eyes(dets, tok) { if (tok !== TOKEN) return; eyesResult(dets); },
    outside(cues, name, tok) { if (tok !== TOKEN) return 0; return outsideCaptions(cues, name); },
    reviewDump(tok) { if (tok !== TOKEN) return null; return reviewDump(); },
    loadBlp(d, tok) { if (tok !== TOKEN) return 0; return loadBlp(d); },
    voices(map, tok) { if (tok !== TOKEN) return 0; return setVoices(map); },
    reviewStats(tok) {
      if (tok !== TOKEN) return null;
      const v = mainVideo();
      const kinds = {}; for (const w of S.windows) kinds[w.cat] = (kinds[w.cat] || 0) + 1;
      const heardSec = REVIEW.spans.reduce((t, [a, b]) => t + (b - a), 0);
      const lined = Object.entries(S.sources).filter(([k, so]) => !LISTENERS.has(k) && so.cues > 0).map(([k, so]) => ({ name: so.blp ? 'movie plan' : so.kind === 'outside' ? 'outside captions' : 'player captions', cues: so.cues, lined: !!(so.aligned || so.calibrated || so.exact), offset: +offsetOf(k).toFixed(1) }));
      return { t: v ? v.currentTime : 0, dur: v && isFinite(v.duration) ? v.duration : 0, playing: !!(v && !v.paused),
        dolphins: S.windows.length, kinds, heardWords: REVIEW.heard.length, heardMin: +(heardSec / 60).toFixed(1),
        marks: REVIEW.marks.length, ads: AD.breaks.length + (AD.on ? 1 : 0), inAd: AD.on, sources: lined, scenes: S.autoScenes.length };
    },
    blpMap(tok) {
      if (tok !== TOKEN) return null;
      const e = Object.entries(S.sources).find(([k, so]) => so.blp && so.aligned && so.local && so.local.length >= 5);
      if (!e) return null;
      const so = e[1];
      return { host: location.host, map: so.local.filter((a) => !a.saved).map((a) => ({ b: +(a.v - a.off).toFixed(2), off: a.off })) };
    },
    mark(what, tok) { if (tok !== TOKEN) return; const v = mainVideo(); if (v) REVIEW.marks.push({ t: v.currentTime, what }); },
    // "something got through": a dolphin over the last few seconds, now and in the movie plan (when one is lined up)
    missed(tok) {
      if (tok !== TOKEN) return null;
      const v = mainVideo(); if (!v) return null;
      const t = v.currentTime, s0 = Math.max(0, t - 3.5), e0 = Math.max(0, t - 0.2);
      const e = Object.entries(S.sources).find(([k, so]) => so.blp && so.aligned);
      const src = e ? e[0] : 'you';
      const o = e ? offsetOf(src) : 0;
      S.windows.push({ s: s0 - o, e: e0 - o, src: e ? src : 'live', word: 'missed', cat: 'strong', cue: { text: '', s: s0 - o, e: e0 - o }, exact: 'you', ep: EPOCH });
      return e ? { title: e[0].slice(4), s: +(s0 - o).toFixed(2), e: +(e0 - o).toFixed(2) } : { title: '', s: s0, e: e0 };
    },
    review(on, tok) { if (tok !== TOKEN) return; CFG.reviewing = !!on; },
    ears(words, tok, heardTo) { if (tok !== TOKEN) return; earsResult(words, heardTo); },
    earsLocked(tok) { if (tok !== TOKEN) return; EARS.drm = true; post('ears', { state: 'drm', why: 'engine' }); },
    eyesAhead(frames, sid, ok, tok) { if (tok !== TOKEN) return; aheadResult(frames, sid, ok); },
    previewChirp(sec, tok) { if (tok !== TOKEN) return; wake(); chirpStart(sec || 1); },
    // test hooks
    _find: (t) => M.find(t), _censor: (t) => M.censor(t), _note: (t) => M.noteReverence(t), _rev: () => M.rev.on, _cut: () => { const v = mainVideo(); const g = v && CUT.g.get(v); return g ? { dry: +g.dry.gain.value.toFixed(2), bg: +g.bg.gain.value.toFixed(2), state: CUT.ctx.state } : { none: true, state: CUT.ctx && CUT.ctx.state }; },
  };
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || !d.__dfw || d.tok !== TOKEN) return;
    if (d.__dfw === 'cfg') api.configure(d.c, d.tok);
    if (d.__dfw === 'panic') api.panic(d.on, d.tok);
  });
  Object.defineProperty(window, '__DFW__', { value: api, configurable: false, enumerable: false });
  if (IS_TOP) post('ready', {});
})();
