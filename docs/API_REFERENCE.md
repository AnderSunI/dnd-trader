# Индекс HTTP-маршрутов D&D Trader

Срез логики: main 4b476fb / ветка комментариев b5d8bc0. Индекс построен по декораторам FastAPI в исходниках, а не по предположениям об API. Для точных схем тела запроса/ответа и ошибок смотри модели и обработчики или Swagger локального приложения: http://127.0.0.1:8000/docs. Наличие маршрута не подтверждает, что сценарий прошёл тест.

[Назад к устройству проекта](PROJECT_GUIDE.md)

## Как читать

- GET читает представление; POST/PUT/PATCH обычно меняют состояние; DELETE удаляет. Не проверять изменяющие маршруты на реальной базе без разрешения.
- Авторизация глобального аккаунта и право на конкретный стол — разные вещи. Учитывать Depends, проверки внутри обработчика, режим локального/общего стола.
- API с префиксом router и legacy-маршруты могут существовать параллельно; для новой задачи сначала проверь, куда обращается действующий frontend.

## Совместимые маршруты и статические файлы
[app/main.py](../app/main.py) · 19 маршрутов.

| Метод | Путь | Обработчик |
|---|---|---|
| POST | `/register` | `register_legacy` |
| POST | `/login` | `login_legacy` |
| GET | `/me` | `me_legacy` |
| POST | `/buy` | `buy_legacy` |
| POST | `/sell` | `sell_legacy` |
| GET | `/player/inventory` | `player_inventory_legacy` |
| GET | `/player/profile` | `player_profile` |
| GET | `/player/quests` | `player_quests` |
| POST | `/player/quests` | `save_player_quests_endpoint` |
| PUT | `/player/quests` | `save_player_quests_endpoint` |
| PATCH | `/player/quests` | `save_player_quests_endpoint` |
| GET | `/player/notes` | `player_notes` |
| POST | `/player/notes` | `save_player_notes_endpoint` |
| PUT | `/player/notes` | `save_player_notes_endpoint` |
| PATCH | `/player/notes` | `save_player_notes_endpoint` |
| GET | `/world/map` | `world_map` |
| GET | `/styles.css` | `styles_css` |
| GET | `/` | `index` |
| GET | `/favicon.ico` | `favicon` |

## Аккаунт, персонажи, медиа, друзья и переписка
[app/routers/account.py](../app/routers/account.py) · 22 маршрутов.

| Метод | Путь | Обработчик |
|---|---|---|
| POST | `/account/characters` | `create_or_update_account_character` |
| GET | `/account/characters/{character_id}/sheet` | `get_character_sheet` |
| DELETE | `/account/characters/{character_id}` | `delete_character` |
| PATCH | `/account/characters/{character_id}` | `update_account_character` |
| GET | `/account/me` | `get_account_me` |
| PATCH | `/account/me` | `update_account_me` |
| GET | `/account/media` | `get_account_media` |
| POST | `/account/media/upload` | `upload_account_media` |
| POST | `/account/media/{media_id}/primary` | `set_account_media_primary` |
| DELETE | `/account/media/{media_id}` | `delete_account_media` |
| GET | `/account/friends/search` | `search_users_for_friends` |
| GET | `/account/friends` | `get_friends` |
| POST | `/account/friends/requests` | `send_friend_request` |
| POST | `/account/friends/requests/{request_id}/accept` | `accept_friend_request` |
| POST | `/account/friends/requests/{request_id}/reject` | `reject_friend_request` |
| DELETE | `/account/friends/requests/{request_id}` | `cancel_friend_request` |
| DELETE | `/account/friends/{friend_user_id}` | `remove_friend` |
| GET | `/account/chat/conversations` | `get_direct_conversations` |
| GET | `/account/chat/conversations/{conversation_id}/messages` | `get_direct_messages` |
| POST | `/account/chat/direct/{friend_user_id}/messages` | `send_direct_message` |
| POST | `/account/chat/conversations/{conversation_id}/read` | `mark_direct_conversation_read` |
| POST | `/account/trade/transfer` | `transfer_to_player` |

