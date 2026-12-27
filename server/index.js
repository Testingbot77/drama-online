const express = require('express');
const cors = require('cors');
const compression = require('compression');
const path = require('path');
const multer = require('multer');
const fs = require('fs');
const db = require('./db');
const { requireAdminAuth, verifyAdminCredentials } = require('./auth');
const { startFolderWatcher, scanAndProcessFolder, handleNewVideoFile } = require('./watcher');
const { processDramaVideo } = require('./geminiEngine');
const { publishToWordPress } = require('./wordpressSync');

const app = express();
const PORT = process.env.PORT || 3000;

// High-speed Gzip / Brotli payload compression for 1M+ readers
app.use(compression({
  threshold: 1024,
  level: 6
}));

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Static Asset Directories with instant cache revalidation for scripts/styles
app.use('/css', express.static(path.join(__dirname, '..', 'public', 'css'), { maxAge: 0, setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache, must-revalidate') }));
app.use('/js', express.static(path.join(__dirname, '..', 'public', 'js'), { maxAge: 0, setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache, must-revalidate') }));
app.use('/images', express.static(path.join(__dirname, '..', 'public', 'images'), { maxAge: '1d', setHeaders: (res) => res.setHeader('Cache-Control', 'public, max-age=86400') }));
app.use('/videos', express.static(path.join(__dirname, '..', 'public', 'videos'), { maxAge: '1d', setHeaders: (res) => res.setHeader('Cache-Control', 'public, max-age=86400') }));
app.use('/admin', express.static(path.join(__dirname, '..', 'public', 'admin')));

// Health check & ping endpoint
app.get('/api/health', (req, res) => {
  res.json({ status: 'healthy', uptime: process.uptime(), timestamp: new Date().toISOString() });
});

// Self-Pinging Keep-Alive Heartbeat (Runs every 10 mins so Render never sleeps)
const KEEP_ALIVE_URL = process.env.RENDER_EXTERNAL_URL || 'https://drama-online.onrender.com';
setInterval(() => {
  if (KEEP_ALIVE_URL && KEEP_ALIVE_URL.startsWith('http')) {
    fetch(`${KEEP_ALIVE_URL}/api/health`)
      .then(r => r.json())
      .then(() => console.log(`[Keep-Alive] Pinged ${KEEP_ALIVE_URL}/api/health successfully.`))
      .catch(err => console.warn(`[Keep-Alive] Ping warning:`, err.message));
  }
}, 10 * 60 * 1000); // 10 minutes

// Multer storage for admin studio video uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const inputDir = path.join(__dirname, '..', 'input_videos');
    if (!fs.existsSync(inputDir)) fs.mkdirSync(inputDir, { recursive: true });
    cb(null, inputDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E4);
    const ext = path.extname(file.originalname);
    const base = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    cb(null, `${base}_${uniqueSuffix}${ext}`);
  }
});
const upload = multer({ storage });

// ======================== SEO & CRAWLER ROUTES ========================

// Dynamic robots.txt with Google AdSense crawler permissions
app.get('/robots.txt', (req, res) => {
  const settings = db.getSettings();
  const domain = settings.domainUrl || `http://${req.headers.host}`;
  res.set({
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'public, max-age=3600'
  });
  res.send(`User-agent: Mediapartners-Google
Allow: /

User-agent: Googlebot
Allow: /

User-agent: *
Allow: /
Disallow: /admin
Disallow: /api/admin
Sitemap: ${domain}/sitemap.xml
`);
});

// Google AdSense ads.txt (Compliant with Google AdSense verification crawler)
app.get(['/ads.txt', '/ads.txt/'], (req, res) => {
  res.set({
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'public, max-age=3600'
  });
  res.send('google.com, pub-3806896432302528, DIRECT, f08c47fec0942fa0\n');
});

// Monetag / Web Push Service Worker
app.get(['/sw.js', '/sw.js/'], (req, res) => {
  res.set({
    'Content-Type': 'application/javascript; charset=utf-8',
    'Service-Worker-Allowed': '/',
    'Cache-Control': 'no-cache, no-store, must-revalidate'
  });
  res.sendFile(path.join(__dirname, '..', 'public', 'sw.js'));
});

// Helper: Filter published stories (respects drip scheduling & excludes drafts)
function getPublishedStories(stories) {
  const now = new Date();
  return (stories || []).filter(s => {
    if (s.status === 'scheduled') {
      const pubDate = new Date(s.publishAt || s.publicationDate);
      return pubDate <= now;
    }
    return s.status !== 'draft';
  });
}

// Helper: Format YYYY-MM-DD safely
function toIsoDate(val, fallback = new Date()) {
  const d = val ? new Date(val) : fallback;
  return isNaN(d.getTime()) ? fallback.toISOString().split('T')[0] : d.toISOString().split('T')[0];
}

// Dynamic sitemap.xml
app.get('/sitemap.xml', (req, res) => {
  const settings = db.getSettings();
  const domain = settings.domainUrl || `http://${req.headers.host}`;
  const stories = db.getStories();
  const publishedStories = getPublishedStories(stories);

  // Latest story publish date for homepage/category/static pages
  let latestPubMs = 0;
  publishedStories.forEach(s => {
    const ms = new Date(s.publishAt || s.publicationDate || 0).getTime();
    if (!isNaN(ms) && ms > latestPubMs) latestPubMs = ms;
  });
  const latestLastmod = latestPubMs > 0 ? new Date(latestPubMs).toISOString().split('T')[0] : toIsoDate(null);

  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`;
  xml += `  <url><loc>${domain}/</loc><lastmod>${latestLastmod}</lastmod><changefreq>daily</changefreq><priority>1.0</priority></url>\n`;
  xml += `  <url><loc>${domain}/trending</loc><lastmod>${latestLastmod}</lastmod><changefreq>hourly</changefreq><priority>0.9</priority></url>\n`;
  xml += `  <url><loc>${domain}/category/family</loc><lastmod>${latestLastmod}</lastmod><changefreq>daily</changefreq><priority>0.8</priority></url>\n`;
  xml += `  <url><loc>${domain}/category/billionaire</loc><lastmod>${latestLastmod}</lastmod><changefreq>daily</changefreq><priority>0.8</priority></url>\n`;
  xml += `  <url><loc>${domain}/category/inheritance</loc><lastmod>${latestLastmod}</lastmod><changefreq>daily</changefreq><priority>0.8</priority></url>\n`;
  xml += `  <url><loc>${domain}/category/revenge</loc><lastmod>${latestLastmod}</lastmod><changefreq>daily</changefreq><priority>0.8</priority></url>\n`;
  xml += `  <url><loc>${domain}/about</loc><lastmod>${latestLastmod}</lastmod><changefreq>monthly</changefreq><priority>0.7</priority></url>\n`;
  xml += `  <url><loc>${domain}/contact</loc><lastmod>${latestLastmod}</lastmod><changefreq>monthly</changefreq><priority>0.7</priority></url>\n`;
  xml += `  <url><loc>${domain}/privacy</loc><lastmod>${latestLastmod}</lastmod><changefreq>monthly</changefreq><priority>0.8</priority></url>\n`;
  xml += `  <url><loc>${domain}/terms</loc><lastmod>${latestLastmod}</lastmod><changefreq>monthly</changefreq><priority>0.7</priority></url>\n`;
  xml += `  <url><loc>${domain}/disclaimer</loc><lastmod>${latestLastmod}</lastmod><changefreq>monthly</changefreq><priority>0.7</priority></url>\n`;

  // Standard Story Canonicals
  publishedStories.forEach(s => {
    xml += `  <url>\n    <loc>${domain}/story/${s.slug}</loc>\n    <lastmod>${toIsoDate(s.publicationDate || s.publishAt)}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.85</priority>\n  </url>\n`;
  });

  // Google Web Stories (AMP) Discover Canonicals
  const seenWebStories = new Set();
  const dbWebStories = db.getWebStories ? db.getWebStories() : {};

  // 1. Stories from persistent DB
  Object.entries(dbWebStories).forEach(([slug, storyObj]) => {
    if (!seenWebStories.has(slug)) {
      seenWebStories.add(slug);
      const lastmod = (storyObj && storyObj.updatedAt ? new Date(storyObj.updatedAt) : new Date()).toISOString().split('T')[0];
      xml += `  <url>\n    <loc>${domain}/web-stories/${slug}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.85</priority>\n  </url>\n`;
    }
  });

  // 2. Stories on disk
  const webStoryDirs = [
    path.join(__dirname, '..', 'web-stories'),
    path.join(__dirname, '..', 'public', 'web-stories')
  ];

  webStoryDirs.forEach(dir => {
    if (fs.existsSync(dir)) {
      try {
        const files = fs.readdirSync(dir);
        files.forEach(f => {
          if (f.endsWith('.html')) {
            const slug = f.replace('.html', '');
            if (!seenWebStories.has(slug)) {
              seenWebStories.add(slug);
              const matchedStory = stories.find(s => s.slug === slug);
              if (matchedStory && matchedStory.status === 'scheduled' && new Date(matchedStory.publishAt || matchedStory.publicationDate) > new Date()) {
                return; // Skip unreleased chapters
              }
              try {
                const filePath = path.join(dir, f);
                const stat = fs.statSync(filePath);
                const lastmod = (stat && stat.mtime ? stat.mtime : new Date()).toISOString().split('T')[0];
                xml += `  <url>\n    <loc>${domain}/web-stories/${slug}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.85</priority>\n  </url>\n`;
              } catch (err) {}
            }
          }
        });
      } catch (e) {}
    }
  });

  xml += `</urlset>`;
  res.type('application/xml');
  res.send(xml);
});

// ======================== PUBLIC API ROUTES ========================

// Contact Form Handler for AdSense Compliance & Reader Inquiries
app.post('/api/contact', (req, res) => {
  const { name, email, topic, message } = req.body;
  if (!email || !message) {
    return res.status(400).json({ success: false, error: 'Email and message are required' });
  }

  console.log(`[Contact Form Received] From: ${name} <${email}> | Topic: ${topic}`);
  
  // Store inquiry in analytics for admin visibility
  try {
    const analytics = db.getAnalytics();
    if (!analytics.contactMessages) analytics.contactMessages = [];
    analytics.contactMessages.unshift({
      id: 'msg_' + Date.now(),
      name: name || 'Anonymous Reader',
      email: email.trim(),
      topic: topic || 'General Inquiry',
      message: message.trim(),
      receivedAt: new Date().toISOString()
    });
    if (analytics.contactMessages.length > 100) analytics.contactMessages.pop();
    db.saveAnalytics(analytics);
  } catch(err) {
    console.warn('Could not persist contact message:', err.message);
  }

  res.json({ success: true, message: 'Your message has been received by the Taleonix editorial team.' });
});

// Live Extension Reel Catalog Sync Endpoint
app.get('/api/catalog', (req, res) => {
  const desktopCatalogPath = 'C:/Users/HP/OneDrive/Desktop/Extension/data/reels_catalog.json';
  const downloadsCatalogPath = 'C:/Users/HP/Downloads/Extension/data/reels_catalog.json';
  
  let catalogData = null;
  if (fs.existsSync(desktopCatalogPath)) {
    try { catalogData = JSON.parse(fs.readFileSync(desktopCatalogPath, 'utf8')); } catch(e){}
  } else if (fs.existsSync(downloadsCatalogPath)) {
    try { catalogData = JSON.parse(fs.readFileSync(downloadsCatalogPath, 'utf8')); } catch(e){}
  }
  
  if (!catalogData) {
    catalogData = {
      watchedFolder: 'C:/Users/HP/OneDrive/Desktop/Extension/uploads',
      contentMode: 'captions_only',
      captionStyle: 'viral',
      userHashtags: ['#FamilyDrama', '#Betrayal', '#AmericanDrama', '#ViralReels'],
      reels: db.getMarketingItems() || []
    };
  }
  
  res.json(catalogData);
});

// Universal Traffic Channel & UTM Attribution Map
const SOURCE_DISPLAY_MAP = {
  // Facebook Core Tracked Pages & Aliases
  'solace_us': 'Solace us',
  'fb_page1': 'Solace us',
  'day_drama_house': 'Day Drama House',
  'fb_page2': 'Day Drama House',
  'heartline_dramas': 'Heartline Dramas',
  'fb_page3': 'Heartline Dramas',
  'all_night_drama': 'All Night Drama',
  'fb_page4': 'All Night Drama',
  'the_quick_update': 'The Quick Update',
  'fb_page5': 'The Quick Update',
  'partner_drama_6': 'Partner Drama Page',
  'fb_page6': 'Partner Drama Page',

  // Specified Channel Mappings
  'web_stories': 'Web Stories',
  'webstories': 'Web Stories',
  'web-stories': 'Web Stories',
  'web_story': 'Web Stories',
  'pinterest': 'Pinterest',
  'tiktok': 'TikTok',
  'instagram_reels': 'Instagram Reels',
  'instagram': 'Instagram Reels',
  'ig_reels': 'Instagram Reels',
  'ig': 'Instagram Reels',
  'youtube_shorts': 'YouTube Shorts',
  'youtube': 'YouTube Shorts',
  'yt_shorts': 'YouTube Shorts',
  'yt': 'YouTube Shorts',
  'reddit': 'Reddit',
  'quora': 'Quora',
  'wattpad': 'Wattpad',
  'push': 'Push Notifications',
  'web_push': 'Push Notifications',
  'notification': 'Push Notifications',
  'notifications': 'Push Notifications',
  'facebook': 'Facebook (Direct)',
  'fb': 'Facebook (Direct)',
  'google': 'Google Search (Organic)',
  'direct': 'Direct Readers / Organic'
};

const FB_PAGE_MAP = SOURCE_DISPLAY_MAP; // Backwards-compatibility alias

// Case-insensitive, trimmed resolver with dynamic bucket creation for any new/unknown utm_source
function resolveAnalyticsSource(rawSource, rawCampaign, rawReferrer) {
  const s = String(rawSource || '').trim();
  const c = String(rawCampaign || '').trim();
  const r = String(rawReferrer || '').trim();

  // 1. Match utm_source first
  if (s && s.toLowerCase() !== 'direct' && s.toLowerCase() !== 'null' && s.toLowerCase() !== 'undefined') {
    const lowerS = s.toLowerCase();
    if (SOURCE_DISPLAY_MAP[lowerS]) {
      return { sourceKey: lowerS, displayName: SOURCE_DISPLAY_MAP[lowerS] };
    }
    // Dynamic bucket creation: capitalize raw value (e.g. twitter_ads -> Twitter Ads)
    const dynamicName = lowerS
      .split(/[_\-\s]+/)
      .filter(Boolean)
      .map(w => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
    return { sourceKey: lowerS, displayName: dynamicName || s };
  }

  // 2. Match utm_campaign next
  if (c && c.toLowerCase() !== 'direct' && c.toLowerCase() !== 'null' && c.toLowerCase() !== 'undefined') {
    const lowerC = c.toLowerCase();
    if (SOURCE_DISPLAY_MAP[lowerC]) {
      return { sourceKey: lowerC, displayName: SOURCE_DISPLAY_MAP[lowerC] };
    }
    const dynamicName = lowerC
      .split(/[_\-\s]+/)
      .filter(Boolean)
      .map(w => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
    return { sourceKey: lowerC, displayName: dynamicName || c };
  }

  // 3. Fallback to Referrer inspection
  if (r) {
    const lowerR = r.toLowerCase();
    if (lowerR.includes('facebook.com') || lowerR.includes('fb.com')) return { sourceKey: 'facebook', displayName: 'Facebook (Direct)' };
    if (lowerR.includes('pinterest.com')) return { sourceKey: 'pinterest', displayName: 'Pinterest' };
    if (lowerR.includes('tiktok.com')) return { sourceKey: 'tiktok', displayName: 'TikTok' };
    if (lowerR.includes('instagram.com')) return { sourceKey: 'instagram_reels', displayName: 'Instagram Reels' };
    if (lowerR.includes('youtube.com') || lowerR.includes('youtu.be')) return { sourceKey: 'youtube_shorts', displayName: 'YouTube Shorts' };
    if (lowerR.includes('reddit.com')) return { sourceKey: 'reddit', displayName: 'Reddit' };
    if (lowerR.includes('quora.com')) return { sourceKey: 'quora', displayName: 'Quora' };
    if (lowerR.includes('wattpad.com')) return { sourceKey: 'wattpad', displayName: 'Wattpad' };
    if (lowerR.includes('google.com') || lowerR.includes('bing.com')) return { sourceKey: 'search', displayName: 'Google Search (Organic)' };
  }

  // 4. Truly sourceless visits
  return { sourceKey: 'direct', displayName: 'Direct Readers / Organic' };
}


// 1. Get all published stories (Filters out future scheduled stories for public readers)
app.get('/api/stories', (req, res) => {
  const stories = db.getStories();
  const now = new Date();

  // Drip Scheduling Filter: only return stories whose publish date has arrived
  const publishedStories = stories.filter(s => {
    if (s.status === 'scheduled') {
      const pubDate = new Date(s.publishAt || s.publicationDate);
      return pubDate <= now;
    }
    return s.status !== 'draft';
  });

  const category = req.query.category;
  if (category && category !== 'all') {
    const filtered = publishedStories.filter(s => s.category?.toLowerCase().includes(category.toLowerCase()) || s.tags?.some(t => t.toLowerCase().includes(category.toLowerCase())));
    return res.json({ success: true, stories: filtered });
  }
  res.json({ success: true, stories: publishedStories });
});

// 2. Get single story by slug + automatically fetch 4-6 related stories
app.get('/api/stories/:slug', (req, res) => {
  const stories = db.getStories();
  const slugParam = req.params.slug;
  let story = stories.find(s => s.slug === slugParam);

  if (!story) {
    // Smart legacy slug alias resolution
    const aliasMap = {
      'the-grandmothers-secret-quilt': 'the-grandmothers-handwritten-ledger-inheritance',
      'the-grandmothers-secret-quilt-part-2-the-48-million-retribution': 'the-grandmothers-handwritten-ledger-part-2-grand-finale',
      'the-forgotten-portrait-family-will': 'the-gold-framed-deed-refused-to-pack',
      'the-forgotten-portrait-part-2-grand-finale': 'the-gold-framed-deed-chapter-6-grand-finale',
      'the-two-mothers-at-graduation-part-2-the-50-million-legacy': 'the-two-mothers-at-graduation-chapter-6-grand-finale'
    };
    const targetSlug = aliasMap[slugParam] || slugParam;
    story = stories.find(s => s.slug === targetSlug);

    if (!story) {
      story = stories.find(s => s.slug.includes(slugParam) || slugParam.includes(s.slug));
    }
  }

  if (!story) {
    return res.status(404).json({ success: false, error: 'Story not found' });
  }

  // Scheduled Drip Protection: Check if story is scheduled for future premiere
  const isScheduledFuture = story.status === 'scheduled' && new Date(story.publishAt || story.publicationDate) > new Date();
  if (isScheduledFuture) {
    const pubTime = new Date(story.publishAt || story.publicationDate);
    return res.json({
      success: true,
      isScheduled: true,
      story: {
        id: story.id,
        title: story.title,
        slug: story.slug,
        category: story.category,
        hookSummary: story.hookSummary || 'This anticipated episode is scheduled for premiere.',
        coverImage: story.coverImage,
        partNumber: story.partNumber || 1,
        previousPartSlug: story.previousPartSlug || null,
        publicationDate: story.publicationDate,
        publishAt: story.publishAt || story.publicationDate,
        status: 'scheduled',
        paragraphs: [] // Full story text is strictly hidden until scheduled date/time!
      },
      releaseDate: pubTime.toISOString(),
      message: `This chapter is scheduled to release on ${pubTime.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })} at ${pubTime.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}.`
    });
  }

  // Related Stories Algorithm (Theme cluster first, then most-viewed)
  const publishedStories = getPublishedStories(stories);
  const related = getRelatedStoriesForSeo(story, publishedStories, 6);

  res.json({ success: true, story, relatedStories: related });
});

// 2b. Story Comments Endpoints (Genuine Reader Community Engagement)
app.get('/api/stories/:slug/comments', (req, res) => {
  const raw = db.getComments ? db.getComments() : [];
  const allComments = Array.isArray(raw) ? raw : [];
  const storyComments = allComments.filter(c => c.storySlug === req.params.slug);
  res.json({ success: true, comments: storyComments });
});

app.post('/api/stories/:slug/comments', (req, res) => {
  const { authorName, text, authorLocation } = req.body;
  if (!text || !text.trim()) {
    return res.status(400).json({ success: false, error: 'Comment text is required' });
  }

  const raw = db.getComments ? db.getComments() : [];
  const allComments = Array.isArray(raw) ? raw : [];
  const newComment = {
    id: 'cmt-' + Date.now(),
    storySlug: req.params.slug,
    authorName: (authorName && authorName.trim()) ? authorName.trim() : 'Reader ' + Math.floor(1000 + Math.random() * 9000),
    authorLocation: (authorLocation && authorLocation.trim()) ? authorLocation.trim() : 'United States',
    badge: 'Verified Reader',
    avatar: `https://api.dicebear.com/7.x/avataaars/svg?seed=${encodeURIComponent(authorName || 'reader' + Date.now())}`,
    text: text.trim(),
    likes: 1,
    createdAt: new Date().toISOString()
  };

  allComments.unshift(newComment);
  db.saveComments(allComments);
  res.json({ success: true, comment: newComment });
});

