import {
  acceptFriendRequest,
  activateGmMode,
  cancelFriendRequest,
  deactivateGmMode,
  fetchAccount,
  fetchDirectConversations,
  fetchDirectMessages,
  fetchFriendsState,
  fetchPlayerInventory,
  deleteAccountMedia,
  fetchTraders,
  setPrimaryAccountMedia,
  markConversationRead,
  rejectFriendRequest,
  removeFriend,
  searchAccountUsers,
  sendDirectMessage,
  sendFriendRequest,
  transferToPlayer,
  uploadAccountMedia,
  updateAccount,
  isAuthenticated,
} from "./api.js";

import {
  escapeHtml,
  formatDateTime,
  getEl,
  safeNumber,
  safeText,
  showToast,
} from "./shared.js";

const ACCOUNT_STATE = {
  loaded: false,
  section: "profile",
  account: null,
  friends: {
    friends: [],
    incoming_requests: [],
    outgoing_requests: [],
  },
  searchQuery: "",
  searchResults: [],
  selectedSocialProfileId: "",
  conversations: [],
  activeConversationId: "",
  activeFriendId: "",
  messages: [],
  tradeInventory: [],
  pollTimer: null,
};

const ACCOUNT_SECTIONS = [
  { key: "profile", label: "Профиль" },
  { key: "friends", label: "Друзья" },
  { key: "chat", label: "Чат" },
  { key: "privacy", label: "Приватность" },
  { key: "settings", label: "Настройки" },
  { key: "parties", label: "Столы и партии" },
  { key: "characters", label: "Персонажи" },
  { key: "showcase", label: "Витрина" },
  { key: "trade", label: "Обмен" },
];

function getAccountHistoryActor() {
  const user = ACCOUNT_STATE.account?.user || window.__appUser || {};
  return (
    user?.nickname ||
    user?.display_name ||
    user?.username ||
    user?.email ||
    "Игрок"
  );
}

function getAccountUserLabel(user = {}) {
  return (
    user?.nickname ||
    user?.display_name ||
    user?.username ||
    user?.email ||
    (user?.id ? `Игрок #${user.id}` : "")
  );
}

function getAccountFriendLabelById(userId) {
  const id = Number(userId || 0);
  const friendPools = [
    ACCOUNT_STATE.friends?.friends,
    ACCOUNT_STATE.friends?.incoming_requests,
    ACCOUNT_STATE.friends?.outgoing_requests,
    ACCOUNT_STATE.searchResults,
  ];

  for (const pool of friendPools) {
    if (!Array.isArray(pool)) continue;

    for (const entry of pool) {
      const candidates = [entry, entry?.user, entry?.friend, entry?.target_user, entry?.requester];
      for (const candidate of candidates) {
        if (Number(candidate?.id || 0) === id) {
          return getAccountUserLabel(candidate);
        }
      }
    }
  }

  const conversation = ACCOUNT_STATE.conversations.find(
    (entry) => Number(entry?.friend?.id || 0) === id
  );
  if (conversation?.friend) return getAccountUserLabel(conversation.friend);

  return id ? `Игрок #${id}` : "Игрок";
}

function emitAccountHistoryEvent(detail = {}) {
  if (!detail || typeof detail !== "object") return;

  const now = new Date().toISOString();

  try {
    window.dispatchEvent(
      new CustomEvent("dnd:history:add", {
        detail: {
          actor: getAccountHistoryActor(),
          created_at: now,
          timestamp: now,
          ...detail,
        },
      })
    );
  } catch (_) {}
}

function syncAccountUser(userPatch = {}) {
  const currentUser = window.__appUser || {};
  const previousRole = String(currentUser.role || "player").trim().toLowerCase() === "gm" ? "gm" : "player";
  const nextUser = {
    ...currentUser,
    ...(userPatch && typeof userPatch === "object" ? userPatch : {}),
  };
  const nextRole = String(nextUser.role || "player").trim().toLowerCase() === "gm" ? "gm" : "player";

  window.__appUser = nextUser;
  window.__appUserRole = nextRole;
  window.__userRole = window.__appUserRole;
  document.body.dataset.role = window.__appUserRole;

  try {
    localStorage.setItem("user", JSON.stringify(nextUser));
  } catch (_) {}

  if (previousRole !== nextRole) {
    try {
      window.dispatchEvent(
        new CustomEvent("dnd:role:changed", {
          detail: { role: window.__appUserRole, user: nextUser },
        })
      );
    } catch (_) {}
  }

  try {
    window.dispatchEvent(
      new CustomEvent("dnd:user:updated", {
        detail: { user: nextUser },
      })
    );
  } catch (_) {}
}

function getAccountRoot() {
  return getEl("cabinet-myaccount");
}

function getCurrentUser() {
  return ACCOUNT_STATE.account?.user || null;
}

function getCurrentParties() {
  return Array.isArray(ACCOUNT_STATE.account?.parties) ? ACCOUNT_STATE.account.parties : [];
}

function getCurrentCharacters() {
  return Array.isArray(ACCOUNT_STATE.account?.characters) ? ACCOUNT_STATE.account.characters : [];
}

function getCurrentShowcase() {
  return ACCOUNT_STATE.account?.showcase || {};
}

function getProfileMedia() {
  const media = ACCOUNT_STATE.account?.user?.profile_media;
  if (!media || typeof media !== "object") {
    return {
      avatar: null,
      banner: null,
      showcase: [],
    };
  }
  return {
    avatar: media.avatar && typeof media.avatar === "object" ? media.avatar : null,
    banner: media.banner && typeof media.banner === "object" ? media.banner : null,
    showcase: Array.isArray(media.showcase) ? media.showcase : [],
  };
}

function getProfileAvatarUrl() {
  const user = getCurrentUser() || {};
  const media = getProfileMedia();
  return safeText(media.avatar?.url || user.avatar_url || "", "").trim();
}

function getProfileBannerUrl() {
  const user = getCurrentUser() || {};
  const media = getProfileMedia();
  return safeText(media.banner?.url || user.banner_url || "", "").trim();
}

function getUserProfileMedia(user = {}) {
  const media = user?.profile_media;
  if (!media || typeof media !== "object") {
    return {
      avatar: null,
      banner: null,
      showcase: [],
    };
  }
  return {
    avatar: media.avatar && typeof media.avatar === "object" ? media.avatar : null,
    banner: media.banner && typeof media.banner === "object" ? media.banner : null,
    showcase: Array.isArray(media.showcase) ? media.showcase : [],
  };
}

function getUserAvatarUrl(user = {}) {
  const media = getUserProfileMedia(user);
  return safeText(media.avatar?.url || user.avatar_url || "", "").trim();
}

function getUserBannerUrl(user = {}) {
  const media = getUserProfileMedia(user);
  return safeText(media.banner?.url || user.banner_url || "", "").trim();
}

function getOnlineLabel(user = {}) {
  if (user?.is_online) return "В сети";
  const lastSeen = user?.last_seen_at || user?.updated_at || "";
  return lastSeen ? `Был(а): ${formatDateTime(lastSeen)}` : "Не в сети";
}

function getOnlineDotClass(user = {}) {
  return user?.is_online ? "is-online" : "is-offline";
}

function getSocialUserEntries() {
  const friends = Array.isArray(ACCOUNT_STATE.friends?.friends) ? ACCOUNT_STATE.friends.friends : [];
  const incoming = Array.isArray(ACCOUNT_STATE.friends?.incoming_requests) ? ACCOUNT_STATE.friends.incoming_requests : [];
  const outgoing = Array.isArray(ACCOUNT_STATE.friends?.outgoing_requests) ? ACCOUNT_STATE.friends.outgoing_requests : [];
  const searchResults = Array.isArray(ACCOUNT_STATE.searchResults) ? ACCOUNT_STATE.searchResults : [];

  return [
    ...friends.map((entry) => entry?.friend || entry?.user || entry).filter(Boolean),
    ...incoming.map((entry) => entry?.user || entry?.friend || entry).filter(Boolean),
    ...outgoing.map((entry) => entry?.user || entry?.friend || entry?.target_user || entry).filter(Boolean),
    ...searchResults.filter(Boolean),
  ];
}

function getSocialUserById(userId) {
  const id = Number(userId || 0);
  if (!id) return null;
  return getSocialUserEntries().find((user) => Number(user?.id || 0) === id) || null;
}

function getSelectedSocialProfileUser() {
  const selected = getSocialUserById(ACCOUNT_STATE.selectedSocialProfileId);
  if (selected) return selected;

  const friends = Array.isArray(ACCOUNT_STATE.friends?.friends) ? ACCOUNT_STATE.friends.friends : [];
  const onlineFriend = friends.map((entry) => entry?.friend || entry?.user || entry).find((user) => user?.is_online);
  const firstFriend = friends.map((entry) => entry?.friend || entry?.user || entry).find(Boolean);
  const firstSearch = Array.isArray(ACCOUNT_STATE.searchResults) ? ACCOUNT_STATE.searchResults.find(Boolean) : null;
  return onlineFriend || firstFriend || firstSearch || null;
}

function renderOnlineBadge(user = {}) {
  return `<span class="account-online-badge ${getOnlineDotClass(user)}"><i></i>${escapeHtml(getOnlineLabel(user))}</span>`;
}

function renderSocialProfilePanel() {
  const user = getSelectedSocialProfileUser();
  if (!user) {
    return `
      <aside class="cabinet-block account-social-profile-panel account-social-profile-empty">
        <div class="account-hub-kicker">Профиль игрока</div>
        <h4 class="account-social-title">Профиль игрока</h4>
        <div class="account-social-empty account-social-profile-empty-box">Выбери друга или найденного игрока — здесь появятся профиль, статус, витрина и быстрые действия.</div>
      </aside>
    `;
  }

  const media = getUserProfileMedia(user);
  const avatar = getUserAvatarUrl(user);
  const banner = getUserBannerUrl(user);
  const displayName = user.display_name || user.nickname || user.email || "Игрок";
  const nickname = user.nickname || user.username || "player";
  const showcaseCount = Array.isArray(media.showcase) ? media.showcase.length : 0;
  const profileTags = Array.isArray(user.profile_tags) ? user.profile_tags : [];
  const activeCharacter = user.active_character || user.showcase?.active_character || null;
  const activeParty = user.active_party || user.showcase?.active_party || null;
  const about = user.bio || user.about_me || user.showcase?.about_me || user.short_status || "Профиль пока почти пуст.";
  const relationshipState = getFriendRelationshipState(user.id);
  const isFriend = relationshipState === "friend";

  return `
    <aside class="cabinet-block account-social-profile-panel">
      <div class="account-social-profile-banner ${banner ? "has-banner" : ""}">
        ${banner ? `<img src="${escapeHtml(banner)}" alt="${escapeHtml(displayName)} banner">` : `<div class="account-social-profile-banner-fallback">✦</div>`}
      </div>
      <div class="account-social-profile-body">
        <div class="account-social-profile-top">
          <div class="account-social-profile-avatar">
            ${avatar ? `<img src="${escapeHtml(avatar)}" alt="${escapeHtml(displayName)} avatar">` : `<span>${escapeHtml(displayName.slice(0, 1).toUpperCase())}</span>`}
          </div>
          <div class="account-social-profile-title">
            <div class="account-hub-kicker">Профиль игрока</div>
            <h4>${escapeHtml(displayName)}</h4>
            <span>@${escapeHtml(nickname)}</span>
          </div>
        </div>

        <div class="account-social-profile-status-row">
          ${renderOnlineBadge(user)}
          <span class="meta-item">${escapeHtml(roleBadgeLabel(user))}</span>
        </div>

        <p class="account-social-profile-about">${escapeHtml(about)}</p>

        <div class="account-social-profile-stats">
          <div><span>Витрина</span><strong>${escapeHtml(String(showcaseCount))}</strong></div>
          <div><span>Персонаж</span><strong>${escapeHtml(activeCharacter?.name || "—")}</strong></div>
          <div><span>Стол</span><strong>${escapeHtml(activeParty?.title || "—")}</strong></div>
        </div>

        ${profileTags.length ? `
          <div class="account-social-profile-tags">
            ${profileTags.slice(0, 6).map((tag) => `<span>${escapeHtml(tag)}</span>`).join("")}
          </div>
        ` : ""}

        ${showcaseCount ? `
          <div class="account-social-profile-showcase">
            ${media.showcase.slice(0, 4).map((item) => `
              <span>${item?.url ? `<img src="${escapeHtml(item.url)}" alt="${escapeHtml(item.title || "showcase")}">` : "🖼️"}</span>
            `).join("")}
          </div>
        ` : `<div class="account-social-empty account-social-profile-mini-empty">Витрина игрока пока пустая или скрыта приватностью.</div>`}

        <div class="account-social-profile-actions">
          ${isFriend ? `<button class="btn btn-primary" type="button" data-account-open-chat="${escapeHtml(String(user.id || ""))}">Чат</button>` : renderFriendActionButton(user)}
          ${isFriend ? `<button class="btn" type="button" data-account-open-trade="${escapeHtml(String(user.id || ""))}">Обмен</button>` : ""}
        </div>
      </div>
    </aside>
  `;
}

function getActiveConversation() {
  return ACCOUNT_STATE.conversations.find((entry) => String(entry.id) === String(ACCOUNT_STATE.activeConversationId)) || null;
}

