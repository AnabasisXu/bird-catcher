const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const SRC = fs.readFileSync(path.join(__dirname, 'bird-catcher.user.js'), 'utf8');

function load(html, url) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.scrollBy = function () {};                       // jsdom 未实现
  w.eval(SRC);
  if (!w.__md) { throw new Error('__md 未挂载'); }
  return w;
}

function quiet(w) {
  w.__md.verbose(false);
  return w;
}

function zipEntries(arrayBuffer) {
  const u = new Uint8Array(arrayBuffer);
  const dv = new DataView(u.buffer);
  let eocd = -1;
  for (let i = u.length - 22; i >= Math.max(0, u.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) { throw new Error('ZIP 没有 EOCD'); }
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const out = {};
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) { throw new Error('中央目录损坏'); }
    const size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOff = dv.getUint32(p + 42, true);
    const name = dec.decode(u.subarray(p + 46, p + 46 + nameLen));
    if (dv.getUint32(localOff, true) !== 0x04034b50) { throw new Error('本地头损坏'); }
    const lName = dv.getUint16(localOff + 26, true);
    const lExtra = dv.getUint16(localOff + 28, true);
    const dataOff = localOff + 30 + lName + lExtra;
    out[name] = u.subarray(dataOff, dataOff + size);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

 function entryKey(entries, suffix) {
  return Object.keys(entries).find((k) => k.endsWith(suffix));
}

function stubMediaHttp(w) {
  w.TextEncoder = TextEncoder;
  w.GM_xmlhttpRequest = (opts) => {
    setTimeout(() => {
      const mp4 = /\.mp4(\?|$)/.test(opts.url);
      const bytes = mp4
        ? new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50, 0, 0, 0, 0])
        : new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0, 0, 0, 0]);
      opts.onload({
        status: 200,
        response: bytes.buffer,
        responseHeaders: mp4 ? 'content-type: video/mp4' : 'content-type: image/jpeg'
      });
    }, 0);
  };
}

