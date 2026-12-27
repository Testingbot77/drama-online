/**
 * Taleonix • Premier US Drama Stories & Digital Media Network
 * Frictionless Netflix Streaming Homepage & Kindle Reading Architecture
 */

let allPubStories = [];
let currentViewingStory = null;
let activeSpeechUtterance = null;
let isNarrating = false;

document.addEventListener('DOMContentLoaded', () => {
  initPubPreferences();
  setupReadingProgress();
  checkCookieConsent();
  handleClientRouting();
  loadPublicStories();
  checkAdblock();
  window.addEventListener('popstate', handleClientRouting);
});

// ================= READING PROGRESS BAR =================
function setupReadingProgress() {
  window.addEventListener('scroll', () => {
    const readerView = document.getElementById('page-story-reader');
    const progressBar = document.getElementById('readingProgressBar');
    if (!readerView || !progressBar) return;

    if (readerView.classList.contains('active')) {
      const winScroll = document.documentElement.scrollTop || document.body.scrollTop;
      const height = document.documentElement.scrollHeight - document.documentElement.clientHeight;
      const scrolled = height > 0 ? (winScroll / height) * 100 : 0;
      progressBar.style.width = Math.min(100, Math.max(0, scrolled)) + '%';
    } else {
      progressBar.style.width = '0%';
    }
  });
}

// ================= HORIZONTAL CAROUSEL SCROLLER =================
function scrollTrack(trackId, direction) {
  const track = document.getElementById(trackId);
  if (track) {
    const scrollAmount = track.clientWidth * 0.75;
    track.scrollBy({ left: direction * scrollAmount, behavior: 'smooth' });
  }
}

function scrollToRows() {
  const target = document.getElementById('sectionTrending');
  if (target) target.scrollIntoView({ behavior: 'smooth' });
}

// ================= CLIENT ROUTING =================
function handleClientRouting() {
  const path = window.location.pathname;

  if (path.startsWith('/story/')) {
    const slug = path.replace('/story/', '').split('?')[0];
    showStoryReader(slug);
  } else if (path.startsWith('/category/')) {
    const cat = path.replace('/category/', '').split('?')[0];
    showCategoryArchive(cat);
  } else if (path === '/trending') {
    showCategoryArchive('trending');
  } else if (['/about', '/contact', '/privacy', '/privacy-policy', '/terms', '/disclaimer'].includes(path)) {
    const rawKey = path.replace('/', '').split('#')[0];
    const pageKey = (rawKey === 'privacy-policy') ? 'privacy' : rawKey;
    showLegalPage(pageKey);
  } else {
    showHomePage();
  }
}

function handleNavClick(e, path) {
  if (e) e.preventDefault();
  if (path !== window.location.pathname) {
    window.history.pushState({}, '', path);
  }
  handleClientRouting();
  window.scrollTo({ top: 0, behavior: 'smooth' });

  // Close mobile drawer if open
  const drawer = document.getElementById('mobileDrawer');
  if (drawer) drawer.classList.remove('open');
}

function toggleMobileNav() {
  const drawer = document.getElementById('mobileDrawer');
  if (drawer) drawer.classList.toggle('open');
}

// ================= DATA FETCHING =================
async function loadPublicStories() {
  try {
    const res = await fetch('/api/stories');
    const data = await res.json();
    if (data.success && data.stories) {
      allPubStories = data.stories;
      const searchInput = document.getElementById('siteSearchInput');
      if (searchInput && allPubStories.length > 0) {
        searchInput.placeholder = `Search ${allPubStories.length}+ drama stories...`;
      }
      handleClientRouting();
    }
  } catch (err) {
    console.error('Error loading stories:', err);
  }
}

