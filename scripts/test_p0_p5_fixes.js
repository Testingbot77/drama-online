const http = require('http');

process.env.PORT = 3097;
require('../server/index.js');

function get(urlPath) {
  return new Promise((resolve, reject) => {
    http.get('http://localhost:3097' + urlPath, (res) => {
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
    const published = db.getStories().filter(s => s.status !== 'draft' && (s.status !== 'scheduled' || new Date(s.publishAt || s.publicationDate) <= now));

    // P0 + P1 + P3: Homepage
    const home = await get('/');
    assert(home.status === 200, 'GET / returns 200');
    assert(home.data.includes('id="page-home" class="pub-view active"'), 'Homepage has #page-home active');
    assert(!home.data.includes('THE <div'), 'Homepage has no $-replacement HTML leak');
    assert(home.data.includes('"@type":"WebSite"') && home.data.includes('"@type":"ItemList"'), 'Homepage has WebSite + ItemList JSON-LD');
    // Note: title-card-poster triggers when >= 2 stories share a coverImage across the rendered rows
    const imgCount = (home.data.match(/class="card-poster-frame"/g) || []).length;
    assert(imgCount >= 10, `Homepage renders >= 10 poster frames (found ${imgCount})`);

    // P0 + P3: Story page
    const slug = published[0].slug;
    const storyRes = await get('/story/' + slug);
    assert(storyRes.status === 200, `GET /story/${slug} returns 200`);
    assert(storyRes.data.includes('id="page-home" class="pub-view"'), 'Story page deactivates #page-home');
    assert(storyRes.data.includes('id="page-story-reader" class="pub-view active"'), 'Story page activates #page-story-reader');
    assert(!storyRes.data.includes('NEXT EPISODE COMING SOON'), 'Story page does not show COMING SOON placeholder');
    assert(storyRes.data.includes('"@type":"Article"'), 'Story page has Article JSON-LD');

    // P2: Category SSR
    const catRes = await get('/category/family');
    assert(catRes.status === 200, 'GET /category/family returns 200');
    assert(catRes.data.includes('id="page-category" class="pub-view active"'), 'Category page activates #page-category');
    assert(catRes.data.includes('<title>Family Secrets &amp; Drama Stories | Taleonix</title>'), 'Category page has category-specific title');
    assert((catRes.data.match(/href="\/story\//g) || []).length >= 3, 'Category page has SSR /story/ links');

    // P5: /web-stories/ index
    const wsRes = await get('/web-stories/');
    assert(wsRes.status === 200, 'GET /web-stories/ returns 200');
    assert(wsRes.data.includes('/web-stories/'), 'GET /web-stories/ lists web stories');

    // P4 + P5: Analytics honesty & count match
    const settings = db.getSettings();
    const apiKey = settings.adminApiKey || 'taleonix_live_master_key_2026_us';
    const analyticsRes = await new Promise((resolve, reject) => {
      http.get('http://localhost:3097/api/admin/analytics/sources', { headers: { 'X-API-Key': apiKey } }, (res) => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(d) }));
      }).on('error', reject);
    });
    assert(analyticsRes.status === 200, 'Analytics sources returns 200');
    assert(analyticsRes.json.overview.estimatedAdSenseRevenueUsd === null, 'Fake AdSense revenue is nulled');
    assert(analyticsRes.json.overview.adNetwork === 'Adsterra', 'adNetwork is Adsterra');
    assert(analyticsRes.json.overview.publishedStories === published.length, `publishedStories (${analyticsRes.json.overview.publishedStories}) matches public count (${published.length})`);

    if (failures.length > 0) {
      console.error('FAILED:', failures);
      process.exit(1);
    }
    console.log('ALL P0-P5 LOCAL TESTS PASSED!');
    process.exit(0);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}, 2000);