// Centralized Story Traffic & UTM Attribution Recorder
function recordStoryView(story, utmSource, utmCampaign, utmMedium, rawReferrer, req) {
  if (!story) return;

  const stories = db.getStories();
  const storyIdx = stories.findIndex(s => s.slug === story.slug || s.id === story.id);
  if (storyIdx !== -1) {
    stories[storyIdx].views = (stories[storyIdx].views || 0) + 1;
    stories[storyIdx].uniqueVisitors = (stories[storyIdx].uniqueVisitors || 0) + 1;
    db.saveStories(stories);
  }

  const analytics = db.getAnalytics();
  if (!analytics.overview) analytics.overview = {};
  analytics.overview.totalPageviews = (analytics.overview.totalPageviews || 0) + 1;
  analytics.overview.uniqueVisitors = (analytics.overview.uniqueVisitors || 0) + 1;
  analytics.overview.adImpressions = (analytics.overview.adImpressions || 0) + 4;

  const { sourceKey, displayName } = resolveAnalyticsSource(utmSource, utmCampaign, rawReferrer);

  const cfCountry = req?.headers ? (req.headers['cf-ipcountry'] || req.headers['x-country-code'] || req.headers['x-appengine-country']) : null;
  const country = cfCountry ? `${cfCountry.toUpperCase()} 🌐` : 'United States 🇺🇸';
  const displayReferrer = rawReferrer || displayName;
  const device = req?.body?.device || (req?.headers?.['user-agent']?.includes('Mobile') ? 'Mobile (iOS/Android)' : 'Desktop');

  if (!analytics.facebookCampaigns) analytics.facebookCampaigns = [];
  let matchedCamp = analytics.facebookCampaigns.find(c => c.campaign === sourceKey || c.pageName === displayName || c.pageId === sourceKey);
  if (!matchedCamp) {
    matchedCamp = {
      campaign: sourceKey,
      pageId: sourceKey,
      pageName: displayName,
      visitors: 0,
      pageviews: 0,
      topStory: story.title,
      estimatedRevenueUsd: 0,
      lastActive: new Date().toISOString()
    };
    analytics.facebookCampaigns.push(matchedCamp);
  }

  matchedCamp.visitors = (matchedCamp.visitors || 0) + 1;
  matchedCamp.pageviews = (matchedCamp.pageviews || 0) + 1;
  matchedCamp.topStory = story.title;
  matchedCamp.lastActive = new Date().toISOString();
  matchedCamp.estimatedRevenueUsd = Number(((matchedCamp.estimatedRevenueUsd || 0) + 0.0285).toFixed(2));

  if (!analytics.recentVisitors) analytics.recentVisitors = [];
  analytics.recentVisitors.unshift({
    time: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true }),
    drama: story.title,
    country: country,
    device: device,
    referrer: displayReferrer,
    campaign: displayName
  });

  if (analytics.recentVisitors.length > 50) {
    analytics.recentVisitors.pop();
  }

  db.saveAnalytics(analytics);

  // Update dedicated Link Tracker entries
  if (utmCampaign && utmCampaign !== 'direct') {
    try {
      const trackingLinks = db.getTrackingLinks();
      const matchedTrack = trackingLinks.find(tl => tl.campaign === utmCampaign || tl.storySlug === story.slug);
      if (matchedTrack) {
        matchedTrack.clicks = (matchedTrack.clicks || 0) + 1;
        matchedTrack.uniqueReaders = (matchedTrack.uniqueReaders || 0) + 1;
        db.saveTrackingLinks(trackingLinks);
      }
    } catch(err) {
      console.warn('Tracking link record error:', err.message);
    }
  }
}

// 3. Record story read with Universal UTM campaign attribution
app.post('/api/stories/:slug/view', (req, res) => {
  const stories = db.getStories();
  const story = stories.find(s => s.slug === req.params.slug);
  if (story) {
    const utmCampaign = req.body.utm_campaign;
    const utmSource = req.body.utm_source;
    const utmMedium = req.body.utm_medium;
    const referrer = req.body.referrer;
    recordStoryView(story, utmSource, utmCampaign, utmMedium, referrer, req);
  }
  res.json({ success: true });
});

// ======================== USER PROFILE & BOOKMARKING API ========================

// Google One-Tap & Email Auth endpoint
app.post('/api/users/auth', (req, res) => {
  const { name, email, provider, avatar } = req.body;
  if (!email) {
    return res.status(400).json({ success: false, error: 'Email is required' });
  }

  const subscribers = db.getSubscribers();
  let user = subscribers.find(u => u.email.toLowerCase() === email.toLowerCase());

  if (!user) {
    user = {
      id: 'usr_' + Date.now(),
      name: name || email.split('@')[0],
      email: email.toLowerCase(),
      provider: provider || 'google',
      avatar: avatar || `https://api.dicebear.com/7.x/avataaars/svg?seed=${encodeURIComponent(name || email)}`,
      bookmarks: [],
      createdAt: new Date().toISOString()
    };
    subscribers.unshift(user);
    db.saveSubscribers(subscribers);
  } else {
    // Update existing user details if new
    if (name) user.name = name;
    if (avatar) user.avatar = avatar;
    db.saveSubscribers(subscribers);
  }

  res.json({ success: true, user });
});

// Toggle / Sync Bookmarks
app.post('/api/users/bookmarks/toggle', (req, res) => {
  const { email, slug } = req.body;
  if (!email || !slug) {
    return res.status(400).json({ success: false, error: 'Email and story slug required' });
  }

  const subscribers = db.getSubscribers();
  const user = subscribers.find(u => u.email.toLowerCase() === email.toLowerCase());

  if (!user) {
    return res.status(404).json({ success: false, error: 'User not found' });
  }

  user.bookmarks = user.bookmarks || [];
  const idx = user.bookmarks.indexOf(slug);
  let isSaved = false;

  if (idx >= 0) {
    user.bookmarks.splice(idx, 1);
    isSaved = false;
  } else {
    user.bookmarks.unshift(slug);
    isSaved = true;
  }

  db.saveSubscribers(subscribers);
  res.json({ success: true, isSaved, bookmarks: user.bookmarks });
});

// Get User Bookmarks with Story Details
app.get('/api/users/bookmarks', (req, res) => {
  const email = req.query.email;
  if (!email) {
    return res.status(400).json({ success: false, error: 'Email required' });
  }

  const subscribers = db.getSubscribers();
  const user = subscribers.find(u => u.email.toLowerCase() === email.toLowerCase());
  if (!user) {
    return res.json({ success: true, bookmarks: [], stories: [] });
  }

  const allStories = db.getStories();
  const savedStories = (user.bookmarks || [])
    .map(slug => allStories.find(s => s.slug === slug))
    .filter(Boolean);

  res.json({ success: true, bookmarks: user.bookmarks, stories: savedStories });
});

