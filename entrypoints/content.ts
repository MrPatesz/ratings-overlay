export default defineContentScript({
  matches: [
    'https://www.disneyplus.com/*',
    'https://www.hbomax.com/*',
  ],
  main() {
    type RatingResponse =
      | { found: true; rating: number; url: string }
      | { found: false }
      | { error: true }
      | { series: true }
      | { live: true };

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

    const disneyTitle = (root: HTMLElement) => {
      const img = root.querySelector<HTMLImageElement>('img[alt]');
      if (img?.alt) return stripBrowserMarks(img.alt);
      const ariaTitle = root.querySelector<HTMLElement>('a[aria-label]')?.getAttribute('aria-label');
      return stripBrowserMarks(
        ariaTitle?.replace(/\s+(?:Ha ezt választod|műsor részletei).*$/iu, '') ?? '',
      );
    };

    const extractYear = (value: string | null | undefined): string | undefined => {
      if (!value) return undefined;
      const explicit = value.match(
        /(?:A készítés éve|Release year|Megjelenés(?:i év)?|Year)\s*:?\s*(19\d{2}|20\d{2})\b/iu,
      );
      if (explicit) return explicit[1];
      const parenthesized = value.match(/\((19\d{2}|20\d{2})\)/u);
      if (parenthesized) return parenthesized[1];
      const separated = value.match(/[.,·•|]\s*(19\d{2}|20\d{2})\b/u);
      if (separated) return separated[1];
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
          year: isHboMax ? hboYear(root) : undefined,
          mediaType: isHboMax ? hboMediaType(root, title) : undefined,
        };
        const response = (await browser.runtime.sendMessage({
          type: 'letterboxd-rating',
          payload,
        })) as RatingResponse;

        if (response && 'error' in response && response.error) {
          ensureBadge(container, 'error');
          return;
        }

        if (response && 'live' in response && response.live) {
          ensureBadge(container, 'live');
          return;
        }

        if (response && 'series' in response && response.series) {
          ensureBadge(container, 'series');
          return;
        }

        if (!('found' in response) || !response.found) {
          ensureBadge(container, 'not-found');
          return;
        }
        ensureBadge(container, 'found', response.rating, response.url);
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
