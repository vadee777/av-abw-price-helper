(() => {
  "use strict";

  const {
    CURRENCIES,
    DEFAULT_SETTINGS,
    STORAGE_KEYS,
    convert,
    formatMoney,
    formatRateDate,
    sanitizeSettings,
    savedKey
  } = PriceHelperShared;

  const state = {
    settings: null,
    ratesPayload: null,
    converter: null,
    savedListings: []
  };

  const els = {
    rateStatus: document.querySelector("#rateStatus"),
    refreshRates: document.querySelector("#refreshRates"),
    extensionToggle: document.querySelector("#extensionToggle"),
    tabs: Array.from(document.querySelectorAll(".tab")),
    panels: Array.from(document.querySelectorAll(".panel")),
    savedCount: document.querySelector("#savedCount"),
    primaryCurrency: document.querySelector("#primaryCurrency"),
    currencyChecks: Array.from(document.querySelectorAll("[data-currency]")),
    rateLabels: Array.from(document.querySelectorAll("[data-rate-label]")),
    resetSettings: document.querySelector("#resetSettings"),
    amount: document.querySelector("#amount"),
    fromCurrency: document.querySelector("#fromCurrency"),
    toCurrency: document.querySelector("#toCurrency"),
    swapCurrencies: document.querySelector("#swapCurrencies"),
    converterResult: document.querySelector("#converterResult"),
    savedList: document.querySelector("#savedList"),
    emptySaved: document.querySelector("#emptySaved")
  };

  function request(type, payload = {}) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type, ...payload }, (response) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          reject(new Error(lastError.message));
          return;
        }
        if (!response?.ok) {
          reject(new Error(response?.error || "Ошибка расширения"));
          return;
        }
        resolve(response.payload);
      });
    });
  }

  function setActiveTab(tabName) {
    els.tabs.forEach((tab) => tab.classList.toggle("is-active", tab.dataset.tab === tabName));
    els.panels.forEach((panel) => panel.classList.toggle("is-active", panel.id === `tab-${tabName}`));
  }

  function formatRateStatus() {
    const payload = state.ratesPayload;
    if (!payload?.rates) {
      els.rateStatus.textContent = "Курсы недоступны";
      return;
    }

    const usdDate = payload.rates.USD?.date || payload.fetchedAt;
    const date = formatRateDate(usdDate);
    els.rateStatus.textContent = payload.stale
      ? `Последний курс НБРБ${date ? ` от ${date}` : ""}`
      : `Курс НБРБ${date ? ` от ${date}` : ""}`;
  }

  function renderSettings() {
    const settings = state.settings || DEFAULT_SETTINGS;
    els.primaryCurrency.value = settings.primaryCurrency;
    els.currencyChecks.forEach((checkbox) => {
      checkbox.checked = settings.enabledCurrencies.includes(checkbox.dataset.currency);
    });
    renderExtensionToggle();
    renderCurrencyRates();
  }

  function renderExtensionToggle() {
    const isEnabled = (state.settings || DEFAULT_SETTINGS).enabled !== false;
    els.extensionToggle.classList.toggle("is-off", !isEnabled);
    els.extensionToggle.textContent = isEnabled ? "●" : "○";
    els.extensionToggle.title = isEnabled ? "Выключить расширение" : "Включить расширение";
    els.extensionToggle.setAttribute("aria-label", els.extensionToggle.title);
    els.extensionToggle.setAttribute("aria-pressed", String(isEnabled));
  }

  function formatRateLabel(code, rate) {
    const bynPerUnit = Number(rate?.bynPerUnit);
    if (!Number.isFinite(bynPerUnit)) return "—";
    if (code === "RUB") {
      return `100 RUB = ${(bynPerUnit * 100).toFixed(4)} BYN`;
    }
    return `1 ${code} = ${bynPerUnit.toFixed(3)} BYN`;
  }

  function renderCurrencyRates() {
    els.rateLabels.forEach((label) => {
      const code = label.dataset.rateLabel;
      const rate = state.ratesPayload?.rates?.[code];
      label.textContent = formatRateLabel(code, rate);
    });
  }

  function readSettingsFromDom() {
    const primaryCurrency = els.primaryCurrency.value;
    let enabledCurrencies = els.currencyChecks
      .filter((checkbox) => checkbox.checked)
      .map((checkbox) => checkbox.dataset.currency);

    if (!enabledCurrencies.includes(primaryCurrency)) {
      enabledCurrencies.unshift(primaryCurrency);
    }

    if (enabledCurrencies.length === 0) {
      enabledCurrencies = [primaryCurrency];
    }

    return sanitizeSettings({
      enabled: (state.settings || DEFAULT_SETTINGS).enabled !== false,
      primaryCurrency,
      enabledCurrencies,
      displayMode: "below"
    });
  }

  async function saveSettingsFromDom() {
    state.settings = await request("SAVE_SETTINGS", { settings: readSettingsFromDom() });
    renderSettings();
  }

  function renderConverter() {
    const converter = state.converter || { amount: "", from: "BYN", to: "USD" };
    els.amount.value = converter.amount;
    els.fromCurrency.value = converter.from;
    els.toCurrency.value = converter.to;
    updateConverterResult();
  }

  function readConverterFromDom() {
    return {
      amount: els.amount.value,
      from: els.fromCurrency.value,
      to: els.toCurrency.value
    };
  }

  async function saveConverterFromDom() {
    state.converter = await request("SAVE_CONVERTER_STATE", { converter: readConverterFromDom() });
    updateConverterResult();
  }

  function updateConverterResult() {
    const amount = Number(String(els.amount.value || "").replace(",", "."));
    const from = els.fromCurrency.value;
    const to = els.toCurrency.value;
    const converted = convert(amount, from, to, state.ratesPayload?.rates);

    if (!els.amount.value || converted === null) {
      els.converterResult.textContent = "—";
      return;
    }

    els.converterResult.textContent = formatMoney(converted, to, false);
  }

  function renderSaved() {
    const saved = state.savedListings || [];
    els.savedCount.textContent = String(saved.length);
    els.savedList.textContent = "";
    els.emptySaved.classList.toggle("is-visible", saved.length === 0);

    for (const item of saved) {
      const row = document.createElement("article");
      row.className = "saved-item";

      const text = document.createElement("div");
      const title = document.createElement("p");
      title.className = "saved-item__title";
      title.textContent = item.title || "Объявление";
      title.title = title.textContent;
      const meta = document.createElement("p");
      meta.className = "saved-item__meta";
      meta.textContent = [item.price, item.site].filter(Boolean).join(" · ");
      text.append(title, meta);

      const actions = document.createElement("div");
      actions.className = "saved-item__actions";

      const open = document.createElement("button");
      open.type = "button";
      open.textContent = "↗";
      open.title = "Открыть в новом окне";
      open.setAttribute("aria-label", open.title);
      open.addEventListener("click", () => {
        chrome.windows.create({ url: item.url, focused: true });
      });

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "remove";
      remove.textContent = "×";
      remove.title = "Убрать из сохраненного";
      remove.setAttribute("aria-label", remove.title);
      remove.addEventListener("click", async () => {
        const response = await request("REMOVE_SAVED_LISTING", { key: savedKey(item) });
        state.savedListings = response.savedListings || [];
        renderSaved();
      });

      actions.append(open, remove);
      row.append(text, actions);
      els.savedList.appendChild(row);
    }
  }

  async function refreshAll({ forceRates = false } = {}) {
    const [settings, ratesPayload, converter, savedListings] = await Promise.all([
      request("GET_SETTINGS"),
      request("GET_RATES", { forceRefresh: forceRates }),
      request("GET_CONVERTER_STATE"),
      request("GET_SAVED_LISTINGS")
    ]);

    state.settings = settings;
    state.ratesPayload = ratesPayload;
    state.converter = converter;
    state.savedListings = savedListings || [];

    formatRateStatus();
    renderSettings();
    renderConverter();
    renderSaved();
  }

  function bindEvents() {
    els.tabs.forEach((tab) => {
      tab.addEventListener("click", () => setActiveTab(tab.dataset.tab));
    });

    els.refreshRates.addEventListener("click", async () => {
      els.rateStatus.textContent = "Обновляю курсы";
      await refreshAll({ forceRates: true });
    });

    els.extensionToggle.addEventListener("click", async () => {
      const current = state.settings || DEFAULT_SETTINGS;
      state.settings = await request("SAVE_SETTINGS", {
        settings: { ...current, enabled: current.enabled === false }
      });
      renderSettings();
    });

    els.primaryCurrency.addEventListener("change", saveSettingsFromDom);
    els.currencyChecks.forEach((checkbox) => {
      checkbox.addEventListener("change", async () => {
        const checkedCount = els.currencyChecks.filter((item) => item.checked).length;
        if (checkedCount === 0) checkbox.checked = true;
        await saveSettingsFromDom();
      });
    });
    els.resetSettings.addEventListener("click", async () => {
      state.settings = await request("RESET_SETTINGS");
      renderSettings();
    });

    const converterInputs = [els.amount, els.fromCurrency, els.toCurrency];
    converterInputs.forEach((element) => {
      element.addEventListener("input", () => {
        updateConverterResult();
        saveConverterFromDom().catch(() => {});
      });
      element.addEventListener("change", () => {
        updateConverterResult();
        saveConverterFromDom().catch(() => {});
      });
    });

    els.swapCurrencies.addEventListener("click", async () => {
      const from = els.fromCurrency.value;
      els.fromCurrency.value = els.toCurrency.value;
      els.toCurrency.value = from;
      await saveConverterFromDom();
    });

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      if (changes[STORAGE_KEYS.settings]) {
        state.settings = sanitizeSettings(changes[STORAGE_KEYS.settings].newValue || DEFAULT_SETTINGS);
        renderSettings();
      }
      if (changes[STORAGE_KEYS.rates]) {
        state.ratesPayload = changes[STORAGE_KEYS.rates].newValue || state.ratesPayload;
        formatRateStatus();
        renderCurrencyRates();
        updateConverterResult();
      }
      if (changes[STORAGE_KEYS.saved]) {
        state.savedListings = changes[STORAGE_KEYS.saved].newValue || [];
        renderSaved();
      }
    });
  }

  bindEvents();
  refreshAll().catch((error) => {
    els.rateStatus.textContent = error.message || "Ошибка загрузки";
  });
})();