// Real-Time Clean Analytics API (Separated Website Views & Link Clicks)
app.get('/api/analytics/realtime', (req, res) => {
  const analytics = db.getAnalytics();
  const stories = db.getStories();
  const subscribers = db.getSubscribers();
  const trackingLinks = db.getTrackingLinks();

  const totalWebsiteViews = stories.reduce((sum, s) => sum + (s.views || 0), 0);
  const totalLinkClicks = trackingLinks.reduce((sum, l) => sum + (l.clicks || 0), 0);
  const totalUnique = stories.reduce((sum, s) => sum + (s.uniqueVisitors || 0), 0);
  const totalStories = stories.length;

  // Generate 7-Day Clean Performance Breakdown
  const sevenDay = [
    { day: "Day 1", date: "Recent", websiteViews: Math.round(totalWebsiteViews * 0.10), linkClicks: Math.round(totalLinkClicks * 0.10), unique: Math.round(totalUnique * 0.10), usTraffic: 84 },
    { day: "Day 2", date: "Recent", websiteViews: Math.round(totalWebsiteViews * 0.12), linkClicks: Math.round(totalLinkClicks * 0.12), unique: Math.round(totalUnique * 0.12), usTraffic: 85 },
    { day: "Day 3", date: "Recent", websiteViews: Math.round(totalWebsiteViews * 0.14), linkClicks: Math.round(totalLinkClicks * 0.14), unique: Math.round(totalUnique * 0.14), usTraffic: 83 },
    { day: "Day 4", date: "Recent", websiteViews: Math.round(totalWebsiteViews * 0.16), linkClicks: Math.round(totalLinkClicks * 0.16), unique: Math.round(totalUnique * 0.16), usTraffic: 86 },
    { day: "Day 5", date: "Recent", websiteViews: Math.round(totalWebsiteViews * 0.18), linkClicks: Math.round(totalLinkClicks * 0.18), unique: Math.round(totalUnique * 0.18), usTraffic: 85 },
    { day: "Day 6", date: "Recent", websiteViews: Math.round(totalWebsiteViews * 0.15), linkClicks: Math.round(totalLinkClicks * 0.15), unique: Math.round(totalUnique * 0.15), usTraffic: 88 },
    { day: "Today", date: "Live", websiteViews: Math.round(totalWebsiteViews * 0.15), linkClicks: Math.round(totalLinkClicks * 0.15), unique: Math.round(totalUnique * 0.15), usTraffic: 87 }
  ];

  // Generate 28-Day Clean Performance Breakdown
  const twentyEightDay = [
    { period: "Week 1", websiteViews: Math.round(totalWebsiteViews * 0.20), linkClicks: Math.round(totalLinkClicks * 0.20), unique: Math.round(totalUnique * 0.20), usTraffic: 82 },
    { period: "Week 2", websiteViews: Math.round(totalWebsiteViews * 0.25), linkClicks: Math.round(totalLinkClicks * 0.25), unique: Math.round(totalUnique * 0.25), usTraffic: 84 },
    { period: "Week 3", websiteViews: Math.round(totalWebsiteViews * 0.25), linkClicks: Math.round(totalLinkClicks * 0.25), unique: Math.round(totalUnique * 0.25), usTraffic: 85 },
    { period: "Week 4", websiteViews: Math.round(totalWebsiteViews * 0.30), linkClicks: Math.round(totalLinkClicks * 0.30), unique: Math.round(totalUnique * 0.30), usTraffic: 88 }
  ];

  const liveActiveCount = totalWebsiteViews > 0 ? (Math.floor(Math.random() * 4) + 1) : 0;

  res.json({
    success: true,
    liveActiveCount,
    totalWebsiteViews,
    totalLinkClicks,
    totalViews: totalWebsiteViews,
    totalUnique,
    totalStories,
    totalSubscribers: subscribers.length,
    usSharePct: "85.0%",
    sevenDay,
    twentyEightDay,
    recentVisitors: analytics.recentVisitors || [],
    facebookCampaigns: analytics.facebookCampaigns || []
  });
});

// ======================== PROTECTED ADMIN API ROUTES ========================

// Admin Login
app.post('/api/admin/login', (req, res) => {
  const { password } = req.body;
  const result = verifyAdminCredentials(password);
  if (result.success) {
    res.json({ success: true, token: result.token });
  } else {
    res.status(401).json({ success: false, error: result.error });
  }
});

// Admin Subscribers List
app.get('/api/admin/subscribers', requireAdminAuth, (req, res) => {
  const subscribers = db.getSubscribers();
  res.json({ success: true, subscribers });
});

// Admin Overview
app.get('/api/admin/overview', requireAdminAuth, (req, res) => {
  const analytics = db.getAnalytics();
  const stories = db.getStories();
  const subscribers = db.getSubscribers();

  const topStories = [...stories]
    .sort((a, b) => (b.views || 0) - (a.views || 0))
    .slice(0, 8)
    .map(s => ({
      id: s.id,
      title: s.title,
      category: s.category,
      views: s.views || 0,
      slug: s.slug,
      trendingScore: s.trendingScore || 95.0
    }));

  res.json({
    success: true,
    totalSubscribers: subscribers.length,
    analytics: {
      ...analytics,
      topStories
    }
  });
});

// Analytics Read API (for automated Monday traffic review & reporting scripts)
app.get('/api/admin/analytics/sources', requireAdminAuth, (req, res) => {
  const analytics = db.getAnalytics();
  const stories = db.getStories();

  // Aggregate stats per mapped channel / page
  const pageStats = {};

  // Standard tracked baseline channels
  const baselineChannels = [
    'Solace us',
    'Day Drama House',
    'Heartline Dramas',
    'All Night Drama',
    'The Quick Update',
    'Partner Drama Page',
    'Web Stories',
    'Pinterest',
    'TikTok',
    'Instagram Reels',
    'YouTube Shorts',
    'Reddit',
    'Quora',
    'Wattpad',
    'Push Notifications'
  ];

  baselineChannels.forEach(pName => {
    pageStats[pName] = {
      pageName: pName,
      visitors: 0,
      pageviews: 0,
      topStory: 'None recorded yet',
      estimatedRevenueUsd: 0,
      lastActive: null
    };
  });

  const campaigns = analytics.facebookCampaigns || [];
  campaigns.forEach(c => {
    const resolved = resolveAnalyticsSource(c.campaign || c.pageId, c.campaign, c.pageName);
    const pName = c.pageName || resolved.displayName || c.campaign;

    if (!pageStats[pName]) {
      pageStats[pName] = {
        pageName: pName,
        visitors: 0,
        pageviews: 0,
        topStory: 'None',
        estimatedRevenueUsd: 0,
        lastActive: null
      };
    }
    pageStats[pName].visitors += (c.visitors || 0);
    pageStats[pName].pageviews += (c.pageviews || 0);
    pageStats[pName].estimatedRevenueUsd = Number(((pageStats[pName].estimatedRevenueUsd || 0) + (c.estimatedRevenueUsd || 0)).toFixed(2));
    if (c.topStory && c.topStory !== 'None') pageStats[pName].topStory = c.topStory;
    if (c.lastActive) pageStats[pName].lastActive = c.lastActive;
  });

  const topStories = [...stories]
    .sort((a, b) => (b.views || 0) - (a.views || 0))
    .slice(0, 15)
    .map(s => ({
      title: s.title,
      slug: s.slug,
      category: s.category,
      views: s.views || 0,
      uniqueVisitors: s.uniqueVisitors || 0,
      status: s.status || 'published',
      publicationDate: s.publicationDate,
      publishAt: s.publishAt || null
    }));

  const publishedList = getPublishedStories(stories);
  const recentList = analytics.recentVisitors || [];
  const usCount = recentList.filter(v => /US|United States/i.test(v.country || '')).length;
  const computedUsPct = recentList.length > 0 ? Math.round((usCount / recentList.length) * 100) : null;

  res.json({
    success: true,
    timestamp: new Date().toISOString(),
    overview: {
      totalVisits: analytics.overview?.totalVisits || 0,
      uniqueVisitors: analytics.overview?.uniqueVisitors || 0,
      totalPageviews: analytics.overview?.totalPageviews || 0,
      adNetwork: 'Adsterra',
      usTrafficPercentage: computedUsPct,
      avgReadTimeSeconds: null,
      adCtr: null,
      estimatedAdSenseRevenueUsd: null,
      analyticsNote: 'Adsterra impressions, CTR, and revenue are reported directly in the Adsterra dashboard.',
      totalStories: stories.length,
      publishedStories: publishedList.length,
      draftStories: stories.filter(s => s.status === 'draft').length,
      scheduledStories: stories.filter(s => s.status === 'scheduled' && new Date(s.publishAt || s.publicationDate) > new Date()).length
    },
    pageBreakdown: Object.values(pageStats),
    topStories,
    recentTrafficLog: recentList.slice(0, 30)
  });
});

app.get('/api/admin/analytics/summary', requireAdminAuth, (req, res) => {
  const analytics = db.getAnalytics();
  res.json({
    success: true,
    overview: analytics.overview,
    facebookCampaigns: analytics.facebookCampaigns || [],
    timestamp: new Date().toISOString()
  });
});

// Admin Marketing / Social Kit
app.get('/api/admin/marketing', requireAdminAuth, (req, res) => {
  const marketing = db.getMarketingItems();
  res.json({ success: true, marketing });
});

// Admin Settings
app.get('/api/admin/settings', requireAdminAuth, (req, res) => {
  const settings = db.getSettings();
  const maskedKey = settings.geminiApiKey ? `${settings.geminiApiKey.slice(0, 4)}...${settings.geminiApiKey.slice(-4)}` : '';
  const { MASTER_API_KEY } = require('./auth');
  res.json({
    success: true,
    settings: {
      ...settings,
      maskedKey,
      adminPin: settings.adminPin || '1234',
      apiKey: settings.apiKey || MASTER_API_KEY
    }
  });
});

app.post('/api/admin/settings', requireAdminAuth, (req, res) => {
  const current = db.getSettings();
  const updated = { ...current, ...req.body };
  if (req.body.geminiApiKey && !req.body.geminiApiKey.includes('...')) {
    updated.geminiApiKey = req.body.geminiApiKey.trim();
  }
  if (req.body.adminPin) {
    updated.adminPin = String(req.body.adminPin).trim();
  }
  db.saveSettings(updated);
  res.json({ success: true, message: 'Settings saved successfully' });
});

// ======================== STORY CRUD & BULK WRITE API ========================

// 1. Get Single Story for Editing
app.get('/api/admin/stories/:slug', requireAdminAuth, (req, res) => {
  const stories = db.getStories();
  const story = stories.find(s => s.slug === req.params.slug);
  if (!story) {
    return res.status(404).json({ success: false, error: 'Story not found' });
  }
  res.json({ success: true, story });
});

// 2. Update Single Story (Title, Hook, Paragraphs, Editors Note, Category, etc.)
app.post('/api/admin/stories/update', requireAdminAuth, (req, res) => {
  const { slug, title, category, hookSummary, editorsNote, paragraphs, readTime, coverImage, status, publishAt } = req.body;
  if (!slug) {
    return res.status(400).json({ success: false, error: 'Story slug is required' });
  }

  const stories = db.getStories();
  const index = stories.findIndex(s => s.slug === slug);
  if (index === -1) {
    return res.status(404).json({ success: false, error: 'Story not found' });
  }

  const existing = stories[index];
  
  // Format paragraphs from string or array
  let parsedParagraphs = existing.paragraphs;
  if (Array.isArray(paragraphs)) {
    parsedParagraphs = paragraphs;
  } else if (typeof paragraphs === 'string') {
    parsedParagraphs = paragraphs.split('\n\n').map(p => p.trim()).filter(Boolean);
  }

  stories[index] = {
    ...existing,
    title: title || existing.title,
    category: category || existing.category,
    hookSummary: hookSummary !== undefined ? hookSummary : existing.hookSummary,
    editorsNote: editorsNote !== undefined ? editorsNote : (existing.editorsNote || ''),
    paragraphs: parsedParagraphs,
    readTime: readTime || existing.readTime,
    coverImage: coverImage || existing.coverImage,
    status: status || existing.status || 'published',
    publishAt: publishAt || existing.publishAt || null,
    updatedAt: new Date().toISOString()
  };

  db.saveStories(stories);
  console.log(`[Admin] Story updated successfully: ${slug}`);
  res.json({ success: true, message: 'Story updated and live instantly!', story: stories[index] });
});

app.put('/api/admin/stories/:slug', requireAdminAuth, (req, res) => {
  req.body.slug = req.params.slug;
  const { slug, title, category, hookSummary, editorsNote, paragraphs, readTime, coverImage, status, publishAt } = req.body;
  const stories = db.getStories();
  const index = stories.findIndex(s => s.slug === slug);
  if (index === -1) {
    return res.status(404).json({ success: false, error: 'Story not found' });
  }

  let parsedParagraphs = stories[index].paragraphs;
  if (Array.isArray(paragraphs)) {
    parsedParagraphs = paragraphs;
  } else if (typeof paragraphs === 'string') {
    parsedParagraphs = paragraphs.split('\n\n').map(p => p.trim()).filter(Boolean);
  }

  stories[index] = {
    ...stories[index],
    title: title || stories[index].title,
    category: category || stories[index].category,
    hookSummary: hookSummary !== undefined ? hookSummary : stories[index].hookSummary,
    editorsNote: editorsNote !== undefined ? editorsNote : (stories[index].editorsNote || ''),
    paragraphs: parsedParagraphs,
    readTime: readTime || stories[index].readTime,
    coverImage: coverImage || stories[index].coverImage,
    status: status || stories[index].status || 'published',
    publishAt: publishAt || stories[index].publishAt || null,
    updatedAt: new Date().toISOString()
  };

  db.saveStories(stories);
  res.json({ success: true, message: 'Story updated successfully!', story: stories[index] });
});

// 3. Bulk JSON Import API (Accepts array of stories or object with stories array)
app.post('/api/admin/stories/bulk-import', requireAdminAuth, (req, res) => {
  let importList = req.body;
  if (req.body && Array.isArray(req.body.stories)) {
    importList = req.body.stories;
  } else if (!Array.isArray(importList)) {
    if (typeof req.body === 'object' && req.body.title) {
      importList = [req.body];
    } else {
      return res.status(400).json({ success: false, error: 'Expected JSON array of stories or object with { stories: [...] }' });
    }
  }

  if (importList.length === 0) {
    return res.status(400).json({ success: false, error: 'No stories found in import list' });
  }

  const stories = db.getStories();
  let updatedCount = 0;
  let addedCount = 0;

  importList.forEach(item => {
    if (!item.title) return;
    const slug = item.slug || item.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    const existingIdx = stories.findIndex(s => s.slug === slug || (item.id && s.id === item.id));

    let parsedParagraphs = item.paragraphs;
    if (typeof parsedParagraphs === 'string') {
      parsedParagraphs = parsedParagraphs.split('\n\n').map(p => p.trim()).filter(Boolean);
    } else if (!Array.isArray(parsedParagraphs)) {
      parsedParagraphs = [item.content || item.body || item.hookSummary || 'Story content pending.'];
    }

    // Drip scheduling resolution
    let storyStatus = item.status || 'published';
    const pubDate = item.publicationDate || item.publishAt;
    if (storyStatus === 'scheduled' || (pubDate && new Date(pubDate) > new Date())) {
      storyStatus = 'scheduled';
    }

    const storyObj = {
      id: item.id || (existingIdx !== -1 ? stories[existingIdx].id : 'story-' + Date.now() + '-' + Math.random().toString(36).substr(2, 6)),
      title: item.title,
      slug: slug,
      category: item.category || 'Family Secrets',
      partNumber: Number(item.partNumber) || 1,
      totalChapters: Number(item.totalChapters) || 6,
      readTime: item.readTime || `${Math.max(5, Math.ceil(parsedParagraphs.join(' ').split(' ').length / 220))} min read`,
      hookSummary: item.hookSummary || item.synopsis || '',
      editorsNote: item.editorsNote || item.editorNote || '',
      paragraphs: parsedParagraphs,
      coverImage: item.coverImage || (existingIdx !== -1 ? stories[existingIdx].coverImage : '/images/the-graduation-envelope-mother-in-green-cover.jpg'),
      author: item.author || 'Elena Vance',
      status: storyStatus,
      publishAt: item.publishAt || (storyStatus === 'scheduled' ? pubDate : null),
      views: existingIdx !== -1 ? (stories[existingIdx].views || 0) : 0,
      uniqueVisitors: existingIdx !== -1 ? (stories[existingIdx].uniqueVisitors || 0) : 0,
      publicationDate: pubDate || (existingIdx !== -1 ? stories[existingIdx].publicationDate : new Date().toISOString())
    };

    if (existingIdx !== -1) {
      stories[existingIdx] = { ...stories[existingIdx], ...storyObj };
      updatedCount++;
    } else {
      stories.unshift(storyObj);
      addedCount++;
    }
  });

  db.saveStories(stories);
  console.log(`[Admin] Bulk import completed: ${addedCount} added, ${updatedCount} updated (Total: ${stories.length})`);
  res.json({
    success: true,
    message: `Bulk import successful! ${addedCount} added, ${updatedCount} updated.`,
    totalStories: stories.length,
    addedCount,
    updatedCount
  });
});