function getActiveChatPeer() {
  const conversation = getActiveConversation();
  if (conversation?.friend) {
    return conversation.friend;
  }
  const friends = Array.isArray(ACCOUNT_STATE.friends?.friends) ? ACCOUNT_STATE.friends.friends : [];
  const activeFriend = friends.find((entry) => Number(entry?.friend?.id || 0) === Number(ACCOUNT_STATE.activeFriendId || 0));
  return activeFriend?.friend || null;
}

function getConversationFriendUserId(conversation) {
  return Number(conversation?.friend?.id || ACCOUNT_STATE.activeFriendId || 0);
}

function renderAccountChatAvatar(user, className = "account-chat-avatar") {
  const name = safeText(user?.display_name || user?.nickname || user?.email || "Игрок", "Игрок");
  const initial = name.slice(0, 1).toUpperCase();
  const avatarUrl = getUserAvatarUrl(user);
  return `
    <span class="${className} ${user?.is_online ? "account-chat-avatar-online" : ""}">
      ${avatarUrl
        ? `<img src="${escapeHtml(avatarUrl)}" alt="${escapeHtml(name)}">`
        : `<span>${escapeHtml(initial)}</span>`}
    </span>
  `;
}

function scrollAccountChatToBottom() {
  if (ACCOUNT_STATE.section !== "chat") return;
  window.setTimeout(() => {
    const thread = document.querySelector(".account-chat-thread");
    if (thread) thread.scrollTop = thread.scrollHeight;
  }, 0);
}

function formatAccountChatTime(value) {
  const formatted = formatDateTime(value);
  if (!formatted || formatted === "—") return "";
  const parts = formatted.split(",");
  return (parts.length > 1 ? parts[parts.length - 1] : formatted).trim();
}

function getCurrentLssCharacterName() {
  const shared = window.__sharedState?.lss?.profile || window.__sharedState?.lss?.raw || {};
  const direct = window.__LSS_EXPORT__ || window.__lssExport || window.__PLAYER_LSS__ || window.__playerLss || {};
  const localRaw = (() => {
    try {
      const user = window.__appUser || {};
      const userKey = user?.email || user?.id || "guest";
      const raw = localStorage.getItem(`lssData:${userKey}`);
      return raw ? JSON.parse(raw) : {};
    } catch (_) {
      return {};
    }
  })();

  return String(
    shared?.name ||
      shared?.info?.name ||
      direct?.name ||
      direct?.info?.name ||
      localRaw?.name ||
      localRaw?.info?.name ||
      ""
  ).trim();
}

function getChatEntries() {
  const conversations = Array.isArray(ACCOUNT_STATE.conversations) ? ACCOUNT_STATE.conversations : [];
  const friends = Array.isArray(ACCOUNT_STATE.friends?.friends) ? ACCOUNT_STATE.friends.friends : [];
  const map = new Map();

  conversations.forEach((conversation) => {
    const friendId = Number(conversation?.friend?.id || 0);
    if (!friendId) return;
    map.set(friendId, {
      friend: conversation.friend,
      conversation,
    });
  });

  friends.forEach((entry) => {
    const friend = entry?.friend;
    const friendId = Number(friend?.id || 0);
    if (!friendId) return;
    if (!map.has(friendId)) {
      map.set(friendId, {
        friend,
        conversation: null,
      });
    }
  });

  return Array.from(map.values()).sort((left, right) => {
    const leftStamp = left?.conversation?.last_message_at || left?.conversation?.updated_at || "";
    const rightStamp = right?.conversation?.last_message_at || right?.conversation?.updated_at || "";
    return String(rightStamp).localeCompare(String(leftStamp));
  });
}

function getFriendRelationshipState(userId) {
  const targetId = Number(userId || 0);
  if (!targetId) return "none";
  if ((ACCOUNT_STATE.friends?.friends || []).some((entry) => Number((entry?.friend || entry?.user || entry)?.id || 0) === targetId)) {
    return "friend";
  }
  if ((ACCOUNT_STATE.friends?.outgoing_requests || []).some((entry) => Number(entry?.user?.id || 0) === targetId)) {
    return "outgoing";
  }
  if ((ACCOUNT_STATE.friends?.incoming_requests || []).some((entry) => Number(entry?.user?.id || 0) === targetId)) {
    return "incoming";
  }
  return "none";
}

function renderFriendActionButton(user) {
  const state = getFriendRelationshipState(user?.id);
  if (state === "friend") {
    return `<button class="btn active" type="button" disabled>В друзьях</button>`;
  }
  if (state === "outgoing") {
    return `<button class="btn" type="button" disabled>Заявка отправлена</button>`;
  }
  if (state === "incoming") {
    return `<button class="btn btn-primary" type="button" disabled>Ждёт твоего ответа</button>`;
  }
  return `<button class="btn btn-primary" type="button" data-account-send-request="${escapeHtml(String(user?.id || ""))}">Добавить</button>`;
}

function formatMoneyCp(totalCp) {
  const total = Math.max(0, safeNumber(totalCp, 0));
  const gold = Math.floor(total / 10000);
  const silver = Math.floor((total % 10000) / 100);
  const copper = total % 100;
  const parts = [];
  if (gold) parts.push(`${gold}з`);
  if (silver) parts.push(`${silver}с`);
  if (copper || !parts.length) parts.push(`${copper}м`);
  return parts.join(" ");
}

function ensureChatPolling() {
  if (ACCOUNT_STATE.pollTimer) {
    clearInterval(ACCOUNT_STATE.pollTimer);
    ACCOUNT_STATE.pollTimer = null;
  }

  if (ACCOUNT_STATE.section !== "chat") return;

  ACCOUNT_STATE.pollTimer = window.setInterval(async () => {
    try {
      await loadConversations();
      if (ACCOUNT_STATE.activeConversationId) {
        await loadMessages(ACCOUNT_STATE.activeConversationId, { silent: true });
      }
      if (ACCOUNT_STATE.section !== "chat") return;
      const chat = getAccountRoot().querySelector(".direct-chat");
      if (chat?.querySelector(".dialog-search")?.value ||
          chat?.querySelector("#accountChatMessageInput")?.value ||
          chat?.querySelector("textarea:focus, input:focus")) {
        refreshChatThread(chat);
        return;
      }
      renderAccountModule();
    } catch (_) {}
  }, 8000);
}

function isAuthError(error) {
  return /not authenticated|401/i.test(String(error?.message || ""));
}

function roleBadgeLabel(user) {
  const preferred = safeText(user?.preferred_role || user?.role || "player", "player").toLowerCase();
  if (preferred === "both") return "Игрок и мастер";
  if (preferred === "gm") return "Мастер";
  return "Игрок";
}

function getCharacterNameState(character) {
  const manualName = safeText(character?.manual_name || character?.name || "", "").trim();
  const lssName = safeText(character?.lss_name || "", "").trim();
  const backendSource = safeText(character?.name_source || "", "").trim();
  const resolved = safeText(character?.name || manualName || lssName || "Персонаж", "Персонаж");
  const source = backendSource || (manualName ? "character_manual" : lssName ? "lss" : "fallback");
  const sourceLabelMap = {
    table_manual: "Ручное имя за столом",
    character_manual: "Ручное имя персонажа",
    manual: "Ручное имя персонажа",
    lss: "Из ЛСС",
    fallback: "Базовое имя",
  };
  return {
    resolved,
    source,
    sourceLabel: sourceLabelMap[source] || "Базовое имя",
    manualName,
    lssName,
  };
}

function renderMediaSlot(kind, title, description, previewUrl) {
  const pendingPreview = getPendingMediaData(kind).dataUrl;
  const effectivePreview = pendingPreview || previewUrl;
  return `
    <div class="cabinet-block account-media-slot">
      <div class="flex-between account-hub-card-head">
        <div>
          <div class="account-hub-card-title">${escapeHtml(title)}</div>
          <div class="muted account-hub-stat-note">${escapeHtml(description)}</div>
        </div>
        <div class="trader-meta cabinet-header-meta">
          <button class="btn btn-primary" type="button" data-account-pick-media="${escapeHtml(kind)}">Выбрать файл</button>
          <button class="btn" type="button" data-account-upload-media="${escapeHtml(kind)}">Загрузить</button>
          <button class="btn btn-danger" type="button" data-account-delete-media="${escapeHtml(kind)}">Очистить</button>
        </div>
      </div>
      <div class="profile-grid account-media-slot-grid">
        <div class="account-media-preview ${effectivePreview ? "account-media-preview-filled" : ""}" data-account-media-preview="${escapeHtml(kind)}">
          ${
            effectivePreview
              ? `<img src="${escapeHtml(effectivePreview)}" alt="${escapeHtml(title)}" class="account-media-preview-image">`
              : `<div class="muted account-media-preview-empty">PNG / JPG / WEBP / GIF<br>до ${kind === "showcase" ? "8" : "4"} МБ</div>`
          }
        </div>
        <div class="filter-group">
          <label>URL fallback</label>
          <input id="${kind === "avatar" ? "accountAvatarUrlInput" : "accountBannerUrlInput"}" type="text" value="${escapeHtml(previewUrl || "")}" placeholder="https://...">
          <div class="muted account-media-slot-note">Можно оставить ссылку вручную, но основной путь теперь через загрузку файла.</div>
        </div>
      </div>
      <input id="account${kind.charAt(0).toUpperCase() + kind.slice(1)}FileInput" type="file" accept="image/*" hidden>
    </div>
  `;
}

function renderShowcaseGallery() {
  const items = getProfileMedia().showcase;
  return `
    <div class="gallery-hub">
      <header class="cab-actions">
        <h2 class="cab-title">Витрина</h2>
        <button class="btn btn-primary" type="button" data-account-pick-media="showcase">Добавить изображение</button>
      </header>
      <section class="gallery-draft cab-panel cab-fields cab-actions" hidden>
        <div data-account-media-preview="showcase"></div>
        <label>Подпись<input id="accountShowcaseCaptionInput" type="text" maxlength="160" placeholder="Например, первая встреча партии"></label>
        <button class="btn btn-primary" type="button" data-account-upload-media="showcase">Загрузить</button>
        <button class="btn" type="button" data-gallery-reset>Отменить</button>
      </section>
      <input id="accountShowcaseFileInput" type="file" accept="image/*" hidden>
      ${
        items.length
          ? `<div class="gallery-grid">
              ${items.map((entry) => `
                <article class="account-showcase-card">
                  <div class="account-showcase-thumb">
                    <img src="${escapeHtml(entry.url || "")}" alt="${escapeHtml(entry.caption || "Изображение витрины")}">
                  </div>
                  <div class="flex-between account-showcase-card-head">
                    <div>
                      <div class="account-showcase-card-title">${escapeHtml(entry.caption || "Без подписи")}</div>
                      <div class="muted account-showcase-card-note">${entry.is_primary ? "Обложка витрины" : "Изображение"}</div>
                    </div>

                  </div>
                  <div class="cab-actions gallery-actions">
                    ${entry.is_primary ? "" : `<button class="btn" type="button" data-account-set-primary-media="${escapeHtml(entry.id)}">Сделать обложкой</button>`}
                    <button class="btn btn-danger" type="button" data-account-delete-media="${escapeHtml(entry.id)}">Удалить</button>
                  </div>
                </article>
              `).join("")}
            </div>`
          : `<div class="muted">Добавьте иллюстрацию или снимок игры до 8 МБ. Первое изображение станет обложкой витрины.</div>`
      }
    </div>
  `;
}