const TITLE_CARD_GRADIENTS = [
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

function renderCardPosterHtml(story, sharedCoverSet, usedCovers) {
  const coverSrc = story.coverImage || '/images/grad_frame_01.jpg';
  const useTitleCard = !story.coverImage || (sharedCoverSet.has(coverSrc) && usedCovers.has(coverSrc));
  if (!useTitleCard) {
    usedCovers.add(coverSrc);
    return `<img src="${coverSrc}" alt="${escapePublicHtml(story.title)}" loading="lazy" onerror="this.src='/images/the-graduation-envelope-mother-in-green-cover.jpg'">`;
  }
  const grad = TITLE_CARD_GRADIENTS[hashSlugForCard(story.slug) % TITLE_CARD_GRADIENTS.length];
  const teaser = story.hookSummary || story.seoDescription || 'Read this gripping US family drama free on Taleonix.';
  return `
    <div class="title-card-poster" style="background:${grad};">
      <span class="title-card-cat">${escapePublicHtml(story.category || 'US Drama')}</span>
      <div class="title-card-excerpt">${escapePublicHtml(teaser)}</div>
    </div>`;
}

// ================= NETFLIX-STYLE HOMEPAGE =================
function renderHomePage(stories) {
  if (!stories || stories.length === 0) return;

  // Group chapters into distinct sagas / series
  const seenSeries = new Set();
  const seriesStarters = [];

  stories.forEach(s => {
    const sid = s.seriesId || s.slug.replace(/-chapter-\d+|-part-\d+/g, '');
    if (!seenSeries.has(sid)) {
      seenSeries.add(sid);
      const chCount = stories.filter(st => (st.seriesId || st.slug.replace(/-chapter-\d+|-part-\d+/g, '')) === sid).length;
      const realTotal = chCount > 1 ? chCount : (s.nextPartSlug ? (s.totalChapters || 2) : 1);
      seriesStarters.push({ ...s, totalChapters: realTotal });
    }
  });

  // 1. Resume Reading Banner (If reader has previous progress)
  checkResumeReading(stories);

  // 2. Cinematic Hero Spotlight (Featured #1 Saga)
  const heroStory = seriesStarters[0] || stories[0];
  const heroContainer = document.getElementById('heroSpotlight');
  if (heroContainer) {
    const heroImg = heroStory.coverImage || `/images/grad_envelope_confrontation_1788366860533.jpg`;
    const isMulti = (heroStory.totalChapters || 1) > 1;
    const sagaPill = isMulti ? `${heroStory.totalChapters}-PART MEGA SAGA` : 'COMPLETE DRAMA EPISODE';
    const chapMeta = isMulti ? `Full ${heroStory.totalChapters} Chapters` : 'Full Standalone Story';
    heroContainer.innerHTML = `
      <img src="${heroImg}" alt="${escapePublicHtml(heroStory.title)}" class="hero-backdrop">
      <div class="hero-inner">
        <div class="hero-text-content">
          <div class="hero-pill-row">
            <span class="badge-gold"><i class="fa-solid fa-crown"></i> ${sagaPill}</span>
            <span class="badge-cat">${escapePublicHtml(heroStory.category || 'Family Secrets')}</span>
            <span class="badge-cat" style="color:#4ade80;"><i class="fa-solid fa-circle" style="font-size:0.5rem;"></i> 100% Free Complete</span>
          </div>
          <h1 class="hero-title">${escapePublicHtml(heroStory.title)}</h1>
          <p class="hero-synopsis">${escapePublicHtml(heroStory.hookSummary || '')}</p>
          <div class="hero-meta-row">
            <span><i class="fa-regular fa-clock"></i> ${escapePublicHtml(heroStory.readTime || '9 min read')}</span>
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
          <img src="${heroImg}" alt="${escapePublicHtml(heroStory.title)}" loading="lazy">
        </div>
      </div>
    `;
  }

  // 3. Populate Netflix-Style Horizontal Tracks
  const sharedCoverSet = getSharedCoverSet(seriesStarters);
  const usedCovers = new Set();
  if (heroStory && heroStory.coverImage) usedCovers.add(heroStory.coverImage);

  renderNetflixTrack('rowTrending', seriesStarters, sharedCoverSet, usedCovers);

  const familySagas = seriesStarters.filter(s => matchCat(s, 'family') || matchCat(s, 'secrets') || matchCat(s, 'mother') || matchCat(s, 'sister') || matchCat(s, 'graduation'));
  renderNetflixTrack('rowFamily', familySagas.length ? familySagas : seriesStarters, sharedCoverSet, usedCovers);

  const billionaireSagas = seriesStarters.filter(s => matchCat(s, 'billionaire') || matchCat(s, 'revenge') || matchCat(s, 'prodigal') || matchCat(s, 'eviction'));
  renderNetflixTrack('rowBillionaire', billionaireSagas.length ? billionaireSagas : seriesStarters.slice().reverse(), sharedCoverSet, usedCovers);

  const inheritanceSagas = seriesStarters.filter(s => matchCat(s, 'inheritance') || matchCat(s, 'ledger') || matchCat(s, 'deed') || matchCat(s, 'kitchen') || matchCat(s, 'trash'));
  renderNetflixTrack('rowInheritance', inheritanceSagas.length ? inheritanceSagas : seriesStarters, sharedCoverSet, usedCovers);
}

function renderNetflixTrack(trackId, sagasList, sharedCoverSet, usedCovers) {
  const track = document.getElementById(trackId);
  if (!track) return;
  track.innerHTML = '';
  const shared = sharedCoverSet || new Set();
  const used = usedCovers || new Set();

  sagasList.forEach((s) => {
    const card = document.createElement('a');
    card.className = 'netflix-card';
    card.href = `/story/${s.slug}`;
    card.onclick = (e) => handleNavClick(e, `/story/${s.slug}`);

    const chapterBadge = (s.totalChapters && s.totalChapters > 1) ? `${s.totalChapters} CHAPTERS` : 'FULL STORY';

    card.innerHTML = `
      <div class="card-poster-frame">
        ${renderCardPosterHtml(s, shared, used)}
        <span class="card-badge-top"><i class="fa-solid fa-crown text-gold"></i> ${chapterBadge}</span>
      </div>
      <div class="card-content">
        <span class="card-saga-category">${escapePublicHtml(s.category || 'Family Drama')}</span>
        <h3 class="card-title">${escapePublicHtml(s.title)}</h3>
        <p class="card-hook">${escapePublicHtml(s.hookSummary || '')}</p>
        <div class="card-footer-meta">
          <span><i class="fa-regular fa-clock"></i> ${escapePublicHtml(s.readTime || '8 min read')}</span>
          <span class="card-cta-btn">Read Free →</span>
        </div>
      </div>
    `;
    track.appendChild(card);
  });
}

function checkResumeReading(stories) {
  const lastReadJson = localStorage.getItem('taleonix_last_read');
  const bar = document.getElementById('resumeReadingBar');
  if (!bar) return;

  if (lastReadJson) {
    try {
      const lastRead = JSON.parse(lastReadJson);
      const matched = stories.find(s => s.slug === lastRead.slug);
      if (matched) {
        bar.style.display = 'flex';
        bar.className = 'resume-reading-bar';
        bar.innerHTML = `
          <div class="resume-info">
            <div class="resume-icon"><i class="fa-solid fa-bookmark"></i></div>
            <div>
              <div class="resume-title">Resume Reading: ${matched.title}</div>
              <div class="resume-sub">Chapter ${matched.partNumber || 1} of ${matched.totalChapters || 6} • Click to pick up right where you left off</div>
            </div>
          </div>
          <a href="/story/${matched.slug}" class="btn-resume" onclick="handleNavClick(event, '/story/${matched.slug}')">
            Continue Reading <i class="fa-solid fa-arrow-right"></i>
          </a>
        `;
        return;
      }
    } catch(e) {}
  }
  bar.style.display = 'none';
}

function matchCat(story, keyword) {
  const str = `${story.category || ''} ${story.subcategory || ''} ${story.title || ''} ${(story.tags || []).join(' ')}`.toLowerCase();
  return str.includes(keyword.toLowerCase());
}

// ================= SINGLE STORY READING EXPERIENCE =================
async function showStoryReader(slug) {
  document.querySelectorAll('.pub-view').forEach(v => v.classList.remove('active'));
  document.getElementById('page-story-reader').classList.add('active');
  window.scrollTo({ top: 0, behavior: 'smooth' });

  try {
    const res = await fetch(`/api/stories/${slug}`);
    const data = await res.json();
    if (!data.success || !data.story) {
      showToast('Story not found');
      handleNavClick(null, '/');
      return;
    }

    const story = data.story;
    currentViewingStory = story;

    // Save reading progress to LocalStorage for "Resume Reading"
    localStorage.setItem('taleonix_last_read', JSON.stringify({
      slug: story.slug,
      title: story.title,
      partNumber: story.partNumber || 1,
      timestamp: Date.now()
    }));

    // Record view analytics
    const urlParams = new URLSearchParams(window.location.search);
    const utmCampaign = urlParams.get('utm_campaign') || 'direct';
    const utmSource = urlParams.get('utm_source') || (document.referrer.includes('facebook') ? 'facebook' : 'direct');

    fetch(`/api/stories/${slug}/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        utm_campaign: utmCampaign,
        utm_source: utmSource,
        referrer: document.referrer || (utmSource === 'facebook' ? 'Facebook Feed' : 'Direct Link'),
        device: navigator.userAgent.includes('Mobile') ? 'Mobile (iOS/Android)' : 'Desktop'
      })
    });

    document.getElementById('readerTitle').innerText = story.title;
    document.getElementById('readerSynopsis').innerText = story.hookSummary || '';
    document.getElementById('readerCategory').innerText = story.category || 'Billionaire Drama';
    document.getElementById('readerReadTime').innerText = story.readTime || '8 min read';
    document.getElementById('readerDate').innerText = new Date(story.publicationDate || Date.now()).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    document.getElementById('readerAuthor').innerText = story.author || 'Elena Vance';
    
    // Cover Frame Logic: ONLY display cover image on Chapter 1 / First Page
    const coverFrame = document.querySelector('.story-cover-frame');
    const isFirstChapter = !story.partNumber || story.partNumber === 1 || !story.previousPartSlug;
    if (isFirstChapter && story.coverImage) {
      if (coverFrame) {
        coverFrame.style.display = 'block';
        document.getElementById('readerCoverImg').src = story.coverImage;
      }
    } else {
      if (coverFrame) {
        coverFrame.style.display = 'none';
      }
    }

    const bodyEl = document.getElementById('readerBody');
    bodyEl.innerHTML = '';

    // Scheduled Drip Premiere Lock: Protect story paragraphs until release time
    if (data.isScheduled || (story.status === 'scheduled' && new Date(story.publishAt || story.publicationDate) > new Date())) {
      const pubDate = new Date(story.publishAt || story.publicationDate);
      const dateFormatted = pubDate.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
      const timeFormatted = pubDate.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });

      bodyEl.innerHTML = `
        <div class="premiere-locked-card" style="text-align:center; padding:50px 24px; background:linear-gradient(180deg, rgba(245,158,11,0.08), rgba(15,18,28,0.9)); border:1.5px solid var(--accent-gold); border-radius:16px; margin:30px 0;">
          <div style="font-size:3rem; margin-bottom:14px;"><i class="fa-solid fa-clock-rotate-left" style="color:var(--accent-gold);"></i></div>
          <span class="badge-gold" style="font-size:0.85rem; padding:6px 16px; margin-bottom:16px; display:inline-block;">🔒 EPISODE PREMIERE LOCKED</span>
          <h2 style="font-family:var(--font-heading); font-size:1.8rem; color:#fff; margin-bottom:12px; font-weight:900;">Chapter Coming Soon</h2>
          <p style="color:var(--text-secondary); font-size:1.05rem; max-width:560px; margin:0 auto 24px auto; line-height:1.6;">
            This chapter is currently scheduled to premiere on <strong style="color:#fff;">${dateFormatted}</strong> at <strong style="color:var(--accent-gold);">${timeFormatted}</strong>.
          </p>
          <div style="display:flex; justify-content:center; gap:14px; flex-wrap:wrap;">
            <button class="btn-hero-primary" onclick="triggerPushSubscribe()" style="padding:14px 28px; font-size:1rem;">
              <i class="fa-solid fa-bell"></i> Notify Me on Release
            </button>
            ${story.previousPartSlug ? `
              <a href="/story/${story.previousPartSlug}" class="btn-prev-part-bottom" onclick="handleNavClick(event, '/story/${story.previousPartSlug}')" style="padding:14px 24px;">
                <i class="fa-solid fa-arrow-left"></i> Read Chapter ${Math.max(1, (story.partNumber || 2) - 1)}
              </a>
            ` : `
              <a href="/trending" class="btn-prev-part-bottom" onclick="handleNavClick(event, '/trending')" style="padding:14px 24px;">
                Explore Trending Sagas →
              </a>
            `}
          </div>
        </div>
      `;

      // Hide continuation card when episode is locked
      const part2Box = document.getElementById('partContinuationCard');
      if (part2Box) part2Box.style.display = 'none';
      return;
    }

    const paragraphs = story.paragraphs || [];
    let isFirstParagraph = true;

    paragraphs.forEach((pText, idx) => {
      // Check for Location Header Marker e.g. [ OAKRIDGE DRIVEWAY — 4:15 PM ]
      if (pText.startsWith('[') && pText.endsWith(']')) {
        const locMarker = document.createElement('div');
        locMarker.className = 'location-marker';
        locMarker.innerHTML = `<i class="fa-solid fa-location-dot"></i> ${pText.replace(/[\[\]]/g, '').trim()}`;
        bodyEl.appendChild(locMarker);
        return;
      }

      const p = document.createElement('p');

      // Add Dropcap to first narrative paragraph
      if (isFirstParagraph && pText.length > 20) {
        const firstLetter = pText.charAt(0);
        const restOfText = pText.slice(1);
        p.innerHTML = `<span class="dropcap">${firstLetter}</span>${restOfText}`;
        isFirstParagraph = false;
      } else {
        p.innerText = pText;
      }

      bodyEl.appendChild(p);
    });

    // Curatorial Editor's Note (AdSense High-Value Content Compliance)
    if (story.editorsNote && story.editorsNote.trim()) {
      const noteEl = document.createElement('div');
      noteEl.className = 'editors-note-box';
      noteEl.innerHTML = `
        <div class="editors-note-header">
          <i class="fa-solid fa-feather-pointed"></i> Curatorial & Editorial Note
        </div>
        <p>${story.editorsNote.trim()}</p>
      `;
      bodyEl.appendChild(noteEl);
    }

    // PART CONTINUATION & PREVIOUS EPISODE SYSTEM
    const part2Box = document.getElementById('partContinuationCard');
    const partBadge = document.getElementById('partCardBadge') || part2Box.querySelector('.part-card-badge');
    const partDesc = document.getElementById('partCardDesc') || part2Box.querySelector('.part-card-desc');
    const nextPartHook = document.getElementById('nextPartHook');
    const btnReadPart2 = document.getElementById('btnReadPart2');
    const btnReadPrevPart = document.getElementById('btnReadPrevPart');

    // Helper functions for precise part numbering
    const currentPartNum = getStoryPartNumber(story);
    const prevNum = getPrevPartNumber(story, currentPartNum);
    const nextPartNum = getNextPartNumber(story, currentPartNum);

    // Top Quick Access Previous Episode Banner
    const prevBanner = document.getElementById('prevEpisodeTopBanner');
    const btnTopReadPrev = document.getElementById('btnTopReadPrev');
    const prevChapterNum = document.getElementById('prevChapterNum');

    if (story.previousPartSlug) {
      if (prevBanner) {
        prevBanner.style.display = 'flex';
        if (prevChapterNum) prevChapterNum.innerText = prevNum;
        if (btnTopReadPrev) {
          btnTopReadPrev.innerHTML = `← Read Chapter ${prevNum} First`;
          btnTopReadPrev.href = `/story/${story.previousPartSlug}`;
          btnTopReadPrev.onclick = (e) => handleNavClick(e, `/story/${story.previousPartSlug}`);
        }
      }
      if (btnReadPrevPart) {
        btnReadPrevPart.style.display = 'inline-flex';
        btnReadPrevPart.innerHTML = `<i class="fa-solid fa-arrow-left"></i> ← READ CHAPTER ${prevNum}`;
        btnReadPrevPart.href = `/story/${story.previousPartSlug}`;
        btnReadPrevPart.onclick = (e) => handleNavClick(e, `/story/${story.previousPartSlug}`);
      }
    } else {
      if (prevBanner) prevBanner.style.display = 'none';
      if (btnReadPrevPart) btnReadPrevPart.style.display = 'none';
    }

    if (story.nextPartSlug) {
      part2Box.style.display = 'block';
      const isGrandFinale = story.nextPartSlug.includes('grand-finale') || story.nextPartSlug.includes('final') || (story.totalChapters && nextPartNum >= story.totalChapters);

      if (partBadge) {
        partBadge.innerHTML = isGrandFinale
          ? `<i class="fa-solid fa-crown"></i> CHAPTER ${nextPartNum} (GRAND FINALE) READY`
          : `<i class="fa-solid fa-fire"></i> CHAPTER ${nextPartNum} READY`;
      }

      let rawHook = story.nextPartHook || `What happened in Chapter ${nextPartNum} shook the entire family...`;
      // Clean up any contradictory chapter numbers in rawHook
      rawHook = rawHook.replace(/Chapter\s+\d+/gi, `Chapter ${nextPartNum}`);
      nextPartHook.innerText = rawHook;

      if (partDesc) {
        partDesc.innerText = isGrandFinale
          ? 'Experience the shocking conclusion, justice, and emotional climax in the Grand Finale.'
          : `Continue the story right now in Chapter ${nextPartNum} without interruption.`;
      }

      btnReadPart2.innerHTML = isGrandFinale
        ? `🔥 CONTINUE TO GRAND FINALE (CHAPTER ${nextPartNum}) →`
        : `🔥 CONTINUE TO CHAPTER ${nextPartNum} →`;

      btnReadPart2.href = `/story/${story.nextPartSlug}`;
      btnReadPart2.onclick = (e) => handleNavClick(e, `/story/${story.nextPartSlug}`);
    } else if (story.previousPartSlug) {
      part2Box.style.display = 'block';
      if (partBadge) {
        partBadge.innerHTML = '<i class="fa-solid fa-trophy"></i> SERIES CLIMAX COMPLETED';
      }
      nextPartHook.innerText = 'You have completed this entire drama saga!';
      if (partDesc) {
        partDesc.innerText = 'Binge another bestselling viral drama series from our trending collection.';
      }
      btnReadPart2.innerHTML = 'BINGE NEXT VIRAL SAGA →';
      btnReadPart2.href = '/trending';
      btnReadPart2.onclick = (e) => handleNavClick(e, '/trending');
    } else {
      part2Box.style.display = 'block';
      const nextPick = (data.relatedStories && data.relatedStories[0]) ? data.relatedStories[0] : null;
      if (partBadge) {
        partBadge.innerHTML = '<i class="fa-solid fa-circle-check"></i> STORY COMPLETE • UP NEXT';
      }
      nextPartHook.innerText = nextPick ? nextPick.title : 'Ready for another gripping US family drama?';
      if (partDesc) {
        partDesc.innerText = nextPick
          ? (nextPick.hookSummary || 'Continue reading another top-rated story on Taleonix.')
          : 'Explore our top trending serialized stories right now.';
      }
      btnReadPart2.innerHTML = nextPick ? '⚡ READ NEXT DRAMA (FREE) →' : 'EXPLORE TRENDING STORIES →';
      btnReadPart2.href = nextPick ? `/story/${nextPick.slug}` : '/trending';
      btnReadPart2.onclick = (e) => handleNavClick(e, nextPick ? `/story/${nextPick.slug}` : '/trending');
    }

    // Related Stories
    const relatedContainer = document.getElementById('relatedStoriesGrid');
    if (relatedContainer) {
      relatedContainer.innerHTML = '';
      const related = (data.relatedStories || []).slice(0, 4);
      related.forEach(r => {
        const item = document.createElement('a');
        item.className = 'netflix-card';
        item.href = `/story/${r.slug}`;
        item.onclick = (e) => handleNavClick(e, `/story/${r.slug}`);
        item.innerHTML = `
          <div class="card-poster-frame">
            <img src="${r.coverImage || '/images/the-graduation-envelope-mother-in-green-cover.jpg'}" alt="${escapePublicHtml(r.title)}" loading="lazy">
          </div>
          <div class="card-content">
            <span class="card-saga-category">${escapePublicHtml(r.category || 'Drama')}</span>
            <h4 class="card-title">${escapePublicHtml(r.title)}</h4>
            <div class="card-footer-meta">
              <span>Read Free →</span>
            </div>
          </div>
        `;
        relatedContainer.appendChild(item);
      });
    }

    // Load and render community comments
    loadStoryComments(story.slug);

    // Ensure Adsterra Native Banner (Story Pages Only)
    ensureAdsterraNativeBanner();

  } catch (err) {
    console.error('Error loading story:', err);
  }
}

// ================= ADSTERRA NATIVE BANNER (STORY PAGES ONLY) =================
function ensureAdsterraNativeBanner() {
  if (document.getElementById('container-b6bb156ca9b853461f8ef911071da2b5')) return;
  const readerBody = document.getElementById('readerBody');
  if (!readerBody || !readerBody.parentNode) return;

  const wrapper = document.createElement('div');
  wrapper.id = 'adsterraNativeWrapper';
  wrapper.className = 'adsterra-native-container';
  wrapper.style.cssText = 'margin: 28px 0; min-height: 80px; text-align: center; clear: both;';

  const containerDiv = document.createElement('div');
  containerDiv.id = 'container-b6bb156ca9b853461f8ef911071da2b5';
  wrapper.appendChild(containerDiv);

  const script = document.createElement('script');
  script.async = true;
  script.setAttribute('data-cfasync', 'false');
  script.src = 'https://bauval.org/21/b6bb156ca9b853461f8ef911071da2b5';
  wrapper.appendChild(script);

  readerBody.parentNode.insertBefore(wrapper, readerBody.nextSibling);
}

function removeAdsterraNativeBanner() {
  const container = document.getElementById('container-b6bb156ca9b853461f8ef911071da2b5');
  if (container) {
    const wrapper = document.getElementById('adsterraNativeWrapper') || container.closest('.adsterra-native-container');
    if (wrapper) wrapper.remove();
    else container.remove();
  }
}

// ================= STORY COMMENTS & COMMUNITY DEBATE =================
async function loadStoryComments(slug) {
  const container = document.getElementById('storyCommentsList');
  const countBadge = document.getElementById('commentsCountBadge');
  if (!container) return;

  try {
    const res = await fetch(`/api/stories/${slug}/comments`);
    const data = await res.json();
    const comments = (data.success && data.comments) ? data.comments : [];
    
    if (countBadge) {
      countBadge.innerText = `${comments.length} Comment${comments.length === 1 ? '' : 's'}`;
    }

    if (comments.length === 0) {
      container.innerHTML = '<div style="text-align:center; padding:20px; color:var(--text-muted); font-size:0.9rem;">Be the first to share your reaction to this story!</div>';
      return;
    }

    container.innerHTML = '';
    comments.forEach(c => {
      const timeAgo = formatTimeAgo(c.createdAt);
      const div = document.createElement('div');
      div.className = 'comment-card';
      div.innerHTML = `
        <img src="${c.avatar || 'https://api.dicebear.com/7.x/avataaars/svg?seed=' + encodeURIComponent(c.authorName)}" alt="${c.authorName}" class="comment-avatar">
        <div class="comment-content">
          <div class="comment-author-row">
            <span class="comment-author-name">${c.authorName}</span>
            ${c.authorLocation ? `<span style="font-size:0.75rem; color:var(--text-muted);">• ${c.authorLocation}</span>` : ''}
            <span class="comment-author-badge">${c.badge || 'Verified Reader'}</span>
            <span class="comment-time">${timeAgo}</span>
          </div>
          <div class="comment-text">${escapePublicHtml(c.text)}</div>
          <div class="comment-likes-row" onclick="likeStoryComment(this)">
            <i class="fa-regular fa-thumbs-up"></i> <span>${c.likes || 1}</span>
          </div>
        </div>
      `;
      container.appendChild(div);
    });
  } catch (err) {
    console.warn('Error loading comments:', err.message);
  }
}

async function handlePostComment(e) {
  e.preventDefault();
  if (!currentViewingStory) return;

  const nameInput = document.getElementById('inputCommentAuthor');
  const locInput = document.getElementById('inputCommentLocation');
  const textInput = document.getElementById('inputCommentText');
  const btn = document.getElementById('btnPostComment');

  const text = textInput.value.trim();
  const name = nameInput.value.trim();
  const location = locInput ? locInput.value.trim() : '';

  if (!text) return;

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Posting...';
  }

  try {
    const res = await fetch(`/api/stories/${currentViewingStory.slug}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        authorName: name || 'Loyal Reader',
        authorLocation: location || 'United States',
        text: text
      })
    });
    const data = await res.json();
    if (data.success) {
      showToast('🎉 Reaction posted!');
      textInput.value = '';
      loadStoryComments(currentViewingStory.slug);
    } else {
      showToast('Could not post comment: ' + (data.error || ''));
    }
  } catch (err) {
    showToast('Failed to post comment.');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Post Reaction';
    }
  }
}