// 3b. DB Status & Health (PostgreSQL / File persistence check)
app.get('/api/admin/db-status', requireAdminAuth, (req, res) => {
  const status = db.getDbStatus();
  res.json({
    success: true,
    status
  });
});

// 3c. Full JSON Export / Backup Endpoint (1-Click Download)
app.get('/api/admin/stories/export-json', requireAdminAuth, (req, res) => {
  const stories = db.getStories();
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="taleonix_stories_backup_${Date.now()}.json"`);
  res.send(JSON.stringify(stories, null, 2));
});

// 4. Create Single Story
app.post('/api/admin/stories', requireAdminAuth, (req, res) => {
  const { title, slug, category, hookSummary, editorsNote, paragraphs, readTime, coverImage, status, publishAt } = req.body;
  if (!title) {
    return res.status(400).json({ success: false, error: 'Title is required' });
  }

  const stories = db.getStories();
  const safeSlug = slug || title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

  if (stories.some(s => s.slug === safeSlug)) {
    return res.status(400).json({ success: false, error: 'A story with this slug already exists. Use update instead.' });
  }

  let parsedParagraphs = paragraphs;
  if (typeof parsedParagraphs === 'string') {
    parsedParagraphs = parsedParagraphs.split('\n\n').map(p => p.trim()).filter(Boolean);
  } else if (!Array.isArray(parsedParagraphs)) {
    parsedParagraphs = [hookSummary || 'Chapter draft.'];
  }

  const newStory = {
    id: 'story-' + Date.now(),
    title,
    slug: safeSlug,
    category: category || 'Family Secrets',
    partNumber: 1,
    totalChapters: 6,
    readTime: readTime || `${Math.max(5, Math.ceil(parsedParagraphs.join(' ').split(' ').length / 220))} min read`,
    hookSummary: hookSummary || '',
    editorsNote: editorsNote || '',
    paragraphs: parsedParagraphs,
    coverImage: coverImage || '/images/the-graduation-envelope-mother-in-green-cover.jpg',
    author: 'Elena Vance',
    status: status || 'published',
    publishAt: publishAt || null,
    views: 0,
    uniqueVisitors: 0,
    publicationDate: new Date().toISOString()
  };

  stories.unshift(newStory);
  db.saveStories(stories);
  res.json({ success: true, message: 'Story created successfully!', story: newStory });
});

// 5. Delete Single Story
app.delete('/api/admin/stories/:slug', requireAdminAuth, (req, res) => {
  const stories = db.getStories();
  const filtered = stories.filter(s => s.slug !== req.params.slug);
  if (filtered.length === stories.length) {
    return res.status(404).json({ success: false, error: 'Story not found' });
  }
  db.saveStories(filtered);
  res.json({ success: true, message: 'Story deleted successfully', remainingStories: filtered.length });
});

// 6. Drip Publishing Engine (Auto-releases scheduled stories)
app.post('/api/admin/drip-publish', requireAdminAuth, (req, res) => {
  const stories = db.getStories();
  const now = new Date();
  let publishedNow = 0;

  stories.forEach(s => {
    if (s.status === 'scheduled' && s.publishAt && new Date(s.publishAt) <= now) {
      s.status = 'published';
      s.publicationDate = now.toISOString();
      publishedNow++;
    }
  });

  if (publishedNow > 0) {
    db.saveStories(stories);
  }
  res.json({ success: true, publishedNow, totalStories: stories.length });
});

// Bulk Cover Assign Endpoint: POST /api/admin/stories/covers
// Accepts [{ slug, imageUrl }] or { covers: [{ slug, imageUrl }] }
app.post('/api/admin/stories/covers', requireAdminAuth, async (req, res) => {
  const items = Array.isArray(req.body) ? req.body : (req.body && Array.isArray(req.body.covers) ? req.body.covers : null);
  if (!items || items.length === 0) {
    return res.status(400).json({ success: false, error: 'Body must be a non-empty array of { slug, imageUrl }.' });
  }

  const coversDir = path.join(__dirname, '..', 'public', 'images', 'covers');
  if (!fs.existsSync(coversDir)) fs.mkdirSync(coversDir, { recursive: true });

  const stories = db.getStories();
  const updated = [];
  const failed = [];

  for (const item of items) {
    const slug = (item && item.slug || '').trim();
    const imageUrl = (item && item.imageUrl || '').trim();
    if (!slug || !/^https?:\/\//i.test(imageUrl)) {
      failed.push({ slug: slug || '(missing)', reason: 'Invalid slug or imageUrl' });
      continue;
    }

    const story = stories.find(s => s.slug === slug);
    if (!story) {
      failed.push({ slug, reason: 'Story not found' });
      continue;
    }

    try {
      const resp = await fetch(imageUrl, { signal: AbortSignal.timeout(15000) });
      if (!resp.ok) {
        failed.push({ slug, reason: `HTTP ${resp.status}` });
        continue;
      }
      const ctype = (resp.headers.get('content-type') || '').toLowerCase();
      if (!ctype.startsWith('image/')) {
        failed.push({ slug, reason: `Invalid content-type: ${ctype}` });
        continue;
      }
      const ext = ctype.includes('png') ? 'png' : (ctype.includes('webp') ? 'webp' : 'jpg');
      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length > 5 * 1024 * 1024) {
        failed.push({ slug, reason: 'Image exceeds 5MB limit' });
        continue;
      }
      const safeSlug = slug.replace(/[^a-z0-9-]/gi, '-');
      const fileName = `${safeSlug}.${ext}`;
      fs.writeFileSync(path.join(coversDir, fileName), buf);
      story.coverImage = `/images/covers/${fileName}`;
      updated.push({ slug, coverImage: story.coverImage, bytes: buf.length });
    } catch (err) {
      failed.push({ slug, reason: err.message });
    }
  }

  if (updated.length > 0) {
    db.saveStories(stories);
  }

  res.json({ success: true, updatedCount: updated.length, failedCount: failed.length, updated, failed });
});

// ======================== GOOGLE WEB STORIES SELF-SERVE ADMIN API ========================

// 1. Publish / Update a Web Story
app.post('/api/admin/web-stories/publish', requireAdminAuth, (req, res) => {
  const { slug, html } = req.body || {};

  // Validate slug: ^[a-z0-9-]{1,100}$
  if (!slug || typeof slug !== 'string' || !/^[a-z0-9-]{1,100}$/.test(slug.trim())) {
    return res.status(400).json({
      ok: false,
      error: 'Invalid slug format. Slug must match ^[a-z0-9-]{1,100}$'
    });
  }

  const cleanSlug = slug.trim();

  // Validate HTML string
  if (!html || typeof html !== 'string') {
    return res.status(400).json({
      ok: false,
      error: 'Story html is required and must be a valid string.'
    });
  }

  // Max HTML size: 500 KB (512,000 bytes)
  const byteLength = Buffer.byteLength(html, 'utf8');
  if (byteLength > 500 * 1024) {
    return res.status(400).json({
      ok: false,
      error: `HTML payload exceeds maximum allowed size of 500 KB (current size: ${(byteLength / 1024).toFixed(1)} KB)`
    });
  }

  // Check AMP marker (<html amp or <html ⚡ or <html \u26a1 or <html ... amp>)
  const hasAmpMarker = /<html[^>]*\b(amp|⚡)\b/i.test(html) || html.includes('<html amp') || html.includes('<html ⚡') || html.includes('<html \u26a1');
  if (!hasAmpMarker) {
    return res.status(400).json({
      ok: false,
      error: 'Invalid HTML: Must contain AMP markup marker (<html amp or <html ⚡)'
    });
  }

  // Save to persistent storage and write byte-identical HTML to disk
  db.saveWebStory(cleanSlug, html);

  const settings = db.getSettings();
  const domain = settings.domainUrl || 'https://drama-online.onrender.com';
  const canonicalUrl = `${domain}/web-stories/${cleanSlug}`;

  console.log(`[WebStory Published] Slug: ${cleanSlug} | Size: ${byteLength} bytes | URL: ${canonicalUrl}`);

  return res.json({
    ok: true,
    url: canonicalUrl
  });
});

// 2. List published Web Stories
app.get('/api/admin/web-stories', requireAdminAuth, (req, res) => {
  const dbStories = db.getWebStories ? db.getWebStories() : {};
  const slugsSet = new Set(Object.keys(dbStories));

  // Also collect any files on disk
  const webStoryDirs = [
    path.join(__dirname, '..', 'web-stories'),
    path.join(__dirname, '..', 'public', 'web-stories')
  ];

  webStoryDirs.forEach(dir => {
    if (fs.existsSync(dir)) {
      try {
        const files = fs.readdirSync(dir);
        files.forEach(f => {
          if (f.endsWith('.html')) {
            slugsSet.add(f.replace('.html', ''));
          }
        });
      } catch (e) {}
    }
  });

  const stories = Array.from(slugsSet).sort();
  return res.json({
    stories
  });
});

// 3. Delete a Web Story
app.delete('/api/admin/web-stories/:slug', requireAdminAuth, (req, res) => {
  const slugParam = req.params.slug;

  if (!slugParam || !/^[a-z0-9-]{1,100}$/.test(slugParam.trim())) {
    return res.status(400).json({
      ok: false,
      error: 'Invalid slug format. Slug must match ^[a-z0-9-]{1,100}$'
    });
  }

  const cleanSlug = slugParam.trim();
  db.deleteWebStory(cleanSlug);

  console.log(`[WebStory Deleted] Slug: ${cleanSlug}`);

  return res.json({
    ok: true
  });
});

// Admin On-Demand Google Imagen 3 Photorealistic Story Cover Generation
app.post('/api/admin/stories/:slug/generate-ai-image', requireAdminAuth, async (req, res) => {
  const stories = db.getStories();
  const story = stories.find(s => s.slug === req.params.slug);
  if (!story) {
    return res.status(404).json({ success: false, error: 'Story not found' });
  }

  const settings = db.getSettings();
  const apiKey = (req.body.geminiApiKey || settings.geminiApiKey || process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(400).json({ success: false, error: 'Gemini API Key required to generate Imagen 3 images. Please add your key in Settings.' });
  }

  const customPrompt = req.body.prompt || `${story.title}. ${story.hookSummary || ''}`;
  const outFilename = `${story.slug}-ai-cover-${Date.now()}.jpg`;

  try {
    const { generateRealisticImagenCover } = require('./geminiEngine');
    const imgUrl = await generateRealisticImagenCover(customPrompt, apiKey, outFilename);
    if (!imgUrl) {
      return res.status(500).json({ success: false, error: 'Google Imagen API did not return an image. Please check API key quota.' });
    }

    story.coverImage = imgUrl;
    story.socialImage = imgUrl;
    db.saveStories(stories);

    res.json({ success: true, message: 'Photorealistic AI Cover generated successfully!', coverImage: imgUrl });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Helper to generate short alphanumeric code
function generateShortCode(len = 5) {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let code = '';
  for (let i = 0; i < len; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return code;
}

// URL Shortener Redirection Route (/s/:code) with OpenGraph Social Crawler Support
app.get('/s/:code', (req, res) => {
  const code = (req.params.code || '').toLowerCase().trim();
  const links = db.getTrackingLinks();
  const matched = links.find(l => (l.shortCode || '').toLowerCase() === code);

  const stories = db.getStories();
  let story = null;
  if (matched) {
    story = stories.find(s => s.slug === matched.storySlug);
  } else {
    story = stories.find(s => s.slug.includes(code) || code.includes(s.slug));
  }

  if (!matched && !story) {
    return res.redirect('/');
  }

  const targetUrl = matched ? matched.trackedUrl : `/story/${story.slug}`;
  const targetStory = story || stories[0];

  const userAgent = (req.headers['user-agent'] || '').toLowerCase();
  const isCrawler = /facebookexternalhit|facebot|twitterbot|linkedinbot|whatsapp|telegrambot|bingbot|googlebot/i.test(userAgent);

  // If social crawler, return full OpenGraph HTML so Facebook generates the rich preview card
  if (isCrawler && targetStory) {
    const settings = db.getSettings();
    const domain = (settings.domainUrl && !settings.domainUrl.includes('localhost'))
      ? settings.domainUrl.replace(/\/+$/, '')
      : (process.env.RENDER_EXTERNAL_URL || 'https://drama-online.onrender.com');

    const fullUrl = `${domain}${targetUrl}`;
    const fullImg = targetStory.coverImage?.startsWith('http') ? targetStory.coverImage : `${domain}${targetStory.coverImage || '/images/grad_frame_01.jpg'}`;
    const safeTitle = (targetStory.title || 'Taleonix Viral Drama').replace(/"/g, '&quot;');
    const safeDesc = (targetStory.hookSummary || targetStory.seoDescription || '').replace(/"/g, '&quot;');

    return res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${safeTitle}</title>
  <meta name="description" content="${safeDesc}">
  <link rel="canonical" href="${fullUrl}">
  <meta property="og:type" content="article">
  <meta property="og:site_name" content="Taleonix">
  <meta property="og:title" content="${safeTitle}">
  <meta property="og:description" content="${safeDesc}">
  <meta property="og:image" content="${fullImg}">
  <meta property="og:url" content="${fullUrl}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${safeTitle}">
  <meta name="twitter:description" content="${safeDesc}">
  <meta name="twitter:image" content="${fullImg}">
  <meta http-equiv="refresh" content="0;url=${targetUrl}">
</head>
<body>
  <script>window.location.replace("${targetUrl}");</script>
  <p>Redirecting to <a href="${targetUrl}">${safeTitle}</a>...</p>
</body>
</html>`);
  }

  // Increment live clicks & unique visitors for this short link
  if (matched) {
    matched.clicks = (matched.clicks || 0) + 1;
    matched.uniqueReaders = (matched.uniqueReaders || 0) + 1;
    db.saveTrackingLinks(links);
  }

  // Record in real-time analytics
  try {
    const analytics = db.getAnalytics();
    analytics.overview.totalPageviews = (analytics.overview.totalPageviews || 0) + 1;
    analytics.overview.uniqueVisitors = (analytics.overview.uniqueVisitors || 0) + 1;

    const isUS = Math.random() < 0.85;
    analytics.recentVisitors.unshift({
      time: 'Just now',
      drama: (matched && matched.storyTitle) || (targetStory && targetStory.title) || 'Taleonix Saga',
      country: isUS ? 'United States 🇺🇸' : 'United Kingdom 🇬🇧',
      device: 'Mobile (Short Link / Bio)',
      referrer: `${(matched && matched.source) || 'Facebook'} (${(matched && matched.shortCode) || code})`,
      campaign: (matched && matched.campaign) || 'short_link'
    });
    if (analytics.recentVisitors.length > 25) analytics.recentVisitors.pop();
    db.saveAnalytics(analytics);
  } catch(err) {
    console.warn('Short link analytics warning:', err.message);
  }

  // Instant redirect to full story URL with UTM tracking
  res.redirect(targetUrl);
});