function renderAccountHero() {
  const user = getCurrentUser();
  if (!user) {
    return `<div class="cabinet-block"><p>Профиль не загружен.</p></div>`;
  }

  const avatar = getProfileAvatarUrl();
  const banner = getProfileBannerUrl();
  const avatarMarkup = avatar
    ? `<img src="${escapeHtml(avatar)}" alt="${escapeHtml(user.nickname || "avatar")}" class="account-hub-avatar-media">`
    : `<div class="account-hub-avatar-fallback">${escapeHtml((user.nickname || user.email || "U").slice(0, 1).toUpperCase())}</div>`;
  const isGm = String(user.role || "").trim().toLowerCase() === "gm";
  const lssName = getCurrentLssCharacterName();
  const parties = getCurrentParties();
  const characters = getCurrentCharacters();
  const partiesCount = parties.length;
  const charactersCount = characters.length;
  const friendsCount = ACCOUNT_STATE.friends?.friends?.length || getCurrentShowcase().friends_count || 0;
  const showcaseCount = (getProfileMedia().showcase || []).length;
  const createdAt = user.created_at || user.createdAt || ACCOUNT_STATE.account?.created_at || "";

  return `
    <section class="cabinet-block account-hub-hero account-clean-hero account-clean-hero-with-banner account-reference-hero account-reference-hero-round112 ${banner ? "has-profile-banner" : ""}">
      <div class="account-hub-banner-layer" aria-hidden="true">
        ${banner ? `<img src="${escapeHtml(banner)}" alt="">` : ""}
      </div>
      <div class="account-reference-identity">
        <div class="account-hub-avatar-wrap account-clean-avatar account-reference-avatar">${avatarMarkup}</div>
        <div class="account-clean-main account-reference-main">
          <div class="account-hub-title account-clean-title">${escapeHtml(user.display_name || user.nickname || user.email || "Игрок")}</div>
          <div class="muted account-hub-subtitle account-clean-subtitle">
            @${escapeHtml(user.nickname || user.username || "player")}
          </div>
          <div class="account-clean-status-line account-reference-status-line">
            <span class="meta-item">Роль: ${escapeHtml(roleBadgeLabel(user))}</span>
            ${renderOnlineBadge(user)}
            ${createdAt ? `<span class="meta-item">🗓️ Создан: ${escapeHtml(formatDateTime(createdAt))}</span>` : ""}
            ${lssName ? `<span class="meta-item">Персонаж: ${escapeHtml(lssName)}</span>` : ``}
          </div>
          ${user.short_status ? `<div class="account-reference-short-status">${escapeHtml(user.short_status)}</div>` : ""}
        </div>
        <div class="account-profile-tools cab-actions">
          <button class="btn ${isGm ? "btn-danger" : "btn-primary"}" type="button" id="accountToggleGmModeBtn">
            ${isGm ? "Режим игрока" : "Режим мастера"}
          </button>
          <button class="btn btn-primary" type="button" data-account-section-open="masterroom">Открыть Master Room</button>
          <button class="btn btn-danger account-hub-logout-btn" type="button" data-account-logout="1">Выйти</button>
        </div>
      </div>

      <div class="profile-overview">
        <button type="button" data-account-section="parties">
          <strong>Мои партии · ${partiesCount}</strong>
          <span>${escapeHtml(parties.slice(0, 3).map(entry => entry.title || "Стол").join(" · ") || "Нет партий")}</span>
        </button>
        <button type="button" data-account-section="characters">
          <strong>Персонажи · ${charactersCount}</strong>
          <span>${escapeHtml(characters.slice(0, 3).map(entry => getCharacterNameState(entry).resolved).join(" · ") || "Нет персонажей")}</span>
        </button>
        <button type="button" data-account-section="friends"><strong>Друзья</strong><span>${escapeHtml(String(friendsCount))}</span></button>
        <button type="button" data-account-section="showcase"><strong>Витрина</strong><span>${escapeHtml(String(showcaseCount))}</span></button>
      </div>
      ${user.bio ? `<details class="profile-bio" ${user.bio.length < 240 ? "open" : ""}>
        <summary>О себе</summary><p>${escapeHtml(user.bio)}</p>
      </details>` : ""}
    </section>
  `;
}

function renderSectionNav() {
  const links = ACCOUNT_SECTIONS.map(({ key, label }) => {
    const current = ACCOUNT_STATE.section === key;
    return `<button type="button" class="account-section-link" data-account-section="${key}"
      aria-current="${current ? "page" : "false"}">${label}</button>`;
  }).join("");
  return `
    <nav class="account-sections" aria-label="Мой аккаунт">
      <div class="account-section-links">${links}</div>
      <label class="account-section-picker cab-fields">Раздел аккаунта
        <select id="accountSectionPicker">
          ${ACCOUNT_SECTIONS.map(({ key, label }) => `<option value="${key}" ${key === ACCOUNT_STATE.section ? "selected" : ""}>${label}</option>`).join("")}
        </select>
      </label>
    </nav>`;
}

function renderProfileMediaCompact(kind, title, previewUrl, recommendedSize) {

  const fileInputId = `account${kind.charAt(0).toUpperCase() + kind.slice(1)}FileInput`;
  const urlInputId = kind === "avatar" ? "accountAvatarUrlInput" : "accountBannerUrlInput";
  return `
    <div class="account-profile-media-compact account-profile-media-${escapeHtml(kind)} ${previewUrl ? "has-preview" : ""}">
      <div class="account-profile-media-preview" data-account-media-preview="${escapeHtml(kind)}">
        ${previewUrl
          ? `<img src="${escapeHtml(previewUrl)}" alt="${escapeHtml(title)}">`
          : `<span aria-hidden="true">◇</span>`}
      </div>
      <div class="account-profile-media-copy">
        <strong>${escapeHtml(title)}</strong>
        <small>${escapeHtml(recommendedSize)} · до 4 МБ</small>
        <span role="status" data-media-status></span>
        <div class="account-profile-media-actions cab-actions">
          <button class="btn" type="button" data-account-pick-media="${escapeHtml(kind)}">Выбрать файл</button>
          <button class="btn btn-primary" type="button" disabled data-account-upload-media="${escapeHtml(kind)}">Загрузить</button>
          <button class="btn btn-danger" type="button" data-account-delete-media="${escapeHtml(kind)}" ${previewUrl ? "" : "hidden"}>Удалить</button>
        </div>
        <details class="profile-url"><summary>Указать ссылку</summary><input aria-label="Ссылка на изображение" id="${urlInputId}" class="account-profile-media-url" type="text" value="${escapeHtml(previewUrl || "")}" placeholder="https://…"></details>
      </div>
      <input id="${fileInputId}" type="file" accept="image/*" hidden>
    </div>
  `;
}

function renderProfileSection() {
  const user = getCurrentUser();
  if (!user) return `<div class="cabinet-block"><p>Профиль недоступен.</p></div>`;
  const showcase = getCurrentShowcase();
  const activeCharacter = showcase.active_character;
  const activeParty = showcase.active_party;
  const media = getProfileMedia();
  const avatar = getProfileAvatarUrl();
  const banner = getProfileBannerUrl();
  const previewBanner = banner || "/static/images/background.jpg";
  const displayName = user.display_name || user.nickname || user.email || "Игрок";
  const nickname = user.nickname || user.username || "player";
  const previewRole = String(user.role || "player").trim().toLowerCase() === "gm" ? "ГМ" : "Игрок";

  return `
    <div class="account-profile-reference-grid account-profile-reference-grid-round112">
      <details class="cabinet-block account-clean-details account-reference-drawer account-profile-info-card account-profile-edit-drawer">
        <summary>
          <span class="account-profile-section-title">Редактировать профиль</span>
        </summary>
        <div class="account-profile-edit-layout">
          <div class="account-profile-form-grid">
            <label class="account-profile-field account-profile-field-with-icon">
              <span>Имя пользователя</span>
              <div class="account-profile-input-wrap">
                <i aria-hidden="true">👤</i>
                <input id="accountNicknameInput" type="text" value="${escapeHtml(user.nickname || "")}" placeholder="Никнейм">
              </div>
            </label>
            <label class="account-profile-field account-profile-field-with-icon">
              <span>Отображаемое имя</span>
              <div class="account-profile-input-wrap">
                <i aria-hidden="true">T</i>
                <input id="accountDisplayNameInput" type="text" value="${escapeHtml(user.display_name || "")}" placeholder="Введите отображаемое имя">
              </div>
            </label>
            <label class="account-profile-field account-profile-field-full account-profile-field-with-icon">
              <span>Короткий статус</span>
              <div class="account-profile-input-wrap">
                <i aria-hidden="true">🪶</i>
                <input id="accountShortStatusInput" type="text" value="${escapeHtml(user.short_status || "")}" placeholder="Во что играю, кого ищу, чем занят">
              </div>
            </label>
            <label class="account-profile-field account-profile-field-full account-profile-field-with-icon">
              <span>О себе</span>
              <div class="account-profile-input-wrap account-profile-textarea-wrap">
                <i aria-hidden="true">📖</i>
                <textarea id="accountBioInput" rows="4" placeholder="Расскажите о себе, интересах, стиле игры...">${escapeHtml(user.bio || "")}</textarea>
              </div>
            </label>
            <div class="account-profile-save-row cab-actions">
              <button class="btn btn-primary" type="button" id="accountSaveProfileBtn">Сохранить профиль</button>
              <span class="muted">Сохраняет текст и ссылки. Файлы загружаются отдельно.</span>
            </div>
          </div>

          <details class="account-clean-details account-reference-drawer account-profile-media-drawer">
            <summary>
              <span class="account-profile-section-title">Аватар и обложка</span>
            </summary>
            <div class="account-profile-media-column">
              ${renderProfileMediaCompact("avatar", "Аватар", media.avatar?.url || user.avatar_url || "", media.avatar?.description || "512 × 512")}
              ${renderProfileMediaCompact("banner", "Обложка", media.banner?.url || user.banner_url || "", media.banner?.description || "1920 × 640")}
            </div>
          </details>
        </div>
      <section class="cabinet-block account-profile-preview-card account-profile-preview-card-round112 ${banner ? "has-profile-banner" : "has-default-profile-art"}">
        <div class="account-profile-preview-bg" aria-hidden="true">
          <img src="${escapeHtml(previewBanner)}" alt="">
        </div>
        <div class="account-profile-preview-content">
          <div class="account-profile-preview-kicker">Как выглядит сохранённый профиль</div>
          <div class="account-profile-preview-row">
            <div class="account-profile-preview-avatar">
              ${avatar ? `<img src="${escapeHtml(avatar)}" alt="${escapeHtml(displayName)}">` : `<span>✦</span>`}
            </div>
            <div class="account-profile-preview-copy">
              <h4>${escapeHtml(displayName)}</h4>
              <div class="muted">Роль: ${escapeHtml(previewRole)} • @${escapeHtml(nickname)}</div>
              <div class="muted">Раздел: LSS • ${escapeHtml(user.email || "email не указан")}</div>
            </div>
            <span class="account-profile-preview-crown" aria-hidden="true">👑</span>
          </div>

          <div class="account-profile-preview-strip">
            <div><span>Персонаж</span><strong>${escapeHtml(activeCharacter?.name || getCurrentLssCharacterName() || "Не выбран")}</strong></div>
            <div><span>Партия</span><strong>${escapeHtml(activeParty?.title || "Не выбрана")}</strong></div>
            <div><span>Витрина</span><strong>${escapeHtml(String((media.showcase || []).length))}</strong></div>
          </div>
        </div>
      </section>
      </details>
    </div>
  `;
}

function lssCharacterMeta(user, activeCharacter) {
  return activeCharacter?.class_name || user.short_status || "Игровой профиль и social hub";
}

function renderFriendsSearch() {
  const results = Array.isArray(ACCOUNT_STATE.searchResults) ? ACCOUNT_STATE.searchResults : [];
  return `
    <section class="friends-search">
      <div class="friends-query cab-fields cab-actions">
        <input aria-label="Поиск игрока" id="accountFriendsSearchInput" type="search" value="${escapeHtml(ACCOUNT_STATE.searchQuery || "")}" placeholder="Ник, имя или почта">
        <button class="btn btn-primary" type="button" id="accountFriendsSearchBtn">Найти</button>
      </div>

      <div class="account-social-search-results account-social-search-results-discord">
        ${results.length
          ? results.map((user) => `
              <div class="account-social-result-row">
                ${renderAccountChatAvatar(user, "account-chat-avatar account-chat-avatar-small")}
                <div class="account-social-person-copy">
                  <strong>${escapeHtml(user.display_name || user.nickname || user.email || "Игрок")}</strong>
                  <span>@${escapeHtml(user.nickname || user.username || "")}${user.short_status ? ` • ${escapeHtml(user.short_status)}` : ""}</span>
                  ${renderOnlineBadge(user)}
                </div>
                <div class="account-social-actions account-social-actions-inline account-social-result-actions">
                  <button class="btn" type="button" data-account-view-profile="${escapeHtml(String(user.id || ""))}">Профиль</button>
                  ${renderFriendActionButton(user)}
                </div>
              </div>
            `).join("")
          : ACCOUNT_STATE.searchQuery ? '<div class="account-social-empty">Игроки не найдены</div>' : ""}
      </div>
    </section>
  `;
}

