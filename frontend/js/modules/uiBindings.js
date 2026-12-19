// ============================================================
// frontend/js/modules/uiBindings.js
// Common UI bindings extracted from app.js.
// ============================================================

export function bindToolbarButtons({
  getEl,
  state,
  renderCart,
  updateCartCounter,
  updateCartTotalLabels,
  openModal,
  syncGlobalStateBridges,
  renderAllLocalState,
  showToast,
  renderInventory,
  updateInventoryCounter,
  initCabinetModulesIfNeeded,
  openCabinet,
  refreshTraderById,
  loadTraders,
  loadInventoryFromServer,
}) {
  const tools = getEl("marketTools");
  if (tools) {
    document.addEventListener("click", event => {
      if (tools.open && (!tools.contains(event.target) || event.target.closest("button"))) tools.open = false;
    });
    tools.addEventListener("keydown", event => {
      if (event.key === "Escape" && tools.open) {
        tools.open = false;
        tools.querySelector("summary").focus();
      }
    });
  }

  getEl("viewCartBtn")?.addEventListener("click", async () => {
    if (state.token) {
      const ids = new Set([...state.cart, ...state.reserved].map(row => row.trader_id).filter(Boolean));
      const shops = await Promise.all([...ids].map(id => refreshTraderById(id)));
      if (shops.includes(null)) showToast("Не все остатки удалось обновить");
      syncGlobalStateBridges();
    }
    renderCart(state.cart);
    updateCartCounter();
    updateCartTotalLabels();
    openModal("cartModal");
  });

  const clearCart = () => {
    if (!confirm("Очистить корзину полностью?")) return;
    state.cart = [];
    syncGlobalStateBridges();
    renderAllLocalState();
    showToast("Корзина очищена");
  };

  getEl("clearCartBtn")?.addEventListener("click", clearCart);
  getEl("clearCartBtnModal")?.addEventListener("click", clearCart);

  getEl("checkoutCartBtn")?.addEventListener("click", async () => {
    const result = await window.checkoutCart();
    if (result?.failed) {
      const summary = document.createElement("p");
      summary.setAttribute("role", "status");
      summary.className = "stock-warning";
      summary.textContent = `Куплено позиций: ${result.purchased}. Остались в корзине: ${result.failed}. ${result.errors.join(" · ")}`;
      getEl("cart-container").prepend(summary);
      summary.scrollIntoView({block:"nearest"});
    }
  });

  getEl("viewInventoryBtn")?.addEventListener("click", () => {
    renderInventory(state.inventory);
    updateInventoryCounter();
    openModal("inventoryModal");
  });

  getEl("cabinetBtn")?.addEventListener("click", async () => {
    try {
      await initCabinetModulesIfNeeded();
      await openCabinet();
    } catch (error) {
      console.error(error);
      showToast(error?.message || "Не удалось открыть личный кабинет");
    }
  });

  getEl("refreshDataBtn")?.addEventListener("click", async () => {
    await loadTraders();
    if (state.token) await loadInventoryFromServer();
    renderAllLocalState();
    showToast("Данные обновлены");
  });
}

export function bindAuthButtons({ getEl, handleLogout, handleLogin, handleRegister }) {
  const dialog = getEl("authContainer");
  const password = getEl("loginPassword"), repeat = getEl("repeatPassword");
  const message = getEl("authMessage");
  let register = false;
  function setMode(next) {
    register = next;
    password.value = repeat.value = message.textContent = "";
    password.type = repeat.type = "password";
    getEl("authReveal").checked = false;
    password.autocomplete = next ? "new-password" : "current-password";
    repeat.required = next;
    repeat.disabled = !next;
    getEl("authRepeat").hidden = !next;
    getEl("doLogin").hidden = next;
    getEl("doRegister").hidden = !next;
    getEl("authTitle").textContent = next ? "Создание аккаунта" : "Вход в аккаунт";
    getEl("authSwitch").textContent = next ? "Уже есть аккаунт? Войти" : "Нет аккаунта? Зарегистрироваться";
  }
  getEl("showAuthBtn")?.addEventListener("click", () => { setMode(false); dialog.showModal(); });
  getEl("logoutBtn")?.addEventListener("click", handleLogout);
  getEl("authClose").onclick = () => dialog.close();
  dialog.onclose = () => setMode(false);
  getEl("authSwitch").onclick = () => setMode(!register);
  getEl("authReveal").onchange = e => password.type = repeat.type = e.target.checked ? "text" : "password";
  getEl("accountAccess").onsubmit = async event => {
    event.preventDefault();
    message.textContent = "";
    if (getEl("doLogin").disabled || getEl("doRegister").disabled) return;
    if (register && (!password.value.trim() || [...password.value].length < 8 || new TextEncoder().encode(password.value).length > 72)) {
      message.textContent = "Нужно от 8 символов и не больше 72 байт.";
      return;
    }
    if (register && password.value !== repeat.value) {
      message.textContent = "Пароли не совпадают";
      return;
    }
    if (register) {
      if (await handleRegister()) {
        setMode(false);
        message.textContent = "Аккаунт создан. Введите пароль для входа.";
        password.focus();
      }
    } else await handleLogin();
  };
}

export function bindModalButtons(closeModal) {
  document.querySelectorAll(".close").forEach((btn) => {
    if (btn.dataset.boundModalClose === "1") return;
    btn.dataset.boundModalClose = "1";
    btn.addEventListener("click", () => {
      closeModal(btn.closest(".modal"));
    });
  });

  window.addEventListener("click", (event) => {
    document.querySelectorAll(".modal").forEach((modal) => {
      if (event.target === modal) closeModal(modal);
    });
  });
}

export function bindMoneyControls({
  getEl,
  applyGuestMoneyUpdateFromInput,
  resetGuestMoney,
  syncMoneyControls,
}) {
  const playerGoldInput = getEl("playerGoldInput");
  const updateGoldBtn = getEl("updateGoldBtn");
  const resetGoldBtn = getEl("resetGoldBtn");

  updateGoldBtn?.addEventListener("click", applyGuestMoneyUpdateFromInput);
  playerGoldInput?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      applyGuestMoneyUpdateFromInput();
    }
  });

  resetGoldBtn?.addEventListener("click", resetGuestMoney);
  syncMoneyControls();
}
