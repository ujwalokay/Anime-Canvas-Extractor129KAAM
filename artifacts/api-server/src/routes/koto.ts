import { Router } from "express";

const router = Router();

const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.5",
  "Accept-Encoding": "identity",
  "Cache-Control": "no-cache",
};

const AJAX_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.5",
  "Accept-Encoding": "identity",
  "Cache-Control": "no-cache",
  "X-Requested-With": "XMLHttpRequest",
};

/**
 * Fetches the anikoto.cz watch page for a given slug+ep and extracts all
 * data-link-id attribute values. These are the encrypted CDN player URLs.
 */
async function fetchLinkIdsFromPage(slug: string, ep: number): Promise<string[]> {
  const pageUrl = `https://anikoto.cz/watch/${encodeURIComponent(slug)}/ep-${ep}`;
  const resp = await fetch(pageUrl, {
    headers: {
      ...BROWSER_HEADERS,
      Referer: "https://anikoto.cz/",
      Host: "anikoto.cz",
    },
  });
  if (!resp.ok) return [];
  const html = await resp.text();

  const linkIds: string[] = [];
  const re = /data-link-id="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const val = m[1].trim();
    if (val && !linkIds.includes(val)) linkIds.push(val);
  }
  return linkIds;
}

/**
 * Calls anikoto.cz/ajax/server?get={encryptedUrl} to decrypt an encrypted
 * data-link-id into an actual CDN player URL.
 */
async function decryptLinkId(encryptedUrl: string): Promise<{ url: string; skipData: unknown } | null> {
  const resp = await fetch(
    `https://anikoto.cz/ajax/server?get=${encodeURIComponent(encryptedUrl)}`,
    {
      headers: {
        ...AJAX_HEADERS,
        Origin: "https://anikoto.cz",
        Referer: "https://anikoto.cz/watch/",
        Host: "anikoto.cz",
      },
    }
  );
  if (!resp.ok) return null;
  const data = (await resp.json()) as {
    status: number;
    result?: { url?: string; skip_data?: unknown };
    message?: string;
  };
  if (data.status !== 200 || !data.result?.url) return null;
  return { url: data.result.url, skipData: data.result.skip_data ?? null };
}

/**
 * GET /api/koto/stream?slug={kotoSlug}&ep={episodeNumber}
 *
 * Scrapes the anikoto.cz watch page for the given slug + episode number,
 * extracts data-link-id values, then decrypts them via anikoto.cz/ajax/server
 * to get the actual CDN player URL.
 *
 * Returns { url: string, skipData: object|null }
 *
 * Legacy fallback: also accepts malId param and uses mapper.nekostream.site
 * if slug is not provided.
 */