function renderFriendsList() {
  const state = ACCOUNT_STATE.friends;
  const friends = Array.isArray(state.friends) ? state.friends : [];
  const incoming = Array.isArray(state.incoming_requests) ? state.incoming_requests : [];
  const outgoing = Array.isArray(state.outgoing_requests) ? state.outgoing_requests : [];

  const users = friends.map(entry => entry.friend || entry.user || entry);
  const online = users.filter(user => user.is_online);
  const visible = ACCOUNT_STATE.onlineOnly ? online : users;
  return `
    <div class="friends-page">
      <section class="friends-directory cab-panel">
        <h2 class="cab-title">Друзья</h2>
        ${renderFriendsSearch()}
        <div class="friends-switch cab-actions">
          <button type="button" class="btn" aria-pressed="${!ACCOUNT_STATE.onlineOnly}" data-friend-filter="all">Все · ${users.length}</button>
          <button type="button" class="btn" aria-pressed="${Boolean(ACCOUNT_STATE.onlineOnly)}" data-friend-filter="online">В сети · ${online.length}</button>
          <button type="button" class="btn" data-friend-requests>Заявки · ${incoming.length + outgoing.length}</button>
        </div>
        <div class="friends-list">
              ${visible.length
                ? visible.map(friend => {
                    const isSelected = String(ACCOUNT_STATE.selectedSocialProfileId || "") === String(friend.id || "");
                    return `
                      <div class="friend-line cab-actions ${isSelected ? "is-selected" : ""}">
                        ${renderAccountChatAvatar(friend)}
                        <div class="account-social-person-copy">
                          <button class="friend-name" title="Открыть профиль" type="button" data-account-view-profile="${escapeHtml(String(friend.id || ""))}"><strong>${escapeHtml(friend.display_name || friend.nickname || "Игрок")}</strong></button>
                          <span>@${escapeHtml(friend.nickname || "")}</span>
                          ${renderOnlineBadge(friend)}
                          ${friend.short_status ? `<small>${escapeHtml(friend.short_status)}</small>` : ""}
                        </div>

                          <button class="btn" type="button" data-account-open-chat="${escapeHtml(String(friend.id || ""))}">Чат</button>
                        <details class="friend-more"><summary>Ещё</summary>
                          <button class="btn" type="button" data-account-open-trade="${escapeHtml(String(friend.id || ""))}">Обмен</button>
                          <button class="btn btn-danger" type="button" data-account-remove-friend="${escapeHtml(String(friend.id || ""))}">Удалить из друзей</button>
                        </details>
                      </div>
                    `;
                  }).join("")
                : `<p class="muted">${users.length ? "Сейчас никто из друзей не в сети." : "Найдите игрока по имени, чтобы добавить его в друзья."}</p>`}
        </div>
      </section>
      <aside class="friends-side">
        ${ACCOUNT_STATE.selectedSocialProfileId && getSocialUserById(ACCOUNT_STATE.selectedSocialProfileId) ? `<div class="friend-focus" tabindex="-1">${renderSocialProfilePanel()}</div>` : ""}
        <div class="friends-requests" tabindex="-1">
            <section class="cab-panel cab-actions">
              <div class="account-social-panel-head">
                <div>
                  <h4 class="account-social-title">Входящие заявки</h4>
                </div>
                <span class="meta-item">${escapeHtml(String(incoming.length))}</span>
              </div>
              <div class="account-social-list">
                ${incoming.length
                  ? incoming.map((entry) => {
                      const user = entry.user || {};
                      return `
                        <div class="friend-request">
                          ${renderAccountChatAvatar(user, "account-chat-avatar account-chat-avatar-small")}
                          <div class="account-social-person-copy">
                            <strong>${escapeHtml(user.display_name || user.nickname || "Игрок")}</strong>
                            <span>${escapeHtml(entry.message || "Без сообщения")}</span>
                            ${renderOnlineBadge(user)}
                          </div>
                          <div class="account-social-actions account-social-actions-inline">
                            <button class="btn" type="button" data-account-view-profile="${escapeHtml(String(user.id || ""))}">Профиль</button>
                            <button class="btn btn-primary" type="button" data-account-accept-request="${escapeHtml(String(entry.id))}">Принять</button>
                            <button class="btn btn-danger" type="button" data-account-reject-request="${escapeHtml(String(entry.id))}">Отклонить</button>
                          </div>
                        </div>
                      `;
                    }).join("")
                  : `<div class="account-social-empty">Входящих заявок нет.</div>`}
              </div>
            </section>

            <section class="cab-panel cab-actions">
              <div class="account-social-panel-head">
                <div>
                  <h4 class="account-social-title">Исходящие заявки</h4>
                </div>
                <span class="meta-item">${escapeHtml(String(outgoing.length))}</span>
              </div>
              <div class="account-social-list">
                ${outgoing.length
                  ? outgoing.map((entry) => {
                      const user = entry.user || entry.target_user || {};
                      return `
                        <div class="friend-request">
                          ${renderAccountChatAvatar(user, "account-chat-avatar account-chat-avatar-small")}
                          <div class="account-social-person-copy">
                            <strong>${escapeHtml(user.display_name || user.nickname || "Игрок")}</strong>
                            <span>${escapeHtml(entry.message || "Ожидает ответа")}</span>
                            ${renderOnlineBadge(user)}
                          </div>
                          <div class="account-social-actions account-social-actions-inline">
                            <button class="btn" type="button" data-account-view-profile="${escapeHtml(String(user.id || ""))}">Профиль</button>
                            <button class="btn btn-danger" type="button" data-account-cancel-request="${escapeHtml(String(entry.id))}">Отменить</button>
                          </div>
                        </div>
                      `;
                    }).join("")
                  : `<div class="account-social-empty">Исходящих заявок нет.</div>`}
              </div>
            </section>
          </div>
        </aside>
    </div>
  `;
}

function renderTradeSection() {
  const friends = (ACCOUNT_STATE.friends?.friends || []).map(entry => entry.friend || entry.user || entry);
  const items = ACCOUNT_STATE.tradeInventory || [];
  const balance = formatMoneyCp(getCurrentUser()?.money_cp_total || 0);
  return `<section class="account-exchange">
    <header><h2 class="cab-title">Обмен</h2><span>Баланс · ${escapeHtml(balance)}</span></header>
    ${friends.length ? `
    <div class="exchange-layout">
      <section class="cab-panel cab-fields">
        <h3>Передача другу</h3>
        <label>Получатель
          <select id="accountTradeRecipient">
            <option value="">Выберите друга</option>
            ${friends.map(friend => `<option value="${Number(friend.id)}" ${Number(friend.id) === Number(ACCOUNT_STATE.tradeRecipientId) ? "selected" : ""}>${escapeHtml(friend.display_name || friend.nickname || "Игрок")}${friend.nickname ? " · @" + escapeHtml(friend.nickname) : ""}</option>`).join("")}
          </select>
        </label>
        <label>Предмет из инвентаря
          <select id="accountTradeItemSelect">
            <option value="">Без предмета</option>
            ${items.map(item => `<option value="${escapeHtml(String(item.item_id || item.id || ""))}" data-count="${Number(item.quantity || 1)}" data-title="${escapeHtml(item.name || "Предмет")}">${escapeHtml(item.name || "Предмет")} ×${Number(item.quantity || 1)}</option>`).join("")}
          </select>
        </label>
        <div class="exchange-amounts">
          <label>Количество<input id="accountTradeQuantityInput" type="number" min="1" step="1" value="1" inputmode="numeric" disabled></label>
          <label>Медные монеты<input id="accountTradeGoldInput" type="number" min="0" max="10000000" step="1" placeholder="0" inputmode="numeric"></label>
        </div>
      </section>
      <section class="cab-panel cab-actions">
        <h3>К передаче</h3>
        <output id="exchangeReview" aria-live="polite"></output>
        <p>Предметы и монеты передаются без встречного предложения.</p>
        <button class="btn btn-primary" type="button" id="accountSendTradeBtn" disabled>Передать</button>
        <button class="btn" type="button" id="tradePeerChat" disabled>Открыть чат</button>
      </section>
    </div>` : `<div class="cab-panel cab-actions"><p>Для передачи нужен друг.</p><button class="btn" type="button" data-account-section="friends">К друзьям</button></div>`}
  </section>`;
}

function bindExchange() {
  const recipient = getEl("accountTradeRecipient");
  if (!recipient) return;
  const item = getEl("accountTradeItemSelect");
  const count = getEl("accountTradeQuantityInput");
  const coins = getEl("accountTradeGoldInput");
  const chat = getEl("tradePeerChat");
  const update = () => {
    const option = item.selectedOptions[0];
    count.disabled = !item.value;
    count.max = option.dataset.count || "";
    const valid = coins.validity.valid && (!item.value || (count.value && count.validity.valid));
    const summary = [recipient.value ? recipient.selectedOptions[0].textContent : "Получатель не выбран"];
    if (item.value) summary.push(option.dataset.title + " × " + count.value);
    if (+coins.value > 0) summary.push(formatMoneyCp(+coins.value));
    if (!valid) summary.push("Проверьте сумму и количество.");
    else if (summary.length === 1) summary.push("Выберите предмет или укажите сумму.");
    getEl("exchangeReview").textContent = summary.join("\n");
    chat.disabled = !recipient.value;
    getEl("accountSendTradeBtn").disabled = !recipient.value || !valid || (!item.value && !+coins.value);
  };
  recipient.onchange = () => { ACCOUNT_STATE.tradeRecipientId = recipient.value; update(); };
  item.onchange = () => { count.value = "1"; update(); };
  count.oninput = coins.oninput = update;
  chat.onclick = () => openConversationByFriendId(recipient.value).catch(() => showToast("Не удалось открыть чат"));
  update();
}

const partyRoles = { gm: "Мастер", player: "Игрок", spectator: "Наблюдатель" };
const partyStatuses = { active: "Активен", archived: "В архиве", paused: "На паузе", closed: "Закрыт", inactive: "Неактивен", draft: "Черновик" };
const partyLabel = (map, key) => escapeHtml(Object.hasOwn(map, key) ? map[key] : key || "—");

function renderPartiesSection() {
  const parties = getCurrentParties();
  const activeId = getCurrentUser()?.active_party_id;
  const initial = Math.max(0, parties.findIndex(entry => activeId && entry.table_id === activeId));
  const title = entry => escapeHtml(entry.title || "Стол");
  return `
    <div class="party-hub">
      <header class="cab-actions">
        <h2 class="cab-title">Столы и партии</h2>
        <button type="button" class="btn" data-account-section-open="masterroom">Мастер Рум</button>
      </header>
      ${parties.length ? `
        <div class="party-browser">
          <div class="party-picker" role="group" aria-label="Мои партии">
            ${parties.map((entry, i) => `
              <button type="button" data-party-index="${i}" aria-pressed="${initial === i}">
                <strong>${title(entry)}</strong>
                <span>${partyLabel(partyRoles,entry.role_in_table)} · ${partyLabel(partyStatuses,entry.status)}</span>
              </button>`).join("")}
          </div>
          <div class="party-details" aria-live="polite">
            ${parties.map((entry,i) => {
              const character = getCurrentCharacters().find(c => entry.selected_character_id && c.id === entry.selected_character_id);
              const name = entry.selected_character_name || (character && getCharacterNameState(character).resolved);
              return `
              <article class="cab-panel" ${i === initial ? "" : "hidden"}>
                <h3>${title(entry)}</h3>
                ${activeId && activeId === entry.table_id ? '<span class="party-current">Основная партия профиля</span>' : ""}
                <dl>
                  <div><dt>Ваша роль</dt><dd>${partyLabel(partyRoles,entry.role_in_table)}</dd></div>
                  <div><dt>Состояние стола</dt><dd>${partyLabel(partyStatuses,entry.status)}</dd></div>
                  <div><dt>Персонаж</dt><dd>${escapeHtml(name || "Не выбран")}</dd></div>
                </dl>
                ${entry.token ? `<details><summary>Код приглашения</summary><code>${escapeHtml(entry.token)}</code></details>` : ""}
                <div class="cab-actions">
                  <button type="button" class="btn btn-primary" data-open-party="${i}">Открыть стол</button>
                  <button type="button" class="btn" data-account-section="settings">Настройки аккаунта</button>
                </div>
              </article>`;
            }).join("")}
          </div>
        </div>` : `<div class="cab-panel"><h3>У вас пока нет партий</h3><p>Откройте Мастер Рум, чтобы создать стол или присоединиться по коду.</p></div>`}
    </div>`;
}

function bindPartyBrowser(root) {
  const picker = root.querySelector(".party-picker");
  if (!picker) return;
  const panels = root.querySelectorAll(".party-details article");
  picker.querySelectorAll("[data-party-index]").forEach(button => {
    button.onclick = () => {
      picker.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
      button.setAttribute("aria-pressed", "true");
      panels.forEach((panel, i) => { panel.hidden = i !== Number(button.dataset.partyIndex); });
      button.scrollIntoView({block:"nearest", inline:"nearest"});
    };
  });
  root.querySelectorAll("[data-open-party]").forEach(button => {
    button.onclick = async () => {
      const entry = getCurrentParties()[Number(button.dataset.openParty)];
      if (!entry?.table_id || !window.cabinetModule?.switchCabinetTab) {
        return showToast("Не удалось открыть стол");
      }
      button.disabled = true;
      try {
        await window.cabinetModule.switchCabinetTab("masterroom", { sharedTableId: entry.table_id });
      } catch {
        showToast("Не удалось открыть стол");
      } finally {
        button.disabled = false;
      }
    };
  });
}

// Список героев аккаунта и действия с листом; сам конструктор и компиляция находятся в longstoryshort.js.
function renderCharactersSection() {
  const characters = getCurrentCharacters();
  const activeId = Number(getCurrentUser()?.active_character_id);
  const lssName = getCurrentLssCharacterName();
  const parties = getCurrentParties().filter(party => party.table_id);
  return `
    <section class="party-hub account-roster">
      <header class="cab-actions">
        <h2 class="cab-title">Мои персонажи</h2>
        <button type="button" class="btn" data-account-section-open="lss">
          ${lssName ? `Открыть ЛСС · ${escapeHtml(lssName)}` : "Редактор персонажа"}
        </button>
      </header>
      ${characters.length ? `
        <div class="roster-filters cab-fields">
          <input type="search" aria-label="Поиск персонажа" placeholder="Имя, раса или класс" data-roster-search>
          <select aria-label="Фильтр по партии" data-roster-party>
            <option value="">Все партии</option>
            ${parties.map(entry => `<option value="${escapeHtml(String(entry.table_id))}">${escapeHtml(entry.title || "Стол")}</option>`).join("")}
            <option value="solo">Без партии</option>
          </select>
        </div>
        <div class="roster-grid">
          ${characters.map(character => {
            const id = Number(character.id);
            const active = id === activeId;
            const name = getCharacterNameState(character);
            const groups = parties.filter(entry => entry.selected_character_id && Number(entry.selected_character_id) === id);
            const initials = name.resolved.trim().split(/\s+/).slice(0,2).map(word => Array.from(word)[0]).join("").toUpperCase();
            return `
              <article class="roster-card ${active ? "is-current" : ""}"
                  data-roster-groups="${groups.map(group => Number(group.table_id)).join(" ") || "solo"}"
                  data-roster-name="${escapeHtml([name.resolved, name.lssName, character.race, character.class_name].join(" ").toLowerCase())}">
                <div class="roster-crest" aria-hidden="true">${escapeHtml(initials)}</div>
                <span class="roster-level">Ур. ${escapeHtml(String(character.level || 1))}</span>
                <h3>${escapeHtml(name.resolved)}</h3>
                <p>${escapeHtml([character.race,character.class_name].filter(Boolean).join(" · ") || "Класс и раса не указаны")}</p>
                <div class="roster-membership">${escapeHtml(groups.map(group => group.title || "Стол").join(" · ") || "Без партии")}</div>
                <details>
                  <summary>Сведения о персонаже</summary>
                  <div>Источник имени · ${escapeHtml(name.sourceLabel)}</div>
                  ${name.lssName ? `<div>Имя в ЛСС · ${escapeHtml(name.lssName)}</div>` : ""}
                  ${character.alignment ? `<div>Мировоззрение · ${escapeHtml(character.alignment)}</div>` : ""}
                </details>
                <label class="roster-choice">
                  <input type="radio" name="accountActiveCharacter" value="${id}" ${active ? "checked" : ""} aria-label="Выбрать персонажа ${escapeHtml(name.resolved)}">
                  ${active ? "Активный в профиле" : "Выбрать"}
                </label>
              </article>`;
          }).join("")}
        </div>
        <p data-roster-empty role="status" hidden>По этим условиям персонажей нет.</p>
        <div class="roster-save cab-actions" hidden>
          <span role="status"></span>
          <button type="button" class="btn btn-primary" id="accountSaveActiveCharacterBtn">Сохранить выбор</button>
        </div>` : '<p class="cab-panel">В аккаунте пока нет персонажей.</p>'}
    </section>`;
}

