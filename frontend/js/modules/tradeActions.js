// Buy/sell/checkout actions + trade UI helpers.

export function confirmTradeAction(actionLabel, itemName, quantity) {
  return confirm(`${actionLabel} ${itemName} × ${quantity}?`);
}

export function buildCheckoutResult({
  success = false,
  purchased = 0,
  failed = 0,
  errors = [],
} = {}) {
  return { success, purchased, failed, errors };
}

export function formatCheckoutItemError(entry, error) {
  const itemName = entry?.name || "предмет";
  const message = error?.message || "";
  return `${itemName}: ${message || "ошибка покупки"}`;
}

export function buildServerBuySnapshot({
  playerMoneyLabel,
  trader,
  traderItem,
  payload,
} = {}) {
  return {
    playerMoneyLabel: playerMoneyLabel || "",
    traderMoneyLabel: trader?.money_label || trader?.gold_label || String(trader?.gold || "—"),
    traderStock: traderItem?.stock ?? traderItem?.quantity ?? "—",
    payload,
  };
}

export function getBuyConfirmItem({
  traderId,
  itemId,
  cart = [],
  getTraderItem,
  findCartItemByTraderAndItemId,
} = {}) {
  const fromTrader = typeof getTraderItem === "function" ? getTraderItem(traderId, itemId) : null;
  return fromTrader || findCartItemByTraderAndItemId(cart, traderId, itemId);
}

export function refreshSavedPrices(state, getTraderItem) {
  for (const entry of [...state.cart, ...state.reserved]) {
    const item = getTraderItem(entry.trader_id, entry.item_id || entry.id);
    if (!item) continue;
    for (const unit of ["gold", "silver", "copper"]) {
      const price = item["buy_price_" + unit] ?? item["price_" + unit] ?? 0;
      entry["price_" + unit] = entry["buy_price_" + unit] = price;
    }
    entry.price_label = entry.buy_price_label = item.buy_price_label || item.price_label || "";
  }
}