function likeStoryComment(el) {
  const span = el.querySelector('span');
  const icon = el.querySelector('i');
  if (span && !el.classList.contains('liked')) {
    let count = parseInt(span.innerText) || 0;
    span.innerText = count + 1;
    el.classList.add('liked');
    el.style.color = 'var(--accent-gold)';
    if (icon) {
      icon.className = 'fa-solid fa-thumbs-up';
    }
  }
}

function formatTimeAgo(isoString) {
  if (!isoString) return 'Just now';
  const diff = Date.now() - new Date(isoString).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function escapePublicHtml(str) {
  return (str || '').replace(/[&<>"']/g, m => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#039;'
  })[m]);
}

function getStoryPartNumber(story) {
  if (typeof story.partNumber === 'number' && story.partNumber > 0) return story.partNumber;
  const matchSlug = (story.slug || '').match(/-(?:chapter|part)-(\d+)/i);
  if (matchSlug) return parseInt(matchSlug[1]);
  const matchTitle = (story.title || '').match(/(?:chapter|part)\s*(\d+)/i);
  if (matchTitle) return parseInt(matchTitle[1]);
  return 1;
}

function getNextPartNumber(story, currentPartNum) {
  if (story.nextPartSlug) {
    const match = story.nextPartSlug.match(/-(?:chapter|part)-(\d+)/i);
    if (match) return parseInt(match[1]);
  }
  return currentPartNum + 1;
}