function bindCharacterRoster(root) {
  const grid = root.querySelector(".roster-grid");
  if (!grid) return;
  const search = root.querySelector("[data-roster-search]");
  const party = root.querySelector("[data-roster-party]");
  const filter = () => {
    const term = search.value.toLowerCase().trim();
    let count = 0;
    for (const card of grid.querySelectorAll(".roster-card")) {
      card.hidden = !card.dataset.rosterName.includes(term) ||
        Boolean(party.value && !card.dataset.rosterGroups.split(" ").includes(party.value));
      if (!card.hidden) count++;
    }
    root.querySelector("[data-roster-empty]").hidden = count > 0;
    const pending = root.querySelector(".roster-save:not([hidden])");
    if (pending && pending.closest(".roster-card")?.hidden) root.querySelector(".account-roster").append(pending);
  };
  search.oninput = party.onchange = filter;
  grid.onchange = event => {
    const card = event.target.closest(".roster-card");
    if (!card) return;
    const save = root.querySelector(".roster-save");
    save.hidden = card.classList.contains("is-current");
    save.querySelector("span").textContent = "Выбран персонаж · " + card.querySelector("h3").textContent;
    card.append(save);
    if (!save.hidden) save.scrollIntoView({block:"nearest"});
  };
}

function renderShowcaseSection() {
  const showcase = getCurrentShowcase();
  return `
    ${renderShowcaseGallery()}
    <details class="cab-panel gallery-summary">
    <summary>Профиль и избранные предметы</summary>
    <div class="profile-grid" style="grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:12px;">
      <div class="cabinet-block">
        <h4 style="margin:0 0 8px;">О себе</h4>
        <div>${escapeHtml(showcase.about_me || "Пока пусто.")}</div>
      </div>
      <div class="cabinet-block">
        <h4 style="margin:0 0 8px;">Активный персонаж</h4>
        ${showcase.active_character
          ? `<div style="font-weight:800;">${escapeHtml(showcase.active_character.name || "Персонаж")}</div><div class="muted">${escapeHtml(showcase.active_character.class_name || "")} · Ур. ${escapeHtml(String(showcase.active_character.level || 1))}</div>`
          : `<div class="muted">Не выбран.</div>`}
      </div>
      <div class="cabinet-block">
        <h4 style="margin:0 0 8px;">Текущая партия</h4>
        ${showcase.active_party
          ? `<div style="font-weight:800;">${escapeHtml(showcase.active_party.title || "Стол")}</div><div class="muted">${partyLabel(partyRoles, showcase.active_party.role_in_table)} • ${partyLabel(partyStatuses, showcase.active_party.status)}</div>`
          : `<div class="muted">Не выбрана.</div>`}
      </div>
      <div class="cabinet-block">
        <h4 style="margin:0 0 8px;">Избранные предметы</h4>
        ${Array.isArray(showcase.featured_items) && showcase.featured_items.length
          ? showcase.featured_items.map((item) => `<div style="padding:6px 0;">${escapeHtml(item.name || "Предмет")} ×${escapeHtml(String(item.quantity || 1))}</div>`).join("")
          : `<div class="muted">Пока пусто.</div>`}
      </div>
    </div>
    </details>
  `;
}

function renderAccountFormActions() {
  return `
    <div class="cab-actions account-form-actions">
      <button class="btn btn-primary" type="button" id="accountSaveSettingsBtn">Сохранить изменения</button>
      <button class="btn" type="reset">Отменить</button>
    </div>
  `;
}

function renderPrivacySection(user) {
  function toggle(id, label, checked) {
    return `<label class="account-settings-toggle-item">
      <span>${label}</span>
      <input id="${id}" type="checkbox" ${checked ? "checked" : ""}>
    </label>`;
  }
  return `<form class="account-form" id="accountPrivacyForm">
    <h2 class="cab-title">Приватность</h2>
    <div class="privacy-groups cab-fields">
      <section class="cab-panel">
        <h3>Профиль</h3>
        <div class="filter-group">
          <label for="accountPrivacyLevelInput">Видимость профиля</label>
          <select id="accountPrivacyLevelInput">
            <option value="public" ${user?.privacy_level === "public" ? "selected" : ""}>Все</option>
            <option value="friends" ${user?.privacy_level === "friends" ? "selected" : ""}>Только друзья</option>
            <option value="private" ${user?.privacy_level === "private" ? "selected" : ""}>Приватный</option>
          </select>
        </div>
        ${toggle("accountAllowProfilePublicInput", "Публичный просмотр профиля", user?.allow_profile_view_public)}
        ${toggle("accountShowGmBadgeInput", "Показывать значок мастера", user?.show_gm_badge)}
        <p role="status" id="privacyConflict" hidden>Видимость и публичный просмотр заданы по-разному. Проверьте оба значения перед сохранением.</p>
      </section>
      <section class="cab-panel">
        <h3>Общение</h3>
        <div class="filter-group">
          <label for="accountAllowMessagesInput">Кто может писать мне</label>
          <select id="accountAllowMessagesInput">
            <option value="everyone" ${user?.allow_direct_messages === "everyone" ? "selected" : ""}>Все</option>
            <option value="friends" ${user?.allow_direct_messages !== "everyone" && user?.allow_direct_messages !== "nobody" ? "selected" : ""}>Только друзья</option>
            <option value="nobody" ${user?.allow_direct_messages === "nobody" ? "selected" : ""}>Никто</option>
          </select>
        </div>
        ${toggle("accountAllowFriendRequestsInput", "Разрешить заявки в друзья", user?.allow_friend_requests)}
        ${toggle("accountAllowPartyInvitesInput", "Разрешить приглашения в партию", user?.allow_party_invites)}
      </section>
    </div>
    ${renderAccountFormActions()}
  </form>`;
}

function bindPrivacyForm() {
  const form = getEl("accountPrivacyForm");
  if (!form) return;
  const checkVisibility = () => {
    const publicLevel = getEl("accountPrivacyLevelInput").value === "public";
    getEl("privacyConflict").hidden = publicLevel === getEl("accountAllowProfilePublicInput").checked;
  };
  form.addEventListener("change", checkVisibility);
  form.addEventListener("reset", () => queueMicrotask(checkVisibility));
  checkVisibility();
}

function renderSettingsSection() {
  const user = getCurrentUser();
  if (ACCOUNT_STATE.section === "privacy") return renderPrivacySection(user);
  const parties = getCurrentParties();
  const zones = ["UTC", ...(Intl.supportedValuesOf?.("timeZone") || [])];
  return `
    <form class="account-form" id="accountSettingsForm">
      <h2 class="cab-title">Настройки аккаунта</h2>
      <div class="account-preferences cab-fields">
        <section class="cab-panel">
          <h3>Игра и партии</h3>
        <div class="filter-group">
          <label for="accountPreferredRoleInput">Предпочитаемая роль</label>
          <select id="accountPreferredRoleInput">
            <option value="player" ${user?.preferred_role === "player" ? "selected" : ""}>Игрок</option>
            <option value="gm" ${user?.preferred_role === "gm" ? "selected" : ""}>Мастер</option>
            <option value="both" ${user?.preferred_role === "both" ? "selected" : ""}>Игрок и мастер</option>
          </select>
        </div>
        <div class="filter-group">
          <label for="accountActivePartyInput">Активная партия</label>
          <select id="accountActivePartyInput" ${parties.length ? "" : "disabled"}>
            <option value="">${user?.active_party_id ? "Оставить текущую" : "Не выбрана"}</option>
            ${parties.map((entry) => `
              <option value="${escapeHtml(String(entry.table_id || ""))}" ${Number(user?.active_party_id || 0) === Number(entry.table_id) ? "selected" : ""}>${escapeHtml(entry.title || "Стол")}</option>
            `).join("")}
          </select>
        </div>
        <div class="filter-group">
          <label for="accountPreferredSystemsInput">Игровые системы через запятую</label>
          <input id="accountPreferredSystemsInput" type="text" value="${escapeHtml((user?.preferred_systems || []).join(", "))}" placeholder="D&D, BG3">
        </div>
        </section>
        <section class="cab-panel">
          <h3>Профиль и регион</h3>
        <div class="filter-group">
          <label for="accountProfileTagsInput">Теги профиля</label>
          <input id="accountProfileTagsInput" type="text" value="${escapeHtml((user?.profile_tags || []).join(", "))}" placeholder="Исследование, отыгрыш">
        </div>
        <div class="filter-group">
          <label for="accountLocaleInput">Язык и регион</label>
          <input id="accountLocaleInput" type="text" maxlength="32" placeholder="ru-RU" value="${escapeHtml(user?.locale || "ru-RU")}">
        </div>
        <div class="filter-group">
          <label for="accountTimezoneInput">Часовой пояс</label>
          <input id="accountTimezoneInput" type="text" maxlength="80" list="accountTimezones" placeholder="Europe/Minsk" value="${escapeHtml(user?.timezone || "UTC")}">
        </div>
          <datalist id="accountTimezones">${zones.map(zone => `<option value="${escapeHtml(zone)}"></option>`).join("")}</datalist>
          <small>Введите город латиницей.</small>
        </section>
      </div>
      ${renderAccountFormActions()}
    </form>
  `;
}

// Представление личной переписки, полученной от API аккаунта; не журнал общего боя.
function renderChatMessages(activePeer) {
  const currentUserId = Number(getCurrentUser()?.id || 0);
  return ACCOUNT_STATE.messages.length
            ? ACCOUNT_STATE.messages.map((message) => {
                const own = Number(message.sender_user_id) === currentUserId;
                return `
                  <div class="account-message-row ${own ? "account-message-row-own" : "account-message-row-peer"}">
                    ${own ? "" : renderAccountChatAvatar(activePeer || {}, "account-chat-avatar account-chat-avatar-small")}
                    <div class="account-message-bubble">
                      <div class="account-message-body">${escapeHtml(message.body || "")}</div>
                      <div class="account-message-meta">${escapeHtml(formatAccountChatTime(message.created_at))}</div>
                    </div>
                  </div>
                `;
              }).join("")
            : `
              <div class="account-chat-empty-thread">
                <strong>${activePeer ? "Диалог ещё пуст" : "Диалог не выбран"}</strong>
                <span>${activePeer ? "Напиши первым." : "Выбери друга слева, чтобы открыть личные сообщения."}</span>
              </div>
            `;
}

function refreshChatThread(chat) {
  const thread = chat.querySelector(".account-chat-thread");
  const bottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 24;
  const previous = thread.scrollTop;
  thread.innerHTML = renderChatMessages(getActiveChatPeer());
  thread.scrollTop = bottom ? thread.scrollHeight : previous;
}

