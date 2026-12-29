export default defineBackground(() => {
  type RatingRequest = {
    title: string;
    year?: string;
    mediaType?: 'film' | 'series' | 'live';
  };

  type RatingResponse =
    | { status: 'found'; rating: number; url: string }
    | { status: 'not-found' }
    | { status: 'error' }
    | { status: 'series' }
    | { status: 'live' };

  type ResolvedRatingResponse = Extract<
    RatingResponse,
    { status: 'found' }
  >;

  type CacheEntry = {
    response: ResolvedRatingResponse;
    expiresAt: number | null;
  };

  const CACHE_STORAGE_KEY = 'letterboxd-rating-cache-v9';
  const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
  const memoryCache = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<RatingResponse>>();

  const createRateLimiter = (maxConcurrent: number, minDelayMs: number) => {
    let active = 0;
    let lastStart = 0;
    const queue: Array<() => void> = [];

    const drain = () => {
      if (active >= maxConcurrent || queue.length === 0) return;
      const now = Date.now();
      const wait = Math.max(0, lastStart + minDelayMs - now);
      if (wait > 0) {
        setTimeout(drain, wait);
        return;
      }
      const next = queue.shift();
      if (!next) return;
      active++;
      lastStart = Date.now();
      next();
    };

    return <T>(task: () => Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        queue.push(() => {
          task()
            .then(resolve, reject)
            .finally(() => {
              active--;
              drain();
            });
        });
        drain();
      });
  };

  const scheduleWikidata = createRateLimiter(2, 200);
  const scheduleLetterboxd = createRateLimiter(3, 100);

  const FILM_CLASSES = new Set([
    'Q11424', // film
    'Q24869', // feature film
    'Q24862', // short film
    'Q202866', // animated film
    'Q29168811', // animated feature film
    'Q93204', // documentary film
    'Q506240', // television film
    'Q226730', // silent film
    'Q20650540', // anime film
    'Q1261214', // direct-to-video film
  ]);

  const SERIES_CLASSES = new Set([
    'Q5398426', // television series
    'Q15416', // television program
    'Q1259759', // miniseries
    'Q581714', // animated television series
    'Q117467246', // animated television series
    'Q63952888', // anime television series
    'Q526877', // web series
  ]);

  const isCacheEntryExpired = (entry: CacheEntry, now: number) =>
    typeof entry.expiresAt === 'number' && entry.expiresAt <= now;

  const isPermanentCacheYear = (year: number | undefined) =>
    year !== undefined && new Date().getFullYear() - year >= 2;

  const persistentCachePromise = (async () => {
    const stored = await browser.storage.local.get(CACHE_STORAGE_KEY);
    const entries =
      (stored[CACHE_STORAGE_KEY] as Record<string, CacheEntry> | undefined) ?? {};
    const now = Date.now();

    for (const [key, entry] of Object.entries(entries)) {
      if (!isCacheEntryExpired(entry, now) && entry.response?.status === 'found') {
        memoryCache.set(key, entry);
      }
    }
  })();

  const persistCache = async () => {
    const now = Date.now();
    for (const [key, entry] of memoryCache) {
      if (isCacheEntryExpired(entry, now)) memoryCache.delete(key);
    }
    const entries = Object.fromEntries(memoryCache);
    await browser.storage.local.set({ [CACHE_STORAGE_KEY]: entries });
  };

  const getCachedResponse = (
    key: string,
  ): ResolvedRatingResponse | undefined => {
    const entry = memoryCache.get(key);
    if (!entry) return undefined;
    if (isCacheEntryExpired(entry, Date.now())) {
      memoryCache.delete(key);
      void persistCache();
      return undefined;
    }
    return entry.response.status === 'found' ? entry.response : undefined;
  };

  const setCachedResponse = (
    key: string,
    response: RatingResponse,
    releaseYear?: number,
  ) => {
    if (response.status !== 'found') return;
    memoryCache.set(key, {
      response,
      expiresAt: isPermanentCacheYear(releaseYear)
        ? null
        : Date.now() + CACHE_TTL_MS,
    });
    void persistCache();
  };

  const normalize = (value: string) =>
    value
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[-–—:]/g, ' ')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();

  const dedupeVariants = (titles: string[]) => {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const raw of titles) {
      const cleaned = raw.trim();
      if (!cleaned) continue;
      const key = normalize(cleaned);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      result.push(cleaned);
    }
    return result;
  };

  const cleanTitle = (title: string) => {
    let cleaned = title.trim();
    const editionSuffix =
      /\s*\([^()]*(?:változat|verzió|edition|version|cut|unrated|extended|director'?s|theatrical|subtitled|dubbed|remastered|restored|uncut|imax|3d|4k|uhd)[^()]*\)\s*$/iu;
    while (editionSuffix.test(cleaned)) {
      cleaned = cleaned.replace(editionSuffix, '').trim();
    }
    return cleaned
      .replace(/\s*[:\-–—]\s*(?:season|évad)\s*\d+\s*$/iu, '')
      .trim();
  };

  const variants = (title: string) => {
    const cleaned = cleanTitle(title);
    const values = [cleaned];
    if (cleaned.includes(' / ')) {
      for (const part of cleaned.split(/\s+\/\s+/u)) {
        const trimmed = part.trim();
        if (trimmed.length >= 3) values.push(trimmed);
      }
    }
    const beforeColon = cleaned.split(':')[0]?.trim();
    if (beforeColon && beforeColon.length >= 3) values.push(beforeColon);
    const beforeDash = cleaned.split(/\s+[-–—]\s+/u)[0]?.trim();
    if (beforeDash && beforeDash.length >= 3) values.push(beforeDash);
    const commaIdx = cleaned.indexOf(', ');
    if (commaIdx >= 4 && cleaned.length - commaIdx - 2 >= 15) {
      values.push(cleaned.slice(0, commaIdx).trim());
    }
    return dedupeVariants(values);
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

  const decodeHtmlEntities = (value: string) =>
    value
      .replace(/&amp;/giu, '&')
      .replace(/&apos;/giu, "'")
      .replace(/&quot;/giu, '"')
      .replace(/&nbsp;/giu, ' ')
      .replace(/&lt;/giu, '<')
      .replace(/&gt;/giu, '>')
      .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) =>
        String.fromCodePoint(Number.parseInt(hex, 16)),
      )
      .replace(/&#(\d+);/gu, (_, dec: string) =>
        String.fromCodePoint(Number.parseInt(dec, 10)),
      );

  const extractTitle = (html: string) => {
    const match =
      html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/iu) ??
      html.match(/<meta[^>]+name=["']twitter:title["'][^>]+content=["']([^"']+)["']/iu);
    if (!match?.[1]) return undefined;
    return decodeHtmlEntities(match[1])
      .replace(/\s+\(\d{4}\)\s*$/, '')
      .trim();
  };

  type PageTitles = {
    primary?: string;
    original?: string;
    altParts: string[];
  };

  const extractPageTitles = (html: string): PageTitles => {
    const primary = extractTitle(html);

    const origMatch = html.match(
      /class=["'][^"']*originalname[^"']*["'][^>]*>([\s\S]*?)<\/h[1-6]>/iu,
    );
    const original = origMatch?.[1]
      ? decodeHtmlEntities(origMatch[1].replace(/<[^>]+>/gu, '')).trim() || undefined
      : undefined;

    const altMatch = html.match(
      /Alternative Titles\s*<\/span>\s*<\/h3>\s*<div[^>]*>\s*<p[^>]*>([\s\S]*?)<\/p>/iu,
    );
    const altParts = altMatch?.[1]
      ? decodeHtmlEntities(altMatch[1].replace(/<[^>]+>/gu, ''))
          .split(',')
          .map((part) => part.trim())
          .filter(Boolean)
      : [];

    return { primary, original, altParts };
  };

  const bestPageTitleSimilarity = (
    pageTitles: PageTitles,
    requestedTitle: string,
  ): number => {
    let best = 0;
    const check = (candidate: string | undefined) => {
      if (!candidate) return;
      const score = titleSimilarity(candidate, requestedTitle);
      if (score > best) best = score;
    };

    check(pageTitles.primary);
    check(pageTitles.original);

    const { altParts } = pageTitles;
    if (altParts.length > 0 && best < 1) {
      for (const part of altParts) {
        check(part);
        if (best >= 1) return best;
      }
      // Rejoin adjacent comma-split parts so titles containing commas (e.g. "Te, én és ő") still match.
      const maxWindow = Math.min(
        altParts.length,
        Math.max(2, (requestedTitle.match(/,/gu)?.length ?? 0) + 1),
      );
      for (let windowLen = 2; windowLen <= maxWindow; windowLen++) {
        for (let i = 0; i <= altParts.length - windowLen; i++) {
          check(altParts.slice(i, i + windowLen).join(', '));
          if (best >= 1) return best;
        }
      }
    }

    return best;
  };

  const matchesPageTitles = (pageTitles: PageTitles, requestedTitle: string) => {
    const hasAnyTitle =
      Boolean(pageTitles.primary) ||
      Boolean(pageTitles.original) ||
      pageTitles.altParts.length > 0;
    if (!hasAnyTitle) return true;
    const wanted = normalize(requestedTitle);
    if (!wanted) return true;
    return bestPageTitleSimilarity(pageTitles, requestedTitle) >= 0.75;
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
    letterboxdSlug?: string;
    year?: number;
    years?: number[];
    kind: 'film' | 'series' | 'unknown';
  };

  type WikidataEntity = {
    labels?: Record<string, { value?: string }>;
    aliases?: Record<string, Array<{ value?: string }>>;
    claims?: Record<string, Array<{
      mainsnak?: {
        datavalue?: {
          value?: { id?: string; time?: string } | string;
        };
      };
    }>>;
  };

  const fetchWikidataJson = async <T>(url: string): Promise<T | undefined> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await scheduleWikidata(() =>
        fetch(url, { headers: { Accept: 'application/json' } }),
      );
      if (response.status === 429 && attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      if (!response.ok) return undefined;
      const text = await response.text();
      if (!text.trim().startsWith('{')) {
        if (attempt === 0) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          continue;
        }
        return undefined;
      }
      return JSON.parse(text) as T;
    }
    return undefined;
  };

  const sanitizeForCirrus = (value: string) =>
    value
      .replace(/[-–—:/\\"]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const resolveMediaMetadata = async (
    title: string,
    requestedYear?: string,
    expectedMediaType?: 'film' | 'series',
  ): Promise<MediaMetadata | undefined> => {
    const normTitle = normalize(title);
    const reqYearNum = requestedYear ? Number(requestedYear) : undefined;
    const validReqYear =
      reqYearNum !== undefined && !Number.isNaN(reqYearNum) ? reqYearNum : undefined;

    const fetchEntities = async (ids: string[]) => {
      if (ids.length === 0) return [];
      const entityUrl =
        'https://www.wikidata.org/w/api.php?' +
        new URLSearchParams({
          action: 'wbgetentities',
          ids: ids.join('|'),
          props: 'labels|aliases|claims',
          languages: 'en|mul|hu',
          format: 'json',
          origin: '*',
        });
      const data = await fetchWikidataJson<{
        entities?: Record<string, WikidataEntity>;
      }>(entityUrl);
      if (!data?.entities) return [];
      return ids
        .map((id) => ({ id, entity: data.entities?.[id] }))
        .filter((item): item is { id: string; entity: WikidataEntity } => Boolean(item.entity));
    };

    const scoreEntities = (
      items: Array<{ id: string; entity: WikidataEntity }>,
      compareTitle = title,
    ): (MediaMetadata & { score: number }) | undefined => {
      const compareNorm = normalize(compareTitle);
      let bestFilm: (MediaMetadata & { score: number }) | undefined;
      let bestSeries: (MediaMetadata & { score: number }) | undefined;

      for (let index = 0; index < items.length; index++) {
        const item = items[index];
        if (!item) continue;
        const { entity } = item;
        const classes =
          entity.claims?.P31?.map((claim) =>
            typeof claim.mainsnak?.datavalue?.value === 'object'
              ? claim.mainsnak.datavalue.value.id
              : undefined,
          ).filter((value): value is string => Boolean(value)) ?? [];

        const rawLetterboxdSlug = entity.claims?.P6127?.[0]?.mainsnak?.datavalue?.value;
        const letterboxdSlug =
          typeof rawLetterboxdSlug === 'string' && rawLetterboxdSlug.trim()
            ? rawLetterboxdSlug.trim()
            : undefined;
        const hasTmdbMovie = Boolean(entity.claims?.P4947?.[0]?.mainsnak?.datavalue?.value);

        const isFilm =
          Boolean(letterboxdSlug) ||
          hasTmdbMovie ||
          classes.some((cls) => FILM_CLASSES.has(cls));
        const isSeries = !isFilm && classes.some((cls) => SERIES_CLASSES.has(cls));
        if (!isFilm && !isSeries) continue;

        const entityTitles = [
          entity.labels?.hu?.value,
          entity.labels?.en?.value,
          entity.labels?.mul?.value,
          ...(entity.aliases?.hu ?? []).map((alias) => alias.value),
          ...(entity.aliases?.en ?? []).map((alias) => alias.value),
          ...(entity.aliases?.mul ?? []).map((alias) => alias.value),
        ].filter((value): value is string => Boolean(value));

        const exactMatch = entityTitles.some((t) => normalize(t) === compareNorm);
        const bestSim = Math.max(
          0,
          ...entityTitles.map((t) => titleSimilarity(t, compareTitle)),
        );
        if (!exactMatch && bestSim < 0.65) continue;

        const dateClaims = [
          ...(entity.claims?.P577 ?? []),
          ...(entity.claims?.P580 ?? []),
        ];
        const years = dateClaims
          .map((claim) => {
            const releaseValue = claim.mainsnak?.datavalue?.value;
            const releaseDate =
              typeof releaseValue === 'string'
                ? releaseValue
                : releaseValue?.time;
            const yearMatch = releaseDate?.match(/^[+-]?(\d{4})/u);
            return yearMatch ? Number(yearMatch[1]) : undefined;
          })
          .filter((value): value is number => typeof value === 'number');
        const uniqueYears = [...new Set(years)];
        const year = uniqueYears.length > 0 ? Math.min(...uniqueYears) : undefined;

        let score = exactMatch ? 100 : Math.round(bestSim * 70);
        score -= index * 2;
        if (letterboxdSlug) score += 25;
        if (hasTmdbMovie) score += 10;

        if (validReqYear !== undefined && uniqueYears.length > 0) {
          if (uniqueYears.includes(validReqYear)) score += 80;
          else if (uniqueYears.some((y) => Math.abs(y - validReqYear) <= 1)) score += 40;
          else score -= 140;
        }

        const englishTitle =
          entity.labels?.en?.value ??
          entity.labels?.mul?.value ??
          entity.labels?.hu?.value;
        if (!englishTitle) continue;

        const candidate: MediaMetadata & { score: number } = {
          englishTitle,
          alternateTitles: dedupeVariants([
            ...(entity.labels?.mul?.value ? [entity.labels.mul.value] : []),
            ...(entity.aliases?.en ?? [])
              .map((alias) => alias.value)
              .filter((value): value is string => Boolean(value)),
            ...(entity.aliases?.mul ?? [])
              .map((alias) => alias.value)
              .filter((value): value is string => Boolean(value)),
            ...(entity.aliases?.hu ?? [])
              .map((alias) => alias.value)
              .filter((value): value is string => Boolean(value)),
          ]),
          letterboxdSlug,
          year,
          years: uniqueYears,
          kind: isFilm ? 'film' : 'series',
          score,
        };

        if (isFilm) {
          if (!bestFilm || candidate.score > bestFilm.score) bestFilm = candidate;
        } else {
          if (!bestSeries || candidate.score > bestSeries.score) bestSeries = candidate;
        }
      }

      if (bestFilm && bestFilm.score > 0) return bestFilm;
      if (expectedMediaType === 'film') return bestFilm;
      return bestSeries ?? bestFilm;
    };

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
    const search = await fetchWikidataJson<{
      search?: Array<{ id?: string }>;
    }>(searchUrl);
    const wbIds = (search?.search ?? [])
      .map((item) => item.id)
      .filter((id): id is string => Boolean(id));

    const wbBest = scoreEntities(await fetchEntities(wbIds));
    const wbYearSatisfied =
      validReqYear === undefined ||
      !wbBest?.years?.length ||
      wbBest.years.some((y) => Math.abs(y - validReqYear) <= 1);
    if (
      wbBest &&
      wbYearSatisfied &&
      (wbBest.kind === 'film' ||
        (wbBest.kind === 'series' &&
          expectedMediaType !== 'film' &&
          wbBest.score >= 80))
    ) {
      return wbBest;
    }

    const cleanQuery = sanitizeForCirrus(title);
    if (!cleanQuery) return wbBest;

    const runCirrusSearch = async (srsearch: string) => {
      const srUrl =
        'https://www.wikidata.org/w/api.php?' +
        new URLSearchParams({
          action: 'query',
          list: 'search',
          srsearch,
          srnamespace: '0',
          srlimit: '10',
          format: 'json',
          origin: '*',
        });
      const sr = await fetchWikidataJson<{
        query?: { search?: Array<{ title?: string }> };
      }>(srUrl);
      return (sr?.query?.search ?? [])
        .map((item) => item.title)
        .filter((id): id is string => Boolean(id));
    };

    let srIds = await runCirrusSearch(
      validReqYear !== undefined
        ? `${cleanQuery} ${validReqYear} haswbstatement:P31=Q11424`
        : `${cleanQuery} haswbstatement:P31=Q11424`,
    );
    if (srIds.length === 0 && validReqYear !== undefined) {
      srIds = await runCirrusSearch(`${cleanQuery} haswbstatement:P31=Q11424`);
    }
    if (srIds.length === 0) {
      srIds = await runCirrusSearch(`${cleanQuery} haswbstatement:P6127`);
    }
    if (srIds.length === 0 && expectedMediaType !== 'film') {
      srIds = await runCirrusSearch(`${cleanQuery} haswbstatement:P31=Q5398426`);
    }

    const srBest = scoreEntities(await fetchEntities(srIds));
    if (srBest && (!wbBest || srBest.score > wbBest.score)) {
      return srBest;
    }
    if (wbBest) return wbBest;

    for (const fallbackVariant of variants(title).slice(1, 3)) {
      const fallbackUrl =
        'https://www.wikidata.org/w/api.php?' +
        new URLSearchParams({
          action: 'wbsearchentities',
          search: fallbackVariant,
          language: 'hu',
          uselang: 'hu',
          limit: '5',
          format: 'json',
          origin: '*',
        });
      const fallbackSearch = await fetchWikidataJson<{
        search?: Array<{ id?: string }>;
      }>(fallbackUrl);
      const fallbackIds = (fallbackSearch?.search ?? [])
        .map((item) => item.id)
        .filter((id): id is string => Boolean(id));
      if (fallbackIds.length === 0) continue;
      const fallbackNorm = normalize(fallbackVariant);
      const fallbackEntities = await fetchEntities(fallbackIds);
      const matched = fallbackEntities.filter(({ entity }) => {
        const labels = [
          entity.labels?.hu?.value,
          entity.labels?.en?.value,
          entity.labels?.mul?.value,
          ...(entity.aliases?.hu ?? []).map((a) => a.value),
          ...(entity.aliases?.en ?? []).map((a) => a.value),
        ].filter((v): v is string => Boolean(v));
        return labels.some((l) => normalize(l) === fallbackNorm);
      });
      if (matched.length > 0) {
        const prevBest = scoreEntities(matched, fallbackVariant);
        if (prevBest) return prevBest;
      }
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
    switch (result.status) {
      case 'found':
        console.info(`[Letterboxd] RESOLVED "${label}"`, {
          rating: result.rating,
          url: result.url,
        });
        break;
      case 'live':
        console.info(
          `[Letterboxd] LIVE "${label}"`,
          reasons.length > 0 ? reasons.join('; ') : 'Identified as a live stream',
        );
        break;
      case 'series':
        console.info(
          `[Letterboxd] SERIES "${label}"`,
          reasons.length > 0 ? reasons.join('; ') : 'Identified as a TV series',
        );
        break;
      case 'error':
        console.error(
          `[Letterboxd] ERROR "${label}"`,
          reasons.length > 0 ? reasons.join('; ') : 'Unknown lookup failure',
        );
        break;
      case 'not-found':
        console.warn(
          `[Letterboxd] N/A "${label}"`,
          reasons.length > 0 ? reasons.join('; ') : 'No matching film or rating found',
        );
        break;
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
      if (!payload?.title) return Promise.resolve({ status: 'not-found' });
      if (payload.mediaType === 'live') {
        const result: RatingResponse = { status: 'live' };
        describeLookup(payload, result, [
          `Tile metadata identifies "${payload.title}" as a live stream`,
        ]);
        return Promise.resolve(result);
      }
      if (payload.mediaType === 'series') {
        const anchorTitle = payload.title;
        const result: RatingResponse = { status: 'series' };
        describeLookup(payload, result, [
          `Tile metadata identifies "${anchorTitle}" as a series`,
        ]);
        return Promise.resolve(result);
      }
      const cleanedPayloadTitle = cleanTitle(payload.title) || payload.title;
      const effectivePayload: RatingRequest = {
        ...payload,
        title: cleanedPayloadTitle,
      };

      const cacheKey = `${normalize(effectivePayload.title)}|${effectivePayload.year ?? ''}`;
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
          metadata = await resolveMediaMetadata(
            effectivePayload.title,
            effectivePayload.year,
            effectivePayload.mediaType === 'film' ? 'film' : undefined,
          );
        } catch (error) {
          reasons.push(
            `Wikidata lookup failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (metadata?.kind === 'series' && effectivePayload.mediaType !== 'film') {
          const result: RatingResponse = { status: 'series' };
          describeLookup(payload, result, [
            'Wikidata identified this as a TV series',
          ]);
          return result;
        }

        const lookupVariants = dedupeVariants(
          metadata?.englishTitle
            ? [
                metadata.englishTitle,
                ...metadata.alternateTitles,
                ...variants(effectivePayload.title),
              ]
            : variants(effectivePayload.title),
        );
        const lookupYear =
          effectivePayload.year ??
          metadata?.year?.toString();
        const knownYear = lookupYear ? Number(lookupYear) : undefined;
        const validKnownYear =
          knownYear !== undefined && !Number.isNaN(knownYear) ? knownYear : undefined;

        const yearMatchesCandidate = (candidateYear: number | undefined) =>
          validKnownYear === undefined ||
          candidateYear === undefined ||
          Math.abs(candidateYear - validKnownYear) <= 1;

        const checkedUrls = new Set<string>();

        const tryDirectUrl = async (
          directUrl: string,
          trustedSlug: boolean,
        ): Promise<RatingResponse | undefined> => {
          if (checkedUrls.has(directUrl)) return undefined;
          checkedUrls.add(directUrl);
          try {
            const directResponse = await scheduleLetterboxd(() =>
              fetch(directUrl, { headers: { Accept: 'text/html' } }),
            );
            if (directResponse.ok) {
              const directHtml = await directResponse.text();
              const candidateYear = extractPageYear(directHtml);
              const candidateTitles = extractPageTitles(directHtml);
              const candidateTitle = candidateTitles.primary;
              const yearOk = yearMatchesCandidate(candidateYear);
              const titleOk =
                trustedSlug ||
                lookupVariants.some((variant) =>
                  matchesPageTitles(candidateTitles, variant),
                );
              if (yearOk && titleOk) {
                const rating = extractPageRating(directHtml);
                if (rating !== undefined) {
                  const response: RatingResponse = {
                    status: 'found',
                    rating,
                    url: directUrl,
                  };
                  setCachedResponse(
                    cacheKey,
                    response,
                    candidateYear ?? validKnownYear,
                  );
                  describeLookup(payload, response, reasons);
                  return response;
                }
                reasons.push(
                  `Matched direct ${directUrl} (title="${candidateTitle || 'unknown'}", year=${candidateYear ?? 'unknown'}) but no average rating found`,
                );
              } else {
                reasons.push(
                  `Rejected direct ${directUrl}: title="${candidateTitle || 'unknown'}", year=${candidateYear ?? 'unknown'}`,
                );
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
          }
          return undefined;
        };

        if (metadata?.letterboxdSlug) {
          const directHit = await tryDirectUrl(
            `https://letterboxd.com/film/${metadata.letterboxdSlug}/`,
            true,
          );
          if (directHit) return directHit;
        }

        const fetchSearchSlugs = async (query: string): Promise<string[]> => {
          const searchUrl = `https://letterboxd.com/s/search/films/${encodeURIComponent(query)}/`;
          try {
            const searchResponse = await scheduleLetterboxd(() =>
              fetch(searchUrl, { headers: { Accept: 'text/html' } }),
            );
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
              return [];
            }
            const searchHtml = await searchResponse.text();
            return [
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
          } catch (error) {
            networkFailed = true;
            reasons.push(
              `Search request failed: ${error instanceof Error ? error.message : String(error)} (${searchUrl})`,
            );
            return [];
          }
        };

        for (const variant of lookupVariants) {
          const directSlug = toSlug(variant);
          if (directSlug) {
            const slugCandidates = validKnownYear
              ? [`${directSlug}-${validKnownYear}`, directSlug]
              : [directSlug];
            for (const slug of slugCandidates) {
              const directHit = await tryDirectUrl(
                `https://letterboxd.com/film/${slug}/`,
                false,
              );
              if (directHit) return directHit;
            }
          }

          const searchQueries = validKnownYear
            ? [`${variant} ${validKnownYear}`, variant]
            : [variant];

          let bestCandidate:
            | { rating: number; url: string; score: number; year?: number }
            | undefined;

          for (const searchQuery of searchQueries) {
            const slugs = await fetchSearchSlugs(searchQuery);

            for (const slug of slugs.slice(0, 6)) {
              const url = `https://letterboxd.com/film/${slug}/`;
              if (checkedUrls.has(url)) continue;
              checkedUrls.add(url);
              try {
                const pageResponse = await scheduleLetterboxd(() =>
                  fetch(url, { headers: { Accept: 'text/html' } }),
                );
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
                const candidateTitles = extractPageTitles(pageHtml);
                const candidateTitle = candidateTitles.primary ?? '';
                let titleScore = Math.max(
                  0,
                  ...lookupVariants.map((lookupTitle) =>
                    bestPageTitleSimilarity(candidateTitles, lookupTitle),
                  ),
                );
                const yearOk = yearMatchesCandidate(candidateYear);
                if (
                  titleScore < 0.6 &&
                  validKnownYear !== undefined &&
                  candidateYear !== undefined &&
                  Math.abs(candidateYear - validKnownYear) <= 1
                ) {
                  const normCandidates = [
                    candidateTitles.primary,
                    candidateTitles.original,
                    ...candidateTitles.altParts,
                  ]
                    .filter((value): value is string => Boolean(value))
                    .map((value) => normalize(value))
                    .filter((value) => value.length >= 4);
                  if (
                    lookupVariants.some((lookupTitle) => {
                      const normLookup = normalize(lookupTitle);
                      return (
                        normLookup.length >= 4 &&
                        normCandidates.some(
                          (normCandidate) =>
                            normCandidate.startsWith(`${normLookup} `) ||
                            normLookup.startsWith(`${normCandidate} `),
                        )
                      );
                    })
                  ) {
                    titleScore = 0.6;
                  }
                }
                if (!yearOk || titleScore < 0.55) {
                  reasons.push(
                    `Rejected ${url}: title="${candidateTitle || 'unknown'}", year=${candidateYear ?? 'unknown'}, score=${titleScore.toFixed(2)}`,
                  );
                  continue;
                }

                const rating = extractPageRating(pageHtml);
                if (rating === undefined) {
                  reasons.push(
                    `Matched ${url} (title="${candidateTitle || 'unknown'}", year=${candidateYear ?? 'unknown'}) but no average rating found`,
                  );
                }
                if (rating !== undefined) {
                  const exactYearBonus =
                    validKnownYear !== undefined && candidateYear === validKnownYear
                      ? 0.25
                      : 0;
                  const totalScore = titleScore + exactYearBonus;
                  if (
                    titleScore >= 0.9 &&
                    (validKnownYear === undefined || candidateYear === validKnownYear)
                  ) {
                    const response: RatingResponse = {
                      status: 'found',
                      rating,
                      url,
                    };
                    setCachedResponse(
                      cacheKey,
                      response,
                      candidateYear ?? validKnownYear,
                    );
                    describeLookup(payload, response, reasons);
                    return response;
                  }
                  if (!bestCandidate || totalScore > bestCandidate.score) {
                    bestCandidate = {
                      rating,
                      url,
                      score: totalScore,
                      year: candidateYear ?? validKnownYear,
                    };
                  }
                }
              } catch (error) {
                networkFailed = true;
                reasons.push(
                  `Candidate ${url} failed: ${error instanceof Error ? error.message : String(error)}`,
                );
              }
            }

            if (bestCandidate) break;
          }

          if (bestCandidate) {
            const response: RatingResponse = {
              status: 'found',
              rating: bestCandidate.rating,
              url: bestCandidate.url,
            };
            setCachedResponse(
              cacheKey,
              response,
              bestCandidate.year ?? validKnownYear,
            );
            describeLookup(payload, response, reasons);
            return response;
          }
        }

        const result: RatingResponse = networkFailed
          ? { status: 'error' }
          : { status: 'not-found' };
        describeLookup(payload, result, reasons);
        return result;
      })();

      inflight.set(cacheKey, lookup);
      void lookup.finally(() => inflight.delete(cacheKey));
      return lookup;
    },
  );
});