// Сборка действий торговли из переданных зависимостей app.js: состояние, рендер, запросы и уведомления.
export function createTradeActions(deps) {
  const {
    state,
    safeNumber,
    moneyPartsToCp,
    formatMoneyCp,
    getCurrentMoneyCp,
    getCurrentMoneyLabel,
    getTraderById,
    getTraderItem,
    getTraderMoneyCp,
    setTraderMoneyCp,
    findInventoryIndexByItemId,
    findInventoryItemById,
    getSellTotalCp,
    normalizeInventoryItem,
    ensureGuestSellPrices,
    persistGuestMoney,
    apiBuyItem,
    apiSellItem,
    updateUserMoneyFromPayload,
    patchTraderFromTradePayload,
    loadInventoryFromServer,
    refreshTraderById,
    getTraderMoneyFromTradePayload,
    setBusy,
    renderAllLocalState,
    rerenderTraders,
    syncOpenTraderModalIfVisible,
    showToast,
    logTradeSnapshot,
    syncGlobalStateBridges,
    findCartItemByTraderAndItemId,
    consumeCollectionEntry,
    getCartTotalUnits,
  } = deps;

  function unitPrice(item) {
    return moneyPartsToCp(item.buy_price_gold ?? item.price_gold ?? 0,
      item.buy_price_silver ?? item.price_silver ?? 0,
      item.buy_price_copper ?? item.price_copper ?? 0);
  }

  function normalizeTraderId(value) {
    const id = Number(value);
    return Number.isFinite(id) && id > 0 ? id : null;
  }

  function getTradePriceLabel(payload, fallback = "") {
    if (!payload || typeof payload !== "object") return fallback || "";
    return (
      payload.total_paid_label ||
      payload.total_received_label ||
      payload.total_label ||
      payload.price_label ||
      fallback ||
      ""
    );
  }

  function emitTradeHistoryEvent({
    action,
    title,
    item,
    trader,
    traderId,
    quantity,
    priceLabel,
    payload,
  } = {}) {
    const normalizedAction = String(action || "trade").toLowerCase();
    const itemName = item?.name || payload?.item_name || payload?.itemName || "Предмет";
    const traderName = trader?.name || payload?.trader_name || payload?.traderName || "Торговец";
    const detail = {
      scope: "trade",
      type: normalizedAction === "sell" ? "trade_sell" : "trade_buy",
      action: normalizedAction,
      title: title || (normalizedAction === "sell" ? "Продажа предмета" : "Покупка у торговца"),
      message: `${itemName} × ${quantity || 1}${priceLabel ? ` • ${priceLabel}` : ""}`,
      item_id: Number(item?.item_id ?? item?.id ?? payload?.item_id ?? 0) || "",
      item_name: itemName,
      trader_id: normalizeTraderId(traderId ?? trader?.id ?? payload?.trader_id) || "",
      trader_name: traderName,
      quantity: Math.max(1, safeNumber(quantity, 1)),
      price_label: priceLabel || "",
      created_at: new Date().toISOString(),
      timestamp: new Date().toISOString(),
      payload: payload && typeof payload === "object" ? payload : null,
    };

    try {
      window.dispatchEvent(
        new CustomEvent("dnd:history:add", {
          detail,
        })
      );
    } catch (_) {}
  }

  // Гостевая покупка меняет локальный снимок, а не серверные счета и инвентарь.
  function applyLocalBuy(traderId, itemId, quantity = 1) {
    const trader = getTraderById(traderId);
    const traderItem = getTraderItem(traderId, itemId);
    const qty = Math.max(1, safeNumber(quantity, 1));

    if (!trader || !traderItem) throw new Error("Предмет или торговец не найден");

    const available = Math.max(0, safeNumber(traderItem.stock ?? traderItem.quantity, 0));
    if (available < qty) throw new Error(`У торговца только ${available} шт.`);

    const totalCp =
      moneyPartsToCp(
        traderItem.buy_price_gold ?? traderItem.price_gold,
        traderItem.buy_price_silver ?? traderItem.price_silver,
        traderItem.buy_price_copper ?? traderItem.price_copper
      ) * qty;

    const currentMoneyCp = getCurrentMoneyCp();
    if (currentMoneyCp < totalCp) throw new Error("Недостаточно средств");

    state.guestMoneyCp = Math.max(0, currentMoneyCp - totalCp);
    persistGuestMoney();

    const traderMoneyCp = getTraderMoneyCp(trader) + totalCp;
    setTraderMoneyCp(trader, traderMoneyCp);

    const invIndex = findInventoryIndexByItemId(state.inventory, itemId);
    if (invIndex >= 0) {
      state.inventory[invIndex].quantity = Math.max(
        1,
        safeNumber(state.inventory[invIndex].quantity, 1) + qty
      );
      ensureGuestSellPrices(state.inventory[invIndex], traderId);
    } else {
      const newItem = normalizeInventoryItem({
        ...traderItem,
        quantity: qty,
        trader_id: traderId,
      });
      ensureGuestSellPrices(newItem, traderId);
      state.inventory.push(newItem);
    }

    traderItem.stock = available - qty;
    traderItem.quantity = available - qty;

    const result = {
      totalCp,
      totalLabel: formatMoneyCp(totalCp),
      playerMoneyCp: state.guestMoneyCp,
      playerMoneyLabel: formatMoneyCp(state.guestMoneyCp),
      traderMoneyCp,
      traderMoneyLabel: trader.gold_label || formatMoneyCp(traderMoneyCp),
      traderStock: traderItem.stock,
      itemName: traderItem.name,
      qty,
    };

    logTradeSnapshot("BUY_OK", result);
    syncGlobalStateBridges();
    return result;
  }

  // После успеха API обновляем деньги и остаток из ответа, перечитываем инвентарь и лавку; есть совместимость со старым неполным ответом.
  async function applyServerBuy(traderId, itemId, quantity, maxUnitPriceCp) {
    const traderBeforeCp = getTraderMoneyCp(getTraderById(traderId));
    const traderItemBefore = getTraderItem(traderId, itemId);
    const itemBuyCp = traderItemBefore
      ? moneyPartsToCp(
          traderItemBefore.buy_price_gold ?? traderItemBefore.price_gold,
          traderItemBefore.buy_price_silver ?? traderItemBefore.price_silver,
          traderItemBefore.buy_price_copper ?? traderItemBefore.price_copper
        ) * Math.max(1, safeNumber(quantity, 1))
      : 0;

    const payload = await apiBuyItem(itemId, traderId, quantity, maxUnitPriceCp);
    updateUserMoneyFromPayload(payload);
    patchTraderFromTradePayload(traderId, itemId, payload, quantity, "buy");

    await loadInventoryFromServer();
    await refreshTraderById(traderId);

    const payloadTraderMoney = getTraderMoneyFromTradePayload(payload);
    const trader = getTraderById(traderId);
    if (trader) {
      if (payloadTraderMoney) setTraderMoneyCp(trader, payloadTraderMoney.cp);
      else if (itemBuyCp > 0) setTraderMoneyCp(trader, traderBeforeCp + itemBuyCp);
    }

    syncGlobalStateBridges();
    return payload;
  }

  async function buyItem(traderId, itemId, quantity = 1, options = {}) {
    const qty = Math.max(1, safeNumber(quantity, 1));
    const settings = options && typeof options === "object" ? options : {};
    const source = String(settings.source || "trader");
    const skipConfirm = Boolean(settings.skipConfirm);

    const itemBefore = getBuyConfirmItem({
      traderId,
      itemId,
      cart: state.cart,
      getTraderItem,
      findCartItemByTraderAndItemId,
    });
    const traderBefore = getTraderById(traderId);

    const ceiling = settings.maxUnitPriceCp ?? unitPrice(itemBefore || {});
    if (!skipConfirm) {
      const itemName = itemBefore?.name || "предмет";
      if (!confirm(`Купить ${itemName} × ${qty} за ${formatMoneyCp(ceiling * qty)}?`)) return { cancelled: true };
    }

    try {
      setBusy(true);
      let snapshot = null;

      if (state.token) {
        const payload = await applyServerBuy(traderId, itemId, qty, ceiling);
        snapshot = buildServerBuySnapshot({
          playerMoneyLabel: getCurrentMoneyLabel(),
          trader: getTraderById(traderId),
          traderItem: getTraderItem(traderId, itemId),
          payload,
        });
      } else {
        if (itemBefore && unitPrice(itemBefore) > ceiling) throw new Error("Цена выросла. Проверьте корзину.");
        snapshot = applyLocalBuy(traderId, itemId, qty);
      }

      if (source === "cart") consumeCollectionEntry(state.cart, traderId, itemId, qty);
      if (source === "reserved") consumeCollectionEntry(state.reserved, traderId, itemId, qty);

      renderAllLocalState();
      rerenderTraders();
      await syncOpenTraderModalIfVisible(state.activeTraderId ?? traderId);

      emitTradeHistoryEvent({
        action: "buy",
        title: "Покупка у торговца",
        item: itemBefore,
        trader: traderBefore,
        traderId,
        quantity: qty,
        priceLabel: getTradePriceLabel(snapshot?.payload, snapshot?.totalLabel),
        payload: snapshot?.payload || snapshot,
      });

      showToast(
        `Покупка успешна${snapshot?.playerMoneyLabel ? ` • Ваше золото: ${snapshot.playerMoneyLabel}` : ""}`
      );
      return snapshot;
    } catch (error) {
      console.error(error);
      if (state.token && source !== "cart") {
        await refreshTraderById(traderId);
        renderAllLocalState();
        await syncOpenTraderModalIfVisible(traderId);
      }
      showToast(error.message || "Ошибка покупки");
      throw error;
    } finally {
      setBusy(false);
    }
  }

  function applyLocalSell(itemId, quantity = 1, traderIdOverride = null) {
    const invIndex = findInventoryIndexByItemId(state.inventory, itemId);
    if (invIndex < 0) throw new Error("Предмет не найден в инвентаре");

    const item = state.inventory[invIndex];
    const qty = Math.max(1, safeNumber(quantity, 1));
    const owned = Math.max(0, safeNumber(item.quantity, 0));
    if (owned < qty) throw new Error(`У вас только ${owned} шт.`);

    const selectedTraderId = normalizeTraderId(traderIdOverride ?? item.trader_id ?? state.activeTraderId);
    const trader = selectedTraderId != null ? getTraderById(selectedTraderId) : null;
    if (!trader) throw new Error("Торговец для продажи не выбран");
    const totalCp = getSellTotalCp(item, qty);
    if (getTraderMoneyCp(trader) < totalCp) throw new Error("У торговца недостаточно золота");

    state.guestMoneyCp = Math.max(0, getCurrentMoneyCp() + totalCp);
    persistGuestMoney();

    if (trader) {
      const traderMoneyCp = Math.max(0, getTraderMoneyCp(trader) - totalCp);
      setTraderMoneyCp(trader, traderMoneyCp);

      const traderItem = getTraderItem(trader.id, itemId);
      if (traderItem) {
        traderItem.stock = Math.max(0, safeNumber(traderItem.stock ?? traderItem.quantity, 0) + qty);
        traderItem.quantity = traderItem.stock;
      }
    }

    if (owned === qty) state.inventory.splice(invIndex, 1);
    else state.inventory[invIndex].quantity = owned - qty;

    const result = {
      totalCp,
      totalLabel: formatMoneyCp(totalCp),
      playerMoneyCp: state.guestMoneyCp,
      playerMoneyLabel: formatMoneyCp(state.guestMoneyCp),
      itemName: item.name,
      qty,
    };

    logTradeSnapshot("SELL_OK", result);
    syncGlobalStateBridges();
    return result;
  }

  async function applyServerSell(itemId, quantity = 1, traderIdOverride = null) {
    const inventoryEntry = findInventoryItemById(state.inventory, itemId);
    const traderId = normalizeTraderId(traderIdOverride ?? inventoryEntry?.trader_id ?? state.activeTraderId);
    if (traderId == null) {
      throw new Error("Торговец для продажи не выбран");
    }

    const traderBeforeCp = getTraderMoneyCp(getTraderById(traderId));
    const sellDeltaCp = inventoryEntry ? getSellTotalCp(inventoryEntry, quantity) : 0;

    const payload = await apiSellItem(itemId, traderId, quantity);
    updateUserMoneyFromPayload(payload);

    if (traderId != null) patchTraderFromTradePayload(traderId, itemId, payload, quantity, "sell");
    await loadInventoryFromServer();

    if (traderId != null) {
      await refreshTraderById(traderId);
      const payloadTraderMoney = getTraderMoneyFromTradePayload(payload);
      const trader = getTraderById(traderId);
      if (trader) {
        if (payloadTraderMoney) setTraderMoneyCp(trader, payloadTraderMoney.cp);
        else if (sellDeltaCp > 0) setTraderMoneyCp(trader, Math.max(0, traderBeforeCp - sellDeltaCp));
      }
    }

    syncGlobalStateBridges();
    return payload;
  }

  async function sellItem(itemId, quantity = 1, options = {}) {
    const qty = Math.max(1, safeNumber(quantity, 1));
    const settings = options && typeof options === "object" ? options : {};
    const skipConfirm = Boolean(settings.skipConfirm);
    const itemBefore = findInventoryItemById(state.inventory, itemId);
    const traderId = normalizeTraderId(settings.traderId ?? itemBefore?.trader_id ?? state.activeTraderId);
    const traderBefore = traderId != null ? getTraderById(traderId) : null;

    if (!skipConfirm) {
      const itemName = itemBefore?.name || "предмет";
      if (!confirmTradeAction("Продать", itemName, qty)) return { cancelled: true };
    }

    try {
      setBusy(true);
      const snapshot = state.token
        ? await applyServerSell(itemId, qty, traderId)
        : applyLocalSell(itemId, qty, traderId);

      emitTradeHistoryEvent({
        action: "sell",
        title: "Продажа предмета",
        item: itemBefore,
        trader: traderBefore,
        traderId,
        quantity: qty,
        priceLabel: getTradePriceLabel(snapshot, snapshot?.totalLabel),
        payload: snapshot,
      });

      renderAllLocalState();
      rerenderTraders();
      await syncOpenTraderModalIfVisible(state.activeTraderId ?? traderId);
      showToast(`Продажа успешна • Ваше золото: ${getCurrentMoneyLabel()}`);
      return snapshot;
    } catch (error) {
      console.error(error);
      showToast(error.message || "Ошибка продажи");
      throw error;
    } finally {
      setBusy(false);
    }
  }

  // Корзина оформляется построчно. Результат хранит успешные и отказанные позиции, поэтому возможна частичная покупка.
  async function checkoutCart() {
    if (!Array.isArray(state.cart) || !state.cart.length) {
      showToast("Корзина пуста");
      return buildCheckoutResult({ errors: ["Корзина пуста"] });
    }

    const items = state.cart.map(entry => ({...entry, ceiling:unitPrice(entry)}));
    const total = items.reduce((sum, entry) => sum + entry.ceiling * entry.quantity, 0);
    const totalItems = getCartTotalUnits();
    if (!confirm(`Оформить корзину? Позиций: ${state.cart.length}, предметов: ${totalItems}. До ${formatMoneyCp(total)}.`)) {
      return buildCheckoutResult({ errors: ["cancelled"] });
    }


    const errors = [];
    let purchased = 0;

    for (const entry of items) {
      try {
        await buyItem(entry.trader_id, entry.item_id || entry.id, entry.quantity, {
          skipConfirm: true,
          source: "cart",
          maxUnitPriceCp: entry.ceiling,
        });
        purchased += 1;
      } catch (error) {
        errors.push(formatCheckoutItemError(entry, error));
        if (state.token) await refreshTraderById(entry.trader_id);
      }
    }

    renderAllLocalState();
    return buildCheckoutResult({
      success: errors.length === 0,
      purchased,
      failed: errors.length,
      errors,
    });
  }

  return { buyItem, sellItem, checkoutCart };
}
