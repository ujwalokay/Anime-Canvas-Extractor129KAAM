import { Router } from "express";

const router = Router();

const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.5",
  "Accept-Encoding": "identity",
  "Cache-Control": "no-cache",
  "X-Requested-With": "XMLHttpRequest",
};

/**
 * GET /api/koto/search?q=...&limit=10
 * Searches anikoto.cz for anime matching the query.
 * Returns [{ slug, title, thumbnail }]
 *
 * anikoto.cz AJAX search: GET /ajax/anime/search?keyword=QUERY
 * Response: { status: 200, result: { html: "..." } }
 * Each result is <a class="item" href="https://anikoto.cz/watch/{slug}">...title...thumbnail...
 */
/**
 * GET /api/koto/stream?malId={malId}&ep={ep}
 *
 * Two-step pipeline to get the CDN player URL for an anime episode:
 *   1. GET mapper.nekostream.site/api/mal/{malId}/{ep}/{timestamp}
 *      → returns encrypted base64 URLs (data-link-id values)
 *   2. GET anikoto.cz/ajax/server?get={encryptedUrl}
 *      → anikoto.cz server decrypts and returns the actual CDN player URL
 *
 * Returns { url: string, skipData: object|null, isDub: boolean }
 */
router.get("/koto/stream", async (req, res) => {
  const malId = (req.query.malId as string | undefined)?.trim();
  const ep = (req.query.ep as string | undefined)?.trim();

  if (!malId || !ep) {
    return res.status(400).json({ error: "malId and ep query params required" });
  }

  const timestamp = Math.floor(Date.now() / 1000);

  try {
    // ── Step 1: mapper.nekostream.site ────────────────────────────────────────
    const mapperUrl = `https://mapper.nekostream.site/api/mal/${malId}/${ep}/${timestamp}`;
    const mapperResp = await fetch(mapperUrl, {
      headers: {
        ...BROWSER_HEADERS,
        Origin: "https://anikoto.cz",
        Referer: "https://anikoto.cz/",
        Host: "mapper.nekostream.site",
      },
    });

    if (!mapperResp.ok) {
      return res.status(502).json({ error: `Mapper returned ${mapperResp.status}` });
    }

    const mapperData = (await mapperResp.json()) as Record<string, unknown>;

    // Find the first source that has a sub (preferred) or dub URL
    let encryptedUrl: string | null = null;
    let isDub = false;

    for (const [source, data] of Object.entries(mapperData)) {
      if (source === "status") continue;
      const d = data as Record<string, { url?: string }> | null;
      if (d?.sub?.url) {
        encryptedUrl = d.sub.url;
        isDub = false;
        break;
      }
      if (!encryptedUrl && d?.dub?.url) {
        encryptedUrl = d.dub.url;
        isDub = true;
      }
    }

    if (!encryptedUrl) {
      return res.status(404).json({ error: "No stream URL found for this episode" });
    }

    // ── Step 2: anikoto.cz/ajax/server — server-side decryption ──────────────
    const serverResp = await fetch(
      `https://anikoto.cz/ajax/server?get=${encodeURIComponent(encryptedUrl)}`,
      {
        headers: {
          ...BROWSER_HEADERS,
          Origin: "https://anikoto.cz",
          Referer: "https://anikoto.cz/watch/",
          Host: "anikoto.cz",
        },
      }
    );

    if (!serverResp.ok) {
      return res.status(502).json({ error: `anikoto server returned ${serverResp.status}` });
    }

    const serverData = (await serverResp.json()) as {
      status: number;
      result?: { url?: string; skip_data?: unknown };
      message?: string;
    };

    if (serverData.status !== 200 || !serverData.result?.url) {
      return res.status(502).json({ error: serverData.message ?? "No URL in server response" });
    }

    return res.json({
      url: serverData.result.url,
      skipData: serverData.result.skip_data ?? null,
      isDub,
    });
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
          ...BROWSER_HEADERS,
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

    // result may be an object with html key, or a raw string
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

    // Each result: <a class="item" href="https://anikoto.cz/watch/{slug}">
    //   <div class="poster"><span><img src="THUMB"/></span></div>
    //   <div class="info"><div class="name d-title" data-jp="...">TITLE</div>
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

    // Fallback: extract slugs + titles from href/title attrs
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
