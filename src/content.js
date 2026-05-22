(() => {
  "use strict";

  const {
    CURRENCIES,
    STORAGE_KEYS,
    convert,
    formatMoney,
    formatRateDate,
    normalizeUrl,
    parseBynAmount,
    savedKey
  } = PriceHelperShared;

  const WIDGET_CLASS = "ph-price-helper";
  const ROW_CLASS = "ph-price-helper-row";
  const AV_HOME_CARD_CLASS = "ph-av-home-card";
  const AV_HOME_ROW_CLASS = "ph-price-helper-row--av-home";
  const PROCESSED_ATTR = "data-ph-price-processed";
  const AMOUNT_ATTR = "data-ph-byn-amount";
  const SCAN_DEBOUNCE_MS = 180;
  const PERIODIC_SCAN_MS = 2500;

  const COMMON_EXCLUDES = [
    `.${WIDGET_CLASS}`,
    `.${ROW_CLASS}`,
    "[role='dialog']",
    "[aria-modal='true']",
    "[class*='modal' i]",
    "[class*='popup' i]"
  ];

  const SITE_ADAPTERS = {
    av: {
      site: "av.by",
      priceSelectors: [
        ".listing-index__price",
        ".listing-item__price-primary",
        ".listing-top__price-primary",
        ".card__price-button",
        ".card__price-primary",
        ".offer-meta__price-byn",
        ".offer-meta__price-byn-amount",
        ".salon-listing-top__prices",
        ".salon-listing-items__item-price-byn",
        ".salon-card__price-primary",
        ".fullscreen-gallery__price",
        "[class*='price' i]"
      ],
      excludeSelectors: [
        ...COMMON_EXCLUDES,
        "[class*='price-history' i]",
        "[class*='graph' i]"
      ],
      cardSelectors: [
        ".listing-item",
        ".listing-index__item",
        ".listing-index",
        ".listing-top",
        ".listing-item__about",
        ".card",
        ".offer-meta",
        "article",
        "main"
      ],
      linkSelector: "a[href*='/cars/'], a.listing-item__link, a[href]",
      extractId(url) {
        const match = String(url || "").match(/\/(\d{5,})(?:[/?#]|$)/);
        return match ? match[1] : "";
      },
      isHomePage() {
        return location.pathname.replace(/\/+$/, "") === "";
      }
    },
    abw: {
      site: "abw.by",
      priceSelectors: [
        ".card__price_byn",
        ".card__price",
        ".price .byn",
        ".cars-list__price",
        ".catalog-item__price",
        ".item-price",
        ".offer-price",
        "[class*='price' i]",
        "[itemprop='price']"
      ],
      priceXPaths: [
        '//*[@id="app"]//div[@class="card__price"]/div[@class="card__price_byn"]',
        '//*[@id="app"]//div/ul[@class="price"]/li[@class="byn"]',
        '//*[@id="app"]//div[@class="price"]/span'
      ],
      excludeSelectors: COMMON_EXCLUDES,
      cardSelectors: [
        ".card",
        ".catalog-item",
        ".cars-list__item",
        "[class*='listing' i]",
        "[class*='list-item' i]",
        "[class*='item' i]",
        "[class*='offer' i]",
        ".item",
        ".offer",
        "article",
        "main"
      ],
      linkSelector: "a[href*='/cars/'], a[href*='/car/'], a[href]",
      extractId(url) {
        const match = String(url || "").match(/(?:\/|id=)(\d{4,})(?:[/?#-]|$)/);
        return match ? match[1] : "";
      },
      isHomePage() {
        return false;
      }
    }
  };

  let state = null;
  let savedKeys = new Set();
  let listingByKey = new Map();
  let scanTimerId = null;
  let isRendering = false;
  let lastUrl = location.href;
  let lastDebug = {
    adapter: "",
    candidates: 0,
    rendered: 0,
    skipped: []
  };

  function publishDebug() {
    try {
      document.documentElement.setAttribute("data-ph-debug", JSON.stringify({
        ...lastDebug,
        widgets: document.querySelectorAll(`.${WIDGET_CLASS}`).length,
        rows: document.querySelectorAll(`.${ROW_CLASS}`).length,
        processed: document.querySelectorAll(`[${PROCESSED_ATTR}]`).length,
        orphanProcessed: Array.from(document.querySelectorAll(`[${PROCESSED_ATTR}]`)).filter((element) => !hasWidgetNear(element)).length,
        samplePrices: Array.from(document.querySelectorAll("[class*='price' i], [itemprop='price']")).slice(0, 20).map((element) => ({
          text: String(element.textContent || "").replace(/\s+/g, " ").trim().slice(0, 140),
          priceText: getPriceText(element).slice(0, 140),
          processed: element.hasAttribute(PROCESSED_ATTR)
        }))
      }));
    } catch (error) {
      document.documentElement.setAttribute("data-ph-debug", JSON.stringify({ error: String(error) }));
    }
  }

  function listenForDebugRequests() {
    window.addEventListener("message", (event) => {
      if (event.source !== window || event.data?.type !== "PRICE_HELPER_DEBUG_REQUEST") return;
      publishDebug();
      window.postMessage({
        type: "PRICE_HELPER_DEBUG_RESPONSE",
        payload: document.documentElement.getAttribute("data-ph-debug") || "{}"
      }, "*");
    });
  }

  function request(type, payload = {}) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type, ...payload }, (response) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          reject(new Error(lastError.message));
          return;
        }
        if (!response?.ok) {
          reject(new Error(response?.error || "Не удалось выполнить запрос расширения"));
          return;
        }
        resolve(response.payload);
      });
    });
  }

  function getAdapter() {
    const host = location.hostname.replace(/^www\./, "");
    if (host === "av.by" || host.endsWith(".av.by")) return SITE_ADAPTERS.av;
    if (host === "abw.by" || host.endsWith(".abw.by")) return SITE_ADAPTERS.abw;
    return null;
  }

  function getCurrencyOrder(settings) {
    return Array.from(new Set([settings.primaryCurrency, ...(settings.enabledCurrencies || [])]))
      .filter((code) => code !== "BYN" && CURRENCIES[code]);
  }

  function elementLooksVisible(element) {
    if (!(element instanceof Element)) return false;
    if (element.closest(`.${WIDGET_CLASS}, .${ROW_CLASS}`)) return false;
    if (element.querySelector(`.${WIDGET_CLASS}, .${ROW_CLASS}`)) return false;
    if (element.closest("script, style, noscript, template")) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isLikelyOwnPriceText(text) {
    const normalized = String(text || "").replace(/\s+/g, " ").trim();
    if (!normalized || normalized.length > 90) return false;
    if (/\/\s*мес|месяц|monthly/i.test(normalized)) return false;
    return /(?:BYN|Br|бел\.?\s*руб\.?|руб\.?|[рp]\.?|[бb]\.?|\uE901)(?:\s|$)/i.test(normalized);
  }

  function isPlainBynAmountText(text) {
    const normalized = String(text || "").replace(/\s+/g, " ").trim();
    if (!normalized || normalized.length > 32) return false;
    if (/\/\s*мес|месяц|monthly/i.test(normalized)) return false;
    return /^\d[\d\s]*(?:[,.]\d{1,2})?(?:\s*\uE901)?$/.test(normalized);
  }

  function hasMonthlyPriceContext(element) {
    const context = [
      element?.textContent,
      element?.parentElement?.textContent
    ].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    return /\/\s*мес|месяц|monthly/i.test(context);
  }

  function isExplicitBynPriceElement(element) {
    if (!(element instanceof Element)) return false;
    return Boolean(
      element.matches(".card__price_byn, .byn, [itemprop='price']")
      || element.closest(".card__price_byn, .price .byn")
    );
  }

  function isTrustedPriceElement(element, adapter) {
    if (adapter.site !== "abw.by") return false;
    if (!(element instanceof Element)) return false;
    if (isExplicitBynPriceElement(element)) return true;
    if (hasMonthlyPriceContext(element)) return false;
    return Boolean(
      element.matches("[itemprop='price'], [class*='price' i]")
      || element.closest(".card__price, .price, [class*='price' i]")
    );
  }

  function isRenderablePriceText(text, element, adapter, trusted = false) {
    if (isLikelyOwnPriceText(text)) return true;
    return trusted && isTrustedPriceElement(element, adapter) && isPlainBynAmountText(text);
  }

  function getPriceText(element) {
    const directText = Array.from(element.childNodes || [])
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent || "")
      .join(" ")
      .trim();
    const attrText = [
      element.getAttribute("content"),
      element.getAttribute("data-price"),
      element.getAttribute("data-value"),
      element.getAttribute("aria-label"),
      element.getAttribute("title")
    ].filter(Boolean).join(" ");
    const compactText = [directText, attrText].filter(Boolean).join(" ").trim();
    const fullText = String(element.textContent || "").trim();

    if (isLikelyOwnPriceText(compactText)) return compactText;
    if (isLikelyOwnPriceText(fullText)) return fullText;
    return compactText || fullText;
  }

  function textLooksLikePriceContext(text) {
    const normalized = String(text || "").replace(/\s+/g, " ").trim();
    if (!normalized || normalized.length > 120) return false;
    if (/\/\s*мес|месяц|monthly/i.test(normalized)) return false;
    return /\d[\d\s]*(?:BYN|Br|бел\.?\s*руб\.?|руб\.?|[рp]\.?|[бb]\.?)/i.test(normalized)
      || /\d[\d\s]*\uE901/i.test(normalized)
      || /(?:BYN|Br|бел\.?\s*руб\.?|руб\.?|[рp]\.?|[бb]\.?|\uE901)\s*\d[\d\s]*/i.test(normalized);
  }

  function isExcludedPriceElement(element, adapter) {
    return (adapter.excludeSelectors || []).some((selector) => {
      try {
        return Boolean(element.closest(selector));
      } catch {
        return false;
      }
    });
  }

  function addPriceCandidate(result, element, adapter, trusted = false) {
    if (!elementLooksVisible(element)) return;
    if (isExcludedPriceElement(element, adapter)) return;
    const text = getPriceText(element);
    if (!isRenderablePriceText(text, element, adapter, trusted)) return;
    if (parseBynAmount(text)) result.add(element);
  }

  function getElementsByXPath(xpath) {
    const snapshot = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    const elements = [];
    for (let index = 0; index < snapshot.snapshotLength; index += 1) {
      const node = snapshot.snapshotItem(index);
      const element = node?.nodeType === Node.TEXT_NODE ? node.parentElement : node;
      if (element instanceof Element) elements.push(element);
    }
    return elements;
  }

  function collectTextNodePriceElements(result, adapter) {
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent || parent.closest(`.${WIDGET_CLASS}, .${ROW_CLASS}, script, style, noscript, template`)) {
          return NodeFilter.FILTER_REJECT;
        }
        const ownText = String(node.textContent || "").replace(/\s+/g, " ").trim();
        const contextText = [
          parent.textContent,
          parent.parentElement?.textContent,
          parent.parentElement?.parentElement?.textContent
        ].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
        if (!/\d[\d\s]*/.test(ownText) || !textLooksLikePriceContext(contextText)) {
          return NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      const candidates = [
        parent,
        parent?.parentElement,
        parent?.parentElement?.parentElement,
        parent?.closest?.("span, strong, b, div, p")
      ].filter(Boolean);
      for (const candidate of candidates) {
        addPriceCandidate(result, candidate, adapter);
        if (result.has(candidate)) break;
      }
    }
  }

  function dedupePriceElements(elements, adapter) {
    const chosen = new Map();
    for (const element of elements) {
      const amount = parseBynAmount(getPriceText(element));
      if (!amount) continue;
      const card = findCard(element, adapter);
      const rect = card?.getBoundingClientRect();
      const cardKey = rect ? `${Math.round(rect.top + window.scrollY)}:${Math.round(rect.left + window.scrollX)}:${Math.round(rect.width)}` : "page";
      const key = `${amount}:${cardKey}`;
      const existing = chosen.get(key);
      if (!existing) {
        chosen.set(key, element);
        continue;
      }
      if (existing.contains(element)) {
        chosen.set(key, element);
      }
    }
    return Array.from(chosen.values());
  }

  function collectPriceElements(adapter) {
    const result = new Set();
    const skipped = [];
    for (const xpath of adapter.priceXPaths || []) {
      getElementsByXPath(xpath).forEach((element) => {
        addPriceCandidate(result, element, adapter, true);
      });
    }
    for (const selector of adapter.priceSelectors) {
      document.querySelectorAll(selector).forEach((element) => {
        if (skipped.length < 10 && elementLooksVisible(element) && !isExcludedPriceElement(element, adapter)) {
          skipped.push({
            selector,
            text: String(element.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120),
            priceText: getPriceText(element).slice(0, 120)
          });
        }
        addPriceCandidate(result, element, adapter, selector.includes("price") || selector.includes("itemprop"));
      });
    }
    collectTextNodePriceElements(result, adapter);
    const deduped = dedupePriceElements(Array.from(result), adapter);
    lastDebug = {
      adapter: adapter.site,
      url: location.href,
      candidates: result.size,
      deduped: deduped.length,
      rendered: 0,
      skipped
    };
    publishDebug();
    return deduped;
  }

  function findCard(element, adapter) {
    for (const selector of adapter.cardSelectors) {
      const card = element.closest(selector);
      if (card) return card;
    }
    return element.closest("article, section, main") || document.body;
  }

  function findOfferLink(element, card, adapter) {
    const candidates = [];
    const closestAnchor = element.closest?.("a[href]");
    if (closestAnchor) candidates.push(closestAnchor);
    if (element.tagName === "A") candidates.push(element);
    element.querySelectorAll?.("a[href]").forEach((link) => candidates.push(link));
    card.querySelectorAll?.(adapter.linkSelector).forEach((link) => candidates.push(link));

    const currentId = adapter.extractId(location.href);
    if (currentId) {
      document.querySelectorAll?.("link[rel='canonical']").forEach((link) => candidates.push(link));
    }

    let fallbackUrl = "";
    for (const link of candidates) {
      const href = link.getAttribute("href");
      if (!href) continue;
      try {
        const url = new URL(href, location.href);
        const host = url.hostname.replace(/^www\./, "");
        if (!host.endsWith(adapter.site)) continue;
        if (url.pathname === "/" && !url.search) continue;
        if (adapter.extractId(url.toString())) return url.toString();
        if (!fallbackUrl) fallbackUrl = url.toString();
      } catch {
        continue;
      }
    }

    if (currentId) return location.href;
    return fallbackUrl || location.href;
  }

  function cleanTitle(text) {
    return String(text || "").replace(/\s+/g, " ").trim().slice(0, 160);
  }

  function extractTitle(card) {
    const titleElement = card.querySelector("h1, h2, h3, [class*='title' i], [class*='name' i], a[href]");
    return cleanTitle(titleElement?.textContent)
      || cleanTitle(document.querySelector("h1")?.textContent)
      || document.title.replace(/\s*[|-].*$/, "").trim()
      || "Объявление";
  }

  function extractListing(element, bynAmount, adapter) {
    const card = findCard(element, adapter);
    const foundUrl = findOfferLink(element, card, adapter);
    const id = adapter.extractId(foundUrl) || adapter.extractId(location.href);
    const url = normalizeUrl(id && !adapter.extractId(foundUrl) ? location.href : foundUrl);
    const title = extractTitle(card);
    const fingerprintSource = [adapter.site, id, url, title, Math.round(bynAmount)].join("|");

    return {
      id,
      url,
      title,
      price: `${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(Math.round(bynAmount))} BYN`,
      site: adapter.site,
      savedAt: Date.now(),
      fingerprint: fingerprintSource.toLowerCase()
    };
  }

  function shouldRenderSaveButton(adapter, listing) {
    if (adapter.isHomePage()) return false;
    return Boolean(listing.id || listing.url);
  }

  function buildRateTitle(order, ratesPayload) {
    const source = ratesPayload?.stale ? "последний сохраненный курс НБРБ" : "НБРБ";
    const parts = order.map((code) => {
      const rate = ratesPayload?.rates?.[code];
      if (!rate?.bynPerUnit) return "";
      const date = formatRateDate(rate.date || rate.fetchedAt);
      const scale = code === "RUB" ? 100 : 1;
      const value = code === "RUB" ? rate.bynPerUnit * scale : rate.bynPerUnit;
      return `${scale} ${code} = ${value.toFixed(code === "RUB" ? 4 : 3)} BYN${date ? `, ${date}` : ""}`;
    }).filter(Boolean);

    return `По курсу: ${parts.join("; ")}. Источник: ${source}.`;
  }

  function buildConvertedText(bynAmount, order, rates) {
    const parts = order.map((code) => {
      const converted = convert(bynAmount, "BYN", code, rates);
      return converted === null ? "" : formatMoney(converted, code, true);
    }).filter(Boolean);

    return parts.length ? `≈ ${parts.join(" · ")}` : "";
  }

  function updateSaveButton(button, isSaved) {
    button.classList.toggle("is-saved", isSaved);
    button.textContent = isSaved ? "★" : "☆";
    button.title = isSaved ? "Убрать из сохраненного" : "Сохранить объявление";
    button.setAttribute("aria-label", button.title);
  }

  function refreshSaveButtonsForKey(key, isSaved) {
    document.querySelectorAll(`.${WIDGET_CLASS}__save[data-ph-key]`).forEach((button) => {
      if (button.getAttribute("data-ph-key") === key) {
        updateSaveButton(button, isSaved);
      }
    });
  }

  function createSaveButton(key, listing) {
    listingByKey.set(key, listing);
    const button = document.createElement("button");
    button.type = "button";
    button.className = `${WIDGET_CLASS}__save`;
    button.setAttribute("data-ph-key", key);
    updateSaveButton(button, savedKeys.has(key));

    ["pointerdown", "mousedown", "mouseup", "touchstart"].forEach((eventName) => {
      button.addEventListener(eventName, (event) => {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      }, true);
    });

    return button;
  }

  async function toggleSavedFromButton(button) {
    const key = button.getAttribute("data-ph-key");
    const listing = listingByKey.get(key);
    if (!key || !listing || button.getAttribute("aria-busy") === "true") return;

    button.setAttribute("aria-busy", "true");
    try {
      const response = await request("TOGGLE_SAVED_LISTING", { listing: { ...listing, savedAt: Date.now() } });
      state.savedListings = response.savedListings || [];
      savedKeys = new Set(state.savedListings.map((item) => savedKey(item)));
      refreshSaveButtonsForKey(key, Boolean(response.isSaved));
    } catch (error) {
      console.warn("[Price helper] Не удалось обновить сохраненное:", error);
    } finally {
      button.removeAttribute("aria-busy");
    }
  }

  function handleSaveEventCapture(event) {
    const button = event.target?.closest?.(`.${WIDGET_CLASS}__save`);
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    if (event.type === "click") {
      toggleSavedFromButton(button);
    }
  }

  function createWidget(bynAmount, listing, adapter) {
    const order = getCurrencyOrder(state.settings);
    const text = buildConvertedText(bynAmount, order, state.ratesPayload.rates);
    if (!text) return null;

    const key = savedKey(listing);
    const widget = document.createElement("span");
    widget.className = `${WIDGET_CLASS} ${WIDGET_CLASS}--below`;
    widget.setAttribute("data-ph-key", key);

    const chip = document.createElement("span");
    chip.className = `${WIDGET_CLASS}__chip`;
    chip.textContent = text;
    chip.title = buildRateTitle(order, state.ratesPayload);
    widget.appendChild(chip);

    if (shouldRenderSaveButton(adapter, listing)) {
      widget.appendChild(createSaveButton(key, listing));
    }

    return widget;
  }

  function removeWidgetNear(element) {
    const next = element.nextElementSibling;
    const previous = element.previousElementSibling;
    if (next?.classList.contains(ROW_CLASS) || next?.classList.contains(WIDGET_CLASS)) next.remove();
    if (previous?.classList.contains(ROW_CLASS) || previous?.classList.contains(WIDGET_CLASS)) previous.remove();
    element.closest(`.${AV_HOME_CARD_CLASS}`)?.querySelectorAll(`.${AV_HOME_ROW_CLASS}`).forEach((node) => node.remove());
    element.removeAttribute(PROCESSED_ATTR);
    element.removeAttribute(AMOUNT_ATTR);
  }

  function hasWidgetNear(element) {
    const next = element.nextElementSibling;
    const previous = element.previousElementSibling;
    return Boolean(
      next?.classList.contains(ROW_CLASS)
      || next?.classList.contains(WIDGET_CLASS)
      || previous?.classList.contains(ROW_CLASS)
      || previous?.classList.contains(WIDGET_CLASS)
      || element.querySelector?.(`.${ROW_CLASS}, .${WIDGET_CLASS}`)
      || element.closest?.(`.${AV_HOME_CARD_CLASS}`)?.querySelector?.(`.${AV_HOME_ROW_CLASS}`)
    );
  }

  function decorateElement(element, adapter) {
    const priceText = getPriceText(element);
    if (!isRenderablePriceText(priceText, element, adapter, isTrustedPriceElement(element, adapter))) return;
    const bynAmount = parseBynAmount(priceText);
    if (!bynAmount) return;

    if (element.hasAttribute(PROCESSED_ATTR)) {
      const previousAmount = Number(element.getAttribute(AMOUNT_ATTR));
      if (Number.isFinite(previousAmount) && Math.round(previousAmount) === Math.round(bynAmount) && hasWidgetNear(element)) return;
      removeWidgetNear(element);
    }

    const listing = extractListing(element, bynAmount, adapter);
    const widget = createWidget(bynAmount, listing, adapter);
    if (!widget) return;

    element.setAttribute(PROCESSED_ATTR, "true");
    element.setAttribute(AMOUNT_ATTR, String(bynAmount));

    const block = document.createElement("div");
    block.className = ROW_CLASS;
    block.appendChild(widget);
    if (adapter.isHomePage()) {
      const card = findCard(element, adapter);
      if (card && card !== document.body) {
        card.classList.add(AV_HOME_CARD_CLASS);
        block.classList.add(AV_HOME_ROW_CLASS);
        card.appendChild(block);
      } else {
        block.classList.add(`${ROW_CLASS}--inline`);
        element.appendChild(document.createTextNode(" "));
        element.appendChild(block);
      }
    } else {
    element.insertAdjacentElement("afterend", block);
    }
    lastDebug.rendered += 1;
    publishDebug();
  }

  function clearRendered() {
    document.querySelectorAll(`.${WIDGET_CLASS}, .${ROW_CLASS}`).forEach((node) => node.remove());
    listingByKey = new Map();
    document.querySelectorAll(`[${PROCESSED_ATTR}]`).forEach((element) => {
      element.removeAttribute(PROCESSED_ATTR);
      element.removeAttribute(AMOUNT_ATTR);
    });
    document.querySelectorAll(`.${AV_HOME_CARD_CLASS}`).forEach((element) => {
      element.classList.remove(AV_HOME_CARD_CLASS);
    });
  }

  function scan() {
    const adapter = getAdapter();
    if (!adapter || !state?.ratesPayload?.rates || isRendering) return;
    if (state.settings?.enabled === false) {
      clearRendered();
      return;
    }

    isRendering = true;
    try {
      collectPriceElements(adapter).forEach((element) => decorateElement(element, adapter));
    } finally {
      isRendering = false;
    }
  }

  function scheduleScan(force = false) {
    if (force) {
      window.clearTimeout(scanTimerId);
      scanTimerId = null;
      scan();
      return;
    }

    if (scanTimerId) return;
    scanTimerId = window.setTimeout(() => {
      scanTimerId = null;
      scan();
    }, SCAN_DEBOUNCE_MS);
  }

  function scheduleSettledScans() {
    [350, 900, 1800].forEach((delay) => {
      window.setTimeout(() => scheduleScan(true), delay);
    });
  }

  async function refreshState({ rerender = false } = {}) {
    try {
      state = await request("GET_CONTENT_STATE");
      savedKeys = new Set((state.savedListings || []).map((item) => savedKey(item)));
      if (rerender) clearRendered();
      scheduleScan(true);
    } catch (error) {
      console.warn("[Price helper] Не удалось получить состояние:", error);
    }
  }

  function listenForSpaNavigation() {
    const notify = () => {
      window.setTimeout(() => {
        if (location.href !== lastUrl) {
          lastUrl = location.href;
          clearRendered();
        }
        scheduleScan();
        scheduleSettledScans();
      }, 0);
    };

    for (const methodName of ["pushState", "replaceState"]) {
      const original = history[methodName];
      history[methodName] = function patchedHistoryMethod(...args) {
        const result = original.apply(this, args);
        notify();
        return result;
      };
    }

    window.addEventListener("popstate", notify);
  }

  function listenForDomChanges() {
    const observer = new MutationObserver((mutations) => {
      if (isRendering) return;
      const hasUsefulChange = mutations.some((mutation) => {
        const addedUsefulNode = Array.from(mutation.addedNodes).some((node) =>
          node.nodeType === Node.ELEMENT_NODE
          && !node.classList?.contains(WIDGET_CLASS)
          && !node.classList?.contains(ROW_CLASS)
        );
        const removedOwnNode = Array.from(mutation.removedNodes).some((node) =>
          node.nodeType === Node.ELEMENT_NODE
          && (
            node.classList?.contains(WIDGET_CLASS)
            || node.classList?.contains(ROW_CLASS)
            || node.querySelector?.(`.${WIDGET_CLASS}, .${ROW_CLASS}`)
          )
        );
        return addedUsefulNode || removedOwnNode;
      });
      if (hasUsefulChange) scheduleScan();
    });

    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  function listenForStorageChanges() {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;

      if (changes[STORAGE_KEYS.settings] || changes[STORAGE_KEYS.rates]) {
        refreshState({ rerender: true });
        return;
      }

      if (changes[STORAGE_KEYS.saved]) {
        const next = changes[STORAGE_KEYS.saved].newValue || [];
        savedKeys = new Set(next.map((item) => savedKey(item)));
        document.querySelectorAll(`.${WIDGET_CLASS}__save[data-ph-key]`).forEach((button) => {
          updateSaveButton(button, savedKeys.has(button.getAttribute("data-ph-key")));
        });
      }
    });
  }

  function listenForSaveEvents() {
    ["pointerdown", "mousedown", "mouseup", "touchstart", "click"].forEach((eventName) => {
      document.addEventListener(eventName, handleSaveEventCapture, true);
    });
  }

  async function start() {
    listenForDebugRequests();
    publishDebug();
    await refreshState();
    scheduleSettledScans();
    listenForSpaNavigation();
    listenForDomChanges();
    listenForStorageChanges();
    listenForSaveEvents();
    window.setInterval(() => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        clearRendered();
      }
      scheduleScan();
    }, PERIODIC_SCAN_MS);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