function getPrevPartNumber(story, currentPartNum) {
  if (story.previousPartSlug) {
    const match = story.previousPartSlug.match(/-(?:chapter|part)-(\d+)/i);
    if (match) return parseInt(match[1]);
  }
  return Math.max(1, currentPartNum - 1);
}

// ================= COOKIE CONSENT BANNER =================
function checkCookieConsent() {
  const consent = localStorage.getItem('taleonix_cookie_consent');
  const banner = document.getElementById('cookieConsentBanner');
  if (!consent && banner) {
    banner.style.display = 'block';
  }
}

function acceptCookieConsent() {
  localStorage.setItem('taleonix_cookie_consent', 'accepted_all');
  const banner = document.getElementById('cookieConsentBanner');
  if (banner) banner.style.display = 'none';
  showToast('Cookie preferences saved. Enjoy reading!');
}

function dismissCookieConsent() {
  localStorage.setItem('taleonix_cookie_consent', 'essential_only');
  const banner = document.getElementById('cookieConsentBanner');
  if (banner) banner.style.display = 'none';
}

// ================= CATEGORY ARCHIVE =================
function showCategoryArchive(category) {
  document.querySelectorAll('.pub-view').forEach(v => v.classList.remove('active'));
  const catView = document.getElementById('page-category');
  if (catView) catView.classList.add('active');
  removeAdsterraNativeBanner();

  const titleEl = document.getElementById('archiveTitle');
  const badgeEl = document.getElementById('archiveCatBadge');
  const descEl = document.getElementById('archiveDesc');
  const grid = document.getElementById('archiveGrid');

  const catLower = (category || '').toLowerCase();

  if (badgeEl) badgeEl.innerText = catLower.toUpperCase();
  if (titleEl) {
    titleEl.innerText = catLower === 'trending'
      ? '🔥 Top Trending Sagas'
      : `${catLower.charAt(0).toUpperCase() + catLower.slice(1)} Drama Series`;
  }
  if (descEl) descEl.innerText = 'Binge all serialized episodes in this collection. Completely free for US readers.';

  if (!allPubStories || allPubStories.length === 0) {
    if (grid) {
      grid.innerHTML = `
        <div style="grid-column: 1/-1; text-align:center; padding: 60px 20px; color:var(--text-muted);">
          <i class="fa-solid fa-spinner fa-spin" style="font-size:2rem; margin-bottom:14px; color:var(--accent-gold);"></i>
          <p style="font-size:1.05rem;">Loading stories...</p>
        </div>
      `;
    }
    return;
  }

  let filtered = [];
  if (catLower === 'trending') {
    filtered = [...allPubStories].sort((a, b) => (b.trendingScore || b.views || 0) - (a.trendingScore || a.views || 0));
  } else {
    filtered = allPubStories.filter(s => matchCat(s, catLower));
    if (filtered.length === 0) {
      filtered = allPubStories;
    }
  }

  renderCardGrid('archiveGrid', filtered);
}

