export default defineContentScript({
  matches: [
    'https://www.disneyplus.com/*',
    'https://www.hbomax.com/*',
  ],
  main() {
    type RatingResponse =
      | { status: 'found'; rating: number; url: string }
      | { status: 'not-found' }
      | { status: 'error' }
      | { status: 'series' }
      | { status: 'live' };

    type RatingRequest = {
      title: string;
      year?: string;
      mediaType?: 'film' | 'series' | 'live';
    };

    const BADGE_ATTRIBUTE = 'data-letterboxd-rating';
    const host = window.location.hostname;
    const isHboMax =
      host.endsWith('hbomax.com') || host.endsWith('max.com');
    const isDisneyPlus = host.endsWith('disneyplus.com');

    const stripBrowserMarks = (value: string) =>
      value
        .replace(/[\u2066-\u2069]/gu, '')
        .replace(/\s+/g, ' ')
        .trim();

    const hboTitle = (root: HTMLElement) => {
      const primary = stripBrowserMarks(
        root.querySelector<HTMLElement>(
          '[class*="StyledPrimaryTitle"], [class*="StyledTitleWrapper"]',
        )?.textContent ?? '',
      );
      const backup = stripBrowserMarks(
        root.querySelector<HTMLElement>(
          '[class*="StyledTileBackupImageText"]',
        )?.textContent ?? '',
      );
      const ariaTitle = stripBrowserMarks(
        root
          .querySelector<HTMLElement>('a[aria-label]')
          ?.getAttribute('aria-label') ?? '',
      );
      const rawTitle = primary || backup || ariaTitle;
      const baseTitle =
        rawTitle.split(
          /\.\s*(?:\d+\s*\/|\d+\.\s*sor|A készítés éve|Release year|Top Ten)\b/iu,
        )[0] ?? '';
      return stripBrowserMarks(
        baseTitle
          .replace(/\s+(?:season|évad|episode|epizód)\s+\d.*$/iu, '')
          .replace(/\s+\(\d{4}\).*$/u, ''),
      );
    };

    const disneyRawMeta = (root: HTMLElement) =>
      stripBrowserMarks(
        [
          root.querySelector<HTMLElement>('a[aria-label]')?.getAttribute('aria-label'),
          root.getAttribute('aria-label'),
          root.querySelector<HTMLImageElement>('img[alt]')?.alt,
        ]
          .filter(Boolean)
          .join(' '),
      );

    const isDisneyNonMedia = (root: HTMLElement) => {
      const href =
        root.querySelector<HTMLAnchorElement>('a[href]')?.getAttribute('href') ?? '';
      if (
        /\/(?:playlists?|collections?|franchise|brand|hub|genre|explore)(?:\/|-|\?|$)/iu.test(
          href,
        ) ||
        /^\/(?:[a-z]{2}-[a-z]{2}\/)?browse\/(?!entity-)/iu.test(href)
      ) {
        return true;
      }
      const meta = disneyRawMeta(root);
      if (
        /(?:Korhatár-besorolás|Content rating|Rated)\s*:?.*?\b(?:Lejátszási lista|Playlist)\b/iu.test(
          meta,
        ) ||
        /(?:^|[.•|]\s*)(?:Lejátszási lista|Playlist)\s*\.?$/iu.test(meta)
      ) {
        return true;
      }
      if (
        !extractYear(meta) &&
        /^(?:Minden gyűjtemény|Darálandó sorozatok|Díjátadószezon|Európában készült|Vígjátékok|Vígjátékfilmek|Dráma|Thriller|Sci-fi|ESPN|Marvel Comics\b.*|Így telt a \d{4}-(?:es|as|os|ös) éved)$/iu.test(
          meta,
        )
      ) {
        return true;
      }
      return false;
    };

    const cleanDisneyTitle = (raw: string) => {
      let cleaned = stripBrowserMarks(raw)
        .replace(
          /\s+(?:Korhatár-besorolás|Bemutatás éve|Műfaj|Ha ezt választod|műsor részletei|Content rating|Release year|Select for details|Rated\s+(?:TV-[A-Z0-9]+|PG-13|PG|NC-17|\d+\+)|Már\s+elérhető\s+(?:az\s+új|a\s+\d+\.)\s+évad|Már\s+minden\s+rész\s+elérhető|Minden\s+rész\s+elérhető|Új\s+rész\s+minden|Minden\s+\p{L}+\s+új\s+rész|Nézd\s+meg\s+a\s+teljes\s+sorozatot|Új\s+(?:[\p{L}\s-]{0,40}?)?(?:doku|anime)?sorozat|\d+\.\s*(?:évad|season)\s+\d+\.\s*(?:rész|epizód|episode)|New\s+season\s+now\s+streaming|New\s+episode\s+every|All\s+episodes\s+(?:now\s+)?streaming|Watch\s+the\s+complete\s+series)(?![\p{L}\p{N}]).*$/iu,
          '',
        )
        .trim();

      const prefixPatterns = [
        /^(?:[1-9]\d?)\.\s+/u,
        /^(?:Disney\+?|Hulu|Star|FX|ESPN|National\s+Geographic)\s+(?:Original(?:\s+(?:Series|Movie|Film))?|Generic|eredeti(?:\s+(?:sorozat|film))?)\s+/iu,
        /^(?:Új\s+(?:rész(?:ek)?|évad|sorozat|film)(?:\s+jelvénye)?|New\s+(?:episodes?|season|series|movie)(?:\s+badge)?|Hamarosan|Coming\s+Soon)\s+/iu,
        /^(?:(?:A|Az|The)\s+)?(?:Marvel\s+(?:Studios|Television)|Disney\+?|Pixar|Lucasfilm|National\s+Geographic|Searchlight\s+Pictures|20th\s+Century\s+Studios|FX|Hulu)\s+(?:bemutatja|presents|Special\s+Presentation)\s*[-–—:]\s*/iu,
      ];

      let changed = true;
      while (changed) {
        changed = false;
        for (const pattern of prefixPatterns) {
          const next = cleaned.replace(pattern, '').trim();
          if (next && next !== cleaned) {
            cleaned = next;
            changed = true;
          }
        }
      }

      return stripBrowserMarks(cleaned);
    };

    const disneyTitle = (root: HTMLElement) => {
      if (isDisneyNonMedia(root)) return '';
      const img = root.querySelector<HTMLImageElement>('img[alt]');
      if (img?.alt) {
        const cleanedAlt = cleanDisneyTitle(img.alt);
        if (cleanedAlt) return cleanedAlt;
      }
      const ariaTitle =
        root.querySelector<HTMLElement>('a[aria-label]')?.getAttribute('aria-label') ??
        root.getAttribute('aria-label') ??
        '';
      return cleanDisneyTitle(ariaTitle);
    };

    const extractYear = (value: string | null | undefined): string | undefined => {
      if (!value) return undefined;
      const explicit = value.match(
        /(?:A készítés éve|Bemutatás éve|Release year|Megjelenés(?:i év)?|Year)\s*:?\s*(19\d{2}|20\d{2})\b/iu,
      );
      if (explicit) return explicit[1];
      const parenthesized = value.match(/\((19\d{2}|20\d{2})\)/u);
      if (parenthesized) return parenthesized[1];
      const separated = value.match(/[.,·•|]\s*(19\d{2}|20\d{2})\b/u);
      if (separated) return separated[1];
      return undefined;
    };

    const disneyYear = (root: HTMLElement) => {
      const ariaLabel =
        root.querySelector<HTMLElement>('a[aria-label]')?.getAttribute('aria-label') ??
        root.getAttribute('aria-label');
      const ariaYear = extractYear(ariaLabel);
      if (ariaYear) return ariaYear;
      const imgAlt = root.querySelector<HTMLImageElement>('img[alt]')?.alt;
      return extractYear(imgAlt);
    };

    const disneyMediaType = (
      root: HTMLElement,
    ): 'film' | 'series' | 'live' | undefined => {
      const href =
        root.querySelector<HTMLAnchorElement>('a[href]')?.getAttribute('href') ?? '';
      if (/\/(?:live|events?|sports?)(?:\/|\?|$)/iu.test(href)) {
        return 'live';
      }
      if (/\/series(?:\/|\?|$)/iu.test(href)) {
        return 'series';
      }
      const meta = disneyRawMeta(root);
      if (
        /(?<![\p{L}\p{N}])(?:Disney\+?|Hulu|Star|FX|ESPN|National\s+Geographic)\s+(?:Original\s+Series|eredeti\s+sorozat)(?![\p{L}\p{N}])/iu.test(
          meta,
        ) ||
        /(?<![\p{L}\p{N}])(?:Új\s+(?:rész(?:ek)?|évad|sorozat)(?:\s+jelvénye)?|New\s+(?:episodes?|season|series)(?:\s+badge)?)(?![\p{L}\p{N}])/iu.test(
          meta,
        ) ||
        /(?<![\p{L}\p{N}])(?:Már\s+elérhető\s+(?:az\s+új|a\s+\d+\.)\s+évad|Már\s+minden\s+rész\s+elérhető|Minden\s+rész\s+elérhető|Új\s+rész\s+minden|Minden\s+\p{L}+\s+új\s+rész|Nézd\s+meg\s+a\s+teljes\s+sorozatot|Új\s+(?:[\p{L}\s-]{0,40}?)?(?:doku|anime)?sorozat|\d+\.\s*(?:évad|season)\s+\d+\.\s*(?:rész|epizód|episode)|New\s+season\s+now\s+streaming|New\s+episode\s+every|All\s+episodes\s+(?:now\s+)?streaming|Watch\s+the\s+complete\s+series)(?![\p{L}\p{N}])/iu.test(
          meta,
        )
      ) {
        return 'series';
      }
      if (/\/movies(?:\/|\?|$)/iu.test(href)) {
        return 'film';
      }
      return undefined;
    };

    const hboYear = (root: HTMLElement) => {
      const metadataYear = root
        .querySelector<HTMLElement>('[data-testid="metadata_release_year"]')
        ?.textContent?.match(/\b(19\d{2}|20\d{2})\b/u)?.[1];
      if (metadataYear) return metadataYear;

      const ariaLabel =
        root.querySelector<HTMLElement>('a[aria-label]')?.getAttribute('aria-label') ??
        root.getAttribute('aria-label');
      const ariaYear = extractYear(ariaLabel);
      if (ariaYear) return ariaYear;

      const titleText =
        root.querySelector<HTMLElement>(
          '[class*="StyledPrimaryTitle"], [class*="StyledTitleWrapper"], [class*="StyledTileBackupImageText"]',
        )?.textContent;
      return titleText?.match(/\((19\d{2}|20\d{2})\)/u)?.[1];
    };

    const hboMediaType = (
      root: HTMLElement,
      title: string,
    ): 'film' | 'series' | 'live' => {
      const href = root.querySelector<HTMLAnchorElement>('a[href]')?.getAttribute('href') ?? '';
      if (
        /^\/(?:sport|sports|live|channel|event|schedule)(?:\/|\?|$)/iu.test(href) ||
        root.querySelector('[id^="live:"]') !== null ||
        root.querySelector('[data-testid="metadata_schedule"]') !== null
      ) {
        return 'live';
      }
      if (
        href.startsWith('/series/') ||
        href.startsWith('/show/') ||
        /^(?:\d+\.\s*(?:évad|season)|S\d+\s*E\d+)\b/iu.test(title) ||
        /\b(?:évad|season)\s*\d+\b.*\b(?:rész|epizód|episode)\b/iu.test(title)
      ) {
        return 'series';
      }
      return 'film';
    };

    const posterContainer = (root: HTMLElement) => {
      if (isHboMax) {
        return (
          root.querySelector<HTMLElement>('[data-testid$="_tileImage"]') ??
          root.querySelector<HTMLElement>('img')?.parentElement ??
          null
        );
      }
      if (isDisneyPlus) {
        return (
          root.querySelector<HTMLElement>('[data-testid="poster-set-item-background"]') ??
          root.querySelector<HTMLElement>('img')?.parentElement ??
          null
        );
      }
      return null;
    };

    type BadgeState = 'loading' | 'found' | 'not-found' | 'error' | 'series' | 'live';

    const ensureBadge = (
      container: HTMLElement,
      state: BadgeState,
      rating?: number,
      url?: string,
    ) => {
      container.style.position ||= 'relative';
      let badge = container.querySelector<HTMLAnchorElement>(`[${BADGE_ATTRIBUTE}]`);
      if (!badge) {
        badge = document.createElement('a') as HTMLAnchorElement;
        badge.setAttribute(BADGE_ATTRIBUTE, 'true');
        badge.style.position = 'absolute';
        badge.style.left = '8px';
        badge.style.bottom = '8px';
        badge.style.zIndex = '20';
        badge.style.display = 'inline-flex';
        badge.style.alignItems = 'center';
        badge.style.gap = '4px';
        badge.style.padding = '5px 7px';
        badge.style.borderRadius = '6px';
        badge.style.background = 'rgba(0, 16, 24, 0.92)';
        badge.style.boxShadow = '0 2px 8px rgba(0, 0, 0, 0.35)';
        badge.style.color = '#fff';
        badge.style.fontFamily = 'Arial, Helvetica, sans-serif';
        badge.style.fontSize = '13px';
        badge.style.fontWeight = '700';
        badge.style.lineHeight = '1';
        badge.style.textDecoration = 'none';
        badge.style.pointerEvents = 'auto';
        badge.innerHTML =
          '<span aria-hidden="true" style="color:#00e054;font-size:15px">★</span>' +
          '<span class="letterboxd-rating-value"></span>';
        container.appendChild(badge);
      }

      badge.dataset.letterboxdState = state;

      if (state === 'found' && rating !== undefined && url) {
        badge.setAttribute('href', url);
        badge.target = '_blank';
        badge.rel = 'noopener noreferrer';
        badge.setAttribute(
          'aria-label',
          `Letterboxd average rating: ${rating.toFixed(1)} out of 5`,
        );
        badge.removeAttribute('aria-busy');
        badge.style.pointerEvents = 'auto';
        badge.querySelector<HTMLElement>('.letterboxd-rating-value')!.textContent =
          rating.toFixed(1);
        return;
      }

      badge.removeAttribute('href');
      badge.removeAttribute('target');
      badge.removeAttribute('rel');
      badge.removeAttribute('aria-busy');
      badge.style.pointerEvents = 'none';

      if (state === 'loading') {
        badge.setAttribute('aria-label', 'Loading Letterboxd rating');
        badge.setAttribute('aria-busy', 'true');
        badge.querySelector<HTMLElement>('.letterboxd-rating-value')!.textContent =
          'Loading';
      } else if (state === 'series') {
        badge.setAttribute('aria-label', 'TV series');
        badge.querySelector<HTMLElement>('.letterboxd-rating-value')!.textContent =
          'Series';
      } else if (state === 'live') {
        badge.setAttribute('aria-label', 'Live stream');
        badge.querySelector<HTMLElement>('.letterboxd-rating-value')!.textContent =
          'Live';
      } else if (state === 'error') {
        badge.setAttribute('aria-label', 'Letterboxd rating unavailable');
        badge.querySelector<HTMLElement>('.letterboxd-rating-value')!.textContent =
          'Error';
      } else {
        badge.setAttribute('aria-label', 'No Letterboxd rating found');
        badge.querySelector<HTMLElement>('.letterboxd-rating-value')!.textContent =
          'N/A';
      }
    };

    document.addEventListener(
      'pointerdown',
      (event) => {
        if ((event.target as HTMLElement | null)?.closest(`[${BADGE_ATTRIBUTE}]`)) {
          event.preventDefault();
          event.stopPropagation();
        }
      },
      true,
    );

    document.addEventListener(
      'click',
      (event) => {
        const badge = (event.target as HTMLElement | null)?.closest<HTMLAnchorElement>(
          `a[${BADGE_ATTRIBUTE}]`,
        );
        if (!badge) return;

        event.preventDefault();
        event.stopImmediatePropagation();
        window.open(badge.href, '_blank', 'noopener,noreferrer');
      },
      true,
    );

    const processPoster = async (root: HTMLElement) => {
      if (root.hasAttribute(BADGE_ATTRIBUTE) || root.dataset.letterboxdProcessed === 'true') {
        return;
      }

      const title = isHboMax ? hboTitle(root) : disneyTitle(root);
      if (!title) return;
      root.dataset.letterboxdProcessed = 'true';

      const container = posterContainer(root);
      if (!container) return;

      ensureBadge(container, 'loading');

      try {
        const payload: RatingRequest = {
          title,
          year: isHboMax ? hboYear(root) : disneyYear(root),
          mediaType: isHboMax
            ? hboMediaType(root, title)
            : disneyMediaType(root),
        };
        const response = (await browser.runtime.sendMessage({
          type: 'letterboxd-rating',
          payload,
        })) as RatingResponse;

        if (!response) {
          ensureBadge(container, 'not-found');
          return;
        }

        if (response.status === 'found') {
          ensureBadge(container, 'found', response.rating, response.url);
          return;
        }

        ensureBadge(container, response.status);
      } catch {
        ensureBadge(container, 'error');
      }
    };

    const scan = () => {
      if (isHboMax) {
        document
          .querySelectorAll<HTMLElement>(
            '[class*="StyledTileWrapper"], [data-testid$="_tile"], [data-tile-grid]',
          )
          .forEach((root) => {
            const poster = root.closest<HTMLElement>(
              '[class*="StyledTileWrapper"]',
            ) ?? root;
            void processPoster(poster);
          });
      }

      if (isDisneyPlus) {
        document
          .querySelectorAll<HTMLElement>(
            '[data-testid="set-shelf-item"], [data-testid="set-item"]',
          )
          .forEach((element) => {
            const poster = element.closest<HTMLElement>(
              '[data-testid="set-shelf-item"], ._18tvqir1',
            ) ?? element;
            void processPoster(poster);
          });
      }
    };

    scan();
    const observer = new MutationObserver(() => scan());
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: false,
    });
  },
});
