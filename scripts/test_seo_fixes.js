const http = require('http');

process.env.PORT = 3098;
require('../server/index.js');

function get(urlPath) {
  return new Promise((resolve, reject) => {
    http.get('http://localhost:3098' + urlPath, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, data }));
    }).on('error', reject);
  });
}

setTimeout(async () => {
  try {
    const failures = [];
    const assert = (cond, msg) => {
      console.log((cond ? 'PASS:' : 'FAIL:'), msg);
      if (!cond) failures.push(msg);
    };

    const db = require('../server/db');
    const now = new Date();
    const publishedLocal = db.getStories().filter(s => s.status !== 'draft' && (s.status !== 'scheduled' || new Date(s.publishAt || s.publicationDate) <= now));

    // 1. Homepage checks
    const home = await get('/');
    assert(home.status === 200, 'GET / returns 200');
    const homeStoryLinks = [...new Set((home.data.match(/href="\/story\/[^"]+"/g) || []))];
    assert(homeStoryLinks.length >= 10, `GET / has >= 10 unique /story/ links (found ${homeStoryLinks.length})`);
    assert(home.data.includes(`Search ${publishedLocal.length}+ stories, plots, betrayals...`), `GET / has dynamic search placeholder (${publishedLocal.length}+)`);
    assert(!home.data.includes('AdSense Verified'), 'GET / does not contain "AdSense Verified"');
    assert(!home.data.includes('ca-pub-3806896432302528'), 'GET / does not contain ca-pub-3806896432302528');
    assert(!home.data.includes('adsbygoogle'), 'GET / does not contain adsbygoogle');
    assert(home.data.includes('bauval.org/14/921dbe310183bf4dcb1329bc411d64ec'), 'GET / keeps Adsterra Social Bar');
    assert(!home.data.includes('container-b6bb156ca9b853461f8ef911071da2b5'), 'GET / does not contain Native Banner');

    // 2. Story page checks
    const slug = publishedLocal[0].slug;
    const storyRes = await get('/story/' + slug);
    assert(storyRes.status === 200, `GET /story/${slug} returns 200`);
    assert(storyRes.data.includes('<meta name="robots" content="max-image-preview:large">'), 'Story has max-image-preview:large');
    assert(!storyRes.data.includes('ca-pub-3806896432302528'), 'Story does not contain ca-pub-3806896432302528');
    assert(!storyRes.data.includes('adsbygoogle'), 'Story does not contain adsbygoogle');
    assert(storyRes.data.includes('bauval.org/14/921dbe310183bf4dcb1329bc411d64ec'), 'Story keeps Social Bar');
    assert(storyRes.data.includes('container-b6bb156ca9b853461f8ef911071da2b5'), 'Story keeps Native Banner');

    // Check relatedStoriesGrid has >= 3 /story/ links and not self
    const relatedMatch = storyRes.data.match(/<div class="related-stories-grid" id="relatedStoriesGrid">([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>\s*<\/div>/);
    const relatedBlock = relatedMatch ? relatedMatch[1] : '';
    const relatedLinks = [...new Set((relatedBlock.match(/href="\/story\/[^"]+"/g) || []))];
    assert(relatedLinks.length >= 3, `Story relatedStoriesGrid has >= 3 internal /story/ links (found ${relatedLinks.length})`);
    assert(!relatedLinks.includes(`href="/story/${slug}"`), 'Related stories never links to self');

    // Check editor's note in at least one story that has editorsNote
    const withNote = publishedLocal.find(s => s.editorsNote && s.editorsNote.trim());
    if (withNote) {
      const noteRes = await get('/story/' + withNote.slug);
      assert(noteRes.data.includes('editors-note-box'), `Story ${withNote.slug} renders editors-note-box in raw HTML`);
    }

    // 3. Sitemap checks
    const sitemap = await get('/sitemap.xml');
    assert(sitemap.status === 200, 'GET /sitemap.xml returns 200');
    const urlBlocks = sitemap.data.match(/<url>[\s\S]*?<\/url>/g) || [];
    assert(urlBlocks.length > 0, `Sitemap has ${urlBlocks.length} <url> blocks`);
    const missingLastmod = urlBlocks.filter(b => !b.includes('<lastmod>'));
    assert(missingLastmod.length === 0, `All sitemap <url> entries have <lastmod> (missing: ${missingLastmod.length})`);

    // 4. Privacy page check
    const privacy = await get('/privacy');
    assert(privacy.status === 200, 'GET /privacy returns 200');
    assert(!privacy.data.includes('AdSense Verified'), 'GET /privacy does not contain "AdSense Verified"');

    if (failures.length > 0) {
      console.error('FAILED:', failures);
      process.exit(1);
    }
    console.log('ALL SEO & INDEXING TESTS PASSED!');
    process.exit(0);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}, 2000);