function renderChatSection() {

  const activePeer = getActiveChatPeer();
  const chatEntries = getChatEntries();
  const activePeerName = activePeer?.display_name || activePeer?.nickname || "Выбери диалог";
  const activePeerStatus = activePeer ? getOnlineLabel(activePeer) : "";
  return `
    <div class="account-messenger-shell direct-chat ${!activePeer || ACCOUNT_STATE.chatListOpen ? "show-dialogs" : ""}">
      <aside class="cabinet-block account-messenger-list">
        <div class="account-messenger-list-head">
          <div>

            <h4 class="account-messenger-title">Личные чаты</h4>
          </div>
          <button class="btn account-chat-icon-btn" type="button" data-account-refresh-chat="1" title="Обновить" aria-label="Обновить">↻</button>
        </div>

        <input type="search" class="dialog-search" aria-label="Поиск по диалогам" placeholder="Поиск по диалогам">
        <p class="muted" data-dialog-empty hidden>Нет совпадений</p>
        <div class="account-messenger-list-scroll">
          ${chatEntries.length
            ? chatEntries.map((entry) => {
                const friend = entry?.friend || {};
                const latest = entry?.conversation?.latest_message || null;
                const isActive =
                  (entry.conversation && String(entry.conversation.id) === String(ACCOUNT_STATE.activeConversationId)) ||
                  Number(friend?.id || 0) === Number(ACCOUNT_STATE.activeFriendId || 0);
                const unreadCount = safeNumber(entry?.conversation?.unread_count, 0);
                const preview = latest?.body || friend?.short_status || "Открыть диалог";
                const stamp = entry?.conversation?.last_message_at || entry?.conversation?.updated_at || friend?.last_seen_at || "";
                const stampLabel = stamp ? formatAccountChatTime(stamp) : "";
                return `
                  <button
                    class="account-dialog-row ${isActive ? "account-dialog-row-active" : ""}"
                    type="button"
                    data-dialog-name="${escapeHtml([friend.display_name, friend.nickname].join(" "))}" data-account-open-friend="${escapeHtml(String(friend?.id || ""))}"
                  >
                    ${renderAccountChatAvatar(friend)}
                    <span class="account-dialog-main">
                      <span class="account-dialog-topline">
                        <strong>${escapeHtml(friend?.display_name || friend?.nickname || "Диалог")}</strong>
                        <small>${escapeHtml(stampLabel)}</small>
                      </span>
                      <span class="account-dialog-preview">${escapeHtml(preview)}</span>
                      <span class="account-dialog-status ${friend?.is_online ? "account-dialog-status-online" : "account-dialog-status-offline"}">${friend?.is_online ? "В сети" : "Не в сети"}</span>
                    </span>
                    ${unreadCount > 0 ? `<span class="account-dialog-unread">${escapeHtml(String(unreadCount))}</span>` : ""}
                  </button>
                `;
              }).join("")
            : `
              <div class="account-chat-empty-state">
                <strong>Диалогов пока нет</strong>
                <span>Выберите друга, чтобы начать переписку.</span>
                <button class="btn" type="button" data-account-section="friends">К друзьям</button>
              </div>
            `}
        </div>
      </aside>

      <section class="cabinet-block account-messenger-panel">
        <header class="account-chat-header cab-actions">
          <button type="button" class="btn chat-back" aria-label="К списку диалогов">‹ Чаты</button>
          <div class="account-chat-peer">
            ${renderAccountChatAvatar(activePeer || {}, "account-chat-avatar account-chat-avatar-large")}
            <div class="account-chat-peer-copy">
              <h4>${escapeHtml(activePeerName)}</h4>
              <span>${activePeer ? `@${escapeHtml(activePeer.nickname || "")} • ${escapeHtml(activePeerStatus)}` : "Слева выбери друга или существующий диалог"}</span>
            </div>
          </div>
          <div class="account-chat-header-actions">
            <button class="btn" type="button" data-account-section="friends">Друзья</button>
            <button class="btn" type="button" data-account-open-trade="${escapeHtml(String(activePeer?.id || ""))}" ${activePeer ? "" : "disabled"}>Обмен</button>
          </div>
        </header>

        <div class="account-chat-thread" aria-live="polite">
          ${renderChatMessages(activePeer)}
        </div>

        <footer class="account-chat-composer cab-actions">
          <textarea id="accountChatMessageInput" rows="1" aria-label="Сообщение" placeholder="Сообщение…" ${activePeer ? "" : "disabled"}></textarea>
          <button class="btn btn-primary account-chat-send-btn" type="button" id="accountSendMessageBtn" ${activePeer ? "" : "disabled"}>Отправить</button>
        </footer>

      </section>

    </div>
  `;
}

function renderCurrentSection() {
  if (ACCOUNT_STATE.section === "profile") return renderProfileSection();
  if (ACCOUNT_STATE.section === "friends") return renderFriendsList();
  if (ACCOUNT_STATE.section === "parties") return renderPartiesSection();
  if (ACCOUNT_STATE.section === "characters") return renderCharactersSection();
  if (ACCOUNT_STATE.section === "showcase") return renderShowcaseSection();
  if (ACCOUNT_STATE.section === "trade") return renderTradeSection();
  if (["settings", "privacy"].includes(ACCOUNT_STATE.section)) return renderSettingsSection();
  return renderChatSection();
}

function parseCsvInput(value) {
  return String(value || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

async function loadConversations() {
  const payload = await fetchDirectConversations();
  ACCOUNT_STATE.conversations = Array.isArray(payload?.conversations) ? payload.conversations : [];
  if (
    ACCOUNT_STATE.activeFriendId &&
    !ACCOUNT_STATE.activeConversationId
  ) {
    const matching = ACCOUNT_STATE.conversations.find((entry) => Number(entry?.friend?.id || 0) === Number(ACCOUNT_STATE.activeFriendId || 0));
    if (matching) {
      ACCOUNT_STATE.activeConversationId = String(matching.id);
    }
  }
  if (!ACCOUNT_STATE.activeFriendId && !ACCOUNT_STATE.activeConversationId && ACCOUNT_STATE.conversations.length) {
    ACCOUNT_STATE.activeConversationId = String(ACCOUNT_STATE.conversations[0].id);
    ACCOUNT_STATE.activeFriendId = String(ACCOUNT_STATE.conversations[0]?.friend?.id || "");
  }
}

async function loadMessages(conversationId, { silent = false } = {}) {
  if (!conversationId) {
    ACCOUNT_STATE.messages = [];
    return;
  }
  const payload = await fetchDirectMessages(conversationId);
  if (silent && String(ACCOUNT_STATE.activeConversationId) !== String(conversationId)) return;
  ACCOUNT_STATE.messages = Array.isArray(payload?.messages) ? payload.messages : [];
  ACCOUNT_STATE.activeConversationId = String(conversationId);
  ACCOUNT_STATE.activeFriendId = String(getConversationFriendUserId(ACCOUNT_STATE.conversations.find((entry) => String(entry.id) === String(conversationId)) || {}));
  if (!silent) {
    await markConversationRead(conversationId);
  }
}

async function loadTradeInventory() {
  try {
    const payload = await fetchPlayerInventory();
    ACCOUNT_STATE.tradeInventory = Array.isArray(payload?.items) ? payload.items : [];
    if (ACCOUNT_STATE.account?.user && payload && typeof payload === "object") {
      ACCOUNT_STATE.account.user = {
        ...ACCOUNT_STATE.account.user,
        money_cp_total: payload.money_cp_total,
        money_gold: payload.money_gold,
        money_silver: payload.money_silver,
        money_copper: payload.money_copper,
        money_label: payload.money_label,
      };
      syncAccountUser(ACCOUNT_STATE.account.user);
    }
  } catch (_) {
    ACCOUNT_STATE.tradeInventory = [];
  }
}

// Загрузка состояния аккаунта перед рендером личного кабинета.
export async function loadAccountModule() {
  if (!isAuthenticated()) {
    ACCOUNT_STATE.account = null;
    ACCOUNT_STATE.friends = {
      friends: [],
      incoming_requests: [],
      outgoing_requests: [],
    };
    ACCOUNT_STATE.conversations = [];
    ACCOUNT_STATE.messages = [];
    ACCOUNT_STATE.tradeInventory = [];
    ensureChatPolling();
    renderAccountModule();
    return;
  }

  const [accountResult, friendsResult] = await Promise.allSettled([
    fetchAccount(),
    fetchFriendsState(),
  ]);

  if (accountResult.status === "rejected") {
    if (isAuthError(accountResult.reason)) {
      ACCOUNT_STATE.account = null;
      ACCOUNT_STATE.friends = {
        friends: [],
        incoming_requests: [],
        outgoing_requests: [],
      };
      ACCOUNT_STATE.conversations = [];
      ACCOUNT_STATE.messages = [];
      ACCOUNT_STATE.tradeInventory = [];
      ensureChatPolling();
      renderAccountModule();
      return;
    }
    ACCOUNT_STATE.account = { user: getCurrentUser() || {} };
    ACCOUNT_STATE.source = "local";
  } else {
    ACCOUNT_STATE.account = accountResult.value || null;
    ACCOUNT_STATE.source = "api";
  }

  if (friendsResult.status === "rejected") {
    console.warn("Account friends unavailable:", friendsResult.reason);
  }

  syncAccountUser(ACCOUNT_STATE.account?.user || {});
  ACCOUNT_STATE.friends = friendsResult.status === "fulfilled" && friendsResult.value ? friendsResult.value : {
    friends: [],
    incoming_requests: [],
    outgoing_requests: [],
  };
  if (ACCOUNT_STATE.section === "chat") {
    await loadConversations();
    await loadTradeInventory();
    if (ACCOUNT_STATE.activeConversationId) {
      await loadMessages(ACCOUNT_STATE.activeConversationId);
    } else if (!ACCOUNT_STATE.activeFriendId && ACCOUNT_STATE.friends?.friends?.length) {
      ACCOUNT_STATE.activeFriendId = String(ACCOUNT_STATE.friends.friends[0]?.friend?.id || "");
    }
  } else if (ACCOUNT_STATE.section === "trade") {
    await loadTradeInventory();
  }
  ACCOUNT_STATE.loaded = true;
  ensureChatPolling();
  renderAccountModule();
}

export function renderAccountModule() {
  const root = getAccountRoot();
  if (!root) return;

  if (!ACCOUNT_STATE.account) {
    root.innerHTML = `
      <div class="cabinet-block">
        <h3 style="margin:0 0 8px 0;">Мой аккаунт</h3>
        <p>Этот раздел доступен после входа в аккаунт.</p>
        <div class="muted">Профиль, друзья, чат и обмен работают только для авторизованного игрока.</div>
      </div>
    `;
    return;
  }

  root.innerHTML = `
    <div class="account-hub-shell account-hub-shell-${escapeHtml(ACCOUNT_STATE.section)} account-clean-shell">
      ${renderSectionNav()}
      ${ACCOUNT_STATE.section === "profile" ? renderAccountHero() : ""}
      <div class="account-hub-section account-hub-section-${escapeHtml(ACCOUNT_STATE.section)} account-clean-section">
        ${renderCurrentSection()}
      </div>
    </div>
  `;

  bindAccountModuleActions();
  scrollAccountChatToBottom();
}

async function saveProfileSection() {
  const payload = await updateAccount({
    nickname: String(getEl("accountNicknameInput")?.value || "").trim(),
    display_name: String(getEl("accountDisplayNameInput")?.value || "").trim(),
    avatar_url: String(getEl("accountAvatarUrlInput")?.value || "").trim(),
    banner_url: String(getEl("accountBannerUrlInput")?.value || "").trim(),
    short_status: String(getEl("accountShortStatusInput")?.value || "").trim(),
    bio: String(getEl("accountBioInput")?.value || "").trim(),
  });
  ACCOUNT_STATE.account = payload;
  syncAccountUser(payload?.user || {});
  refreshProfileEditor("text");
  emitAccountHistoryEvent({
    scope: "system",
    type: "account_profile_update",
    action: "profile_update",
    title: "Профиль обновлён",
    message: "Пользователь обновил профиль аккаунта.",
  });
  showToast("Профиль сохранён");
}

async function saveSettingsSection() {
  const privacy = ACCOUNT_STATE.section === "privacy";
  const payload = await updateAccount(privacy ? {
    privacy_level: String(getEl("accountPrivacyLevelInput")?.value || "public"),
    allow_direct_messages: String(getEl("accountAllowMessagesInput")?.value || "friends"),
    allow_friend_requests: Boolean(getEl("accountAllowFriendRequestsInput")?.checked),
    allow_party_invites: Boolean(getEl("accountAllowPartyInvitesInput")?.checked),
    allow_profile_view_public: Boolean(getEl("accountAllowProfilePublicInput")?.checked),
    show_gm_badge: Boolean(getEl("accountShowGmBadgeInput")?.checked),
  } : {
    preferred_role: String(getEl("accountPreferredRoleInput")?.value || "player"),
    timezone: String(getEl("accountTimezoneInput")?.value || "UTC").trim(),
    locale: String(getEl("accountLocaleInput")?.value || "ru-RU").trim(),
    profile_tags: parseCsvInput(getEl("accountProfileTagsInput")?.value),
    preferred_systems: parseCsvInput(getEl("accountPreferredSystemsInput")?.value),
    active_party_id: safeNumber(getEl("accountActivePartyInput")?.value, 0) || null,
  });
  ACCOUNT_STATE.account = payload;
  syncAccountUser(payload?.user || {});
  renderAccountModule();
  emitAccountHistoryEvent({
    scope: "system",
    type: "account_settings_update",
    action: "settings_update",
    title: "Настройки аккаунта обновлены",
    message: "Пользователь обновил настройки аккаунта.",
  });
  showToast("Настройки сохранены");
}

async function saveActiveCharacter() {
  const value = document.querySelector('input[name="accountActiveCharacter"]:checked')?.value || "";
  if (!value) {
    showToast("Выбери персонажа");
    return;
  }
  const payload = await updateAccount({
    active_character_id: Number(value),
  });
  ACCOUNT_STATE.account = payload;
  syncAccountUser(payload?.user || {});
  renderAccountModule();
  emitAccountHistoryEvent({
    scope: "lss",
    type: "active_character_update",
    action: "active_character_update",
    title: "Активный персонаж обновлён",
    message: `Выбран персонаж №${Number(value)}`,
    character_id: Number(value),
  });
  showToast("Активный персонаж обновлён");
}

async function toggleGlobalGmMode() {
  const currentRole = String(getCurrentUser()?.role || "player").trim().toLowerCase();
  const nextUser = currentRole === "gm"
    ? await deactivateGmMode()
    : await activateGmMode();

  syncAccountUser(nextUser || {});
  if (ACCOUNT_STATE.account?.user) {
    ACCOUNT_STATE.account.user = {
      ...ACCOUNT_STATE.account.user,
      ...(nextUser || {}),
    };
  }
  renderAccountModule();
  emitAccountHistoryEvent({
    scope: "gm",
    type: currentRole === "gm" ? "gm_mode_off" : "gm_mode_on",
    action: currentRole === "gm" ? "gm_mode_off" : "gm_mode_on",
    title: currentRole === "gm" ? "GM mode выключен" : "GM mode включён",
    message: currentRole === "gm" ? "Пользователь выключил глобальный режим GM." : "Пользователь включил глобальный режим GM.",
  });
  showToast(currentRole === "gm" ? "Глобальный режим GM выключен" : "Глобальный режим GM включён");
}

async function runFriendSearch() {
  const query = String(getEl("accountFriendsSearchInput")?.value || "").trim();
  ACCOUNT_STATE.searchQuery = query;
  if (!query) {
    ACCOUNT_STATE.searchResults = [];
    renderAccountModule();
    return;
  }
  const payload = await searchAccountUsers(query);
  ACCOUNT_STATE.searchResults = Array.isArray(payload?.users) ? payload.users : [];
  renderAccountModule();
}

async function openConversationByFriendId(friendUserId) {
  friendUserId = Number(friendUserId);
  ACCOUNT_STATE.section = "chat";
  ACCOUNT_STATE.chatListOpen = false;
  ACCOUNT_STATE.activeFriendId = String(friendUserId);
  await loadConversations();
  const existing = ACCOUNT_STATE.conversations.find((entry) => Number(entry?.friend?.id || 0) === friendUserId);
  await loadTradeInventory();
  if (existing) {
    ACCOUNT_STATE.activeConversationId = String(existing.id);
    await loadMessages(existing.id);
  } else {
    ACCOUNT_STATE.activeConversationId = "";
    ACCOUNT_STATE.messages = [];
    renderAccountModule();
  }
  ensureChatPolling();
  renderAccountModule();
}

async function openTradeByFriendId(friendUserId) {
  ACCOUNT_STATE.section = "trade";
  ACCOUNT_STATE.tradeRecipientId = String(Number(friendUserId || 0));
  ensureChatPolling();
  await loadTradeInventory();
  renderAccountModule();
}

async function sendCurrentDirectMessage() {
  const activeConversation = getActiveConversation();
  const friendUserId = activeConversation
    ? getConversationFriendUserId(activeConversation)
    : safeNumber(ACCOUNT_STATE.activeFriendId, 0);
  const body = String(getEl("accountChatMessageInput")?.value || "").trim();
  if (!friendUserId) {
    showToast("Сначала выбери друга");
    return;
  }
  if (!body) {
    showToast("Введите сообщение");
    return;
  }
  await sendDirectMessage(friendUserId, body);
  emitAccountHistoryEvent({
    scope: "notes",
    type: "direct_message_sent",
    action: "chat_message",
    title: "Сообщение отправлено",
    message: `Сообщение игроку ${getAccountFriendLabelById(friendUserId)}`,
    target_user_id: friendUserId,
    status: "chat",
  });
  await loadConversations();
  const refreshed = ACCOUNT_STATE.conversations.find((entry) => Number(entry?.friend?.id || 0) === Number(friendUserId));
  if (refreshed) {
    await loadMessages(refreshed.id);
  }
  renderAccountModule();
}

async function sendTradeToCurrentFriend() {
  const friendUserId = safeNumber(getEl("accountTradeRecipient")?.value, 0);
  if (!friendUserId) {
    showToast("Сначала выбери друга для обмена");
    return;
  }

  const goldCp = Math.max(0, safeNumber(getEl("accountTradeGoldInput")?.value, 0));
  const itemId = safeNumber(getEl("accountTradeItemSelect")?.value, 0);
  const quantity = Math.max(1, safeNumber(getEl("accountTradeQuantityInput")?.value, 1));

  if (!goldCp && !itemId) {
    showToast("Выбери золото или предмет");
    return;
  }

  const payload = await transferToPlayer({
    target_user_id: friendUserId,
    gold_cp: goldCp,
    item_id: itemId || null,
    quantity,
  });

  if (ACCOUNT_STATE.account?.user) {
    ACCOUNT_STATE.account.user = {
      ...ACCOUNT_STATE.account.user,
      money_cp_total: payload?.money_cp_total ?? ACCOUNT_STATE.account.user.money_cp_total,
      money_gold: payload?.money_gold,
      money_silver: payload?.money_silver,
      money_copper: payload?.money_copper,
      money_label: payload?.money_label,
    };
    syncAccountUser(ACCOUNT_STATE.account.user);
  }

  await loadTradeInventory();
  renderAccountModule();
  emitAccountHistoryEvent({
    scope: "trade",
    type: "player_transfer",
    action: "player_transfer",
    title: "Передача игроку",
    message: `Передача игроку ${getAccountFriendLabelById(friendUserId)}${goldCp ? ` • золото: ${goldCp}м` : ""}${itemId ? ` • предмет #${itemId} × ${quantity}` : ""}`,
    target_user_id: friendUserId,
    item_id: itemId || "",
    quantity: itemId ? quantity : "",
    money_cp_total: goldCp || "",
    status: "account",
  });
  showToast("Передача выполнена");
}

function getAccountFileInput(kind) {
  if (kind === "avatar") return getEl("accountAvatarFileInput");
  if (kind === "banner") return getEl("accountBannerFileInput");
  return getEl("accountShowcaseFileInput");
}

async function readImageFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Не удалось прочитать файл"));
    reader.readAsDataURL(file);
  });
}

