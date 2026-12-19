// ============================================================
// frontend/js/modules/traderActions.js
// Trader actions: фильтры, делегирование кликов, open/restock.
// ============================================================

const FILTER_CONTROL_IDS = [
  "searchInput",
  "itemSearchInput",
  "typeFilter",
  "regionFilter",
  "playerLevelFilter",
  "reputationFilter",
  "priceMin",
  "priceMax",
  "rarityFilter",
  "categoryFilter",
  "magicFilter",
  "sortFilter",
];

export function bindFilterEvents(getEl, rerenderTraders) {
  const toggle = getEl("moreFilters");
  const options = getEl("marketOptions");
  const controls = FILTER_CONTROL_IDS.map(id => getEl(id)).filter(Boolean);
  const defaults = new Map(controls.map(el => [el, el.tagName === "SELECT" ? el.options[0]?.value : el.defaultValue]));
  function refresh() {
    if (toggle && options) {
      const count = controls.filter(el => options.contains(el) && el.value !== defaults.get(el)).length;
      toggle.textContent = "Фильтры" + (count ? " · " + count : "");
    }
    rerenderTraders();
  }
  toggle?.addEventListener("click", () => {
    options.hidden = !options.hidden;
    toggle.setAttribute("aria-expanded", String(!options.hidden));
  });
  getEl("resetMarket")?.addEventListener("click", () => {
    for (const el of controls) {
      el.value = defaults.get(el);
    }
    refresh();
  });
  controls.forEach(el => {
    el.addEventListener("input", refresh);
    el.addEventListener("change", refresh);
  });
}

export function bindTraderDelegation({ openTraderModal, restockTrader }) {
  document.addEventListener("click", async (event) => {
    const restockBtn = event.target.closest(".js-restock-trader[data-trader-id]");
    if (restockBtn) {
      event.preventDefault();
      event.stopPropagation();

      const traderId = Number(restockBtn.dataset.traderId);
      const reroll = String(restockBtn.dataset.reroll || "0") === "1";
      if (Number.isFinite(traderId)) {
        await restockTrader(traderId, reroll);
      }
      return;
    }

    const openBtn = event.target.closest("[data-open-trader-id]");
    if (openBtn) {
      event.preventDefault();
      event.stopPropagation();

      const traderId = Number(openBtn.dataset.openTraderId);
      if (Number.isFinite(traderId)) {
        await openTraderModal(traderId);
      }
      return;
    }

    const traderCard = event.target.closest("[data-trader-card-id]");
    if (traderCard) {
      const traderId = Number(traderCard.dataset.traderCardId);
      if (Number.isFinite(traderId)) {
        await openTraderModal(traderId);
      }
    }
  });

  document.addEventListener("keydown", async (event) => {
    const traderCard = event.target.closest("[data-trader-card-id]");
    if (!traderCard) return;

    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const traderId = Number(traderCard.dataset.traderCardId);
      if (Number.isFinite(traderId)) {
        await openTraderModal(traderId);
      }
    }
  });
}

export function createOpenTraderModalAction({
  state,
  loadInventoryFromServer,
  refreshTraderById,
  syncGlobalStateBridges,
  renderOpenTraderModal,
  restoreTraderModalUiPrefs,
}) {
  return async function openTraderModal(traderId) {
    state.activeTraderId = Number(traderId);

    if (state.token) {
      const selected = state.activeTraderId;
      await Promise.all([refreshTraderById(selected), loadInventoryFromServer(selected)]);
      if (state.activeTraderId !== selected) return;
    }

    syncGlobalStateBridges();
    await renderOpenTraderModal(traderId);
    restoreTraderModalUiPrefs();
  };
}

export function createRestockTraderAction({
  state,
  showToast,
  getEffectiveRole,
  getTraderById,
  safeNumber,
  handleGuestRestockFlow,
  handleServerRestockFlow,
  apiRestockTrader,
  upsertTrader,
  refreshTraderById,
  syncBusyUiState,
  renderAllLocalState,
  openTraderModal,
}) {
  return async function restockTrader(traderId, reroll = false) {
    const id = Number(traderId);
    if (!Number.isFinite(id) || id <= 0) {
      showToast("Некорректный traderId для restock");
      return;
    }

    if (state.token && getEffectiveRole() !== "gm") {
      showToast("Только мастер может менять запасы");
      return;
    }
    if (!state.token) {
      await handleGuestRestockFlow({
        traderId: id,
        reroll: Boolean(reroll),
        getEffectiveRole,
        getTraderById,
        safeNumber,
        showToast,
        activeTraderId: state.activeTraderId,
        openTraderModal,
        renderAllLocalState,
      });
      return;
    }

    if (state.isBusy) return;

    state.isBusy = true;
    syncBusyUiState();

    try {
      await handleServerRestockFlow({
        traderId: id,
        reroll: Boolean(reroll),
        apiRestockTrader,
        upsertTrader,
        refreshTraderById,
        showToast,
        activeTraderId: state.activeTraderId,
        openTraderModal,
        renderAllLocalState,
      });
    } catch (error) {
      showToast(`Не удалось изменить запасы: ${error?.message || "не удалось обновить ассортимент"}`);
    } finally {
      state.isBusy = false;
      syncBusyUiState();
    }
  };
}