function showHomePage() {
  document.querySelectorAll('.pub-view').forEach(v => v.classList.remove('active'));
  document.getElementById('page-home').classList.add('active');
  removeAdsterraNativeBanner();
  if (allPubStories.length > 0) renderHomePage(allPubStories);
}

function renderCardGrid(elementId, storiesList) {
  const container = document.getElementById(elementId);
  if (!container) return;
  container.innerHTML = '';

  storiesList.forEach(s => {
    const card = document.createElement('a');
    card.className = 'netflix-card';
    card.href = `/story/${s.slug}`;
    card.onclick = (e) => handleNavClick(e, `/story/${s.slug}`);
    
    const coverSrc = s.coverImage || `/images/the-graduation-envelope-mother-in-green-cover.jpg`;
    const chapterBadge = s.totalChapters ? `${s.totalChapters} CHAPTERS` : (s.partNumber ? `CHAPTER ${s.partNumber}` : 'FULL STORY');

    card.innerHTML = `
      <div class="card-poster-frame">
        <img src="${coverSrc}" alt="${s.title}" loading="lazy">
        <span class="card-badge-top">${chapterBadge}</span>
      </div>
      <div class="card-content">
        <span class="card-saga-category">${s.category || 'Drama'}</span>
        <h3 class="card-title">${s.title}</h3>
        <p class="card-hook">${s.hookSummary || ''}</p>
        <div class="card-footer-meta">
          <span>${s.readTime || '8 min read'}</span>
          <span class="card-cta-btn">Read Free →</span>
        </div>
      </div>
    `;
    container.appendChild(card);
  });
}