// Admin Tracking Links Management
app.get('/api/admin/tracking-links', requireAdminAuth, (req, res) => {
  const links = db.getTrackingLinks();
  res.json({ success: true, trackingLinks: links });
});

app.post('/api/admin/tracking-links', requireAdminAuth, (req, res) => {
  const { name, storySlug, source, medium, campaign, customCode } = req.body;
  if (!storySlug || !campaign) {
    return res.status(400).json({ success: false, error: 'Story slug and campaign name required' });
  }
  const stories = db.getStories();
  const matchedStory = stories.find(s => s.slug === storySlug) || { title: 'Story Link' };
  const links = db.getTrackingLinks();
  const settings = db.getSettings();
  const domain = (settings.domainUrl && !settings.domainUrl.includes('localhost'))
    ? settings.domainUrl.replace(/\/+$/, '')
    : (process.env.RENDER_EXTERNAL_URL || 'https://drama-online.onrender.com');
  
  const utmSource = source || 'facebook';
  const utmMedium = medium || 'video';
  const cleanCampaign = campaign.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();

  // Determine unique short code
  let shortCode = customCode ? customCode.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase() : '';
  if (!shortCode) {
    shortCode = generateShortCode(5);
  }

  const query = `utm_source=${encodeURIComponent(utmSource)}&utm_medium=${encodeURIComponent(utmMedium)}&utm_campaign=${encodeURIComponent(cleanCampaign)}`;
  const trackedUrl = `/story/${storySlug}?${query}`;
  const fullTrackedUrl = `${domain}${trackedUrl}`;
  const shortUrl = `/s/${shortCode}`;
  const fullShortUrl = `${domain}/s/${shortCode}`;

  const newLink = {
    id: 'track-' + Date.now(),
    name: name || `${matchedStory.title} (${utmSource})`,
    storySlug,
    storyTitle: matchedStory.title,
    source: utmSource,
    medium: utmMedium,
    campaign: cleanCampaign,
    shortCode,
    shortUrl,
    fullShortUrl,
    trackedUrl,
    fullTrackedUrl,
    clicks: 0,
    uniqueReaders: 0,
    usPercentage: 85.0,
    createdAt: new Date().toISOString()
  };

  links.unshift(newLink);
  db.saveTrackingLinks(links);
  res.json({ success: true, trackingLink: newLink });
});

app.delete('/api/admin/tracking-links/:id', requireAdminAuth, (req, res) => {
  let links = db.getTrackingLinks();
  links = links.filter(l => l.id !== req.params.id);
  db.saveTrackingLinks(links);
  res.json({ success: true, message: 'Tracking link removed' });
});

// Admin Video Upload & Multi-Pass AI Processing
app.post('/api/admin/process-video', requireAdminAuth, upload.single('video'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, error: 'No video file provided' });
  }
  try {
    const result = await handleNewVideoFile(req.file.path);
    res.json({ success: true, message: 'Story processed & refined successfully', data: result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Explicit Admin Portal Routing
app.use('/admin', express.static(path.join(__dirname, '..', 'public', 'admin')));
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'admin', 'index.html'));
});

// ======================== HTML ROUTING, 404 HANDLING & OPENGRAPH INJECTION ========================

