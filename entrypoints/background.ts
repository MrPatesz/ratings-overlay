export default defineBackground(() => {
  type RatingRequest = {
    title: string;
    year?: string;
    mediaType?: 'film' | 'series';
  };

  type RatingResponse =
    | { found: true; rating: number; url: string }
    | { found: false }
    | { error: true }
    | { series: true };

  type ResolvedRatingResponse = Extract<
    RatingResponse,
    { found: true }
  >;

  type CacheEntry = {
    response: RatingResponse;
    expiresAt: number;
  };

  const CACHE_STORAGE_KEY = 'letterboxd-rating-cache-v7';
  const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
  const memoryCache = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<RatingResponse>>();

  const persistentCachePromise = (async () => {
    const stored = await browser.storage.local.get(CACHE_STORAGE_KEY);
    const entries =
      (stored[CACHE_STORAGE_KEY] as Record<string, CacheEntry> | undefined) ?? {};
    const now = Date.now();

    for (const [key, entry] of Object.entries(entries)) {
      if (
        entry.expiresAt > now &&
        'found' in entry.response &&
        entry.response.found
      ) {
        memoryCache.set(key, entry);
      }
    }
  })();

  const persistCache = async () => {
    const now = Date.now();
    for (const [key, entry] of memoryCache) {
      if (entry.expiresAt <= now) memoryCache.delete(key);
    }
    const entries = Object.fromEntries(memoryCache);
    await browser.storage.local.set({ [CACHE_STORAGE_KEY]: entries });
  };

  const getCachedResponse = (
    key: string,
  ): ResolvedRatingResponse | undefined => {
    const entry = memoryCache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      memoryCache.delete(key);
      void persistCache();
      return undefined;
    }
    return 'found' in entry.response && entry.response.found
      ? entry.response
      : undefined;
  };

  const setCachedResponse = (key: string, response: RatingResponse) => {
    if (!('found' in response) || !response.found) return;
    memoryCache.set(key, {
      response,
      expiresAt: Date.now() + CACHE_TTL_MS,
    });
    void persistCache();
  };

  const normalize = (value: string) =>
    value
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[-:]/g, ' ')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();

  const variants = (title: string) => {
    const cleaned = title
      .replace(/\s*\((?:feliratos változat|szinkronos változat|eredeti változat)\)\s*$/iu, '')
      .replace(/\s*[:\-]\s*(?:season|évad)\s*\d+\s*$/iu, '')
      .trim();
    const values = [cleaned, normalize(cleaned)];
    const beforeColon = cleaned.split(':')[0]?.trim();
    if (beforeColon && beforeColon.length >= 3) values.push(beforeColon);
    return [...new Set(values.filter(Boolean))];
  };

  const extractPageRating = (html: string): number | undefined => {
    const patterns = [
      /"aggregateRating"\s*:\s*\{[^}]*"ratingValue"\s*:\s*"?(5(?:\.0+)?|[0-4](?:\.\d+)?)"?/iu,
      /class=["'][^"']*average-rating[^"']*["'][^>]*>\s*<[^>]*>\s*(5(?:\.0+)?|[0-4](?:\.\d+)?)\s*</iu,
      /class=["'][^"']*average-rating[^"']*["'][^>]*>\s*(5(?:\.0+)?|[0-4](?:\.\d+)?)\s*</iu,
      /average[- ]rating[^>]*>[^<]*?(5(?:\.0+)?|[0-4](?:\.\d+)?)\s*</iu,
      /"ratingValue"\s*:\s*"?(5(?:\.0+)?|[0-4](?:\.\d+)?)"?/iu,
    ];
    for (const pattern of patterns) {
      const match = html.match(pattern);
      if (match) {
        const rating = Number(match[1]);
        if (rating >= 0 && rating <= 5) return rating;
      }
    }

    const histogramContext = html.match(/<section[^>]+class=["'][^"']*ratings-histogram-chart[^"']*["'][\s\S]{0,3000}?data-rating=["']([0-5](?:\.\d+)?)["']/iu);
    return histogramContext ? Number(histogramContext[1]) : undefined;
  };

  const extractTitle = (html: string) => {
    const match =
      html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/iu) ??
      html.match(/<meta[^>]+name=["']twitter:title["'][^>]+content=["']([^"']+)["']/iu);
    return match?.[1]
      ?.replace(/&amp;/giu, '&')
      .replace(/&#(?:x27|39);/giu, "'")
      .replace(/&(?:quot|#34);/giu, '"')
      .replace(/\s+\(\d{4}\)\s*$/, '')
      .trim();
  };

  const matchesTitle = (pageTitle: string | undefined, requestedTitle: string) => {
    if (!pageTitle) return true;
    const page = normalize(pageTitle);
    const wanted = normalize(requestedTitle);
    if (!page || !wanted) return true;
    return page.includes(wanted) || wanted.includes(page);
  };

  const titleSimilarity = (a: string, b: string): number => {
    const left = normalize(a);
    const right = normalize(b);
    if (!left || !right) return 0;
    if (left === right) return 1;
    if (left.includes(right) || right.includes(left)) {
      return Math.max(left.length, right.length) === 0
        ? 0
        : Math.min(left.length, right.length) /
          Math.max(left.length, right.length);
    }
    const bigrams = (value: string) => {
      const grams = new Set<string>();
      for (let index = 0; index < value.length - 1; index++) {
        grams.add(value.slice(index, index + 2));
      }
      return grams;
    };
    const leftGrams = bigrams(left);
    const rightGrams = bigrams(right);
    let overlap = 0;
    for (const gram of leftGrams) {
      if (rightGrams.has(gram)) overlap++;
    }
    return (2 * overlap) / (leftGrams.size + rightGrams.size);
  };

  const extractPageYear = (html: string): number | undefined => {
    const ogTitle = html.match(
      /<meta[^>]+(?:property|name)=["'][^"']*(?:og:title|twitter:title)[^"']*["'][^>]+content=["'][^"']*\((\d{4})\)["']/iu,
    );
    if (ogTitle) return Number(ogTitle[1]);

    const patterns = [
      /["'](?:dateCreated|datePublished|releaseDate)["']\s*:\s*["'](\d{4})(?:-|["'])/iu,
      /["'](?:releaseYear|year)["']\s*:\s*"?(\d{4})"?/iu,
      /<meta[^>]+(?:property|itemprop)=["'][^"']*(?:releaseDate|datePublished)[^"']*["'][^>]+content=["'][^"']*?(\d{4})/iu,
    ];
    for (const pattern of patterns) {
      const match = html.match(pattern);
      if (match) return Number(match[1]);
    }
    return undefined;
  };

  type MediaMetadata = {
    englishTitle: string;
    alternateTitles: string[];
    year?: number;
    kind: 'film' | 'series' | 'unknown';
  };

  const resolveMediaMetadata = async (
    title: string,
  ): Promise<MediaMetadata | undefined> => {
    const searchUrl =
      'https://www.wikidata.org/w/api.php?' +
      new URLSearchParams({
        action: 'wbsearchentities',
        search: title,
        language: 'hu',
        uselang: 'hu',
        limit: '10',
        format: 'json',
        origin: '*',
      });
    const searchResponse = await fetch(searchUrl, {
      headers: { Accept: 'application/json' },
    });
    if (!searchResponse.ok) return undefined;
    const search = await searchResponse.json() as {
      search?: Array<{ id?: string }>;
    };
    const ids = (search.search ?? [])
      .map((item) => item.id)
      .filter((id): id is string => Boolean(id));
    if (ids.length === 0) return undefined;

    const entityUrl =
      'https://www.wikidata.org/w/api.php?' +
      new URLSearchParams({
        action: 'wbgetentities',
        ids: ids.join('|'),
        props: 'labels|aliases|claims',
        languages: 'en|hu',
        format: 'json',
        origin: '*',
      });
    const entityResponse = await fetch(entityUrl, {
      headers: { Accept: 'application/json' },
    });
    if (!entityResponse.ok) return undefined;
    const entities = await entityResponse.json() as {
      entities?: Record<string, {
        labels?: Record<string, { value?: string }>;
        aliases?: Record<string, Array<{ value?: string }>>;
        claims?: Record<string, Array<{
          mainsnak?: {
            datavalue?: {
              value?: { id?: string; time?: string } | string;
            };
          };
        }>>;
      }>;
    };

    for (const id of ids) {
      const entity = entities.entities?.[id];
      if (!entity) continue;
      const entityTitles = [
        entity.labels?.en?.value,
        entity.labels?.hu?.value,
        ...(entity.aliases?.en ?? []).map((alias) => alias.value),
        ...(entity.aliases?.hu ?? []).map((alias) => alias.value),
      ].filter((value): value is string => Boolean(value));
      const exactEntityTitle = entityTitles.some(
        (entityTitle) =>
          normalize(entityTitle) === normalize(title) ||
          normalize(entityTitle).includes(normalize(title)) ||
          normalize(title).includes(normalize(entityTitle)),
      );
      if (!exactEntityTitle) continue;

      const classes =
        entity.claims?.P31?.map((claim) =>
          typeof claim.mainsnak?.datavalue?.value === 'object'
            ? claim.mainsnak.datavalue.value.id
            : undefined,
        ).filter((value): value is string => Boolean(value)) ?? [];
      if (classes.includes('Q5398426') || classes.includes('Q15416')) {
        return {
          englishTitle: entity.labels?.en?.value ?? entity.labels?.hu?.value ?? '',
          alternateTitles: (entity.aliases?.en ?? [])
            .map((alias) => alias.value)
            .filter((value): value is string => Boolean(value)),
          kind: 'series',
        };
      }

      const englishTitle =
        entity.labels?.en?.value ??
        entity.labels?.hu?.value;
      if (!englishTitle) continue;

      const releaseClaim = entity.claims?.P577?.[0];
      const releaseValue = releaseClaim?.mainsnak?.datavalue?.value;
      const releaseDate =
        typeof releaseValue === 'string'
          ? releaseValue
          : releaseValue?.time;
      const yearMatch = releaseDate?.match(/^([+-])?(\d{4})/u);
      return {
        englishTitle,
        alternateTitles: [
          ...(entity.aliases?.en ?? [])
            .map((alias) => alias.value)
            .filter((value): value is string => Boolean(value)),
          ...(entity.aliases?.hu ?? [])
            .map((alias) => alias.value)
            .filter((value): value is string => Boolean(value)),
        ],
        year: yearMatch ? Number(yearMatch[2]) : undefined,
        kind: 'film',
      };
    }
    return undefined;
  };

  const toSlug = (title: string) =>
    normalize(title)
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-+|-+$/gu, '');

  const describeLookup = (
    payload: RatingRequest,
    result: RatingResponse,
    reasons: string[],
  ) => {
    const label = `${payload.title}${payload.year ? ` (${payload.year})` : ''}`;
    if ('found' in result && result.found) {
      console.info(`[Letterboxd] RESOLVED "${label}"`, {
        rating: result.rating,
        url: result.url,
      });
    } else if ('series' in result && result.series) {
      console.info(
        `[Letterboxd] SERIES "${label}"`,
        reasons.length > 0 ? reasons.join('; ') : 'Identified as a TV series',
      );
    } else if ('error' in result && result.error) {
      console.error(
        `[Letterboxd] ERROR "${label}"`,
        reasons.length > 0 ? reasons.join('; ') : 'Unknown lookup failure',
      );
    } else {
      console.warn(
        `[Letterboxd] N/A "${label}"`,
        reasons.length > 0 ? reasons.join('; ') : 'No matching film or rating found',
      );
    }
  };

  browser.runtime.onMessage.addListener(
    (message: unknown): Promise<RatingResponse> | undefined => {
      if (
        typeof message !== 'object' ||
        message === null ||
        !('type' in message) ||
        message.type !== 'letterboxd-rating'
      ) {
        return undefined;
      }

      const payload = (message as { payload?: RatingRequest }).payload;
      if (!payload?.title) return Promise.resolve({ found: false });
      if (payload.mediaType === 'series') {
        const anchorTitle = payload.title;
        const result: RatingResponse = { series: true };
        describeLookup(payload, result, [
          `HBO poster URL identifies "${anchorTitle}" as a series`,
        ]);
        return Promise.resolve(result);
      }
      const effectivePayload: RatingRequest = {
        ...payload,
      };

      const cacheKey = `${normalize(payload.title)}|${effectivePayload.year ?? ''}`;
      const cachedBeforeLoad = memoryCache.get(cacheKey);
      const cached = cachedBeforeLoad
        ? getCachedResponse(cacheKey)
        : undefined;
      if (cached) {
        console.info(
          `[Letterboxd] RESOLVED "${payload.title}"${payload.year ? ` (${payload.year})` : ''}`,
          { source: 'cache', rating: cached.rating, url: cached.url },
        );
        return Promise.resolve(cached);
      }

      const existingLookup = inflight.get(cacheKey);
      if (existingLookup) return existingLookup;

      const lookup = (async (): Promise<RatingResponse> => {
        await persistentCachePromise;
        const persisted = getCachedResponse(cacheKey);
        if (persisted) {
          console.info(
            `[Letterboxd] RESOLVED "${payload.title}"${payload.year ? ` (${payload.year})` : ''}`,
            { source: 'persistent-cache', rating: persisted.rating, url: persisted.url },
          );
          return persisted;
        }

        let networkFailed = false;
        const reasons: string[] = [];

        let metadata: MediaMetadata | undefined;
        try {
          metadata = await resolveMediaMetadata(payload.title);
        } catch (error) {
          reasons.push(
            `Wikidata lookup failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (metadata?.kind === 'series') {
          const result: RatingResponse = { series: true };
          describeLookup(payload, result, [
            'Wikidata identified this as a TV series',
          ]);
          return result;
        }

        const lookupVariants =
          metadata?.englishTitle
            ? [
                metadata.englishTitle,
                ...metadata.alternateTitles,
                ...variants(payload.title),
              ]
            : variants(payload.title);
        const lookupYear =
          effectivePayload.year ??
          metadata?.year?.toString();

        for (const variant of lookupVariants) {
          const directSlug = toSlug(variant);
          if (directSlug) {
            const directUrl = `https://letterboxd.com/film/${directSlug}/`;
            try {
              const directResponse = await fetch(directUrl, {
                headers: { Accept: 'text/html' },
              });
              if (directResponse.ok) {
                const directHtml = await directResponse.text();
                const candidateYear = extractPageYear(directHtml);
                const yearMatches =
                  !lookupYear ||
                  candidateYear === undefined ||
                  candidateYear === Number(lookupYear);
                const titleMatches = lookupVariants.some((variant) =>
                  matchesTitle(extractTitle(directHtml), variant),
                );
                if (yearMatches && titleMatches) {
                  const rating = extractPageRating(directHtml);
                  if (rating !== undefined) {
                    const response: RatingResponse = {
                      found: true,
                      rating,
                      url: directUrl,
                    };
                    setCachedResponse(cacheKey, response);
                    describeLookup(payload, response, reasons);
                    return response;
                  }
                }
              } else if (
                directResponse.status === 403 ||
                directResponse.status === 429 ||
                directResponse.status >= 500
              ) {
                networkFailed = true;
                reasons.push(
                  `Direct ${directUrl} returned HTTP ${directResponse.status}`,
                );
              }
            } catch (error) {
              networkFailed = true;
              reasons.push(
                `Direct ${directUrl} failed: ${error instanceof Error ? error.message : String(error)}`,
              );
              // Fall through to Letterboxd search.
            }
          }

          const searchUrl = `https://letterboxd.com/s/search/films/?q=${encodeURIComponent(variant)}`;
          let searchHtml: string;

          try {
            const searchResponse = await fetch(searchUrl, {
              headers: { Accept: 'text/html' },
            });
            if (!searchResponse.ok) {
              if (
                searchResponse.status === 403 ||
                searchResponse.status === 429 ||
                searchResponse.status >= 500
              ) {
                networkFailed = true;
                reasons.push(
                  `Search returned HTTP ${searchResponse.status}: ${searchUrl}`,
                );
              }
              continue;
            }
            searchHtml = await searchResponse.text();
          } catch (error) {
            networkFailed = true;
            reasons.push(
              `Search request failed: ${error instanceof Error ? error.message : String(error)} (${searchUrl})`,
            );
            continue;
          }

          const slugs = [
            ...new Set(
              [...searchHtml.matchAll(/href=["']\/film\/([a-z0-9-]+)\/["']/giu)]
                .map((match) => match[1])
                .filter((slug): slug is string => Boolean(slug)),
            ),
          ].filter(
            (slug) =>
              slug.length >= 2 &&
              !['film', 'films', 'search', 'letterboxd'].includes(slug),
          );

          for (const slug of slugs.slice(0, 6)) {
            const url = `https://letterboxd.com/film/${slug}/`;
            try {
              const pageResponse = await fetch(url, {
                headers: { Accept: 'text/html' },
              });
              if (!pageResponse.ok) {
                if (
                  pageResponse.status === 403 ||
                  pageResponse.status === 429 ||
                  pageResponse.status >= 500
                ) {
                  networkFailed = true;
                  reasons.push(
                    `Candidate ${url} returned HTTP ${pageResponse.status}`,
                  );
                }
                continue;
              }
              const pageHtml = await pageResponse.text();

              const candidateYear = extractPageYear(pageHtml);
              const candidateTitle = extractTitle(pageHtml) ?? '';
              const titleScore = Math.max(
                0,
                ...lookupVariants.map((lookupTitle) =>
                  titleSimilarity(candidateTitle, lookupTitle),
                ),
              );
              const knownYear = Number(lookupYear);
              const yearMatches =
                !lookupYear ||
                candidateYear === undefined ||
                Number.isNaN(knownYear) ||
                Math.abs(candidateYear - knownYear) <= 1;
              if (!yearMatches || titleScore < 0.55) {
                reasons.push(
                  `Rejected ${url}: title="${candidateTitle || 'unknown'}", year=${candidateYear ?? 'unknown'}, score=${titleScore.toFixed(2)}`,
                );
                continue;
              }

              const rating = extractPageRating(pageHtml);
              if (rating !== undefined) {
                const response: RatingResponse = { found: true, rating, url };
                setCachedResponse(cacheKey, response);
                describeLookup(payload, response, reasons);
                return response;
              }
            } catch (error) {
              networkFailed = true;
              reasons.push(
                `Candidate ${url} failed: ${error instanceof Error ? error.message : String(error)}`,
              );
              // Continue to the next candidate.
            }
          }
        }

        const result: RatingResponse = networkFailed
          ? { error: true }
          : { found: false };
        describeLookup(payload, result, reasons);
        return result;
      })();

      inflight.set(cacheKey, lookup);
      void lookup.finally(() => inflight.delete(cacheKey));
      return lookup;
    },
  );
});