// ================= ACCESSIBILITY & READING PREFERENCES =================
function initPubPreferences() {
  const savedScale = localStorage.getItem('taleonix_font_scale') || 'large';
  const savedTheme = localStorage.getItem('taleonix_theme') || 'dark';
  setFontScale(savedScale, false);
  setReadingTheme(savedTheme, false);
}

function setFontScale(scale, save = true) {
  const bodyEl = document.getElementById('readerBody');
  if (bodyEl) {
    if (scale === 'normal') {
      bodyEl.style.setProperty('--reader-font-size', '0.95rem');
      bodyEl.style.setProperty('--reader-line-height', '1.65');
    } else if (scale === 'large') {
      bodyEl.style.setProperty('--reader-font-size', '1.05rem');
      bodyEl.style.setProperty('--reader-line-height', '1.72');
    } else if (scale === 'xlarge') {
      bodyEl.style.setProperty('--reader-font-size', '1.18rem');
      bodyEl.style.setProperty('--reader-line-height', '1.82');
    }
  }
  document.querySelectorAll('.tool-btn').forEach(b => {
    if (b.id && b.id.includes('Scale')) b.classList.remove('active');
  });
  const activeBtn = document.getElementById(scale === 'normal' ? 'btnScaleNormal' : scale === 'large' ? 'btnScaleLarge' : 'btnScaleXLarge');
  if (activeBtn) activeBtn.classList.add('active');
  if (save) localStorage.setItem('taleonix_font_scale', scale);
}

function setReadingTheme(theme, save = true) {
  document.body.classList.remove('theme-dark', 'theme-sepia', 'theme-light');
  document.body.classList.add(`theme-${theme}`);

  document.querySelectorAll('.tool-btn').forEach(b => {
    if (b.id && b.id.includes('Theme')) b.classList.remove('active');
  });
  const activeBtn = document.getElementById(theme === 'dark' ? 'btnThemeDark' : theme === 'sepia' ? 'btnThemeSepia' : 'btnThemeLight');
  if (activeBtn) activeBtn.classList.add('active');
  if (save) localStorage.setItem('taleonix_theme', theme);
}

// ================= AUDIO SPEECH SYNTHESIS =================
function toggleSpeechNarration() {
  const btn = document.getElementById('btnAudioPlayer');
  if (!('speechSynthesis' in window)) {
    showToast('Speech narration is not supported in this browser.');
    return;
  }

  if (isNarrating) {
    window.speechSynthesis.cancel();
    isNarrating = false;
    if (btn) btn.innerHTML = '<i class="fa-solid fa-circle-play"></i> <span>Listen</span>';
    showToast('Audio narration paused');
  } else {
    const bodyEl = document.getElementById('readerBody');
    if (!bodyEl) return;
    const textToRead = (currentViewingStory ? currentViewingStory.title + '. ' : '') + bodyEl.innerText;
    
    activeSpeechUtterance = new SpeechSynthesisUtterance(textToRead);
    activeSpeechUtterance.rate = 0.95;
    activeSpeechUtterance.pitch = 1.0;

    activeSpeechUtterance.onend = () => {
      isNarrating = false;
      if (btn) btn.innerHTML = '<i class="fa-solid fa-circle-play"></i> <span>Listen</span>';
    };

    window.speechSynthesis.speak(activeSpeechUtterance);
    isNarrating = true;
    if (btn) btn.innerHTML = '<i class="fa-solid fa-circle-pause"></i> <span>Pause</span>';
    showToast('Playing audio narration 🎙️');
  }
}