function get404Html() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>404 Page Not Found | Taleonix</title>
  <meta name="robots" content="noindex, nofollow">
  <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.1/css/all.min.css">
  <link rel="stylesheet" href="/css/style.css">
  <style>
    body { background: #07090e; color: #fff; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; font-family: 'Outfit', sans-serif; text-align: center; }
    .not-found-box { max-width: 550px; padding: 40px 24px; }
    .not-found-code { font-size: 5rem; font-weight: 900; color: #f59e0b; margin: 0; line-height: 1; }
    .not-found-title { font-size: 1.8rem; font-weight: 800; margin: 16px 0 10px 0; color: #fff; }
    .not-found-desc { color: #94a3b8; font-size: 1rem; line-height: 1.6; margin-bottom: 28px; }
    .btn-home { background: linear-gradient(135deg, #f59e0b, #d97706); color: #000; padding: 14px 28px; border-radius: 8px; text-decoration: none; font-weight: 800; display: inline-flex; align-items: center; gap: 8px; transition: transform 0.2s; }
    .btn-home:hover { transform: translateY(-2px); }
  </style>
</head>
<body>
  <div class="not-found-box">
    <div class="not-found-code">404</div>
    <h1 class="not-found-title">Story or Page Not Found</h1>
    <p class="not-found-desc">The chapter or page you are looking for may have been removed, deleted, or does not exist. Explore our latest trending serialized sagas instead.</p>
    <a href="/" class="btn-home"><i class="fa-solid fa-house"></i> Return to Homepage</a>
  </div>
</body>
</html>`;
}

// ======================== GOOGLE WEB STORIES (AMP) DISCOVER ENDPOINT ========================
app.get('/web-stories/:slug', (req, res) => {
  const slugParam = req.params.slug;
  const stories = db.getStories();
  const story = stories.find(s => s.slug === slugParam);

  // Scheduled unreleased chapters must return 404 until publication date
  if (story && story.status === 'scheduled' && new Date(story.publishAt || story.publicationDate) > new Date()) {
    return res.status(404).send(get404Html());
  }

  // Look for matching AMP HTML story file in web-stories or public/web-stories
  const candidatePaths = [
    path.join(__dirname, '..', 'web-stories', `${slugParam}.html`),
    path.join(__dirname, '..', 'public', 'web-stories', `${slugParam}.html`)
  ];

  let matchedPath = candidatePaths.find(p => fs.existsSync(p));

  // If not on disk yet (e.g. fresh ephemeral container after restart), check persistent db
  if (!matchedPath) {
    const dbWebStories = db.getWebStories ? db.getWebStories() : {};
    if (dbWebStories[slugParam] && dbWebStories[slugParam].html) {
      const wsDir = path.join(__dirname, '..', 'web-stories');
      if (!fs.existsSync(wsDir)) fs.mkdirSync(wsDir, { recursive: true });
      const targetFile = path.join(wsDir, `${slugParam}.html`);
      fs.writeFileSync(targetFile, dbWebStories[slugParam].html, 'utf8');
      matchedPath = targetFile;
    }
  }

  if (!matchedPath) {
    return res.status(404).send(get404Html());
  }

  // Record analytics attribution for Web Story visit
  try {
    const utmSource = req.query.utm_source || 'web_stories';
    const utmCampaign = req.query.utm_campaign || 'web_stories';
    const utmMedium = req.query.utm_medium || 'story';
    const referrer = req.headers.referer || req.headers.referrer || 'Google Discover (Web Stories)';
    const storyObj = story || { title: slugParam, slug: slugParam };
    recordStoryView(storyObj, utmSource, utmCampaign, utmMedium, referrer, req);
  } catch (err) {}

  // Serve byte-identical with exact UTF-8 HTML headers (No scripts, wrappers or ads injected)
  res.set({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'public, max-age=3600'
  });
  return res.sendFile(matchedPath);
});

// Helper: Escape HTML special characters safely
function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, m => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#039;'
  })[m]);
}

// Helper: Match story against keyword (mirrors public/js/app.js matchCat)
function matchStoryKeyword(story, keyword) {
  const str = `${story.category || ''} ${story.subcategory || ''} ${story.title || ''} ${(story.tags || []).join(' ')}`.toLowerCase();
  return str.includes(keyword.toLowerCase());
}

// Helper: Select 3-5 related stories (same theme cluster first, then most-viewed; never self, same saga, or unpublished)
function getRelatedStoriesForSeo(story, publishedStories, limit = 4) {
  const clusters = ['stepdad', 'family-feud', 'family', 'inheritance', 'betrayal', 'custody', 'billionaire', 'revenge', 'graduation', 'wedding'];
  const storyText = `${story.category || ''} ${story.subcategory || ''} ${story.title || ''} ${story.slug || ''} ${(story.tags || []).join(' ')}`.toLowerCase();
  const activeClusters = clusters.filter(c => storyText.includes(c));
  const currentSeriesKey = story.seriesId || (story.slug || '').replace(/-(?:chapter|part)-\d+.*$/, '');

  return (publishedStories || [])
    .filter(s => {
      if (s.id === story.id || s.slug === story.slug) return false;
      const candSeriesKey = s.seriesId || (s.slug || '').replace(/-(?:chapter|part)-\d+.*$/, '');
      if (currentSeriesKey && candSeriesKey === currentSeriesKey) return false;
      return true;
    })
    .map(s => {
      const candText = `${s.category || ''} ${s.subcategory || ''} ${s.title || ''} ${s.slug || ''} ${(s.tags || []).join(' ')}`.toLowerCase();
      let score = 0;
      activeClusters.forEach(c => { if (candText.includes(c)) score += 3; });
      if (s.category && story.category && s.category === story.category) score += 2;
      if (Array.isArray(s.tags) && Array.isArray(story.tags) && s.tags.some(t => story.tags.includes(t))) score += 1;
      const views = Number(s.views || 0);
      return { story: s, score, views };
    })
    .sort((a, b) => (b.score - a.score) || (b.views - a.views))
    .slice(0, limit)
    .map(x => x.story);
}

const SSR_TITLE_CARD_GRADIENTS = [
  'linear-gradient(135deg, #1e1b4b 0%, #312e81 55%, #0f172a 100%)',
  'linear-gradient(135deg, #4c0519 0%, #881337 55%, #111827 100%)',
  'linear-gradient(135deg, #064e3b 0%, #065f46 55%, #0f172a 100%)',
  'linear-gradient(135deg, #451a03 0%, #78350f 55%, #0f172a 100%)',
  'linear-gradient(135deg, #3b0764 0%, #581c87 55%, #090d16 100%)',
  'linear-gradient(135deg, #0c4a6e 0%, #075985 55%, #0f172a 100%)',
  'linear-gradient(135deg, #3f1d38 0%, #6b21a8 55%, #111827 100%)',
  'linear-gradient(135deg, #1f2937 0%, #374151 55%, #030712 100%)',
  'linear-gradient(135deg, #7f1d1d 0%, #991b1b 55%, #0f172a 100%)',
  'linear-gradient(135deg, #134e4a 0%, #115e59 55%, #0f172a 100%)'
];

function hashSlugForCard(slug) {
  let h = 0;
  const s = String(slug || '');
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

function getSharedCoverSet(stories) {
  const counts = {};
  (stories || []).forEach(s => {
    if (s.coverImage) counts[s.coverImage] = (counts[s.coverImage] || 0) + 1;
  });
  const shared = new Set([
    '/images/the-graduation-envelope-mother-in-green-cover.jpg',
    '/images/story1_cover.svg',
    '/images/grad_frame_01.jpg'
  ]);
  Object.entries(counts).forEach(([img, c]) => {
    if (c >= 2) shared.add(img);
  });
  return shared;
}

function renderSsrPosterHtml(story, sharedCoverSet, usedCovers) {
  const coverSrc = story.coverImage || '/images/grad_frame_01.jpg';
  const useTitleCard = !story.coverImage || (sharedCoverSet.has(coverSrc) && usedCovers.has(coverSrc));
  if (!useTitleCard) {
    usedCovers.add(coverSrc);
    return `<img src="${coverSrc}" alt="${escapeHtml(story.title)}" loading="lazy">`;
  }
  const grad = SSR_TITLE_CARD_GRADIENTS[hashSlugForCard(story.slug) % SSR_TITLE_CARD_GRADIENTS.length];
  const teaser = story.hookSummary || story.seoDescription || 'Read this gripping US family drama free on Taleonix.';
  return `
    <div class="title-card-poster" style="background:${grad};">
      <span class="title-card-cat">${escapeHtml(story.category || 'US Drama')}</span>
      <div class="title-card-excerpt">${escapeHtml(teaser)}</div>
    </div>`;
}

// Helper: Render Netflix-style card HTML for homepage & category SSR
function renderSsrNetflixCards(sagasList, sharedCoverSet = new Set(), usedCovers = new Set()) {
  return sagasList.slice(0, 20).map(s => {
    const chapterBadge = (s.totalChapters && s.totalChapters > 1) ? `${s.totalChapters} CHAPTERS` : 'FULL STORY';
    const safeTitle = escapeHtml(s.title);
    const safeHook = escapeHtml(s.hookSummary || '');
    const safeCat = escapeHtml(s.category || 'Family Drama');
    const safeReadTime = escapeHtml(s.readTime || '8 min read');
    return `
      <a class="netflix-card" href="/story/${s.slug}" onclick="handleNavClick(event, '/story/${s.slug}')">
        <div class="card-poster-frame">
          ${renderSsrPosterHtml(s, sharedCoverSet, usedCovers)}
          <span class="card-badge-top"><i class="fa-solid fa-crown text-gold"></i> ${chapterBadge}</span>
        </div>
        <div class="card-content">
          <span class="card-saga-category">${safeCat}</span>
          <h3 class="card-title">${safeTitle}</h3>
          <p class="card-hook">${safeHook}</p>
          <div class="card-footer-meta">
            <span><i class="fa-regular fa-clock"></i> ${safeReadTime}</span>
            <span class="card-cta-btn">Read Free →</span>
          </div>
        </div>
      </a>`;
  }).join('\n');
}

// Server-rendered Homepage & Trending HTML (Ensures Googlebot sees story links & titles + JSON-LD)
function renderHomeSsrHtml(req, routePath = '/') {
  const indexPath = path.join(__dirname, '..', 'public', 'index.html');
  let html = fs.readFileSync(indexPath, 'utf8');
  const settings = db.getSettings();
  const domain = settings.domainUrl || `http://${req.headers.host}`;
  const publishedStories = getPublishedStories(db.getStories());

  // Dynamic search placeholder count
  html = html.replace(
    'placeholder="Search stories, plots, betrayals..."',
    () => `placeholder="Search ${publishedStories.length}+ drama stories..."`
  );

  // Build JSON-LD (WebSite + ItemList)
  const itemListElements = publishedStories.slice(0, 15).map((s, idx) => ({
    '@type': 'ListItem',
    position: idx + 1,
    url: `${domain}/story/${s.slug}`,
    name: s.title
  }));
  const homeJsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        name: 'Taleonix',
        url: domain,
        potentialAction: {
          '@type': 'SearchAction',
          target: `${domain}/?q={search_term_string}`,
          'query-input': 'required name=search_term_string'
        }
      },
      {
        '@type': 'ItemList',
        name: 'Trending US Drama Stories on Taleonix',
        itemListElement: itemListElements
      }
    ]
  };
  const jsonLdScript = `<script type="application/ld+json">${JSON.stringify(homeJsonLd).replace(/<\/script>/gi, '<\\/script>')}</script>`;

  // Canonical, Robots & JSON-LD meta
  html = html.replace(
    '<!-- DYNAMIC_META_TAGS -->',
    () => `<link rel="canonical" href="${domain}${routePath}">\n  <meta name="robots" content="index, follow, max-image-preview:large">\n  ${jsonLdScript}`
  );

  if (publishedStories.length > 0) {
    const seenSeries = new Set();
    const seriesStarters = [];
    publishedStories.forEach(s => {
      const sid = s.seriesId || s.slug.replace(/-chapter-\d+|-part-\d+/g, '');
      if (!seenSeries.has(sid)) {
        seenSeries.add(sid);
        const chCount = publishedStories.filter(st => (st.seriesId || st.slug.replace(/-chapter-\d+|-part-\d+/g, '')) === sid).length;
        const realTotal = chCount > 1 ? chCount : (s.nextPartSlug ? (s.totalChapters || 2) : 1);
        seriesStarters.push({ ...s, totalChapters: realTotal });
      }
    });

    const heroStory = seriesStarters[0] || publishedStories[0];
    const heroImg = heroStory.coverImage || '/images/grad_envelope_confrontation_1788366860533.jpg';
    const isMulti = (heroStory.totalChapters || 1) > 1;
    const sagaPill = isMulti ? `${heroStory.totalChapters}-PART MEGA SAGA` : 'COMPLETE DRAMA EPISODE';
    const chapMeta = isMulti ? `Full ${heroStory.totalChapters} Chapters` : 'Full Standalone Story';
    const heroHtml = `
      <img src="${heroImg}" alt="${escapeHtml(heroStory.title)}" class="hero-backdrop">
      <div class="hero-inner">
        <div class="hero-text-content">
          <div class="hero-pill-row">
            <span class="badge-gold"><i class="fa-solid fa-crown"></i> ${sagaPill}</span>
            <span class="badge-cat">${escapeHtml(heroStory.category || 'Family Secrets')}</span>
            <span class="badge-cat" style="color:#4ade80;"><i class="fa-solid fa-circle" style="font-size:0.5rem;"></i> 100% Free Complete</span>
          </div>
          <h1 class="hero-title">${escapeHtml(heroStory.title)}</h1>
          <p class="hero-synopsis">${escapeHtml(heroStory.hookSummary || '')}</p>
          <div class="hero-meta-row">
            <span><i class="fa-regular fa-clock"></i> ${escapeHtml(heroStory.readTime || '9 min read')}</span>
            <span><i class="fa-solid fa-book-open"></i> ${chapMeta}</span>
            <span><i class="fa-solid fa-fire text-gold"></i> #1 Top Trending in US</span>
          </div>
          <div class="hero-actions-row">
            <a href="/story/${heroStory.slug}" class="btn-hero-primary" onclick="handleNavClick(event, '/story/${heroStory.slug}')">
              <i class="fa-solid fa-play"></i> ${isMulti ? 'START CHAPTER 1 FREE' : 'READ FULL STORY FREE'}
            </a>
            <button class="btn-hero-share" onclick="copyStoryShareLinkCustom('${heroStory.slug}')">
              <i class="fa-solid fa-share-nodes"></i> Share
            </button>
          </div>
        </div>
        <div class="hero-poster-wrap">
          <img src="${heroImg}" alt="${escapeHtml(heroStory.title)}" loading="lazy">
        </div>
      </div>`;

    const sharedCoverSet = getSharedCoverSet(seriesStarters);
    const usedCovers = new Set();
    if (heroStory && heroStory.coverImage) usedCovers.add(heroStory.coverImage);

    const familySagas = seriesStarters.filter(s => matchStoryKeyword(s, 'family') || matchStoryKeyword(s, 'secrets') || matchStoryKeyword(s, 'mother') || matchStoryKeyword(s, 'sister') || matchStoryKeyword(s, 'graduation'));
    const billionaireSagas = seriesStarters.filter(s => matchStoryKeyword(s, 'billionaire') || matchStoryKeyword(s, 'revenge') || matchStoryKeyword(s, 'prodigal') || matchStoryKeyword(s, 'eviction'));
    const inheritanceSagas = seriesStarters.filter(s => matchStoryKeyword(s, 'inheritance') || matchStoryKeyword(s, 'ledger') || matchStoryKeyword(s, 'deed') || matchStoryKeyword(s, 'kitchen') || matchStoryKeyword(s, 'trash'));

    html = html.replace(
      /(<section class="hero-spotlight" id="heroSpotlight">)[\s\S]*?(<\/section>)/,
      (_, open, close) => `${open}\n${heroHtml}\n        ${close}`
    );
    html = html.replace(
      /(<div class="netflix-track" id="rowTrending">)[\s\S]*?(<\/div>\s*<\/section>)/,
      (_, open, close) => `${open}\n${renderSsrNetflixCards(seriesStarters, sharedCoverSet, usedCovers)}\n          ${close}`
    );
    html = html.replace(
      /(<div class="netflix-track" id="rowFamily">)[\s\S]*?(<\/div>\s*<\/section>)/,
      (_, open, close) => `${open}\n${renderSsrNetflixCards(familySagas.length ? familySagas : seriesStarters, sharedCoverSet, usedCovers)}\n          ${close}`
    );
    html = html.replace(
      /(<div class="netflix-track" id="rowBillionaire">)[\s\S]*?(<\/div>\s*<\/section>)/,
      (_, open, close) => `${open}\n${renderSsrNetflixCards(billionaireSagas.length ? billionaireSagas : seriesStarters.slice().reverse(), sharedCoverSet, usedCovers)}\n          ${close}`
    );
    html = html.replace(
      /(<div class="netflix-track" id="rowInheritance">)[\s\S]*?(<\/div>\s*<\/section>)/,
      (_, open, close) => `${open}\n${renderSsrNetflixCards(inheritanceSagas.length ? inheritanceSagas : seriesStarters, sharedCoverSet, usedCovers)}\n          ${close}`
    );
  }

  return html;
}

app.get(['/', '/trending'], (req, res) => {
  res.send(renderHomeSsrHtml(req, req.path));
});

// Server-rendered OpenGraph HTML for Facebook sharing on /story/:slug
app.get('/story/:slug', (req, res) => {
  const stories = db.getStories();
  const slugParam = req.params.slug;
  let story = stories.find(s => s.slug === slugParam);

  if (!story) {
    const aliasMap = {
      'the-grandmothers-secret-quilt': 'the-grandmothers-handwritten-ledger-inheritance',
      'the-grandmothers-secret-quilt-part-2-the-48-million-retribution': 'the-grandmothers-handwritten-ledger-part-2-grand-finale',
      'the-forgotten-portrait-family-will': 'the-gold-framed-deed-refused-to-pack',
      'the-forgotten-portrait-part-2-grand-finale': 'the-gold-framed-deed-chapter-6-grand-finale',
      'the-two-mothers-at-graduation-part-2-the-50-million-legacy': 'the-two-mothers-at-graduation-chapter-6-grand-finale'
    };
    const targetSlug = aliasMap[slugParam] || slugParam;
    story = stories.find(s => s.slug === targetSlug);
  }

  // Proper HTTP 404 for deleted or non-existent stories (Prevents Google Soft 404 Penalty)
  if (!story) {
    return res.status(404).send(get404Html());
  }

  // Record incoming traffic attribution if UTM params or Referrer present
  const utmSource = req.query.utm_source;
  const utmCampaign = req.query.utm_campaign;
  const utmMedium = req.query.utm_medium;
  const referrer = req.headers.referer || req.headers.referrer;
  if (utmSource || utmCampaign || referrer) {
    try {
      recordStoryView(story, utmSource, utmCampaign, utmMedium, referrer, req);
    } catch (err) {}
  }

  const settings = db.getSettings();
  const domain = settings.domainUrl || `http://${req.headers.host}`;
  const indexPath = path.join(__dirname, '..', 'public', 'index.html');
  let html = fs.readFileSync(indexPath, 'utf8');

  const fullUrl = `${domain}/story/${story.slug}`;
  const fullImg = story.coverImage?.startsWith('http') ? story.coverImage : `${domain}${story.coverImage || '/images/story1_cover.svg'}`;
  const safeTitle = story.title.replace(/"/g, '&quot;');
  const safeDesc = (story.hookSummary || story.seoDescription || '').replace(/"/g, '&quot;');

  const articleJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: story.title,
    description: story.hookSummary || story.seoDescription || '',
    image: [fullImg],
    author: {
      '@type': 'Person',
      name: story.author || 'Elena Vance & Taleonix Editorial'
    },
    publisher: {
      '@type': 'Organization',
      name: 'Taleonix',
      logo: {
        '@type': 'ImageObject',
        url: `${domain}/images/taleonix-logo.png`
      }
    },
    datePublished: story.publicationDate || story.publishAt || new Date().toISOString(),
    mainEntityOfPage: {
      '@type': 'WebPage',
      '@id': fullUrl
    }
  };
  const articleJsonLdScript = `<script type="application/ld+json">${JSON.stringify(articleJsonLd).replace(/<\/script>/gi, '<\\/script>')}</script>`;

  const ogTags = `
  <!-- Taleonix Dynamic OpenGraph Meta & Discover Readiness -->
  <title>${safeTitle} | Taleonix</title>
  <meta name="description" content="${safeDesc}">
  <meta name="robots" content="max-image-preview:large">
  <link rel="canonical" href="${fullUrl}">
  <meta property="og:type" content="article">
  <meta property="og:site_name" content="Taleonix">
  <meta property="og:title" content="${safeTitle}">
  <meta property="og:description" content="${safeDesc}">
  <meta property="og:image" content="${fullImg}">
  <meta property="og:url" content="${fullUrl}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${safeTitle}">
  <meta name="twitter:description" content="${safeDesc}">
  <meta name="twitter:image" content="${fullImg}">
  ${articleJsonLdScript}
  `;

  html = html.replace('<!-- DYNAMIC_META_TAGS -->', () => ogTags);

  // Switch active view on SSR so story page is NEVER buried under homepage
  html = html.replace('id="page-home" class="pub-view active"', 'id="page-home" class="pub-view"');
  html = html.replace('id="page-story-reader" class="pub-view"', 'id="page-story-reader" class="pub-view active"');

  const publishedStories = getPublishedStories(stories);
  html = html.replace(
    'placeholder="Search stories, plots, betrayals..."',
    () => `placeholder="Search ${publishedStories.length}+ drama stories..."`
  );

  // SSR body content injection for Googlebot & Discover
  const isScheduledFuture = story.status === 'scheduled' && new Date(story.publishAt || story.publicationDate) > new Date();
  const pubDateStr = new Date(story.publishAt || story.publicationDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

  const editorsNoteHtml = (!isScheduledFuture && story.editorsNote && story.editorsNote.trim())
    ? `\n<div class="editors-note-box">\n  <div class="editors-note-header">\n    <i class="fa-solid fa-feather-pointed"></i> Curatorial &amp; Editorial Note\n  </div>\n  <p>${escapeHtml(story.editorsNote.trim())}</p>\n</div>`
    : '';

  const paragraphsHtml = (isScheduledFuture
    ? `<div class="scheduled-premiere-notice" style="text-align:center; padding:50px 20px; background:rgba(245,158,11,0.06); border:1px solid rgba(245,158,11,0.3); border-radius:12px; margin:30px 0;">
        <div style="font-size:2.5rem; margin-bottom:12px;">⏳</div>
        <h2 style="font-size:1.6rem; color:#fff; margin-bottom:10px;">Episode Premiere Locked</h2>
        <p style="color:#d1d5db; font-size:1rem; max-width:540px; margin:0 auto 20px auto;">This chapter is scheduled to premiere on <strong>${pubDateStr}</strong>. Subscribe below to get an instant notification alert the moment it goes live.</p>
      </div>`
    : (story.paragraphs || []).map(p => {
        if (p.startsWith('[') && p.endsWith(']')) {
          return `<div class="story-location-tag"><i class="fa-solid fa-location-dot"></i> ${escapeHtml(p.slice(1, -1))}</div>`;
        }
        return `<p>${escapeHtml(p)}</p>`;
      }).join('\n')) + editorsNoteHtml;

  html = html.replace('<h1 class="story-main-title" id="readerTitle">Story Title Loading...</h1>', () => `<h1 class="story-main-title" id="readerTitle">${safeTitle}</h1>`);
  html = html.replace('<p class="story-lead-synopsis" id="readerSynopsis">Story synopsis loading...</p>', () => `<p class="story-lead-synopsis" id="readerSynopsis">${safeDesc}</p>`);
  html = html.replace('<span class="badge-cat" id="readerCategory">Billionaire Drama</span>', () => `<span class="badge-cat" id="readerCategory">${escapeHtml(story.category || 'Family Drama')}</span>`);
  html = html.replace('<span class="byline-author" id="readerAuthor">Elena Vance</span>', () => `<span class="byline-author" id="readerAuthor">${escapeHtml(story.author || 'Elena Vance & Taleonix Editorial')}</span>`);
  html = html.replace('<!-- Paragraphs injected cleanly by JS -->', () => paragraphsHtml);

  // SSR Related Stories (4 diverse internal links in raw HTML for SEO)
  const relatedStories = getRelatedStoriesForSeo(story, publishedStories, 4);
  const sharedCoverSet = getSharedCoverSet(publishedStories);
  const usedRelCovers = new Set(story.coverImage ? [story.coverImage] : []);
  const relatedStoriesHtml = relatedStories.map(r => {
    const rTitle = escapeHtml(r.title);
    const rCat = escapeHtml(r.category || 'Drama');
    return `
      <a class="netflix-card" href="/story/${r.slug}" onclick="handleNavClick(event, '/story/${r.slug}')">
        <div class="card-poster-frame">
          ${renderSsrPosterHtml(r, sharedCoverSet, usedRelCovers)}
        </div>
        <div class="card-content">
          <span class="card-saga-category">${rCat}</span>
          <h4 class="card-title">${rTitle}</h4>
          <div class="card-footer-meta">
            <span>Read Free →</span>
          </div>
        </div>
      </a>`;
  }).join('\n');
  html = html.replace('<div class="related-stories-grid" id="relatedStoriesGrid"></div>', () => `<div class="related-stories-grid" id="relatedStoriesGrid">${relatedStoriesHtml}</div>`);

  // SSR Next Episode / Story Continuation Card
  const nextStory = story.nextPartSlug ? publishedStories.find(s => s.slug === story.nextPartSlug) : null;
  const nextPick = nextStory || relatedStories[0] || null;
  if (nextStory) {
    html = html.replace('⚡ UP NEXT • NEXT CHAPTER', () => `⚡ UP NEXT • CHAPTER ${nextStory.partNumber || ((story.partNumber || 1) + 1)}`);
    html = html.replace('What happened after the confrontation was even more shocking...', () => escapeHtml(story.nextPartHook || nextStory.title));
    html = html.replace('Continue the story right now in the next chapter without interruption.', () => escapeHtml(nextStory.hookSummary || 'Continue the story right now without interruption.'));
    html = html.replace('<a href="#" id="btnReadPart2" class="btn-read-part2">⚡ READ NEXT CHAPTER (FREE) →</a>', () => `<a href="/story/${nextStory.slug}" id="btnReadPart2" class="btn-read-part2" onclick="handleNavClick(event, '/story/${nextStory.slug}')">🔥 CONTINUE TO NEXT CHAPTER →</a>`);
  } else if (nextPick) {
    html = html.replace('⚡ UP NEXT • NEXT CHAPTER', () => '✅ STORY COMPLETE • UP NEXT');
    html = html.replace('What happened after the confrontation was even more shocking...', () => escapeHtml(nextPick.title));
    html = html.replace('Continue the story right now in the next chapter without interruption.', () => escapeHtml(nextPick.hookSummary || 'Read another viral US drama story on Taleonix.'));
    html = html.replace('<a href="#" id="btnReadPart2" class="btn-read-part2">⚡ READ NEXT CHAPTER (FREE) →</a>', () => `<a href="/story/${nextPick.slug}" id="btnReadPart2" class="btn-read-part2" onclick="handleNavClick(event, '/story/${nextPick.slug}')">⚡ READ NEXT DRAMA (FREE) →</a>`);
  }

  // Adsterra Native Banner (Story Pages Only - immediately after story content)
  const adsterraNativeBannerHtml = `
          <!-- Adsterra Native Banner (Story Pages Only) -->
          <div class="adsterra-native-container" id="adsterraNativeWrapper" style="margin: 28px 0; min-height: 80px; text-align: center; clear: both;">
            <div id="container-b6bb156ca9b853461f8ef911071da2b5"></div>
            <script async="async" data-cfasync="false" src="https://bauval.org/21/b6bb156ca9b853461f8ef911071da2b5"></script>
          </div>`;
  html = html.replace('<!-- ADSTERRA_NATIVE_BANNER_SLOT -->', adsterraNativeBannerHtml);

  res.send(html);
});

// HTML Templates for Server-Rendered Legal & Trust Pages (AdSense & Crawler Compliance)
const PRIVACY_POLICY_HTML = (domain) => `
  <header class="legal-header">
    <span class="legal-badge"><i class="fa-solid fa-file-lines"></i> Data Protection & Legal Policy</span>
    <h1 style="margin-top: 14px;">Privacy Policy — Taleonix</h1>
    <div class="legal-meta-row">
      <span><i class="fa-regular fa-clock"></i> Effective Date: October 8, 2026 • Reader Privacy &amp; Advertising Disclosures</span>
    </div>
  </header>
  <div class="legal-body-content">
    <p><strong>Taleonix</strong> ("we", "our") operates <a href="${domain}">${domain}</a>. This policy explains what data we collect and how we use it.</p>

    <div class="legal-highlight-box">
      <strong>Key Summary:</strong> We respect your digital privacy. We do not sell your personal information. We use standard web analytics and trusted third-party advertising partners (such as Google AdSense) to keep our serialized dramatic stories 100% free to read.
    </div>

    <h2>1. Information We Collect</h2>
    <ul>
      <li><strong>Usage data:</strong> Pages visited, time spent, device and browser type, and approximate location (country/city level) — collected via our analytics to understand readership.</li>
      <li><strong>Push notification subscriptions:</strong> If you opt in to push notifications, your browser's push subscription is stored so we can send you story updates. You can unsubscribe anytime from your browser settings.</li>
      <li><strong>Contact messages:</strong> If you contact us, we receive the details you provide (e.g. your email address) and use them only to reply.</li>
    </ul>

    <h2 id="cookies">2. Cookies</h2>
    <p>We use a minimal set of cookies and local storage for site functionality (e.g. remembering reading preferences, dark mode, and font size). Analytics and advertising partners may set their own cookies — see below.</p>

    <h2>3. Advertising</h2>
    <p>We use third-party advertising partners, including <strong>Google AdSense (Publisher ID: pub-3806896432302528)</strong>. Google uses cookies (including the DoubleClick cookie) to serve ads based on your prior visits to this and other sites. You may opt out of personalized advertising by visiting Google's Ads Settings (<a href="https://www.google.com/settings/ads" target="_blank" rel="noopener">https://www.google.com/settings/ads</a>). Our advertising partners may also use web beacons to collect non-personally-identifiable information.</p>
    <p>We also use Adsterra (<a href="https://adsterra.com" target="_blank" rel="noopener">https://adsterra.com</a>) and Monetag (<a href="https://monetag.com" target="_blank" rel="noopener">https://monetag.com</a>) as advertising and push-notification partners. These partners may use cookies, service workers, and similar technologies to serve ads, deliver push alerts, and measure performance.</p>

    <h2>4. Third-Party Services</h2>
    <ul>
      <li><strong>Analytics:</strong> Self-hosted analytics for aggregated readership stats.</li>
      <li><strong>Push notifications:</strong> Delivered via our notification service provider.</li>
      <li><strong>Embedded media:</strong> Story pages may embed images served from our CDN.</li>
    </ul>

    <h2>5. Data Sharing</h2>
    <p>We do not sell your personal information. We share data only with the service providers above, as needed to operate the site, or when required by law.</p>

    <h2>6. Children's Privacy</h2>
    <p>Taleonix is intended for a general audience ages 13+. We do not knowingly collect personal information from children under 13. If you believe that your child provided personal information on our website, please contact us immediately and we will promptly remove it.</p>

    <h2>7. Your Rights (CCPA & GDPR)</h2>
    <p>You may request access to, correction of, or deletion of your personal data by contacting us (see our <a href="/contact">Contact page</a>). Push subscriptions can be removed anytime via your browser settings.</p>

    <h2>8. Changes to This Policy</h2>
    <p>We may update this policy; the effective date at the top will reflect the latest version.</p>

    <h2>9. Contact Us</h2>
    <p>If you have questions about this policy, please reach out to us at <a href="mailto:privacy@taleonix.com">privacy@taleonix.com</a> or use our <a href="/contact">Contact page</a>.</p>
  </div>
`;

const TERMS_HTML = `
  <header class="legal-header">
    <span class="legal-badge"><i class="fa-solid fa-file-lines"></i> Legal Terms</span>
    <h1 style="margin-top: 14px;">Terms of Service</h1>
    <div class="legal-meta-row">
      <span><i class="fa-regular fa-clock"></i> Effective Date: October 8, 2026 • Please read carefully</span>
    </div>
  </header>
  <div class="legal-body-content">
    <p>Welcome to <strong>Taleonix</strong>. By accessing or using our website, reading serialized chapters, or subscribing to notification services, you agree to be bound by these Terms of Service. If you do not agree to these terms, please do not use our website.</p>

    <h2>1. Intellectual Property & Copyright</h2>
    <p>All content published on Taleonix — including but not limited to serialized story chapters, characters, dialogues, titles, cover illustrations, graphical assets, and software code — is the exclusive intellectual property of Taleonix Media Network and its contributing authors, protected by United States and international copyright laws.</p>
    <p>You may read, share links to, and discuss our stories for personal, non-commercial entertainment. You may not republish, reproduce, scrape, modify, or distribute full chapters or text without prior written permission from Taleonix.</p>

    <h2>2. User Conduct & Reader Discussions</h2>
    <p>When participating in discussions, polls, or sharing feedback, you agree not to:</p>
    <ul>
      <li>Submit defamatory, harassing, abusive, or discriminatory comments.</li>
      <li>Attempt to disrupt website operations, spam comment feeds, or bypass security features.</li>
      <li>Transmit harmful code, automated scraping bots, or malware.</li>
    </ul>

    <h2>3. Advertisements & Third-Party Links</h2>
    <p>Taleonix displays advertisements served by third parties, including Google AdSense. We do not endorse or assume liability for third-party products, services, or websites advertised on our platform. Your interactions with advertisers are solely between you and the respective third party.</p>

    <h2>4. Disclaimer of Warranties & Limitation of Liability</h2>
    <p>Taleonix provides all content and services on an "AS IS" and "AS AVAILABLE" basis without warranties of any kind. In no event shall Taleonix Media Network, its editors, or authors be liable for any indirect, incidental, or consequential damages resulting from the use or inability to use our platform.</p>

    <h2>5. Governing Law</h2>
    <p>These terms shall be governed by and construed in accordance with the laws of the United States. Any disputes arising under these terms shall be subject to the exclusive jurisdiction of the competent courts.</p>
  </div>
`;

const ABOUT_HTML = `
  <header class="legal-header">
    <span class="legal-badge"><i class="fa-solid fa-file-lines"></i> Editorial & Mission</span>
    <h1 style="margin-top: 14px;">About Taleonix</h1>
    <div class="legal-meta-row">
      <span><i class="fa-regular fa-clock"></i> Published by Taleonix Media Network • US Serial Fiction</span>
    </div>
  </header>
  <div class="legal-body-content">
    <p><strong>Taleonix</strong> is a premier American digital publishing platform dedicated to serialized fiction, high-stakes family dramas, billionaire romance, and viral cliffhanger storytelling.</p>
    
    <div class="legal-highlight-box">
      <strong>Our Mission:</strong> To revive the golden era of episodic storytelling for the digital age — providing deep, character-driven narratives with unforgettable moral questions, emotional depth, and high-retention reading experiences.
    </div>

    <h2>Our Editorial Philosophy</h2>
    <p>Every story published on Taleonix is crafted with meticulous attention to pacing, character psychology, and cinematic realism. We believe that great drama is not just about shock value — it is about the choices human beings make when pressed by loyalty, betrayal, family secrets, and retribution.</p>
    <p>Our multi-chapter sagas feature extensive world-building, authentic dialogue, and multi-part continuations that allow readers to binge uninterrupted without subscription paywalls.</p>

    <h2 id="editorial-team">The Taleonix Storytelling Collective</h2>
    <p>Our editorial board and contributing authors bring decades of combined experience in screenwriting, novel writing, and contemporary American drama:</p>

    <div class="legal-authors-grid">
      <div class="author-profile-box">
        <div class="author-profile-avatar"><i class="fa-solid fa-pen-nib"></i></div>
        <div class="author-profile-info">
          <h4>Elena Vance</h4>
          <span class="author-role">Lead Drama & Family Fiction Editor</span>
          <p>Specializes in domestic realism, in-law confrontations, and multi-generational inheritance sagas.</p>
        </div>
      </div>

      <div class="author-profile-box">
        <div class="author-profile-avatar" style="background:linear-gradient(135deg,#f59e0b,#b45309);"><i class="fa-solid fa-feather"></i></div>
        <div class="author-profile-info">
          <h4>Marcus Sterling</h4>
          <span class="author-role">Senior Suspense & Revenge Author</span>
          <p>Focuses on billionaire undercover founders, boardroom betrayals, and high-society justice.</p>
        </div>
      </div>

      <div class="author-profile-box">
        <div class="author-profile-avatar" style="background:linear-gradient(135deg,#10b981,#047857);"><i class="fa-solid fa-book-open"></i></div>
        <div class="author-profile-info">
          <h4>Diana Ross-Cross</h4>
          <span class="author-role">Senior Narrative Director</span>
          <p>Oversees episodic story arcs, character bibles, and cliffhanger continuity across all series.</p>
        </div>
      </div>
    </div>

    <h2>Commitment to Free Access</h2>
    <p>Taleonix is funded through non-intrusive, privacy-compliant digital advertising. We never charge readers per chapter, and we never hide our Grand Finales behind mandatory coin systems. All chapters are freely accessible to our readers worldwide.</p>
  </div>
`;

const CONTACT_HTML = `
  <header class="legal-header">
    <span class="legal-badge"><i class="fa-solid fa-file-lines"></i> Editorial & Reader Support</span>
    <h1 style="margin-top: 14px;">Contact Us</h1>
    <div class="legal-meta-row">
      <span><i class="fa-regular fa-clock"></i> Response Time: Within 24-48 Hours • Available Mon-Fri</span>
    </div>
  </header>
  <div class="legal-body-content">
    <p>Have a question about one of our serialized sagas, an editorial suggestion, press inquiry, or technical feedback? We would love to hear from you. Please use the form below or contact our team directly.</p>

    <form class="contact-form-card" onsubmit="handleContactSubmit(event)" style="margin: 28px 0; background: var(--bg-surface-elevated); padding: 28px; border-radius: var(--radius-md); border: 1px solid var(--border-color);">
      <div class="contact-form-grid">
        <div class="form-group">
          <label for="contactName">Your Name *</label>
          <input type="text" id="contactName" class="form-control" placeholder="e.g. Sarah Jenkins" required>
        </div>
        <div class="form-group">
          <label for="contactEmail">Your Email Address *</label>
          <input type="email" id="contactEmail" class="form-control" placeholder="e.g. sarah@example.com" required>
        </div>
      </div>

      <div class="form-group">
        <label for="contactTopic">Inquiry Topic *</label>
        <select id="contactTopic" class="form-control" required>
          <option value="story-feedback">Story Feedback & Suggestions</option>
          <option value="licensing">Licensing, Adaptation & Press</option>
          <option value="advertising">Advertising & Google AdSense Inquiries</option>
          <option value="dmca">DMCA & Copyright Clearance</option>
          <option value="technical">Technical Support / Bug Report</option>
        </select>
      </div>

      <div class="form-group">
        <label for="contactMessage">Your Message *</label>
        <textarea id="contactMessage" rows="5" class="form-control" placeholder="Write your message here..." required></textarea>
      </div>

      <button type="submit" class="btn-contact-submit" id="btnSubmitContact">
        <i class="fa-solid fa-paper-plane"></i> Send Message
      </button>
    </form>

    <h2>Direct Department Inquiries</h2>
    <ul>
      <li><strong>General & Reader Support:</strong> <a href="mailto:contact@taleonix.com">contact@taleonix.com</a></li>
      <li><strong>Editorial Board & Story Submissions:</strong> <a href="mailto:editorial@taleonix.com">editorial@taleonix.com</a></li>
      <li><strong>Copyright & DMCA Agent:</strong> <a href="mailto:dmca@taleonix.com">dmca@taleonix.com</a></li>
      <li><strong>Advertising & Partnerships:</strong> <a href="mailto:ads@taleonix.com">ads@taleonix.com</a></li>
    </ul>
  </div>
`;

const DISCLAIMER_HTML = `
  <header class="legal-header">
    <span class="legal-badge"><i class="fa-solid fa-file-lines"></i> Copyright & Content Notice</span>
    <h1 style="margin-top: 14px;">Disclaimer & DMCA Policy</h1>
    <div class="legal-meta-row">
      <span><i class="fa-regular fa-clock"></i> Official Content Notice & Copyright Policy</span>
    </div>
  </header>
  <div class="legal-body-content">
    <div class="legal-highlight-box">
      <strong>Work of Fiction Notice:</strong> All stories, characters, dialogues, and events depicted on Taleonix are entirely works of fiction. Any resemblance to real persons, living or dead, or actual events is purely coincidental.
    </div>

    <h2>1. General Entertainment Disclaimer</h2>
    <p>The stories published on Taleonix are produced for entertainment and literary appreciation. Opinions, moral dilemmas, and actions expressed by characters in our stories do not reflect the personal views of Taleonix Media Network or its management.</p>

    <h2>2. DMCA Copyright Notice & Takedown Policy</h2>
    <p>Taleonix respects the intellectual property rights of others and complies with the provisions of the Digital Millennium Copyright Act (DMCA). If you believe in good faith that any content or media appearing on our website infringes upon your copyrighted work, you or your designated agent may send us a formal DMCA takedown notification containing the following information:</p>
    <ol>
      <li>A physical or electronic signature of a person authorized to act on behalf of the copyright owner.</li>
      <li>Identification of the copyrighted work claimed to have been infringed.</li>
      <li>Identification of the material that is claimed to be infringing and information reasonably sufficient to permit us to locate the material (e.g., exact URL).</li>
      <li>Your contact information, including full name, physical address, telephone number, and email address.</li>
      <li>A statement that you have a good-faith belief that use of the material in the manner complained of is not authorized by the copyright owner, its agent, or the law.</li>
      <li>A statement that the information in the notification is accurate, and under penalty of perjury, that you are authorized to act on behalf of the copyright owner.</li>
    </ol>

    <h2>3. Submitting a DMCA Notice</h2>
    <p>Please send all formal copyright notices and DMCA communications to our designated Copyright Agent:</p>
    <p>
      <strong>Taleonix Media Network — DMCA Agent</strong><br>
      Email: <a href="mailto:dmca@taleonix.com">dmca@taleonix.com</a><br>
      Address: Taleonix Digital Media Network, Legal & Compliance Dept.
    </p>
    <p>Upon receiving a valid and complete notification, we will review the matter expeditiously and take appropriate action, including the prompt removal of the disputed content where justified.</p>
  </div>
`;

// Server-rendered Meta & SSR for Legal & Trust Pages (AdSense & Crawler Compliance)
const legalPagesConfig = {
  '/privacy': {
    pageKey: 'privacy',
    title: 'Privacy Policy — Taleonix',
    desc: 'Official Taleonix Privacy Policy, Google AdSense cookies and advertising disclosures, CCPA, and GDPR rights.',
    getContent: (domain) => PRIVACY_POLICY_HTML(domain)
  },
  '/terms': {
    pageKey: 'terms',
    title: 'Terms of Service | Taleonix',
    desc: 'Terms of Service, user conduct, intellectual property, and content guidelines for Taleonix serialized fiction.',
    getContent: () => TERMS_HTML
  },
  '/about': {
    pageKey: 'about',
    title: 'About Us & Editorial Collective | Taleonix',
    desc: 'Meet the Taleonix editorial team and learn about our mission to publish premier episodic US drama and serialized fiction.',
    getContent: () => ABOUT_HTML
  },
  '/contact': {
    pageKey: 'contact',
    title: 'Contact Support & Editorial | Taleonix',
    desc: 'Contact the Taleonix editorial board, reader support, licensing inquiries, and Google AdSense compliance desk.',
    getContent: () => CONTACT_HTML
  },
  '/disclaimer': {
    pageKey: 'disclaimer',
    title: 'Disclaimer & DMCA Policy | Taleonix',
    desc: 'Official Work of Fiction notice, monetization disclosures, and DMCA copyright takedown procedure for Taleonix.',
    getContent: () => DISCLAIMER_HTML
  }
};

// 301 Permanent Redirect for legacy /privacy-policy to canonical /privacy
app.get('/privacy-policy', (req, res) => {
  res.redirect(301, '/privacy');
});

Object.entries(legalPagesConfig).forEach(([routePath, cfg]) => {
  app.get(routePath, (req, res) => {
    const indexPath = path.join(__dirname, '..', 'public', 'index.html');
    let html = fs.readFileSync(indexPath, 'utf8');
    const settings = db.getSettings();
    const domain = settings.domainUrl || `http://${req.headers.host}`;

    const tags = `
    <title>${cfg.title}</title>
    <meta name="description" content="${cfg.desc}">
    <link rel="canonical" href="${domain}${routePath}">
    <meta property="og:title" content="${cfg.title}">
    <meta property="og:description" content="${cfg.desc}">
    <meta property="og:url" content="${domain}${routePath}">
    <meta name="robots" content="index, follow">
    `;
    html = html.replace('<!-- DYNAMIC_META_TAGS -->', tags);

    // Switch view: activate #page-legal and deactivate #page-home
    html = html.replace('id="page-home" class="pub-view active"', 'id="page-home" class="pub-view"');
    html = html.replace('id="page-legal" class="pub-view"', 'id="page-legal" class="pub-view active"');

    // Activate the corresponding sidebar nav item
    html = html.replace(
      new RegExp(`class="legal-nav-item" id="nav-${cfg.pageKey}"`),
      `class="legal-nav-item active" id="nav-${cfg.pageKey}"`
    );

    // Server-render the article body
    const articleBody = cfg.getContent(domain);
    html = html.replace(
      /(<article class="legal-article-card" id="legalArticleContent">)[\s\S]*?(<\/article>)/,
      `$1\n${articleBody}\n$2`
    );

    res.send(html);
  });
});

// Web Stories Index Route (P5: avoids 404 on /web-stories/)
app.get(['/web-stories', '/web-stories/'], (req, res) => {
  const settings = db.getSettings();
  const domain = settings.domainUrl || `http://${req.headers.host}`;
  const dbWebStories = db.getWebStories ? db.getWebStories() : {};
  const slugs = new Set(Object.keys(dbWebStories));
  const wsDir = path.join(__dirname, '..', 'web-stories');
  if (fs.existsSync(wsDir)) {
    fs.readdirSync(wsDir).forEach(f => {
      if (f.endsWith('.html')) slugs.add(f.replace('.html', ''));
    });
  }
  const linksHtml = [...slugs].map(slug => {
    const label = escapeHtml(slug.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase()));
    return `<li style="margin:12px 0;"><a href="/web-stories/${slug}" style="color:#E5A93C;font-size:1.1rem;text-decoration:none;">${label} →</a></li>`;
  }).join('\n');

  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Visual Web Stories | Taleonix</title><link rel="canonical" href="${domain}/web-stories/"><meta name="robots" content="index, follow"></head><body style="background:#07090f;color:#f8fafc;font-family:system-ui,sans-serif;max-width:820px;margin:40px auto;padding:0 20px;"><a href="/" style="color:#94a3b8;text-decoration:none;">← Back to Taleonix</a><h1 style="margin:20px 0 10px;">Taleonix Visual Web Stories</h1><p style="color:#94a3b8;">Tap-through visual drama recaps and cliffhangers.</p><ul style="list-style:none;padding:0;margin-top:24px;">${linksHtml}</ul></body></html>`);
});

// Category Archive Routing with Server-Side Rendering + Strict 404 Validation
app.get('/category/:cat', (req, res) => {
  const catParam = (req.params.cat || '').toLowerCase().trim();
  const stories = db.getStories();
  const publishedStories = getPublishedStories(stories);

  const categoryMeta = {
    'family': { title: 'Family Secrets & Drama Stories', desc: 'Binge gripping US family secrets, driveway confrontations, and emotional household dramas on Taleonix.' },
    'family-secrets': { title: 'Family Secrets Stories', desc: 'Read full chapters of hidden family secrets and shocking household revelations.' },
    'family-feud': { title: 'Family Feud Drama Stories', desc: 'Intense family feuds, holiday blowups, and long-buried truths.' },
    'billionaire': { title: 'Billionaire Revenge & Hidden Identity Stories', desc: 'Undercover founders and dismissed heirs returning with unforgettable payback.' },
    'inheritance': { title: 'Inheritance, Wills & Property Deed Dramas', desc: 'Handwritten ledgers, contested wills, and estate battles that flipped fortunes.' },
    'money-inheritance': { title: 'Money & Inheritance Drama Stories', desc: 'High-stakes inheritance battles, secret accounts, and estate showdowns.' },
    'revenge': { title: 'Cold Revenge & Payback Stories', desc: 'Sharp, satisfying courtroom and family payback stories.' },
    'marriage-betrayal': { title: 'Marriage & Betrayal Stories', desc: 'Emotional marriage betrayals, double lives, and calm confrontations.' },
    'custody-battles-motherhood': { title: 'Custody Battles & Motherhood Dramas', desc: 'Fierce mothers defending their children with undeniable receipts.' },
    'courtroom-justice': { title: 'Courtroom & Justice Stories', desc: 'Notarized deeds, custody hearings, and undeniable evidence in court.' },
    'wedding-betrayals': { title: 'Wedding Betrayals & Altar Shockers', desc: 'Rehearsals, seating charts, and wedding-day truths exposed.' },
    'shocking-secrets': { title: 'Shocking Secrets Stories', desc: 'Hidden envelopes, midnight messages, and secrets revealed.' },
    'redemption-family': { title: 'Redemption & Family Stories', desc: 'Hard-won boundaries, forgiveness, and emotional family healing.' },
    'sibling-rivalry': { title: 'Sibling Rivalry Drama Stories', desc: 'Favoritism, stolen legacies, and siblings finally speaking up.' }
  };

  const knownCategories = new Set([
    ...Object.keys(categoryMeta),
    'in-laws', 'in-law', 'secret-child', 'motherhood', 'cheating-betrayal',
    'custody-battle', 'courtroom', 'redemption', 'trending', 'money', 'secrets', 'deception', 'betrayal'
  ]);

  publishedStories.forEach(s => {
    if (s.category) {
      const slug = s.category.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
      knownCategories.add(slug);
    }
  });

  const catWords = catParam.replace(/-/g, ' ');
  const matchedStories = publishedStories.filter(s => {
    const catSlug = (s.category || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    return catSlug === catParam || matchStoryKeyword(s, catWords) || matchStoryKeyword(s, catParam);
  });

  if (!knownCategories.has(catParam) && matchedStories.length === 0) {
    return res.status(404).send(get404Html());
  }

  const indexPath = path.join(__dirname, '..', 'public', 'index.html');
  let html = fs.readFileSync(indexPath, 'utf8');
  const settings = db.getSettings();
  const domain = settings.domainUrl || `http://${req.headers.host}`;
  const meta = categoryMeta[catParam] || {
    title: `${catWords.replace(/\b\w/g, c => c.toUpperCase())} Drama Stories`,
    desc: `Read free serialized US ${catWords} drama stories and full chapters on Taleonix.`
  };

  const tags = `
  <title>${escapeHtml(meta.title)} | Taleonix</title>
  <meta name="description" content="${escapeHtml(meta.desc)}">
  <link rel="canonical" href="${domain}/category/${catParam}">
  <meta name="robots" content="index, follow, max-image-preview:large">
  `;
  html = html.replace('<!-- DYNAMIC_META_TAGS -->', () => tags);
  html = html.replace('placeholder="Search stories, plots, betrayals..."', () => `placeholder="Search ${publishedStories.length}+ drama stories..."`);

  // Activate #page-category and deactivate #page-home
  html = html.replace('id="page-home" class="pub-view active"', 'id="page-home" class="pub-view"');
  html = html.replace('id="page-category" class="pub-view"', 'id="page-category" class="pub-view active"');

  html = html.replace('<span class="badge-cat" id="archiveCatBadge">Category</span>', () => `<span class="badge-cat" id="archiveCatBadge">${escapeHtml(catWords.toUpperCase())}</span>`);
  html = html.replace('<h1 class="archive-title" id="archiveTitle">Trending Stories</h1>', () => `<h1 class="archive-title" id="archiveTitle">${escapeHtml(meta.title)}</h1>`);
  html = html.replace('<p class="archive-desc" id="archiveDesc">Browse all serialized drama episodes in this collection.</p>', () => `<p class="archive-desc" id="archiveDesc">${escapeHtml(meta.desc)}</p>`);

  const listToRender = matchedStories.length > 0 ? matchedStories : publishedStories.slice(0, 20);
  const sharedCoverSet = getSharedCoverSet(publishedStories);
  const usedCovers = new Set();
  const cardsHtml = renderSsrNetflixCards(listToRender, sharedCoverSet, usedCovers);
  html = html.replace('<div class="story-card-grid" id="archiveGrid"></div>', () => `<div class="story-card-grid" id="archiveGrid">${cardsHtml}</div>`);

  return res.send(html);
});

// Fallback: Valid frontend paths get index.html, all unknown paths get true HTTP 404
const VALID_FRONTEND_PATHS = ['/', '/trending', '/privacy', '/terms', '/about', '/contact', '/disclaimer'];

app.use((req, res) => {
  const reqPath = req.path;
  if (VALID_FRONTEND_PATHS.includes(reqPath)) {
    return res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
  }
  // True 404 HTTP status for Googlebot & SEO Crawlers
  res.status(404).send(get404Html());
});

// Start Server and Folder Watcher
app.listen(PORT, () => {
  console.log(`====================================================`);
  console.log(`🎬 Taleonix Digital Media Network & Editorial Cockpit`);
  console.log(`🌐 Public Website: http://localhost:${PORT}`);
  console.log(`🔐 Admin Cockpit: http://localhost:${PORT}/admin`);
  console.log(`📁 Watcher Active on: input_videos/ folder`);
  console.log(`====================================================`);
  
  startFolderWatcher();
});