function validateImageFile(file, kind) {
  if (!file) throw new Error("Файл не выбран");
  if (!file.type?.startsWith("image/")) throw new Error("Нужен файл изображения");
  const limit = kind === "showcase" ? 8 * 1024 * 1024 : 4 * 1024 * 1024;
  if (Number(file.size || 0) > limit) {
    throw new Error(`Файл слишком большой. Лимит: ${kind === "showcase" ? "8" : "4"} МБ`);
  }
}

async function handleMediaFilePicked(kind) {
  const input = getAccountFileInput(kind);
  const file = input?.files?.[0];
  validateImageFile(file, kind);
  const dataUrl = await readImageFileAsDataUrl(file);
  if (input.isConnected && input.files[0] === file) {
    displayPickedMedia(kind, dataUrl, file.name);
  }
}

function displayPickedMedia(kind, dataUrl, fileName) {
  const input = getAccountFileInput(kind);
  const preview = getAccountRoot().querySelector(`[data-account-media-preview="${kind}"]`);
  if (!input || !preview) return;
  input.dataset.previewDataUrl = dataUrl;
  input.dataset.fileName = fileName;
  const image = new Image();
  image.src = dataUrl;
  image.alt = fileName;
  if (kind === "showcase") {
    preview.closest(".gallery-draft").hidden = false;
    image.className = "account-media-preview-image";
    preview.classList.add("account-media-preview-filled");
  }
  preview.replaceChildren(image);
  const card = preview.closest(".account-profile-media-compact");
  if (card) {
    card.querySelector("[data-media-status]").textContent = "Выбран файл «" + fileName + "»";
    card.querySelector("[data-account-upload-media]").disabled = false;
  }
}

// Keep unsaved fields and other selected images across successful profile updates.
function refreshProfileEditor(savedKind) {
  const editor = getAccountRoot().querySelector(".account-profile-edit-drawer");
  if (!editor?.open) return renderAccountModule();
  const open = editor.querySelector(".account-profile-media-drawer").open;
  const fields = savedKind === "text" ? [] : Array.from(editor.querySelectorAll("input[type=text],textarea"))
    .filter(field => field.id !== (savedKind === "avatar" ? "accountAvatarUrlInput" : "accountBannerUrlInput"))
    .map(field => [field.id, field.value]);
  const pending = ["avatar", "banner"].filter(kind => kind !== savedKind)
    .map(kind => [kind, getPendingMediaData(kind)]);
  renderAccountModule();
  const next = getAccountRoot().querySelector(".account-profile-edit-drawer");
  next.open = true;
  next.querySelector(".account-profile-media-drawer").open = open;
  for (const [id, value] of fields) getEl(id).value = value;
  for (const [kind, file] of pending) {
    if (file.dataUrl) displayPickedMedia(kind, file.dataUrl, file.fileName);
  }
}

function getPendingMediaData(kind) {
  const input = getAccountFileInput(kind);
  return {
    dataUrl: String(input?.dataset?.previewDataUrl || "").trim(),
    fileName: String(input?.dataset?.fileName || "").trim(),
  };
}

async function uploadPickedMedia(kind) {
  const pending = getPendingMediaData(kind);
  if (!pending.dataUrl) throw new Error("Сначала выбери файл");
  const payload = await uploadAccountMedia({
    kind,
    data_url: pending.dataUrl,
    file_name: pending.fileName || `${kind}.png`,
    caption: kind === "showcase" ? String(getEl("accountShowcaseCaptionInput")?.value || "").trim() : "",
    make_primary: kind === "showcase" && !getProfileMedia().showcase.length,
  });
  const input = getAccountFileInput(kind);
  if (input) {
    input.value = "";
    delete input.dataset.previewDataUrl;
    delete input.dataset.fileName;
  }
  ACCOUNT_STATE.account = payload;
  syncAccountUser(payload?.user || {});
  refreshProfileEditor(kind);
  emitAccountHistoryEvent({
    scope: "system",
    type: "account_media_upload",
    action: "media_upload",
    title: kind === "showcase" ? "Витрина обновлена" : "Медиа профиля обновлено",
    message: kind === "showcase" ? "Добавлено изображение в витрину." : `Обновлено изображение профиля: ${kind}.`,
    status: kind,
  });
  showToast(kind === "showcase" ? "Изображение добавлено в витрину" : "Изображение профиля обновлено");
}

async function removeAccountMedia(mediaId) {
  const media = getProfileMedia();
  let payload = null;
  if ((mediaId === "avatar" && !media.avatar && getCurrentUser()?.avatar_url) || (mediaId === "banner" && !media.banner && getCurrentUser()?.banner_url)) {
    payload = await updateAccount({
      avatar_url: mediaId === "avatar" ? "" : undefined,
      banner_url: mediaId === "banner" ? "" : undefined,
    });
  } else {
    payload = await deleteAccountMedia(mediaId);
  }
  ACCOUNT_STATE.account = payload;
  syncAccountUser(payload?.user || {});
  refreshProfileEditor(mediaId);
  emitAccountHistoryEvent({
    scope: "system",
    type: "account_media_delete",
    action: "media_delete",
    title: "Изображение удалено",
    message: `Удалено изображение профиля/витрины: ${mediaId}.`,
    status: String(mediaId || ""),
  });
  showToast("Изображение удалено");
}

async function promoteAccountMedia(mediaId) {
  const payload = await setPrimaryAccountMedia(mediaId);
  ACCOUNT_STATE.account = payload;
  syncAccountUser(payload?.user || {});
  renderAccountModule();
  emitAccountHistoryEvent({
    scope: "system",
    type: "account_media_primary",
    action: "media_primary",
    title: "Обложка витрины обновлена",
    message: `Выбрана новая обложка витрины: ${mediaId}.`,
    status: String(mediaId || ""),
  });
  showToast("Обложка витрины обновлена");
}