(async () => {
  // ================================================================ 1. 旧前端 Twitter 详情页
  const tweet = (o) => `
<div data-testid="cellInnerDiv"><article data-testid="tweet" role="article">
  <div data-testid="User-Name">
    <div><div><a href="${o.handle}" role="link"><div><span>${o.name}</span></div></a></div>
    <div><div><a href="${o.handle}"><span>${o.rawhandle}</span></a></div></div></div>
  </div>
  ${o.body ? '<div data-testid="tweetText" lang="en">' + o.body + '</div>' : ''}
  ${o.img ? '<div data-testid="tweetPhoto"><img src="' + o.img + '" alt=""></div>' : ''}
  <a href="${o.permalink}"><time datetime="${o.iso}">2h</time></a>
  ${o.quoted || ''}
</article></div>`;

  const quoted = `
<div role="link" tabindex="0"><article data-testid="tweet">
  <div data-testid="User-Name"><a href="/quoted">@quoted</a></div>
  <div data-testid="tweetText">QUOTED_BODY_MUST_NOT_APPEAR</div>
  <a href="/quoted/status/999"><time datetime="2026-12-26T01:00:00.000Z">1d</time></a>
</article></div>`;

  const twHtml = `<!doctype html><html><head><title>Elon Musk on X: "Shipping day"</title></head><body>
<div data-testid="primaryColumn">
${tweet({
  handle: '/elonmusk', name: 'Elon Musk', rawhandle: '@elonmusk',
  body: 'Shipping day. <a href="/hashtag/ai">#ai</a> 🔥 <a href="https://t.co/abc">example.com</a> <img alt="😂" src="https://abs.twimg.com/emoji/v2/svg/1f602.svg">',
  img: 'https://pbs.twimg.com/media/AAA?format=jpg&name=small',
  permalink: '/elonmusk/status/123', iso: '2026-12-27T04:00:00.000Z', quoted
})}
${tweet({ handle: '/alice', name: 'Alice', rawhandle: '@alice', body: 'Nice work!',
  permalink: '/alice/status/456', iso: '2026-12-27T05:00:00.000Z' })}
${tweet({ handle: '/bob', name: 'Bob', rawhandle: '@bob', body: 'Replying here too.',
  permalink: '/bob/status/789', iso: '2026-12-27T06:00:00.000Z' })}
</div></body></html>`;

  const tw = quiet(load(twHtml, 'https://x.com/elonmusk/status/123'));
  const twRes = tw.__md.extract();
  const twMd = twRes.markdown;

  assert.strictEqual(twRes.source, 'adapter:twitter');
  assert.deepStrictEqual({ ...twRes.stats }, { replies: 2, article: 0 });
  assert.ok(/^# @elonmusk 的推文$/m.test(twMd), '标题');
  assert.ok(twMd.includes('<https://x.com/elonmusk/status/123>'), '主推文链接');
  assert.ok(twMd.includes('**Elon Musk** (@elonmusk) · 2026-12-27 04:00Z'), '作者行');
  assert.ok(twMd.includes('Shipping day. #ai 🔥 [example.com](https://t.co/abc) 😂'), '正文：hashtag 纯文本、外链保留、emoji 还原');
  assert.ok(!twMd.includes('](https://x.com/hashtag/ai)'), 'hashtag 不写成链接');
  assert.ok(!twMd.includes('![' + '](' + 'https://abs.twimg.com'), 'emoji 不转图片');
  assert.ok(twMd.includes('![图片](https://pbs.twimg.com/media/AAA?format=jpg&name=orig)'), '图片 name=orig');
  assert.ok(!twMd.includes('QUOTED_BODY_MUST_NOT_APPEAR'), '引用推文不重复');
  assert.ok(twMd.includes('## 评论区（2 条）'), '评论区标题');
  assert.ok(twMd.includes('### 1. **Alice** (@alice) · 2026-12-27 05:00Z · [链接](https://x.com/alice/status/456)'), '评论 1');
  assert.ok(twMd.includes('### 2. **Bob** (@bob) · 2026-12-27 06:00Z · [链接](https://x.com/bob/status/789)'), '评论 2');
  console.log('PASS 1 旧前端 Twitter：', twRes.stats, twRes.chars, '字符，文件名', twRes.fileName);

  // ================================================================ 2. 换行保留（用户报的 bug）
  const nlHtml = `<!doctype html><title>NL</title><body>
<article id="root"><div lang="zh"><span>分享下最近小半年在治理公司项目 Vibe Coding 过程中的一些踩坑、尝试和目前觉得比较合适的方案。</span><span>

从悲观的角度是：他妈的我之前被坑的好惨。
从乐观的角度是：后续通过工程化的一些刑具，应该不用再经历我的悲惨遭遇。

珍惜下我花了一个周末，人写的…</span></div></article>
</body>`;
  const nl = quiet(load(nlHtml, 'https://x.com/tester/status/555'));
  const nlMd = nl.__md.extract().markdown;
  assert.ok(nlMd.includes('方案。\n\n从悲观的角度是：'), '段间空行保留');
  assert.ok(nlMd.includes('好惨。\n从乐观的角度是：'), '段内单换行保留');
  assert.ok(nlMd.includes('遭遇。\n\n珍惜下我花了一个周末'), '第二处空行保留');
  assert.ok(!nlMd.includes('方案。 从悲观'), '不再压成一行');
  console.log('PASS 2 换行保留：');
  console.log(nlMd);

  // ================================================================ 3. X 新前端（无 data-testid）
  const newX = `<!doctype html><html><head><title>Someone on X</title>
<meta property="og:title" content="Someone on X: title">
</head><body>
<article>
  <div><a href="/someone"><span>Someone 中文名</span></a> <a href="/someone"><span>@someone</span></a>
    · <a href="/someone/status/1860000000000000000"><time>2h</time></a></div>
  <div lang="zh"><span>第一段</span><span style="font-weight: 700">粗体</span><span>
第二段带<a href="/hashtag/test">#test</a> 和 <a href="/someone">@someone</a> 以及 <a href="https://example.com/x">外链</a>
换行后的第三行</span></div>
  <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/BBB?format=jpg&name=small" alt=""></div>
  <div data-testid="cardPoll"><div role="heading">哪个好？</div><div role="button">选项 A</div><div role="button">选项 B</div></div>
  <div data-article-part="title">附带文章标题</div>
  <div data-article-part="byline"><a href="/someone">@someone</a><time datetime="2026-12-20T08:00:00.000Z">Dec 20</time></div>
  <div data-article-part="body"><p>文章正文第一段。</p><p>文章正文第二段。</p></div>
  <div role="link" tabindex="0"><article>
    <div><a href="/quoted"><span>@quoted</span></a></div>
    <div lang="zh">QUOTED_SHOULD_NOT_APPEAR</div>
  </article></div>
</article>
<article>
  <div><a href="/bob"><span>Bob</span></a> <a href="/bob"><span>@bob</span></a>
    · <a href="/bob/status/1860000000000000001"><time>1h</time></a></div>
  <div lang="zh">评论一</div>
</article>
</body></html>`;

  const nx = quiet(load(newX, 'https://x.com/someone/status/1860000000000000000'));
  const nxRes = nx.__md.extract();
  const nxMd = nxRes.markdown;
  assert.ok(nxMd.startsWith('# @someone 的推文'), '标题来自作者');
  assert.ok(nxMd.includes('**Someone 中文名** (@someone) · 20'), '作者行 + 雪花 ID 解出的时间: ' + nxMd.split('\n')[8]);
  assert.ok(/\*\*Someone 中文名\*\* \(@someone\) · 20\d\d-\d\d-\d\d \d\d:\d\dZ/.test(nxMd), '雪花时间格式');
  assert.ok(nxMd.includes('第一段**粗体**'), 'inline style 粗体');
  assert.ok(nxMd.includes('\n第二段带#test 和 @someone 以及 [外链](https://example.com/x)\n换行后的第三行'), '换行 + hashtag/站内纯文本 + 外链');
  assert.ok(!nxMd.includes('](https://x.com/hashtag/test)'), 'hashtag 不链接');
  assert.ok(!nxMd.includes('](https://x.com/someone)'), '站内 mention 不链接');
  assert.ok(nxMd.includes('![图片](https://pbs.twimg.com/media/BBB?format=jpg&name=orig)'), '新前端图片');
  assert.ok(nxMd.includes('📊 **哪个好？**') && nxMd.includes('- [ ] 选项 A') && nxMd.includes('- [ ] 选项 B'), '投票');
  assert.ok(nxMd.includes('## 附带文章：附带文章标题'), '附带文章标题');
  assert.ok(nxMd.includes('文章正文第一段。') && nxMd.includes('文章正文第二段。'), '附带文章正文');
  assert.ok(!nxMd.includes('QUOTED_SHOULD_NOT_APPEAR'), '嵌套引用不出现');
  assert.ok(nxMd.includes('### 1. **Bob** (@bob) · 20') && nxMd.includes('评论一'), '评论区');
  console.log('PASS 3 X 新前端：', nxRes.stats, nxRes.chars, '字符');
  console.log(nxMd.split('\n').slice(0, 24).join('\n'));

  // ================================================================ 4. 通用文章 / 标题优先级
  const articleHtml = `<!doctype html><html><head><title>Site - Post</title>
<meta property="og:title" content="How GCC inlines code">
</head><body>
<nav><a href="/">首页</a> <a href="/about">关于</a> <a href="/hot">热榜</a></nav>
<div class="sidebar"><a href="/a">广告 1</a><a href="/b">广告 2</a><a href="/c">广告 3</a></div>
<main>
  <h1>How GCC inlines code</h1>
  <p>${'Inlining is an optimisation where the body of a callee is copied into the call site, cutting call overhead.'.repeat(4)}</p>
  <p>${'The cost is code bloat and i-cache pressure, so compilers apply thresholds before inlining a function.'.repeat(4)}</p>
  <pre><code class="language-c">static inline int add(int a, int b) {
    return a + b;
}</code></pre>
  <p>${'Finally some numbers show how tuning the threshold changes runtime, and when to write inline by hand.'.repeat(3)}</p>
</main>
<footer>版权所有 © 2026</footer>
</body></html>`;
  const art = quiet(load(articleHtml, 'https://blog.example.com/posts/gcc-inline'));
  const artRes = art.__md.extract();
  assert.strictEqual(artRes.source, 'heuristic');
  assert.strictEqual(artRes.title, 'How GCC inlines code');
  assert.ok(artRes.markdown.includes('Inlining is an optimisation'), '正文抓到');
  assert.ok(artRes.markdown.includes('```c'), '代码块带语言');
  assert.ok(!artRes.markdown.includes('广告 1') && !artRes.markdown.includes('版权所有') && !artRes.markdown.includes('热榜'), '噪声排除');
  assert.strictEqual((artRes.markdown.match(/^# How GCC/mg) || []).length, 1, '标题只出现一次');
  console.log('PASS 4 通用文章：', artRes.stats, artRes.chars, '字符');

  // 标题优先级：data-article-part=title > og:title
  const t2 = quiet(load(`<title>Doc title | Site</title><meta property="og:title" content="OG title">
<div data-article-part="title">部件标题</div><p>${'正文内容。'.repeat(60)}</p>`, 'https://site.example.com/a'));
  assert.ok(t2.__md.extract().title === '部件标题', 'data-article-part 优先');
  const t3 = quiet(load(`<title>Doc title | Site</title><meta property="og:title" content="OG title">
<p>${'正文内容。'.repeat(60)}</p>`, 'https://site.example.com/a'));
  assert.strictEqual(t3.__md.extract().title, 'OG title');
  const t4 = quiet(load(`<title>Doc title | Site</title><p>${'正文内容。'.repeat(60)}</p>`, 'https://site.example.com/a'));
  assert.strictEqual(t4.__md.extract().title, 'Doc title');
  console.log('PASS 5 标题优先级：data-article-part > og:title > document.title(| 截断)');

  // ================================================================ 6. 微信 / 正文+评论区混排
  const wxHtml = `<!doctype html><html><head><title>公众号文章</title>
<meta property="og:title" content="为什么 Rust 的借用检查让人上瘾">
</head><body>
<div id="js_content" class="rich_media_content">
  <section><span>${'第一段解释借用检查的核心：同一时刻只能有一个可变借用。'.repeat(4)}</span></section>
  <section><img data-src="https://mmbiz.qpic.cn/mmbiz_png/ABC/0?wx_fmt=png" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt=""></section>
  <section><span>${'第二段给出例子：两个 &mut 同时存在会编译失败，编译器会指出冲突的生命周期。'.repeat(4)}</span></section>
</div>
</body></html>`;
  const wx = quiet(load(wxHtml, 'https://mp.weixin.qq.com/s/abcdef'));
  const wxRes = wx.__md.extract();
  assert.strictEqual(wxRes.source, 'heuristic');
  assert.ok(wxRes.markdown.includes('借用检查的核心'), '微信正文');
  assert.ok(wxRes.markdown.includes('https://mmbiz.qpic.cn/mmbiz_png/ABC/0?wx_fmt=png'), 'data-src');
  assert.ok(!wxRes.markdown.includes('data:image/gif'), '占位图不输出');
  console.log('PASS 6 微信形态：', wxRes.stats.container, wxRes.chars, '字符');

  const mixHtml = `<!doctype html><html><head><title>Blog</title></head><body>
<main><article>
  <p>${'io_uring batches submissions and completions through two ring buffers shared with the kernel.'.repeat(4)}</p>
  <p>${'Because the rings live in shared memory, a syscall per operation is not needed.'.repeat(4)}</p>
</article>
<div class="comment-list"><div class="comment"><p>${'COMMENT_TEXT_SHOULD_BE_GONE '.repeat(8)}</p></div></div>
</main></body></html>`;
  const mix = quiet(load(mixHtml, 'https://blog.example.com/io-uring'));
  const mixRes = mix.__md.extract();
  assert.ok(mixRes.markdown.includes('io_uring batches'), '正文');
  assert.ok(!mixRes.markdown.includes('COMMENT_TEXT_SHOULD_BE_GONE'), '评论区排除');
  console.log('PASS 7 正文+评论区：', mixRes.chars, '字符');

  // ================================================================ 8. 空页面 / 选择器覆盖
  const empty = quiet(load('<!doctype html><title>blank</title><body><p>hi</p></body>', 'https://e.example/'));
  assert.strictEqual(empty.__md.extract(), null);
  art.localStorage.setItem('md.selector.blog.example.com', 'main');
  assert.ok(/^selector:main$/.test(art.__md.extract().source));
  console.log('PASS 8 空页面 null / 选择器覆盖生效');

  // ================================================================ 9. Alt+W 快捷键（非 X 页，同步路径）
  {
    const w = quiet(load(articleHtml, 'https://blog.example.com/posts/gcc-inline'));
    let clicks = 0, last = null;
    w.HTMLAnchorElement.prototype.click = function () { clicks++; last = this.download; };
    w.URL.createObjectURL = function () { return 'blob:x'; };
    w.URL.revokeObjectURL = function () {};
    const ev = (opts) => new w.KeyboardEvent('keydown', Object.assign(
      { key: 'w', code: 'KeyW', bubbles: true, cancelable: true }, opts));

    w.document.body.dispatchEvent(ev({ altKey: true }));
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(clicks, 1, 'Alt+W 应触发保存');
    assert.ok(/\.md$/.test(last), '文件名 ' + last);
    assert.strictEqual(w.__mdLastKey.code, 'KeyW');
    console.log('PASS 9 Alt+W 保存:', last);

    clicks = 0;
    w.document.body.dispatchEvent(ev({}));
    w.document.body.dispatchEvent(ev({ altKey: true, ctrlKey: true }));
    w.document.body.dispatchEvent(ev({ altKey: true, code: 'KeyM' }));
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(clicks, 0, '裸 w / Ctrl+Alt+W / 其它 Alt 组合不触发');

    const input = w.document.createElement('input');
    w.document.body.appendChild(input);
    input.focus();
    input.dispatchEvent(ev({ altKey: true }));
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(clicks, 0, '输入框内不触发');
    input.blur();

    w.document.execCommand = function () { return true; };
    w.document.body.dispatchEvent(ev({ altKey: true, shiftKey: true }));
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(clicks, 0, 'Alt+Shift+W 走复制不下载');
    console.log('PASS 10 快捷键边界：裸 w / Ctrl+Alt+W / 输入框 / Alt+Shift+W');
  }

  // ================================================================ 10. X 详情页 Alt+W：自动滚动抓评论区
  {
    const w = quiet(load(twHtml, 'https://x.com/elonmusk/status/123'));
    w.__md.config.xScroll.minDelay = 0;
    w.__md.config.xScroll.maxDelay = 0;
    let clicks = 0, last = null;
    w.HTMLAnchorElement.prototype.click = function () { clicks++; last = this.download; };
    w.URL.createObjectURL = function () { return 'blob:x'; };
    w.URL.revokeObjectURL = function () {};

    const res = await w.__md.run('save');
    assert.ok(res, 'run 返回结果');
    assert.strictEqual(clicks, 1, '滚动抓取后下载一次');
    assert.ok(/^2026-\d\d-\d\d elonmusk /.test(last), '文件名带作者+摘要: ' + last);
    assert.ok(/\.md$/.test(last), '媒体默认关闭时保存 .md: ' + last);
    assert.ok(res.markdown.includes('## 评论区（2 条）'), '评论区写进结果');
    assert.strictEqual(w.__md.media.enabled(), false, '媒体默认关闭');
    const panel = w.document.querySelector('[data-md-panel]');
    assert.ok(panel, 'X 页面出现浮窗');
    assert.strictEqual(w.document.querySelector('[data-md-media]').checked, false, '浮窗开关默认关闭');
    console.log('PASS 11 X 滚动抓取 + 浮窗默认关:', last);
  }

  // ================================================================ 11. ESC 提前结束抓取
  {
    const w = quiet(load(twHtml, 'https://x.com/elonmusk/status/123'));
    w.__md.config.xScroll.minDelay = 200;
    w.__md.config.xScroll.maxDelay = 200;
    w.__md.config.xScroll.maxAttempts = 50;
    w.HTMLAnchorElement.prototype.click = function () {};
    w.URL.createObjectURL = function () { return 'blob:x'; };
    w.URL.revokeObjectURL = function () {};
    const p = w.__md.run('save');
    await new Promise((r) => setTimeout(r, 40));
    const cancel = w.document.querySelector('[data-md-cancel]');
    assert.ok(cancel && cancel.style.display !== 'none', '抓取时浮窗出现取消按钮');
    w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    const res = await p;
    assert.ok(res && res.markdown.includes('## 评论区'), 'ESC 后导出已抓内容');
    console.log('PASS 12 ESC 提前结束并导出');
  }

  // ================================================================ 13. 视频变体选择
  {
    const w = quiet(load('<!doctype html><title>v</title><body></body>', 'https://x.com/u/status/1'));
    const mp4 = (dims, bitrate) => ({ url: 'https://video.twimg.com/amplify_video/1/vid/avc1/' + dims + '/x.mp4?tag=1', bitrate, content_type: 'video/mp4' });
    const pick = w.__md.media.pickMp4([
      mp4('1920x1080', 9000000),
      mp4('1280x720', 8000000),
      mp4('720x1280', 7000000),
      mp4('480x270', 600000),
      { url: 'https://video.twimg.com/amplify_video/1/pl/x.m3u8', content_type: 'application/x-mpegURL' }
    ]);
    assert.ok(/1280x720/.test(pick), '横屏短边 ≤720 选最高码率');
    const portrait = w.__md.media.pickMp4([
      mp4('1080x1920', 9000000),
      mp4('720x1280', 7000000),
      mp4('480x852', 600000)
    ]);
    assert.ok(/720x1280/.test(portrait), '竖屏按短边 720 选');
    const only4k = w.__md.media.pickMp4([mp4('2160x3840', 9000000), mp4('1080x1920', 8000000)]);
    assert.ok(/1080x1920/.test(only4k), '全部超上限时选最小');
    console.log('PASS 13 视频变体选择：横屏/竖屏/超限');
  }

  // ================================================================ 14. 图片 + 视频 → ZIP
  {
    const mediaHtml = `<!doctype html><html><head><title>Media</title></head><body>
<article>
  <div data-testid="User-Name"><a href="/u"><span>User</span></a> <a href="/u"><span>@u</span></a></div>
  <div data-testid="tweetText">hello media</div>
  <img src="https://pbs.twimg.com/media/ABC?format=jpg&name=small" alt="pic">
  <div data-testid="videoPlayer"><video poster="https://pbs.twimg.com/amplify_video_thumb/999/img/p.jpg" src="blob:https://x.com/x"></video></div>
  <a href="/u/status/999"><time datetime="2026-12-27T00:00:00.000Z">1d</time></a>
</article></body></html>`;
    const w = quiet(load(mediaHtml, 'https://x.com/u/status/999'));
    stubMediaHttp(w);
    const blobs = [];
    let last = null;
    w.URL.createObjectURL = (blob) => { blobs.push(blob); return 'blob:x'; };
    w.URL.revokeObjectURL = () => {};
    w.HTMLAnchorElement.prototype.click = function () { last = this.download; };
    w.__md.config.xScroll.maxAttempts = 1;
    w.__md.config.xScroll.minDelay = 0;
    w.__md.config.xScroll.maxDelay = 0;
    w.__md.media.setEnabled(true);
    w.__md.media.gql()['999'] = {
      variants: [
        { url: 'https://video.twimg.com/amplify_video/999/vid/avc1/1920x1080/a.mp4?tag=1', bitrate: 9000000, content_type: 'video/mp4' },
        { url: 'https://video.twimg.com/amplify_video/999/vid/avc1/1280x720/b.mp4?tag=1', bitrate: 8000000, content_type: 'video/mp4' },
        { url: 'https://video.twimg.com/amplify_video/999/vid/avc1/480x270/c.mp4?tag=1', bitrate: 600000, content_type: 'video/mp4' }
      ]
    };
    const res = await w.__md.run('save');
    assert.ok(/\.zip$/.test(last), '媒体保存为 zip: ' + last);
    const entries = zipEntries(await blobs[blobs.length - 1].arrayBuffer());
    const base = last.replace(/\.zip$/i, '');
    const noteKey = entryKey(entries, '/' + base + '.md');
    assert.ok(noteKey, 'ZIP 内的 Markdown 与压缩包同名: ' + noteKey);
    const folder = base + '/';
    Object.keys(entries).forEach((k) => assert.ok(k.startsWith(folder), '所有文件都在同一顶层文件夹: ' + k));
    const imgKey = entryKey(entries, '/media/ABC.jpg');
    const mp4Key = entryKey(entries, '/media/999.mp4');
    const posterKey = entryKey(entries, '/media/999.jpg');
    assert.ok(imgKey, '图片落盘');
    assert.ok(mp4Key, '视频落盘');
    assert.ok(posterKey, '视频封面落盘');
    const note = new TextDecoder().decode(entries[noteKey]);
    assert.ok(note.includes('![pic](media/ABC.jpg)'), '图片链接改本地');
    assert.ok(note.includes('![视频封面](media/999.jpg)'), '封面链接改本地');
    assert.ok(note.includes('[▶ 视频](media/999.mp4)'), '视频链接改本地');
    assert.ok(!note.includes('blob:') && !note.includes('pbs.twimg.com'), '不残留 blob/远程 pbs');
    assert.ok(res.allowMedia === true, 'X 推文允许媒体');
    console.log('PASS 14 图片+视频 → ZIP（顶层文件夹）:', last);
  }

  // ================================================================ 15. 无媒体 → 仍然 .md
  {
    const textHtml = `<!doctype html><html><head><title>Text</title></head><body>
<article>
  <div data-testid="User-Name"><a href="/u"><span>User</span></a> <a href="/u"><span>@u</span></a></div>
  <div data-testid="tweetText">only text, no media</div>
  <a href="/u/status/1000"><time datetime="2026-12-27T00:00:00.000Z">1d</time></a>
</article></body></html>`;
    const w = quiet(load(textHtml, 'https://x.com/u/status/1000'));
    stubMediaHttp(w);
    let last = null;
    w.URL.createObjectURL = () => 'blob:x';
    w.URL.revokeObjectURL = () => {};
    w.HTMLAnchorElement.prototype.click = function () { last = this.download; };
    w.__md.config.xScroll.maxAttempts = 1;
    w.__md.config.xScroll.minDelay = 0;
    w.__md.config.xScroll.maxDelay = 0;
    w.__md.media.setEnabled(true);
    await w.__md.run('save');
    assert.ok(/\.md$/.test(last), '媒体开启但没有媒体时落回 .md: ' + last);
    console.log('PASS 15 无媒体回退 .md:', last);
  }

  // ================================================================ 16. 默认关闭媒体 = 仅远程链接
  {
    const h = `<!doctype html><html><head><title>M</title></head><body>
<article><div data-testid="User-Name"><a href="/u"><span>User</span></a> <a href="/u"><span>@u</span></a></div>
<div data-testid="tweetText">x</div>
<img src="https://pbs.twimg.com/media/ZZZ?format=jpg&name=orig" alt="p">
<a href="/u/status/1001"><time datetime="2026-12-27T00:00:00.000Z">1d</time></a></article></body></html>`;
    const w = quiet(load(h, 'https://x.com/u/status/1001'));
    stubMediaHttp(w);
    let last = null, net = 0;
    const blobs = [];
    const orig = w.GM_xmlhttpRequest;
    w.GM_xmlhttpRequest = (opts) => { net++; return orig(opts); };
    w.URL.createObjectURL = (b) => { blobs.push(b); return 'blob:x'; };
    w.URL.revokeObjectURL = () => {};
    w.HTMLAnchorElement.prototype.click = function () { last = this.download; };
    w.__md.config.xScroll.maxAttempts = 1;
    w.__md.config.xScroll.minDelay = 0;
    w.__md.config.xScroll.maxDelay = 0;
    assert.strictEqual(w.__md.media.enabled(), false, '默认关闭');
    const res = await w.__md.run('save');
    assert.ok(/\.md$/.test(last), '默认关闭时保存 .md: ' + last);
    assert.strictEqual(net, 0, '默认关闭时不发媒体请求');
    const text = new TextDecoder().decode(new Uint8Array(await blobs[0].arrayBuffer()));
    assert.ok(text.includes('https://pbs.twimg.com/media/ZZZ'), '保留远程图片链接');
    assert.ok(res.markdown.includes('https://pbs.twimg.com/media/ZZZ'), '返回值也是远程链接');
    console.log('PASS 16 默认关闭媒体：仅远程链接，不发请求');
  }

  // ================================================================ 17. 媒体重试 + 大图回退
  {
    const h = `<!doctype html><html><head><title>R</title></head><body>
<article><div data-testid="User-Name"><a href="/u"><span>User</span></a> <a href="/u"><span>@u</span></a></div>
<div data-testid="tweetText">retry</div>
<img src="https://pbs.twimg.com/media/FALL?format=jpg&name=orig" alt="big">
<a href="/u/status/1002"><time datetime="2026-12-27T00:00:00.000Z">1d</time></a></article></body></html>`;
    const w = quiet(load(h, 'https://x.com/u/status/1002'));
    w.TextEncoder = TextEncoder;
    w.__md.config.media.maxImageBytes = 4;
    let calls = [];
    w.GM_xmlhttpRequest = (opts) => {
      calls.push(opts.url);
      setTimeout(() => {
        if (calls.length === 1) { opts.onload({ status: 503, response: new ArrayBuffer(0), responseHeaders: '' }); return; }
        if (/name=orig/.test(opts.url)) {
          opts.onload({ status: 200, response: new Uint8Array([0xFF,0xD8,0xFF,0xE0,1,2,3,4,5]).buffer, responseHeaders: 'content-type: image/jpeg' });
        } else {
          opts.onload({ status: 200, response: new Uint8Array([0xFF,0xD8,0xFF,0xE0]).buffer, responseHeaders: 'content-type: image/jpeg' });
        }
      }, 0);
    };
    const blobs = [];
    let last = null;
    w.URL.createObjectURL = (b) => { blobs.push(b); return 'blob:x'; };
    w.URL.revokeObjectURL = () => {};
    w.HTMLAnchorElement.prototype.click = function () { last = this.download; };
    w.__md.config.xScroll.maxAttempts = 1;
    w.__md.config.xScroll.minDelay = 0;
    w.__md.config.xScroll.maxDelay = 0;
    w.__md.media.setEnabled(true);
    await w.__md.run('save');
    assert.ok(calls.length >= 3, '503 重试 + 大图回退: ' + calls.length);
    assert.ok(calls.some((u) => /name=large/.test(u)), '回退到 name=large');
    const entries = zipEntries(await blobs[blobs.length - 1].arrayBuffer());
    const fileKey = entryKey(entries, '/media/FALL.jpg');
    const noteKey = entryKey(entries, '/' + last.replace(/\.zip$/i, '') + '.md');
    assert.ok(fileKey && entries[fileKey].length === 4, '回退后的图片写入 ZIP');
    const note = new TextDecoder().decode(entries[noteKey]);
    assert.ok(note.includes('![big](media/FALL.jpg)'), '回退图片链接改本地');
    console.log('PASS 17 媒体重试 + 大图回退:', calls.length, '次请求');
  }

  // ================================================================ 18. 浮窗开关
  {
    const w = quiet(load('<!doctype html><title>P</title><body></body>', 'https://x.com/u/status/1003'));
    const panel = w.document.querySelector('[data-md-panel]');
    const cb = w.document.querySelector('[data-md-media]');
    const state = w.document.querySelector('[data-md-state]');
    const status = w.document.querySelector('[data-md-status]');
    assert.ok(panel && cb && state && status, '浮窗元素齐全');
    assert.strictEqual(w.__md.media.enabled(), false, '默认关闭');
    assert.strictEqual(state.textContent, '关');
    cb.checked = true;
    cb.dispatchEvent(new w.Event('change', { bubbles: true }));
    assert.strictEqual(w.__md.media.enabled(), true, '打开开关');
    assert.strictEqual(state.textContent, '开');
    assert.ok(/ZIP/.test(status.textContent), '状态提示 ZIP');
    cb.checked = false;
    cb.dispatchEvent(new w.Event('change', { bubbles: true }));
    assert.strictEqual(w.__md.media.enabled(), false, '关闭开关');
    assert.strictEqual(state.textContent, '关');
    assert.ok(/仅远程链接/.test(status.textContent), '状态提示仅远程链接');
    console.log('PASS 18 浮窗开关：默认关 / 开 / 关');
  }

  // ================================================================ 19. 长推文 + GraphQL 评论
  {
    const longform = `<!doctype html><html><head><title>Long</title></head><body>
<article>
  <div data-testid="User-Name"><a href="/u"><span>User</span></a> <a href="/u"><span>@u</span></a></div>
  <div data-testid="twitterArticleReadView">
    <div data-testid="twitter-article-title">Long Title</div>
    <div data-testid="twitterArticleRichTextView"><p>long body</p></div>
  </div>
  <a href="/u/status/200"><time datetime="2026-12-27T00:00:00.000Z">1d</time></a>
</article></body></html>`;
    const w = quiet(load(longform, 'https://x.com/u/status/200'));
    const reply = (id, name, handle, text) => ({
      __typename: 'Tweet',
      rest_id: id,
      core: { user_results: { result: { core: { name, screen_name: handle } } } },
      legacy: {
        conversation_id_str: '200',
        in_reply_to_status_id_str: '200',
        full_text: text,
        created_at: 'Mon Dec 28 00:00:00 +0000 2026'
      }
    });
    w.__md.media.ingest(JSON.stringify({
      data: {
        threaded_conversation_with_injections_v2: {
          instructions: [{
            entries: [
              { content: { itemContent: { tweet_results: { result: reply('201', 'Alice', 'alice', 'reply one') } } } },
              { content: { itemContent: { tweet_results: { result: reply('202', 'Bob', 'bob', 'reply two') } } } }
            ]
          }]
        }
      }
    }), 'https://x.com/i/api/graphql/foo/TweetDetail?variables=x');
    assert.strictEqual(w.__md.media.replies('200').length, 2, 'GraphQL 评论进入缓存');

    let scrolls = 0, last = null;
    w.scrollBy = () => { scrolls++; };
    w.URL.createObjectURL = () => 'blob:x';
    w.URL.revokeObjectURL = () => {};
    w.HTMLAnchorElement.prototype.click = function () { last = this.download; };
    w.__md.config.xScroll.maxAttempts = 5;
    w.__md.config.xScroll.minDelay = 0;
    w.__md.config.xScroll.maxDelay = 0;
    const res = await w.__md.run('save');
    assert.strictEqual(scrolls, 0, '有 GraphQL 评论时不滚动');
    assert.strictEqual(res.stats.replies, 2);
    assert.ok(res.markdown.includes('# Long Title'), '长推文标题');
    assert.ok(res.markdown.includes('long body'), '长推文正文');
    assert.ok(res.markdown.includes('## 评论区（2 条）'), '评论区标题');
    assert.ok(res.markdown.includes('reply one') && res.markdown.includes('reply two'), '评论正文');
    assert.ok(/\.md$/.test(last), '默认媒体关闭仍保存 .md');
    console.log('PASS 19 长推文正文 + GraphQL 评论，不滚动');
  }

  // ================================================================ 20. 文章页：新前端 twitterArticleReadView
  {
    const art = `<!doctype html><html><head><title>X</title><meta property="og:title" content="X"></head><body><main>
<article data-testid="twitterArticleReadView">
  <div><a href="/someone/article/123/media/1"><img src="https://pbs.twimg.com/media/COVER?format=jpg&name=medium" alt="封面"></a></div>
  <div>
    <div data-testid="twitter-article-title">Verification loops are broken</div>
    <div><a href="/someone">Someone</a><a href="/someone">@someone</a><time datetime="2026-12-29T20:33:37.000Z">Dec 30</time></div>
    <div data-testid="twitterArticleRichTextView"><p>${'正文内容。'.repeat(30)}</p><p>尾部提到 <a href="/other">@other</a>。</p><img src="https://pbs.twimg.com/media/BODY?format=jpg&name=medium" alt="内图"></div>
  </div>
</article></main></body></html>`;
    const w = quiet(load(art, 'https://x.com/someone/article/123'));
    const blobs = [];
    let last = null;
    w.URL.createObjectURL = (b) => { blobs.push(b); return 'blob:x'; };
    w.URL.revokeObjectURL = () => {};
    w.HTMLAnchorElement.prototype.click = function () { last = this.download; };
    const res = await w.__md.run('save');
    assert.ok(/^2026-\d\d-\d\d someone Verification loops are broken\.md$/.test(last),
      '文件名带文章标题: ' + last);
    assert.ok(res.markdown.includes('# Verification loops are broken'), '文章标题作 H1');
    const byline = (res.markdown.match(/^\*.*\*$/m) || [''])[0];
    assert.ok(byline.includes('Someone (@someone) 2026-12-29 20:33Z'), '作者行取页头: ' + byline);
    assert.ok(!byline.includes('@other'), '正文 @mention 不进作者行');
    assert.ok(res.markdown.includes('![封面](https://pbs.twimg.com/media/COVER?format=jpg&name=orig)'), '封面图');
    assert.ok(res.markdown.includes('![内图](https://pbs.twimg.com/media/BODY?format=jpg&name=orig)'), '正文图');
    console.log('PASS 20 文章页 twitterArticleReadView：标题进文件名 + 作者 + 封面');
  }

  // ================================================================ 21. 生效范围：只在 X 域名
  {
    const header = SRC.slice(0, SRC.indexOf('// ==/UserScript=='));
    const matches = header.match(/^\/\/ @match\s+(\S+)$/gm)
      .map((l) => l.replace(/^\/\/ @match\s+/, '')).sort();
    assert.deepStrictEqual(matches, ['https://*.twitter.com/*', 'https://*.x.com/*'],
      '只匹配 X 域名: ' + matches.join(', '));
    console.log('PASS 21 @match 只在 X 域名:', matches.join(' '));
  }

  // ================================================================ 22. 滚动到底即停止
  {
    const h = `<!doctype html><html><head><title>T</title></head><body>
<article>
  <div data-testid="User-Name"><a href="/u"><span>User</span></a> <a href="/u"><span>@u</span></a></div>
  <div data-testid="tweetText">main post</div>
  <a href="/u/status/300"><time datetime="2026-12-27T00:00:00.000Z">1d</time></a>
</article>
<article>
  <div data-testid="User-Name"><a href="/r"><span>Replyer</span></a> <a href="/r"><span>@r</span></a></div>
  <div data-testid="tweetText">only reply</div>
  <a href="/r/status/301"><time datetime="2026-12-27T01:00:00.000Z">1d</time></a>
</article></body></html>`;
    const w = quiet(load(h, 'https://x.com/u/status/300'));
    let scrolls = 0, last = null;
    w.scrollBy = () => { scrolls++; };
    w.URL.createObjectURL = () => 'blob:x';
    w.URL.revokeObjectURL = () => {};
    w.HTMLAnchorElement.prototype.click = function () { last = this.download; };
    w.__md.config.xScroll.maxAttempts = 50;
    w.__md.config.xScroll.minDelay = 0;
    w.__md.config.xScroll.maxDelay = 0;
    const res = await w.__md.run('save');
    assert.ok(scrolls <= 2, '到底后不再继续滚动: ' + scrolls + ' 次');
    assert.strictEqual(res.stats.replies, 1, '边界内的回复仍然抓到');
    assert.ok(/\.md$/.test(last), '仍然保存 .md');
    console.log('PASS 22 滚动到底即停:', scrolls, '次滚动');
  }
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
