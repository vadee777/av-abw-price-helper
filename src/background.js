importScripts("shared.js");

const {
  CURRENCIES,
  DEFAULT_CONVERTER,
  DEFAULT_SETTINGS,
  RATE_TTL_MS,
  STORAGE_KEYS,
  sanitizeConverter,
  sanitizeSavedListing,
  sanitizeSavedListings,
  sanitizeSettings,
  savedKey
} = PriceHelperShared;

const RATE_CODES = ["USD", "EUR", "RUB"];
let ratesRequestPromise = null;

function storageGet(keys) {
  return chrome.storage.local.get(keys);
}

function storageSet(items) {
  return chrome.storage.local.set(items);
}

async function getSettings() {
  const storage = await storageGet(STORAGE_KEYS.settings);
  const settings = sanitizeSettings(storage[STORAGE_KEYS.settings] || DEFAULT_SETTINGS);
  if (JSON.stringify(settings) !== JSON.stringify(storage[STORAGE_KEYS.settings])) {
    await storageSet({ [STORAGE_KEYS.settings]: settings });
  }
  return settings;
}

async function saveSettings(settings) {
  const sanitized = sanitizeSettings(settings);
  await storageSet({ [STORAGE_KEYS.settings]: sanitized });
  return sanitized;
}

async function getConverterState() {
  const storage = await storageGet(STORAGE_KEYS.converter);
  const converter = sanitizeConverter(storage[STORAGE_KEYS.converter] || DEFAULT_CONVERTER);
  if (JSON.stringify(converter) !== JSON.stringify(storage[STORAGE_KEYS.converter])) {
    await storageSet({ [STORAGE_KEYS.converter]: converter });
  }
  return converter;
}

async function saveConverterState(converter) {
  const sanitized = sanitizeConverter(converter);
  await storageSet({ [STORAGE_KEYS.converter]: sanitized });
  return sanitized;
}

async function getSavedListings() {
  const storage = await storageGet(STORAGE_KEYS.saved);
  const saved = sanitizeSavedListings(storage[STORAGE_KEYS.saved] || []);
  if (JSON.stringify(saved) !== JSON.stringify(storage[STORAGE_KEYS.saved])) {
    await storageSet({ [STORAGE_KEYS.saved]: saved });
  }
  return saved;
}

async function setSavedListings(saved) {
  const sanitized = sanitizeSavedListings(saved);
  await storageSet({ [STORAGE_KEYS.saved]: sanitized });
  return sanitized;
}

async function toggleSavedListing(listing) {
  const saved = await getSavedListings();
  const sanitized = sanitizeSavedListing(listing);
  const key = savedKey(sanitized);
  const current = saved.filter((item) => savedKey(item) !== key);
  const isSaved = current.length !== saved.length;
  const next = isSaved ? current : [sanitized, ...current];
  const savedListings = await setSavedListings(next);
  return { isSaved: !isSaved, savedListings, listing: sanitized };
}

async function removeSavedListing(keyOrListing) {
  const saved = await getSavedListings();
  const key = typeof keyOrListing === "string" ? keyOrListing : savedKey(keyOrListing);
  const savedListings = await setSavedListings(saved.filter((item) => savedKey(item) !== key));
  return { savedListings };
}

async function fetchRate(code) {
  const meta = CURRENCIES[code];
  const response = await fetch(`https://api.nbrb.by/exrates/rates/${meta.nbrbId}`, { cache: "no-cache" });
  if (!response.ok) {
    throw new Error(`НБРБ ${code}: ${response.status}`);
  }

  const data = await response.json();
  const officialRate = Number(data.Cur_OfficialRate);
  const scale = Number(data.Cur_Scale || 1);
  if (!Number.isFinite(officialRate) || officialRate <= 0 || !Number.isFinite(scale) || scale <= 0) {
    throw new Error(`НБРБ вернул некорректный курс ${code}`);
  }

  return {
    code,
    bynPerUnit: officialRate / scale,
    officialRate,
    scale,
    date: data.Date || null,
    fetchedAt: Date.now(),
    stale: false
  };
}

async function readRatesCache() {
  const storage = await storageGet(STORAGE_KEYS.rates);
  const cached = storage[STORAGE_KEYS.rates];
  return cached && typeof cached === "object" ? cached : null;
}

function isFreshRatesCache(cache) {
  if (!cache?.rates || !cache.fetchedAt) return false;
  const hasAllRates = RATE_CODES.every((code) => Number.isFinite(Number(cache.rates[code]?.bynPerUnit)));
  return hasAllRates && Date.now() - cache.fetchedAt < RATE_TTL_MS;
}

async function fetchRates() {
  const entries = await Promise.all(RATE_CODES.map((code) => fetchRate(code)));
  const rates = Object.fromEntries(entries.map((rate) => [rate.code, rate]));
  const payload = { rates, fetchedAt: Date.now(), source: "НБРБ" };
  await storageSet({ [STORAGE_KEYS.rates]: payload });
  return payload;
}

async function getRates(forceRefresh = false) {
  const cached = await readRatesCache();
  if (!forceRefresh && isFreshRatesCache(cached)) {
    return { ...cached, fromCache: true, stale: false };
  }

  if (!ratesRequestPromise) {
    ratesRequestPromise = fetchRates().finally(() => {
      ratesRequestPromise = null;
    });
  }

  try {
    const fresh = await ratesRequestPromise;
    return { ...fresh, fromCache: false, stale: false };
  } catch (error) {
    if (cached?.rates) {
      return {
        ...cached,
        fromCache: true,
        stale: true,
        error: error.message || String(error)
      };
    }
    throw error;
  }
}

async function getContentState() {
  const [settings, ratesPayload, savedListings] = await Promise.all([
    getSettings(),
    getRates(false),
    getSavedListings()
  ]);
  return { settings, ratesPayload, savedListings };
}

chrome.runtime.onInstalled.addListener(() => {
  Promise.all([getSettings(), getConverterState(), getSavedListings(), getRates(false)]).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  getRates(false).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message?.type) return false;

  const respond = (promise) => {
    promise
      .then((payload) => sendResponse({ ok: true, payload }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  };

  if (message.type === "GET_CONTENT_STATE") {
    return respond(getContentState());
  }
  if (message.type === "GET_RATES") {
    return respond(getRates(Boolean(message.forceRefresh)));
  }
  if (message.type === "GET_SETTINGS") {
    return respond(getSettings());
  }
  if (message.type === "SAVE_SETTINGS") {
    return respond(saveSettings(message.settings));
  }
  if (message.type === "RESET_SETTINGS") {
    return respond(saveSettings(DEFAULT_SETTINGS));
  }
  if (message.type === "GET_SAVED_LISTINGS") {
    return respond(getSavedListings());
  }
  if (message.type === "TOGGLE_SAVED_LISTING") {
    return respond(toggleSavedListing(message.listing));
  }
  if (message.type === "REMOVE_SAVED_LISTING") {
    return respond(removeSavedListing(message.key || message.listing));
  }
  if (message.type === "GET_CONVERTER_STATE") {
    return respond(getConverterState());
  }
  if (message.type === "SAVE_CONVERTER_STATE") {
    return respond(saveConverterState(message.converter));
  }

  return false;
});