## Администратор: импорт и операции над каталогом (не запускать без согласования)
[app/routers/admin.py](../app/routers/admin.py) · 4 маршрутов.

| Метод | Путь | Обработчик |
|---|---|---|
| POST | `/admin/reset` | `reset_db` |
| POST | `/admin/full-reset` | `full_reset` |
| POST | `/admin/relink-items` | `relink_items` |
| GET | `/admin/seed-preview` | `seed_preview` |

## Авторизация и профиль
[app/routers/auth.py](../app/routers/auth.py) · 4 маршрутов.

| Метод | Путь | Обработчик |
|---|---|---|
| POST | `/auth/token` | `issue_token` |
| POST | `/auth/register` | `register` |
| POST | `/auth/login` | `login` |
| GET | `/auth/me` | `me` |

## Общий стол, права, сцены и бой
[app/routers/gm.py](../app/routers/gm.py) · 67 маршрутов.

| Метод | Путь | Обработчик |
|---|---|---|
| POST | `/gm/activate` | `activate_gm_mode` |
| POST | `/gm/deactivate` | `deactivate_gm_mode` |
| GET | `/profile/me` | `get_my_profile` |
| PATCH | `/profile/me` | `update_my_profile` |
| GET | `/gm/users/search` | `search_users` |
| GET | `/gm/items/search` | `search_items` |
| GET | `/gm/traders/search` | `search_traders` |
| GET | `/gm/master-room` | `get_master_room` |
| POST | `/gm/tables` | `create_table` |
| POST | `/gm/tables/join` | `join_shared_table` |
| PATCH | `/gm/tables/{table_id}` | `update_table` |
| DELETE | `/gm/tables/{table_id}` | `delete_table` |
| POST | `/gm/tables/{table_id}/members` | `add_member` |
| GET | `/gm/tables/{table_id}/sheets` | `party_sheets` |
| PATCH | `/gm/tables/{table_id}/sheets/me` | `share_sheet` |
| PATCH | `/gm/tables/{table_id}/members/{membership_id}` | `update_member` |
| DELETE | `/gm/tables/{table_id}/members/{membership_id}` | `delete_member` |
| POST | `/gm/tables/{table_id}/trader-accesses` | `add_trader_access` |
| DELETE | `/gm/tables/{table_id}/trader-accesses/{trader_id}` | `remove_trader_access` |
| POST | `/gm/tables/{table_id}/grants/item` | `grant_item` |
| POST | `/gm/tables/{table_id}/combat/bootstrap` | `bootstrap_combat` |
| POST | `/gm/tables/{table_id}/combat/zone` | `manage_zone` |
| POST | `/gm/tables/{table_id}/combat/reaction-mode` | `set_reaction_mode` |
| GET | `/gm/tables/{table_id}/combat/equipment/{entry_id}` | `preview_equipment` |
| POST | `/gm/tables/{table_id}/combat/equipment/{entry_id}` | `sync_equipment` |
| GET | `/gm/tables/{table_id}/combat` | `get_shared_combat` |
| POST | `/gm/tables/{table_id}/combat/periodic` | `manage_periodic` |
| POST | `/gm/tables/{table_id}/combat/turn` | `advance_shared_turn` |
| POST | `/gm/tables/{table_id}/combat/attack` | `shared_basic_attack` |
| POST | `/gm/tables/{table_id}/combat/defense` | `resolve_defense` |
| POST | `/gm/tables/{table_id}/combat/smite` | `resolve_divine_smite` |
| POST | `/gm/tables/{table_id}/combat/cast` | `cast_shared_spell` |
| POST | `/gm/tables/{table_id}/combat/move-mark` | `move_shared_mark` |
| POST | `/gm/tables/{table_id}/combat/class-action` | `use_shared_class_action` |
| POST | `/gm/tables/{table_id}/combat/stealth-preview` | `preview_stealth` |
| POST | `/gm/tables/{table_id}/combat/area-preview` | `preview_shared_area` |
| POST | `/gm/tables/{table_id}/combat/class-rest` | `restore_shared_class_uses` |
| POST | `/gm/tables/{table_id}/combat/reaction` | `decide_movement_reaction` |
| POST | `/gm/tables/{table_id}/combat/stabilize` | `stabilize_shared_combatant` |
| POST | `/gm/tables/{table_id}/combat/escape` | `escape_ground_condition` |
| POST | `/gm/tables/{table_id}/combat/grapple-escape` | `escape_grapple` |
| POST | `/gm/tables/{table_id}/combat/grapple-mode` | `toggle_grapple_mode` |
| POST | `/gm/tables/{table_id}/combat/grapple-release` | `release_grapple` |
| POST | `/gm/tables/{table_id}/combat/disengage` | `disengage_shared_combatant` |
| POST | `/gm/tables/{table_id}/combat/check-request` | `request_ability_check` |
| POST | `/gm/tables/{table_id}/combat/check-roll` | `answer_ability_check` |
| POST | `/gm/tables/{table_id}/combat/loot` | `enemy_loot` |
| POST | `/gm/tables/{table_id}/combat/chest` | `interact_chest` |
| POST | `/gm/tables/{table_id}/combat/use-item` | `use_pack_item` |
| POST | `/gm/tables/{table_id}/combat/pack` | `move_pack_item` |
| POST | `/gm/tables/{table_id}/combat/door` | `interact_door` |
| POST | `/gm/tables/{table_id}/combat/disarm` | `disarm_rune` |
| POST | `/gm/tables/{table_id}/combat/search` | `search_shared_combat` |
| POST | `/gm/tables/{table_id}/combat/hide` | `hide_shared_combatant` |
| POST | `/gm/tables/{table_id}/combat/stand` | `stand_shared_combatant` |
| POST | `/gm/tables/{table_id}/combat/dodge` | `dodge_shared_combatant` |
| POST | `/gm/tables/{table_id}/combat/dash` | `dash_shared_combatant` |
| POST | `/gm/tables/{table_id}/combat/approach` | `start_bonus_approach` |
| POST | `/gm/tables/{table_id}/combat/step` | `step_combat_token` |
| GET | `/gm/tables/{table_id}/map-image` | `get_scene_image` |
| PUT | `/gm/tables/{table_id}/map-image` | `put_scene_image` |
| PATCH | `/gm/tables/{table_id}/combat` | `update_combat_state` |
| PATCH | `/gm/tables/{table_id}/combat/members/{membership_id}` | `update_combatant` |
| POST | `/gm/tables/{table_id}/combat/enemies` | `add_combat_enemy` |
| PATCH | `/gm/tables/{table_id}/combat/entries/{entry_id}` | `update_combat_entry` |
| DELETE | `/gm/tables/{table_id}/combat/entries/{entry_id}` | `delete_combat_entry` |
| POST | `/gm/tables/{table_id}/combat/roll` | `create_combat_roll` |

## Серверная торговля, деньги и инвентарь
[app/routers/inventory.py](../app/routers/inventory.py) · 6 маршрутов.

| Метод | Путь | Обработчик |
|---|---|---|
| POST | `/inventory/buy` | `buy_endpoint` |
| POST | `/inventory/sell` | `sell_endpoint` |
| POST | `/inventory/money` | `update_money_endpoint` |
| PATCH | `/inventory/money` | `update_money_endpoint` |
| GET | `/inventory/me` | `my_inventory` |
| GET | `/inventory/player` | `legacy_player_inventory` |

## Каталог торговцев и пополнение
[app/routers/traders.py](../app/routers/traders.py) · 4 маршрутов.

| Метод | Путь | Обработчик |
|---|---|---|
| GET | `/traders` | `get_traders` |
| GET | `/traders/meta` | `get_traders_meta` |
| GET | `/traders/{trader_id}` | `get_trader` |
| POST | `/traders/{trader_id}/restock` | `restock_trader` |

Всего: 126 деклараций маршрутов. Несколько методов могут вести в один обработчик. Статические mount-пути в этот список не включены.
