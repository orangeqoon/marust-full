'use strict';

const fs = require('node:fs');
const path = require('node:path');

function resolveDefaultNowplayingDir() {
  let dir = __dirname;
  for (let i = 0; i < 12; i += 1) {
    const candidate = path.join(dir, 'state', 'data', 'nowplaying');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }
  return path.resolve(__dirname, '..', '..', '..', '..', '..', 'state', 'data', 'nowplaying');
}

const DEFAULT_NOWPLAYING_DIR = resolveDefaultNowplayingDir();
const DEFAULT_LINKS_JSON = path.join(DEFAULT_NOWPLAYING_DIR, 'music_links.json');
const DEFAULT_STALE_MS = 15000;

function normalizeText(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .replace(/\u29f8/g, '/')
    .replace(/_/g, ' ')
    .replace(/\s*\((?:mp3|flac|ost|original (?:game |video game )?soundtrack)\)\s*$/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function makeArtistTitleKey(artist, title) {
  return `${normalizeText(artist)}||${normalizeText(title)}`;
}

/**
 * Safely parse a JSONP nowplaying file (window.__MB_NOW_PLAYING__ = {...};).
 * @param {string} filePath
 * @returns {object|null}
 */
function parseJsonpFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    const obj = JSON.parse(raw.slice(start, end + 1));
    return obj && typeof obj === 'object' ? obj : null;
  } catch (_) {
    return null;
  }
}

/**
 * Create a reader that picks the active track (MusicBee > MediaMonkey 5)
 * and resolves its link from music_links.json with mtime caching.
 * @param {{ nowplayingDir?: string, linksJsonPath?: string, now?: () => number, staleMs?: number }} [opts]
 */
function createMusicResolver(opts = {}) {
  const nowplayingDir = opts.nowplayingDir || DEFAULT_NOWPLAYING_DIR;
  const linksJsonPath = opts.linksJsonPath || path.join(nowplayingDir, 'music_links.json');
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const staleMs = typeof opts.staleMs === 'number' && opts.staleMs >= 1000 ? opts.staleMs : DEFAULT_STALE_MS;

  let cachedMtime = -1;
  let cachedLinks = null;

  function loadLinks() {
    try {
      if (!fs.existsSync(linksJsonPath)) {
        cachedMtime = -1;
        cachedLinks = null;
        return null;
      }
      const st = fs.statSync(linksJsonPath);
      if (cachedLinks && st.mtimeMs === cachedMtime) {
        return cachedLinks;
      }
      const parsed = JSON.parse(fs.readFileSync(linksJsonPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return null;
      cachedMtime = st.mtimeMs;
      cachedLinks = parsed;
      return cachedLinks;
    } catch (_) {
      return cachedLinks;
    }
  }

  function isFresh(payload) {
    if (!payload || typeof payload.state !== 'string') return false;
    if (payload.state === 'stopped') return false;
    const ts = Number(payload.updatedAt);
    if (!Number.isFinite(ts) || ts <= 0) return true;
    return nowFn() - ts <= staleMs;
  }

  function readActiveTrack({ allowPaused = false } = {}) {
    const mb = parseJsonpFile(path.join(nowplayingDir, 'mb_nowplaying.js'));
    const mm5 = parseJsonpFile(path.join(nowplayingDir, 'mm5_nowplaying.js'));

    const mbFresh = isFresh(mb);
    const mm5Fresh = isFresh(mm5);

    if (mbFresh && mb.state === 'playing') return { player: 'MusicBee', ...mb };
    if (mm5Fresh && mm5.state === 'playing') return { player: 'MediaMonkey 5', ...mm5 };
    if (allowPaused) {
      if (mbFresh && mb.state === 'paused') return { player: 'MusicBee', ...mb };
      if (mm5Fresh && mm5.state === 'paused') return { player: 'MediaMonkey 5', ...mm5 };
    }
    return null;
  }

  function findLinkForTrack(track) {
    if (!track) return { found: false, reason: 'no-track', entry: null };
    const links = loadLinks();
    if (!links || !links.byFileName) {
      return { found: false, reason: 'links-unavailable', entry: null };
    }

    const fileName = String(track.fileName || '').trim();
    if (fileName && links.byFileName[fileName]) {
      const entry = links.byFileName[fileName];
      return {
        found: Boolean(entry.url),
        reason: entry.url ? 'fileName' : 'unresolved-url',
        fileName,
        entry,
      };
    }

    const byArtistTitle = links.byArtistTitle || {};
    const atKey = makeArtistTitleKey(track.artist, track.title);
    const candNames = Array.isArray(byArtistTitle[atKey]) ? byArtistTitle[atKey] : [];
    if (candNames.length > 0) {
      const normAlbum = normalizeText(track.album);
      let chosenName = candNames[0];
      if (candNames.length > 1 && normAlbum) {
        const albumHit = candNames.find((fn) => {
          const item = links.byFileName[fn];
          return item && normalizeText(item.album) === normAlbum && item.url;
        });
        if (albumHit) chosenName = albumHit;
      } else {
        const urlHit = candNames.find((fn) => links.byFileName[fn] && links.byFileName[fn].url);
        if (urlHit) chosenName = urlHit;
      }
      const entry = links.byFileName[chosenName] || null;
      return {
        found: Boolean(entry && entry.url),
        reason: entry && entry.url ? 'artistTitle' : 'unresolved-url',
        fileName: chosenName,
        entry,
      };
    }

    return { found: false, reason: 'not-in-index', fileName, entry: null };
  }

  function getLinksStats() {
    const links = loadLinks();
    return links ? { available: true, generatedAt: links.generatedAt || '', stats: links.stats || {} } : { available: false, generatedAt: '', stats: {} };
  }

  return {
    nowplayingDir,
    linksJsonPath,
    readActiveTrack,
    findLinkForTrack,
    getLinksStats,
  };
}

module.exports = {
  DEFAULT_NOWPLAYING_DIR,
  DEFAULT_LINKS_JSON,
  normalizeText,
  makeArtistTitleKey,
  parseJsonpFile,
  createMusicResolver,
};