// ================= UTILITIES & TOASTS =================
function copyStoryShareLink() {
  let url = window.location.href;
  if (url.includes('localhost')) {
    url = url.replace(/https?:\/\/localhost:\d+/, 'https://drama-online.onrender.com');
  }
  navigator.clipboard.writeText(url);
  showToast('Story link copied to clipboard! Ready to share 🎉');
}

function copyStoryShareLinkCustom(slug) {
  const url = `https://drama-online.onrender.com/story/${slug}`;
  navigator.clipboard.writeText(url);
  showToast('Saga link copied to clipboard! 🎉');
}

function copyStoryLink() {
  copyStoryShareLink();
}

function shareSocial(network) {
  let url = window.location.href;
  if (url.includes('localhost')) url = url.replace(/https?:\/\/localhost:\d+/, 'https://drama-online.onrender.com');
  if (network === 'facebook') {
    window.open(`https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(url)}`, '_blank');
  }
}

function showToast(msg) {
  let toast = document.getElementById('publicToast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'publicToast';
    toast.className = 'toast-msg';
    document.body.appendChild(toast);
  }
  toast.innerText = msg;
  toast.style.display = 'block';
  setTimeout(() => { toast.style.display = 'none'; }, 3000);
}

function handleEmailSubscription(e) {
  e.preventDefault();
  const input = document.getElementById('inputReaderEmail');
  if (!input || !input.value) return;

  fetch('/api/subscribers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: input.value, storySlug: currentViewingStory ? currentViewingStory.slug : 'general' })
  })
  .then(r => r.json())
  .then(() => {
    input.value = '';
    showToast('Subscribed! You will receive episode alerts for new chapters 🎉');
  })
  .catch(() => {
    input.value = '';
    showToast('Thank you for subscribing! 🎉');
  });
}

// ================= LEGAL & TRUST PAGES RENDERER =================
function showLegalPage(pageKey) {
  if (pageKey === 'privacy-policy') pageKey = 'privacy';

  // Hide all views, activate #page-legal
  document.querySelectorAll('.pub-view').forEach(v => v.classList.remove('active'));
  const legalView = document.getElementById('page-legal');
  if (legalView) legalView.classList.add('active');
  removeAdsterraNativeBanner();

  // Update active state in sidebar
  document.querySelectorAll('.legal-nav-item').forEach(item => {
    item.classList.remove('active');
  });
  const activeNav = document.getElementById(`nav-${pageKey}`) || document.getElementById('nav-privacy');
  if (activeNav) activeNav.classList.add('active');

  const container = document.getElementById('legalArticleContent');
  if (!container) return;

  // Stop any active speech narration
  if (window.speechSynthesis) window.speechSynthesis.cancel();
  isNarrating = false;

  const pages = {
    'privacy': {
      title: 'Privacy Policy — Taleonix',
      badge: 'Data Protection & Legal Policy',
      meta: 'Effective Date: October 8, 2026 • Reader Privacy & Advertising Disclosures',
      content: `
        <div class="legal-body-content">
          <p><strong>Taleonix</strong> ("we", "our") operates <a href="https://drama-online.onrender.com">https://drama-online.onrender.com</a>. This policy explains what data we collect and how we use it.</p>

          <div class="legal-highlight-box">
            <strong>Key Summary:</strong> We respect your digital privacy. We do not sell your personal information. We use standard web analytics and trusted third-party advertising partners (such as Google AdSense) to keep our serialized dramatic stories 100% free to read.
          </div>

          <h2>1. Information We Collect</h2>
          <ul>
            <li><strong>Usage data:</strong> Pages visited, time spent, device and browser type, approximate location (country/city level) — collected via our analytics to understand readership.</li>
            <li><strong>Push notification subscriptions:</strong> If you opt in to push notifications, your browser's push subscription is stored so we can send you story updates. You can unsubscribe anytime from your browser settings.</li>
            <li><strong>Contact messages:</strong> If you contact us, we receive the details you provide (e.g. your email address) and use them only to reply.</li>
          </ul>

          <h2 id="cookies">2. Cookies</h2>
          <p>We use a minimal set of cookies/local storage for site functionality (e.g. remembering preferences, reading theme, and font size). Analytics and advertising partners may set their own cookies — see below.</p>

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
          <p>You may request access to, correction of, or deletion of your personal data by contacting us (see our <a href="/contact" onclick="handleNavClick(event, '/contact')">Contact page</a>). Push subscriptions can be removed anytime via your browser settings.</p>

          <h2>8. Changes to This Policy</h2>
          <p>We may update this policy; the effective date at the top will reflect the latest version.</p>

          <h2>9. Contact Us</h2>
          <p>If you have questions about this policy, please reach out to us at <a href="mailto:privacy@taleonix.com">privacy@taleonix.com</a> or use our <a href="/contact" onclick="handleNavClick(event, '/contact')">Contact page</a>.</p>
        </div>
      `
    },
    'about': {
      title: 'About Taleonix',
      badge: 'Editorial & Mission',
      meta: 'Published by Taleonix Media Network • US Serial Fiction',
      content: `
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
      `
    },
    'contact': {
      title: 'Contact Us',
      badge: 'Editorial & Reader Support',
      meta: 'Response Time: Within 24-48 Hours • Available Mon-Fri',
      content: `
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
      `
    },
    'terms': {
      title: 'Terms of Service',
      badge: 'Legal Terms',
      meta: 'Effective Date: September 2026 • Please read carefully',
      content: `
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
      `
    },
    'disclaimer': {
      title: 'Disclaimer & DMCA Policy',
      badge: 'Copyright & Content Notice',
      meta: 'Official Content Notice & Copyright Policy',
      content: `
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
      `
    }
  };

  pages['privacy-policy'] = pages['privacy'];
  const page = pages[pageKey] || pages['privacy'];

  container.innerHTML = `
    <header class="legal-header">
      <span class="legal-badge"><i class="fa-solid fa-file-lines"></i> ${page.badge}</span>
      <h1 style="margin-top: 14px;">${page.title}</h1>
      <div class="legal-meta-row">
        <span><i class="fa-regular fa-clock"></i> ${page.meta}</span>
      </div>
    </header>
    ${page.content}
  `;

  if (window.location.hash) {
    const hashEl = document.querySelector(window.location.hash);
    if (hashEl) hashEl.scrollIntoView({ behavior: 'smooth' });
    else window.scrollTo({ top: 0, behavior: 'smooth' });
  } else {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

// ================= CONTACT FORM SUBMIT HANDLER =================
async function handleContactSubmit(e) {
  e.preventDefault();
  const btn = document.getElementById('btnSubmitContact');
  const name = document.getElementById('contactName')?.value;
  const email = document.getElementById('contactEmail')?.value;
  const topic = document.getElementById('contactTopic')?.value;
  const message = document.getElementById('contactMessage')?.value;

  if (!email || !message) return;

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Sending...';
  }

  try {
    const res = await fetch('/api/contact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, email, topic, message })
    });
    const data = await res.json();
    if (data.success) {
      showToast('Message sent! Our editorial team will get back to you shortly.');
      e.target.reset();
    } else {
      showToast('Thank you! Your inquiry has been received.');
      e.target.reset();
    }
  } catch (err) {
    showToast('Thank you! Your message has been sent to editorial@taleonix.com');
    e.target.reset();
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Send Message';
    }
  }
}