// Связываем элементы интерфейса с операциями API: после изменения перерисовываем затронутую часть состояния.
export function bindAccountModuleActions() {
  getEl("accountSectionPicker")?.addEventListener("change", (event) => {
    getAccountRoot().querySelector(`.account-section-link[data-account-section="${event.target.value}"]`)?.click();
    getEl("accountSectionPicker")?.focus({ preventScroll: true });
  });
  document.querySelectorAll("[data-account-section]").forEach((btn) => {
    if (btn.dataset.boundAccountSection === "1") return;
    btn.dataset.boundAccountSection = "1";
    btn.addEventListener("click", async () => {
      ACCOUNT_STATE.section = btn.dataset.accountSection || "profile";
      ensureChatPolling();
      renderAccountModule();
      if (btn.matches(".account-section-link")) {
        getAccountRoot().querySelector('.account-section-link[aria-current="page"]')?.focus({ preventScroll: true });
      }
      if (ACCOUNT_STATE.section === "chat") {
        await loadConversations();
        await loadTradeInventory();
        if (ACCOUNT_STATE.activeConversationId) {
          await loadMessages(ACCOUNT_STATE.activeConversationId);
        }
        renderAccountModule();
      } else if (ACCOUNT_STATE.section === "trade") {
        await loadTradeInventory();
        renderAccountModule();
      }
    });
  });

  getEl("accountSaveProfileBtn")?.addEventListener("click", async () => {
    try {
      await saveProfileSection();
    } catch (error) {
      showToast(error.message || "Не удалось сохранить профиль");
    }
  });

  getAccountRoot().querySelector("[data-gallery-reset]")?.addEventListener("click", renderAccountModule);
  bindExchange();
  bindPartyBrowser(getAccountRoot());
  bindCharacterRoster(getAccountRoot());
  bindPrivacyForm();
  getEl("accountSaveSettingsBtn")?.addEventListener("click", async () => {
    try {
      await saveSettingsSection();
    } catch (error) {
      showToast(error.message || "Не удалось сохранить настройки");
    }
  });

  getEl("accountSaveActiveCharacterBtn")?.addEventListener("click", async () => {
    try {
      await saveActiveCharacter();
    } catch (error) {
      showToast(error.message || "Не удалось обновить active character");
    }
  });

  getEl("accountFriendsSearchBtn")?.addEventListener("click", async () => {
    try {
      await runFriendSearch();
    } catch (error) {
      showToast(error.message || "Не удалось выполнить поиск");
    }
  });

  document.querySelectorAll("[data-account-send-request]").forEach((btn) => {
    if (btn.dataset.boundAccountSendRequest === "1") return;
    btn.dataset.boundAccountSendRequest = "1";
    btn.addEventListener("click", async () => {
      try {
        const targetUserId = Number(btn.dataset.accountSendRequest);
        await sendFriendRequest({ target_user_id: targetUserId });
        emitAccountHistoryEvent({
          scope: "system",
          type: "friend_request_sent",
          action: "friend_request_sent",
          title: "Заявка в друзья отправлена",
          message: `Заявка отправлена игроку ${getAccountFriendLabelById(targetUserId)}`,
          target_user_id: targetUserId,
        });
        await loadAccountModule();
        ACCOUNT_STATE.section = "friends";
        renderAccountModule();
        showToast("Заявка отправлена");
      } catch (error) {
        showToast(error.message || "Не удалось отправить заявку");
      }
    });
  });

  document.querySelectorAll("[data-account-accept-request]").forEach((btn) => {
    if (btn.dataset.boundAccountAcceptRequest === "1") return;
    btn.dataset.boundAccountAcceptRequest = "1";
    btn.addEventListener("click", async () => {
      try {
        const requestId = Number(btn.dataset.accountAcceptRequest);
        await acceptFriendRequest(requestId);
        emitAccountHistoryEvent({
          scope: "system",
          type: "friend_request_accept",
          action: "friend_request_accept",
          title: "Заявка в друзья принята",
          message: `Принята заявка в друзья #${requestId}`,
          status: "friends",
        });
        await loadAccountModule();
        ACCOUNT_STATE.section = "friends";
        renderAccountModule();
      } catch (error) {
        showToast(error.message || "Не удалось принять заявку");
      }
    });
  });

  document.querySelectorAll("[data-account-reject-request]").forEach((btn) => {
    if (btn.dataset.boundAccountRejectRequest === "1") return;
    btn.dataset.boundAccountRejectRequest = "1";
    btn.addEventListener("click", async () => {
      try {
        const requestId = Number(btn.dataset.accountRejectRequest);
        await rejectFriendRequest(requestId);
        emitAccountHistoryEvent({
          scope: "system",
          type: "friend_request_reject",
          action: "friend_request_reject",
          title: "Заявка в друзья отклонена",
          message: `Отклонена заявка в друзья #${requestId}`,
          status: "friends",
        });
        await loadAccountModule();
        ACCOUNT_STATE.section = "friends";
        renderAccountModule();
      } catch (error) {
        showToast(error.message || "Не удалось отклонить заявку");
      }
    });
  });

  document.querySelectorAll("[data-account-cancel-request]").forEach((btn) => {
    if (btn.dataset.boundAccountCancelRequest === "1") return;
    btn.dataset.boundAccountCancelRequest = "1";
    btn.addEventListener("click", async () => {
      try {
        const requestId = Number(btn.dataset.accountCancelRequest);
        await cancelFriendRequest(requestId);
        emitAccountHistoryEvent({
          scope: "system",
          type: "friend_request_cancel",
          action: "friend_request_cancel",
          title: "Заявка в друзья отменена",
          message: `Отменена исходящая заявка #${requestId}`,
          status: "friends",
        });
        await loadAccountModule();
        ACCOUNT_STATE.section = "friends";
        renderAccountModule();
      } catch (error) {
        showToast(error.message || "Не удалось отменить заявку");
      }
    });
  });

  document.querySelectorAll("[data-account-remove-friend]").forEach((btn) => {
    if (btn.dataset.boundAccountRemoveFriend === "1") return;
    btn.dataset.boundAccountRemoveFriend = "1";
    btn.addEventListener("click", async () => {
      try {
        const friendUserId = Number(btn.dataset.accountRemoveFriend);
        await removeFriend(friendUserId);
        emitAccountHistoryEvent({
          scope: "system",
          type: "friend_remove",
          action: "friend_remove",
          title: "Друг удалён",
          message: `Удалён из друзей: ${getAccountFriendLabelById(friendUserId)}`,
          target_user_id: friendUserId,
          status: "friends",
        });
        await loadAccountModule();
        ACCOUNT_STATE.section = "friends";
        renderAccountModule();
      } catch (error) {
        showToast(error.message || "Не удалось удалить из друзей");
      }
    });
  });

  document.querySelectorAll("[data-account-open-chat]").forEach((btn) => {
    if (btn.dataset.boundAccountOpenChat === "1") return;
    btn.dataset.boundAccountOpenChat = "1";
    btn.addEventListener("click", async () => {
      try {
        await openConversationByFriendId(btn.dataset.accountOpenChat);
      } catch (error) {
        showToast(error.message || "Не удалось открыть чат");
      }
    });
  });

  document.querySelectorAll("[data-account-open-trade]").forEach((btn) => {
    if (btn.dataset.boundAccountOpenTrade === "1") return;
    btn.dataset.boundAccountOpenTrade = "1";
    btn.addEventListener("click", async () => {
      try {
        await openTradeByFriendId(btn.dataset.accountOpenTrade);
      } catch (error) {
        showToast(error.message || "Не удалось открыть обмен");
      }
    });
  });

  const accountRoot = getAccountRoot();
  const chat = accountRoot.querySelector(".direct-chat");
  if (chat) {
    const input = chat.querySelector("#accountChatMessageInput");
    input.addEventListener("input", () => {
      input.style.height = "auto";
      input.style.height = (input.scrollHeight + 2) + "px";
    });
    const search = chat.querySelector(".dialog-search");
    chat.querySelector(".chat-back").onclick = () => {
      ACCOUNT_STATE.chatListOpen = true;
      chat.classList.add("show-dialogs");
      search.focus();
    };
    search.oninput = () => {
      const term = search.value.trim().toLowerCase();
      let count = 0;
      chat.querySelectorAll("[data-dialog-name]").forEach(row => {
        row.hidden = !row.dataset.dialogName.toLowerCase().includes(term);
        if (!row.hidden) count++;
      });
      chat.querySelector("[data-dialog-empty]").hidden = !term || count > 0;
    };
  }
  accountRoot.querySelectorAll("[data-friend-filter]").forEach(button => {
    button.onclick = () => {
      const mode = button.dataset.friendFilter;
      ACCOUNT_STATE.onlineOnly = mode === "online";
      renderAccountModule();
      accountRoot.querySelector(`[data-friend-filter="${mode}"]`)?.focus({preventScroll:true});
    };
  });
  accountRoot.querySelector("[data-friend-requests]")?.addEventListener("click", () => {
    accountRoot.querySelector(".friends-requests")?.focus();
  });

  document.querySelectorAll("[data-account-view-profile]").forEach((btn) => {
    if (btn.dataset.boundAccountViewProfile === "1") return;
    btn.dataset.boundAccountViewProfile = "1";
    btn.addEventListener("click", () => {
      const userId = String(btn.dataset.accountViewProfile || "").trim();
      if (!userId) return;
      ACCOUNT_STATE.selectedSocialProfileId = userId;
      renderAccountModule();
      getAccountRoot().querySelector(".friend-focus")?.focus();
    });
  });

  document.querySelectorAll("[data-account-open-friend]").forEach((btn) => {
    if (btn.dataset.boundAccountOpenFriend === "1") return;
    btn.dataset.boundAccountOpenFriend = "1";
    btn.addEventListener("click", async () => {
      try {
        await openConversationByFriendId(btn.dataset.accountOpenFriend);
      } catch (error) {
        showToast(error.message || "Не удалось открыть диалог");
      }
    });
  });

  document.querySelectorAll("[data-account-open-conversation]").forEach((btn) => {
    if (btn.dataset.boundAccountOpenConversation === "1") return;
    btn.dataset.boundAccountOpenConversation = "1";
    btn.addEventListener("click", async () => {
      try {
        await loadMessages(btn.dataset.accountOpenConversation);
        renderAccountModule();
      } catch (error) {
        showToast(error.message || "Не удалось загрузить диалог");
      }
    });
  });

  getEl("accountSendMessageBtn")?.addEventListener("click", async () => {
    try {
      await sendCurrentDirectMessage();
    } catch (error) {
      showToast(error.message || "Не удалось отправить сообщение");
    }
  });

  getEl("accountChatMessageInput")?.addEventListener("keydown", async (event) => {
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    try {
      await sendCurrentDirectMessage();
    } catch (error) {
      showToast(error.message || "Не удалось отправить сообщение");
    }
  });

  document.querySelectorAll("[data-account-refresh-chat]").forEach((btn) => {
    if (btn.dataset.boundAccountRefreshChat === "1") return;
    btn.dataset.boundAccountRefreshChat = "1";
    btn.addEventListener("click", async () => {
      try {
        await loadConversations();
        if (ACCOUNT_STATE.activeConversationId) {
          await loadMessages(ACCOUNT_STATE.activeConversationId);
        }
        renderAccountModule();
      } catch (error) {
        showToast(error.message || "Не удалось обновить чат");
      }
    });
  });

  getEl("accountSendTradeBtn")?.addEventListener("click", async () => {
    try {
      await sendTradeToCurrentFriend();
    } catch (error) {
      showToast(error.message || "Не удалось выполнить передачу");
    }
  });

  getEl("accountToggleGmModeBtn")?.addEventListener("click", async () => {
    try {
      await toggleGlobalGmMode();
    } catch (error) {
      showToast(error.message || "Не удалось переключить GM mode");
    }
  });

  document.querySelectorAll("[data-account-logout]").forEach((btn) => {
    if (btn.dataset.boundAccountLogout === "1") return;
    btn.dataset.boundAccountLogout = "1";
    btn.addEventListener("click", () => {
      try {
        window.cabinetModule?.closeCabinet?.();
      } catch (_) {}
      document.getElementById("logoutBtn")?.click();
    });
  });

  ["avatar", "banner", "showcase"].forEach((kind) => {
    const input = getAccountFileInput(kind);
    if (input && input.dataset.boundAccountMediaInput !== "1") {
      input.dataset.boundAccountMediaInput = "1";
      input.addEventListener("change", async () => {
        try {
          await handleMediaFilePicked(kind);
          showToast("Превью готово, можно загружать");
        } catch (error) {
          showToast(error.message || "Не удалось подготовить изображение");
        }
      });
    }
  });

  document.querySelectorAll("[data-account-pick-media]").forEach((btn) => {
    if (btn.dataset.boundAccountPickMedia === "1") return;
    btn.dataset.boundAccountPickMedia = "1";
    btn.addEventListener("click", () => {
      getAccountFileInput(btn.dataset.accountPickMedia || "")?.click();
    });
  });

  document.querySelectorAll("[data-account-upload-media]").forEach((btn) => {
    if (btn.dataset.boundAccountUploadMedia === "1") return;
    btn.dataset.boundAccountUploadMedia = "1";
    btn.addEventListener("click", async () => {
      try {
        await uploadPickedMedia(btn.dataset.accountUploadMedia || "");
      } catch (error) {
        showToast(error.message || "Не удалось загрузить изображение");
      }
    });
  });

  document.querySelectorAll("[data-account-delete-media]").forEach((btn) => {
    if (btn.dataset.boundAccountDeleteMedia === "1") return;
    btn.dataset.boundAccountDeleteMedia = "1";
    btn.addEventListener("click", async () => {
      try {
        await removeAccountMedia(btn.dataset.accountDeleteMedia || "");
      } catch (error) {
        showToast(error.message || "Не удалось удалить изображение");
      }
    });
  });

  document.querySelectorAll("[data-account-set-primary-media]").forEach((btn) => {
    if (btn.dataset.boundAccountPrimaryMedia === "1") return;
    btn.dataset.boundAccountPrimaryMedia = "1";
    btn.addEventListener("click", async () => {
      try {
        await promoteAccountMedia(btn.dataset.accountSetPrimaryMedia || "");
      } catch (error) {
        showToast(error.message || "Не удалось обновить обложку");
      }
    });
  });

  document.querySelectorAll("[data-account-section-open]").forEach((btn) => {
    if (btn.dataset.boundAccountSectionOpen === "1") return;
    btn.dataset.boundAccountSectionOpen = "1";
    btn.addEventListener("click", async () => {
      const target = String(btn.dataset.accountSectionOpen || "").trim();
      if (["masterroom", "lss"].includes(target) && typeof window.cabinetModule?.switchCabinetTab === "function") {
        await window.cabinetModule.switchCabinetTab(target);
      }
    });
  });
}

if (!window.__accountPartySyncBound) {
  window.__accountPartySyncBound = true;
  window.addEventListener("dnd:party:changed", async () => {
    if (!ACCOUNT_STATE.loaded) return;
    try {
      const payload = await fetchAccount();
      ACCOUNT_STATE.account = payload || ACCOUNT_STATE.account;
      syncAccountUser(payload?.user || {});
      if (ACCOUNT_STATE.section === "parties" || ACCOUNT_STATE.section === "trade") {
        await loadTradeInventory();
      }
      renderAccountModule();
    } catch (_) {}
  });
}