router.get("/koto/stream", async (req, res) => {
  const slug = (req.query.slug as string | undefined)?.trim();
  const ep = (req.query.ep as string | undefined)?.trim();
  const malId = (req.query.malId as string | undefined)?.trim();

  req.log.info({ slug, ep, malId }, "koto/stream params");

  if (!ep) {
    return res.status(400).json({ error: "ep query param required" });
  }

  // ── Primary path: slug-based page scraping ────────────────────────────────
  if (slug) {
    try {
      const linkIds = await fetchLinkIdsFromPage(slug, parseInt(ep));

      if (linkIds.length === 0) {
        // Page fetch failed or no links found — try mapper fallback if malId available
        if (!malId) {
          return res.status(404).json({ error: "No stream URL found for this episode" });
        }
      } else {
        // Try each link ID until one decrypts successfully
        for (const linkId of linkIds) {
          try {
            const result = await decryptLinkId(linkId);
            if (result?.url) {
              return res.json({ url: result.url, skipData: result.skipData });
            }
          } catch {
            // try next
          }
        }

        // All link IDs failed decryption
        if (!malId) {
          return res.status(404).json({ error: "No stream URL found for this episode" });
        }
      }
    } catch (err: unknown) {
      if (!malId) {
        const msg = err instanceof Error ? err.message : "Unknown error";
        return res.status(502).json({ error: msg });
      }
    }
  }

  // ── Fallback/legacy path: mapper.nekostream.site ──────────────────────────
  if (!malId) {
    return res.status(400).json({ error: "slug or malId query param required" });
  }

  const timestamp = Math.floor(Date.now() / 1000);

  try {
    const mapperUrl = `https://mapper.nekostream.site/api/mal/${malId}/${ep}/${timestamp}`;
    const mapperResp = await fetch(mapperUrl, {
      headers: {
        ...AJAX_HEADERS,
        Origin: "https://anikoto.cz",
        Referer: "https://anikoto.cz/",
        Host: "mapper.nekostream.site",
      },
    });

    if (!mapperResp.ok) {
      return res.status(502).json({ error: `Mapper returned ${mapperResp.status}` });
    }

    const mapperData = (await mapperResp.json()) as Record<string, unknown>;

    let encryptedUrl: string | null = null;
    let isDub = false;

    for (const [source, data] of Object.entries(mapperData)) {
      if (source === "status") continue;
      const d = data as Record<string, { url?: string }> | null;
      if (d?.sub?.url) { encryptedUrl = d.sub.url; isDub = false; break; }
      if (!encryptedUrl && d?.dub?.url) { encryptedUrl = d.dub.url; isDub = true; }
    }

    if (!encryptedUrl) {
      return res.status(404).json({ error: "No stream URL found for this episode" });
    }

    const result = await decryptLinkId(encryptedUrl);
    if (!result?.url) {
      return res.status(502).json({ error: "No URL in server response" });
    }

    return res.json({ url: result.url, skipData: result.skipData, isDub });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    return res.status(502).json({ error: msg });
  }
});

router.get("/koto/search", async (req, res) => {
  const q = (req.query.q as string | undefined)?.trim();
  const limit = Math.min(parseInt((req.query.limit as string) || "10"), 20);
  if (!q) return res.status(400).json({ error: "q query param required" });

  try {
    const upstream = await fetch(
      `https://anikoto.cz/ajax/anime/search?keyword=${encodeURIComponent(q)}`,
      {
        headers: {
          ...AJAX_HEADERS,
          Referer: "https://anikoto.cz/",
          Host: "anikoto.cz",
        },
      }
    );
    if (!upstream.ok) {
      return res.status(upstream.status).json({ error: `anikoto.cz returned ${upstream.status}`, results: [] });
    }

    const data = await upstream.json() as {
      status: number;
      result?: { html?: string } | string;
    };

    let html = "";
    if (typeof data.result === "object" && data.result !== null) {
      html = (data.result as { html?: string }).html ?? "";
    } else if (typeof data.result === "string") {
      html = data.result;
    }

    if (!html) {
      return res.json({ results: [], query: q, total: 0 });
    }

    const results: { slug: string; title: string; thumbnail: string }[] = [];
    const seen = new Set<string>();

    const blockRe = /href="https?:\/\/anikoto\.cz\/watch\/([^"\/\s]+)"[\s\S]*?<img[^>]+src="([^"]*)"[\s\S]*?class="[^"]*d-title[^"]*"[^>]*>([^<]+)</g;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(html)) !== null && results.length < limit) {
      const slug = m[1].trim();
      const thumbnail = m[2].trim();
      const title = m[3].trim();
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      results.push({ slug, title, thumbnail });
    }

    if (results.length === 0) {
      const slugRe = /href="https?:\/\/anikoto\.cz\/watch\/([^"\/\s]+)"/g;
      while ((m = slugRe.exec(html)) !== null && results.length < limit) {
        const slug = m[1].trim();
        if (!slug || seen.has(slug)) continue;
        seen.add(slug);
        results.push({ slug, title: slug, thumbnail: "" });
      }
    }

    return res.json({ results, query: q, total: results.length });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Unknown error";
    return res.status(502).json({ error: msg, results: [] });
  }
});

export default router;
