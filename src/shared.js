var PriceHelperShared = (() => {
  "use strict";

  const STORAGE_KEYS = {
    settings: "priceHelper.settings",
    rates: "priceHelper.rates",
    saved: "priceHelper.savedListings",
    converter: "priceHelper.converter"
  };

  const CURRENCIES = {
    BYN: { code: "BYN", symbol: "Br", label: "BYN", bynPerUnit: 1 },
    USD: { code: "USD", symbol: "$", label: "USD", nbrbId: 431 },
    EUR: { code: "EUR", symbol: "€", label: "EUR", nbrbId: 451 },
    RUB: { code: "RUB", symbol: "₽", label: "RUB", nbrbId: 456 }
  };

  const DEFAULT_SETTINGS = {
    enabled: true,
    primaryCurrency: "USD",
    enabledCurrencies: ["USD", "EUR", "RUB"],
    displayMode: "below"
  };

  const DEFAULT_CONVERTER = {
    amount: "",
    from: "BYN",
    to: "USD"
  };

  const RATE_TTL_MS = 8 * 60 * 60 * 1000;
  const MAX_SAVED_LISTINGS = 200;

  function unique(values) {
    return Array.from(new Set(values));
  }

  function normalizeCurrency(code, fallback = "USD") {
    const normalized = String(code || "").trim().toUpperCase();
    return CURRENCIES[normalized] ? normalized : fallback;
  }

  function sanitizeSettings(input) {
    const raw = input && typeof input === "object" ? input : {};
    const extensionEnabled = raw.enabled !== false;
    const primaryCurrency = normalizeCurrency(raw.primaryCurrency, DEFAULT_SETTINGS.primaryCurrency);
    const rawEnabledCurrencies = Array.isArray(raw.enabledCurrencies) ? raw.enabledCurrencies : DEFAULT_SETTINGS.enabledCurrencies;
    let enabledCurrencies = unique(rawEnabledCurrencies.map((code) => normalizeCurrency(code, "")).filter((code) => code && code !== "BYN"));

    if (!enabledCurrencies.includes(primaryCurrency)) {
      enabledCurrencies.unshift(primaryCurrency);
    }

    enabledCurrencies = unique(enabledCurrencies.filter((code) => CURRENCIES[code] && code !== "BYN"));
    if (enabledCurrencies.length === 0) {
      enabledCurrencies = [...DEFAULT_SETTINGS.enabledCurrencies];
    }

    const displayMode = "below";

    return { enabled: extensionEnabled, primaryCurrency, enabledCurrencies, displayMode };
  }

  function sanitizeConverter(input) {
    const raw = input && typeof input === "object" ? input : {};
    const amount = String(raw.amount ?? DEFAULT_CONVERTER.amount);
    const from = normalizeCurrency(raw.from, DEFAULT_CONVERTER.from);
    const to = normalizeCurrency(raw.to, DEFAULT_CONVERTER.to);
    return { amount, from, to: from === to ? DEFAULT_CONVERTER.to : to };
  }

  function normalizeUrl(url) {
    try {
      const parsed = new URL(url, location.href);
      parsed.hash = "";
      const removable = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];
      removable.forEach((key) => parsed.searchParams.delete(key));
      return parsed.toString();
    } catch {
      return String(url || "").trim();
    }
  }

  function savedKey(listing) {
    if (!listing) return "";
    const site = String(listing.site || "").toLowerCase();
    const id = String(listing.id || "").trim();
    if (site && id) return `${site}:${id}`;
    const fingerprint = String(listing.fingerprint || "").trim();
    if (site && fingerprint) return `${site}:fingerprint:${fingerprint}`;
    return normalizeUrl(listing.url || "");
  }

  function sanitizeSavedListing(input) {
    const raw = input && typeof input === "object" ? input : {};
    const url = normalizeUrl(raw.url || "");
    const site = String(raw.site || "").trim().toLowerCase();
    const id = String(raw.id || "").trim();
    const fingerprint = String(raw.fingerprint || "").trim().slice(0, 160);
    const title = String(raw.title || "Объявление").trim().slice(0, 160) || "Объявление";
    const price = String(raw.price || "").trim().slice(0, 80);
    const savedAt = Number.isFinite(Number(raw.savedAt)) ? Number(raw.savedAt) : Date.now();
    return { id, url, title, price, site, savedAt, fingerprint };
  }

  function sanitizeSavedListings(input) {
    const list = Array.isArray(input) ? input : [];
    const byKey = new Map();

    for (const item of list) {
      const sanitized = sanitizeSavedListing(item);
      const key = savedKey(sanitized);
      if (!key || !sanitized.url) continue;
      byKey.set(key, sanitized);
    }

    return Array.from(byKey.values())
      .sort((a, b) => b.savedAt - a.savedAt)
      .slice(0, MAX_SAVED_LISTINGS);
  }

  function parseBynAmount(text) {
    const raw = String(text || "")
      .replace(/\u00a0/g, " ")
      .replace(/[₽$€]/g, " ");

    const withCurrency = raw.match(/(\d[\d\s]*(?:[,.]\d{1,2})?)\s*(?:BYN|Br|бел\.?\s*руб\.?|руб\.?|[рp]\.?|[бb]\.?|\uE901)(?=$|[\s.,;:)\]}\uE901])/i);
    const fallback = raw.match(/\b(\d[\d\s]{2,}(?:[,.]\d{1,2})?)\b/);
    const match = withCurrency || fallback;
    if (!match) return null;

    const value = Number(String(match[1]).replace(/\s/g, "").replace(",", "."));
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  function formatMoney(amount, currency, compact = false) {
    const code = normalizeCurrency(currency, "USD");
    const meta = CURRENCIES[code];
    const value = Number(amount);
    if (!Number.isFinite(value)) return "";

    if (compact && Math.abs(value) >= 1_000_000) {
      const short = value / 1_000_000;
      const formatted = new Intl.NumberFormat("ru-RU", {
        maximumFractionDigits: short >= 10 ? 1 : 2
      }).format(short);
      return code === "RUB" ? `${meta.symbol}${formatted}M` : `${meta.symbol}${formatted}M`;
    }

    const rounded = Math.round(value);
    const formatted = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(rounded);
    if (code === "RUB") return `${formatted} ${meta.symbol}`;
    if (code === "BYN") return `${formatted} ${meta.symbol}`;
    return `${meta.symbol}${formatted}`;
  }

  function convert(amount, from, to, rates) {
    const safeFrom = normalizeCurrency(from, "BYN");
    const safeTo = normalizeCurrency(to, "USD");
    const bynPerFrom = safeFrom === "BYN" ? 1 : rates?.[safeFrom]?.bynPerUnit;
    const bynPerTo = safeTo === "BYN" ? 1 : rates?.[safeTo]?.bynPerUnit;
    const numeric = Number(amount);

    if (!Number.isFinite(numeric) || !bynPerFrom || !bynPerTo) return null;
    return (numeric * bynPerFrom) / bynPerTo;
  }

  function formatRateDate(timestampOrIso) {
    if (!timestampOrIso) return "";
    const date = new Date(timestampOrIso);
    if (Number.isNaN(date.getTime())) return "";
    return new Intl.DateTimeFormat("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric"
    }).format(date);
  }

  return {
    CURRENCIES,
    DEFAULT_CONVERTER,
    DEFAULT_SETTINGS,
    MAX_SAVED_LISTINGS,
    RATE_TTL_MS,
    STORAGE_KEYS,
    convert,
    formatMoney,
    formatRateDate,
    normalizeCurrency,
    normalizeUrl,
    parseBynAmount,
    sanitizeConverter,
    sanitizeSavedListing,
    sanitizeSavedListings,
    sanitizeSettings,
    savedKey
  };
})();
