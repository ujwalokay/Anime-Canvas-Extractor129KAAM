import { Router } from "express";

const router = Router();

const FIREBASE_BASE = "https://animeverse-9eada-default-rtdb.firebaseio.com";
const DBS = ["animeverse_links", "anime_links"] as const;
const MAX_SEASONS = 6;

// URL shortener hosts that can't be proxied server-side (DNS issues in sandbox)
const SHORTENER_HOSTS = new Set([
  "short.icu", "bit.ly", "tinyurl.com", "t.co", "ow.ly",
  "goo.gl", "is.gd", "buff.ly", "shorte.st", "adf.ly",
]);

function isShortenerUrl(url: string): boolean {
  try {
    return SHORTENER_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

function titleToSlugs(title: string): string[] {
  const clean = title
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

  const variants = new Set<string>();
  variants.add(clean);

  // ── Strip season/part suffixes ────────────────────────────────────────────
  const noSuffix = clean
    .replace(/-season-\d+$/, "")
    .replace(/-\d+(st|nd|rd|th)-season$/, "")
    .replace(/-part-\d+$/, "")
    .replace(/-cour-\d+$/, "")
    .replace(/-\d+$/, "");
  if (noSuffix && noSuffix !== clean) variants.add(noSuffix);

  // ── Strip single-letter franchise markers: "tokyo-ghoul-a" → "tokyo-ghoul"
  if (/^.+-[a-z]$/.test(clean)) {
    variants.add(clean.slice(0, -2));
  }

  // ── Strip common sequel words ─────────────────────────────────────────────
  const SEQUEL_WORDS = ["re", "kai", "ii", "iii", "iv", "origins", "final", "next"];
  for (const w of SEQUEL_WORDS) {
    const pattern = new RegExp(`-${w}$`);
    if (pattern.test(clean)) {
      variants.add(clean.replace(pattern, ""));
    }
  }

  // ── The/article handling ──────────────────────────────────────────────────
  if (clean.startsWith("the-")) variants.add(clean.slice(4));
  if (clean.endsWith("-the")) variants.add("the-" + clean.slice(0, -4));

  return [...variants];
}

// GET /api/av/video-url?title=tokyo-ghoul&ep=1&season=1
// season is optional — if omitted tries all seasons S1..S6
// Returns: { url, slug, season, db, direct }
// direct=true means the url is a URL shortener; embed without proxy
router.get("/av/video-url", async (req, res) => {
  const { title, ep, season } = req.query as Record<string, string | undefined>;

  if (!title || !ep) {
    return res.status(400).json({ error: "title and ep are required" });
  }

  const episodeKey = `E${ep}`;
  const slugs = titleToSlugs(title);

  const seasonsToTry: string[] = season
    ? [`S${season}`]
    : Array.from({ length: MAX_SEASONS }, (_, i) => `S${i + 1}`);

  // Two-pass: collect first clean URL and first shortener fallback
  let shortenerFallback: { url: string; slug: string; season: string; db: string } | null = null;

  for (const slug of slugs) {
    for (const db of DBS) {
      for (const s of seasonsToTry) {
        try {
          const url = `${FIREBASE_BASE}/${db}/${slug}/${s}/${episodeKey}.json`;
          const r = await fetch(url);
          if (!r.ok) continue;
          const data = (await r.json()) as { url?: string } | null;
          if (!data?.url) continue;

          if (isShortenerUrl(data.url)) {
            // Save as fallback but keep looking for a proxiable URL
            if (!shortenerFallback) shortenerFallback = { url: data.url, slug, season: s, db };
          } else {
            // Clean embed URL — return immediately
            return res.json({ url: data.url, slug, season: s, db, direct: false });
          }
        } catch {
          // try next combination
        }
      }
    }
  }

  // Nothing clean — return shortener with direct=true so client embeds it without proxy
  if (shortenerFallback) {
    return res.json({ ...shortenerFallback, direct: true });
  }

  return res.status(404).json({ error: "Episode not found in AnimeVerse database" });
});

// GET /api/av/slug-search?title=Tokyo+Ghoul — best-match slug from Firebase
router.get("/av/slug-search", async (req, res) => {
  const { title } = req.query as Record<string, string | undefined>;
  if (!title) return res.status(400).json({ error: "title is required" });

  const candidates = titleToSlugs(title);
  const query = title.toLowerCase().replace(/[^a-z0-9]/g, "");

  try {
    const [avSnap, alSnap] = await Promise.all([
      fetch(`${FIREBASE_BASE}/animeverse_links.json?shallow=true`).then((r) => r.json()),
      fetch(`${FIREBASE_BASE}/anime_links.json?shallow=true`).then((r) => r.json()),
    ]);

    const allSlugs: string[] = [
      ...Object.keys(avSnap ?? {}),
      ...Object.keys(alSnap ?? {}),
    ];

    // Exact candidate match
    const exact = candidates.find((c) => allSlugs.includes(c));
    if (exact) return res.json({ slug: exact, match: "exact" });

    // Fuzzy: normalised slug contains query or vice-versa
    const fuzzy = allSlugs.find((s) => {
      const sn = s.replace(/-/g, "");
      return sn === query || sn.includes(query) || query.includes(sn);
    });
    if (fuzzy) return res.json({ slug: fuzzy, match: "fuzzy" });

    return res.status(404).json({ error: "No matching slug found" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ error: msg });
  }
});

export default router;
