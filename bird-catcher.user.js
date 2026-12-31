// ==UserScript==
// @name         Bird Catcher
// @namespace    https://github.com/AnabasisXu/bird-catcher
// @version      0.0.2
// @description  把 X/Twitter 推文、评论与文章保存为 Markdown；可选下载媒体（默认关），Alt+W 保存 / Alt+Shift+W 复制
// @author       AnabasisXu
// @license      LicenseRef-MITNC-1.1
// @homepageURL  https://github.com/AnabasisXu/bird-catcher
// @supportURL   https://github.com/AnabasisXu/bird-catcher/issues
// @downloadURL  https://raw.githubusercontent.com/AnabasisXu/bird-catcher/main/bird-catcher.user.js
// @updateURL    https://raw.githubusercontent.com/AnabasisXu/bird-catcher/main/bird-catcher.user.js
// @match        https://*.x.com/*
// @match        https://*.twitter.com/*
// @noframes
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      pbs.twimg.com
// @connect      video.twimg.com
// @connect      api.fxtwitter.com
// ==/UserScript==
(function () {
  'use strict';

  var VERSION = '0.0.2';

  // 有 grant 时脚本跑在隔离世界（不受页面 CSP 限制），API 要挂到页面 window 上才能从 console 调
  var W = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
  var VERBOSE = true;

  function log() {
    if (!VERBOSE) { return; }
    var args = Array.prototype.slice.call(arguments);
    args.unshift('[bird]');
    console.log.apply(console, args);
  }

  // ============ 0. 配置 ============================================
  var CFG = {
    // Alt+W 保存，Alt+Shift+W 复制。带修饰键不会被 Surfingkeys 的单键绑定抢走
    hotkey: { code: 'KeyW' },
    // X 详情页保存时会自动滚动抓评论区；只想要当前已渲染的用 Alt+Shift+W
    xScroll: { maxAttempts: 50, minDelay: 800, maxDelay: 1800 },
    // 媒体下载默认关闭：关闭时 Alt+W 只保存 Markdown（图片/视频保留远程链接）
    // 开启后 Alt+W 产出 zip；开关在 X 页面右下角浮窗里
    media: {
      enabled: false,
      maxShortSide: 720,              // 视频短边上限：竖屏 720x1280 也会被选中
      maxImageBytes: 20 * 1024 * 1024,
      maxVideoBytes: 100 * 1024 * 1024,
      maxTotalBytes: 300 * 1024 * 1024,
      concurrency: 3,
      timeoutMs: 120000,
      videoFallback: 'off'            // 'off' | 'fxtwitter'：后者会把 status id 发给第三方
    },
    maxMdChars: 3000000,
    minTextChars: 200,
    toastMs: 2600
  };

  var MEDIA_PREF_KEY = 'mdMediaEnabled';

  function mediaEnabled() { return CFG.media.enabled === true; }

  function readMediaPref() {
    try {
      if (typeof GM_getValue !== 'function') { return false; }
      var v = GM_getValue(MEDIA_PREF_KEY, false);
      return v === true || v === 'true';
    } catch (e) { return false; }
  }

  CFG.media.enabled = readMediaPref();

  // ============ 1. Markdown 转换 ====================================
  var WORD = /[0-9A-Za-z\u00c0-\uffff]/;
  var BLOCK_RE = /^(P|DIV|SECTION|ARTICLE|MAIN|HEADER|FOOTER|ASIDE|FIGURE|FIGCAPTION|DL|DD|DT|DETAILS|SUMMARY|FIELDSET|FORM|ADDRESS|CENTER|UL|OL|LI|TABLE|THEAD|TBODY|TR|PRE|BLOCKQUOTE|HR|H1|H2|H3|H4|H5|H6)$/;

  function escText(t) {
    t = t.replace(/([\\`*\[\]])/g, '\\$1');
    t = t.replace(/<(?=[A-Za-z\/!?])/g, '\\<');
    return t.replace(/_/g, function (m, off, s) {
      var prev = off > 0 ? s.charAt(off - 1) : '';
      var next = off + 1 < s.length ? s.charAt(off + 1) : '';
      return (WORD.test(prev) && WORD.test(next)) ? '_' : '\\_';
    });
  }

  function btRun(t) {
    var max = 0, cur = 0, i;
    for (i = 0; i < t.length; i++) {
      if (t.charAt(i) === '`') { cur++; if (cur > max) { max = cur; } } else { cur = 0; }
    }
    return max;
  }

  function absUrl(href, base) {
    try { return new URL(href, base).href; } catch (e) { return href; }
  }

  function oneLine(s) {
    return s.replace(/\s*\n+\s*/g, ' ').replace(/[ \t]+/g, ' ').trim();
  }

  function tidy(md) {
    var lines = md.split('\n'), out = [], inFence = false, i, line;
    for (i = 0; i < lines.length; i++) {
      line = lines[i];
      if (/^\s*(`{3,}|~{3,})/.test(line)) { inFence = !inFence; out.push(line); continue; }
      if (inFence) { out.push(line); continue; }
      line = line.replace(/[ \t]+$/, '');
      if (line === '' && out.length && out[out.length - 1] === '') { continue; }
      out.push(line);
    }
    return out.join('\n').trim();
  }

  // emoji 图片是文字，不是插图
  var EMOJI_ALT = /^[\s\S]{1,8}$/;

  function isEmojiImg(el) {
    var src = el.getAttribute('src') || '';
    var alt = el.getAttribute('alt') || '';
    if (/\/emoji\//i.test(src)) { return alt.length > 0; }
    return /^data:image\//.test(src) && EMOJI_ALT.test(alt) && alt.length > 0 && alt.length <= 4;
  }

  // 文本节点：按 HTML 规则折叠行内空白，但保留文字内部的换行
  // （X 等站用 white-space:pre-wrap + 文本里的 \n 分段，直接折叠会把段落压成一行）
  function textMd(raw) {
    var s = raw.replace(/\r\n?/g, '\n');
    if (!/\S/.test(s)) { return ' '; }              // 纯空白节点（标签间的排版换行）折成一个空格
    s = s.replace(/[^\S\n]+/g, ' ');              // 行内空白压成一格
    s = s.replace(/ *\n */g, '\n');               // 换行两侧不留空格
    s = s.replace(/\n{3,}/g, '\n\n');            // 三个以上换行压成一个空行
    return escText(s);
  }

  function emWrap(t, mark) {
    var m = /^(\s*)([\s\S]*?)(\s*)$/.exec(t);
    if (!m || !m[2]) { return t; }
    return m[1] + mark + m[2] + mark + m[3];
  }

  function walk(node, base) {
    if (node.nodeType === 3) {
      return textMd(node.nodeValue);
    }
    if (node.nodeType === 11 || node.nodeType === 9) {
      var acc = '', j, cn = node.childNodes, blk = false;
      for (j = 0; j < cn.length; j++) {
        if (cn[j].nodeType === 1 && BLOCK_RE.test(cn[j].nodeName)) { blk = true; break; }
      }
      for (j = 0; j < cn.length; j++) {
        if (blk && cn[j].nodeType === 3 && !/\S/.test(cn[j].nodeValue)) { continue; }
        acc += walk(cn[j], base);
      }
      return acc;
    }
    if (node.nodeType !== 1) { return ''; }
    if (excluded(node)) { return ''; }

    var tag = node.nodeName.toUpperCase();
    var kids = function () {
      var out = '', i, ch = node.childNodes;
      for (i = 0; i < ch.length; i++) { out += walk(ch[i], base); }
      return out;
    };
    var i, out, items, marker, lines, body, k, m, src, label, href, title, text, lang, fence;

    switch (tag) {
    case 'SCRIPT': case 'STYLE': case 'NOSCRIPT': case 'TEMPLATE': case 'HEAD':
    case 'BUTTON': case 'INPUT': case 'SELECT': case 'TEXTAREA': case 'SVG':
    case 'CANVAS': case 'IFRAME': case 'NAV': case 'MENU': case 'DIALOG':
      return '';
    case 'BR':
      return '\n';
    case 'HR':
      return '\n\n---\n\n';
    case 'IMG': {
      var xsrc = (node.getAttribute('src') || '') + ' ' + (node.getAttribute('data-src') || '');
      if (isEmojiImg(node) || (twitterMode && xIsEmoji(xsrc))) { return node.getAttribute('alt') || ''; }
      if (twitterMode) {
        var xurl = xImageUrl(node);
        if (!xurl) { return ''; }
        return '![' + (node.getAttribute('alt') || '图片').replace(/[\[\]]/g, '') + '](' + xurl + ')';
      }
      src = node.getAttribute('data-src') || node.getAttribute('data-original') ||
            node.getAttribute('data-actualsrc') || node.getAttribute('src') || '';
      if (!src || /^data:/.test(src)) { return ''; }
      return '![' + escText(node.getAttribute('alt') || '') + '](' + absUrl(src, base) + ')';
    }
    case 'A':
      label = oneLine(kids());
      href = node.getAttribute('href') || '';
      if (!href || /^javascript:/i.test(href)) { return label; }
      if (twitterMode) {
        // hashtag、站内用户/话题链接在 X 里就是纯文本，不写成外链
        if (/\/hashtag\//.test(href) || /\/search\?q=%23/.test(href)) { return label; }
        if (href.charAt(0) === '/' && href.indexOf('/status/') < 0) { return label; }
      }
      href = absUrl(href, base);
      title = node.getAttribute('title');
      return '[' + (label || href) + '](' + href +
             (title ? ' "' + title.replace(/"/g, '\\"') + '"' : '') + ')';
    case 'CODE': {
      text = node.textContent.replace(/\s+/g, ' ');
      fence = new Array(btRun(text) + 2).join('`');
      var pad = (text.charAt(0) === '`' || text.charAt(text.length - 1) === '`') ? ' ' : '';
      return fence + pad + text + pad + fence;
    }
    case 'KBD': case 'SAMP':
      return '`' + node.textContent + '`';
    case 'PRE': {
      text = node.textContent.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
      lang = '';
      var codeEl = node.querySelector('code');
      m = /(?:language|lang)-([\w+#.-]+)/.exec((codeEl && codeEl.className) || node.className || '');
      if (m) { lang = m[1]; }
      fence = new Array(Math.max(3, btRun(text) + 1) + 1).join('`');
      return '\n\n' + fence + lang + '\n' + text + '\n' + fence + '\n\n';
    }
    case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6':
      title = oneLine(kids());
      if (!title) { return '\n\n'; }
      return '\n\n' + new Array(Number(tag.charAt(1)) + 1).join('#') + ' ' + title + '\n\n';
    case 'BLOCKQUOTE':
      body = tidy(kids());
      if (!body) { return '\n\n'; }
      return '\n\n' + body.split('\n').map(function (l) { return l ? '> ' + l : '>'; }).join('\n') + '\n\n';
    case 'UL': case 'OL': {
      var ordered = (tag === 'OL');
      var n = Number(node.getAttribute('start') || 1);
      items = [];
      var lis = node.children;
      for (i = 0; i < lis.length; i++) {
        var li = lis[i];
        if (li.nodeName.toUpperCase() !== 'LI') {
          out = walk(li, base).trim();
          if (out) { items.push(out); }
          continue;
        }
        marker = ordered ? (n++) + '. ' : '- ';
        body = tidy(liMd(li));
        if (!body) { continue; }
        lines = body.split('\n');
        out = marker + lines[0];
        var indent = new Array(marker.length + 1).join(' ');
        for (k = 1; k < lines.length; k++) { out += '\n' + (lines[k] ? indent + lines[k] : ''); }
        items.push(out);
      }
      return '\n\n' + items.join('\n') + '\n\n';
    }
    case 'TABLE': {
      var rows = node.querySelectorAll('tr');
      if (!rows.length) { return '\n\n'; }
      var grid = [], cols = 0, r, c;
      for (i = 0; i < rows.length; i++) {
        var cells = rows[i].children, row = [], cellMd;
        for (c = 0; c < cells.length; c++) {
          cellMd = '';
          var ccn = cells[c].childNodes;
          for (k = 0; k < ccn.length; k++) { cellMd += walk(ccn[k], base); }
          row.push(oneLine(cellMd).replace(/\|/g, '\\|'));
        }
        if (row.length) { grid.push(row); cols = Math.max(cols, row.length); }
      }
      if (!grid.length) { return '\n\n'; }
      var fill = function (row) {
        while (row.length < cols) { row.push(''); }
        return '| ' + row.join(' | ') + ' |';
      };
      out = [fill(grid[0]), fill(grid[0].map(function () { return '---'; }))];
      for (r = 1; r < grid.length; r++) { out.push(fill(grid[r])); }
      return '\n\n' + out.join('\n') + '\n\n';
    }
    case 'FIGURE': case 'FIGCAPTION': case 'DETAILS': case 'SUMMARY':
    case 'P': case 'DIV': case 'SECTION': case 'ARTICLE': case 'MAIN':
    case 'HEADER': case 'FOOTER': case 'ASIDE': case 'DL': case 'DD': case 'DT':
    case 'FIELDSET': case 'FORM': case 'ADDRESS': case 'CENTER':
      var hasBlock = false, chs = node.children;
      for (i = 0; i < chs.length; i++) {
        if (BLOCK_RE.test(chs[i].nodeName)) { hasBlock = true; break; }
      }
      out = '';
      var acn = node.childNodes;
      for (i = 0; i < acn.length; i++) {
        var c2 = acn[i];
        if (hasBlock && c2.nodeType === 3 && !/\S/.test(c2.nodeValue)) { continue; }
        out += walk(c2, base);
      }
      return '\n\n' + out.trim() + '\n\n';
    case 'B': case 'STRONG':
      return emWrap(kids(), '**');
    case 'I': case 'EM':
      return emWrap(kids(), '*');
    case 'S': case 'STRIKE': case 'DEL':
      return emWrap(kids(), '~~');
    case 'SUP': case 'SUB':
      return '<' + tag.toLowerCase() + '>' + kids() + '</' + tag.toLowerCase() + '>';
    default: {
      var inner = kids();
      if (!/\S/.test(inner) || !node.hasAttribute || !node.hasAttribute('style')) { return inner; }
      var st = node.style || {};
      var fw = String(st.fontWeight || '');
      if (fw === 'bold' || parseInt(fw, 10) >= 700) { inner = emWrap(inner, '**'); }
      if (st.fontStyle === 'italic') { inner = emWrap(inner, '*'); }
      var td = String(st.textDecoration || st.textDecorationLine || '');
      if (td.indexOf('line-through') >= 0) { inner = emWrap(inner, '~~'); }
      if (String(st.fontFamily || '').toLowerCase().indexOf('monospace') >= 0) { inner = emWrap(inner, '`'); }
      return inner;
    }
    }

    function liMd(li) {
      var acc = '', lcn = li.childNodes;
      for (var j = 0; j < lcn.length; j++) {
        var ch = lcn[j];
        var nm = ch.nodeName && ch.nodeName.toUpperCase();
        if (nm === 'UL' || nm === 'OL') { acc += '\n' + walk(ch, base).trim(); }
        else { acc += walk(ch, base); }
      }
      return acc.replace(/^\n+/, '').replace(/[ \t]+$/, '');
    }
  }

  function toMd(root, base, opts) {
    var prevSkip = skipExclude, prevTw = twitterMode;
    skipExclude = !!(opts && opts.skipExclude);
    twitterMode = !!(opts && opts.twitter);
    try { return tidy(walk(root, base || location.href)); }
    finally { skipExclude = prevSkip; twitterMode = prevTw; }
  }

  // ============ 1.5 媒体 ============================================
  // 视频的真实 MP4 只在 X 的 GraphQL 响应里；DOM 的 <video src> 是 blob。
  // document-start 起被动截获响应，按封面 media id 建索引，不额外发请求。
  var MEDIA = null;
  var GQL_MEDIA = {};
  var GQL_THREADS = {};
  var MEDIA_CAP = { installed: false, responses: 0, errors: 0, mode: '' };
  var GQL_BUDGET = { start: 0, count: 0 };
  var FX_CACHE = {};

  // 滚动评论区时 X 会连续发多页 GraphQL；限制每秒读入的响应数，避免无谓开销
  function gqlAdmit() {
    var now = Date.now();
    if (!GQL_BUDGET.start || now - GQL_BUDGET.start > 10000) {
      GQL_BUDGET.start = now;
      GQL_BUDGET.count = 0;
    }
    if (GQL_BUDGET.count >= 100) { return false; }
    GQL_BUDGET.count++;
    return true;
  }

  function resetMedia() {
    MEDIA = { items: [], byId: {}, byRemote: {}, byPoster: {} };
  }
  resetMedia();

  function normalizeMediaUrl(url) {
    if (!url) { return ''; }
    url = String(url).replace(/&amp;/g, '&');
    if (/^https?:\/\/pbs\.twimg\.com\//i.test(url)) {
      url = url.replace(/:\w+$/, '');
      url = url.replace(/([?&])name=\w+/, '$1name=orig');
    }
    return url;
  }

  function mediaKeyFromUrl(url) {
    if (!url) { return ''; }
    var m = /\/media\/([^\/?#]+)/.exec(url);
    if (m) { return m[1]; }
    m = /\/(?:amplify_video_thumb|ext_tw_video_thumb|amplify_video|ext_tw_video)\/(\d+)/.exec(url);
    if (m) { return m[1]; }
    m = /\/tweet_video_thumb\/([^\/?#]+)/.exec(url);
    if (m) { return m[1].replace(/\.\w+$/, ''); }
    m = /\/tweet_video\/([^\/?#]+)/.exec(url);
    if (m) { return m[1].replace(/\.\w+$/, ''); }
    m = /\/card_img\/([^\/?#]+)/.exec(url);
    if (m) { return 'card_' + m[1]; }
    return '';
  }

  function safeMediaKey(key) {
    return String(key || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 96) || 'media';
  }

  function xIsVideoThumb(src) {
    return /\/(amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\//.test(src || '');
  }

  function registerMedia(item) {
    if (!item || !item.remote) { return null; }
    var key = safeMediaKey(item.key || mediaKeyFromUrl(item.remote) || mediaKeyFromUrl(item.poster));
    var id = item.kind + ':' + key;
    var existing = MEDIA.byId[id];
    if (existing) {
      if (item.poster && !existing.poster) { existing.poster = normalizeMediaUrl(item.poster); }
      if (item.mp4 && !existing.mp4) { existing.mp4 = item.mp4; }
      if (item.permalink && !existing.permalink) { existing.permalink = item.permalink; }
      if (item.tweetId && !existing.tweetId) { existing.tweetId = item.tweetId; }
      if (item.poster) { MEDIA.byPoster[normalizeMediaUrl(item.poster)] = existing; }
      return existing;
    }
    item.key = key;
    item.poster = item.poster ? normalizeMediaUrl(item.poster) : '';
    item.remote = normalizeMediaUrl(item.remote);
    item.mp4 = item.mp4 || '';
    MEDIA.items.push(item);
    MEDIA.byId[id] = item;
    MEDIA.byRemote[item.remote] = item;
    if (item.poster) { MEDIA.byPoster[item.poster] = item; }
    return item;
  }

  function xVideoFromPoster(poster, post) {
    poster = normalizeMediaUrl(poster);
    var key = mediaKeyFromUrl(poster);
    if (!key) { return null; }
    var status = post.permalink || (post.id ? 'https://x.com/i/status/' + post.id : '');
    var link = status ? status + '/video/1' : poster;
    var kind = /\/tweet_video(?:_thumb)?\//.test(poster) ? 'gif' : 'video';
    return registerMedia({
      kind: kind,
      key: key,
      poster: poster,
      remote: link,
      alt: kind === 'gif' ? 'GIF 封面' : '视频封面',
      permalink: status,
      tweetId: post.id || ''
    });
  }

  function xVideoFromPlayer(player, post) {
    var ve = player.tagName === 'VIDEO' ? player : player.querySelector('video');
    var poster = '';
    if (ve) { poster = ve.getAttribute('poster') || ''; }
    if (!poster) {
      var img = player.querySelector('img[src*="pbs.twimg.com"]');
      if (img) { poster = img.getAttribute('src') || ''; }
    }
    poster = normalizeMediaUrl(poster);
    var src = ve ? (ve.getAttribute('src') || ve.getAttribute('data-src') || '') : '';
    var mp4 = /^https?:\/\/video\.twimg\.com\/.*\.mp4(\?|$)/i.test(src) ? src : '';
    if (!poster && !mp4) { return null; }
    var key = mediaKeyFromUrl(poster) || mediaKeyFromUrl(mp4);
    var status = post.permalink || (post.id ? 'https://x.com/i/status/' + post.id : '');
    var link = status ? status + '/video/1' : (mp4 || poster);
    var kind = /\/tweet_video(?:_thumb)?\//.test(poster + ' ' + mp4) ? 'gif' : 'video';
    return registerMedia({
      kind: kind,
      key: key,
      poster: poster,
      remote: mp4 || link || poster,
      mp4: mp4,
      alt: kind === 'gif' ? 'GIF 封面' : '视频封面',
      permalink: status,
      tweetId: post.id || ''
    });
  }

  function xVideoMarkdown(v) {
    var lines = [];
    if (v.poster) {
      lines.push('![' + (v.kind === 'gif' ? 'GIF 封面' : '视频封面') + '](' + v.poster + ')');
    }
    var link = v.remote || v.mp4 || v.poster;
    if (link) {
      lines.push('[' + (v.kind === 'gif' ? '▶ GIF' : '▶ 视频') + '](' + link + ')');
    }
    return lines.join('\n');
  }

  function scanMarkdownImages(md) {
    var re = /!\[([^\]]*)\]\((https:\/\/pbs\.twimg\.com\/[^)\s]+)\)/g, m;
    while ((m = re.exec(md || ''))) {
      var url = normalizeMediaUrl(m[2]);
      if (!url || /profile_images|emoji|hashflags/.test(url)) { continue; }
      if (xIsVideoThumb(url) || MEDIA.byPoster[url]) { continue; }
      if (MEDIA.byRemote[url]) { continue; }
      registerMedia({ kind: 'image', remote: url, key: mediaKeyFromUrl(url), alt: m[1] || '图片' });
    }
  }

  function variantDims(url) {
    var m = /\/vid\/avc1\/(\d+)x(\d+)\//.exec(url || '');
    return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
  }

  function pickMp4(variants) {
    var list = (variants || []).filter(function (v) {
      return v && v.url && (/video\/mp4/i.test(v.content_type || '') || /\.mp4(\?|$)/i.test(v.url));
    });
    if (!list.length) { return ''; }
    var cap = Number(CFG.media.maxShortSide) || 720;
    var scored = list.map(function (v) {
      var d = variantDims(v.url);
      return { url: v.url, bitrate: Number(v.bitrate || 0), short: d ? Math.min(d.w, d.h) : 0 };
    });
    var ok = scored.filter(function (s) { return s.short && s.short <= cap; });
    if (ok.length) {
      ok.sort(function (a, b) { return b.bitrate - a.bitrate; });
      return ok[0].url;
    }
    scored.sort(function (a, b) { return a.bitrate - b.bitrate; });
    return scored[0].url;
  }

  function addGqlVariants(key, variants, poster) {
    if (!key || !variants || !variants.length) { return; }
    var cur = GQL_MEDIA[key] || { variants: [], poster: '' };
    variants.forEach(function (v) {
      if (!v || !v.url) { return; }
      if (!cur.variants.some(function (x) { return x.url === v.url; })) { cur.variants.push(v); }
    });
    if (poster && !cur.poster) { cur.poster = normalizeMediaUrl(poster); }
    GQL_MEDIA[key] = cur;
  }

  function gqlWalk(o, depth) {
    if (!o || typeof o !== 'object' || depth > 40) { return; }
    if (Array.isArray(o)) {
      for (var i = 0; i < o.length; i++) { gqlWalk(o[i], depth + 1); }
      return;
    }
    var vi = o.video_info;
    var poster = o.media_url_https || o.media_url || o.thumbnail_url || '';
    var key = mediaKeyFromUrl(poster) ||
              (o.media_key ? String(o.media_key).replace(/^\d+_/, '') : '') ||
              (o.id_str ? String(o.id_str) : '');
    var variants = vi && Array.isArray(vi.variants) ? vi.variants :
                   (Array.isArray(o.variants) ? o.variants : null);
    if (variants && variants.length) {
      if (!key) {
        var first = variants.filter(function (v) { return v && v.url; })[0];
        key = mediaKeyFromUrl(first && first.url);
      }
      addGqlVariants(key, variants, poster);
    }
    var keys = Object.keys(o);
    for (var j = 0; j < keys.length; j++) { gqlWalk(o[keys[j]], depth + 1); }
  }

  function gqlUser(t) {
    var u = t && t.core && t.core.user_results && t.core.user_results.result;
    var c = (u && (u.core || u.legacy)) || {};
    return { name: c.name || '', handle: c.screen_name || '' };
  }

  function gqlText(t) {
    var l = (t && t.legacy) || {};
    var text = l.full_text || l.text || '';
    var media = ((l.extended_entities || l.entities || {}).media) || [];
    var mediaUrls = {};
    media.forEach(function (m) { if (m && m.url) { mediaUrls[m.url] = 1; } });

    var tokens = [];
    function token(md) {
      tokens.push(md);
      return '\u0000' + (tokens.length - 1) + '\u0000';
    }
    ((l.entities || {}).urls || []).forEach(function (u) {
      if (!u || !u.url) { return; }
      if (mediaUrls[u.url]) { text = text.split(u.url).join(''); return; }
      var expanded = u.expanded_url || u.url;
      var label = u.display_url || expanded;
      text = text.split(u.url).join(token('[' + escText(label) + '](' + expanded + ')'));
    });
    Object.keys(mediaUrls).forEach(function (u) { text = text.split(u).join(''); });
    text = escText(text);
    text = text.replace(/\u0000(\d+)\u0000/g, function (_, n) { return tokens[Number(n)] || ''; });
    return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function gqlPost(t) {
    var l = (t && t.legacy) || {};
    var u = gqlUser(t);
    var id = (t && t.rest_id) || l.id_str || '';
    var iso = '';
    if (l.created_at) {
      var d = new Date(l.created_at);
      if (!isNaN(d.getTime())) { iso = d.toISOString(); }
    }
    if (!iso) { iso = snowflakeIso(id); }
    var permalink = (id && u.handle) ? 'https://x.com/' + u.handle + '/status/' + id : '';
    var post = {
      id: id,
      handle: u.handle,
      name: u.name || u.handle,
      iso: iso,
      permalink: permalink,
      body: gqlText(t),
      imgs: [],
      videos: [],
      poll: null
    };
    var media = ((l.extended_entities || l.entities || {}).media) || [];
    media.forEach(function (m) {
      if (!m) { return; }
      var poster = normalizeMediaUrl(m.media_url_https || '');
      if (m.type === 'photo') {
        if (!poster) { return; }
        var alt = (m.ext_alt_text || '图片').replace(/[\[\]]/g, '');
        post.imgs.push('![' + alt + '](' + poster + ')');
        registerMedia({ kind: 'image', remote: poster, key: mediaKeyFromUrl(poster), alt: alt });
        return;
      }
      if (m.type !== 'video' && m.type !== 'animated_gif') { return; }
      var key = mediaKeyFromUrl(poster) || String(m.id_str || '');
      var variants = (m.video_info && m.video_info.variants) || [];
      var mp4 = pickMp4(variants);
      var kind = m.type === 'animated_gif' ? 'gif' : 'video';
      var v = registerMedia({
        kind: kind,
        key: key,
        poster: poster,
        remote: permalink ? permalink + '/video/1' : poster,
        mp4: mp4,
        alt: kind === 'gif' ? 'GIF 封面' : '视频封面',
        permalink: permalink,
        tweetId: id
      });
      if (v) { post.videos.push(v); }
      addGqlVariants(key, variants, poster);
    });
    return post;
  }

  function gqlCollectTweets(o, acc, depth) {
    if (!o || typeof o !== 'object' || depth > 60) { return; }
    if (Array.isArray(o)) {
      for (var i = 0; i < o.length; i++) { gqlCollectTweets(o[i], acc, depth + 1); }
      return;
    }
    if (o.__typename === 'Tweet' && o.rest_id && o.legacy) { acc.push(o); }
    var keys = Object.keys(o);
    for (var j = 0; j < keys.length; j++) {
      if (keys[j] === 'quoted_status_result') { continue; }
      gqlCollectTweets(o[keys[j]], acc, depth + 1);
    }
  }

  function gqlThreadIngest(data) {
    var tweets = [];
    gqlCollectTweets(data, tweets, 0);
    tweets.forEach(function (t) {
      var l = t.legacy || {};
      var id = t.rest_id || l.id_str || '';
      var root = l.conversation_id_str || l.in_reply_to_status_id_str || '';
      if (!id || !root) { return; }
      var th = GQL_THREADS[root] || { replies: [], seen: {} };
      if (!th.seen[id]) {
        th.seen[id] = 1;
        if (id !== root) { th.replies.push(t); }
      }
      GQL_THREADS[root] = th;
    });
  }

  function gqlReplies(rootId) {
    var th = GQL_THREADS[String(rootId || '')];
    if (!th || !th.replies || !th.replies.length) { return []; }
    return th.replies.map(gqlPost).filter(function (t) {
      return t && (t.body || t.imgs.length || t.videos.length || t.poll);
    });
  }

  function gqlIngest(text, url) {
    if (!text || typeof text !== 'string') { return; }
    if (!gqlAdmit()) { return; }
    if (text.length > 2000000) { text = text.slice(0, 2000000); }
    var data;
    try { data = JSON.parse(text); } catch (e) { return; }
    MEDIA_CAP.responses++;
    try { gqlWalk(data, 0); } catch (e) { MEDIA_CAP.errors++; }
    if (/TweetDetail/i.test(url || '')) {
      try { gqlThreadIngest(data); } catch (e) { MEDIA_CAP.errors++; }
    }
  }

  function gqlWanted(url) {
    return /\/i\/api\/graphql\//.test(url || '') &&
      /TweetDetail|TweetResultByRestId|SearchTimeline|UserTweets|Article|TweetResult/i.test(url || '');
  }

  function patchGqlTarget(target) {
    if (!target || target.__xmdGqlPatched) { return false; }
    var any = false;
    try {
      var origFetch = target.fetch;
      if (typeof origFetch === 'function') {
        target.fetch = function () {
          var args = arguments;
          var p = origFetch.apply(this, args);
          try {
            p.then(function (res) {
              try {
                var url = (res && res.url) ||
                  (typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url)) || '';
                if (!gqlWanted(url) || !res || !res.clone) { return; }
                res.clone().text().then(function (t) { gqlIngest(t, url); }).catch(function () { MEDIA_CAP.errors++; });
              } catch (e) { MEDIA_CAP.errors++; }
            }).catch(function () {});
          } catch (e) { MEDIA_CAP.errors++; }
          return p;
        };
        any = true;
      }
    } catch (e) { MEDIA_CAP.errors++; }
    try {
      var proto = target.XMLHttpRequest && target.XMLHttpRequest.prototype;
      if (proto && proto.open && proto.send) {
        var open = proto.open, send = proto.send;
        proto.open = function (method, url) {
          try { this.__xmdUrl = url; } catch (e) { /* ignore */ }
          return open.apply(this, arguments);
        };
        proto.send = function () {
          var self = this;
          try {
            self.addEventListener('loadend', function () {
              try {
                var url = self.__xmdUrl || self.responseURL || '';
                if (!gqlWanted(url)) { return; }
                var text = '';
                if (!self.responseType || self.responseType === 'text') { text = self.responseText || ''; }
                else if (self.responseType === 'json' && self.response) { text = JSON.stringify(self.response); }
                if (text) { gqlIngest(text, url); }
              } catch (e) { MEDIA_CAP.errors++; }
            }, { once: true });
          } catch (e) { MEDIA_CAP.errors++; }
          return send.apply(this, arguments);
        };
        any = true;
      }
    } catch (e) { MEDIA_CAP.errors++; }
    if (any) {
      try { target.__xmdGqlPatched = true; } catch (e) { /* ignore */ }
      MEDIA_CAP.installed = true;
      MEDIA_CAP.mode = 'direct';
    }
    return any;
  }

  function gqlBridgeSource(limit) {
    return '(' + function (limit) {
      if (window.__xmdGqlBridge) { return; }
      window.__xmdGqlBridge = true;
      var wanted = function (url) {
        return /\/i\/api\/graphql\//.test(url || '') &&
          /TweetDetail|TweetResultByRestId|SearchTimeline|UserTweets|Article|TweetResult/i.test(url || '');
      };
      var emit = function (url, text) {
        if (!text) { return; }
        try {
          window.postMessage({ __xmdGql: 1, url: String(url || ''), body: String(text).slice(0, limit) }, location.origin);
        } catch (e) { /* ignore */ }
      };
      var origFetch = window.fetch;
      if (typeof origFetch === 'function') {
        window.fetch = function () {
          var args = arguments;
          var p = origFetch.apply(this, args);
          try {
            p.then(function (res) {
              try {
                var url = (res && res.url) || (typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url)) || '';
                if (!wanted(url) || !res || !res.clone) { return; }
                res.clone().text().then(function (t) { emit(url, t); }).catch(function () {});
              } catch (e) { /* ignore */ }
            }).catch(function () {});
          } catch (e) { /* ignore */ }
          return p;
        };
      }
      var proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
      if (proto && proto.open && proto.send) {
        var open = proto.open, send = proto.send;
        proto.open = function (m, u) {
          try { this.__xmdUrl = u; } catch (e) { /* ignore */ }
          return open.apply(this, arguments);
        };
        proto.send = function () {
          var self = this;
          try {
            self.addEventListener('loadend', function () {
              try {
                var url = self.__xmdUrl || self.responseURL || '';
                if (!wanted(url)) { return; }
                var text = '';
                if (!self.responseType || self.responseType === 'text') { text = self.responseText || ''; }
                else if (self.responseType === 'json' && self.response) { text = JSON.stringify(self.response); }
                emit(url, text);
              } catch (e) { /* ignore */ }
            }, { once: true });
          } catch (e) { /* ignore */ }
          return send.apply(this, arguments);
        };
      }
    } + ')(' + JSON.stringify(limit) + ');';
  }

  function injectGqlBridge() {
    try {
      var parent = document.documentElement || document.head || document.body;
      if (!parent) { return false; }
      var s = document.createElement('script');
      s.textContent = gqlBridgeSource(2000000);
      parent.appendChild(s);
      if (s.parentNode) { s.parentNode.removeChild(s); }
      MEDIA_CAP.installed = true;
      MEDIA_CAP.mode = 'injected';
      return true;
    } catch (e) { MEDIA_CAP.errors++; return false; }
  }

  function installGqlCapture() {
    window.addEventListener('message', function (e) {
      if (e.source !== window || (e.origin && e.origin !== location.origin)) { return; }
      var d = e.data;
      if (d && d.__xmdGql === 1) { gqlIngest(d.body, d.url); }
    });
    var target = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
    var ok = false;
    try { ok = patchGqlTarget(target); } catch (e) { ok = false; }
    if (!ok) { ok = injectGqlBridge(); }
    if (!ok) {
      try {
        document.addEventListener('readystatechange', function () {
          if (!MEDIA_CAP.installed) { injectGqlBridge(); }
        });
      } catch (e) { /* ignore */ }
    }
  }

  function addMp4Variant(key, url) {
    if (!key || !/^https?:\/\/video\.twimg\.com\/.*\.mp4(\?|$)/i.test(url || '')) { return; }
    var cur = GQL_MEDIA[key] || { variants: [], poster: '' };
    if (!cur.variants.some(function (v) { return v.url === url; })) {
      cur.variants.push({ url: url, content_type: 'video/mp4', bitrate: 0 });
    }
    GQL_MEDIA[key] = cur;
  }

  function harvestMediaHints() {
    try {
      var entries = performance.getEntriesByType ? performance.getEntriesByType('resource') : [];
      for (var i = 0; i < entries.length; i++) {
        var u = entries[i].name || '';
        if (/\.mp4(\?|$)/i.test(u)) { addMp4Variant(mediaKeyFromUrl(u), u); }
      }
    } catch (e) { /* ignore */ }
    try {
      var scripts = document.querySelectorAll('script');
      for (var j = 0; j < scripts.length; j++) {
        var t = scripts[j].textContent || '';
        if (t.indexOf('video.twimg.com') < 0) { continue; }
        var raw = t.replace(/\\\//g, '/');
        var re = /https?:\/\/video\.twimg\.com\/[^"' <>\\]+\.mp4[^"' <>\\]*/g, m;
        while ((m = re.exec(raw))) { addMp4Variant(mediaKeyFromUrl(m[0]), m[0]); }
      }
    } catch (e) { /* ignore */ }
  }

  function resolveVideo(item) {
    if (!item) { return ''; }
    if (item.mp4) { return item.mp4; }
    var hit = GQL_MEDIA[item.key];
    if (hit) {
      var pick = pickMp4(hit.variants);
      if (pick) { item.mp4 = pick; return pick; }
    }
    return '';
  }

  function gmRequest(url, responseType) {
    return new Promise(function (resolve, reject) {
      if (typeof GM_xmlhttpRequest === 'function') {
        try {
          GM_xmlhttpRequest({
            method: 'GET',
            url: url,
            headers: { 'Accept': '*/*' },
            timeout: CFG.media.timeoutMs,
            responseType: responseType,
            onload: function (res) {
              if (res.status >= 200 && res.status < 300) { resolve(res); }
              else { reject(new Error('HTTP ' + res.status)); }
            },
            onerror: function () { reject(new Error('network')); },
            ontimeout: function () { reject(new Error('timeout')); }
          });
        } catch (e) { reject(e); }
        return;
      }
      if (typeof fetch === 'function') {
        fetch(url, { credentials: 'omit' }).then(function (r) {
          if (!r.ok) { throw new Error('HTTP ' + r.status); }
          if (responseType === 'arraybuffer') { return r.arrayBuffer(); }
          return r.text();
        }).then(function (body) {
          resolve({ status: 200, response: body, responseHeaders: '' });
        }, reject);
        return;
      }
      reject(new Error('GM_xmlhttpRequest 不可用'));
    });
  }

  function gmFetchBytes(url) {
    var attempt = 0;
    function once() {
      return gmRequest(url, 'arraybuffer').catch(function (e) {
        var msg = String((e && e.message) || '');
        if (attempt < 2 && (/HTTP 429/.test(msg) || /HTTP 5\d\d/.test(msg) || /network|timeout/i.test(msg))) {
          attempt++;
          return new Promise(function (r) { setTimeout(r, 400 * attempt); }).then(once);
        }
        throw e;
      });
    }
    return once().then(function (res) {
      var mime = '';
      var h = res.responseHeaders || '';
      var m = /content-type:\s*([^\r\n;]+)/i.exec(h);
      if (m) { mime = m[1].trim(); }
      return { bytes: new Uint8Array(res.response), mime: mime };
    });
  }

  function gmFetchText(url) {
    return gmRequest(url, 'text').then(function (res) {
      return typeof res.response === 'string' ? res.response : String(res.response || '');
    });
  }

  function sniffMime(bytes, url) {
    if (!bytes || !bytes.length) { return ''; }
    if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) { return 'image/jpeg'; }
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) { return 'image/png'; }
    if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) { return 'image/gif'; }
    if (bytes.length >= 12 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) { return 'image/webp'; }
    if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) { return 'video/mp4'; }
    if (/\.mp4(\?|$)/i.test(url || '')) { return 'video/mp4'; }
    return '';
  }

  function mediaExt(mime, url) {
    if (/jpeg|jpg/i.test(mime)) { return 'jpg'; }
    if (/png/i.test(mime)) { return 'png'; }
    if (/gif/i.test(mime)) { return 'gif'; }
    if (/webp/i.test(mime)) { return 'webp'; }
    if (/mp4/i.test(mime)) { return 'mp4'; }
    var m = /\.([a-z0-9]{2,5})(?:\?|$)/i.exec(url || '');
    return m ? m[1].toLowerCase() : 'bin';
  }

  function downloadMediaItem(item, run) {
    var url = item.url || (item.kind === 'image' ? item.remote : (item.mp4 || item.remote));
    if (!url) { return Promise.reject(new Error('无 URL')); }
    if (run && run.stop) { return Promise.reject(new Error('已取消')); }
    return gmFetchBytes(url).then(function (res) {
      if (run && run.stop) { throw new Error('已取消'); }
      var mime = res.mime || sniffMime(res.bytes, url);
      if (!mime && !/^https?:\/\/video\.twimg\.com\//.test(url)) { throw new Error('未知媒体类型'); }
      if (item.kind === 'image' && res.bytes.length > CFG.media.maxImageBytes) {
        var alt = String(item.remote || item.url || '').replace(/([?&])name=orig/, '$1name=large');
        if (alt && alt !== (item.remote || item.url) && !item.__fallback) {
          var next = Object.assign({}, item, { remote: alt, url: alt, __fallback: true });
          return downloadMediaItem(next, run);
        }
        throw new Error('图片超过上限');
      }
      if (item.kind !== 'image' && res.bytes.length > CFG.media.maxVideoBytes) { throw new Error('视频超过上限'); }
      item.bytes = res.bytes;
      item.mime = mime;
      item.ext = mediaExt(mime, url);
      item.local = 'media/' + item.key + '.' + item.ext;
      return item;
    });
  }

  function humanBytes(n) {
    if (n < 1024) { return n + ' B'; }
    if (n < 1024 * 1024) { return (n / 1024).toFixed(1) + ' KB'; }
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  function mapPool(items, limit, worker) {
    return new Promise(function (resolve) {
      if (!items.length) { resolve([]); return; }
      var results = new Array(items.length), idx = 0, done = 0;
      function next() {
        if (idx >= items.length) { return; }
        var i = idx++;
        Promise.resolve().then(function () { return worker(items[i], i); }).then(function (v) {
          results[i] = { ok: true, value: v };
        }, function (e) {
          results[i] = { ok: false, error: e };
        }).then(function () {
          done++;
          if (done === items.length) { resolve(results); } else { next(); }
        });
      }
      var n = Math.max(1, Math.min(limit || 1, items.length));
      for (var k = 0; k < n; k++) { next(); }
    });
  }

  function buildMediaPlan() {
    var plan = [], seen = {};
    MEDIA.items.forEach(function (item) {
      if (item.kind === 'image') {
        var id = 'i:' + item.remote;
        if (seen[id]) { return; }
        seen[id] = 1;
        plan.push({ kind: 'image', key: item.key, remote: item.remote, alt: item.alt || '图片', local: '' });
        return;
      }
      var id2 = 'v:' + item.key;
      if (seen[id2]) { return; }
      seen[id2] = 1;
      var mp4 = resolveVideo(item);
      plan.push({
        kind: item.kind,
        key: item.key,
        poster: item.poster,
        linkRemote: item.remote,
        mp4: mp4,
        local: '',
        posterLocal: '',
        tweetId: item.tweetId,
        item: item
      });
    });
    return plan;
  }

  function fxResolveVideo(planItem) {
    var id = planItem.tweetId;
    if (!id) { return Promise.resolve(''); }
    var cacheKey = id + ':' + (planItem.key || '');
    if (FX_CACHE[cacheKey] !== undefined) { return Promise.resolve(FX_CACHE[cacheKey]); }
    var url = 'https://api.fxtwitter.com/i/status/' + encodeURIComponent(id);
    return gmFetchText(url).then(function (text) {
      var data;
      try { data = JSON.parse(text); } catch (e) { FX_CACHE[cacheKey] = ''; return ''; }
      var media = (data && data.tweet && data.tweet.media) || {};
      var all = media.all || media.videos || [];
      var best = '';
      for (var i = 0; i < all.length; i++) {
        var m = all[i];
        var mkey = mediaKeyFromUrl(m.thumbnail_url || m.url || '');
        if (planItem.key && mkey && mkey !== planItem.key) { continue; }
        var variants = m.variants || m.formats || [];
        if (!variants.length && m.url) {
          variants = [{ url: m.url, content_type: m.format || 'video/mp4', bitrate: 0 }];
        }
        var pick = pickMp4(variants);
        if (pick) { best = pick; break; }
      }
      FX_CACHE[cacheKey] = best;
      return best;
    }).catch(function () { FX_CACHE[cacheKey] = ''; return ''; });
  }

  function rewritePlan(md, plan) {
    plan.forEach(function (p) {
      if (p.kind === 'image') {
        if (p.local) { md = md.split(p.remote).join(p.local); }
        return;
      }
      if (p.local) { md = md.split(p.linkRemote).join(p.local); }
      else if (p.mp4) { md = md.split(p.linkRemote).join(p.mp4); }
      if (p.posterLocal && p.poster) { md = md.split(p.poster).join(p.posterLocal); }
    });
    return md;
  }

  var CRC_TABLE = null;
  function crc32(bytes) {
    if (!CRC_TABLE) {
      CRC_TABLE = [];
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) {
          c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        }
        CRC_TABLE[n] = c >>> 0;
      }
    }
    var crc = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function dosDateTime(d) {
    var year = d.getFullYear();
    if (year < 1980) { year = 1980; }
    return {
      date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
      time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2)
    };
  }

  function zipStore(files) {
    var chunks = [], central = [], offset = 0;
    var dt = dosDateTime(new Date());
    files.forEach(function (f) {
      var name = new TextEncoder().encode(f.name);
      var data = f.bytes;
      var crc = crc32(data);
      var head = new Uint8Array(30 + name.length);
      var dv = new DataView(head.buffer);
      dv.setUint32(0, 0x04034b50, true);
      dv.setUint16(4, 20, true);
      dv.setUint16(6, 0x0800, true);
      dv.setUint16(8, 0, true);
      dv.setUint16(10, dt.time, true);
      dv.setUint16(12, dt.date, true);
      dv.setUint32(14, crc, true);
      dv.setUint32(18, data.length, true);
      dv.setUint32(22, data.length, true);
      dv.setUint16(26, name.length, true);
      dv.setUint16(28, 0, true);
      head.set(name, 30);
      chunks.push(head, data);

      var cen = new Uint8Array(46 + name.length);
      var cv = new DataView(cen.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, dt.time, true);
      cv.setUint16(14, dt.date, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, name.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      cen.set(name, 46);
      central.push(cen);
      offset += head.length + data.length;
    });
    var cdSize = central.reduce(function (n, c) { return n + c.length; }, 0);
    var end = new Uint8Array(22);
    var ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);
    return new Blob(chunks.concat(central, [end]), { type: 'application/zip' });
  }

  function packageWithMedia(r, t0) {
    if (!r.allowMedia || !mediaEnabled()) {
      var ms0 = Date.now() - t0;
      download(r.fileName, r.markdown);
      toast(['已保存 ' + r.fileName, '来源 ' + r.source + ' · ' + r.chars + ' 字符 · ' + ms0 + ' ms'].join('\n'));
      return Promise.resolve(r);
    }
    var run = { stop: false, reason: '' };
    activeRun = run;
    hudShow('解析媒体…');
    harvestMediaHints();
    scanMarkdownImages(r.markdown);
    var plan = buildMediaPlan();
    var seq = Promise.resolve();
    plan.forEach(function (p) {
      if (p.kind === 'image' || p.mp4 || CFG.media.videoFallback !== 'fxtwitter') { return; }
      seq = seq.then(function () {
        if (run.stop) { return; }
        return fxResolveVideo(p).then(function (mp4) { if (mp4) { p.mp4 = mp4; } });
      });
    });
    return seq.then(function () {
      var items = [], seen = {};
      plan.forEach(function (p) {
        if (p.kind === 'image') {
          if (!seen[p.remote]) { seen[p.remote] = 1; items.push({ role: 'image', plan: p, url: p.remote, kind: 'image', key: p.key }); }
          return;
        }
        if (p.mp4 && !seen[p.mp4]) {
          seen[p.mp4] = 1;
          items.push({ role: 'video', plan: p, url: p.mp4, mp4: p.mp4, kind: p.kind, key: p.key });
        }
        if (p.poster && !seen[p.poster]) {
          seen[p.poster] = 1;
          items.push({ role: 'poster', plan: p, url: p.poster, kind: 'image', key: p.key });
        }
      });
      if (!items.length) {
        download(r.fileName, r.markdown);
        toast('没有可下载的媒体，已保存 .md');
        return r;
      }
      hudUpdate('下载媒体 0/' + items.length);
      var done = 0, total = 0, failures = [];
      return mapPool(items, CFG.media.concurrency, function (it) {
        if (run.stop) { return null; }
        return downloadMediaItem(it, run).then(function (ok) {
          done++;
          total += ok.bytes.length;
          if (total > CFG.media.maxTotalBytes) { run.stop = true; }
          hudUpdate('下载媒体 ' + done + '/' + items.length + ' · ' + humanBytes(total));
          it.local = ok.local;
          it.bytes = ok.bytes;
          if (it.role === 'image' || it.role === 'video') { it.plan.local = ok.local; }
          else { it.plan.posterLocal = ok.local; }
          return ok;
        }).catch(function (e) {
          failures.push({ it: it, error: e });
          return null;
        });
      }).then(function () {
        var md = rewritePlan(r.markdown, plan);
        if (failures.length) {
          md += '\n\n## 媒体未保存\n';
          failures.forEach(function (f) {
            md += '- ' + (f.it.role === 'poster' ? '封面 ' : '') + f.it.url + ' — ' + (f.error && f.error.message ? f.error.message : '失败') + '\n';
          });
        }
        r.markdown = md;
        r.chars = md.length;
        var name = r.fileName.replace(/\.md$/i, '') + '.zip';
        var base = name.replace(/\.zip$/i, '');
        var folder = base + '/';
        // 压缩包里的 Markdown 跟压缩包同名，解压后不用再重命名
        var entries = [{ name: folder + base + '.md', bytes: new TextEncoder().encode(md) }];
        items.forEach(function (it) {
          if (it.local && it.bytes) { entries.push({ name: folder + it.local, bytes: it.bytes }); }
        });
        var zip = zipStore(entries);
        download(name, zip);
        var ms = Date.now() - t0;
        var okCount = items.filter(function (it) { return !!it.local; }).length;
        toast(['已保存 ' + name, '媒体 ' + okCount + '/' +
          items.length + ' · ' + r.chars + ' 字符 · ' + ms + ' ms'].join('\n'));
        return r;
      });
    }).catch(function (e) {
      console.error('[bird] media', e);
      download(r.fileName, r.markdown);
      toast('媒体下载失败，已保存 .md：' + (e && e.message));
      return r;
    }).finally(function () {
      hudHide();
      activeRun = null;
    });
  }

  // ============ 2. 站点适配器 =======================================
  var adapters = [];

  function adapter(o) { adapters.push(o); }

  // ---- X / Twitter（2026-12 新前端，吸收 curr.js 的做法）-------
  // 新前端几乎没有 data-testid：正文在 div[lang]，时间靠雪花 ID 解码，
  // 附带文章在 data-article-part 四部件里，评论靠自动滚动收集。
  var X_RESERVED = ['home', 'explore', 'notifications', 'messages', 'search', 'i',
    'settings', 'compose', 'login', 'signup', 'account', 'bookmarks', 'lists',
    'communities', 'article', 'intent', 'share', 'hashtag', 'tos', 'privacy'];

  function isXUrl(u) { return /(^|\.)(twitter|x)\.com$/.test(u.hostname || ''); }

  function xKind(u) {
    var path = u.pathname || '';
    if (/\/article\//.test(path)) { return 'article'; }
    if (/\/status\/\d+/.test(path)) { return 'tweet'; }
    return 'timeline';
  }

  function xIdFromPath(u) {
    var m = /\/status\/(\d+)/.exec(u.pathname || '');
    return m ? m[1] : '';
  }

  // 雪花 ID 高 41 位是毫秒时间戳（纪元 1288834974657 = 2010-11-04）
  function snowflakeIso(id) {
    if (!/^\d{10,20}$/.test(String(id || ''))) { return ''; }
    try {
      var ts = Number((BigInt(String(id)) >> 22n) + 1288834974657n);
      if (!isFinite(ts) || ts <= 0 || ts > Date.now() + 86400000) { return ''; }
      return new Date(ts).toISOString();
    } catch (e) { return ''; }
  }

  function fmtTime(iso) {
    if (!iso) { return ''; }
    var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
    return m ? m[1] + '-' + m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5] + 'Z' : iso;
  }

  function xTopArticles() {
    return Array.prototype.slice.call(document.querySelectorAll('article')).filter(function (a) {
      var p = a.parentElement;
      return !(p && p.closest('article'));                 // 嵌套引用/卡片不算独立推文
    });
  }

  function xOwn(article, sel) {
    return Array.prototype.slice.call(article.querySelectorAll(sel)).filter(function (el) {
      return el.closest('article') === article;
    });
  }

  function xIsEmoji(src) { return /emoji/i.test(src) || /\.svg(\?|$)/i.test(src); }

  function xImageUrl(img) {
    var attrs = ['src', 'data-src', 'data-image'], i, u;
    for (i = 0; i < attrs.length; i++) {
      u = img.getAttribute(attrs[i]);
      if (u && /\S/.test(u) && !/^data:/.test(u)) { break; }
      u = '';
    }
    if (!u || u.indexOf('profile_images') >= 0) { return ''; }
    return u.replace(/:\w+$/, '').replace(/name=\w+/, 'name=orig');
  }

  function xImageMd(img) {
    var url = xImageUrl(img);
    if (!url) { return ''; }
    var alt = img.getAttribute('alt') || '图片';
    return '![' + alt.replace(/[\[\]]/g, '') + '](' + url + ')';
  }

  function xParsePost(article, currentId, base) {
    var i, l, t, href, m, name = '', handle = '';
    var links = xOwn(article, 'a[href]');

    // 作者：本条 article 自己的链接，按文档顺序（昵称在前、@handle 在后）
    for (i = 0; i < links.length; i++) {
      l = links[i];
      t = (l.textContent || '').trim();
      href = l.getAttribute('href') || '';
      if (!t) { continue; }
      if (t.charAt(0) === '@') {
        if (!handle) { handle = t.slice(1); }
      } else if (!/^\d+[smhdw]$/.test(t) && t !== 'Follow' && t !== '关注' &&
                 href.charAt(0) === '/' && href.indexOf('/status/') < 0) {
        if (!name) { name = t; }
      }
      if (name && handle) { break; }
    }
    if (!handle) {
      for (i = 0; i < links.length; i++) {
        m = /^\/([A-Za-z0-9_]{1,15})\/?$/.exec(links[i].getAttribute('href') || '');
        if (m && X_RESERVED.indexOf(m[1].toLowerCase()) < 0) { handle = m[1]; break; }
      }
    }

    // 本条 ID + 相对时间（"20h"）：优先指向当前推文的链接，其次第一个带相对时间的状态链接
    var id = '', relTime = '';
    var statusLinks = xOwn(article, 'a[href*="/status/"]');
    for (i = 0; i < statusLinks.length; i++) {
      l = statusLinks[i];
      href = l.getAttribute('href') || '';
      t = (l.textContent || '').trim();
      m = /\/status\/(\d+)/.exec(href);
      if (!m) { continue; }
      if (currentId && href.indexOf('/status/' + currentId) >= 0) {
        id = currentId;
        if (/^\d+[smhdw]$/.test(t)) { relTime = t; }
        break;
      }
      if (/^\d+[smhdw]$/.test(t) && !id) { id = m[1]; relTime = t; }
    }
    if (!id && handle) {
      for (i = 0; i < statusLinks.length; i++) {
        m = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/.exec(statusLinks[i].getAttribute('href') || '');
        if (m && m[1].toLowerCase() === handle.toLowerCase()) { id = m[2]; break; }
      }
    }

    // 正文：旧前端 data-testid="tweetText"，新前端 div[lang]
    var ownMain = function (el) { return !el.closest('[data-article-part]'); };
    var contentEl = xOwn(article, '[data-testid="tweetText"]').filter(ownMain)[0] ||
                    xOwn(article, 'div[lang]').filter(ownMain)[0];
    var body = contentEl ? toMd(contentEl, base, { twitter: true }) : '';

    // 长推文用 twitterArticleReadView 渲染，没有 tweetText/div[lang]
    var longform = xLongformParts(article);
    if (longform && longform.bodyMd) {
      contentEl = longform.bodyEl;
      body = (longform.title ? '# ' + longform.title + '\n\n' : '') + longform.bodyMd;
    }

    // 时间：<time datetime> → 雪花 ID 解码 → 相对时间
    var timeEl = xOwn(article, 'time[datetime]').filter(ownMain)[0];
    var iso = timeEl ? (timeEl.getAttribute('datetime') || '') : '';
    if (!iso) { iso = snowflakeIso(id); }

    var permalink = (id && handle) ? 'https://x.com/' + handle + '/status/' + id : '';
    var postRef = { id: id, permalink: permalink };

    // 媒体：图片进 imgs；视频统一成对象，MP4 从 GraphQL 索引里补
    var imgs = [], videos = [], seenImg = {}, seenVideo = {};
    var imgEls = xOwn(article, 'img[src*="pbs.twimg.com"], img[src*="video.twimg.com"]');
    for (i = 0; i < imgEls.length; i++) {
      l = imgEls[i];
      if (contentEl && contentEl.contains(l)) { continue; }
      var src0 = xImageUrl(l);
      if (!src0 || xIsEmoji(src0)) { continue; }
      if (xIsVideoThumb(src0)) {
        var v0 = xVideoFromPoster(src0, postRef);
        if (v0 && !seenVideo[v0.key]) { seenVideo[v0.key] = 1; videos.push(v0); }
        continue;
      }
      t = xImageMd(l);
      if (t && !seenImg[src0]) {
        seenImg[src0] = 1;
        imgs.push(t);
        registerMedia({ kind: 'image', remote: src0, key: mediaKeyFromUrl(src0), alt: l.getAttribute('alt') || '图片' });
      }
    }

    var vids = xOwn(article, '[data-testid="videoPlayer"], [data-testid="videoComponent"], video');
    for (i = 0; i < vids.length; i++) {
      if (vids[i].tagName === 'VIDEO' &&
          vids[i].closest('[data-testid="videoPlayer"], [data-testid="videoComponent"]')) { continue; }
      var vv = xVideoFromPlayer(vids[i], postRef);
      if (vv && !seenVideo[vv.key]) { seenVideo[vv.key] = 1; videos.push(vv); }
    }

    // 投票
    var poll = null;
    var pollEl = xOwn(article, '[data-testid="cardPoll"]')[0];
    if (pollEl) {
      var q = pollEl.querySelector('[role="heading"]');
      var opts = pollEl.querySelectorAll('[role="button"]');
      var pl = ['📊 **' + (q ? q.textContent.trim() : '投票') + '**', ''];
      for (i = 0; i < opts.length; i++) {
        t = opts[i].textContent.trim();
        if (t) { pl.push('- [ ] ' + t); }
      }
      poll = pl.join('\n');
    }

    return {
      id: id,
      handle: handle,
      name: name || handle,
      iso: iso,
      relTime: relTime,
      permalink: permalink,
      body: body,
      imgs: imgs,
      videos: videos,
      poll: poll
    };
  }

  function xAuthorLine(t, withLink) {
    var parts = [];
    if (t.name) { parts.push('**' + escText(t.name) + '**'); }
    if (t.handle) { parts.push('(@' + t.handle + ')'); }
    var when = t.iso ? fmtTime(t.iso) : (t.relTime || '');
    if (when) { parts.push('· ' + when); }
    if (withLink && t.permalink) { parts.push('· [链接](' + t.permalink + ')'); }
    return parts.join(' ');
  }

  function xPostBody(t, out) {
    if (t.body) { out.push(''); out.push(t.body); }
    t.imgs.forEach(function (s) { out.push(''); out.push(s); });
    t.videos.forEach(function (v) {
      out.push('');
      out.push(typeof v === 'string' ? v : xVideoMarkdown(v));
    });
    if (t.poll) { out.push(''); out.push(t.poll); }
  }

  function xFindMainArticle(currentId) {
    var arts = xTopArticles(), i;
    if (currentId) {
      for (i = 0; i < arts.length; i++) {
        if (arts[i].querySelector('a[href*="/status/' + currentId + '"]')) { return arts[i]; }
      }
    }
    for (i = 0; i < arts.length; i++) {
      if (arts[i].querySelector('[data-testid="tweetText"], div[lang]')) { return arts[i]; }
    }
    return arts[0] || null;
  }

  function metaContent(sel) {
    var el = document.querySelector(sel);
    return el ? (el.getAttribute('content') || '').trim() : '';
  }

  function xByline(el, exclude) {
    if (!el) { return null; }
    var name = '', handle = '', date = '', i, l, t;
    // 排除正文：文章正文里的 @mention 会被误当成作者
    var links = Array.prototype.slice.call(el.querySelectorAll('a')).filter(function (a) {
      return !exclude || !exclude.contains(a);
    });
    for (i = 0; i < links.length; i++) {
      l = links[i];
      t = (l.textContent || '').trim();
      if (!t) { continue; }
      if (t.charAt(0) === '@') { if (!handle) { handle = t.slice(1); } }
      else if (t !== 'Follow' && t !== '关注' && !/^\d+[smhdw]$/.test(t) && !/min read|分钟/i.test(t)) {
        if (!name) { name = t; }
      }
    }
    if (!handle) {
      for (i = 0; i < links.length; i++) {
        var m = /^\/([A-Za-z0-9_]{1,15})\/?$/.exec(links[i].getAttribute('href') || '');
        if (m && X_RESERVED.indexOf(m[1].toLowerCase()) < 0) { handle = m[1]; break; }
      }
    }
    var timeEl = Array.prototype.slice.call(el.querySelectorAll('time[datetime]')).filter(function (x) {
      return !exclude || !exclude.contains(x);
    })[0];
    if (timeEl) { date = fmtTime(timeEl.getAttribute('datetime')); }
    if (!name && !handle && !date) { return null; }
    return { name: name, handle: handle, date: date };
  }

  function xLongformParts(root) {
    var titleEl = root.querySelector('[data-testid="twitter-article-title"]');
    var bodyEl = root.querySelector('[data-testid="twitterArticleRichTextView"]') ||
                 root.querySelector('[data-testid="longformRichTextComponent"]');
    if (!titleEl && !bodyEl) { return null; }
    return {
      title: titleEl ? oneLine(titleEl.textContent) : '',
      bodyEl: bodyEl,
      bodyMd: bodyEl ? toMd(bodyEl, location.href, { twitter: true }) : ''
    };
  }

  // X 附带文章（data-article-part 四部件）与 X Article 页共用
  function xArticleParts(root) {
    var titleEl = root.querySelector('[data-article-part="title"]');
    var bodyEl = root.querySelector('[data-article-part="body"]');
    var bylineEl = root.querySelector('[data-article-part="byline"]');
    var coverEl = root.querySelector('[data-article-part="cover"]');
    if (!titleEl && !bodyEl) { return null; }

    var title = (titleEl ? oneLine(titleEl.textContent) : '') ||
                metaContent('meta[property="og:title"]') ||
                (document.title || '').split(/[|｜]/)[0].trim();
    var byline = xByline(bylineEl);

    var cover = '';
    var coverImg = coverEl && coverEl.querySelector('img');
    if (coverImg) { cover = xImageMd(coverImg); }
    if (!cover) {
      var ogImg = metaContent('meta[property="og:image"]');
      if (ogImg && ogImg.indexOf('pbs.twimg.com') >= 0) {
        cover = '![封面图](' + ogImg.replace(/name=\w+/, 'name=orig') + ')';
      }
    }

    var bodyMd = bodyEl ? toMd(bodyEl, location.href, { twitter: true }) : '';

    var link = '';
    var alinks = Array.prototype.slice.call(root.querySelectorAll('a[href*="/article/"]'));
    for (var i = 0; i < alinks.length; i++) {
      if (!/\/media\//.test(alinks[i].href)) { link = alinks[i].href; break; }
    }
    if (!link && alinks.length) { link = alinks[0].href.replace(/\/media\/.*$/, ''); }
    if (!link || link.indexOf('/article/') < 0) { link = ''; }

    return { title: title, byline: byline, cover: cover, bodyMd: bodyMd, link: link };
  }

  function xFileName(main) {
    var who = main.handle || main.name || 'x';
    var snippet = (main.body || '').replace(/\s+/g, ' ')
      .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (snippet.length > 24) { snippet = snippet.slice(0, 24).trim(); }
    return today() + ' ' + safeName(who) + (snippet ? ' ' + snippet : '') + '.md';
  }

  function xBuildThread(u, main, rest, inline, meta) {
    var title = main.handle ? '@' + main.handle + ' 的推文'
                            : ((document.title || '').trim() || 'X 推文');
    var out = [];
    var head = xAuthorLine(main, false);
    if (head) { out.push(head); }
    xPostBody(main, out);

    if (inline) {
      out.push('');
      out.push('---');
      out.push('');
      out.push('## 附带文章：' + inline.title);
      if (inline.byline) {
        var b = inline.byline;
        var line = [b.name, b.handle ? '(@' + b.handle + ')' : '', b.date].filter(Boolean).join(' ');
        if (line) { out.push(''); out.push('*' + line + '*'); }
      }
      if (inline.cover) { out.push(''); out.push(inline.cover); }
      if (inline.bodyMd) { out.push(''); out.push(inline.bodyMd); }
      if (inline.link) { out.push(''); out.push('> 原文链接：' + inline.link); }
    }

    if (rest && rest.length) {
      out.push('');
      out.push('---');
      out.push('');
      out.push('## 评论区（' + rest.length + ' 条）');
      rest.forEach(function (t, i) {
        out.push('');
        out.push('### ' + (i + 1) + '. ' + xAuthorLine(t, true));
        xPostBody(t, out);
      });
    }

    return {
      source: 'adapter:twitter',
      title: title,
      markdown: tidy(out.join('\n')) + '\n',
      fileName: xFileName(main),
      allowMedia: true,
      stats: { replies: rest ? rest.length : 0, article: inline ? 1 : 0 }
    };
  }

  // 文章页：旧前端是 data-article-part 四部件，新前端只有 twitterArticleReadView
  function xArticlePartsOfPage() {
    var parts = xArticleParts(document);
    if (parts) { return parts; }
    var lf = xLongformParts(document);
    if (!lf) { return null; }
    var root = document.querySelector('[data-testid="twitterArticleReadView"]') || document.body;
    // 标题区上方的媒体图是封面；正文图由 toMd 处理
    var cover = '';
    var imgs = root.querySelectorAll('img[src*="pbs.twimg.com/"]');
    for (var i = 0; i < imgs.length; i++) {
      if (lf.bodyEl && lf.bodyEl.contains(imgs[i])) { continue; }
      if (!xImageUrl(imgs[i])) { continue; }
      cover = xImageMd(imgs[i]);
      break;
    }
    return {
      title: lf.title || pageTitle(),
      byline: xByline(root, lf.bodyEl),
      cover: cover,
      bodyMd: lf.bodyMd,
      link: ''
    };
  }

  function xArticlePage(u) {
    var parts = xArticlePartsOfPage();
    if (!parts) { return null; }
    var out = [];
    if (parts.byline) {
      var b = parts.byline;
      var line = [b.name, b.handle ? '(@' + b.handle + ')' : '', b.date].filter(Boolean).join(' ');
      if (line) { out.push('*' + line + '*'); out.push(''); }
    }
    if (parts.cover) { out.push(parts.cover); out.push(''); }
    if (parts.bodyMd) { out.push(parts.bodyMd); }
    if (parts.link) { out.push(''); out.push('> 原文链接：' + parts.link); }
    return {
      source: 'adapter:twitter',
      title: parts.title,
      markdown: out.join('\n') + '\n',
      fileName: today() + ' ' + safeName((parts.byline && (parts.byline.handle || parts.byline.name)) || 'x') +
                ' ' + safeName(parts.title) + '.md',
      allowMedia: true
    };
  }

  function xTimeline(u) {
    var posts = xTopArticles().map(function (a) { return xParsePost(a, '', u.href); })
      .filter(function (t) { return t.body || t.imgs.length || t.videos.length || t.poll; });
    if (!posts.length) { return null; }
    var out = [];
    posts.forEach(function (t, i) {
      if (i) { out.push(''); out.push('---'); }
      out.push('');
      out.push('### ' + (i + 1) + '. ' + xAuthorLine(t, true));
      xPostBody(t, out);
    });
    return {
      source: 'adapter:twitter',
      title: pageTitle(),
      markdown: out.join('\n') + '\n',
      stats: { posts: posts.length }
    };
  }

  function extractTwitter(u) {
    var kind = xKind(u);
    if (kind === 'article') { return xArticlePage(u); }
    if (kind === 'timeline') { return xTimeline(u); }

    var currentId = xIdFromPath(u);
    var mainEl = xFindMainArticle(currentId);
    if (!mainEl) { return null; }
    var main = xParsePost(mainEl, currentId, u.href);
    var inline = xArticleParts(mainEl);
    var rest = gqlReplies(currentId);
    if (!rest.length) {
      rest = xTopArticles().filter(function (a) { return a !== mainEl; })
        .map(function (a) { return xParsePost(a, currentId, u.href); })
        .filter(function (t) { return t.body || t.imgs.length || t.videos.length || t.poll; });
    }
    return xBuildThread(u, main, rest, inline, {});
  }

  // 滚动抓评论区（异步）：X 虚拟滚动，只抓当前渲染到的回复抓不全
  var activeRun = null;

  function sleepAbortable(ms, run) {
    var end = Date.now() + ms;
    return new Promise(function (resolve) {
      (function tick() {
        if (run.stop) { resolve(); return; }
        var left = end - Date.now();
        if (left <= 0) { resolve(); return; }
        setTimeout(tick, Math.min(100, left));
      })();
    });
  }

  function scrollTopOf() {
    var el = document.scrollingElement || document.documentElement;
    return el ? el.scrollTop : 0;
  }

  function atPageBottom() {
    var el = document.scrollingElement || document.documentElement;
    if (!el) { return true; }
    return el.scrollTop + window.innerHeight >= el.scrollHeight - 4;
  }

  async function xExtractThreadFull(u) {
    resetMedia();
    var currentId = xIdFromPath(u);
    var run = { stop: false, reason: '' };
    activeRun = run;

    var mainEl = null, main = null, inline = null;
    var seen = {}, comments = [];
    var attempts = 0, positions = {};

    // 抓当前已渲染的评论，返回这一轮是否新增
    function collect() {
      var before = comments.length;
      var arts = xTopArticles();
      for (var i = 0; i < arts.length; i++) {
        if (arts[i] === mainEl) { continue; }
        var t = xParsePost(arts[i], currentId, u.href);
        if (t.id && t.id === currentId) { continue; }
        if (!t.body && !t.imgs.length && !t.videos.length && !t.poll) { continue; }
        var key = t.id || (t.handle + ':' + t.body.slice(0, 40));
        if (seen[key]) { continue; }
        if (main && main.id && key === main.id) { continue; }
        seen[key] = 1;
        comments.push(t);
      }
      return comments.length > before;
    }

    hudShow('抓取评论区 · 已捕获 0 条 · ESC 结束');
    try {
      mainEl = xFindMainArticle(currentId);
      if (mainEl) {
        main = xParsePost(mainEl, currentId, u.href);
        inline = xArticleParts(mainEl);
      }
      var cached = main ? gqlReplies(currentId) : [];
      if (cached.length) {
        hudUpdate('读取评论区 · ' + cached.length + ' 条');
        return xBuildThread(u, main, cached, inline, { fromGraphQL: true });
      }
      while (!run.stop) {
        if (!mainEl) {
          mainEl = xFindMainArticle(currentId);
          if (mainEl) {
            main = xParsePost(mainEl, currentId, u.href);
            inline = xArticleParts(mainEl);           // 滚动后主推文可能被虚拟化卸载，先取
          }
        }
        var gained = collect();
        hudUpdate('抓取评论区 · 已捕获 ' + comments.length + ' 条 · ESC 结束');

        // 到底就收工：虚拟列表在底部会把 scrollTop 夹回去，继续滚只是空转。至少滚一次，给 X 一帧渲染时间
        var y = Math.round(scrollTopOf());
        var stalled = !gained && (atPageBottom() || positions[y]);
        if (stalled && attempts > 0) { run.reason = 'bottom'; break; }

        if (attempts >= CFG.xScroll.maxAttempts) { break; }
        attempts++;
        positions[y] = 1;
        try { window.scrollBy(0, window.innerHeight * 0.8); } catch (e) { /* ignore */ }
        await sleepAbortable(CFG.xScroll.minDelay +
          Math.random() * (CFG.xScroll.maxDelay - CFG.xScroll.minDelay), run);
      }
      if (!run.stop) { collect(); }                   // 最后一屏新渲染的评论
    } finally {
      hudHide();
      activeRun = null;
    }

    if (run.reason === 'cancel') { return null; }
    if (!mainEl) { return null; }
    return xBuildThread(u, main, comments, inline, { stoppedEarly: run.reason === 'finish' });
  }

  adapter({
    name: 'twitter',
    test: function (u) { return isXUrl(u); },
    extract: extractTwitter
  });

  // ============ 3. 通用容器识别 =====================================
  var JUNK_SEL = 'nav,aside,footer,form,button,script,style,noscript,template,iframe,svg,input,select,textarea,[aria-hidden="true"],[hidden],[data-md-ui]';

  // 评论区/推荐位：靠名字识别，命中的容器不参与打分也不进正文
  // 需要保留某站评论时，把该站加进 adapters 或用 __md.pick()
  var EXCLUDE_SEL = [
    '[data-md-ui]',
    '[class*="comment"]', '[class*="Comment"]', '[id*="comment"]', '[id*="Comment"]',
    '[class*="reply"]', '[id*="reply"]',
    '[class*="related"]', '[class*="Related"]',
    '[class*="recommend"]', '[class*="Recommend"]',
    '[class*="sidebar"]'
  ].join(',');

  var skipExclude = false;
  var twitterMode = false;

  function excluded(el) {
    return skipExclude && el.matches && el.matches(EXCLUDE_SEL);
  }

  function textOf(el) {
    return (el.innerText !== undefined ? el.innerText : el.textContent) || '';
  }

  function linkDensity(el) {
    var t = textOf(el).length;
    if (!t) { return 1; }
    var len = 0;
    var as = el.querySelectorAll('a');
    for (var i = 0; i < as.length; i++) { len += textOf(as[i]).length; }
    return Math.min(1, len / t);
  }

  function scoreSubtree(el) {
    var paras = el.querySelectorAll('p,pre,blockquote,td,dd,figcaption');
    var s = 0, i, t;
    for (i = 0; i < paras.length; i++) {
      t = textOf(paras[i]).trim();
      if (t.length < 25) { continue; }
      s += t.length * (1 - linkDensity(paras[i]));
    }
    if (s === 0) {
      // 没有 <p> 的站点（br 排版的老论坛等）
      s = textOf(el).trim().length * 0.4 * (1 - linkDensity(el));
    }
    return s;
  }

  function isCandidate(el) {
    if (el.matches(JUNK_SEL)) { return false; }
    if (el.matches(EXCLUDE_SEL)) { return false; }
    return textOf(el).trim().length >= CFG.minTextChars;
  }

  function bestContainer(root) {
    var cur = root;
    for (var guard = 0; guard < 50; guard++) {
      var kids = Array.prototype.filter.call(cur.children, isCandidate);
      if (!kids.length) { break; }
      var total = 0, best = null, bestS = 0;
      for (var i = 0; i < kids.length; i++) {
        var s = scoreSubtree(kids[i]);
        total += s;
        if (s > bestS) { bestS = s; best = kids[i]; }
      }
      if (!best || bestS < total * 0.55) { break; }
      // 只有最优子元素几乎包含父级全部文本时才继续下钻，避免把文章切成一段
      if (textOf(best).length < textOf(cur).length * 0.8) { break; }
      if (textOf(best).trim().length < CFG.minTextChars * 2) { break; }
      cur = best;
    }
    return cur;
  }

  function pageTitle() {
    // 顺序吸收 curr.js：data-article-part=title → og:title → h1 → document.title（去掉 | 后的站名）
    var at = document.querySelector('[data-article-part="title"]');
    if (at) {
      var att = oneLine(textOf(at));
      if (att) { return att; }
    }
    var og = document.querySelector('meta[property="og:title"]');
    var ogc = og ? (og.getAttribute('content') || '').trim() : '';
    if (ogc) { return ogc; }
    var h1 = document.querySelector('h1');
    if (h1) {
      var t = oneLine(textOf(h1));
      if (t.length > 1) { return t; }
    }
    var dt = (document.title || '').trim();
    return dt.split(/[|｜]/)[0].trim() || dt;
  }

  function extractHeuristic() {
    var root = bestContainer(document.body);
    if (!root || textOf(root).trim().length < CFG.minTextChars) { return null; }
    var md = toMd(root, location.href, { skipExclude: true });
    if (!md) { return null; }
    return {
      source: 'heuristic',
      title: pageTitle(),
      markdown: md + '\n',
      stats: { container: describe(root), nodes: countNodes(root) }
    };
  }

  function describe(el) {
    var s = el.nodeName.toLowerCase();
    if (el.id) { s += '#' + el.id; }
    if (typeof el.className === 'string' && el.className.trim()) {
      s += '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.');
    }
    return s;
  }

  function countNodes(el) {
    var n = 0, stack = [el];
    while (stack.length) {
      var cur = stack.pop();
      n++;
      var ch = cur.children;
      for (var i = 0; i < ch.length; i++) { stack.push(ch[i]); }
    }
    return n;
  }

  // ============ 4. 站点选择器覆盖 ===================================
  function selKey(host) { return 'md.selector.' + host; }

  function readStore(k) {
    try {
      if (typeof GM_getValue === 'function') { return GM_getValue(k, '') || ''; }
      return localStorage.getItem(k) || '';
    } catch (e) { return ''; }
  }

  function writeStore(k, v) {
    try {
      if (typeof GM_setValue === 'function') { GM_setValue(k, v || ''); return; }
      if (v) { localStorage.setItem(k, v); } else { localStorage.removeItem(k); }
    } catch (e) { /* ignore */ }
  }

  function getOverride(host) { return readStore(selKey(host)); }

  function setOverride(host, sel) { writeStore(selKey(host), sel); }

  function extractWithOverride() {
    var sel = getOverride(location.hostname);
    if (!sel) { return null; }
    var el;
    try { el = document.querySelector(sel); } catch (e) { return null; }
    if (!el) { return null; }
    return {
      source: 'selector:' + sel,
      title: pageTitle(),
      markdown: toMd(el, location.href) + '\n',
      stats: { container: describe(el) }
    };
  }

  // ============ 5. 入口 ============================================
  function extractCurrent() {
    resetMedia();
    var u = location;
    var r = null, i;
    for (i = 0; i < adapters.length; i++) {
      if (!adapters[i].test(u)) { continue; }
      try { r = adapters[i].extract(u); } catch (e) { r = null; }
      if (r) { return finish(r); }
    }
    r = extractWithOverride();
    if (r) { return finish(r); }
    r = extractHeuristic();
    return r ? finish(r) : null;
  }

  function finish(r) {
    var title = (r.title || 'untitled').replace(/\s+/g, ' ').trim();
    var head = '# ' + title + '\n\n<' + location.href + '>\n\n---\n\n';
    var body = r.markdown || '';
    // 正文首行就是同名 H1 时去掉，避免标题出现两次
    var nl = body.indexOf('\n');
    var first = nl < 0 ? body : body.slice(0, nl);
    if (first === '# ' + title) {
      body = body.slice(first.length).replace(/^\n+/, '');
    }
    r.fileName = r.fileName || (today() + ' ' + safeName(title) + '.md');
    r.markdown = head + body;
    if (r.markdown.length > CFG.maxMdChars) {
      r.markdown = r.markdown.slice(0, CFG.maxMdChars) + '\n\n…（已截断，超过 ' + CFG.maxMdChars + ' 字符）\n';
      r.truncated = true;
    }
    r.chars = r.markdown.length;
    return r;
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function today() {
    var d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function safeName(s) {
    s = String(s || '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/, '');
    if (!s) { s = 'untitled'; }
    return s.length > 120 ? s.slice(0, 120).trim() : s;
  }

  // ============ 6. 输出 ============================================
  function download(name, content) {
    var isBlob = typeof Blob !== 'undefined' && content instanceof Blob;
    var blob = isBlob ? content : new Blob([content], {
      type: /\.zip$/i.test(name) ? 'application/zip' : 'text/markdown;charset=utf-8'
    });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () {
      if (URL && URL.revokeObjectURL) { URL.revokeObjectURL(url); }
    }, 5000);
  }

  function copy(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast('已复制 ' + text.length + ' 字符'); },
        function () { toast('复制失败（剪贴板权限）'); });
      return;
    }
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('已复制 ' + text.length + ' 字符'); }
    catch (e) { toast('复制失败'); }
    document.body.removeChild(ta);
  }

  // ============ 7. 交互 ============================================
  // X 页面右下角的常驻浮窗：媒体开关 + 保存/复制。保存进度复用同一块状态行。
  var PANEL = { root: null, pill: null, status: null, cancel: null, toggle: null, state: null, drag: null, pointerId: null, retry: null };

  function panelIdleText() {
    if (!mediaEnabled()) { return '媒体已关闭 · 仅远程链接'; }
    if (isXUrl(location) && xKind(location) === 'timeline') { return '媒体开 · 仅单条推文出 ZIP'; }
    return '媒体已开启 · 保存为 ZIP';
  }

  function panelButton(text, primary) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.style.cssText = 'pointer-events:auto;cursor:pointer;border:0;border-radius:9999px;' +
      'padding:5px 10px;font:600 12px system-ui,sans-serif;' +
      (primary ? 'background:#1d9bf0;color:#fff;' : 'background:#2f3336;color:#e7e9ea;');
    return b;
  }

  function installPanel() {
    var host = document.body;
    if (PANEL.root) {
      if (!host) { return; }
      if (!PANEL.root.isConnected) { host.appendChild(PANEL.root); }
      if (PANEL.pill && !PANEL.pill.isConnected) { host.appendChild(PANEL.pill); }
      return;
    }
    if (!host) {
      if (PANEL.retry) { return; }
      var tries = 0;
      PANEL.retry = setInterval(function () {
        tries++;
        if (document.body) {
          clearInterval(PANEL.retry);
          PANEL.retry = null;
          installPanel();
        } else if (tries > 200) {
          clearInterval(PANEL.retry);
          PANEL.retry = null;
        }
      }, 50);
      return;
    }
    var root = document.createElement('div');
    root.setAttribute('data-md-panel', '');
    root.setAttribute('data-md-ui', 'panel');
    root.style.cssText = 'position:fixed;right:16px;bottom:76px;z-index:2147483647;' +
      'width:200px;max-width:calc(100vw - 32px);padding:10px;border-radius:12px;' +
      'background:rgba(15,20,25,.96);color:#e7e9ea;' +
      'font:12px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;' +
      'box-shadow:0 4px 20px rgba(0,0,0,.45);border:1px solid rgba(255,255,255,.12);' +
      'display:flex;flex-direction:column;gap:8px;';

    var head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;' +
      'gap:8px;cursor:grab;user-select:none;';
    var title = document.createElement('span');
    title.textContent = 'Markdown';
    title.style.cssText = 'font-weight:700;font-size:12px;letter-spacing:.02em;';
    var minBtn = panelButton('–', false);
    minBtn.title = '收起';
    minBtn.style.padding = '2px 8px';
    head.appendChild(title);
    head.appendChild(minBtn);

    var row = document.createElement('label');
    row.style.cssText = 'display:flex;align-items:center;gap:6px;cursor:pointer;user-select:none;';
    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.setAttribute('data-md-media', '');
    cb.checked = mediaEnabled();
    cb.style.cssText = 'accent-color:#1d9bf0;width:14px;height:14px;margin:0;cursor:pointer;';
    var label = document.createElement('span');
    label.textContent = '下载媒体';
    var state = document.createElement('span');
    state.setAttribute('data-md-state', '');
    state.style.cssText = 'margin-left:auto;color:#8b98a5;font-size:11px;';
    row.appendChild(cb);
    row.appendChild(label);
    row.appendChild(state);

    var actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:6px;';
    var saveBtn = panelButton('保存', true);
    var copyBtn = panelButton('复制', false);
    var cancelBtn = panelButton('取消', false);
    cancelBtn.setAttribute('data-md-cancel', '');
    cancelBtn.style.display = 'none';
    cancelBtn.style.background = '#f4212e';
    cancelBtn.addEventListener('click', function () {
      if (activeRun) { activeRun.stop = true; activeRun.reason = 'cancel'; }
    });
    actions.appendChild(saveBtn);
    actions.appendChild(copyBtn);
    actions.appendChild(cancelBtn);

    var status = document.createElement('div');
    status.setAttribute('data-md-status', '');
    status.style.cssText = 'color:#8b98a5;font-size:11px;line-height:1.4;';
    status.textContent = panelIdleText();
    var hint = document.createElement('div');
    hint.style.cssText = 'color:#536471;font-size:10px;line-height:1.3;';
    hint.textContent = 'Alt+W 保存 · Alt+Shift+W 复制';

    root.appendChild(head);
    root.appendChild(row);
    root.appendChild(actions);
    root.appendChild(status);
    root.appendChild(hint);
    host.appendChild(root);

    var pill = document.createElement('button');
    pill.type = 'button';
    pill.setAttribute('data-md-pill', '');
    pill.setAttribute('data-md-ui', 'pill');
    pill.textContent = 'MD';
    pill.title = '展开 Markdown';
    pill.style.cssText = 'position:fixed;right:16px;bottom:76px;z-index:2147483647;' +
      'display:none;pointer-events:auto;cursor:pointer;border:1px solid rgba(255,255,255,.12);' +
      'border-radius:9999px;padding:7px 11px;background:rgba(15,20,25,.96);color:#e7e9ea;' +
      'font:700 11px system-ui,sans-serif;box-shadow:0 4px 20px rgba(0,0,0,.45);';
    host.appendChild(pill);

    PANEL.root = root; PANEL.pill = pill; PANEL.status = status; PANEL.cancel = cancelBtn;
    PANEL.toggle = cb; PANEL.state = state;

    cb.addEventListener('change', function () { setMediaEnabled(cb.checked); });
    minBtn.addEventListener('click', function () {
      root.style.display = 'none';
      pill.style.display = 'block';
    });
    pill.addEventListener('click', function () {
      pill.style.display = 'none';
      root.style.display = 'flex';
    });
    saveBtn.addEventListener('click', function () { run('save'); });
    copyBtn.addEventListener('click', function () { run('copy'); });

    // 拖动标题栏，避免挡住 X 右下角的消息入口
    head.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 || (e.target && e.target.closest && e.target.closest('button'))) { return; }
      var rect = root.getBoundingClientRect();
      PANEL.drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
      root.style.left = rect.left + 'px';
      root.style.top = rect.top + 'px';
      root.style.right = 'auto';
      root.style.bottom = 'auto';
      try { head.setPointerCapture(e.pointerId); PANEL.pointerId = e.pointerId; } catch (err) { /* ignore */ }
      e.preventDefault();
    });
    head.addEventListener('pointermove', function (e) {
      if (!PANEL.drag) { return; }
      var w = root.offsetWidth || 200, h = root.offsetHeight || 120;
      var x = Math.max(4, Math.min(window.innerWidth - w - 4, e.clientX - PANEL.drag.dx));
      var y = Math.max(4, Math.min(window.innerHeight - h - 4, e.clientY - PANEL.drag.dy));
      root.style.left = x + 'px';
      root.style.top = y + 'px';
    });
    head.addEventListener('pointerup', function () {
      PANEL.drag = null;
      try { if (PANEL.pointerId !== null) { head.releasePointerCapture(PANEL.pointerId); } } catch (e) { /* ignore */ }
      PANEL.pointerId = null;
    });
    head.addEventListener('pointercancel', function () {
      PANEL.drag = null;
      PANEL.pointerId = null;
    });

    syncPanel();
  }

  function syncPanel() {
    if (!PANEL.root) { return; }
    if (PANEL.toggle) { PANEL.toggle.checked = mediaEnabled(); }
    if (PANEL.state) { PANEL.state.textContent = mediaEnabled() ? '开' : '关'; }
    if (!activeRun && PANEL.status) { PANEL.status.textContent = panelIdleText(); }
  }

  function setMediaEnabled(on) {
    CFG.media.enabled = !!on;
    try { if (typeof GM_setValue === 'function') { GM_setValue(MEDIA_PREF_KEY, !!on); } } catch (e) { /* ignore */ }
    syncPanel();
    toast(on ? '媒体下载已开启：Alt+W 保存为 ZIP' : '媒体下载已关闭：Alt+W 只保存 Markdown');
  }

  function panelStatus(text, showCancel) {
    if (!PANEL.status) { return; }
    PANEL.status.textContent = text || panelIdleText();
    if (PANEL.cancel) { PANEL.cancel.style.display = showCancel ? 'inline-block' : 'none'; }
  }

  function hudShow(text) {
    installPanel();
    panelStatus(text, true);
  }

  function hudUpdate(text) { if (PANEL.status) { PANEL.status.textContent = text; } }

  function hudHide() {
    if (PANEL.status) { PANEL.status.textContent = panelIdleText(); }
    if (PANEL.cancel) { PANEL.cancel.style.display = 'none'; }
  }

  var toastEl = null;

  function toast(msg, ms) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.setAttribute('data-md-ui', 'toast');
      toastEl.style.cssText = [
        'position:fixed', 'left:50%', 'bottom:16px', 'transform:translateX(-50%)',
        'z-index:2147483647', 'max-width:min(560px,80vw)', 'padding:10px 14px',
        'border-radius:8px', 'background:rgba(20,20,20,.92)', 'color:#fff',
        'font:13px/1.5 system-ui,sans-serif', 'box-shadow:0 4px 18px rgba(0,0,0,.3)',
        'white-space:pre-wrap', 'pointer-events:none', 'transition:opacity .2s'
      ].join(';');
      document.documentElement.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.style.opacity = '1';
    clearTimeout(toastEl._t);
    toastEl._t = setTimeout(function () { toastEl.style.opacity = '0'; }, ms || CFG.toastMs);
  }

  function run(mode) {
    var t0 = Date.now();

    // X 推文详情页保存：自动滚动抓评论区（Alt+Shift+W 复制不滚动，只取当前已渲染）
    if (mode !== 'copy' && isXUrl(location) && xKind(location) === 'tweet') {
      if (activeRun) { toast('正在抓取评论区，按 ESC 结束'); return Promise.resolve(null); }
      return xExtractThreadFull(location).then(function (raw) {
        if (!raw) { toast('已取消抓取'); return null; }
        var r;
        try { r = finish(raw); }
        catch (e) { toast('提取失败：' + (e && e.message)); console.error('[bird]', e); return null; }
        return deliver(r, mode, t0);
      }).catch(function (e) {
        console.error('[bird]', e);
        toast('抓取失败：' + (e && e.message));
        return null;
      });
    }

    var r = null;
    try { r = extractCurrent(); }
    catch (e) { toast('提取失败：' + (e && e.message)); console.error('[bird]', e); return Promise.resolve(null); }
    if (!r) { toast('没识别到正文（可试 __md.pick() 手动指定容器）'); return Promise.resolve(null); }
    return Promise.resolve(deliver(r, mode, t0));
  }

  function deliver(r, mode, t0) {
    if (mode === 'copy') {
      copy(r.markdown);
      toast(['已复制', '来源 ' + r.source + ' · ' + r.chars + ' 字符 · ' + (Date.now() - t0) + ' ms'].join('\n'));
      return Promise.resolve(r);
    }
    if (!mediaEnabled()) {
      var ms = Date.now() - t0;
      download(r.fileName, r.markdown);
      toast(['已保存 ' + r.fileName, '来源 ' + r.source + ' · ' + r.chars + ' 字符 · ' + ms + ' ms'].join('\n'));
      return Promise.resolve(r);
    }
    return packageWithMedia(r, t0);
  }

  function cssPath(el) {
    var esc = window.CSS && CSS.escape ? CSS.escape : function (x) { return String(x).replace(/([^\w-])/g, '\\$1'); };
    var parts = [];
    while (el && el.nodeType === 1 && el !== document.body) {
      if (el.id) { parts.unshift('#' + esc(el.id)); break; }
      var part = el.tagName.toLowerCase();
      var cls = typeof el.className === 'string'
        ? el.className.trim().split(/\s+/).filter(function (c) { return /^[A-Za-z][\w-]*$/.test(c); }).slice(0, 2)
        : [];
      if (cls.length) { part += '.' + cls.map(esc).join('.'); }
      if (el.parentElement) {
        part += ':nth-child(' + (Array.prototype.indexOf.call(el.parentElement.children, el) + 1) + ')';
      }
      parts.unshift(part);
      el = el.parentElement;
    }
    return parts.join(' > ');
  }

  function pick() {
    var hl = null, prevOutline = '';
    function onMove(e) {
      var el = document.elementFromPoint(e.clientX, e.clientY);
      if (!el || el === hl) { return; }
      if (hl) { hl.style.outline = prevOutline; }
      hl = el;
      prevOutline = el.style.outline;
      el.style.outline = '2px solid #ff5722';
    }
    function onClick(e) {
      e.preventDefault(); e.stopPropagation();
      if (!hl) { return; }
      var sel = cssPath(hl);
      hl.style.outline = prevOutline;
      cleanup();
      setOverride(location.hostname, sel);
      toast('已记住本站容器：' + sel);
      run();
    }
    function onKey(e) {
      if (e.key !== 'Escape') { return; }
      if (hl) { hl.style.outline = prevOutline; }
      cleanup();
      toast('已取消');
    }
    function cleanup() {
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
    }
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    toast('点选正文容器：单击确认，Esc 取消');
  }

  function debug() {
    var r = null;
    try { r = extractCurrent(); } catch (e) { console.error(e); }
    if (!r) { console.log('[bird] 无结果'); return; }
    console.log('[bird] 来源:', r.source);
    console.log('[bird] 标题:', r.title);
    console.log('[bird] 统计:', r.stats);
    console.log('[bird] 字符数:', r.chars, '| 文件名:', r.fileName);
    console.log('[bird] 前 800 字符:\n' + r.markdown.slice(0, 800));
    return r;
  }

  // ---- 快捷键：Alt+W 保存 / Alt+Shift+W 复制 ----
  function isEditable(el) {
    if (!el) { return false; }
    var tag = el.nodeName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') { return true; }
    return el.isContentEditable === true;
  }

  function onKeyDown(e) {
    if (activeRun && e.key === 'Escape') {           // 抓评论区时 ESC = 结束并导出已抓内容
      activeRun.stop = true;
      activeRun.reason = 'finish';
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    W.__mdLastKey = {                                // console 里可直接看
      key: e.key,
      code: e.code,
      target: e.target && e.target.nodeName,
      at: Date.now()
    };
    if (e.isComposing) { return; }                   // 输入法组词中
    if (VERBOSE && e.altKey) { log('alt+' + e.code, 'target', e.target && e.target.nodeName); }
    if (!e.altKey || e.ctrlKey || e.metaKey) { return; }
    if (e.code !== CFG.hotkey.code) { return; }
    if (isEditable(e.target) || isEditable(document.activeElement)) { return; }

    e.preventDefault();
    e.stopPropagation();
    run(e.shiftKey ? 'copy' : 'save');
  }

  document.addEventListener('keydown', onKeyDown, true);

  function diag() {
    var info = {
      version: VERSION,
      url: location.href,
      readyState: document.readyState,
      activeElement: document.activeElement ? document.activeElement.nodeName : null,
      lastKey: W.__mdLastKey || null,
      selector: getOverride(location.hostname),
      hotkeys: { 'Alt+W': 'save', 'Alt+Shift+W': 'copy' },
      media: { capture: MEDIA_CAP, videos: Object.keys(GQL_MEDIA).length }
    };
    console.log('[bird] 诊断', info);
    if (!info.lastKey) {
      console.warn('[bird] 还没收到任何按键：可能被 Surfingkeys 等扩展在捕获阶段吞掉。' +
        '可先用 Tampermonkey 菜单「保存为 Markdown」或 console 里 __md.run("save") 验证功能');
    }
    return info;
  }

  var api = {
    version: VERSION,
    run: run,
    keys: { 'Alt+W': 'save', 'Alt+Shift+W': 'copy' },
    extract: extractCurrent,
    debug: debug,
    diag: diag,
    pick: pick,
    forget: function () { setOverride(location.hostname, ''); toast('已清除本站容器覆盖'); },
    adapters: adapters,
    toMarkdown: toMd,
    config: CFG,
    media: {
      config: CFG.media,
      enabled: mediaEnabled,
      setEnabled: setMediaEnabled,
      registry: function () { return MEDIA; },
      gql: function () { return GQL_MEDIA; },
      capture: function () { return MEDIA_CAP; },
      ingest: function (text, url) { gqlIngest(text, url); },
      threads: function () { return GQL_THREADS; },
      replies: gqlReplies,
      reset: resetMedia,
      key: mediaKeyFromUrl,
      pickMp4: pickMp4,
      zip: zipStore
    },
    panel: { show: installPanel, setMedia: setMediaEnabled, isOpen: function () { return !!(PANEL.root && PANEL.root.style.display !== 'none'); } },
    verbose: function (on) { VERBOSE = !!on; return VERBOSE; }
  };

  W.__md = api;

  function menu(label, fn) {
    try {
      if (typeof GM_registerMenuCommand === 'function') { GM_registerMenuCommand(label, fn); }
    } catch (e) { /* ignore */ }
  }
  menu('保存为 Markdown（Alt+W）', function () { run('save'); });
  menu('复制为 Markdown（Alt+Shift+W）', function () { run('copy'); });
  menu('显示浮窗', installPanel);
  menu('点选正文容器', pick);
  menu('清除本站选择器', function () { setOverride(location.hostname, ''); toast('已清除本站容器覆盖'); });

  if (isXUrl(location)) {
    installGqlCapture();
    installPanel();
  }
  log('loaded v' + VERSION, location.href);
})();