// ================= PUSH NOTIFICATIONS SUBSCRIBER =================
async function triggerPushSubscribe() {
  if (!('Notification' in window)) {
    showToast('Push notifications not supported on this device.');
    return;
  }
  try {
    const permission = await Notification.requestPermission();
    if (permission === 'granted') {
      showToast('🎉 Subscribed! You will receive instant plot twist alerts.');
      const floatingBtn = document.getElementById('floatingPushBtn');
      if (floatingBtn) {
        floatingBtn.innerHTML = '<span class="bell-icon"><i class="fa-solid fa-check"></i></span> <span class="push-pill-text">Alerts Active</span>';
      }
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('/sw.js').catch(() => {});
      }
      fetch('/api/subscribers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: `push_subscriber_${Date.now()}@browser.push`,
          type: 'push_web',
          storySlug: currentViewingStory ? currentViewingStory.slug : 'general'
        })
      }).catch(() => {});
    } else {
      showToast('Notifications blocked in browser settings.');
    }
  } catch(e) {
    showToast('Alerts enabled! 🎉');
  }
}

// ================= GENTLE POLITE ADBLOCK CHECKER =================
function checkAdblock() {
  if (localStorage.getItem('taleonix_adblock_dismissed')) return;
  setTimeout(() => {
    const testAd = document.createElement('div');
    testAd.innerHTML = '&nbsp;';
    testAd.className = 'adsbox pub_300x250 pub_728x90 text-ad text_ad text-ads';
    testAd.style.position = 'absolute';
    testAd.style.left = '-9999px';
    document.body.appendChild(testAd);
    setTimeout(() => {
      const isBlocked = testAd.offsetHeight === 0;
      testAd.remove();
      if (isBlocked) {
        const banner = document.getElementById('gentleAdblockNotice');
        if (banner) banner.style.display = 'block';
      }
    }, 150);
  }, 2500);
}

function dismissAdblockNotice() {
  const banner = document.getElementById('gentleAdblockNotice');
  if (banner) banner.style.display = 'none';
  localStorage.setItem('taleonix_adblock_dismissed', 'true');
}

// ================= LIVE SITE SEARCH ENGINE =================
let searchDebounceTimer = null;

function handleSiteSearch(rawQuery) {
  clearTimeout(searchDebounceTimer);
  const query = (rawQuery || '').trim().toLowerCase();
  const dropdown = document.getElementById('searchResultsDropdown');
  const clearBtn = document.getElementById('clearSearchBtn');

  if (clearBtn) {
    clearBtn.style.display = query ? 'inline-block' : 'none';
  }

  if (!dropdown) return;

  if (!query || query.length < 2) {
    dropdown.style.display = 'none';
    dropdown.innerHTML = '';
    return;
  }

  searchDebounceTimer = setTimeout(() => {
    // Search across all published stories in memory
    const matches = allPubStories.filter(s => {
      const titleMatch = (s.title || '').toLowerCase().includes(query);
      const catMatch = (s.category || '').toLowerCase().includes(query);
      const hookMatch = (s.hookSummary || '').toLowerCase().includes(query);
      const tagMatch = (s.tags || []).some(t => t.toLowerCase().includes(query));
      return titleMatch || catMatch || hookMatch || tagMatch;
    }).slice(0, 7);

    if (matches.length === 0) {
      dropdown.innerHTML = `
        <div style="padding:18px; text-align:center; color:var(--text-muted); font-size:0.88rem;">
          No stories found matching "<strong>${escapePublicHtml(query)}</strong>".
        </div>
      `;
      dropdown.style.display = 'flex';
      return;
    }

    dropdown.innerHTML = matches.map(m => `
      <a href="/story/${m.slug}" class="search-result-item" onclick="selectSearchResult(event, '/story/${m.slug}')">
        <img src="${m.coverImage || '/images/the-graduation-envelope-mother-in-green-cover.jpg'}" alt="${escapePublicHtml(m.title)}" class="search-result-thumb">
        <div class="search-result-info">
          <div class="search-result-title">${escapePublicHtml(m.title)}</div>
          <div class="search-result-meta">
            <span><i class="fa-solid fa-folder-open"></i> ${m.category || 'Drama'}</span>
            <span><i class="fa-regular fa-clock"></i> ${m.readTime || '8 min'}</span>
          </div>
        </div>
      </a>
    `).join('');

    dropdown.style.display = 'flex';
  }, 120);
}

function selectSearchResult(e, path) {
  clearSiteSearch();
  handleNavClick(e, path);
}

function clearSiteSearch() {
  const desktopInput = document.getElementById('siteSearchInput');
  const mobileInput = document.getElementById('mobileSearchInput');
  const dropdown = document.getElementById('searchResultsDropdown');
  const clearBtn = document.getElementById('clearSearchBtn');

  if (desktopInput) desktopInput.value = '';
  if (mobileInput) mobileInput.value = '';
  if (dropdown) {
    dropdown.style.display = 'none';
    dropdown.innerHTML = '';
  }
  if (clearBtn) clearBtn.style.display = 'none';
}

// Close search dropdown on click outside
document.addEventListener('click', (e) => {
  const container = document.querySelector('.nav-search-container');
  const dropdown = document.getElementById('searchResultsDropdown');
  if (dropdown && container && !container.contains(e.target)) {
    dropdown.style.display = 'none';
  }
});


