### Изменено — может сломать скрипты

- **`max <профиль> account sessions` теперь `max <профиль> account devices`, без старого имени.** Группа показывает
  устройства и приложения, где выполнен вход в аккаунт MAX. `account sessions list` теперь `account devices list`,
  `account sessions end --others` теперь `account devices end --others`. Ключ разрешения `account.sessions.end`
  теперь `account.devices.end`: профиль со старым ключом не запустится, а сообщение назовёт новый.

### Исправлено

- Пакет max-cli стал меньше: в нём больше нет своей копии cli-core. Собран на @wirecat/cli-core 3.0.0 и
  @wirecat/cli-base 2.1.0. Нужно для хранилища WireCat версии 79 (memo стал wcat).
